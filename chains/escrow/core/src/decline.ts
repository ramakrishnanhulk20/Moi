import { isAddressEqual, maxUint256, type Address, type Hash, type Hex } from 'viem'
import { z } from 'zod'
import type { ChainAdapter, RelayRefusalCode, SharedServices } from './adapter.ts'
import { adapterFor, clientKeysOf, isPublicCode, loggableDetail, SPONSOR_GAS_FLOOR_USD8 } from './gate.ts'
import { parseAddress } from './registry.ts'
import { declineDigest, moiDomain, recoverStrict } from './typedData.ts'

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

export type DeclineResult = Readonly<{ kind: 'relayed'; hash: Hash }> | Readonly<{ kind: 'refused'; code: DeclineRefusal }>

/** One line per request. Parsed values and our own codes only: never the key signature or the client address (V3-C51). */
export type DeclineLogLine = Readonly<{
  event: 'decline_refused' | 'decline_relayed'
  code?: DeclineRefusal
  detail?: string
  chainId?: number
  vault?: Address
  giftId?: string
  txHash?: string
}>

export type DeclineDeps = Pick<SharedServices, 'limits' | 'clientAddress' | 'failureKind'> &
  Readonly<{
    adapters: readonly Pick<ChainAdapter, 'chainId' | 'vault' | 'reads' | 'valueAtCreation' | 'relayer'>[]
    log: (line: DeclineLogLine) => void
  }>

export type DeclineMeta = Readonly<{ clientIp: string }>

const requestSchema = z.strictObject({
  chainId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  vault: z.string().max(42),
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
  vault?: Address
  giftId?: string
}

/**
 * The one entry point for Moi relaying a decline on a version 3 vault, on either chain (Q7). A decline only sends
 * a personal gift back to its own sender, so it is open to everyone: no country, declaration or sign-in, and
 * neither a pause nor an approver stop touches it. In order:
 * 1. a strict schema { chainId, vault, giftId, keySignature }, the vault one of Moi's version 3 vaults served here
 *    ('bad_request');
 * 2. the rate limit on the platform-set client address and, for IPv6, its /48 ('rate_limited',
 *    'store_unavailable');
 * 3. the RPC reports the vault's chain ('chain_unavailable'), then the gift at the latest block is Open
 *    ('gift_not_open') and has one slot ('not_a_personal_gift'), as the vault itself checks;
 * 4. the key signature over the v3 Decline digest for this gift is the gift's claim key ('bad_key_signature');
 * 5. Moi pays the gas only for a slot worth at least $0.50 at its creation block ('gas_not_sponsored', also when
 *    the gift has no value, so the page offers the key holder's own wallet instead);
 * 6. the chain's relayer sends it under its lock, nonce, gas ceiling and daily cap ('relayer_busy',
 *    'relay_failed:<code>').
 * A chain read that fails is 'chain_unavailable'; any other unexpected failure refuses with the code of the step
 * it happened in. A reply holds only its own fields and a fixed public code. Every request is logged once.
 */
export async function handleDeclineRequest(deps: DeclineDeps, input: unknown, meta: DeclineMeta): Promise<DeclineResult> {
  const keys = clientKeysOf(deps.clientAddress, meta?.clientIp, false)
  const trail: Trail = { onThrow: 'bad_request', clientKey: keys?.address, aggregateKey: keys?.aggregate }
  let result: DeclineResult
  try {
    result = await runChecks(deps, input, trail)
  } catch (error) {
    // The kind of failure only, for whoever reads the log: never its message, which can carry an RPC address.
    trail.detail = `unexpected_failure: ${loggableDetail(deps.failureKind(error))}`
    result = { kind: 'refused', code: trail.onThrow }
  }
  const reply = publicResult(result, trail)
  deps.log(logLine(reply, trail))
  return reply
}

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

  // One parse for every value that reaches a digest or the chain, the vault through the registry's parser.
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) return refused('bad_request')
  const { chainId } = parsed.data
  const requestedVault = parseAddress(parsed.data.vault)
  const giftId = BigInt(parsed.data.giftId)
  if (requestedVault === null || giftId > maxUint256) return refused('bad_request')
  const keySignature = parsed.data.keySignature.toLowerCase() as Hex
  trail.chainId = chainId
  trail.giftId = giftId.toString()
  const served = adapterFor(deps.adapters, chainId, requestedVault)
  if (typeof served === 'string') return refused('bad_request', served)
  const { adapter, vault } = served
  trail.vault = vault

  trail.onThrow = 'rate_limited'
  if (trail.clientKey === undefined) return refused('rate_limited', 'no_client_address')
  const aggregate = trail.aggregateKey === undefined ? {} : { aggregateKey: trail.aggregateKey }
  const limited = await deps.limits.checkLimits({ clientKey: trail.clientKey, ...aggregate })
  if (limited === 'limited') return refused('rate_limited', 'client_address')
  if (limited !== 'ok') return refused('store_unavailable', 'rate_limit')

  // The RPC itself must report this chain before any of its answers decide anything.
  trail.onThrow = 'chain_unavailable'
  let rpcChainId: number
  try {
    rpcChainId = await adapter.reads.chainId()
  } catch {
    return refused('chain_unavailable', 'chain_id')
  }
  if (rpcChainId !== chainId) return refused('chain_unavailable', 'chain_id')
  const gift = await adapter.reads.readGift(vault, giftId)
  if (gift.state !== 'Open') return refused('gift_not_open')
  if (gift.slots !== 1) return refused('not_a_personal_gift')

  trail.onThrow = 'bad_key_signature'
  const signer = await recoverStrict(declineDigest(moiDomain(chainId, vault), giftId), keySignature)
  if (signer === null || !isAddressEqual(signer, gift.claimKey)) return refused('bad_key_signature')

  // Q7: Moi pays a decline's gas, like a claim's, only for a slot worth at least the floor at creation.
  trail.onThrow = 'chain_unavailable'
  const value = await adapter.valueAtCreation(gift, { chainId, vault, giftId })
  if (value?.kind === 'store_unavailable') return refused('store_unavailable', loggableDetail(value.detail))
  if (value?.kind !== 'priced') return refused('gas_not_sponsored', loggableDetail(value?.detail))
  if (typeof value.perSlotUsd8 !== 'bigint' || value.perSlotUsd8 < SPONSOR_GAS_FLOOR_USD8) {
    return refused('gas_not_sponsored', 'below_floor')
  }

  trail.onThrow = 'relay_failed:timeout'
  const relayer = adapter.relayer
  const relay = await relayer.withRelayerLock((lock) => relayer.relayDecline(lock, { giftId, keySignature, sender: gift.sender }))
  if (!relay.ran) return relay.reason === 'busy' ? refused('relayer_busy') : refused('store_unavailable', 'relayer_lock')
  const sent = relay.value
  if (sent.kind !== 'sent') return refused(`relay_failed:${sent.code}`, sent.detail === undefined ? undefined : loggableDetail(sent.detail))
  if (relay.lost) trail.detail = 'relayer_lock_lost'
  return { kind: 'relayed', hash: sent.hash }
}

function logLine(result: DeclineResult, trail: Trail): DeclineLogLine {
  const fields: Record<string, string | number | undefined> = {
    event: result.kind === 'refused' ? 'decline_refused' : 'decline_relayed',
    code: result.kind === 'refused' ? result.code : undefined,
    detail: trail.detail,
    chainId: trail.chainId,
    vault: trail.vault,
    giftId: trail.giftId,
    txHash: result.kind === 'relayed' ? result.hash : undefined,
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as DeclineLogLine
}
