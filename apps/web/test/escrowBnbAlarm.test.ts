// Not covered here: a real BNB logs endpoint, history node, BSC node and store. A fake logs node answers eth_getLogs
// for exactly the blocks it is asked about, with logs encoded from the vault's own ABI, or with the empty list
// publicnode gives for blocks it no longer serves (measured 30 November 2026 by a separate live probe of publicnode),
// or with a purchase's GiftCreated but not its GiftBought; a fake history node answers the vault's gift counter; a fake
// BSC node answers each transaction's receipt; a fake store runs a copy of the cursor and signature log scripts. So
// this proves which blocks the alarm reads, that a purchase found in a receipt is held to the log, and that an answer
// missing a gift or a receipt stops the run; a separate live check, not part of this suite, reads the real nodes.
// The refund keeper the daily job runs first is a stand-in here; its suite is chains/bnb/core.
import { encodeAbiParameters, encodeEventTopics, getAddress, keccak256, toHex, zeroAddress, type AbiParameter, type Address, type Hex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SCRIPTS, type Store, type StoreRedis } from '@moi/base/store'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { currentVault } from '@moi/escrow/registry'
import {
  ALARM_CONFIRMATIONS,
  BNB_ALARM_WINDOW_BLOCKS,
  bnbAlarmReads,
  handleBnbKeeper,
  type AlarmCounterReader,
  type AlarmLogReader,
  type AlarmReceiptReader,
  type BnbKeeperDeps,
} from '../src/server/escrow/bnbAlarm.ts'
import { escrowReply } from '../src/server/escrow/frame.ts'
import { alarmCursorKey, alarmKey, runPurchaseAlarm } from '../src/server/escrow/purchaseAlarm.ts'
import { SIGNATURE_LOG_SCRIPTS, signatureLog } from '../src/server/escrow/signatureLog.ts'

vi.mock('server-only', () => ({}))
vi.mock('@moi/bnb/escrow/keeper', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runBnbEscrowKeeper: async () => ({ ran: true, refunds: [] }),
}))

afterEach(() => {
  vi.restoreAllMocks()
})

const VAULT = currentVault(56)?.address as Address
const LATEST = 136_600_000n
const NVDAB = getAddress('0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436')
const PAYER = getAddress('0xe32ED9B9FD52C156856Dea37F65D04F13363F898')
const CLAIM_KEY = getAddress('0x894AC2C302e34f0149c4902e605FE93C29C7eea9')

class FakeRedis {
  readonly strings = new Map<string, string>()

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null
  }

  async set(key: string, value: string, options?: { nx?: boolean }): Promise<'OK' | null> {
    if (options?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    const [key = ''] = keys
    const [value = ''] = args
    if (script === SIGNATURE_LOG_SCRIPTS.page) return ['0', []]
    if (script === SCRIPTS.cursor) {
      const current = this.strings.get(key)
      if (current === undefined || BigInt(value) > BigInt(current)) this.strings.set(key, value)
      return this.strings.get(key) ?? null
    }
    throw new Error('The fake store does not know this script.')
  }
}

function vaultLog(eventName: 'GiftCreated' | 'GiftBought', args: Record<string, unknown>, blockNumber: bigint, transactionHash: Hex) {
  const item = bStockGiftVaultAbi.find((entry) => entry.type === 'event' && entry.name === eventName)
  if (item === undefined || item.type !== 'event') throw new Error(`no event ${eventName}`)
  const plain: AbiParameter[] = item.inputs.filter((input) => !input.indexed)
  return {
    address: VAULT.toLowerCase(),
    topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName, args: args as never }),
    data: encodeAbiParameters(plain, plain.map((input) => args[input.name ?? ''])),
    blockNumber: toHex(blockNumber),
    transactionHash,
    logIndex: '0x0',
    removed: false,
  }
}

// One purchase: its GiftCreated and GiftBought in one transaction, in block `blockNumber`.
function purchase(giftId: bigint, blockNumber: bigint) {
  const tx = keccak256(toHex(`purchase ${giftId}`))
  return [
    vaultLog('GiftCreated', { giftId, token: NVDAB, sender: PAYER, claimKey: CLAIM_KEY, amountPerSlot: 6_000n, slots: 1, opensAt: 0n, expiry: 1_800_000_000n, gateToken: zeroAddress, gateMin: 0n }, blockNumber, tx),
    vaultLog('GiftBought', { giftId, payer: PAYER, amountIn: 10n ** 18n, received: 6_000n, remainder: 0n }, blockNumber, tx),
  ]
}

// Gift 41 is made at LATEST - 50 and gift 42 at LATEST - 10. The logs node answers eth_getLogs honestly, or, with
// `dropsOld`, the way publicnode answers blocks it no longer serves: an empty list, or, with `dropsBought`, with every
// GiftCreated but no GiftBought. The history node's counter is honest. The BSC node answers each transaction's receipt
// with all its logs, or, with `receiptsDown`, refuses.
function nodes(over: Partial<{ dropsOld: boolean; dropsBought: boolean; receiptsDown: boolean }> = {}) {
  const logs = [...purchase(41n, LATEST - 50n), ...purchase(42n, LATEST - 10n)]
  const bought = encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftBought' })[0]
  const asked: Array<{ from: bigint; to: bigint }> = []
  const counterAt: bigint[] = []
  const receiptsAsked: Hex[] = []
  const client = {
    chain: { id: 56 },
    getChainId: async () => 56,
    getBlockNumber: async () => LATEST,
    request: async ({ params }: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => {
      const from = BigInt(params[0].fromBlock)
      const to = BigInt(params[0].toBlock)
      asked.push({ from, to })
      if (over.dropsOld === true) return []
      const inRange = logs.filter((log) => BigInt(log.blockNumber) >= from && BigInt(log.blockNumber) <= to)
      return over.dropsBought === true ? inRange.filter((log) => log.topics[0] !== bought) : inRange
    },
  } as unknown as AlarmLogReader
  const receipts = {
    getChainId: async () => 56,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: 1_796_000_000n + blockNumber - LATEST }),
    request: async ({ method, params }: { method: string; params: [Hex] }) => {
      if (method !== 'eth_getTransactionReceipt') throw new Error(`unexpected ${method}`)
      receiptsAsked.push(params[0])
      if (over.receiptsDown === true) throw new Error('rate limited')
      const inTx = logs.filter((log) => log.transactionHash === params[0])
      return inTx.length === 0 ? null : { status: '0x1', transactionHash: params[0], blockNumber: inTx[0]?.blockNumber, logs: inTx }
    },
  } as unknown as AlarmReceiptReader
  const history = {
    getChainId: async () => 56,
    readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber: bigint }) => {
      if (functionName !== 'nextGiftId') throw new Error(`unexpected ${functionName}`)
      counterAt.push(blockNumber)
      return 41n + (blockNumber >= LATEST - 50n ? 1n : 0n) + (blockNumber >= LATEST - 10n ? 1n : 0n)
    },
  } as unknown as AlarmCounterReader
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: 'moi:test:' }
  redis.strings.set(alarmCursorKey(store, 56, VAULT), String(LATEST - 100n))
  const run = () =>
    runPurchaseAlarm({ chainId: 56, vault: VAULT, ...bnbAlarmReads(client, history, receipts, VAULT), windowBlocks: BNB_ALARM_WINDOW_BLOCKS, store, signatureLog: signatureLog(store) })
  return { client, history, receipts, redis, store, asked, counterAt, receiptsAsked, run }
}

describe('the BNB purchase alarm', () => {
  it('the alarm reads only up to fifteen blocks behind the latest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { client, history, receipts, redis, store, asked, counterAt, run } = nodes()
    expect(await bnbAlarmReads(client, history, receipts, VAULT).latestBlock()).toBe(LATEST - ALARM_CONFIRMATIONS)
    const result = await run()

    expect(asked).toEqual([{ from: LATEST - 100n, to: LATEST - 15n }])
    expect(counterAt).toEqual([LATEST - 101n, LATEST - 15n])
    expect(result).toMatchObject({ kind: 'scanned', toBlock: LATEST - 15n, purchases: 1, caughtUp: true, unlogged: [{ giftId: 41n, payer: PAYER, reason: 'not_logged' }] })
    expect(redis.strings.get(alarmCursorKey(store, 56, VAULT))).toBe(String(LATEST - 14n))
    expect(redis.strings.has(alarmKey(store, 56, VAULT))).toBe(true)
  })

  it('the alarm fails closed when logs miss a created gift', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { redis, store, run } = nodes({ dropsOld: true })
    expect(await run()).toEqual({ kind: 'failed', step: 'incomplete_logs', nextBlock: LATEST - 100n, unlogged: [] })
    // The window is read again next time: the cursor stays, and no purchase was cleared or reported.
    expect(redis.strings.get(alarmCursorKey(store, 56, VAULT))).toBe(String(LATEST - 100n))
    expect(redis.strings.has(alarmKey(store, 56, VAULT))).toBe(false)
    expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({ event: 'alarm_incomplete_logs', chainId: 56, giftsCreated: '1', giftCreatedRead: 0 })

    // A counter the history node cannot give is no count, never a zero.
    const silent = nodes()
    ;(silent.history as { readContract: unknown }).readContract = async () => Promise.reject(new Error('rate limited'))
    expect(await silent.run()).toMatchObject({ kind: 'failed', step: 'gift_count', nextBlock: LATEST - 100n })
    expect(silent.redis.strings.get(alarmCursorKey(silent.store, 56, VAULT))).toBe(String(LATEST - 100n))
  })

  it('the alarm finds a purchase whose GiftBought the logs node dropped', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { redis, store, receiptsAsked, run } = nodes({ dropsBought: true })
    const result = await run()

    expect(result).toMatchObject({ kind: 'scanned', purchases: 1, unlogged: [{ giftId: 41n, payer: PAYER, reason: 'not_logged' }] })
    expect(receiptsAsked).toEqual([keccak256(toHex('purchase 41'))])
    expect(redis.strings.has(alarmKey(store, 56, VAULT))).toBe(true)
    expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({ event: 'alarm_unlogged_purchase', giftId: '41' })
  })

  it('an unreadable receipt fails the alarm', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { redis, store, run } = nodes({ receiptsDown: true })
    expect(await run()).toEqual({ kind: 'failed', step: 'receipt', nextBlock: LATEST - 100n, unlogged: [] })
    // The window is read again next time: the cursor stays, and nothing was cleared or reported.
    expect(redis.strings.get(alarmCursorKey(store, 56, VAULT))).toBe(String(LATEST - 100n))
    expect(redis.strings.has(alarmKey(store, 56, VAULT))).toBe(false)

    // A node that does not know the transaction is no receipt either, never a purchase-free one.
    const unknown = nodes()
    ;(unknown.receipts as { request: unknown }).request = async () => null
    expect(await unknown.run()).toMatchObject({ kind: 'failed', step: 'receipt', nextBlock: LATEST - 100n })
  })

  it('a BNB keeper run that finds an unlogged purchase answers 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { client, history, receipts, redis, store } = nodes()
    const deps = { vault: VAULT, client: receipts, history, logs: client, relayer: {}, store, signatureLog: signatureLog(store), log: () => undefined } as unknown as BnbKeeperDeps
    const context = { request: new Request('https://moigift.site/api/bnb/keeper'), meta: { headers: new Headers(), clientIp: '' } }

    const found = escrowReply(await handleBnbKeeper(deps, context))
    expect(found.status).toBe(500)
    expect(await found.json()).toMatchObject({
      kind: 'keeper',
      keeper: { ran: true },
      alarm: { kind: 'scanned', purchases: 1, unlogged: [{ giftId: '41', payer: PAYER, reason: 'not_logged' }] },
      failed: ['unlogged_purchase'],
    })
    expect(redis.strings.has(alarmKey(store, 56, VAULT))).toBe(true)

    // The next run has nothing new to read, and a run that found nothing answers 200.
    const quiet = escrowReply(await handleBnbKeeper(deps, context))
    expect(quiet.status).toBe(200)
    expect(await quiet.json()).toMatchObject({ alarm: { kind: 'up_to_date' }, failed: [] })
  })
})
