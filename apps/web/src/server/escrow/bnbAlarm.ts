import { getAbiItem, isHex, toEventSelector, toHex, type Address, type Hash, type Hex } from 'viem'
import type { Store } from '@moi/base/store'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { runBnbEscrowKeeper } from '@moi/bnb/escrow/keeper'
import type { EscrowRelayer } from '@moi/bnb/escrow/relayer'
import { escrowVault } from '@moi/bnb/escrow/vault'
import type { createBscClient } from '@moi/bnb/chain'
import type { GiftBoughtEvent, GiftCreatedEvent } from '@moi/escrow/serverOk'
import type { Handled, RouteContext } from './frame.ts'
import { runPurchaseAlarm, type AlarmEvents } from './purchaseAlarm.ts'
import type { SignatureLog } from './signatureLog.ts'

// BNB Chain's daily job (GET /api/bnb/keeper, vercel.json): the version 3 refund keeper, then the stolen-key alarm
// over the vault's purchases (ruling 8). The alarm reads GiftBought and GiftCreated from BNB_LOGS_RPC, the endpoint
// the proof count reads events from, and only through blocks BNB Chain treats as final.

/** Blocks the alarm leaves unread behind the latest, as the proof count does on BNB Chain, so a short reorganisation never moves an event it read. */
export const ALARM_CONFIRMATIONS = 15n
/** Blocks per alarm window: half of the 10,000-block range publicnode answered in one eth_getLogs (proofCount.ts). */
export const BNB_ALARM_WINDOW_BLOCKS = 5_000n
/**
 * Refunds per keeper run. A refund waits for its receipt, about a second on BNB Chain and a minute at the most, so
 * twenty leave the alarm its share of the route's 300 seconds on a normal day; the rest wait for the next run.
 */
export const BNB_KEEPER_MAX_REFUNDS = 20
// Block times are asked for a few at a time, so a window full of purchases never sends a burst of requests.
const BLOCK_READS_AT_ONCE = 8

type BscClient = ReturnType<typeof createBscClient>

/** The reads the alarm makes of the logs endpoint. A viem public client on BNB Chain fits. */
export type AlarmLogReader = Pick<BscClient, 'chain' | 'getChainId' | 'getBlockNumber' | 'getBlock' | 'request'>
/** The read the alarm makes of the history node, which keeps old state: the vault's gift counter at a past block. */
export type AlarmCounterReader = Pick<BscClient, 'getChainId' | 'readContract'>

export type BnbKeeperDeps = Readonly<{
  vault: Address
  /** The BSC node the relayer reads. */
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

const BOUGHT = toEventSelector(getAbiItem({ abi: bStockGiftVaultAbi, name: 'GiftBought' }))
const CREATED = toEventSelector(getAbiItem({ abi: bStockGiftVaultAbi, name: 'GiftCreated' }))
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/

type RawLog = Readonly<{ address?: unknown; topics?: unknown; data?: unknown; blockNumber?: unknown; transactionHash?: unknown; removed?: unknown }>

/**
 * The alarm's three reads for the version 3 BNB vault (purchaseAlarm.ts PurchaseAlarmInput), the first two through
 * `client`, the logs endpoint, and the counter through `history`:
 * - readEvents(from, to): one eth_getLogs for the vault's GiftBought and GiftCreated topics, each log decoded by the
 *   vault reader, which counts a log only when this vault emitted it and throws for one of its logs that does not
 *   decode; then each purchase block's time. Throws for a node on another chain, an answer that is not a list of
 *   logs, or a log outside the blocks asked for, so the alarm stops at that window instead of skipping it.
 * - latestBlock(): the logs node's latest block less ALARM_CONFIRMATIONS.
 * - nextGiftIdAt(block): the vault's nextGiftId at that block on the history node, which must be on BNB Chain.
 * Throws, before any request, unless the client names BNB Chain and the vault is the registry's version 3 BNB vault.
 */
export function bnbAlarmReads(
  client: AlarmLogReader,
  history: AlarmCounterReader,
  vault: Address,
): Pick<Parameters<typeof runPurchaseAlarm>[0], 'readEvents' | 'latestBlock' | 'nextGiftIdAt'> {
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
      params: [{ address: reader.address, fromBlock: toHex(fromBlock), toBlock: toHex(toBlock), topics: [[BOUGHT, CREATED]] }],
    })
    if (!Array.isArray(raw)) throw new Error('The logs node did not answer with a list.')
    const bought: Array<Omit<GiftBoughtEvent, 'blockTimestamp'>> = []
    const created: GiftCreatedEvent[] = []
    for (const log of raw as RawLog[]) {
      if (typeof log?.blockNumber !== 'string' || !QUANTITY.test(log.blockNumber)) throw new Error('A log has no block number.')
      const blockNumber = BigInt(log.blockNumber)
      if (blockNumber < fromBlock || blockNumber > toBlock) throw new Error('The logs node answered with a log outside the blocks asked for.')
      if (!Array.isArray(log.topics) || typeof log.data !== 'string' || !isHex(log.data)) throw new Error('A log is malformed.')
      const event = reader.decodeEvent({ address: String(log.address), topics: log.topics as Hex[], data: log.data, removed: log.removed === true })
      // Left as found: findUnloggedPurchases flags a purchase whose transaction hash is not one.
      const transactionHash = log.transactionHash as Hash
      if (event?.eventName === 'GiftBought') {
        const { giftId, payer, amountIn, received } = event.args
        bought.push({ giftId, payer, amountIn, received, transactionHash, blockNumber })
      } else if (event?.eventName === 'GiftCreated') {
        const { giftId, token, sender, claimKey, slots, opensAt, expiry, gateToken, gateMin } = event.args
        created.push({ giftId, token, sender, claimKey, slots, opensAt, expiry, gateToken, gateMin, transactionHash })
      }
    }
    const times = new Map<bigint, bigint>()
    const blocks = [...new Set(bought.map((purchase) => purchase.blockNumber))]
    for (let i = 0; i < blocks.length; i += BLOCK_READS_AT_ONCE) {
      await Promise.all(
        blocks.slice(i, i + BLOCK_READS_AT_ONCE).map(async (blockNumber) => {
          const block = await client.getBlock({ blockNumber })
          if (block.number !== blockNumber || typeof block.timestamp !== 'bigint') throw new Error('The logs node answered for another block.')
          times.set(blockNumber, block.timestamp)
        }),
      )
    }
    return {
      bought: bought.map((purchase) => ({ ...purchase, blockTimestamp: times.get(purchase.blockNumber) as bigint })),
      created,
    }
  }

  const latestBlock = async (): Promise<bigint> => {
    await checkChain()
    const latest = await client.getBlockNumber({ cacheTime: 0 })
    return latest > ALARM_CONFIRMATIONS ? latest - ALARM_CONFIRMATIONS : 0n
  }

  return { readEvents, latestBlock, nextGiftIdAt }
}

/**
 * GET /api/bnb/keeper, the daily job: runBnbEscrowKeeper for the version 3 vault, at most BNB_KEEPER_MAX_REFUNDS
 * refunds, then runPurchaseAlarm for it in BNB_ALARM_WINDOW_BLOCKS windows. The alarm runs even when the keeper
 * failed, because it is how a stolen approver key shows itself. Answers { kind: 'keeper', keeper, alarm }, a failure
 * of either named by its kind only.
 */
export async function handleBnbKeeper(deps: BnbKeeperDeps, _context: RouteContext): Promise<Handled> {
  const failure = (error: unknown) => (error instanceof Error ? error.name : 'unknown')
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
  }
  let alarm: unknown
  try {
    alarm = await runPurchaseAlarm({
      chainId: 56,
      vault: deps.vault,
      ...bnbAlarmReads(deps.logs, deps.history, deps.vault),
      windowBlocks: BNB_ALARM_WINDOW_BLOCKS,
      store: deps.store,
      signatureLog: deps.signatureLog,
    })
  } catch (error) {
    deps.log({ event: 'bnb_alarm_failed', name: failure(error) })
    alarm = { kind: 'failed', step: 'start' }
  }
  const reply = { kind: 'keeper', keeper, alarm }
  return reply
}
