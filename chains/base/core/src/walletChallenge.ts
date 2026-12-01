import { getAddress, isAddress, isAddressEqual, maxUint256, zeroAddress, type Address } from 'viem'
import { z } from 'zod'
import { countryDecision, readPlatformCountry } from './country.ts'
import { failureKind } from './failure.ts'
import { ALREADY_COUNTED, clientKeysOf, isPublicCode, type GateChainId, type GateDeps, type GateNetwork } from './gate.ts'
import { checkSignIn, MAX_IDENTITY_TOKEN_LENGTH, tokenLooksValid } from './identity.ts'
import { checkLimits } from './ratelimit.ts'
import { issueWalletChallenge, type WalletProofTypedData } from './walletProof.ts'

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
  | { kind: 'challenge'; typedData: WalletProofTypedData }
  | { kind: 'refused'; code: WalletChallengeRefusal }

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
  giftId?: string
}>

/** The parts of the gate's own dependencies this step uses, so a route can pass the same object to both. */
export type WalletChallengeDeps = Readonly<
  Pick<GateDeps, 'store' | 'limiters' | 'privy' | 'identityHashKey'> & {
    networks: Readonly<Partial<Record<GateChainId, Pick<GateNetwork, 'vault' | 'client'>>>>
    log: (line: WalletChallengeLogLine) => void
  }
>

export type WalletChallengeMeta = Readonly<{ headers: Headers; clientIp: string }>

const requestSchema = z.strictObject({
  chainId: z.union([z.literal(84532), z.literal(8453)]),
  giftId: z.string().max(78).regex(/^[1-9][0-9]*$/),
  wallet: z.string().max(42).refine((value) => isAddress(value)),
  identityToken: z.string().max(MAX_IDENTITY_TOKEN_LENGTH),
})

type Trail = {
  onThrow: WalletChallengeRefusal
  detail?: string
  /** The rate limiter's key for the platform-set client address: counted, never logged. */
  clientKey?: string
  identityHash?: string
  chainId?: number
  giftId?: string
}

/**
 * Starts the outside-wallet path of a claim (C19): a signed-in person asks for the one-time message their own
 * wallet must sign to show it is theirs, for one gift. The checks run cheapest first, as in the claim gate, and
 * a check's reads are never made once an earlier check refused:
 * 1. parse the request with a strict schema ('bad_request', also for a network this server does not serve and
 *    for the zero address);
 * 2. the platform's country and region headers ('blocked_place'), so a blocked place costs us no token check;
 * 3. the sign-in token's shape, with no request at all ('sign_in_required');
 * 4. the rate limit on the platform-set client address and the block around it ('rate_limited',
 *    'store_unavailable');
 * 5. the sign-in token, verified as in the claim gate ('sign_in_required', or 'linked_account_unsupported');
 * 6. the rate limit on the identity;
 * 7. a wallet that is already one of the sign-in's own needs no proof ('proof_not_needed');
 * 8. chain time from the gift network's latest block, never the server clock ('chain_unavailable');
 * 9. issueWalletChallenge stores the nonce for this gift, wallet and identity for 300 seconds and returns the
 *    typed message ('store_unavailable').
 * The declaration is not asked for here: it is signed up to at the claim itself, which nothing gets past without
 * it. A reply holds only its own fields, and a refusal only a fixed public code; details stay in the log, which is
 * written once per request through deps.log.
 */
export async function handleWalletChallengeRequest(
  deps: WalletChallengeDeps,
  input: unknown,
  meta: WalletChallengeMeta,
): Promise<WalletChallengeResult> {
  const keys = clientKeysOf(meta?.clientIp)
  const trail: Trail = { onThrow: 'bad_request', clientKey: keys?.address }
  let result: WalletChallengeResult
  try {
    result = await runChecks(deps, input, meta, keys?.aggregate, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${failureKind(error)}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  // Rebuilt field by field, so nothing a module added to its answer reaches the caller.
  let reply: WalletChallengeResult
  if (result.kind === 'challenge') reply = { kind: 'challenge', typedData: result.typedData }
  else if (isPublicCode(result.code)) reply = { kind: 'refused', code: result.code }
  else {
    trail.detail = 'unpublished_code'
    reply = { kind: 'refused', code: trail.onThrow }
  }
  deps.log({
    event: reply.kind === 'challenge' ? 'wallet_challenge_issued' : 'wallet_challenge_refused',
    ...(reply.kind === 'refused' ? { code: reply.code } : {}),
    ...(trail.detail === undefined ? {} : { detail: trail.detail }),
    ...(trail.identityHash === undefined ? {} : { identityHash: trail.identityHash }),
    ...(trail.chainId === undefined ? {} : { chainId: trail.chainId }),
    ...(trail.giftId === undefined ? {} : { giftId: trail.giftId }),
  })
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
  const giftId = BigInt(parsed.data.giftId)
  if (giftId > maxUint256) return refused('bad_request')
  // One parsed form of the wallet feeds the comparison, the store key and the message (C41).
  const wallet: Address = getAddress(parsed.data.wallet)
  if (wallet === zeroAddress) return refused('bad_request', 'zero_wallet')
  trail.chainId = chainId
  trail.giftId = giftId.toString()
  const network = Object.hasOwn(deps.networks, chainId) ? deps.networks[chainId] : undefined
  if (network === undefined || network.client.chain?.id !== chainId) return refused('bad_request', 'network_not_served')
  const vault = getAddress(network.vault)

  trail.onThrow = 'blocked_place'
  const place = readPlatformCountry(meta.headers)
  const placeDecision = countryDecision(place.country, place.region)
  // countryDecision refuses a missing country itself ('no_country'), so no platform country never passes.
  if (!placeDecision.allowed) return refused('blocked_place', placeDecision.reason)

  trail.onThrow = 'sign_in_required'
  if (!tokenLooksValid(identityToken)) return refused('sign_in_required', identityToken === '' ? 'no_token' : 'invalid_token')

  trail.onThrow = 'rate_limited'
  const clientKey = trail.clientKey
  if (clientKey === undefined) return refused('rate_limited', 'no_client_address')
  const byAddress = await checkLimits(deps.limiters, { clientKey, ...(aggregateKey === undefined ? {} : { aggregateKey }) })
  if (byAddress === 'limited') return refused('rate_limited', 'client_address')
  if (byAddress !== 'ok') return refused('store_unavailable', 'rate_limit')

  trail.onThrow = 'sign_in_required'
  const signIn = await checkSignIn({ privy: deps.privy, identityHashKey: deps.identityHashKey }, identityToken)
  if (signIn.kind !== 'ok') {
    return refused(signIn.reason === 'linked_account' ? 'linked_account_unsupported' : 'sign_in_required', signIn.reason)
  }
  const identityHash = signIn.identityHash
  trail.identityHash = identityHash

  trail.onThrow = 'rate_limited'
  const byPerson = await checkLimits({ ...deps.limiters, client: ALREADY_COUNTED }, { clientKey, identityHash })
  if (byPerson === 'limited') return refused('rate_limited', 'identity')
  if (byPerson !== 'ok') return refused('store_unavailable', 'rate_limit')

  if (signIn.wallets.some((own) => isAddressEqual(own, wallet))) return refused('proof_not_needed')

  trail.onThrow = 'chain_unavailable'
  let chainNow: bigint
  try {
    chainNow = (await network.client.getBlock({ blockTag: 'latest' })).timestamp
  } catch {
    return refused('chain_unavailable', 'latest_block')
  }
  if (typeof chainNow !== 'bigint') return refused('chain_unavailable', 'latest_block')

  trail.onThrow = 'store_unavailable'
  const typedData = await issueWalletChallenge(deps.store, { chainId, vault, giftId, wallet, identityHash }, chainNow)
  if (typedData === 'store_unavailable') return refused('store_unavailable', 'challenge')
  return { kind: 'challenge', typedData }
}
