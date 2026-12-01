import { getAddress, isAddress, isAddressEqual, maxUint256, maxUint64, zeroAddress, type Address } from 'viem'
import { z } from 'zod'
import { walletProofTypes, type ChainAdapter, type SharedServices, type WalletProofTypedData } from './adapter.ts'
import { adapterFor, clientKeysOf, isPublicCode, loggableDetail, MAX_IDENTITY_TOKEN_LENGTH, regionDecision } from './gate.ts'
import { parseAddress } from './registry.ts'

export type WalletChallengeRefusal =
  | 'bad_request'
  | 'blocked_place'
  | 'rate_limited'
  | 'store_unavailable'
  | 'sign_in_required'
  | 'linked_account_unsupported'
  | 'proof_not_needed'
  | 'chain_unavailable'

export type WalletChallengeResult =
  | Readonly<{ kind: 'challenge'; typedData: WalletProofTypedData }>
  | Readonly<{ kind: 'refused'; code: WalletChallengeRefusal }>

/**
 * One line per request. Never the token, never the nonce, which is the one thing the wallet must be shown, and
 * never the client address (V3-C51).
 */
export type WalletChallengeLogLine = Readonly<{
  event: 'wallet_challenge_issued' | 'wallet_challenge_refused'
  code?: WalletChallengeRefusal
  detail?: string
  identityHash?: string
  chainId?: number
  vault?: Address
  giftId?: string
}>

export type WalletChallengeDeps = Pick<SharedServices, 'signIn' | 'limits' | 'clientAddress' | 'platformCountry' | 'failureKind'> &
  Readonly<{
    adapters: readonly Pick<ChainAdapter, 'chainId' | 'vault' | 'reads' | 'rules' | 'walletProof'>[]
    log: (line: WalletChallengeLogLine) => void
  }>

export type WalletChallengeMeta = Readonly<{ headers: Headers; clientIp: string }>

const requestSchema = z.strictObject({
  chainId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  vault: z.string().max(42),
  giftId: z.string().max(78).regex(/^[1-9][0-9]*$/),
  wallet: z.string().max(42).refine((value) => isAddress(value)),
  identityToken: z.string().max(MAX_IDENTITY_TOKEN_LENGTH),
})

const HEX32 = /^0x[0-9a-f]{64}$/

type Trail = {
  onThrow: WalletChallengeRefusal
  detail?: string
  /** The rate limiter's key for the platform-set client address: counted, never logged. */
  clientKey?: string
  identityHash?: string
  chainId?: number
  vault?: Address
  giftId?: string
}

/**
 * Starts the outside-wallet path of a claim on a version 3 vault: a signed-in person asks for the one-time
 * message their own wallet must sign to show it is theirs, for one gift of one vault. The checks run cheapest
 * first, as in the claim gate, and a check's reads are never made once an earlier check refused:
 * 1. parse the request with a strict schema; the vault must be one of Moi's version 3 vaults served here
 *    ('bad_request', also for the zero address);
 * 2. the platform's country and region against that chain's region rules ('blocked_place');
 * 3. the sign-in token's shape, with no request ('sign_in_required');
 * 4. the rate limit on the platform-set client address and the block around it ('rate_limited',
 *    'store_unavailable');
 * 5. the sign-in ('sign_in_required', or 'linked_account_unsupported');
 * 6. the rate limit on the identity;
 * 7. a wallet that is already one of the sign-in's own needs no proof ('proof_not_needed');
 * 8. chain time from the vault's chain, never the server clock ('chain_unavailable');
 * 9. the chain's wallet proof stores the challenge and returns the message ('store_unavailable'), which is
 *    handed out only when it names exactly this chain, vault, gift and wallet.
 * The declaration is asked for at the claim itself, which nothing gets past without it. A reply holds only its
 * own fields, a refusal only a fixed public code; details stay in the log, written once per request.
 */
export async function handleWalletChallengeRequest(
  deps: WalletChallengeDeps,
  input: unknown,
  meta: WalletChallengeMeta,
): Promise<WalletChallengeResult> {
  const keys = clientKeysOf(deps.clientAddress, meta?.clientIp, true)
  const trail: Trail = { onThrow: 'bad_request', clientKey: keys?.address }
  let result: WalletChallengeResult
  try {
    result = await runChecks(deps, input, meta, keys?.aggregate, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${loggableDetail(deps.failureKind(error))}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  let reply: WalletChallengeResult
  if (result.kind === 'challenge') reply = { kind: 'challenge', typedData: result.typedData }
  else if (isPublicCode(result.code)) reply = { kind: 'refused', code: result.code }
  else {
    trail.detail = 'unpublished_code'
    reply = { kind: 'refused', code: trail.onThrow }
  }
  const fields: Record<string, string | number | undefined> = {
    event: reply.kind === 'challenge' ? 'wallet_challenge_issued' : 'wallet_challenge_refused',
    code: reply.kind === 'refused' ? reply.code : undefined,
    detail: trail.detail,
    identityHash: trail.identityHash,
    chainId: trail.chainId,
    vault: trail.vault,
    giftId: trail.giftId,
  }
  deps.log(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as WalletChallengeLogLine)
  return reply
}

async function runChecks(
  deps: WalletChallengeDeps,
  input: unknown,
  meta: WalletChallengeMeta,
  aggregateKey: string | undefined,
  trail: Trail,
): Promise<WalletChallengeResult> {
  const refused = (code: WalletChallengeRefusal, detail?: string): WalletChallengeResult => {
    if (detail !== undefined) trail.detail = detail
    return { kind: 'refused', code }
  }

  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return refused('bad_request')
  const { chainId, identityToken } = parsed.data
  const requestedVault = parseAddress(parsed.data.vault)
  const giftId = BigInt(parsed.data.giftId)
  if (requestedVault === null || giftId > maxUint256) return refused('bad_request')
  // One parsed form of the wallet feeds the comparison, the store key and the message.
  const wallet: Address = getAddress(parsed.data.wallet)
  if (wallet === zeroAddress) return refused('bad_request', 'zero_wallet')
  trail.chainId = chainId
  trail.giftId = giftId.toString()
  const served = adapterFor(deps.adapters, chainId, requestedVault)
  if (typeof served === 'string') return refused('bad_request', served)
  const { adapter, vault } = served
  trail.vault = vault

  trail.onThrow = 'blocked_place'
  const place = deps.platformCountry(meta.headers)
  const placeDecision = regionDecision(adapter.rules.regions, place.country, place.region)
  if (!placeDecision.allowed) return refused('blocked_place', placeDecision.reason)

  trail.onThrow = 'sign_in_required'
  if (!deps.signIn.tokenLooksValid(identityToken)) return refused('sign_in_required', identityToken === '' ? 'no_token' : 'invalid_token')

  trail.onThrow = 'rate_limited'
  const clientKey = trail.clientKey
  if (clientKey === undefined) return refused('rate_limited', 'no_client_address')
  const byAddress = await deps.limits.checkLimits({ clientKey, ...(aggregateKey === undefined ? {} : { aggregateKey }) })
  if (byAddress === 'limited') return refused('rate_limited', 'client_address')
  if (byAddress !== 'ok') return refused('store_unavailable', 'rate_limit')

  trail.onThrow = 'sign_in_required'
  const signIn = await deps.signIn.checkSignIn(identityToken)
  if (signIn?.kind !== 'ok') {
    const reason = signIn?.reason
    return refused(reason === 'linked_account' ? 'linked_account_unsupported' : 'sign_in_required', loggableDetail(reason))
  }
  const identityHash = signIn.identityHash
  trail.identityHash = identityHash

  trail.onThrow = 'rate_limited'
  const byPerson = await deps.limits.checkLimits({ clientKey, identityHash }, { clientCounted: true })
  if (byPerson === 'limited') return refused('rate_limited', 'identity')
  if (byPerson !== 'ok') return refused('store_unavailable', 'rate_limit')

  if (signIn.wallets.some((own) => isAddressEqual(own, wallet))) return refused('proof_not_needed')

  trail.onThrow = 'chain_unavailable'
  let chainNow: bigint
  try {
    chainNow = (await adapter.reads.latestBlock()).timestamp
  } catch {
    return refused('chain_unavailable', 'latest_block')
  }
  if (typeof chainNow !== 'bigint') return refused('chain_unavailable', 'latest_block')

  trail.onThrow = 'store_unavailable'
  const issued = await adapter.walletProof.issueWalletChallenge({ chainId, vault, giftId, wallet, identityHash }, chainNow)
  if (issued === 'store_unavailable') return refused('store_unavailable', 'challenge')
  const typedData = exactChallenge(issued, { chainId, vault, giftId, wallet })
  if (typedData === undefined) return refused('store_unavailable', 'challenge_mismatch')
  return { kind: 'challenge', typedData }
}

// The message a wallet is asked to sign is rebuilt from our own values, and only when what the proof service
// stored names exactly this chain, vault, gift and wallet, so no other vault's proof can be handed out.
function exactChallenge(
  issued: WalletProofTypedData,
  want: Readonly<{ chainId: number; vault: Address; giftId: bigint; wallet: Address }>,
): WalletProofTypedData | undefined {
  const domain = issued?.domain
  const message = issued?.message
  if (
    domain?.name !== 'Moi wallet proof' ||
    domain.version !== '1' ||
    domain.chainId !== want.chainId ||
    typeof domain.verifyingContract !== 'string' ||
    parseAddress(domain.verifyingContract) !== want.vault ||
    message?.giftId !== want.giftId ||
    typeof message.wallet !== 'string' ||
    !isAddress(message.wallet) ||
    !isAddressEqual(message.wallet, want.wallet) ||
    typeof message.nonce !== 'string' ||
    !HEX32.test(message.nonce) ||
    typeof message.expiresAt !== 'bigint' ||
    message.expiresAt > maxUint64
  ) {
    return undefined
  }
  return {
    domain: { name: 'Moi wallet proof', version: '1', chainId: want.chainId, verifyingContract: want.vault },
    types: walletProofTypes,
    primaryType: 'WalletProof',
    message: { giftId: want.giftId, wallet: want.wallet, nonce: message.nonce, expiresAt: message.expiresAt },
  }
}
