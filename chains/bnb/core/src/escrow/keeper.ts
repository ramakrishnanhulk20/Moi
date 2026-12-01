import type { Address, PublicClient } from 'viem'
import { advanceKeeperCursor, readBelowFloor, readKeeperCursor, recordBelowFloor, withLock, type Store } from '@moi/base/store'
import { RELAYER_WAIT_MS } from '@moi/escrow/gate'
import {
  ESCROW_KEEPER_DEFAULT_MAX_REFUNDS,
  runEscrowKeeper,
  type EscrowKeeperLogLine,
  type EscrowKeeperRun,
  type KeeperRefund,
} from '@moi/escrow/keeper'
import { assertChain, CHAIN_ID } from '../chain.ts'
import { bStockGiftVaultAbi } from './abi.ts'
import { BNB_ESCROW_VAULT, SPONSOR_FLOOR_USD8, type EscrowRelayer } from './relayer.ts'
import { atBlock } from './rules.ts'
import { bnbValueAtCreation } from './value.ts'
import { escrowVault } from './vault.ts'

// BNB Chain's side of the shared refund keeper for the version 3 vault. The keeper's memory (its lock, cursor and
// below-floor set) lives in @moi/base's store, whose scripts already move the cursor only forward, keep a real set
// and release the lock only while it still holds our token, all keyed by chain and vault, so chain 56 never meets a
// Base key. Refunds go to the normal node through the version 3 relayer; the private RPC is for purchases only.

/** Five minutes, the keeper route's limit on Vercel, so a run killed with its function leaves the lock free for the next. */
export const BNB_ESCROW_KEEPER_LOCK_TTL_MS = 300_000

export type BnbEscrowKeeperDeps = Readonly<{
  /** The BSC node the relayer reads, for the latest block and every gift. */
  client: PublicClient
  /** A BSC node that serves eth_getLogs and old state, for each gift's value at creation. */
  history: PublicClient
  /** createEscrowRelayer(...) for the version 3 vault. */
  relayer: EscrowRelayer
  store: Store
  maxRefunds?: number
  log: (line: EscrowKeeperLogLine) => void
}>

// The relayer answers 'sent' for a refund only with the vault's GiftRefunded for this gift and sender in a mined
// receipt, so that alone counts as refunded. Its own $0.50 check runs again inside relayRefund.
async function refundThrough(relayer: EscrowRelayer, giftId: bigint, sender: Address): Promise<KeeperRefund> {
  const ran = await relayer.withRelayerLock((lock) => relayer.relayRefund(lock, { giftId, sender }), { waitMs: RELAYER_WAIT_MS })
  if (ran.ran !== true) return { kind: 'refused', code: ran.reason === 'busy' ? 'relayer_busy' : 'store_unavailable' }
  const result = ran.value
  if (result.kind === 'sent') {
    return typeof result.refunded?.amount === 'bigint' ? { kind: 'refunded', hash: result.hash } : { kind: 'refused', code: 'no_event' }
  }
  return { kind: 'refused', code: result.code, ...(result.detail === undefined ? {} : { detail: result.detail }) }
}

/**
 * One run of the daily refund keeper for the registry's version 3 vault on BNB Chain (V3-C54), through the shared
 * runEscrowKeeper: every expired Open gift worth at least $0.50 a slot at creation is refunded to its sender through
 * `relayer`; a gift below that, or made without a purchase (V3-C47), is left to its sender and never valued again. The
 * vault always comes from the registry, never from the caller. The tip and every gift are read through `client` at
 * one block, after the node is confirmed to be on chain 56; values come from `history`. Answers
 * { ran: false, reason: 'busy' } while another run holds the keeper lock.
 * Throws before any request when the registry lists no live version 3 BNB vault, a client names another chain, or
 * the relayer, store or log is missing; the shared keeper throws for a maxRefunds outside 0 to 1,000.
 */
export async function runBnbEscrowKeeper(deps: BnbEscrowKeeperDeps): Promise<EscrowKeeperRun> {
  const vault = BNB_ESCROW_VAULT
  if (vault === null) throw new Error('The registry lists no live version 3 vault on BNB Chain.')
  if (deps?.client?.chain?.id !== CHAIN_ID || deps.history?.chain?.id !== CHAIN_ID) {
    throw new Error('The BNB keeper needs clients for BNB Chain (56).')
  }
  const { client, history, relayer, store, log } = deps
  if (typeof relayer?.withRelayerLock !== 'function' || typeof relayer.relayRefund !== 'function') {
    throw new TypeError('The BNB keeper needs the version 3 relayer.')
  }
  if (typeof store?.redis !== 'object' || store.redis === null) throw new TypeError('The BNB keeper needs the store.')
  if (typeof log !== 'function') throw new TypeError('The BNB keeper needs a log.')
  const ref = Object.freeze({ chainId: CHAIN_ID, vault })
  const lockName = `keeper:${CHAIN_ID}:${vault.toLowerCase()}`

  return runEscrowKeeper({
    ref,
    readTip: async () => {
      await assertChain(client)
      const block = await client.getBlock({ blockTag: 'latest' })
      if (typeof block.number !== 'bigint' || typeof block.timestamp !== 'bigint') throw new Error('The node returned a latest block without a number.')
      const nextGiftId = await client.readContract({ address: vault, abi: bStockGiftVaultAbi, functionName: 'nextGiftId', blockNumber: block.number })
      return { blockNumber: block.number, chainNow: block.timestamp, nextGiftId }
    },
    readGifts: async (ids, blockNumber) => {
      const reader = escrowVault(atBlock(client, blockNumber), vault)
      return Promise.all(ids.map((id) => reader.getGift(id)))
    },
    valueAtCreation: bnbValueAtCreation({ history, vault }),
    relayRefund: (giftId, sender) => refundThrough(relayer, giftId, sender),
    state: {
      withLock: (ttlMs, fn) => withLock(store, lockName, ttlMs, (stillHeld) => fn(stillHeld)),
      readCursor: () => readKeeperCursor(store, ref),
      advanceCursor: (to) => advanceKeeperCursor(store, ref, to),
      readBelowFloor: (ids) => readBelowFloor(store, ref, ids),
      recordBelowFloor: (ids) => recordBelowFloor(store, ref, ids),
    },
    floorUsd8: SPONSOR_FLOOR_USD8,
    maxRefunds: deps.maxRefunds ?? ESCROW_KEEPER_DEFAULT_MAX_REFUNDS,
    lockTtlMs: BNB_ESCROW_KEEPER_LOCK_TTL_MS,
    log,
  })
}
