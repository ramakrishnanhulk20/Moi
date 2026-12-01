import { getAbiItem, isHex, toEventSelector, toHex, type Address, type Hash, type Hex } from 'viem'
import type { Store } from '@moi/base/store'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { runBnbEscrowKeeper } from '@moi/bnb/escrow/keeper'
import type { EscrowRelayer } from '@moi/bnb/escrow/relayer'
import { escrowVault } from '@moi/bnb/escrow/vault'
import type { createBscClient } from '@moi/bnb/chain'
import type { GiftBoughtEvent, GiftCreatedEvent } from '@moi/escrow/serverOk'
import { alarmRunFinished, keeperRunFinished, markKeeperOk } from '../keeperHealth.ts'
import type { Handled, RouteContext } from './frame.ts'
import { runPurchaseAlarm, type AlarmEvents, type ReceiptEvents } from './purchaseAlarm.ts'
import type { SignatureLog } from './signatureLog.ts'

// BNB Chain's daily job (GET /api/bnb/keeper, vercel.json): the version 3 refund keeper, then the stolen-key alarm
// over the vault's purchases (ruling 8). The alarm reads GiftCreated from BNB_LOGS_RPC, the endpoint the proof count
// reads events from, and only through blocks BNB Chain treats as final; each purchase's GiftBought comes from its
// transaction's receipt on BSC_RPC_URL (the official data seed by default), never from the logs endpoint.

/** Blocks the alarm leaves unread behind the latest, as the proof count does on BNB Chain, so a short reorganisation never moves an event it read. */
export const ALARM_CONFIRMATIONS = 15n
/** Blocks per alarm window: half of the 10,000-block range publicnode answered in one eth_getLogs (proofCount.ts). */
export const BNB_ALARM_WINDOW_BLOCKS = 5_000n
/**
 * Refunds per keeper run. A refund waits for its receipt, about a second on BNB Chain and a minute at the most, so
 * twenty leave the alarm its share of the route's 300 seconds on a normal day; the rest wait for the next run.
 */
export const BNB_KEEPER_MAX_REFUNDS = 20

type BscClient = ReturnType<typeof createBscClient>

/** The reads the alarm makes of the logs endpoint. A viem public client on BNB Chain fits. */
export type AlarmLogReader = Pick<BscClient, 'chain' | 'getChainId' | 'getBlockNumber' | 'request'>
/** The read the alarm makes of the history node, which keeps old state: the vault's gift counter at a past block. */
export type AlarmCounterReader = Pick<BscClient, 'getChainId' | 'readContract'>
/** The reads the alarm makes of the chain's own node: a transaction's receipt, and its block's time. */
export type AlarmReceiptReader = Pick<BscClient, 'getChainId' | 'getBlock' | 'request'>

export type BnbKeeperDeps = Readonly<{
  vault: Address
  /** The BSC node the relayer reads, and the alarm's receipts node. */
  client: BscClient
  /** The node that keeps old state and logs, for each gift's value at creation. */
  history: BscClient
  /** BNB_LOGS_RPC, for the alarm. */
  logs: AlarmLogReader
  relayer: EscrowRelayer
  store: Store
  signatureLog: Pick<SignatureLog, 'entriesFor'>
  log: (line: object) => void
}>

const CREATED = toEventSelector(getAbiItem({ abi: bStockGiftVaultAbi, name: 'GiftCreated' }))
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/
const HASH = /^0x[0-9a-fA-F]{64}$/

type RawLog = Readonly<{ address?: unknown; topics?: unknown; data?: unknown; blockNumber?: unknown; transactionHash?: unknown; removed?: unknown }>
type RawReceipt = Readonly<{ status?: unknown; transactionHash?: unknown; blockNumber?: unknown; logs?: unknown }>

/**
 * The alarm's four reads for the version 3 BNB vault (purchaseAlarm.ts PurchaseAlarmInput), the first two through
 * `client`, the logs endpoint, the counter through `history`, and receipts through `receipts`, the chain's own node:
 * - readEvents(from, to): one eth_getLogs for the vault's GiftCreated topic, each log decoded by the vault reader,
 *   which counts a log only when this vault emitted it and throws for one of its logs that does not decode. Throws
 *   for a node on another chain, an answer that is not a list of logs, or a log outside the blocks asked for, so the
 *   alarm stops at that window instead of skipping it.
 * - latestBlock(): the logs node's latest block less ALARM_CONFIRMATIONS.
 * - nextGiftIdAt(block): the vault's nextGiftId at that block on the history node, which must be on BNB Chain.
 * - readReceipt(hash): eth_getTransactionReceipt on the receipts node, which must be on BNB Chain and answer a
 *   successful receipt for that hash; its logs are decoded by the same vault reader, and each purchase's block time
 *   comes from that node too. Throws for a hash that is not one, a receipt the node does not have, a failed
 *   transaction, or a receipt or block out of shape.
 * Throws, before any request, unless the client names BNB Chain and the vault is the registry's version 3 BNB vault.
 */
export function bnbAlarmReads(
  client: AlarmLogReader,
  history: AlarmCounterReader,
  receipts: AlarmReceiptReader,
  vault: Address,
): Pick<Parameters<typeof runPurchaseAlarm>[0], 'readEvents' | 'readReceipt' | 'latestBlock' | 'nextGiftIdAt'> {
  const reader = escrowVault(client as BscClient, vault)
  let onChain = false
  const checkChain = async () => {
    if (onChain) return
    if ((await client.getChainId()) !== 56) throw new Error('The logs node is not on BNB Chain.')
    onChain = true
  }
  let historyOnChain = false
  const nextGiftIdAt = async (blockNumber: bigint): Promise<bigint> => {
    if (!historyOnChain) {
      if ((await history.getChainId()) !== 56) throw new Error('The history node is not on BNB Chain.')
      historyOnChain = true
    }
    return history.readContract({ address: reader.address, abi: bStockGiftVaultAbi, functionName: 'nextGiftId', blockNumber })
  }

  const readEvents = async (fromBlock: bigint, toBlock: bigint): Promise<AlarmEvents> => {
    await checkChain()
    const raw: unknown = await client.request({
      method: 'eth_getLogs',
      params: [{ address: reader.address, fromBlock: toHex(fromBlock), toBlock: toHex(toBlock), topics: [CREATED] }],
    })
    if (!Array.isArray(raw)) throw new Error('The logs node did not answer with a list.')
    const created: GiftCreatedEvent[] = []
    for (const log of raw as RawLog[]) {
      if (typeof log?.blockNumber !== 'string' || !QUANTITY.test(log.blockNumber)) throw new Error('A log has no block number.')
      const blockNumber = BigInt(log.blockNumber)
      if (blockNumber < fromBlock || blockNumber > toBlock) throw new Error('The logs node answered with a log outside the blocks asked for.')
      if (!Array.isArray(log.topics) || typeof log.data !== 'string' || !isHex(log.data)) throw new Error('A log is malformed.')
      const event = reader.decodeEvent({ address: String(log.address), topics: log.topics as Hex[], data: log.data, removed: log.removed === true })
      // Left as found: a hash that is not one fails its receipt read, so the run stops at this window.
      const transactionHash = log.transactionHash as Hash
      if (event?.eventName === 'GiftCreated') {
        const { giftId, token, sender, claimKey, slots, opensAt, expiry, gateToken, gateMin } = event.args
        created.push({ giftId, token, sender, claimKey, slots, opensAt, expiry, gateToken, gateMin, transactionHash })
      }
    }
    return { created }
  }

  let receiptsOnChain = false
  const times = new Map<bigint, bigint>()
  const timeOf = async (blockNumber: bigint): Promise<bigint> => {
    const known = times.get(blockNumber)
    if (known !== undefined) return known
    const block = await receipts.getBlock({ blockNumber })
    if (block.number !== blockNumber || typeof block.timestamp !== 'bigint') throw new Error('The BSC node answered for another block.')
    times.set(blockNumber, block.timestamp)
    return block.timestamp
  }
  const readReceipt = async (transactionHash: Hash): Promise<ReceiptEvents> => {
    if (!receiptsOnChain) {
      if ((await receipts.getChainId()) !== 56) throw new Error('The BSC node is not on BNB Chain.')
      receiptsOnChain = true
    }
    if (typeof transactionHash !== 'string' || !HASH.test(transactionHash)) throw new Error('A GiftCreated names no transaction.')
    const raw: unknown = await receipts.request({ method: 'eth_getTransactionReceipt', params: [transactionHash] })
    if (typeof raw !== 'object' || raw === null) throw new Error('The BSC node does not have this receipt.')
    const receipt = raw as RawReceipt
    if (receipt.status !== '0x1') throw new Error('The transaction did not succeed.')
    if (typeof receipt.transactionHash !== 'string' || receipt.transactionHash.toLowerCase() !== transactionHash.toLowerCase()) {
      throw new Error('The BSC node answered for another transaction.')
    }
    if (typeof receipt.blockNumber !== 'string' || !QUANTITY.test(receipt.blockNumber) || !Array.isArray(receipt.logs)) throw new Error('The receipt is malformed.')
    const blockNumber = BigInt(receipt.blockNumber)
    const createdIds: bigint[] = []
    const bought: GiftBoughtEvent[] = []
    for (const log of receipt.logs as RawLog[]) {
      if (!Array.isArray(log?.topics) || typeof log.data !== 'string' || !isHex(log.data)) throw new Error('A receipt log is malformed.')
      const event = reader.decodeEvent({ address: String(log.address), topics: log.topics as Hex[], data: log.data, removed: log.removed === true })
      if (event?.eventName === 'GiftCreated') createdIds.push(event.args.giftId)
      else if (event?.eventName === 'GiftBought') {
        const { giftId, payer, amountIn, received } = event.args
        bought.push({ giftId, payer, amountIn, received, transactionHash, blockNumber, blockTimestamp: await timeOf(blockNumber) })
      }
    }
    return { createdIds, bought }
  }

  const latestBlock = async (): Promise<bigint> => {
    await checkChain()
    const latest = await client.getBlockNumber({ cacheTime: 0 })
    return latest > ALARM_CONFIRMATIONS ? latest - ALARM_CONFIRMATIONS : 0n
  }

  return { readEvents, readReceipt, latestBlock, nextGiftIdAt }
}

/**
 * GET /api/bnb/keeper, the daily job: runBnbEscrowKeeper for the version 3 vault, at most BNB_KEEPER_MAX_REFUNDS
 * refunds, then runPurchaseAlarm for it in BNB_ALARM_WINDOW_BLOCKS windows. The alarm runs even when the keeper
 * failed, because it is how a stolen approver key shows itself. Answers { kind: 'keeper', keeper, alarm, failed },
 * a thrown failure named by its kind only. `failed` lists 'keeper' when the keeper threw, 'purchase_alarm' when the
 * alarm threw or ended 'failed' at any step, and 'unlogged_purchase' when it found a purchase no logged ServerOk
 * covers; any of them makes the reply a 500, so the platform's schedule shows the run as failed. Only a whole run, none
 * of them, the keeper's run whole (keeperRunFinished) and the alarm caught up (alarmRunFinished), records its finish
 * time for BNB Chain (markKeeperOk); any other logs 'keeper_ok_withheld'. Neither changes anything it answers.
 */
export async function handleBnbKeeper(deps: BnbKeeperDeps, _context: RouteContext): Promise<Handled> {
  const failure = (error: unknown) => (error instanceof Error ? error.name : 'unknown')
  const failed: string[] = []
  let keeper: unknown
  try {
    keeper = await runBnbEscrowKeeper({
      client: deps.client,
      history: deps.history,
      relayer: deps.relayer,
      store: deps.store,
      maxRefunds: BNB_KEEPER_MAX_REFUNDS,
      log: deps.log,
    })
  } catch (error) {
    deps.log({ event: 'bnb_keeper_failed', name: failure(error) })
    keeper = { ran: false, reason: 'failed' }
    failed.push('keeper')
  }
  let alarm: unknown
  try {
    const run = await runPurchaseAlarm({
      chainId: 56,
      vault: deps.vault,
      ...bnbAlarmReads(deps.logs, deps.history, deps.client, deps.vault),
      windowBlocks: BNB_ALARM_WINDOW_BLOCKS,
      store: deps.store,
      signatureLog: deps.signatureLog,
    })
    alarm = run
    if (run.kind === 'failed') failed.push('purchase_alarm')
    if (run.kind !== 'up_to_date' && run.unlogged.length > 0) failed.push('unlogged_purchase')
  } catch (error) {
    deps.log({ event: 'bnb_alarm_failed', name: failure(error) })
    alarm = { kind: 'failed', step: 'start' }
    failed.push('purchase_alarm')
  }
  const reply = { kind: 'keeper', keeper, alarm, failed }
  if (failed.length > 0) return { result: reply, setCookies: [], status: 500 }
  if (keeperRunFinished(keeper) && alarmRunFinished(alarm)) await markKeeperOk(deps.store, 56, Math.floor(Date.now() / 1000), deps.log)
  else deps.log({ event: 'keeper_ok_withheld', chainId: 56 })
  return reply
}
