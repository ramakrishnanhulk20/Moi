import { createHmac } from 'node:crypto'
import {
  getAddress,
  isAddress,
  isAddressEqual,
  keccak256,
  maxUint256,
  maxUint64,
  type Address,
  type Hash,
  type Hex,
  type LocalAccount,
} from 'viem'
import { z } from 'zod'
import { giftVaultAbi } from './abi/giftVault.ts'
import type { MainnetReader } from './aero.ts'
import { decideApproval, type ApproverReader, type RefusalCode } from './approver.ts'
import { clientAddressKeys, type ClientAddressKeys } from './clientAddress.ts'
import { countryDecision, readPlatformCountry } from './country.ts'
import { DECLARATION_V1_HASH } from './declaration.ts'
import { claimDigest, moiDomain, recoverStrict } from './eip712.ts'
import { failureKind } from './failure.ts'
import { checkSignIn, MAX_IDENTITY_TOKEN_LENGTH, tokenLooksValid, type SignInVerifier } from './identity.ts'
import { checkLimits, type Limiter, type Limiters } from './ratelimit.ts'
import {
  RELAYER_LOCK_WAIT_MS,
  refusedBeforeSend,
  relayClaim,
  withRelayerLock,
  type RelayerDeps,
  type RelayResult,
} from './relayer.ts'
import { readCountryStamp, stampDecision } from './stamp.ts'
import {
  dropApproval,
  dropReservation,
  noteLapses,
  readLapses,
  readSlot,
  recordApproval,
  releaseSlot,
  reserveSlot,
  withLock,
  type ReleaseReader,
  type Store,
} from './store.ts'
import { capsDecision, type CreationBlockReader } from './value.ts'
import { cachedGiftValue } from './valueCache.ts'
import { GiftState, readGift } from './vault.ts'
import {
  checkWalletProof,
  MAX_WALLET_PROOF_SIGNATURE_BYTES,
  recipientIsOwn,
  type WalletProofOutcome,
  type WalletProofReader,
} from './walletProof.ts'

export type GateChainId = 84532 | 8453

export type RelayRefusal = Extract<RelayResult, { kind: 'refused' }>['code']

export type GateRefusal =
  | 'bad_request'
  | 'blocked_place'
  | 'declaration_required'
  | 'rate_limited'
  | 'store_unavailable'
  | 'sign_in_required'
  | 'linked_account_unsupported'
  | 'recipient_not_own'
  | 'bad_key_signature'
  | 'over_cap'
  | 'price_unavailable'
  | 'gas_not_sponsored'
  | 'slot_taken'
  | 'gift_full'
  | 'approval_pending'
  | 'cooling_down'
  | 'lapsed_too_often'
  | `chain_refused:${RefusalCode}`
  | 'relayer_busy'
  | `relay_failed:${RelayRefusal}`

export type GateResult =
  | { kind: 'relayed'; hash: Hash; blockNumber: bigint; amount: bigint }
  | { kind: 'approved'; approval: Hex; deadline: bigint }
  | { kind: 'refused'; code: GateRefusal }

/** Every read the checks make on the gift's own network. One viem public client answers all of them. */
export type GateChainReader = ApproverReader & CreationBlockReader & ReleaseReader & WalletProofReader

/**
 * One network the gate serves: its vault, where to start searching for a gift, and the keys that act on it.
 * The relayer carries its own store, which holds its lock, nonce and daily spend, and its C27 limits.
 */
export type GateNetwork = Readonly<{
  vault: Address
  deployBlock: bigint
  client: GateChainReader
  approverAccount: Pick<LocalAccount, 'address' | 'signTypedData'>
  relayer: Readonly<Pick<RelayerDeps, 'client' | 'walletClient' | 'store' | 'limits' | 'log'>>
}>

/**
 * One line per request. Built only from parsed values and our own codes: never a token, email, key or signature,
 * and never the client address (V3-C51), which the rate limiter alone holds.
 */
export type GateLogLine = Readonly<{
  event: 'claim_refused' | 'claim_approved' | 'claim_relayed'
  code?: GateRefusal
  detail?: string
  /** What became of the person's slot: 'dropped', 'kept' or 'store_unavailable' after a refusal, 'claimed' or 'claim_not_marked' after a relay. */
  slot?: string
  identityHash?: string
  chainId?: number
  giftId?: string
  deadline?: string
  txHash?: string
}>

export type GateDeps = Readonly<{
  networks: Readonly<Partial<Record<GateChainId, GateNetwork>>>
  mainnetClient: MainnetReader
  store: Store
  limiters: Limiters
  privy: SignInVerifier
  identityHashKey: `0x${string}`
  log: (line: GateLogLine) => void
}>

export type GateMeta = Readonly<{ headers: Headers; clientIp: string }>

/** Covers the reservation, the decision and the record. A lock outliving a stuck request only delays a retry. */
export const PERSON_LOCK_TTL_MS = 120_000
/**
 * How long, in chain seconds after the deadline of its last lapsed approval, a person waits before the next
 * approval on that gift. Longer than the 300-second approval life, so a person who keeps letting approvals lapse
 * cannot hold a slot back from everyone else by asking again the moment each one ends.
 */
export const LAPSE_COOLDOWN_SECONDS = 900n
/** A person whose approvals on a gift lapsed this many times gets no more approvals on it. */
export const MAX_LAPSES = 2

const HEX32 = /^0x[0-9a-fA-F]{64}$/
const HASH_KEY = /^0x[0-9a-fA-F]{64}$/

const requestSchema = z.strictObject({
  chainId: z.union([z.literal(84532), z.literal(8453)]),
  giftId: z.string().max(78).regex(/^[1-9][0-9]*$/),
  recipient: z.string().max(42).refine((value) => isAddress(value)),
  keySignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
  identityToken: z.string().max(MAX_IDENTITY_TOKEN_LENGTH),
  declarationHash: z.string().regex(HEX32),
  path: z.enum(['relayer', 'wallet']),
  walletProof: z
    .strictObject({
      nonce: z.string().regex(HEX32),
      expiresAt: z.string().max(20).regex(/^(0|[1-9][0-9]*)$/),
      signature: z
        .string()
        .max(2 + 2 * MAX_WALLET_PROOF_SIGNATURE_BYTES)
        .regex(/^0x(?:[0-9a-fA-F]{2})+$/),
    })
    .optional(),
})

type ClaimRequest = Readonly<{
  chainId: GateChainId
  giftId: bigint
  recipient: Address
  keySignature: Hex
  identityToken: string
  declarationHash: Hex
  path: 'relayer' | 'wallet'
  walletProof?: Readonly<{ nonce: Hex; expiresAt: bigint; signature: Hex }>
}>

// One parse for every value that later reaches a store key, a signature or the chain (C41): ids as range-checked
// integers, addresses checksummed, hex lowercased.
function parseClaimRequest(input: unknown): ClaimRequest | undefined {
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return undefined
  const r = parsed.data
  const giftId = BigInt(r.giftId)
  if (giftId > maxUint256) return undefined
  let walletProof: ClaimRequest['walletProof']
  if (r.walletProof !== undefined) {
    const expiresAt = BigInt(r.walletProof.expiresAt)
    if (expiresAt > maxUint64) return undefined
    walletProof = {
      nonce: r.walletProof.nonce.toLowerCase() as Hex,
      expiresAt,
      signature: r.walletProof.signature.toLowerCase() as Hex,
    }
  }
  return {
    chainId: r.chainId,
    giftId,
    recipient: getAddress(r.recipient),
    keySignature: r.keySignature.toLowerCase() as Hex,
    identityToken: r.identityToken,
    declarationHash: r.declarationHash.toLowerCase() as Hex,
    path: r.path,
    ...(walletProof === undefined ? {} : { walletProof }),
  }
}

function hmacHex(key: `0x${string}`, message: string): string {
  if (typeof key !== 'string' || !HASH_KEY.test(key)) throw new TypeError('The identity hashing key is malformed.')
  return createHmac('sha256', Buffer.from(key.slice(2), 'hex')).update(message, 'utf8').digest('hex')
}

/**
 * The reservation nonce for one person, gift and recipient (C20): HMAC-SHA256 under the identity hashing key of
 * `identityHash|chainId|vault|giftId|recipient`, addresses and the hash in lowercase, as 64 hex characters. The
 * same request always gives the same nonce, so a retry finds its own reservation 'held' instead of a second
 * slot, and nobody without the key can predict another person's nonce.
 * Throws on a malformed key.
 */
export function reservationNonce(
  identityHashKey: `0x${string}`,
  r: Readonly<{ identityHash: string; chainId: number; vault: Address; giftId: bigint; recipient: Address }>,
): string {
  const parts = [r.identityHash.toLowerCase(), r.chainId, r.vault.toLowerCase(), r.giftId, r.recipient.toLowerCase()]
  return hmacHex(identityHashKey, parts.join('|'))
}

// Lock names allow 64 characters, so the person's lock is a 224-bit cut of an HMAC rather than the raw parts.
function personLockName(identityHashKey: `0x${string}`, identityHash: string, chainId: number, vault: Address, giftId: bigint) {
  const digest = hmacHex(identityHashKey, ['lock', identityHash.toLowerCase(), chainId, vault.toLowerCase(), giftId].join('|'))
  return `claim:${digest.slice(0, 56)}`
}

// checkLimits always counts the client address first. It was counted once before the sign-in call, so the
// identity and gift pass stands in a limiter that lets the address through without counting it again.
export const ALREADY_COUNTED: Limiter = {
  limit: async () => ({ success: true, limit: 0, remaining: 0, reset: 0, pending: Promise.resolve() }),
}

type Trail = {
  onThrow: GateRefusal
  detail?: string
  slot?: string
  /** This and aggregateKey are the rate limiter's keys for the platform-set client address: counted, never logged. */
  clientKey?: string
  aggregateKey?: string
  identityHash?: string
  chainId?: number
  giftId?: string
}

/**
 * The one entry point for a claim (C19 to C29). Runs every check in a fixed order, cheapest and local first, and
 * a check's reads are never made once an earlier check refused:
 * 1. parse the request with a strict schema ('bad_request', also for a network this server does not serve);
 * 2. the platform's country and region headers ('blocked_place');
 * 3. the declaration hash is DECLARATION_V1_HASH ('declaration_required');
 * 4. the sign-in token's shape, a compact JWT with a JSON header naming an algorithm and an expiry no more than
 *    60 seconds past by the server clock, with no request at all (tokenLooksValid, 'sign_in_required');
 * 5. the rate limit on the platform-set client address and on the block around it, its IPv4 /24 or IPv6 /48
 *    ('rate_limited', 'store_unavailable');
 * 6. the sign-in token, a Privy identity token verified with Privy's public keys and no more than an hour
 *    old ('sign_in_required', or 'linked_account_unsupported');
 * 7. the rate limit on the identity;
 * 8. the recipient is a sign-in wallet, or proven by a wallet proof for this gift ('recipient_not_own');
 * 9. the recipient's Coinbase country stamp on Base mainnet can only deny ('blocked_place');
 * 10. the gift at the latest block, and the key signature recovered strictly over its Claim digest must be the
 *     gift's claim key ('bad_key_signature');
 * 11. the gift's value at its creation block, from the one verdict cachedGiftValue stores per gift, against the
 *     caps ('over_cap', 'price_unavailable'), and a 'relayer' request needs a slot worth our gas
 *     ('gas_not_sponsored');
 * 12. one slot per person: a reservation under a nonce derived from the request, and under the sign-in's
 *     mailbox hash when an email sign-in named one, so two accounts on one mailbox are one person
 *     ('slot_taken'); a retry finds its own reservation 'held', and is refused while the record holds an
 *     approval whose deadline is not before chain time ('approval_pending') or a claim ('slot_taken'), and once
 *     every approval passed its deadline noteLapses records each 'wallet' approval the chain shows unclaimed as a
 *     lapse ('approval_pending' while the chain cannot show it yet); a person who holds the slot for another
 *     wallet has it released by releaseSlot when every approval for that wallet ended unclaimed, each 'wallet'
 *     one kept as a lapse, and the reservation is tried once more ('slot_taken' when it cannot be released). A
 *     'relayer' approval that ended unclaimed was ours to deliver, so it never counts as a lapse;
 * 13. the lapse rule, from the person's lapse record for this gift: MAX_LAPSES lapses get no more approvals
 *     ('lapsed_too_often'), and after one, chain time must pass the last lapsed deadline by
 *     LAPSE_COOLDOWN_SECONDS ('cooling_down');
 * 14. decideApproval reads the chain at one block and signs ('chain_refused:<its code>');
 * 15. the gift's approval ceiling, counted only once the approver said yes, so a request refused at any step
 *     above, a non-holder or a claimed recipient included, never spends it ('rate_limited');
 * 16. the approval is recorded in the store before anyone sees it, with the gift's slots left read at the
 *     decision's block, and refused when the gift's live approvals already fill them ('gift_full'); if the
 *     record fails it is dropped ('store_unavailable');
 * 17. 'wallet' returns the approval for the person's own wallet to submit; 'relayer' has relayClaim send it
 *     under the network's relayer lock, waiting up to RELAYER_LOCK_WAIT_MS for a busy one, and its nonce, gas
 *     ceiling and daily cap ('relayer_busy', 'relay_failed:<its code>'). A relay refused before anything was
 *     sent (refusedBeforeSend, or no lock at all) has its approval deleted by dropApproval and its reservation
 *     given back, so it holds no slot; one whose outcome is unknown after a send keeps them. Once the relayer
 *     gave its lock up, the slot is marked claimed when the chain shows the claim.
 * Steps 12 to 16 run under a lock per person and gift, so two requests at once cannot both pass the
 * live-approval check; the second is 'approval_pending'. A refusal at step 13, 14, 15 or 16 gives the
 * reservation back at once when no approval was ever recorded for it, so the person can name another wallet
 * straight away. Any unexpected failure refuses with the code of the step it happened in. A reply holds only its
 * own fields, and a refusal only a fixed public code (isPublicCode): details, RPC text and router text stay in
 * the log, which is written once per request through deps.log and never holds a token, email, key or signature.
 * Not covered: a relayer approval whose outcome is unknown after a send ('relay_failed:timeout', or an
 * unexpected failure inside the relay step) holds its slot until its deadline, though it never counts as a lapse
 * if it does not land; the gift ceiling is spent by an approval that recordApproval then refuses 'gift_full';
 * and a claim the person's own wallet submits is marked in the store only by a later releaseSlot.
 */
export async function handleClaimRequest(deps: GateDeps, input: unknown, meta: GateMeta): Promise<GateResult> {
  const keys = clientKeysOf(meta?.clientIp)
  const trail: Trail = { onThrow: 'bad_request', clientKey: keys?.address, aggregateKey: keys?.aggregate }
  let result: GateResult
  try {
    result = await runChecks(deps, input, meta, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${failureKind(error)}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  const reply = publicResult(result, trail)
  deps.log(logLine(reply, trail))
  return reply
}

// Lowercase words joined by "_", and at most one ":" between our step and the module's own code.
const PUBLIC_CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const MAX_PUBLIC_CODE_LENGTH = 64

/**
 * Whether `code` may be shown to a caller (standard 3, validate outputs like inputs): it has the shape of one
 * of our fixed refusal codes. That shape cannot carry a URL, a key, an address, a number or a sentence, so no
 * RPC or router text can leave in a reply, whatever a module upstream returns. It says nothing about whether
 * the code is one we meant; the types say that.
 */
export function isPublicCode(code: unknown): boolean {
  return typeof code === 'string' && code.length <= MAX_PUBLIC_CODE_LENGTH && PUBLIC_CODE.test(code)
}

// Rebuilt field by field, so nothing a module added to its answer reaches the caller. A refusal code without
// the public shape becomes the code of the step it came from, and the code itself is never logged either.
function publicResult(result: GateResult, trail: Trail): GateResult {
  if (result.kind === 'relayed') {
    return { kind: 'relayed', hash: result.hash, blockNumber: result.blockNumber, amount: result.amount }
  }
  if (result.kind === 'approved') return { kind: 'approved', approval: result.approval, deadline: result.deadline }
  if (isPublicCode(result.code)) return { kind: 'refused', code: result.code }
  trail.detail = 'unpublished_code'
  return { kind: 'refused', code: trail.onThrow }
}

/** The rate-limit keys for the platform-set client address, or undefined when it is not an IP address. */
export function clientKeysOf(clientIp: unknown): ClientAddressKeys | undefined {
  if (typeof clientIp !== 'string') return undefined
  try {
    return clientAddressKeys(clientIp, { ipv4Aggregate: true })
  } catch {
    return undefined
  }
}

async function runChecks(deps: GateDeps, input: unknown, meta: GateMeta, trail: Trail): Promise<GateResult> {
  const refused = (code: GateRefusal, detail?: string): GateResult => {
    if (detail !== undefined) trail.detail = detail
    return { kind: 'refused', code }
  }

  const request = parseClaimRequest(input)
  if (request === undefined) return refused('bad_request')
  const { chainId, giftId, recipient, path } = request
  trail.chainId = chainId
  trail.giftId = giftId.toString()
  const network = Object.hasOwn(deps.networks, chainId) ? deps.networks[chainId] : undefined
  if (network === undefined || network.client.chain?.id !== chainId) return refused('bad_request', 'network_not_served')
  const vault = getAddress(network.vault)

  trail.onThrow = 'blocked_place'
  const place = readPlatformCountry(meta.headers)
  const placeDecision = countryDecision(place.country, place.region)
  if (!placeDecision.allowed) return refused('blocked_place', placeDecision.reason)
  if (place.country === null) return refused('blocked_place', 'no_country')
  const country = place.country

  trail.onThrow = 'declaration_required'
  if (request.declarationHash !== DECLARATION_V1_HASH) return refused('declaration_required')

  // A string that cannot be a token is refused here, so junk never spends a store command or a signature check.
  trail.onThrow = 'sign_in_required'
  if (!tokenLooksValid(request.identityToken)) {
    return refused('sign_in_required', request.identityToken === '' ? 'no_token' : 'invalid_token')
  }

  trail.onThrow = 'rate_limited'
  const clientKey = trail.clientKey
  if (clientKey === undefined) return refused('rate_limited', 'no_client_address')
  const aggregate = trail.aggregateKey === undefined ? {} : { aggregateKey: trail.aggregateKey }
  const byAddress = await checkLimits(deps.limiters, { clientKey, ...aggregate })
  if (byAddress === 'limited') return refused('rate_limited', 'client_address')
  if (byAddress !== 'ok') return refused('store_unavailable', 'rate_limit')

  trail.onThrow = 'sign_in_required'
  const signIn = await checkSignIn({ privy: deps.privy, identityHashKey: deps.identityHashKey }, request.identityToken)
  if (signIn.kind !== 'ok') {
    return refused(signIn.reason === 'linked_account' ? 'linked_account_unsupported' : 'sign_in_required', signIn.reason)
  }
  const identityHash = signIn.identityHash
  trail.identityHash = identityHash

  trail.onThrow = 'rate_limited'
  const byPerson = await checkLimits({ ...deps.limiters, client: ALREADY_COUNTED }, { clientKey, identityHash })
  if (byPerson === 'limited') return refused('rate_limited', 'identity')
  if (byPerson !== 'ok') return refused('store_unavailable', 'rate_limit')

  trail.onThrow = 'recipient_not_own'
  let proof: WalletProofOutcome | undefined
  const isSignInWallet = signIn.wallets.some((wallet) => isAddressEqual(wallet, recipient))
  if (!isSignInWallet && request.walletProof !== undefined) {
    const chainNow = (await network.client.getBlock({ blockTag: 'latest' })).timestamp
    const result = await checkWalletProof(
      { store: deps.store, client: network.client },
      { chainId, vault, giftId, wallet: recipient, identityHash, ...request.walletProof },
      chainNow,
    )
    if (result === 'store_unavailable') return refused('store_unavailable', 'wallet_proof')
    proof = { wallet: recipient, identityHash, result }
  }
  if (!recipientIsOwn(signIn, recipient, proof)) return refused('recipient_not_own', proof?.result)

  trail.onThrow = 'blocked_place'
  const stamp = stampDecision(await readCountryStamp(deps.mainnetClient, recipient))
  if (!stamp.allowed) return refused('blocked_place', `stamp_${stamp.reason}`)

  const giftRef = { chainId, vault, giftId }
  trail.onThrow = 'price_unavailable'
  const gift = await readGift(network.client, vault, giftId)
  if (gift.state === GiftState.None) return refused('price_unavailable', 'no_such_gift')
  // C29: the gift's approval ceiling is shared by everyone claiming it, so a request must prove it saw the link
  // before it may count against that ceiling. decideApproval checks the signature again at its own block.
  trail.onThrow = 'bad_key_signature'
  const keySigner = await recoverStrict(claimDigest(moiDomain(chainId, vault), giftId, recipient), request.keySignature)
  if (keySigner === null || !isAddressEqual(keySigner, gift.claimKey)) return refused('bad_key_signature')

  trail.onThrow = 'price_unavailable'
  const value = await cachedGiftValue(
    { store: deps.store, mainnetClient: deps.mainnetClient, client: network.client, deployBlock: network.deployBlock },
    gift,
    giftRef,
  )
  if (value.kind === 'store_unavailable') return refused('store_unavailable', value.detail)
  if (value.kind !== 'priced') return refused('price_unavailable', value.detail)
  const caps = capsDecision(gift, value)
  if (!caps.allowed) return refused('over_cap', caps.reason)
  if (path === 'relayer' && !caps.sponsorGas) return refused('gas_not_sponsored')

  trail.onThrow = 'store_unavailable'
  const nonce = reservationNonce(deps.identityHashKey, { identityHash, chainId, vault, giftId, recipient })
  const lockName = personLockName(deps.identityHashKey, identityHash, chainId, vault, giftId)
  // C20: the mailbox goes into the same reservation, so one inbox behind two accounts still gets one slot.
  const slot = { chainId, vault, giftId, identityHash, recipient, nonce, ...(signIn.emailHash === undefined ? {} : { emailHash: signIn.emailHash }) }
  // A refusal after the reservation gives it back at once unless an approval was recorded for it, so the
  // store never keeps a slot for a request that got nothing.
  const giveBack = async (code: GateRefusal, detail?: string): Promise<GateResult> => {
    trail.slot = await dropReservation(deps.store, slot)
    return refused(code, detail)
  }
  const person = { chainId, vault, giftId, identityHash }
  const issued = await withLock(deps.store, lockName, PERSON_LOCK_TTL_MS, async (stillHeld) => {
    let reserved = await reserveSlot(deps.store, slot)
    if (reserved === 'taken_by_identity') {
      // C20: a person who named another wallet before may move on once every approval for it ended with no
      // claim on chain; releaseSlot decides that from the chain, keeps each wallet lapse on record, and anything
      // unclear keeps the old slot.
      const own = await readSlot(deps.store, person)
      if (own === 'store_unavailable') return refused('store_unavailable', 'slot_read')
      if (own !== undefined && own.status === 'pending' && own.recipient !== recipient) {
        const chainNow = (await network.client.getBlock({ blockTag: 'latest' })).timestamp
        const settled = await releaseSlot(deps.store, network.client, person, chainNow)
        if (settled !== 'released') return refused('slot_taken', `release_${settled}`)
        reserved = await reserveSlot(deps.store, slot)
      }
    }
    if (reserved === 'store_unavailable') return refused('store_unavailable', 'reserve')
    let chainNow: bigint | undefined
    if (reserved === 'held') {
      const record = await readSlot(deps.store, person)
      if (typeof record !== 'object') return refused('store_unavailable', 'slot_read')
      if (record.status === 'claimed') return refused('slot_taken', 'claimed')
      // A claim with deadline D can land in any block stamped D or earlier, and blocks share a second.
      trail.onThrow = 'approval_pending'
      const now = (await network.client.getBlock({ blockTag: 'latest' })).timestamp
      chainNow = now
      if (record.approvals.some((entry) => entry.deadline >= now)) return refused('approval_pending', 'live_approval')
      // C20: every approval for this slot has passed its deadline, so each 'wallet' one the chain shows unclaimed
      // is a lapse; it is put on record before the lapse rule below reads it.
      if (record.approvals.length > 0) {
        const noted = await noteLapses(deps.store, network.client, person, now)
        if (noted === 'claimed') return refused('slot_taken', 'claimed')
        if (noted !== 'noted') return refused('approval_pending', `lapse_${noted}`)
      }
    } else if (reserved !== 'reserved') {
      return refused('slot_taken', reserved)
    }

    // C20: a lapsed approval costs its person a wait, and two cost the gift, so nobody can keep a slot from
    // everyone else by taking approvals and letting them run out.
    trail.onThrow = 'store_unavailable'
    const lapses = await readLapses(deps.store, person)
    if (lapses === 'store_unavailable') return giveBack('store_unavailable', 'lapse_read')
    if (lapses.count >= MAX_LAPSES) return giveBack('lapsed_too_often')
    if (lapses.count > 0) {
      if (chainNow === undefined) {
        try {
          chainNow = (await network.client.getBlock({ blockTag: 'latest' })).timestamp
        } catch {
          return giveBack('chain_refused:upstream_error', 'chain_time')
        }
      }
      if (chainNow <= lapses.lastDeadline + LAPSE_COOLDOWN_SECONDS) return giveBack('cooling_down')
    }

    trail.onThrow = 'chain_refused:upstream_error'
    const decision = await decideApproval(
      { client: network.client, vault, approverAccount: network.approverAccount, store: deps.store },
      { giftId, recipient, keySignature: request.keySignature },
    )
    if (decision.kind === 'refuse') return giveBack(`chain_refused:${decision.code}`)

    // The slots left are read at the decision's own block, so they and its time describe one moment.
    let slotsLeft: number
    try {
      const atDecision = await network.client.readContract({
        address: vault,
        abi: giftVaultAbi,
        functionName: 'getGift',
        args: [giftId],
        blockNumber: decision.block.number,
      })
      slotsLeft = atDecision.slots - atDecision.claimed
    } catch {
      return giveBack('chain_refused:upstream_error', 'slots_left')
    }

    // C29: the gift's ceiling counts approvals handed out, so it is spent only now that the approver said yes,
    // and no refusal above, a non-holder or a claimed recipient included, ever touches it.
    trail.onThrow = 'rate_limited'
    const byGift = await checkLimits({ ...deps.limiters, client: ALREADY_COUNTED }, { clientKey, giftKey: `${chainId}:${giftId}` })
    if (byGift === 'limited') return giveBack('rate_limited', 'gift')
    if (byGift !== 'ok') return giveBack('store_unavailable', 'rate_limit')

    // C27: the record is written before the approval leaves this function, by the lock holder only.
    trail.onThrow = 'store_unavailable'
    if (!(await stillHeld())) return refused('store_unavailable', 'person_lock_lost')
    const recorded = await recordApproval(deps.store, {
      chainId,
      vault,
      giftId,
      identityHash,
      nonce,
      deadline: decision.deadline,
      path,
      approvalHash: keccak256(decision.approval),
      declarationHash: DECLARATION_V1_HASH,
      country,
      at: decision.block.timestamp,
      slotsLeft,
      readBlock: decision.block.number,
    })
    if (recorded === 'gift_full') return giveBack('gift_full')
    if (recorded !== 'recorded') return giveBack('store_unavailable', `record_${recorded}`)
    return { kind: 'approved', approval: decision.approval, deadline: decision.deadline } as const
  })
  if (!issued.ran) {
    return issued.reason === 'busy' ? refused('approval_pending', 'request_in_flight') : refused('store_unavailable', 'person_lock')
  }
  if (issued.value.kind !== 'approved') return issued.value
  const { approval, deadline } = issued.value
  if (path === 'wallet') return { kind: 'approved', approval, deadline }

  trail.onThrow = 'relay_failed:timeout'
  const relayer: RelayerDeps = { ...network.relayer, chainId, vault }
  const claim = { giftId, recipient, keySignature: request.keySignature, deadline, approval }
  // A drop launch queues its claims on the relayer lock, which each send holds only briefly, so a claim waits
  // its turn rather than being turned away.
  const relay = await withRelayerLock(relayer, (lock) => relayClaim(relayer, lock, claim), { waitMs: RELAYER_LOCK_WAIT_MS })
  // C20: an approval our relayer never sent can never land, so it gives back its live entry, its record and
  // its reservation at once, and the gift's slot is free for the next person.
  const unsent = async (code: GateRefusal, detail?: string): Promise<GateResult> => {
    const dropped = await dropApproval(deps.store, { ...person, approvalHash: keccak256(approval), deadline })
    trail.slot = dropped === 'dropped' ? await dropReservation(deps.store, slot) : dropped
    return refused(code, detail)
  }
  if (!relay.ran) return relay.reason === 'busy' ? unsent('relayer_busy') : unsent('store_unavailable', 'relayer_lock')
  const sent = relay.value
  if (sent.kind !== 'sent') {
    return refusedBeforeSend(sent.code) ? unsent(`relay_failed:${sent.code}`, sent.detail) : refused(`relay_failed:${sent.code}`, sent.detail)
  }
  // The relayer gave its lock up after the send, so the claim is marked here, from the chain, without it.
  trail.slot = await markClaimed(deps.store, network.client, person, sent.blockNumber)
  if (relay.lost) trail.detail = 'relayer_lock_lost'
  return { kind: 'relayed', hash: sent.hash, blockNumber: sent.blockNumber, amount: sent.claimed.amount }
}

/** How many times markClaimed asks for the latest block before it gives up on the node catching up. */
export const MARK_CLAIMED_ATTEMPTS = 5
const MARK_CLAIMED_PAUSE_MS = 400

// releaseSlot marks the slot claimed once the vault's hasClaimed is true at the latest block. A load-balanced
// RPC can answer from a node a block behind the receipt, so it first waits, briefly and boundedly, until the
// node has the claim's block. Anything else leaves the slot pending for a later releaseSlot to settle.
async function markClaimed(
  store: Store,
  client: GateChainReader,
  k: Readonly<{ chainId: number; vault: Address; giftId: bigint; identityHash: string }>,
  claimBlock: bigint,
): Promise<string> {
  try {
    for (let attempt = 1; (await client.getBlockNumber()) < claimBlock; attempt += 1) {
      if (attempt >= MARK_CLAIMED_ATTEMPTS) return 'claim_not_marked'
      await new Promise((resolve) => setTimeout(resolve, MARK_CLAIMED_PAUSE_MS))
    }
    const chainNow = (await client.getBlock({ blockTag: 'latest' })).timestamp
    const settled = await releaseSlot(store, client, k, chainNow)
    return settled === 'claimed' ? 'claimed' : 'claim_not_marked'
  } catch {
    return 'claim_not_marked'
  }
}

function logLine(result: GateResult, trail: Trail): GateLogLine {
  const fields: Record<string, string | number | undefined> = {
    event: result.kind === 'refused' ? 'claim_refused' : result.kind === 'approved' ? 'claim_approved' : 'claim_relayed',
    code: result.kind === 'refused' ? result.code : undefined,
    detail: trail.detail,
    slot: trail.slot,
    identityHash: trail.identityHash,
    chainId: trail.chainId,
    giftId: trail.giftId,
    deadline: result.kind === 'approved' ? result.deadline.toString() : undefined,
    txHash: result.kind === 'relayed' ? result.hash : undefined,
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as GateLogLine
}
