import { getAddress, isAddressEqual, maxUint256, type Address, type Hash, type Hex } from 'viem'
import { z } from 'zod'
import type { MainnetReader } from './aero.ts'
import { assertChainId } from './chain.ts'
import { clientAddressKeys } from './clientAddress.ts'
import { declineDigest, moiDomain, recoverStrict } from './eip712.ts'
import { failureKind } from './failure.ts'
import { isPublicCode, type GateChainId, type GateNetwork } from './gate.ts'
import { checkLimits, type Limiters } from './ratelimit.ts'
import { relayDecline, withRelayerLock, type RelayerDeps, type RelayRefusalCode } from './relayer.ts'
import type { Store } from './store.ts'
import { SPONSOR_GAS_FLOOR_USD8 } from './value.ts'
import { cachedGiftValue } from './valueCache.ts'
import { GiftState, readGift } from './vault.ts'

export type DeclineRefusal =
  | 'bad_request'
  | 'rate_limited'
  | 'store_unavailable'
  | 'gift_not_open'
  | 'not_a_personal_gift'
  | 'bad_key_signature'
  | 'gas_not_sponsored'
  | 'chain_unavailable'
  | 'relayer_busy'
  | `relay_failed:${RelayRefusalCode}`

export type DeclineResult = { kind: 'relayed'; hash: Hash } | { kind: 'refused'; code: DeclineRefusal }

/** A network the decline route serves: the same vault, deploy block, reader and relayer the claim gate uses. */
export type DeclineNetwork = Pick<GateNetwork, 'vault' | 'deployBlock' | 'client' | 'relayer'>

/** One line per request. Parsed values and our own codes only: never the key signature or the client address (V3-C51). */
export type DeclineLogLine = Readonly<{
  event: 'decline_refused' | 'decline_relayed'
  code?: DeclineRefusal
  detail?: string
  chainId?: number
  giftId?: string
  txHash?: string
}>

export type DeclineDeps = Readonly<{
  networks: Readonly<Partial<Record<GateChainId, DeclineNetwork>>>
  mainnetClient: MainnetReader
  /** Caches each gift's creation block and value verdict, the same caches the claim gate fills. */
  store: Store
  limiters: Limiters
  log: (line: DeclineLogLine) => void
}>

export type DeclineMeta = Readonly<{ clientIp: string }>

const requestSchema = z.strictObject({
  chainId: z.union([z.literal(84532), z.literal(8453)]),
  giftId: z.string().max(78).regex(/^[1-9][0-9]*$/),
  keySignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
})

type Trail = {
  onThrow: DeclineRefusal
  detail?: string
  /** This and aggregateKey are the rate limiter's keys for the platform-set client address: counted, never logged. */
  clientKey?: string
  aggregateKey?: string
  chainId?: number
  giftId?: string
}

/**
 * The one entry point for a decline (C22, C27, C30). Decline only sends a personal gift back to its own
 * sender, so it is open to everyone: no country, declaration or sign-in. In order:
 * 1. a strict schema { chainId, giftId, keySignature } on a network this server serves ('bad_request');
 * 2. the rate limit on the platform-set client address and, for IPv6, on its /48 ('rate_limited',
 *    'store_unavailable');
 * 3. the network's RPC reports this chain id ('chain_unavailable'), then the gift at the latest block is Open
 *    ('gift_not_open') and has one slot ('not_a_personal_gift');
 * 4. the key signature, recovered strictly over the vault's Decline digest for this gift, is the gift's own
 *    claim key ('bad_key_signature');
 * 5. the gift's one slot was worth at least $0.50 at its creation block, the C24 floor for paying gas, from the
 *    one verdict cachedGiftValue stores per gift ('gas_not_sponsored', also when it cannot be priced); the
 *    claim key holder can still decline from their own wallet;
 * 6. relayDecline under the network's relayer lock, nonce, gas ceiling and daily cap ('relayer_busy',
 *    'relay_failed:<its code>'), relayed only when the vault's GiftDeclined names this gift and its sender.
 * A chain read that fails is 'chain_unavailable'; any other unexpected failure refuses with the code of the
 * step it happened in. A reply holds only its own fields, and a refusal only a fixed public code
 * (isPublicCode): RPC text stays in the log. Every request is logged once through deps.log.
 */
export async function handleDeclineRequest(deps: DeclineDeps, input: unknown, meta: DeclineMeta): Promise<DeclineResult> {
  const trail: Trail = { onThrow: 'bad_request' }
  try {
    const keys = clientAddressKeys(meta?.clientIp)
    trail.clientKey = keys.address
    trail.aggregateKey = keys.aggregate
  } catch {
    trail.clientKey = undefined
  }
  let result: DeclineResult
  try {
    result = await runChecks(deps, input, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${failureKind(error)}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  const reply = publicResult(result, trail)
  deps.log(logLine(reply, trail))
  return reply
}

// Standard 3: rebuilt field by field, and a refusal code without the public shape becomes its step's code.
function publicResult(result: DeclineResult, trail: Trail): DeclineResult {
  if (result.kind === 'relayed') return { kind: 'relayed', hash: result.hash }
  if (isPublicCode(result.code)) return { kind: 'refused', code: result.code }
  trail.detail = 'unpublished_code'
  return { kind: 'refused', code: trail.onThrow }
}

async function runChecks(deps: DeclineDeps, input: unknown, trail: Trail): Promise<DeclineResult> {
  const refused = (code: DeclineRefusal, detail?: string): DeclineResult => {
    if (detail !== undefined) trail.detail = detail
    return { kind: 'refused', code }
  }

  // C41: one parse for every value that reaches a store key, a digest or the chain.
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return refused('bad_request')
  const { chainId } = parsed.data
  const giftId = BigInt(parsed.data.giftId)
  if (giftId > maxUint256) return refused('bad_request')
  const keySignature = parsed.data.keySignature.toLowerCase() as Hex
  trail.chainId = chainId
  trail.giftId = giftId.toString()
  const network = Object.hasOwn(deps.networks, chainId) ? deps.networks[chainId] : undefined
  if (network === undefined || network.client.chain?.id !== chainId) return refused('bad_request', 'network_not_served')
  const vault: Address = getAddress(network.vault)

  // C29: counted on the address the platform saw, never on anything the caller sets.
  trail.onThrow = 'rate_limited'
  if (trail.clientKey === undefined) return refused('rate_limited', 'no_client_address')
  const aggregate = trail.aggregateKey === undefined ? {} : { aggregateKey: trail.aggregateKey }
  const limited = await checkLimits(deps.limiters, { clientKey: trail.clientKey, ...aggregate })
  if (limited === 'limited') return refused('rate_limited', 'client_address')
  if (limited !== 'ok') return refused('store_unavailable', 'rate_limit')

  // C32: the RPC itself must report this chain before any of its answers decide anything.
  trail.onThrow = 'chain_unavailable'
  try {
    await assertChainId(network.client, chainId)
  } catch {
    return refused('chain_unavailable', 'chain_id')
  }
  const gift = await readGift(network.client, vault, giftId)
  if (gift.state !== GiftState.Open) return refused('gift_not_open')
  if (gift.slots !== 1) return refused('not_a_personal_gift')

  trail.onThrow = 'bad_key_signature'
  const signer = await recoverStrict(declineDigest(moiDomain(chainId, vault), giftId), keySignature)
  if (signer === null || !isAddressEqual(signer, gift.claimKey)) return refused('bad_key_signature')

  // C24, C30: we pay a decline's gas, like a claim's, only for a slot worth at least the floor at creation.
  trail.onThrow = 'chain_unavailable'
  const value = await cachedGiftValue(
    { store: deps.store, mainnetClient: deps.mainnetClient, client: network.client, deployBlock: network.deployBlock },
    gift,
    { chainId, vault, giftId },
  )
  if (value.kind === 'store_unavailable') return refused('store_unavailable', value.detail)
  if (value.kind !== 'priced') return refused('gas_not_sponsored', value.detail)
  if (value.perSlotUsd8 < SPONSOR_GAS_FLOOR_USD8) return refused('gas_not_sponsored', 'below_floor')

  // C30: declines go through the same relayer, under the same lock, nonce rule, ceiling and daily cap.
  trail.onThrow = 'relay_failed:timeout'
  const relayer: RelayerDeps = { ...network.relayer, chainId, vault }
  const relay = await withRelayerLock(relayer, (lock) => relayDecline(relayer, lock, { giftId, keySignature, sender: gift.sender }))
  if (!relay.ran) return relay.reason === 'busy' ? refused('relayer_busy') : refused('store_unavailable', 'relayer_lock')
  const sent = relay.value
  if (sent.kind !== 'sent') return refused(`relay_failed:${sent.code}`, sent.detail)
  if (relay.lost) trail.detail = 'relayer_lock_lost'
  return { kind: 'relayed', hash: sent.hash }
}

function logLine(result: DeclineResult, trail: Trail): DeclineLogLine {
  const fields: Record<string, string | number | undefined> = {
    event: result.kind === 'refused' ? 'decline_refused' : 'decline_relayed',
    code: result.kind === 'refused' ? result.code : undefined,
    detail: trail.detail,
    chainId: trail.chainId,
    giftId: trail.giftId,
    txHash: result.kind === 'relayed' ? result.hash : undefined,
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as DeclineLogLine
}
