import { getAbiItem, type Hash } from 'viem'
import type { GiftBoughtEvent, GiftCreatedEvent } from '@moi/escrow/serverOk'
import { BASE_MAINNET_CHAIN_ID } from '@moi/base/aero'
import type { makeMainnetClient } from '@moi/base/chain'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { BASE_ESCROW_VAULT } from '@moi/base/escrow/adapter'
import { escrowVault } from '@moi/base/escrow/vault'
import type { Store } from '@moi/base/store'
import { runPurchaseAlarm, type AlarmEvents, type PurchaseAlarmResult, type ReceiptEvents } from './purchaseAlarm.ts'
import type { SignatureLog } from './signatureLog.ts'

// Base's side of the stolen-key alarm (ruling 8): the version 3 vault's GiftCreated logs, and each one's transaction
// receipt for its GiftBought, both read from the Base mainnet client and decoded by the vault reader's own
// decodeEvent, so the alarm and every other reader agree on what a vault event is. The shared alarm in
// purchaseAlarm.ts decides what is unlogged.

/** How far behind the latest block the alarm reads: a block this deep is one Base does not reorganise in practice. */
export const BASE_ALARM_FINAL_BLOCKS = 10n
/** Blocks per alarm window: half of the 100,000-block range the Coinbase node answers in one eth_getLogs (proofCount.ts). */
export const BASE_ALARM_WINDOW_BLOCKS = 50_000n

/** The reads the alarm makes, typed from the Base mainnet client itself. */
export type BaseAlarmReader = Pick<
  ReturnType<typeof makeMainnetClient>,
  'chain' | 'getChainId' | 'getBlockNumber' | 'getBlock' | 'getLogs' | 'getTransactionReceipt' | 'readContract'
>

const ALARM_EVENTS = [getAbiItem({ abi: b20GiftVaultAbi, name: 'GiftCreated' })] as const

const HASH = /^0x[0-9a-fA-F]{64}$/

/**
 * The alarm's four reads for Moi's version 3 vault on Base, all on `client`:
 * - latestBlock: the RPC must report Base mainnet, and the answer is its latest block less BASE_ALARM_FINAL_BLOCKS;
 * - nextGiftIdAt(block): the vault's nextGiftId at that block, on the same client, which the alarm holds each window's
 *   GiftCreated events to;
 * - readEvents(from, to): the vault's GiftCreated logs in that range, each decoded by escrow/vault.ts decodeEvent
 *   (which drops a removed log and anything another address emitted);
 * - readReceipt(hash): that transaction's receipt, which must be a success for that hash, with the vault's GiftCreated
 *   ids and GiftBought events among its logs, decoded the same way, and each purchase's block time from the log or,
 *   where the node leaves it out, from its block, read once per block.
 * Each throws on a failed read, a log from outside the range asked for, a log with no block or transaction, a log that
 * carries a vault event's topic but does not decode, a receipt the node does not have or for a failed transaction,
 * and a block read that answers for another block, so the alarm reads that window again on its next run.
 */
export function baseAlarmReads(client: BaseAlarmReader): Readonly<{
  readEvents: (fromBlock: bigint, toBlock: bigint) => Promise<AlarmEvents>
  readReceipt: (transactionHash: Hash) => Promise<ReceiptEvents>
  latestBlock: () => Promise<bigint>
  nextGiftIdAt: (blockNumber: bigint) => Promise<bigint>
}> {
  const vault = escrowVault(client, BASE_ESCROW_VAULT)
  const times = new Map<bigint, bigint>()
  const timeOf = async (blockNumber: bigint, given: unknown): Promise<bigint> => {
    if (typeof given === 'bigint') return given
    const known = times.get(blockNumber)
    if (known !== undefined) return known
    const block = await client.getBlock({ blockNumber })
    if (block.number !== blockNumber) throw new Error('The RPC answered for another block.')
    times.set(blockNumber, block.timestamp)
    return block.timestamp
  }
  return Object.freeze({
    nextGiftIdAt: (blockNumber: bigint) => client.readContract({ address: BASE_ESCROW_VAULT, abi: b20GiftVaultAbi, functionName: 'nextGiftId', blockNumber }),
    latestBlock: async () => {
      if ((await client.getChainId()) !== BASE_MAINNET_CHAIN_ID) throw new Error('The RPC is not Base mainnet.')
      const latest = await client.getBlockNumber({ cacheTime: 0 })
      if (latest < BASE_ALARM_FINAL_BLOCKS) throw new Error('The chain is shorter than the alarm\'s depth.')
      return latest - BASE_ALARM_FINAL_BLOCKS
    },
    readEvents: async (fromBlock: bigint, toBlock: bigint) => {
      const logs = await client.getLogs({ address: BASE_ESCROW_VAULT, events: ALARM_EVENTS, fromBlock, toBlock, strict: false })
      const created: GiftCreatedEvent[] = []
      for (const log of logs) {
        const event = vault.decodeEvent(log)
        if (event === null) continue
        const { blockNumber, transactionHash } = log
        if (typeof blockNumber !== 'bigint' || typeof transactionHash !== 'string' || !HASH.test(transactionHash)) {
          throw new Error('A vault log came back with no block or transaction.')
        }
        if (blockNumber < fromBlock || blockNumber > toBlock) throw new Error('A vault log came back from outside the range asked for.')
        if (event.eventName === 'GiftCreated') {
          const { giftId, token, sender, claimKey, slots, opensAt, expiry, gateToken, gateMin } = event.args
          created.push({ giftId, token, sender, claimKey, slots, opensAt, expiry, gateToken, gateMin, transactionHash: transactionHash as Hash })
        }
      }
      return { created }
    },
    readReceipt: async (transactionHash: Hash): Promise<ReceiptEvents> => {
      const receipt = await client.getTransactionReceipt({ hash: transactionHash })
      if (receipt.status !== 'success' || typeof receipt.transactionHash !== 'string' || receipt.transactionHash.toLowerCase() !== transactionHash.toLowerCase()) {
        throw new Error('The receipt is not a successful one for this transaction.')
      }
      const { blockNumber } = receipt
      if (typeof blockNumber !== 'bigint') throw new Error('The receipt came back with no block.')
      const createdIds: bigint[] = []
      const bought: GiftBoughtEvent[] = []
      for (const log of receipt.logs) {
        const event = vault.decodeEvent(log)
        if (event?.eventName === 'GiftCreated') createdIds.push(event.args.giftId)
        else if (event?.eventName === 'GiftBought') {
          const { giftId, payer, amountIn, received } = event.args
          bought.push({ giftId, payer, amountIn, received, transactionHash, blockNumber, blockTimestamp: await timeOf(blockNumber, log.blockTimestamp) })
        }
      }
      return { createdIds, bought }
    },
  })
}

/**
 * One run of the purchase alarm for Moi's version 3 vault on Base, from its stored cursor up to BASE_ALARM_FINAL_BLOCKS
 * behind the latest block (purchaseAlarm.ts runPurchaseAlarm, which answers which step failed rather than throwing).
 */
export function runBaseAlarm(deps: Readonly<{ client: BaseAlarmReader; store: Store; signatureLog: Pick<SignatureLog, 'entriesFor'> }>): Promise<PurchaseAlarmResult> {
  return runPurchaseAlarm({
    chainId: BASE_MAINNET_CHAIN_ID,
    vault: BASE_ESCROW_VAULT,
    ...baseAlarmReads(deps.client),
    windowBlocks: BASE_ALARM_WINDOW_BLOCKS,
    store: deps.store,
    signatureLog: deps.signatureLog,
  })
}
