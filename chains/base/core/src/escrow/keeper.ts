import { isAddressEqual, zeroAddress, type Address } from 'viem'
import type { ApproverAccount } from '@moi/escrow/adapter'
import {
  ESCROW_KEEPER_DEFAULT_MAX_REFUNDS,
  runEscrowKeeper,
  type EscrowKeeperLogLine,
  type EscrowKeeperRun,
  type KeeperRefund,
} from '@moi/escrow/keeper'
import { BASE_MAINNET_CHAIN_ID } from '../aero.ts'
import { assertChainId, type ChainReader } from '../chain.ts'
import { KEEPER_LOCK_TTL_MS } from '../keeper.ts'
import { relayVaultCall, settleRelayerNonce, withRelayerLock, type RelayerDeps, type SettleResult } from '../relayer.ts'
import { advanceKeeperCursor, readBelowFloor, readKeeperCursor, recordBelowFloor, withLock, type Store } from '../store.ts'
import { SPONSOR_GAS_FLOOR_USD8 } from '../value.ts'
import { b20GiftVaultAbi } from './abi.ts'
import { BASE_ESCROW_VAULT, baseEscrowAdapter, type BaseEscrowClient } from './adapter.ts'
import { escrowRefundCall, escrowRelayer } from './relay.ts'
import { escrowVault, type EscrowGift } from './vault.ts'

// Base's side of the shared refund keeper for the version 3 vault. The vault, its deploy block and its keeper state
// all come from the deploy record through the registry; the reads, the value at creation and the relayer are the
// ones the gate already uses, so a gift is judged by the keeper exactly as it is everywhere else.

/** The shared keeper's lines, and the one line before them saying what settleRelayerNonce answered. */
export type BaseEscrowKeeperLogLine =
  | EscrowKeeperLogLine
  | Readonly<{ event: 'keeper_nonce'; chainId: number; vault: Address; nonce: SettleResult['kind'] }>

export type BaseEscrowKeeperDeps = Readonly<{
  /** A Base mainnet reader: the tip, every gift and each gift's value at creation. */
  client: BaseEscrowClient
  /** The Base mainnet relayer, as the gate takes it. Its chain and vault are always the record's. */
  relayer: Readonly<Pick<RelayerDeps, 'client' | 'walletClient' | 'store' | 'limits' | 'log'>>
  /** Holds the keeper's lock, cursor and below-floor set, and the creation-block and value records. */
  store: Store
  maxRefunds?: number
  log: (line: BaseEscrowKeeperLogLine) => void
}>

// baseEscrowAdapter needs an approver, but the keeper takes only valueAtCreation from it, so it gets one that can
// sign nothing.
const SIGNS_NOTHING: ApproverAccount = Object.freeze({
  address: zeroAddress,
  signTypedData: (async () => {
    throw new Error('The keeper signs no approvals.')
  }) as ApproverAccount['signTypedData'],
})

// A reader that answers one getGift already read, so the multicall's reply is parsed by escrow/vault.ts's own
// getGift and a gift here is named exactly as every other version 3 read names it.
function replaying(client: ChainReader, giftId: bigint, reply: unknown): ChainReader {
  const readContract = (async (call: Parameters<ChainReader['readContract']>[0]) => {
    const args: readonly unknown[] = Array.isArray(call.args) ? call.args : []
    if (call.functionName !== 'getGift' || args[0] !== giftId) throw new Error('Only the getGift already read can be answered.')
    return reply
  }) as ChainReader['readContract']
  return { chain: client.chain, getChainId: () => client.getChainId(), readContract }
}

async function readGifts(client: BaseEscrowClient, ids: readonly bigint[], blockNumber: bigint): Promise<readonly EscrowGift[]> {
  const replies: readonly unknown[] = await client.multicall({
    contracts: ids.map((id) => ({ address: BASE_ESCROW_VAULT, abi: b20GiftVaultAbi, functionName: 'getGift', args: [id] }) as const),
    blockNumber,
    allowFailure: false,
  })
  if (!Array.isArray(replies) || replies.length !== ids.length) throw new Error('The multicall answered another number of gifts.')
  return Promise.all(ids.map((id, i) => escrowVault(replaying(client, id, replies[i]), BASE_ESCROW_VAULT).getGift(id)))
}

// relayVaultCall answers 'sent' only with the vault's GiftRefunded for this gift and sender in a mined receipt. That
// answer is what lets the cursor pass the gift, so the event it names is read again here.
async function refundThrough(relayer: RelayerDeps, giftId: bigint, sender: Address): Promise<KeeperRefund> {
  const relay = await withRelayerLock(relayer, (lock) => relayVaultCall(relayer, lock, escrowRefundCall({ giftId, sender })))
  if (!relay.ran) return { kind: 'refused', code: relay.reason === 'busy' ? 'relayer_busy' : 'store_unavailable' }
  const sent = relay.value
  if (sent.kind !== 'sent') return { kind: 'refused', code: sent.code, ...(sent.detail === undefined ? {} : { detail: sent.detail }) }
  if (sent.event.giftId !== giftId || !isAddressEqual(sent.event.party, sender)) return { kind: 'refused', code: 'no_event', detail: sent.hash }
  return { kind: 'refunded', hash: sent.hash }
}

/**
 * One run of the daily refund keeper for Moi's version 3 vault on Base mainnet (V3-C54), through the shared
 * runEscrowKeeper. In order:
 * 1. the clients must name Base mainnet and the reader's RPC must report chain 8453 (C32);
 * 2. settleRelayerNonce, as the first vault's keeper does, so a nonce left ahead of the chain cannot stall every
 *    refund; its answer is logged as 'keeper_nonce';
 * 3. runEscrowKeeper under the lock `keeper:8453:<vault lowercase>`, apart from the first vault's `keeper:8453`, with
 *    the vault's own cursor and below-floor set: the tip and nextGiftId read once, every gift read by one multicall
 *    of getGift at that block, each expired Open gift valued by the Base adapter's valueAtCreation, one worth at
 *    least SPONSOR_GAS_FLOOR_USD8 a slot refunded to its sender through relayVaultCall under the relayer lock, and
 *    one below it left to its sender and passed.
 * The vault is BASE_ESCROW_VAULT and its deploy block the record's, never the caller's; the relayer's chain and
 * vault are set to them too. A refund counts only on the vault's GiftRefunded for that gift and its sender.
 * Answers { ran: false, reason: 'busy' } while another run of this keeper holds its lock.
 * Throws TypeError before any request when a client or the relayer's wallet names another chain; an Error when the
 * RPC reports another chain id, before anything is written; and, after the nonce is settled, the shared keeper's
 * TypeError for a maxRefunds outside 0 to 1,000.
 */
export async function runBaseEscrowKeeper(deps: BaseEscrowKeeperDeps): Promise<EscrowKeeperRun> {
  const chainId = BASE_MAINNET_CHAIN_ID
  const vault = BASE_ESCROW_VAULT
  const { client, store, log } = deps
  const relayer: RelayerDeps = { ...deps.relayer, chainId, vault }
  if (client?.chain?.id !== chainId || relayer.client?.chain?.id !== chainId || relayer.walletClient?.chain?.id !== chainId) {
    throw new TypeError('The keeper for the version 3 Base vault needs Base mainnet clients.')
  }
  // C32: the configured chain says what we meant; only the RPC itself says where its answers come from.
  await assertChainId(client, chainId)
  const adapter = baseEscrowAdapter({ client, store, approverAccount: SIGNS_NOTHING, relayer: escrowRelayer(relayer) })
  const ref = Object.freeze({ chainId, vault })
  const lockName = `keeper:${chainId}:${vault.toLowerCase()}`

  // C27: a store nonce left ahead of the chain would refuse every refund below, so it is settled first.
  const nonce = (await settleRelayerNonce(relayer)).kind
  log({ event: 'keeper_nonce', chainId, vault, nonce })

  return runEscrowKeeper({
    ref,
    readTip: async () => {
      const block = await client.getBlock({ blockTag: 'latest' })
      if (typeof block?.number !== 'bigint') throw new Error('The RPC returned a latest block with no number.')
      const nextGiftId = await client.readContract({ address: vault, abi: b20GiftVaultAbi, functionName: 'nextGiftId', blockNumber: block.number })
      return { blockNumber: block.number, chainNow: block.timestamp, nextGiftId }
    },
    readGifts: (ids, blockNumber) => readGifts(client, ids, blockNumber),
    valueAtCreation: adapter.valueAtCreation,
    relayRefund: (giftId, sender) => refundThrough(relayer, giftId, sender),
    state: {
      withLock: (ttlMs, fn) => withLock(store, lockName, ttlMs, (stillHeld) => fn(stillHeld)),
      readCursor: () => readKeeperCursor(store, ref),
      advanceCursor: (to) => advanceKeeperCursor(store, ref, to),
      readBelowFloor: (ids) => readBelowFloor(store, ref, ids),
      recordBelowFloor: (ids) => recordBelowFloor(store, ref, ids),
    },
    floorUsd8: SPONSOR_GAS_FLOOR_USD8,
    maxRefunds: deps.maxRefunds ?? ESCROW_KEEPER_DEFAULT_MAX_REFUNDS,
    lockTtlMs: KEEPER_LOCK_TTL_MS,
    log,
  })
}
