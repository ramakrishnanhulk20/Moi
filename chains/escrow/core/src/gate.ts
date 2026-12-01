import { createHmac } from 'node:crypto'
import { getAddress, isAddress, isAddressEqual, keccak256, maxUint256, maxUint64, type Address, type Hash, type Hex } from 'viem'
import { z } from 'zod'
import type {
  ChainAdapter,
  ClientAddressKeys,
  GiftValueReading,
  RegionRules,
  RelayRefusalCode,
  SharedServices,
  SignInResult,
  SlotRef,
  WalletProofResult,
} from './adapter.ts'
import { decideApproval, type RefusalCode } from './approver.ts'
import { parseAddress, vaultByAddress } from './registry.ts'
import { claimDigest, moiDomain, recoverStrict } from './typedData.ts'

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
  | `relay_failed:${RelayRefusalCode}`

/** `epoch` is the approvalEpoch() the approval was signed for: once the vault's moves, ask again. */
export type GateResult =
  | Readonly<{ kind: 'relayed'; hash: Hash; blockNumber: bigint; amount: bigint }>
  | Readonly<{ kind: 'approved'; approval: Hex; deadline: bigint; epoch: bigint }>
  | Readonly<{ kind: 'refused'; code: GateRefusal }>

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
  vault?: Address
  giftId?: string
  deadline?: string
  epoch?: string
  txHash?: string
}>

export type GateDeps = SharedServices &
  Readonly<{
    /** One per version 3 vault this server serves. */
    adapters: readonly ChainAdapter[]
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
/** The request's own size caps (V3-C53); the sign-in and the wallet proof hold their own too. */
export const MAX_IDENTITY_TOKEN_LENGTH = 4_096
export const MAX_WALLET_PROOF_SIGNATURE_BYTES = 8_192
/** How long a claim waits for a busy relayer, the longest today's relayer allows. */
export const RELAYER_WAIT_MS = 10_000
/** How many times markClaimed asks for the latest block before it gives up on the node catching up. */
export const MARK_CLAIMED_ATTEMPTS = 5
const MARK_CLAIMED_PAUSE_MS = 400

// V3-C47, as decided on 26 November 2026: at the creation block a personal gift is worth at most $105 and a drop
// at most $1,050, and Moi pays a slot's gas only when it was worth at least $0.50. Dollars carry 8 decimals.
export const PERSONAL_GIFT_CAP_USD8 = 10_500_000_000n
export const DROP_CAP_USD8 = 105_000_000_000n
export const SPONSOR_GAS_FLOOR_USD8 = 50_000_000n

const HEX32 = /^0x[0-9a-fA-F]{64}$/
const HASH_KEY = /^0x[0-9a-fA-F]{64}$/
const MAX_SLOTS = 500

const requestSchema = z.strictObject({
  chainId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  vault: z.string().max(42),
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
  chainId: number
  vault: Address
  giftId: bigint
  recipient: Address
  keySignature: Hex
  identityToken: string
  declarationHash: Hex
  path: 'relayer' | 'wallet'
  walletProof?: Readonly<{ nonce: Hex; expiresAt: bigint; signature: Hex }>
}>

// One parse for every value that later reaches a store key, a signature or the chain: ids as range-checked
// integers, the vault through the registry's one address parser (V3-C29), addresses checksummed, hex lowercased.
function parseClaimRequest(input: unknown): ClaimRequest | undefined {
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return undefined
  const r = parsed.data
  const vault = parseAddress(r.vault)
  const giftId = BigInt(r.giftId)
  if (vault === null || giftId > maxUint256) return undefined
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
    vault,
    giftId,
    recipient: getAddress(r.recipient),
    keySignature: r.keySignature.toLowerCase() as Hex,
    identityToken: r.identityToken,
    declarationHash: r.declarationHash.toLowerCase() as Hex,
    path: r.path,
    ...(walletProof === undefined ? {} : { walletProof }),
  }
}

/**
 * The adapter serving `vault` on `chainId`, or why there is none: 'unknown_vault' when the registry has no Moi
 * vault there, 'old_vault' for one of the vaults before version 3, 'network_not_served' when no single adapter
 * here serves it. The adapter's own address goes through the same parser as the request's (V3-C29).
 */
export function adapterFor<A extends Pick<ChainAdapter, 'chainId' | 'vault'>>(
  adapters: readonly A[],
  chainId: number,
  vault: Address,
): Readonly<{ adapter: A; vault: Address }> | 'unknown_vault' | 'old_vault' | 'network_not_served' {
  const record = vaultByAddress(chainId, vault)
  if (record === null) return 'unknown_vault'
  if (record.generation !== 'v3') return 'old_vault'
  const serving = (adapters ?? []).filter((a) => a.chainId === chainId && parseAddress(a.vault) === record.address)
  const [adapter] = serving
  return serving.length === 1 && adapter !== undefined ? { adapter, vault: record.address } : 'network_not_served'
}

export type RegionDecision =
  | Readonly<{ allowed: true }>
  | Readonly<{ allowed: false; reason: 'no_country' | 'blocked_country' | 'blocked_region' | 'no_rules' }>

const COUNTRY = /^[A-Z]{2}$/
const REGION = /^[A-Z0-9]{1,3}$/

/**
 * Whether a chain's region rules let this visitor through (V3-C26, V3-C49), for the two values readPlatformCountry
 * returned. Base's list and BNB Chain's union both run through here. A country that is not two upper-case letters,
 * null included, is 'no_country'. A blocked country is 'blocked_country'. In a country with blocked regions, a
 * blocked region is 'blocked_region', and so is a missing or malformed region, because the visitor could be in one
 * of them. Rules that are not a set and a map are 'no_rules'. Every answer but { allowed: true } refuses.
 * Not covered: it reads network location only, so a VPN beats it (N4).
 */
export function regionDecision(rules: RegionRules, country: string | null, region: string | null): RegionDecision {
  if (!(rules?.blockedCountries instanceof Set) || !(rules.blockedRegions instanceof Map)) return { allowed: false, reason: 'no_rules' }
  if (typeof country !== 'string' || !COUNTRY.test(country)) return { allowed: false, reason: 'no_country' }
  if (rules.blockedCountries.has(country)) return { allowed: false, reason: 'blocked_country' }
  const regions = rules.blockedRegions.get(country)
  if (regions !== undefined && (typeof region !== 'string' || !REGION.test(region) || regions.has(region))) {
    return { allowed: false, reason: 'blocked_region' }
  }
  return { allowed: true }
}

export type CapsDecision =
  | Readonly<{ allowed: true; sponsorGas: boolean }>
  | Readonly<{ allowed: false; reason: 'over_personal_cap' | 'over_drop_cap' | 'malformed_value' }>

/**
 * The V3-C47 caps for a gift of `slots` valued at its creation block. A personal gift (one slot) may be worth at
 * most PERSONAL_GIFT_CAP_USD8 and a drop at most DROP_CAP_USD8, each limit itself allowed; within them sponsorGas
 * is true only when one slot was worth at least SPONSOR_GAS_FLOOR_USD8. Anything but a priced reading of whole
 * non-negative dollars for 1 to 500 slots is 'malformed_value', so a bad reading can never pass as allowed.
 */
export function capsDecision(slots: number, value: GiftValueReading): CapsDecision {
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) return { allowed: false, reason: 'malformed_value' }
  if (value?.kind !== 'priced') return { allowed: false, reason: 'malformed_value' }
  const { totalUsd8, perSlotUsd8 } = value
  if (typeof totalUsd8 !== 'bigint' || typeof perSlotUsd8 !== 'bigint' || totalUsd8 < 0n || perSlotUsd8 < 0n) {
    return { allowed: false, reason: 'malformed_value' }
  }
  if (slots === 1 ? totalUsd8 > PERSONAL_GIFT_CAP_USD8 : totalUsd8 > DROP_CAP_USD8) {
    return { allowed: false, reason: slots === 1 ? 'over_personal_cap' : 'over_drop_cap' }
  }
  return { allowed: true, sponsorGas: perSlotUsd8 >= SPONSOR_GAS_FLOOR_USD8 }
}

function hmacHex(key: `0x${string}`, message: string): string {
  if (typeof key !== 'string' || !HASH_KEY.test(key)) throw new TypeError('The identity hashing key is malformed.')
  return createHmac('sha256', Buffer.from(key.slice(2), 'hex')).update(message, 'utf8').digest('hex')
}

/**
 * The reservation nonce for one person, gift and recipient: HMAC-SHA256 under the identity hashing key of
 * `identityHash|chainId|vault|giftId|recipient`, addresses and the hash in lowercase, as 64 hex characters. The
 * same request always gives the same nonce, so a retry finds its own reservation 'held' instead of a second slot,
 * and nobody without the key can predict another person's nonce. Throws on a malformed key.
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

// Lowercase words joined by "_", and at most one ":" between our step and the module's own code.
const PUBLIC_CODE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+(?:_[a-z]+)*)?$/
const MAX_PUBLIC_CODE_LENGTH = 64

/**
 * Whether `code` may be shown to a caller: it has the shape of one of our fixed refusal codes. That shape cannot
 * carry a URL, a key, an address, a number or a sentence, so no RPC or relayer text can leave in a reply, whatever
 * an adapter returns. It says nothing about whether the code is one we meant; the types say that.
 */
export function isPublicCode(code: unknown): boolean {
  return typeof code === 'string' && code.length <= MAX_PUBLIC_CODE_LENGTH && PUBLIC_CODE.test(code)
}

// An adapter's detail is logged only when it is short plain text with no "/", so no URL, with its key, can reach
// the log through one.
const LOG_DETAIL = /^[A-Za-z0-9 _:.,()-]{1,160}$/

/** A detail an adapter supplied, as it may be logged: itself when it is short plain text, else a fixed word. */
export function loggableDetail(detail: unknown): string {
  return typeof detail === 'string' && LOG_DETAIL.test(detail) ? detail : 'unloggable_detail'
}

/** The rate-limit keys for the platform-set client address, or undefined when it is not one IP address. */
export function clientKeysOf(
  clientAddress: SharedServices['clientAddress'],
  clientIp: unknown,
  ipv4Aggregate: boolean,
): ClientAddressKeys | undefined {
  if (typeof clientIp !== 'string') return undefined
  try {
    return clientAddress(clientIp, { ipv4Aggregate })
  } catch {
    return undefined
  }
}

/**
 * Whether `recipient` is the signed-in person's own wallet: one of the sign-in's wallets, or an outside wallet an
 * 'ok' wallet proof showed for exactly this recipient and this person. A sign-in that did not pass owns nothing.
 */
function recipientIsOwn(signIn: SignInResult, recipient: Address, proof?: Readonly<{ wallet: Address; identityHash: string; result: WalletProofResult }>) {
  if (signIn.kind !== 'ok') return false
  if (signIn.wallets.some((wallet) => typeof wallet === 'string' && isAddress(wallet) && isAddressEqual(wallet, recipient))) return true
  return (
    proof !== undefined &&
    proof.result === 'ok' &&
    isAddressEqual(proof.wallet, recipient) &&
    proof.identityHash.toLowerCase() === signIn.identityHash.toLowerCase()
  )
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
  vault?: Address
  giftId?: string
}

/**
 * The one entry point for a claim on a version 3 vault. Runs every check in today's fixed order, cheapest and
 * local first, and a check's reads are never made once an earlier check refused:
 * 1. parse the request with a strict schema; the vault it names must be one of Moi's version 3 vaults in the
 *    registry, served here by exactly one adapter ('bad_request');
 * 2. the platform's country and region against that chain's own region rules ('blocked_place');
 * 3. the declaration hash is that chain's ('declaration_required');
 * 4. the sign-in token's shape, with no request ('sign_in_required');
 * 5. the rate limit on the platform-set client address and the block around it ('rate_limited',
 *    'store_unavailable');
 * 6. the sign-in itself ('sign_in_required', or 'linked_account_unsupported');
 * 7. the rate limit on the identity;
 * 8. the recipient is a sign-in wallet, or proven by a wallet proof for this gift ('recipient_not_own');
 * 9. the recipient's country stamp, where the chain has one, can only deny ('blocked_place');
 * 10. the gift at the latest block, and the key signature over the v3 Claim digest is its claim key
 *     ('bad_key_signature');
 * 11. the gift's value at its creation block against the caps ('over_cap', 'price_unavailable'), and a 'relayer'
 *     request needs a slot worth our gas ('gas_not_sponsored');
 * 12. the store proves its history is intact, before any reservation (V3-C82, 'store_unavailable');
 * 13. one slot per person, under a lock per person and gift: the reservation, its 'held' retries, the live
 *     approval check, the lapses noted from the chain, and a slot held for another wallet released once every
 *     approval for it ended unclaimed ('slot_taken', 'approval_pending'); a lapse is charged only for a 'wallet'
 *     approval signed for the vault's current epoch, so one killed by a stop or a rotation costs nobody;
 * 14. the lapse rule ('lapsed_too_often', 'cooling_down');
 * 15. decideApproval reads the chain at one block and signs for the epoch read there ('chain_refused:<code>');
 * 16. the gift's approval ceiling, counted only once the approver said yes ('rate_limited');
 * 17. the approval, with its epoch, the chain's declaration hash and the country, is recorded before anyone sees
 *     it, against the slots left at the decision's block ('gift_full', 'store_unavailable');
 * 18. 'wallet' returns it; 'relayer' has the chain's relayer send it under its lock, and an approval it never sent
 *     gives back its record and reservation at once. Once the relayer gave its lock up, the slot is marked claimed
 *     when the chain shows the claim.
 * A refusal at step 14 to 17 gives the reservation back when no approval was ever recorded for it. Any unexpected
 * failure refuses with the code of the step it happened in. A reply holds only its own fields, a refusal only a
 * fixed public code; details stay in the log, written once per request, never with a token, email, key or
 * signature. Not covered: a relayed approval whose outcome is unknown after a send holds its slot until its
 * deadline, and a claim the person's own wallet submits is marked in the store only by a later release.
 */
export async function handleClaimRequest(deps: GateDeps, input: unknown, meta: GateMeta): Promise<GateResult> {
  const keys = clientKeysOf(deps.clientAddress, meta?.clientIp, true)
  const trail: Trail = { onThrow: 'bad_request', clientKey: keys?.address, aggregateKey: keys?.aggregate }
  let result: GateResult
  try {
    result = await runChecks(deps, input, meta, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${loggableDetail(deps.failureKind(error))}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  const reply = publicResult(result, trail)
  deps.log(logLine(reply, trail))
  return reply
}

// Rebuilt field by field, so nothing an adapter added to its answer reaches the caller. A refusal code without
// the public shape becomes the code of the step it came from, and the code itself is never logged either.
function publicResult(result: GateResult, trail: Trail): GateResult {
  if (result.kind === 'relayed') return { kind: 'relayed', hash: result.hash, blockNumber: result.blockNumber, amount: result.amount }
  if (result.kind === 'approved') return { kind: 'approved', approval: result.approval, deadline: result.deadline, epoch: result.epoch }
  if (isPublicCode(result.code)) return { kind: 'refused', code: result.code }
  trail.detail = 'unpublished_code'
  return { kind: 'refused', code: trail.onThrow }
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
  const served = adapterFor(deps.adapters, chainId, request.vault)
  if (typeof served === 'string') return refused('bad_request', served)
  const { adapter, vault } = served
  trail.vault = vault
  const { reads, slots } = adapter

  trail.onThrow = 'blocked_place'
  const place = deps.platformCountry(meta.headers)
  const placeDecision = regionDecision(adapter.rules.regions, place.country, place.region)
  if (!placeDecision.allowed) return refused('blocked_place', placeDecision.reason)
  if (typeof place.country !== 'string') return refused('blocked_place', 'no_country')
  const country = place.country

  trail.onThrow = 'declaration_required'
  const declarationHash = adapter.rules.declarationHash
  if (typeof declarationHash !== 'string' || !HEX32.test(declarationHash)) return refused('declaration_required', 'no_declaration')
  if (request.declarationHash !== declarationHash.toLowerCase()) return refused('declaration_required')

  // A string that cannot be a token is refused here, so junk never spends a store command or a signature check.
  trail.onThrow = 'sign_in_required'
  if (!deps.signIn.tokenLooksValid(request.identityToken)) {
    return refused('sign_in_required', request.identityToken === '' ? 'no_token' : 'invalid_token')
  }

  trail.onThrow = 'rate_limited'
  const clientKey = trail.clientKey
  if (clientKey === undefined) return refused('rate_limited', 'no_client_address')
  const aggregate = trail.aggregateKey === undefined ? {} : { aggregateKey: trail.aggregateKey }
  const byAddress = await deps.limits.checkLimits({ clientKey, ...aggregate })
  if (byAddress === 'limited') return refused('rate_limited', 'client_address')
  if (byAddress !== 'ok') return refused('store_unavailable', 'rate_limit')

  trail.onThrow = 'sign_in_required'
  const signIn = await deps.signIn.checkSignIn(request.identityToken)
  if (signIn?.kind !== 'ok') {
    const reason = signIn?.reason
    return refused(reason === 'linked_account' ? 'linked_account_unsupported' : 'sign_in_required', loggableDetail(reason))
  }
  const identityHash = signIn.identityHash
  if (typeof identityHash !== 'string' || !HEX32.test(identityHash)) return refused('sign_in_required', 'malformed_identity')
  trail.identityHash = identityHash

  trail.onThrow = 'rate_limited'
  const byPerson = await deps.limits.checkLimits({ clientKey, identityHash }, { clientCounted: true })
  if (byPerson === 'limited') return refused('rate_limited', 'identity')
  if (byPerson !== 'ok') return refused('store_unavailable', 'rate_limit')

  trail.onThrow = 'recipient_not_own'
  let proof: Readonly<{ wallet: Address; identityHash: string; result: WalletProofResult }> | undefined
  const isSignInWallet = signIn.wallets.some((wallet) => isAddressEqual(wallet, recipient))
  if (!isSignInWallet && request.walletProof !== undefined) {
    const chainNow = (await reads.latestBlock()).timestamp
    const result = await adapter.walletProof.checkWalletProof(
      { chainId, vault, giftId, wallet: recipient, identityHash, ...request.walletProof },
      chainNow,
    )
    if (result === 'store_unavailable') return refused('store_unavailable', 'wallet_proof')
    proof = { wallet: recipient, identityHash, result }
  }
  if (!recipientIsOwn(signIn, recipient, proof)) return refused('recipient_not_own', proof === undefined ? undefined : loggableDetail(proof.result))

  // V3-C50: a stamp can only deny, so anything but a clear yes is a no.
  if (adapter.countryStamp !== undefined) {
    trail.onThrow = 'blocked_place'
    const stamp = await adapter.countryStamp(recipient)
    if (stamp?.allowed !== true) return refused('blocked_place', `stamp_${loggableDetail(stamp?.allowed === false ? stamp.reason : 'malformed')}`)
  }

  const giftRef = { chainId, vault, giftId }
  trail.onThrow = 'price_unavailable'
  const gift = await reads.readGift(vault, giftId)
  if (gift.state === 'None') return refused('price_unavailable', 'no_such_gift')
  // The gift's approval ceiling is shared by everyone claiming it, so a request must prove it saw the link before
  // it may count against that ceiling. decideApproval checks the signature again at its own block.
  trail.onThrow = 'bad_key_signature'
  const keySigner = await recoverStrict(claimDigest(moiDomain(chainId, vault), giftId, recipient), request.keySignature)
  if (keySigner === null || !isAddressEqual(keySigner, gift.claimKey)) return refused('bad_key_signature')

  trail.onThrow = 'price_unavailable'
  const value = await adapter.valueAtCreation(gift, giftRef)
  if (value?.kind === 'store_unavailable') return refused('store_unavailable', loggableDetail(value.detail))
  if (value?.kind !== 'priced') return refused('price_unavailable', loggableDetail(value?.detail))
  const caps = capsDecision(gift.slots, value)
  if (!caps.allowed) return refused(caps.reason === 'malformed_value' ? 'price_unavailable' : 'over_cap', caps.reason)
  if (path === 'relayer' && !caps.sponsorGas) return refused('gas_not_sponsored')

  // V3-C82: a flushed or restored store has forgotten who took which slot, so nothing is reserved on it.
  trail.onThrow = 'store_unavailable'
  const history = await slots.historyIntact()
  if (history !== 'intact') return refused('store_unavailable', history === 'lost' ? 'history_lost' : 'history_unavailable')

  const nonce = reservationNonce(deps.identityHashKey, { identityHash, chainId, vault, giftId, recipient })
  const lockName = personLockName(deps.identityHashKey, identityHash, chainId, vault, giftId)
  // The mailbox goes into the same reservation, so one inbox behind two accounts still gets one slot.
  const slot = { chainId, vault, giftId, identityHash, recipient, nonce, ...(signIn.emailHash === undefined ? {} : { emailHash: signIn.emailHash }) }
  // A refusal after the reservation gives it back at once unless an approval was recorded for it, so the store
  // never keeps a slot for a request that got nothing.
  const giveBack = async (code: GateRefusal, detail?: string): Promise<GateResult> => {
    trail.slot = await slots.dropReservation(slot)
    return refused(code, detail)
  }
  const person: SlotRef = { chainId, vault, giftId, identityHash }
  const epochAt = async (blockNumber: bigint) => (await reads.approverState(vault, blockNumber)).epoch
  const issued = await slots.withLock(lockName, PERSON_LOCK_TTL_MS, async (stillHeld) => {
    let reserved = await slots.reserveSlot(slot)
    if (reserved === 'taken_by_identity') {
      // A person who named another wallet before may move on once every approval for it ended with no claim on
      // chain; releaseSlot decides that from the chain, keeps each charged lapse, and anything unclear keeps it.
      const own = await slots.readSlot(person)
      if (own === 'store_unavailable') return refused('store_unavailable', 'slot_read')
      if (own !== undefined && own.status === 'pending' && own.recipient !== recipient) {
        const latest = await reads.latestBlock()
        const settled = await slots.releaseSlot(person, latest.timestamp, await epochAt(latest.number))
        if (settled !== 'released') return refused('slot_taken', `release_${loggableDetail(settled)}`)
        reserved = await slots.reserveSlot(slot)
      }
    }
    if (reserved === 'store_unavailable') return refused('store_unavailable', 'reserve')
    let chainNow: bigint | undefined
    if (reserved === 'held') {
      const record = await slots.readSlot(person)
      if (typeof record !== 'object') return refused('store_unavailable', 'slot_read')
      if (record.status === 'claimed') return refused('slot_taken', 'claimed')
      // A claim with deadline D can land in any block stamped D or earlier, and blocks share a second.
      trail.onThrow = 'approval_pending'
      const latest = await reads.latestBlock()
      chainNow = latest.timestamp
      const now = latest.timestamp
      if (record.approvals.some((entry) => entry.deadline >= now)) return refused('approval_pending', 'live_approval')
      // Every approval for this slot has passed its deadline, so each charged one the chain shows unclaimed is a
      // lapse; it is put on record before the lapse rule below reads it.
      if (record.approvals.length > 0) {
        const noted = await slots.noteLapses(person, now, await epochAt(latest.number))
        if (noted === 'claimed') return refused('slot_taken', 'claimed')
        if (noted !== 'noted') return refused('approval_pending', `lapse_${loggableDetail(noted)}`)
      }
    } else if (reserved !== 'reserved') {
      return refused('slot_taken', loggableDetail(reserved))
    }

    // A lapsed approval costs its person a wait, and two cost the gift, so nobody can keep a slot from everyone
    // else by taking approvals and letting them run out.
    trail.onThrow = 'store_unavailable'
    const lapses = await slots.readLapses(person)
    if (lapses === 'store_unavailable') return giveBack('store_unavailable', 'lapse_read')
    if (lapses.count >= MAX_LAPSES) return giveBack('lapsed_too_often')
    if (lapses.count > 0) {
      if (chainNow === undefined) {
        try {
          chainNow = (await reads.latestBlock()).timestamp
        } catch {
          return giveBack('chain_refused:upstream_error', 'chain_time')
        }
      }
      if (chainNow <= lapses.lastDeadline + LAPSE_COOLDOWN_SECONDS) return giveBack('cooling_down')
    }

    trail.onThrow = 'chain_refused:upstream_error'
    const decision = await decideApproval(adapter, { giftId, recipient, keySignature: request.keySignature })
    if (decision.kind === 'refuse') return giveBack(`chain_refused:${decision.code}`)

    // The slots left are read at the decision's own block, so they and its time describe one moment.
    let slotsLeft: number
    try {
      const atDecision = await reads.readGift(vault, giftId, decision.block.number)
      slotsLeft = atDecision.slots - atDecision.claimed
    } catch {
      return giveBack('chain_refused:upstream_error', 'slots_left')
    }

    // The ceiling counts approvals handed out, so it is spent only now the approver said yes, and no refusal above,
    // a non-holder or a claimed recipient included, ever touches it.
    trail.onThrow = 'rate_limited'
    const byGift = await deps.limits.checkLimits({ clientKey, giftKey: `${chainId}:${giftId}` }, { clientCounted: true })
    if (byGift === 'limited') return giveBack('rate_limited', 'gift')
    if (byGift !== 'ok') return giveBack('store_unavailable', 'rate_limit')

    // The record is written before the approval leaves this function, by the lock holder only.
    trail.onThrow = 'store_unavailable'
    if (!(await stillHeld())) return refused('store_unavailable', 'person_lock_lost')
    const recorded = await slots.recordApproval({
      chainId,
      vault,
      giftId,
      identityHash,
      nonce,
      deadline: decision.deadline,
      path,
      approvalHash: keccak256(decision.approval),
      declarationHash: declarationHash.toLowerCase(),
      country,
      at: decision.block.timestamp,
      epoch: decision.epoch,
      slotsLeft,
      readBlock: decision.block.number,
    })
    if (recorded === 'gift_full') return giveBack('gift_full')
    if (recorded !== 'recorded') return giveBack('store_unavailable', `record_${loggableDetail(recorded)}`)
    return { kind: 'approved', approval: decision.approval, deadline: decision.deadline, epoch: decision.epoch } as const
  })
  if (!issued.ran) {
    return issued.reason === 'busy' ? refused('approval_pending', 'request_in_flight') : refused('store_unavailable', 'person_lock')
  }
  if (issued.value.kind !== 'approved') return issued.value
  const { approval, deadline, epoch } = issued.value
  if (path === 'wallet') return { kind: 'approved', approval, deadline, epoch }

  trail.onThrow = 'relay_failed:timeout'
  const relayer = adapter.relayer
  const claim = { giftId, recipient, keySignature: request.keySignature, deadline, approval }
  // A drop launch queues its claims on the relayer lock, which each send holds only briefly, so a claim waits its
  // turn rather than being turned away.
  const relay = await relayer.withRelayerLock((lock) => relayer.relayClaim(lock, claim), { waitMs: RELAYER_WAIT_MS })
  // An approval our relayer never sent can never land, so it gives back its live entry, its record and its
  // reservation at once, and the gift's slot is free for the next person.
  const unsent = async (code: GateRefusal, detail?: string): Promise<GateResult> => {
    const dropped = await slots.dropApproval({ ...person, approvalHash: keccak256(approval), deadline })
    trail.slot = dropped === 'dropped' ? await slots.dropReservation(slot) : dropped
    return refused(code, detail)
  }
  if (!relay.ran) return relay.reason === 'busy' ? unsent('relayer_busy') : unsent('store_unavailable', 'relayer_lock')
  const sent = relay.value
  if (sent.kind !== 'sent') {
    const detail = sent.detail === undefined ? undefined : loggableDetail(sent.detail)
    return relayer.refusedBeforeSend(sent.code) ? unsent(`relay_failed:${sent.code}`, detail) : refused(`relay_failed:${sent.code}`, detail)
  }
  // The relayer gave its lock up after the send, so the claim is marked here, from the chain, without it.
  trail.slot = await markClaimed(adapter, person, sent.blockNumber, epoch)
  if (relay.lost) trail.detail = 'relayer_lock_lost'
  return { kind: 'relayed', hash: sent.hash, blockNumber: sent.blockNumber, amount: sent.claimed.amount }
}

// releaseSlot marks the slot claimed once the vault's hasClaimed is true at the latest block. A load-balanced RPC
// can answer from a node a block behind the receipt, so it first waits, briefly and boundedly, until the node has
// the claim's block. Anything else leaves the slot pending for a later release to settle.
async function markClaimed(adapter: ChainAdapter, person: SlotRef, claimBlock: bigint, epoch: bigint): Promise<string> {
  try {
    for (let attempt = 1; (await adapter.reads.blockNumber()) < claimBlock; attempt += 1) {
      if (attempt >= MARK_CLAIMED_ATTEMPTS) return 'claim_not_marked'
      await new Promise((resolve) => setTimeout(resolve, MARK_CLAIMED_PAUSE_MS))
    }
    const chainNow = (await adapter.reads.latestBlock()).timestamp
    return (await adapter.slots.releaseSlot(person, chainNow, epoch)) === 'claimed' ? 'claimed' : 'claim_not_marked'
  } catch {
    return 'claim_not_marked'
  }
}

function logLine(result: GateResult, trail: Trail): GateLogLine {
  const fields: Record<string, string | number | undefined> = {
    event: result.kind === 'refused' ? 'claim_refused' : result.kind === 'approved' ? 'claim_approved' : 'claim_relayed',
    code: result.kind === 'refused' ? result.code : undefined,
    detail: trail.detail,
    slot: trail.slot === undefined ? undefined : loggableDetail(trail.slot),
    identityHash: trail.identityHash,
    chainId: trail.chainId,
    vault: trail.vault,
    giftId: trail.giftId,
    deadline: result.kind === 'approved' ? result.deadline.toString() : undefined,
    epoch: result.kind === 'approved' ? result.epoch.toString() : undefined,
    txHash: result.kind === 'relayed' ? result.hash : undefined,
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as GateLogLine
}
