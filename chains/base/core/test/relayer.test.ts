// Not covered here: a real node, Base's gas price oracle and Upstash. Fakes stand in for the public client,
// the relayer's wallet and the store's Redis, while the real relayer.ts and store.ts code runs over them. So
// this file proves the order of the seven rules, every refusal code, what is written to the store and what is
// counted, not how a node answers, how far a real node lags or how the Lua scripts run; prove-keeper and
// prove-gate run the same code on Base Sepolia. The wait for a lagging node runs on vitest's fake clock. The version
// 3 cases run against the registry's real vault addresses with fake escrow counters; escrowRelay.test.ts runs the
// real counters and the purchase record, and a separate live dry run, not part of this suite, estimates the calls
// on Base mainnet.
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  parseTransaction,
  sliceHex,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base, baseSepolia } from 'viem/chains'
import { describe, expect, it, vi } from 'vitest'
import { vaultsOn } from '@moi/escrow/registry'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { carriesBuilderCode, DATA_SUFFIX, withBuilderCode } from '../src/builderCode.ts'
import { b20GiftVaultAbi } from '../src/escrow/abi.ts'
import {
  CANCEL_GAS,
  CLAIM_AND_DECLINE_CAP_PERCENT,
  dayCapFor,
  GAS_RULES,
  gasLimitFor,
  PAYER_SHARE_DIVISOR,
  PURCHASE_CAP_PERCENT,
  purchaseCapsFor,
  SENDER_SHARE_DIVISOR,
  senderCapFor,
  vaultCallData,
  NODE_CATCH_UP_POLL_MS,
  NODE_CATCH_UP_WAIT_MS,
  NONCE_SETTLE_WAIT_SECONDS,
  RELAYER_LOCK_POLL_MS,
  RELAYER_LOCK_WAIT_MS,
  RELAYER_PRIORITY_FEE_WEI,
  makeRelayerWalletClient,
  refusedBeforeSend,
  relayClaim,
  relayDecline,
  relayRefund,
  relayVaultCall,
  settleRelayerNonce,
  utcDay,
  withRelayerLock,
  type EscrowVaultCall,
  type EscrowCounters,
  type RelayerDeps,
  type RelayerLock,
  type RelayerLogLine,
  type SpendCounter,
  type VaultCall,
} from '../src/relayer.ts'
import { SCRIPTS, type StoreRedis } from '../src/store.ts'

const SEPOLIA = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const relayerAccount = privateKeyToAccount(`0x${'66'.repeat(32)}`)
const relayer = relayerAccount.address
const sender: Address = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')
const recipient: Address = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const GIFT_ID = 12n
const TX_HASH: Hash = `0x${'ab'.repeat(32)}`
const STUCK_HASH: Hash = `0x${'5c'.repeat(32)}`
const CANCEL_HASH: Hash = `0x${'cc'.repeat(32)}`
// 23:59:59 UTC on 18 November 2026, and the next second, which is 19 November.
const LAST_SECOND = 1_795_046_399n
const MIDNIGHT = 1_795_046_400n
const GAS_ESTIMATE = 100_000n
const GAS_LIMIT = 120_000n
const MAX_FEE = 7_000_000n
const L1_ESTIMATE = 40_000_000_000n
const GAS_USED = 90_000n
const EFFECTIVE_PRICE = 6_000_000n
const RECEIPT_L1 = 35_000_000_000n
const WORST_CASE = GAS_LIMIT * MAX_FEE + L1_ESTIMATE
const REAL_COST = GAS_USED * EFFECTIVE_PRICE + RECEIPT_L1
const CAP = 10_000_000_000_000_000n
const CLAIM_CAP = (CAP * 80n) / 100n

const P = 'moi:t:'
const nonceKey = `${P}relayer:${SEPOLIA}:${relayer.toLowerCase()}:nonce`
const markKey = `${P}relayer:${SEPOLIA}:${relayer.toLowerCase()}:nonce_unsettled`
const lastSendKey = `${P}relayer:${SEPOLIA}:${relayer.toLowerCase()}:last_send`
const sentKey = (nonce: number) => `${P}relayer:${SEPOLIA}:${relayer.toLowerCase()}:sent:${nonce}`
const lockKey = `${P}lock:relayer:${SEPOLIA}`
const spendKey = (day: string) => `${P}relayer:${SEPOLIA}:spent:${day}`

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly failing = new Set<string>()
  onGet?: (key: string) => void
  onUnlock?: () => void
  onSpend?: (key: string, amount: bigint) => void

  eval = async (script: string, keys: string[], args: unknown[]) => {
    const name = Object.entries(SCRIPTS).find(([, body]) => body === script)?.[0] ?? '?'
    if (this.failing.has(name)) throw new Error('The operation was aborted due to timeout')
    const [key = ''] = keys
    const [arg = ''] = args.map(String)
    switch (name) {
      case 'unlock':
        this.onUnlock?.()
        if (this.strings.get(key) !== arg) return 0
        this.strings.delete(key)
        return 1
      case 'spend':
        this.onSpend?.(key, BigInt(arg))
        this.strings.set(key, (BigInt(this.strings.get(key) ?? '0') + BigInt(arg)).toString())
        return this.strings.get(key)
      default:
        throw new Error('ERR unknown script')
    }
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => {
    if (this.failing.has(`get ${key}`)) throw new Error('The operation was aborted due to timeout')
    this.onGet?.(key)
    return this.strings.get(key) ?? null
  }

  readonly expiries = new Map<string, number>()

  set = async (key: string, value: string, opts?: { nx?: boolean; px?: number; ex?: number }) => {
    if (this.failing.has(`set ${key}`)) throw new Error('The operation was aborted due to timeout')
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    if (opts?.ex !== undefined) this.expiries.set(key, opts.ex)
    return 'OK'
  }
}

type Receipt = {
  status: 'success' | 'reverted'
  logs: Array<{ address: Address; topics: Hex[]; data: Hex; logIndex: number }>
  l1Fee?: bigint | null
}

type World = {
  redis: FakeRedis
  chainNow: bigint
  pending: number
  /** Pending nonces a lagging node answers, one per read, before it answers `pending`. */
  stalePending: number[]
  /** The transactions the node answers getTransaction with, by hash. */
  nodeTxs: Map<string, { hash: Hash; from: Address; nonce: number; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }>
  /** The zero-value transfers the relayer sent itself to replace a stuck send. */
  cancels: Array<{ to: Address; value: bigint; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; dataSuffix: unknown }>
  maxFee: bigint
  calls: string[]
  sent: Array<{ functionName: string; args: readonly unknown[]; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; dataSuffix: unknown }>
  // The Builder Code each step was handed, and the call data inside the transaction the L1 fee was priced on.
  suffixes: { simulate?: unknown; estimate?: unknown }
  l1Data: Hex[]
  logs: RelayerLogLine[]
  receipt: () => Receipt
  fail: Set<'simulate' | 'nonce' | 'fees' | 'l1' | 'send' | 'receipt' | 'gift'>
  beforeSend?: () => void
  /** Whether the relayer lock key was present at each receipt wait. */
  lockAtReceipt: boolean[]
  /** What eth_estimateGas answers. */
  gasEstimate: bigint
  /** The vault, function and block each simulation, estimate and send named. */
  requests: Array<{ step: 'simulate' | 'estimate' | 'write'; address: unknown; functionName: unknown; blockTag: unknown; blockNumber: unknown }>
  /** The sender getGift names, and each getGift read with the block it named. */
  giftSender: unknown
  giftReads: Array<{ address: unknown; functionName: unknown; args: unknown; blockNumber: unknown }>
}

function eventLog(eventName: 'GiftClaimed' | 'GiftDeclined' | 'GiftRefunded', giftId: bigint, party: Address, from = vault) {
  if (eventName === 'GiftClaimed') {
    return {
      address: from,
      topics: encodeEventTopics({ abi: giftVaultAbi, eventName, args: { giftId, recipient: party } }) as Hex[],
      data: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }], [relayer, 1_000_000n, 1]),
      logIndex: 0,
    }
  }
  const data =
    eventName === 'GiftDeclined'
      ? encodeAbiParameters([{ type: 'uint256' }], [1_000_000n])
      : encodeAbiParameters([{ type: 'uint256' }, { type: 'uint32' }], [1_000_000n, 1])
  return {
    address: from,
    topics: encodeEventTopics({ abi: giftVaultAbi, eventName, args: { giftId, sender: party } }) as Hex[],
    data,
    logIndex: 0,
  }
}

function world(more: Partial<World> = {}): World {
  return {
    redis: new FakeRedis(),
    chainNow: LAST_SECOND - 100n,
    pending: 13,
    stalePending: [],
    nodeTxs: new Map(),
    cancels: [],
    maxFee: MAX_FEE,
    calls: [],
    sent: [],
    suffixes: {},
    l1Data: [],
    logs: [],
    receipt: () => ({ status: 'success', logs: [eventLog('GiftClaimed', GIFT_ID, recipient)], l1Fee: RECEIPT_L1 }),
    fail: new Set(),
    lockAtReceipt: [],
    gasEstimate: GAS_ESTIMATE,
    requests: [],
    giftSender: sender,
    giftReads: [],
    ...more,
  }
}

type ContractRequest = { dataSuffix?: unknown; address?: unknown; functionName?: unknown; blockTag?: unknown; blockNumber?: unknown; args?: unknown }

function depsOf(w: World, limits = { maxFeePerGasWei: 500_000_000n, dailyCapWei: CAP }): RelayerDeps {
  const failing = (what: 'simulate' | 'nonce' | 'fees' | 'l1' | 'receipt' | 'gift') => {
    if (w.fail.has(what)) throw new Error(`${what} failed`)
  }
  const client = {
    chain: baseSepolia,
    getBlock: async () => {
      w.calls.push('getBlock')
      return { number: 2_000n, timestamp: w.chainNow }
    },
    getTransactionCount: async () => {
      w.calls.push('getTransactionCount')
      failing('nonce')
      return w.stalePending.shift() ?? w.pending
    },
    getBlockNumber: async () => {
      w.calls.push('getBlockNumber')
      return 2_000n
    },
    readContract: async (p: ContractRequest) => {
      w.calls.push('readContract')
      w.giftReads.push({ address: p.address, functionName: p.functionName, args: p.args, blockNumber: p.blockNumber })
      failing('gift')
      return { sender: w.giftSender }
    },
    getTransaction: async ({ hash }: { hash: Hash }) => {
      w.calls.push('getTransaction')
      const tx = w.nodeTxs.get(hash)
      if (tx === undefined) throw new Error(`Transaction with hash "${hash}" could not be found.`)
      return tx
    },
    simulateContract: async (p: ContractRequest) => {
      w.calls.push('simulateContract')
      w.suffixes.simulate = p.dataSuffix
      w.requests.push({ step: 'simulate', address: p.address, functionName: p.functionName, blockTag: p.blockTag, blockNumber: p.blockNumber })
      failing('simulate')
      return {}
    },
    estimateContractGas: async (p: ContractRequest) => {
      w.calls.push('estimateContractGas')
      w.suffixes.estimate = p.dataSuffix
      w.requests.push({ step: 'estimate', address: p.address, functionName: p.functionName, blockTag: p.blockTag, blockNumber: p.blockNumber })
      return w.gasEstimate
    },
    estimateFeesPerGas: async () => {
      w.calls.push('estimateFeesPerGas')
      failing('fees')
      return { maxFeePerGas: w.maxFee, maxPriorityFeePerGas: RELAYER_PRIORITY_FEE_WEI }
    },
    // viem's estimateL1Fee reads Base's gas price oracle through `call`.
    call: async ({ data }: { data: Hex }) => {
      w.calls.push('l1Fee')
      const [serialized] = decodeAbiParameters([{ type: 'bytes' }], sliceHex(data, 4))
      w.l1Data.push(parseTransaction(serialized).data ?? '0x')
      failing('l1')
      return { data: encodeAbiParameters([{ type: 'uint256' }], [L1_ESTIMATE]) }
    },
    waitForTransactionReceipt: async () => {
      w.calls.push('waitForTransactionReceipt')
      w.lockAtReceipt.push(w.redis.strings.has(lockKey))
      failing('receipt')
      return { blockNumber: 2_001n, gasUsed: GAS_USED, effectiveGasPrice: EFFECTIVE_PRICE, ...w.receipt() }
    },
  }
  const walletClient = {
    account: relayerAccount,
    chain: baseSepolia,
    writeContract: async (p: { address?: unknown; functionName: string; args: readonly unknown[]; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; dataSuffix?: unknown }) => {
      w.calls.push('writeContract')
      w.requests.push({ step: 'write', address: p.address, functionName: p.functionName, blockTag: undefined, blockNumber: undefined })
      w.beforeSend?.()
      if (w.fail.has('send')) throw new Error('fetch failed')
      w.sent.push({ functionName: p.functionName, args: p.args, nonce: p.nonce, gas: p.gas, maxFeePerGas: p.maxFeePerGas, maxPriorityFeePerGas: p.maxPriorityFeePerGas, dataSuffix: p.dataSuffix })
      w.pending += 1
      return TX_HASH
    },
    sendTransaction: async (p: { to: Address; value: bigint; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; dataSuffix?: unknown }) => {
      w.calls.push('sendTransaction')
      if (w.fail.has('send')) throw new Error('fetch failed')
      w.cancels.push({ to: p.to, value: p.value, nonce: p.nonce, gas: p.gas, maxFeePerGas: p.maxFeePerGas, maxPriorityFeePerGas: p.maxPriorityFeePerGas, dataSuffix: p.dataSuffix })
      w.pending += 1
      return CANCEL_HASH
    },
  }
  return {
    chainId: SEPOLIA,
    client,
    walletClient,
    vault,
    store: { redis: w.redis as unknown as StoreRedis, prefix: P },
    limits,
    log: (line: RelayerLogLine) => w.logs.push(line),
  } as unknown as RelayerDeps
}

const claim = { giftId: GIFT_ID, recipient, keySignature: `0x${'11'.repeat(65)}` as Hex, deadline: 1_795_046_000n, approval: `0x${'22'.repeat(65)}` as Hex }

async function underLock<T>(deps: RelayerDeps, fn: (lock: RelayerLock) => Promise<T>): Promise<T> {
  const result = await withRelayerLock(deps, fn)
  if (!result.ran) throw new Error(`relayer lock ${result.reason}`)
  return result.value
}

const relay = (w: World, deps = depsOf(w)) => underLock(deps, (lock) => relayClaim(deps, lock, claim))

// Runs `work` on the fake clock, long enough for the whole wait for a lagging node, and says how long it took.
async function timed<T>(work: () => Promise<T>): Promise<{ value: T; waitedMs: number }> {
  vi.useFakeTimers()
  try {
    const started = Date.now()
    let waitedMs = -1
    const pending = work().then((value) => {
      waitedMs = Date.now() - started
      return value
    })
    await vi.advanceTimersByTimeAsync(NODE_CATCH_UP_WAIT_MS + 1_000)
    return { value: await pending, waitedMs }
  } finally {
    vi.useRealTimers()
  }
}

const late = async <T>(work: () => Promise<T>): Promise<T> => (await timed(work)).value

describe('relayVaultCall: a claim that lands', () => {
  it('sent: the chain pending nonce, our gas and fee fields, the store nonce moved on, the real cost counted', async () => {
    const w = world()
    const result = await relay(w)
    expect(result).toEqual({
      kind: 'sent',
      hash: TX_HASH,
      blockNumber: 2_001n,
      costWei: REAL_COST,
      claimed: { giftId: GIFT_ID, recipient, amount: 1_000_000n },
    })
    expect(w.sent).toEqual([
      {
        functionName: 'claim',
        args: [GIFT_ID, recipient, claim.keySignature, claim.deadline, claim.approval],
        nonce: 13,
        gas: GAS_LIMIT,
        maxFeePerGas: MAX_FEE,
        maxPriorityFeePerGas: RELAYER_PRIORITY_FEE_WEI,
        dataSuffix: DATA_SUFFIX,
      },
    ])
    expect(w.redis.strings.get(nonceKey)).toBe('14')
    expect(w.redis.strings.get(lastSendKey)).toBe(`13:${TX_HASH}`)
    expect(w.redis.strings.get(sentKey(13))).toBe(TX_HASH)
    expect(w.redis.expiries.get(sentKey(13))).toBe(604_800)
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(REAL_COST.toString())
    expect(w.redis.strings.has(lockKey)).toBe(false)
  })

  it('runs the rules in order: nonce, simulation, fees, L1 fee, send, receipt', async () => {
    const w = world()
    await relay(w)
    expect(w.calls).toEqual([
      'getBlock',
      'getTransactionCount',
      'simulateContract',
      'estimateContractGas',
      'estimateFeesPerGas',
      'l1Fee',
      'writeContract',
      'waitForTransactionReceipt',
    ])
  })

  it('logs the reservation, the send and the money spent, with no key or signature', async () => {
    const w = world()
    await relay(w)
    expect(w.logs.map((l) => l.event)).toEqual(['relayer_spend_reserved', 'relayer_sent', 'relayer_spent'])
    expect(w.logs[0]).toMatchObject({ day: '2026-11-18', costWei: WORST_CASE.toString(), dayTotalWei: WORST_CASE.toString() })
    expect(w.logs[2]).toMatchObject({ day: '2026-11-18', costWei: REAL_COST.toString(), dayTotalWei: REAL_COST.toString() })
    const written = JSON.stringify(w.logs)
    expect(written).not.toContain('66'.repeat(32))
    expect(written).not.toContain('11'.repeat(65))
  })

  it('the priority fee is the floor even when the fee estimate is lower', async () => {
    const w = world({ maxFee: 1n })
    await relay(w)
    expect(w.sent[0]?.maxFeePerGas).toBe(RELAYER_PRIORITY_FEE_WEI)
  })

  it('relayDecline and relayRefund send their own call and match the event on the gift sender', async () => {
    const w = world({ receipt: () => ({ status: 'success', logs: [eventLog('GiftDeclined', GIFT_ID, sender)], l1Fee: 0n }) })
    const deps = depsOf(w)
    const keySignature = `0x${'33'.repeat(65)}` as Hex
    expect(await underLock(deps, (lock) => relayDecline(deps, lock, { giftId: GIFT_ID, keySignature, sender }))).toMatchObject({
      kind: 'sent',
      declined: { giftId: GIFT_ID, sender, amount: 1_000_000n },
    })
    w.receipt = () => ({ status: 'success', logs: [eventLog('GiftRefunded', GIFT_ID, sender)], l1Fee: 0n })
    expect(await underLock(deps, (lock) => relayRefund(deps, lock, { giftId: GIFT_ID, sender }))).toMatchObject({
      kind: 'sent',
      refunded: { giftId: GIFT_ID, sender, amount: 1_000_000n },
    })
    expect(w.sent.map((s) => [s.functionName, s.args, s.nonce])).toEqual([
      ['decline', [GIFT_ID, keySignature], 13],
      ['refund', [GIFT_ID], 14],
    ])
  })
})

describe('relayVaultCall: the Builder Code (C43)', () => {
  const keySignature = `0x${'33'.repeat(65)}` as Hex
  const decline = { giftId: GIFT_ID, keySignature, sender }
  const sends: Array<[string, readonly unknown[], (d: RelayerDeps, l: RelayerLock) => Promise<unknown>]> = [
    ['claim', [GIFT_ID, recipient, claim.keySignature, claim.deadline, claim.approval], (d, l) => relayClaim(d, l, claim)],
    ['decline', [GIFT_ID, keySignature], (d, l) => relayDecline(d, l, decline)],
    ['refund', [GIFT_ID], (d, l) => relayRefund(d, l, { giftId: GIFT_ID, sender })],
  ]
  it.each(sends)('a %s is simulated, estimated, priced for L1 and sent with the suffix after the encoded call', async (functionName, args, send) => {
    const w = world()
    const deps = depsOf(w)
    await underLock(deps, (lock) => send(deps, lock))
    expect(w.suffixes).toEqual({ simulate: DATA_SUFFIX, estimate: DATA_SUFFIX })
    expect(w.sent.map((s) => [s.functionName, s.dataSuffix])).toEqual([[functionName, DATA_SUFFIX]])
    const encoded = encodeFunctionData({ abi: giftVaultAbi, functionName, args } as Parameters<typeof encodeFunctionData>[0])
    expect(w.l1Data).toEqual([withBuilderCode(encoded)])
    expect(carriesBuilderCode(w.l1Data[0] as Hex)).toBe(true)
  })

  it('the relayer wallet client carries the suffix itself, for any send made outside relayVaultCall', () => {
    const wallet = makeRelayerWalletClient('base-sepolia', 'https://sepolia.base.org', `0x${'66'.repeat(32)}`)
    expect(wallet.dataSuffix).toBe(DATA_SUFFIX)
  })
})

describe('relayVaultCall: rule 1, the lock', () => {
  it('lock_lost: a lock taken for another chain, before anything is read', async () => {
    const w = world()
    const deps = depsOf(w)
    const result = await underLock({ ...deps, chainId: 8453 }, (lock) => relayClaim(deps, lock, claim))
    expect(result).toMatchObject({ kind: 'refused', code: 'lock_lost' })
    expect(w.calls).toEqual([])
  })

  it('lock_lost: a lock that expired before the send, with nothing sent, the nonce untouched and the reservation given back', async () => {
    const w = world()
    w.redis.onGet = (key) => {
      if (key === lockKey && w.calls.includes('l1Fee')) w.redis.strings.set(lockKey, 'another-holder')
    }
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'lock_lost', detail: 'expired before the send' })
    expect(w.sent).toEqual([])
    expect(w.redis.strings.has(nonceKey)).toBe(false)
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe('0')
    expect(w.logs.map((l) => l.event)).toEqual(['relayer_spend_reserved', 'relayer_spend_returned'])
  })
})

describe('relayVaultCall: the lock covers the send, never the receipt', () => {
  it('the worst case is reserved and the nonce and send recorded while the lock is held; the receipt and its cost come after', async () => {
    const w = world()
    const atUnlock: Array<{ lock: boolean; nonce: string | undefined; lastSend: string | undefined; spent: string | undefined }> = []
    w.redis.onUnlock = () =>
      atUnlock.push({
        lock: w.redis.strings.has(lockKey),
        nonce: w.redis.strings.get(nonceKey),
        lastSend: w.redis.strings.get(lastSendKey),
        spent: w.redis.strings.get(spendKey('2026-11-18')),
      })
    let lockAtSend = false
    w.beforeSend = () => {
      lockAtSend = w.redis.strings.has(lockKey)
    }
    const deps = depsOf(w)
    const result = await withRelayerLock(deps, (lock) => relayClaim(deps, lock, claim))
    expect(result).toMatchObject({ ran: true, lost: false, value: { kind: 'sent' } })
    expect(lockAtSend).toBe(true)
    expect(atUnlock).toEqual([{ lock: true, nonce: '14', lastSend: `13:${TX_HASH}`, spent: WORST_CASE.toString() }])
    expect(w.lockAtReceipt).toEqual([false])
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(REAL_COST.toString())
  })

  it('a second sender takes the lock while the first still waits for its receipt', async () => {
    const w = world()
    const deps = depsOf(w)
    let secondRan: unknown
    const client = deps.client as unknown as { waitForTransactionReceipt: () => Promise<unknown> }
    const wait = client.waitForTransactionReceipt
    client.waitForTransactionReceipt = async () => {
      secondRan ??= await withRelayerLock(deps, async () => 'second sender ran')
      return wait()
    }
    expect((await withRelayerLock(deps, (lock) => relayClaim(deps, lock, claim))).ran).toBe(true)
    expect(secondRan).toEqual({ ran: true, value: 'second sender ran', lost: false })
  })

  it('a send that throws gives the lock up after the nonce write, with its worst case still counted and no hash recorded', async () => {
    const w = world({ fail: new Set(['send']) })
    const atUnlock: Array<{ nonce: string | undefined; spent: string | undefined }> = []
    w.redis.onUnlock = () => atUnlock.push({ nonce: w.redis.strings.get(nonceKey), spent: w.redis.strings.get(spendKey('2026-11-18')) })
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'timeout' })
    expect(atUnlock).toEqual([{ nonce: '14', spent: WORST_CASE.toString() }])
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(WORST_CASE.toString())
    expect(w.redis.strings.has(lastSendKey)).toBe(false)
  })

  it('a refusal before the send keeps the lock to the end, where withRelayerLock gives it up', async () => {
    const w = world({ fail: new Set(['simulate']) })
    const atUnlock: number[] = []
    w.redis.onUnlock = () => atUnlock.push(w.calls.length)
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'simulation_failed' })
    expect(atUnlock).toEqual([w.calls.length])
    expect(w.redis.strings.has(lockKey)).toBe(false)
  })

  it('refusedBeforeSend: true only for codes answered before anything reaches the node', () => {
    for (const code of ['lock_lost', 'relayer_unsettled', 'store_unavailable', 'rpc_unavailable', 'simulation_failed', 'gas_price_ceiling', 'daily_cap']) {
      expect(refusedBeforeSend(code)).toBe(true)
    }
    for (const code of ['timeout', 'reverted', 'no_event', 'toString', 'relayer_busy', '', undefined]) expect(refusedBeforeSend(code)).toBe(false)
  })
})

describe('withRelayerLock: waiting for a busy lock', () => {
  it('a busy lock is tried again every 250 ms and taken as soon as it frees', async () => {
    const w = world()
    w.redis.strings.set(lockKey, 'another-holder')
    let tries = 0
    const set = w.redis.set
    w.redis.set = async (key, value, opts) => {
      if (key === lockKey) tries += 1
      return set(key, value, opts)
    }
    vi.useFakeTimers()
    try {
      const pending = withRelayerLock(depsOf(w), async () => 'ran', { waitMs: RELAYER_LOCK_WAIT_MS })
      setTimeout(() => w.redis.strings.delete(lockKey), 1_100)
      await vi.advanceTimersByTimeAsync(1_300)
      expect(await pending).toEqual({ ran: true, value: 'ran', lost: false })
      expect(tries).toBe(Math.floor(1_100 / RELAYER_LOCK_POLL_MS) + 2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('busy after 10 s of waiting, and fn never runs', async () => {
    const w = world()
    w.redis.strings.set(lockKey, 'another-holder')
    vi.useFakeTimers()
    try {
      let ran = false
      let answer: unknown
      const pending = withRelayerLock(depsOf(w), async () => {
        ran = true
      }, { waitMs: RELAYER_LOCK_WAIT_MS }).then((r) => {
        answer = r
      })
      await vi.advanceTimersByTimeAsync(RELAYER_LOCK_WAIT_MS - 100)
      expect(answer).toBeUndefined()
      await vi.advanceTimersByTimeAsync(200)
      await pending
      expect(answer).toEqual({ ran: false, reason: 'busy' })
      expect(ran).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('without waitMs a busy lock answers at once; a waitMs outside 0 to 10 s throws before any request', async () => {
    const w = world()
    w.redis.strings.set(lockKey, 'another-holder')
    expect(await withRelayerLock(depsOf(w), async () => 'ran')).toEqual({ ran: false, reason: 'busy' })
    for (const waitMs of [-1, RELAYER_LOCK_WAIT_MS + 1, 1.5]) {
      await expect(withRelayerLock(depsOf(w), async () => 'ran', { waitMs })).rejects.toThrow(TypeError)
    }
  })
})

describe('relayVaultCall: rule 2, the nonce', () => {
  it('store equal to the chain: the chain pending nonce', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '13')
    await relay(w)
    expect(w.sent[0]?.nonce).toBe(13)
  })

  it('store below the chain: the chain pending nonce, never the store one', async () => {
    const w = world({ pending: 20 })
    w.redis.strings.set(nonceKey, '13')
    await relay(w)
    expect(w.sent[0]?.nonce).toBe(20)
    expect(w.redis.strings.get(nonceKey)).toBe('21')
  })

  it('relayer_unsettled: store above the chain, read again for 3 s, nothing simulated or sent, and the clock started in chain time', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '14')
    expect(await late(() => relay(w))).toEqual({ kind: 'refused', code: 'relayer_unsettled', detail: 'store 14, chain 13' })
    const reads = 1 + NODE_CATCH_UP_WAIT_MS / NODE_CATCH_UP_POLL_MS
    expect(w.calls).toEqual(['getBlock', ...Array.from({ length: reads }, () => 'getTransactionCount')])
    expect(w.redis.strings.get(markKey)).toBe(`14:${w.chainNow}`)
    expect(w.logs).toMatchObject([{ event: 'relayer_nonce_unsettled', storeNonce: '14', chainNonce: '13' }])
  })

  it('relayer_unsettled again until 10 minutes of chain time pass, then the first call resets and sends', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '14')
    const started = w.chainNow
    await late(() => relay(w))
    w.chainNow = started + NONCE_SETTLE_WAIT_SECONDS - 1n
    expect(await late(() => relay(w))).toMatchObject({ kind: 'refused', code: 'relayer_unsettled' })
    expect(w.redis.strings.get(markKey)).toBe(`14:${started}`)
    w.chainNow = started + NONCE_SETTLE_WAIT_SECONDS
    expect((await late(() => relay(w))).kind).toBe('sent')
    expect(w.sent.map((s) => s.nonce)).toEqual([13])
    expect(w.redis.strings.get(nonceKey)).toBe('14')
    expect(w.redis.strings.has(markKey)).toBe(false)
    expect(w.logs.map((l) => l.event)).toContain('relayer_nonce_reset')
  })

  it('a mark left for another nonce never shortens the wait: the clock starts again for this one', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '15')
    w.redis.strings.set(markKey, `14:${w.chainNow - 10_000n}`)
    w.pending = 14
    expect(await late(() => relay(w))).toMatchObject({ kind: 'refused', code: 'relayer_unsettled' })
    expect(w.redis.strings.get(markKey)).toBe(`15:${w.chainNow}`)
  })

  it('a node that answers the old pending nonce but knows our last send by hash: the send goes ahead at once with the store nonce, and its 10-minute clock starts', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '14')
    w.redis.strings.set(lastSendKey, `13:${TX_HASH}`)
    w.nodeTxs.set(TX_HASH, { hash: TX_HASH, from: relayer, nonce: 13 })
    const deps = depsOf(w)
    expect(await settleRelayerNonce(deps)).toEqual({ kind: 'settled', chainNonce: 13n })
    expect((await relay(w, deps)).kind).toBe('sent')
    expect(w.sent.map((s) => s.nonce)).toEqual([14])
    expect(w.calls.filter((c) => c === 'getTransactionCount')).toHaveLength(2)
    expect(w.redis.strings.get(nonceKey)).toBe('15')
    expect(w.redis.strings.get(lastSendKey)).toBe(`14:${TX_HASH}`)
    expect(w.redis.strings.get(markKey)).toBe(`14:${w.chainNow}`)
    expect(w.cancels).toEqual([])
    expect(w.logs.filter((l) => l.event === 'relayer_node_lagging')).toMatchObject([
      { storeNonce: '14', chainNonce: '13', txHash: TX_HASH },
      { storeNonce: '14', chainNonce: '13', txHash: TX_HASH },
    ])
  })

  it('a node that catches up inside 3 s: the send goes ahead with its pending nonce, and no clock is started', async () => {
    const w = world({ pending: 14, stalePending: [13, 13, 13, 13] })
    w.redis.strings.set(nonceKey, '14')
    w.redis.strings.set(lastSendKey, `13:${TX_HASH}`)
    const { value, waitedMs } = await timed(() => relay(w))
    expect(value.kind).toBe('sent')
    expect(waitedMs).toBe(4 * NODE_CATCH_UP_POLL_MS)
    expect(w.sent.map((s) => s.nonce)).toEqual([14])
    expect(w.calls.filter((c) => c === 'getTransaction')).toHaveLength(4)
    expect(w.redis.strings.has(markKey)).toBe(false)
    expect(w.logs.map((l) => l.event)).not.toContain('relayer_nonce_unsettled')
  })

  it('a send that never reached the node ends relayer_unsettled after 3 s; the node naming that hash for another sender or nonce does not count', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '14')
    w.redis.strings.set(lastSendKey, `13:${TX_HASH}`)
    const { value, waitedMs } = await timed(() => relay(w))
    expect(value).toEqual({ kind: 'refused', code: 'relayer_unsettled', detail: 'store 14, chain 13' })
    expect(waitedMs).toBe(NODE_CATCH_UP_WAIT_MS)
    expect(w.calls.filter((c) => c === 'getTransaction')).toHaveLength(1 + NODE_CATCH_UP_WAIT_MS / NODE_CATCH_UP_POLL_MS)
    expect(w.redis.strings.get(markKey)).toBe(`14:${w.chainNow}`)
    for (const tx of [{ hash: TX_HASH, from: sender, nonce: 13 }, { hash: TX_HASH, from: relayer, nonce: 12 }]) {
      w.nodeTxs.set(TX_HASH, tx)
      expect(await late(() => relay(w))).toMatchObject({ kind: 'refused', code: 'relayer_unsettled' })
    }
    expect(w.sent).toEqual([])
  })

  it('store_unavailable: the store nonce cannot be read, and nothing is sent', async () => {
    const w = world()
    w.redis.failing.add(`get ${nonceKey}`)
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'store_unavailable' })
    expect(w.sent).toEqual([])
  })

  it('rpc_unavailable: the chain pending nonce cannot be read', async () => {
    const w = world({ fail: new Set(['nonce']) })
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'rpc_unavailable', detail: 'nonce' })
  })
})

describe('relayVaultCall: a send the node holds but never mines', () => {
  // The send at nonce 13 was handed to the node, which still holds it unmined; the store moved on to 14, and the
  // store was first seen ahead of the chain `sinceAgo` seconds of chain time ago.
  const STUCK_FEE = 7_000_000n
  function stuckWorld(sinceAgo: bigint, more: Partial<World> = {}): World {
    const w = world(more)
    w.redis.strings.set(nonceKey, '14')
    w.redis.strings.set(lastSendKey, `13:${STUCK_HASH}`)
    w.redis.strings.set(sentKey(13), STUCK_HASH)
    w.redis.strings.set(markKey, `14:${w.chainNow - sinceAgo}`)
    w.nodeTxs.set(STUCK_HASH, { hash: STUCK_HASH, from: relayer, nonce: 13, maxFeePerGas: STUCK_FEE, maxPriorityFeePerGas: RELAYER_PRIORITY_FEE_WEI })
    return w
  }

  it('stuck past 10 minutes of chain time: replaced by a zero-value transfer to itself at that nonce, then the relay goes out next', async () => {
    const w = stuckWorld(NONCE_SETTLE_WAIT_SECONDS)
    expect(await relay(w)).toMatchObject({ kind: 'sent', hash: TX_HASH })
    expect(w.cancels).toEqual([
      { to: relayer, value: 0n, nonce: 13, gas: CANCEL_GAS, maxFeePerGas: 8_050_000n, maxPriorityFeePerGas: 1_150_000n, dataSuffix: DATA_SUFFIX },
    ])
    expect(w.sent.map((s) => s.nonce)).toEqual([14])
    expect(w.calls.indexOf('sendTransaction')).toBeLessThan(w.calls.indexOf('simulateContract'))
    expect(w.lockAtReceipt).toEqual([true, false])
    expect(w.redis.strings.get(nonceKey)).toBe('15')
    expect(w.redis.strings.get(sentKey(13))).toBe(CANCEL_HASH)
    expect(w.redis.strings.has(markKey)).toBe(false)
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe((2n * REAL_COST).toString())
    expect(w.logs.map((l) => l.event)).toEqual([
      'relayer_node_lagging',
      'relayer_spend_reserved',
      'relayer_stuck_cancel_sent',
      'relayer_spent',
      'relayer_stuck_cancelled',
      'relayer_spend_reserved',
      'relayer_sent',
      'relayer_spent',
    ])
    expect(w.logs[2]).toMatchObject({ nonce: '13', txHash: CANCEL_HASH, stuckHash: STUCK_HASH })
    expect(w.logs[4]).toMatchObject({ storeNonce: '14', chainNonce: '14' })
  })

  it('stuck for 1 second less than 10 minutes: still trusted, so the relay goes out at the store nonce with nothing replaced', async () => {
    const w = stuckWorld(NONCE_SETTLE_WAIT_SECONDS - 1n)
    expect((await relay(w)).kind).toBe('sent')
    expect(w.cancels).toEqual([])
    expect(w.sent.map((s) => s.nonce)).toEqual([14])
    expect(w.redis.strings.get(markKey)).toBe(`14:${w.chainNow - NONCE_SETTLE_WAIT_SECONDS + 1n}`)
  })

  it('the replacement raises both fees at least 15 percent over the stuck send, never below today, and over its own earlier try', async () => {
    const w = stuckWorld(NONCE_SETTLE_WAIT_SECONDS, { fail: new Set(['receipt']) })
    w.nodeTxs.set(STUCK_HASH, { hash: STUCK_HASH, from: relayer, nonce: 13, maxFeePerGas: 7_000_001n, maxPriorityFeePerGas: 1_000_001n })
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'relayer_unsettled', detail: 'replacing the send stuck at nonce 13' })
    const [first] = w.cancels
    expect([first?.maxFeePerGas, first?.maxPriorityFeePerGas]).toEqual([8_050_002n, 1_150_002n])
    expect(w.sent).toEqual([])
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe((CANCEL_GAS * 8_050_002n + L1_ESTIMATE).toString())
    // The node still holds the first replacement unmined, so the next try outbids it, and a fee estimate above
    // the raise is paid instead.
    w.pending = 13
    w.fail.clear()
    w.nodeTxs.set(CANCEL_HASH, { hash: CANCEL_HASH, from: relayer, nonce: 13, maxFeePerGas: 8_050_002n, maxPriorityFeePerGas: 1_150_002n })
    w.maxFee = 10_000_000n
    expect((await relay(w)).kind).toBe('sent')
    const second = w.cancels[1]
    expect([second?.maxFeePerGas, second?.maxPriorityFeePerGas]).toEqual([10_000_000n, 1_322_503n])
    for (const [paid, stuck] of [
      [first?.maxFeePerGas, 7_000_001n],
      [first?.maxPriorityFeePerGas, 1_000_001n],
      [second?.maxFeePerGas, 8_050_002n],
      [second?.maxPriorityFeePerGas, 1_150_002n],
    ] as const) {
      expect((paid ?? 0n) * 100n).toBeGreaterThanOrEqual(stuck * 115n)
    }
  })

  it('gas_price_ceiling: a replacement whose raised fee passes RELAYER_MAX_FEE_PER_GAS_WEI is never sent, and is logged', async () => {
    const w = stuckWorld(NONCE_SETTLE_WAIT_SECONDS)
    const result = await relay(w, depsOf(w, { maxFeePerGasWei: 8_049_999n, dailyCapWei: CAP }))
    expect(result).toEqual({ kind: 'refused', code: 'gas_price_ceiling', detail: 'replacing nonce 13 needs 8050000 wei over 8049999' })
    expect(refusedBeforeSend('gas_price_ceiling')).toBe(true)
    expect([w.cancels, w.sent]).toEqual([[], []])
    expect(w.redis.strings.get(nonceKey)).toBe('14')
    expect(w.logs.at(-1)).toMatchObject({ event: 'relayer_stuck_cancel_refused', nonce: '13', stuckHash: STUCK_HASH, maxFeePerGasWei: '8050000' })
  })
})

describe('relayVaultCall: rules 3 to 5', () => {
  it('simulation_failed: the simulation reverts, and nothing is sent', async () => {
    const w = world({ fail: new Set(['simulate']) })
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'simulation_failed' })
    expect(w.calls).not.toContain('estimateFeesPerGas')
    expect(w.sent).toEqual([])
  })

  it('gas_price_ceiling: a fee above the ceiling sends nothing; a fee at the ceiling is sent', async () => {
    const w = world()
    const over = await relay(w, depsOf(w, { maxFeePerGasWei: MAX_FEE - 1n, dailyCapWei: CAP }))
    expect(over).toMatchObject({ kind: 'refused', code: 'gas_price_ceiling' })
    expect(w.sent).toEqual([])
    expect(w.redis.strings.has(nonceKey)).toBe(false)
    expect((await relay(w, depsOf(w, { maxFeePerGasWei: MAX_FEE, dailyCapWei: CAP }))).kind).toBe('sent')
  })

  it('rpc_unavailable: the fee estimate or the L1 fee estimate fails', async () => {
    expect(await relay(world({ fail: new Set(['fees']) }))).toEqual({ kind: 'refused', code: 'rpc_unavailable', detail: 'fees' })
    expect(await relay(world({ fail: new Set(['l1']) }))).toEqual({ kind: 'refused', code: 'rpc_unavailable', detail: 'l1_fee' })
  })

  it('daily_cap: a claim past 80 percent of the cap is refused; exactly at 80 percent is sent', async () => {
    const w = world()
    w.redis.strings.set(spendKey('2026-11-18'), (CLAIM_CAP - WORST_CASE + 1n).toString())
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'daily_cap' })
    expect(w.sent).toEqual([])
    w.redis.strings.set(spendKey('2026-11-18'), (CLAIM_CAP - WORST_CASE).toString())
    expect((await relay(w)).kind).toBe('sent')
  })

  it('daily_cap: the last 20 percent is kept for refunds; a decline is held to 80 percent like a claim', async () => {
    const w = world({ receipt: () => ({ status: 'success', logs: [eventLog('GiftRefunded', GIFT_ID, sender)], l1Fee: 0n }) })
    const deps = depsOf(w)
    const keySignature = `0x${'33'.repeat(65)}` as Hex
    w.redis.strings.set(spendKey('2026-11-18'), (CLAIM_CAP - WORST_CASE + 1n).toString())
    expect(await relay(w, deps)).toMatchObject({ kind: 'refused', code: 'daily_cap' })
    expect(await underLock(deps, (lock) => relayDecline(deps, lock, { giftId: GIFT_ID, keySignature, sender }))).toMatchObject({
      kind: 'refused',
      code: 'daily_cap',
    })
    expect(w.sent).toEqual([])
    const refund = () => underLock(deps, (lock) => relayRefund(deps, lock, { giftId: GIFT_ID, sender }))
    expect((await refund()).kind).toBe('sent')
    w.redis.strings.set(spendKey('2026-11-18'), (CAP - WORST_CASE + 1n).toString())
    expect(await refund()).toMatchObject({ kind: 'refused', code: 'daily_cap' })
    w.redis.strings.set(spendKey('2026-11-18'), (CAP - WORST_CASE).toString())
    expect((await refund()).kind).toBe('sent')
    expect(w.sent.map((s) => s.functionName)).toEqual(['refund', 'refund'])
  })

  it('dayCapFor: 80 percent rounded down for claims and declines, all of it for refunds', () => {
    expect(CLAIM_AND_DECLINE_CAP_PERCENT).toBe(80n)
    expect(dayCapFor('claim', 1_000n)).toBe(800n)
    expect(dayCapFor('decline', 999n)).toBe(799n)
    expect(dayCapFor('refund', 999n)).toBe(999n)
  })

  it('the day is chain time: a full day at 23:59:59 UTC refuses, and at 00:00:00 the next day starts at zero', async () => {
    const w = world({ chainNow: LAST_SECOND })
    w.redis.strings.set(spendKey('2026-11-18'), CAP.toString())
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'daily_cap' })
    w.chainNow = MIDNIGHT
    expect((await relay(w)).kind).toBe('sent')
    expect(w.redis.strings.get(spendKey('2026-11-19'))).toBe(REAL_COST.toString())
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(CAP.toString())
  })

  it('store_unavailable: the day spend cannot be read or the reservation fails, and nothing is sent', async () => {
    const w = world()
    w.redis.failing.add(`get ${spendKey('2026-11-18')}`)
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'store_unavailable', detail: 'day_spend' })
    w.redis.failing.clear()
    w.redis.failing.add('spend')
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'store_unavailable', detail: 'day_spend' })
    expect(w.logs).toMatchObject([{ event: 'relayer_spend_not_counted', costWei: WORST_CASE.toString() }])
    expect(w.sent).toEqual([])
  })
})

describe('relayVaultCall: the day cap with sends still waiting for receipts', () => {
  it('four sends at once whose worst cases together pass the cap: only the two that fit are sent, and the day ends at their real cost', async () => {
    const w = world()
    // A claim may use 80 percent of 3 worst cases, 2.4 of them: two fit, a third does not.
    const deps = depsOf(w, { maxFeePerGasWei: 500_000_000n, dailyCapWei: 3n * WORST_CASE })
    let openReceipts: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      openReceipts = resolve
    })
    const client = deps.client as unknown as { waitForTransactionReceipt: () => Promise<unknown> }
    const wait = client.waitForTransactionReceipt
    client.waitForTransactionReceipt = async () => {
      await held
      return wait()
    }
    vi.useFakeTimers()
    try {
      const sends = Array.from({ length: 4 }, () =>
        withRelayerLock(deps, (lock) => relayClaim(deps, lock, claim), { waitMs: RELAYER_LOCK_WAIT_MS }),
      )
      await vi.advanceTimersByTimeAsync(4 * RELAYER_LOCK_POLL_MS)
      expect(w.sent.map((s) => s.nonce)).toEqual([13, 14])
      expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe((2n * WORST_CASE).toString())
      openReceipts()
      const results = await Promise.all(sends)
      const outcomes = results.map((r) => (!r.ran ? r.reason : r.value.kind === 'sent' ? 'sent' : r.value.code))
      expect(outcomes.sort()).toEqual(['daily_cap', 'daily_cap', 'sent', 'sent'])
    } finally {
      vi.useRealTimers()
    }
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe((2n * REAL_COST).toString())
  })

  it('a total over the cap once the worst case is added, from a holder whose lock expired, is given back and refused', async () => {
    const w = world()
    const other = CLAIM_CAP - WORST_CASE + 1n
    w.redis.onSpend = (key, amount) => {
      if (amount === WORST_CASE && !w.redis.strings.has(key)) w.redis.strings.set(key, other.toString())
    }
    expect(await relay(w)).toMatchObject({ kind: 'refused', code: 'daily_cap' })
    expect(w.sent).toEqual([])
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(other.toString())
    expect(w.logs.map((l) => l.event)).toEqual(['relayer_spend_reserved', 'relayer_spend_returned'])
  })

  it('a receipt whose L1 fee beat the estimate adds the difference, so the day still ends at the real cost', async () => {
    const l1Fee = 400_000_000_000n
    const w = world({ receipt: () => ({ status: 'success', logs: [eventLog('GiftClaimed', GIFT_ID, recipient)], l1Fee }) })
    const real = GAS_USED * EFFECTIVE_PRICE + l1Fee
    expect(real).toBeGreaterThan(WORST_CASE)
    expect(await relay(w)).toMatchObject({ kind: 'sent', costWei: real })
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(real.toString())
  })
})

describe('relayVaultCall: after the send', () => {
  it('the counter grows by each receipt real cost, L1 fee included', async () => {
    const w = world()
    await relay(w)
    await relay(w)
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe((2n * REAL_COST).toString())
  })

  it('a receipt without l1Fee counts the L1 estimate instead of nothing', async () => {
    const w = world({ receipt: () => ({ status: 'success', logs: [eventLog('GiftClaimed', GIFT_ID, recipient)], l1Fee: null }) })
    expect(await relay(w)).toMatchObject({ costWei: GAS_USED * EFFECTIVE_PRICE + L1_ESTIMATE })
  })

  it('reverted: a mined failure is refused, and its gas is still counted', async () => {
    const w = world({ receipt: () => ({ status: 'reverted', logs: [], l1Fee: RECEIPT_L1 }) })
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'reverted', detail: TX_HASH })
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(REAL_COST.toString())
  })

  it.each([
    ['another gift', () => eventLog('GiftClaimed', GIFT_ID + 1n, recipient)],
    ['another recipient', () => eventLog('GiftClaimed', GIFT_ID, sender)],
    ['a copy from another contract', () => eventLog('GiftClaimed', GIFT_ID, recipient, getAddress('0x000000000000000000000000000000000000dead'))],
    ['the wrong event', () => eventLog('GiftDeclined', GIFT_ID, recipient)],
  ])('no_event: a successful receipt whose only event is for %s', async (_, log) => {
    const w = world({ receipt: () => ({ status: 'success', logs: [log()], l1Fee: 0n }) })
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'no_event', detail: TX_HASH })
  })

  it('timeout: no receipt in time; the nonce is moved on and the worst case counted', async () => {
    const w = world({ fail: new Set(['receipt']) })
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'timeout', detail: TX_HASH })
    expect(w.redis.strings.get(nonceKey)).toBe('14')
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(WORST_CASE.toString())
  })

  it('timeout: a send that throws still moves the store nonce on and counts the worst case, failing closed', async () => {
    const w = world({ fail: new Set(['send']) })
    expect(await relay(w)).toEqual({ kind: 'refused', code: 'timeout', detail: 'send failed, outcome unknown' })
    expect(w.redis.strings.get(nonceKey)).toBe('14')
    expect(w.redis.strings.get(spendKey('2026-11-18'))).toBe(WORST_CASE.toString())
    expect(await late(() => relay(w))).toMatchObject({ kind: 'refused', code: 'relayer_unsettled' })
  })

  it('a store that fails after the send is logged, and the result still reports the send', async () => {
    const w = world()
    w.beforeSend = () => {
      for (const failing of [`set ${nonceKey}`, `get ${nonceKey}`, `set ${lastSendKey}`, `get ${lastSendKey}`, 'spend']) {
        w.redis.failing.add(failing)
      }
    }
    expect((await relay(w)).kind).toBe('sent')
    expect(w.logs.map((l) => l.event)).toEqual([
      'relayer_spend_reserved',
      'relayer_nonce_not_recorded',
      'relayer_send_not_recorded',
      'relayer_sent',
      'relayer_spend_not_counted',
    ])
    expect(w.logs.at(-1)).toMatchObject({ costWei: (REAL_COST - WORST_CASE).toString() })
  })
})

describe('relayVaultCall: wrong wiring', () => {
  it('throws before any read when a client is on another chain or expect names another gift', async () => {
    const w = world()
    const deps = depsOf(w)
    await expect(underLock({ ...deps }, (lock) => relayClaim({ ...deps, chainId: 8453 }, lock, claim))).rejects.toThrow(TypeError)
    await expect(
      underLock(deps, (lock) =>
        relayVaultCall(deps, lock, { functionName: 'refund', args: [GIFT_ID], expect: { event: 'GiftRefunded', giftId: 1n, sender } }),
      ),
    ).rejects.toThrow(TypeError)
    expect(w.calls).toEqual([])
  })
})

describe('settleRelayerNonce', () => {
  it('settled: the store nonce at or below the chain, and an old mark is removed', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '13')
    w.redis.strings.set(markKey, '13:1')
    expect(await settleRelayerNonce(depsOf(w))).toEqual({ kind: 'settled', chainNonce: 13n })
    expect(w.redis.strings.has(markKey)).toBe(false)
  })

  it('waiting on first sight, still waiting inside 10 minutes, then reset to the chain and logged', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '15')
    const started = w.chainNow
    expect(await late(() => settleRelayerNonce(depsOf(w)))).toEqual({ kind: 'waiting', storeNonce: 15n, chainNonce: 13n, since: started })
    w.chainNow = started + 599n
    expect((await late(() => settleRelayerNonce(depsOf(w)))).kind).toBe('waiting')
    w.chainNow = started + 600n
    expect(await late(() => settleRelayerNonce(depsOf(w)))).toEqual({ kind: 'reset', storeNonce: 15n, chainNonce: 13n })
    expect(w.redis.strings.get(nonceKey)).toBe('13')
    expect(w.redis.strings.has(markKey)).toBe(false)
    expect(w.logs.at(-1)).toMatchObject({ event: 'relayer_nonce_reset', storeNonce: '15', chainNonce: '13' })
  })

  it('the test-only wait of 0 seconds resets a nonce whose clock already started', async () => {
    const w = world()
    w.redis.strings.set(nonceKey, '15')
    w.redis.strings.set(markKey, `15:${w.chainNow}`)
    expect((await late(() => settleRelayerNonce(depsOf(w), { waitSeconds: 0n }))).kind).toBe('reset')
  })

  it('busy: another holder has the relayer lock, and nothing is read', async () => {
    const w = world()
    w.redis.strings.set(lockKey, 'another-holder')
    expect(await settleRelayerNonce(depsOf(w))).toEqual({ kind: 'busy' })
    expect(w.calls).toEqual([])
  })

  it('rpc_unavailable and store_unavailable change nothing', async () => {
    const w = world({ fail: new Set(['nonce']) })
    w.redis.strings.set(nonceKey, '15')
    expect(await settleRelayerNonce(depsOf(w))).toEqual({ kind: 'rpc_unavailable' })
    w.fail.clear()
    w.redis.failing.add(`set ${markKey}`)
    expect(await late(() => settleRelayerNonce(depsOf(w)))).toEqual({ kind: 'store_unavailable' })
    expect(w.redis.strings.get(nonceKey)).toBe('15')
    w.redis.failing.clear()
    w.redis.failing.add(`get ${lastSendKey}`)
    expect(await settleRelayerNonce(depsOf(w))).toEqual({ kind: 'store_unavailable' })
  })
})

describe('utcDay', () => {
  it('23:59:59 UTC is still that day and 00:00:00 is the next', () => {
    expect(utcDay(LAST_SECOND)).toBe('2026-11-18')
    expect(utcDay(MIDNIGHT)).toBe('2026-11-19')
    expect(utcDay(0n)).toBe('1970-01-01')
  })

  it('throws for a time outside block seconds', () => {
    expect(() => utcDay(-1n)).toThrow(RangeError)
    expect(() => utcDay(253_402_300_800n)).toThrow(RangeError)
  })
})

const BASE = 8453
const ESCROW = vaultsOn(BASE).find((v) => v.generation === 'v3')
const OLD_BASE = vaultsOn(BASE).find((v) => v.generation === 'v2-base')
const BNB_ESCROW = vaultsOn(56).find((v) => v.generation === 'v3')
if (ESCROW === undefined || OLD_BASE === undefined || BNB_ESCROW === undefined) throw new Error('the registry lost a vault')
const ESCROW_VAULT = ESCROW.address
const baseSpend = `${P}relayer:${BASE}:spent:2026-11-18`
const NVDA = getAddress('0xb20000000000000000000078ee7ce2fE4908108C')
const PAYER = getAddress('0x5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e')
const CLAIM_KEY = getAddress('0xc1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1')
const KEY_SIG = `0x${'11'.repeat(65)}` as Hex
const APPROVAL = `0x${'22'.repeat(65)}` as Hex
const DEADLINE = 1_795_046_000n
const AMOUNT_IN = 1_000_000n
const BOUGHT_ID = 7n
const terms = { token: NVDA, slots: 1, opensAt: 0n, expiry: 1_796_000_000n, gateToken: zeroAddress, gateMin: 0n, claimKey: CLAIM_KEY }
const buy = { payer: PAYER, amountIn: AMOUNT_IN, minStockOut: 990n, deadline: 1_795_046_300n }

type CallOf<K extends EscrowVaultCall['functionName']> = Extract<EscrowVaultCall, { functionName: K }>
const v3Calls: { readonly [K in EscrowVaultCall['functionName']]: CallOf<K> } = {
  claim: {
    generation: 'v3',
    functionName: 'claim',
    args: [GIFT_ID, recipient, KEY_SIG, APPROVAL, DEADLINE],
    expect: { event: 'GiftClaimed', giftId: GIFT_ID, recipient },
  },
  decline: { generation: 'v3', functionName: 'decline', args: [GIFT_ID, KEY_SIG], expect: { event: 'GiftDeclined', giftId: GIFT_ID, sender } },
  refund: { generation: 'v3', functionName: 'refund', args: [GIFT_ID], expect: { event: 'GiftRefunded', giftId: GIFT_ID, sender } },
  buyAndGift: {
    generation: 'v3',
    functionName: 'buyAndGift',
    args: [terms, '0x', `0x${'44'.repeat(65)}`, buy, `0x${'55'.repeat(65)}`, `0x${'77'.repeat(65)}`],
    expect: { event: 'GiftBought', payer: PAYER, claimKey: CLAIM_KEY, token: NVDA },
  },
}
const KINDS = ['claim', 'decline', 'refund', 'buyAndGift'] as const
const PADS = { claim: 13n, decline: 13n, refund: 13n, buyAndGift: 15n } as const
const PURCHASE_WORST = ((GAS_ESTIMATE * 15n + 9n) / 10n) * MAX_FEE + L1_ESTIMATE

function escrowLog(eventName: 'GiftClaimed' | 'GiftDeclined' | 'GiftRefunded', giftId: bigint, party: Address, from: Address = ESCROW_VAULT) {
  const log = eventLog(eventName, giftId, party, from)
  const args = eventName === 'GiftClaimed' ? { giftId, recipient: party } : { giftId, sender: party }
  return { ...log, topics: encodeEventTopics({ abi: b20GiftVaultAbi, eventName, args } as Parameters<typeof encodeEventTopics>[0]) as Hex[] }
}

type Bought = { boughtPayer: Address; createdSender: Address; claimKey: Address; token: Address; createdId: bigint; from: Address; created: boolean }

// GiftCreated and GiftBought as buyAndGift emits them for one gift, each field movable to build a lookalike.
function boughtLogs(more: Partial<Bought> = {}) {
  const b: Bought = { boughtPayer: PAYER, createdSender: PAYER, claimKey: CLAIM_KEY, token: NVDA, createdId: BOUGHT_ID, from: ESCROW_VAULT, created: true, ...more }
  const created = {
    address: b.from,
    topics: encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftCreated', args: { giftId: b.createdId, token: b.token, sender: b.createdSender } }) as Hex[],
    data: encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
      [b.claimKey, 990n, 1, 0n, terms.expiry, zeroAddress, 0n],
    ),
    logIndex: 0,
  }
  const bought = {
    address: b.from,
    topics: encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftBought', args: { giftId: BOUGHT_ID, payer: b.boughtPayer } }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [AMOUNT_IN, 990n, 0n]),
    logIndex: 1,
  }
  return b.created ? [created, bought] : [bought]
}

function v3Receipt(call: EscrowVaultCall): Receipt['logs'] {
  switch (call.functionName) {
    case 'claim':
      return [escrowLog('GiftClaimed', GIFT_ID, recipient)]
    case 'decline':
      return [escrowLog('GiftDeclined', GIFT_ID, sender)]
    case 'refund':
      return [escrowLog('GiftRefunded', GIFT_ID, sender)]
    case 'buyAndGift':
      return boughtLogs()
  }
}

const v3World = (call: EscrowVaultCall, more: Partial<World> = {}) =>
  world({ receipt: () => ({ status: 'success', logs: v3Receipt(call), l1Fee: RECEIPT_L1 }), ...more })

function escrowDepsOf(w: World, vault: Address = ESCROW_VAULT): RelayerDeps {
  const deps = depsOf(w)
  return {
    ...deps,
    chainId: BASE,
    vault,
    client: { ...deps.client, chain: base },
    walletClient: { ...deps.walletClient, chain: base },
  } as unknown as RelayerDeps
}

// In-memory escrow counters, named 'purchases', 'payer <address>' and 'sender <address>'; `beforeMove` lets a test
// play another holder adding to a counter first.
function fakeCounters(start: Readonly<Record<string, bigint>> = {}) {
  const values = new Map<string, bigint>(Object.entries(start))
  const failing = new Set<string>()
  const asked: Array<readonly string[]> = []
  const hooks: { beforeMove?: (name: string) => void } = {}
  const counter = (name: string): SpendCounter => ({
    read: async () => (failing.has(`read ${name}`) ? 'store_unavailable' : (values.get(name) ?? 0n)),
    move: async (wei: bigint) => {
      if (failing.has(`move ${name}`)) return 'store_unavailable'
      hooks.beforeMove?.(name)
      values.set(name, (values.get(name) ?? 0n) + wei)
      return values.get(name) ?? 0n
    },
  })
  const counters: EscrowCounters = {
    purchases: (day) => {
      asked.push(['purchases', day])
      return counter('purchases')
    },
    payer: (day, payer) => {
      asked.push(['payer', day, payer])
      return counter(`payer ${payer}`)
    },
    sender: (day, giftSender) => {
      asked.push(['sender', day, giftSender])
      return counter(`sender ${giftSender}`)
    },
  }
  return { counters, values, failing, asked, hooks }
}

const sendV3 = (w: World, call: VaultCall, deps = escrowDepsOf(w), counters: EscrowCounters = fakeCounters().counters) =>
  underLock(deps, (lock) => relayVaultCall(deps, lock, call, call.generation === 'v3' ? counters : undefined))

describe('version 3 calls: only the vault the registry names, in its own argument order (F2)', () => {
  it('a v3 claim reaches the v3 vault with the approver signature before the deadline, encoded by B20GiftVault', async () => {
    const call = v3Calls.claim
    const w = v3World(call)
    expect(await sendV3(w, call)).toMatchObject({ kind: 'sent', event: { giftId: GIFT_ID, party: recipient, amount: 1_000_000n } })
    expect(w.sent.map((s) => s.args)).toEqual([[GIFT_ID, recipient, KEY_SIG, APPROVAL, DEADLINE]])
    expect(w.requests.map((r) => r.address)).toEqual([ESCROW_VAULT, ESCROW_VAULT, ESCROW_VAULT])
    const sent = w.l1Data[0] as Hex
    expect(sent).toBe(withBuilderCode(encodeFunctionData({ abi: b20GiftVaultAbi, functionName: 'claim', args: call.args })))
    expect(sliceHex(sent, 0, 4)).toBe(toFunctionSelector('claim(uint256,address,bytes,bytes,uint64)'))
  })

  it("the old vault's claim keeps its own order and selector, with the deadline before the approval", async () => {
    const w = world()
    await relay(w)
    expect(sliceHex(w.l1Data[0] as Hex, 0, 4)).toBe(toFunctionSelector('claim(uint256,address,bytes,uint64,bytes)'))
    expect(decodeFunctionData({ abi: giftVaultAbi, data: w.l1Data[0] as Hex }).args).toEqual([GIFT_ID, recipient, claim.keySignature, claim.deadline, claim.approval])
  })

  it.each([
    ['the old Base vault', OLD_BASE.address],
    ['the BNB Chain v3 vault, which is not on Base', BNB_ESCROW.address],
    ['an address where Moi has no vault', getAddress('0x000000000000000000000000000000000000dEaD')],
  ])('nothing is sent when a v3 call names %s: it throws before any read', async (_, address) => {
    const w = world()
    for (const kind of KINDS) {
      const deps = escrowDepsOf(w, address)
      await expect(sendV3(w, v3Calls[kind], deps)).rejects.toThrow(TypeError)
    }
    expect(w.calls).toEqual([])
  })

  it('an old call is never sent to the v3 vault, and a v3 call never goes to the old vault on Base Sepolia', async () => {
    const w = world()
    const escrow = escrowDepsOf(w)
    await expect(underLock(escrow, (lock) => relayClaim(escrow, lock, claim))).rejects.toThrow(TypeError)
    await expect(underLock(escrow, (lock) => relayRefund(escrow, lock, { giftId: GIFT_ID, sender }))).rejects.toThrow(TypeError)
    await expect(sendV3(w, v3Calls.claim, depsOf(w))).rejects.toThrow(TypeError)
    expect(w.calls).toEqual([])
  })

  it('the relayer refuses an old call to an address the registry does not list', async () => {
    const w = world()
    const unlisted = [
      // The Sepolia vault's address on Base mainnet, where Moi has no vault at that address.
      escrowDepsOf(w, vault),
      { ...depsOf(w), vault: getAddress('0x000000000000000000000000000000000000dEaD') },
    ]
    const keySignature = `0x${'33'.repeat(65)}` as Hex
    for (const deps of unlisted) {
      await expect(underLock(deps, (lock) => relayClaim(deps, lock, claim))).rejects.toThrow(TypeError)
      await expect(underLock(deps, (lock) => relayDecline(deps, lock, { giftId: GIFT_ID, keySignature, sender }))).rejects.toThrow(TypeError)
      await expect(underLock(deps, (lock) => relayRefund(deps, lock, { giftId: GIFT_ID, sender }))).rejects.toThrow(TypeError)
    }
    expect([w.calls, w.sent]).toEqual([[], []])
  })

  it("a v3 claim is proved only by the v3 vault's own GiftClaimed, never by the same event from the old vault", async () => {
    const w = world({ receipt: () => ({ status: 'success', logs: [escrowLog('GiftClaimed', GIFT_ID, recipient, OLD_BASE.address)], l1Fee: 0n }) })
    expect(await sendV3(w, v3Calls.claim)).toEqual({ kind: 'refused', code: 'no_event', detail: TX_HASH })
  })
})

describe("gas: every v3 limit from an estimate at the latest block, padded, under its kind's cap (V3-C27, V3-C75)", () => {
  it.each(KINDS)('a v3 %s is simulated and estimated at the latest block and sent with the estimate padded, rounded up', async (kind) => {
    const call = v3Calls[kind]
    const w = v3World(call, { gasEstimate: 200_001n })
    expect((await sendV3(w, call)).kind).toBe('sent')
    const gas = (200_001n * PADS[kind] + 9n) / 10n
    expect(w.sent.map((s) => s.gas)).toEqual([gas])
    // A claim or decline names the latest block by its number, so the gift's sender is read at that same block.
    const at = kind === 'claim' || kind === 'decline' ? { blockTag: undefined, blockNumber: 2_000n } : { blockTag: 'latest', blockNumber: undefined }
    expect(w.requests).toEqual([
      { step: 'simulate', address: ESCROW_VAULT, functionName: kind, ...at },
      { step: 'estimate', address: ESCROW_VAULT, functionName: kind, ...at },
      { step: 'write', address: ESCROW_VAULT, functionName: kind, blockTag: undefined, blockNumber: undefined },
    ])
    expect(w.logs.find((l) => l.event === 'relayer_spend_reserved')).toMatchObject({ costWei: (gas * MAX_FEE + L1_ESTIMATE).toString() })
  })

  it.each(KINDS)('a v3 %s padded past its cap is refused before any fee is read; the largest estimate inside the cap is sent', async (kind) => {
    const call = v3Calls[kind]
    const cap = GAS_RULES.v3[kind].cap
    const largest = (cap * 10n) / PADS[kind]
    const over = v3World(call, { gasEstimate: largest + 1n })
    expect(await sendV3(over, call)).toMatchObject({ kind: 'refused', code: 'simulation_failed', detail: expect.stringMatching(/^gas_cap: /) })
    expect(over.calls).not.toContain('estimateFeesPerGas')
    expect([over.sent, over.redis.strings.has(baseSpend)]).toEqual([[], false])
    const within = v3World(call, { gasEstimate: largest })
    expect((await sendV3(within, call)).kind).toBe('sent')
    expect(within.sent[0]?.gas).toBeLessThanOrEqual(cap)
  })

  it('a v3 estimate of zero is refused rather than sent with no gas', async () => {
    const w = v3World(v3Calls.claim, { gasEstimate: 0n })
    expect(await sendV3(w, v3Calls.claim)).toMatchObject({ kind: 'refused', code: 'simulation_failed' })
    expect(w.sent).toEqual([])
  })

  it('the old vault keeps 1.2 times its estimate, rounded up, with no cap and no block named', async () => {
    const w = world({ gasEstimate: 5_000_001n })
    expect((await relay(w)).kind).toBe('sent')
    expect(w.sent[0]?.gas).toBe(6_000_002n)
    expect(w.requests.map((r) => r.blockTag)).toEqual([undefined, undefined, undefined])
  })

  it('each cap sits above what the deployed vault needed on 30 November 2026, a fresh-block swap included', () => {
    const measured = { claim: 242_097n, decline: 199_186n, refund: 191_548n, buyAndGift: 793_199n + 100_000n }
    for (const kind of KINDS) expect(gasLimitFor({ generation: 'v3', functionName: kind }, measured[kind]).withinCap).toBe(true)
    for (const kind of ['claim', 'decline', 'refund'] as const) expect(GAS_RULES['v2-base'][kind]).toEqual({ padTenths: 12n })
  })
})

describe('relayVaultCall: the Builder Code on every v3 call (C43)', () => {
  it.each(KINDS)('a v3 %s is simulated, estimated, priced for L1 and sent with the suffix after its encoded call', async (kind) => {
    const call = v3Calls[kind]
    const w = v3World(call)
    await sendV3(w, call)
    expect(w.suffixes).toEqual({ simulate: DATA_SUFFIX, estimate: DATA_SUFFIX })
    expect(w.sent.map((s) => [s.functionName, s.dataSuffix])).toEqual([[kind, DATA_SUFFIX]])
    const encoded = encodeFunctionData({ abi: b20GiftVaultAbi, functionName: kind, args: call.args } as Parameters<typeof encodeFunctionData>[0])
    expect(w.l1Data).toEqual([withBuilderCode(encoded)])
    expect(vaultCallData(call)).toBe(withBuilderCode(encoded))
    expect(carriesBuilderCode(w.l1Data[0] as Hex)).toBe(true)
  })
})

describe('relayVaultCall: relayed purchases, their proof, the 80 percent and the two shares (V3-C27, R4)', () => {
  const purchase = v3Calls.buyAndGift
  const caps = purchaseCapsFor(CAP)
  const payerName = `payer ${PAYER}`

  it('throws before any read for a purchase with no counters, or whose expect names another payer, claim key or token', async () => {
    const w = world()
    const deps = escrowDepsOf(w)
    await expect(underLock(deps, (lock) => relayVaultCall(deps, lock, purchase))).rejects.toThrow(TypeError)
    for (const changed of [{ payer: sender }, { claimKey: sender }, { token: sender }]) {
      const call = { ...purchase, expect: { ...purchase.expect, ...changed } }
      await expect(sendV3(w, call, deps)).rejects.toThrow(TypeError)
    }
    expect(w.calls).toEqual([])
  })

  it('sent with the gift id, the payer and the USDC spent, logged by vault and payer with no gift id yet', async () => {
    const w = v3World(purchase)
    expect(await sendV3(w, purchase)).toMatchObject({ kind: 'sent', event: { giftId: BOUGHT_ID, party: PAYER, amount: AMOUNT_IN } })
    expect(w.logs[0]).toMatchObject({ call: 'buyAndGift', vault: ESCROW_VAULT, payer: PAYER })
    expect(w.logs.every((l) => l.giftId === undefined)).toBe(true)
  })

  it.each([
    ['a GiftBought for another payer', { boughtPayer: sender }],
    ['a GiftCreated naming another sender', { createdSender: sender }],
    ['a GiftCreated for another claim key', { claimKey: sender }],
    ['a GiftCreated for another token', { token: sender }],
    ['a GiftCreated for another gift', { createdId: BOUGHT_ID + 1n }],
    ['a GiftBought with no GiftCreated', { created: false }],
    ['both events from another contract', { from: OLD_BASE.address }],
  ])('no_event: a successful receipt holding %s', async (_, more: Partial<Bought>) => {
    const w = world({ receipt: () => ({ status: 'success', logs: boughtLogs(more), l1Fee: 0n }) })
    expect(await sendV3(w, purchase)).toEqual({ kind: 'refused', code: 'no_event', detail: TX_HASH })
  })

  it("is held to 80 percent of the day like a claim, so the keeper's last 20 percent stays for refunds", async () => {
    const w = v3World(purchase)
    w.redis.strings.set(baseSpend, (CLAIM_CAP - PURCHASE_WORST + 1n).toString())
    expect(await sendV3(w, purchase)).toMatchObject({ kind: 'refused', code: 'daily_cap', detail: expect.stringContaining('for a buyAndGift') })
    w.receipt = () => ({ status: 'success', logs: v3Receipt(v3Calls.refund), l1Fee: 0n })
    expect((await sendV3(w, v3Calls.refund)).kind).toBe('sent')
    expect(w.sent.map((s) => s.functionName)).toEqual(['refund'])
  })

  it("both shares are reserved before the send, for the call's own payer, and settled to the real cost after the receipt", async () => {
    const w = v3World(purchase)
    const c = fakeCounters()
    let atSend: unknown
    w.beforeSend = () => {
      atSend = Object.fromEntries(c.values)
    }
    expect((await sendV3(w, purchase, undefined, c.counters)).kind).toBe('sent')
    expect(atSend).toEqual({ purchases: PURCHASE_WORST, [payerName]: PURCHASE_WORST })
    expect(Object.fromEntries(c.values)).toEqual({ purchases: REAL_COST, [payerName]: REAL_COST })
    expect(c.asked).toEqual([['purchases', '2026-11-18'], ['payer', '2026-11-18', PAYER]])
    expect(w.redis.strings.get(baseSpend)).toBe(REAL_COST.toString())
  })

  it.each([
    ["the purchases' share", 'purchases', caps.purchases, 'for purchases'],
    ["the payer's share", payerName, caps.payer, `for payer ${PAYER}`],
  ])('over %s it is refused with nothing reserved or sent; exactly at it, it is sent', async (_, name, cap, label) => {
    const w = v3World(purchase)
    const c = fakeCounters({ [name]: cap - PURCHASE_WORST + 1n })
    expect(await sendV3(w, purchase, undefined, c.counters)).toMatchObject({ kind: 'refused', code: 'daily_cap', detail: expect.stringContaining(label) })
    expect([w.sent, w.redis.strings.has(baseSpend), c.values.get(name)]).toEqual([[], false, cap - PURCHASE_WORST + 1n])
    const fits = fakeCounters({ [name]: cap - PURCHASE_WORST })
    expect((await sendV3(v3World(purchase), purchase, undefined, fits.counters)).kind).toBe('sent')
  })

  it("a share passed once added, by another holder in between, gives back the day's reservation and every share added", async () => {
    const w = v3World(purchase)
    const c = fakeCounters()
    c.hooks.beforeMove = (name) => {
      if (name === payerName && (c.values.get(name) ?? 0n) === 0n) c.values.set(name, caps.payer)
    }
    expect(await sendV3(w, purchase, undefined, c.counters)).toMatchObject({ kind: 'refused', code: 'daily_cap', detail: expect.stringContaining(`for payer ${PAYER}`) })
    expect(w.sent).toEqual([])
    expect(Object.fromEntries(c.values)).toEqual({ purchases: 0n, [payerName]: caps.payer })
    expect(w.redis.strings.get(baseSpend)).toBe('0')
    expect(w.logs.map((l) => l.event)).toEqual(['relayer_spend_reserved', 'relayer_spend_returned'])
  })

  it('a share the store cannot read or add to sends nothing; an add that may have landed stays counted, the rest go back', async () => {
    const w = v3World(purchase)
    const c = fakeCounters()
    c.failing.add('read purchases')
    expect(await sendV3(w, purchase, undefined, c.counters)).toEqual({ kind: 'refused', code: 'store_unavailable', detail: 'purchases_spend' })
    c.failing.clear()
    c.failing.add(`move ${payerName}`)
    expect(await sendV3(w, purchase, undefined, c.counters)).toEqual({ kind: 'refused', code: 'store_unavailable', detail: 'payer_spend' })
    expect(w.sent).toEqual([])
    expect([c.values.get('purchases'), w.redis.strings.get(baseSpend)]).toEqual([0n, '0'])
    expect(w.logs.filter((l) => l.event === 'relayer_spend_not_counted')).toMatchObject([{ share: 'payer', costWei: PURCHASE_WORST.toString() }])
  })

  it("purchaseCapsFor: half the day's cap for purchases and a tenth of that for one payer, rounded down", () => {
    expect([PURCHASE_CAP_PERCENT, PAYER_SHARE_DIVISOR]).toEqual([50n, 10n])
    expect(purchaseCapsFor(1_999n)).toEqual({ purchases: 999n, payer: 99n })
    expect(dayCapFor('buyAndGift', 1_000n)).toBe(800n)
  })
})

describe("relayVaultCall: one gift sender's share of the day for v3 claims and declines (V3-C27)", () => {
  const CLAIM_WORST = ((GAS_ESTIMATE * 13n + 9n) / 10n) * MAX_FEE + L1_ESTIMATE
  const OTHER_SENDER = getAddress('0x0be50be50be50be50be50be50be50be50be50be5')
  const senderName = (who: Address) => `sender ${who}`

  it("a gift sender's claims stop at a tenth of the day", async () => {
    // The share holds the worst case of one claim on top of the real cost of two that landed, and no more.
    const share = 2n * REAL_COST + CLAIM_WORST
    expect(SENDER_SHARE_DIVISOR).toBe(10n)
    expect(senderCapFor(10n * share + 9n)).toBe(share)
    const w = v3World(v3Calls.claim)
    const deps = { ...escrowDepsOf(w), limits: { maxFeePerGasWei: 500_000_000n, dailyCapWei: 10n * share } }
    const c = fakeCounters()
    const claimOnce = () => sendV3(w, v3Calls.claim, deps, c.counters)
    expect([(await claimOnce()).kind, (await claimOnce()).kind, (await claimOnce()).kind]).toEqual(['sent', 'sent', 'sent'])
    expect(await claimOnce()).toMatchObject({ kind: 'refused', code: 'daily_cap', detail: expect.stringContaining(`the sender share of ${sender}`) })
    expect(w.sent).toHaveLength(3)
    expect(c.values.get(senderName(sender))).toBe(3n * REAL_COST)
    w.giftSender = OTHER_SENDER
    expect((await claimOnce()).kind).toBe('sent')
    expect(c.values.get(senderName(OTHER_SENDER))).toBe(REAL_COST)
  })

  it('a sender share refusal sends nothing and gives back the day reservation', async () => {
    const cap = senderCapFor(CAP)
    const ahead = v3World(v3Calls.decline)
    const full = fakeCounters({ [senderName(sender)]: cap - CLAIM_WORST + 1n })
    expect(await sendV3(ahead, v3Calls.decline, undefined, full.counters)).toMatchObject({ kind: 'refused', code: 'daily_cap' })
    expect([ahead.sent, ahead.redis.strings.has(baseSpend)]).toEqual([[], false])
    // Another holder fills the share between this call's read and its add: everything this call added goes back.
    const w = v3World(v3Calls.claim)
    const c = fakeCounters()
    c.hooks.beforeMove = (name) => {
      if (name === senderName(sender) && (c.values.get(name) ?? 0n) === 0n) c.values.set(name, cap)
    }
    expect(await sendV3(w, v3Calls.claim, undefined, c.counters)).toMatchObject({
      kind: 'refused',
      code: 'daily_cap',
      detail: expect.stringContaining(`the sender share of ${sender}`),
    })
    expect(w.sent).toEqual([])
    expect([w.redis.strings.get(baseSpend), c.values.get(senderName(sender))]).toEqual(['0', cap])
    expect(w.logs.map((l) => l.event)).toEqual(['relayer_spend_reserved', 'relayer_spend_returned'])
  })

  it('the sender share reads the sender from the chain, not the caller', async () => {
    // A claim carries no sender at all; the vault names OTHER_SENDER at the block the claim is simulated at.
    const w = v3World(v3Calls.claim, { giftSender: OTHER_SENDER })
    const c = fakeCounters()
    expect((await sendV3(w, v3Calls.claim, undefined, c.counters)).kind).toBe('sent')
    expect([c.values.get(senderName(OTHER_SENDER)), c.values.has(senderName(sender))]).toEqual([REAL_COST, false])
    expect(c.asked).toEqual([['sender', '2026-11-18', OTHER_SENDER]])
    expect(w.giftReads).toEqual([{ address: ESCROW_VAULT, functionName: 'getGift', args: [GIFT_ID], blockNumber: 2_000n }])
    expect(w.requests.slice(0, 2).map((r) => r.blockNumber)).toEqual([2_000n, 2_000n])
    // A decline that names the vault's sender is counted under that same sender.
    const declined = v3World(v3Calls.decline)
    const d = fakeCounters()
    expect((await sendV3(declined, v3Calls.decline, undefined, d.counters)).kind).toBe('sent')
    expect(d.asked).toEqual([['sender', '2026-11-18', sender]])
  })

  it('a v3 decline naming another sender is refused before anything is reserved or signed', async () => {
    // The caller names `sender`; the vault names OTHER_SENDER, so the vault's GiftDeclined could never match.
    const w = v3World(v3Calls.decline, { giftSender: OTHER_SENDER })
    const c = fakeCounters()
    expect(await sendV3(w, v3Calls.decline, undefined, c.counters)).toEqual({ kind: 'refused', code: 'simulation_failed', detail: 'sender_mismatch' })
    expect(refusedBeforeSend('simulation_failed')).toBe(true)
    expect([w.sent, w.redis.strings.has(baseSpend), c.asked, w.logs]).toEqual([[], false, [], []])
    expect(w.calls).not.toContain('estimateFeesPerGas')
    expect(w.calls).not.toContain('writeContract')
  })

  it('a gift the vault names no sender for, or a gift read that fails, sends nothing; refunds and old calls take no share', async () => {
    const none = v3World(v3Calls.claim, { giftSender: zeroAddress })
    expect(await sendV3(none, v3Calls.claim)).toEqual({ kind: 'refused', code: 'simulation_failed', detail: 'no_gift' })
    const down = v3World(v3Calls.claim, { fail: new Set(['gift']) })
    expect(await sendV3(down, v3Calls.claim)).toEqual({ kind: 'refused', code: 'rpc_unavailable', detail: 'gift' })
    expect([none.sent, down.sent, none.redis.strings.has(baseSpend)]).toEqual([[], [], false])
    const deps = escrowDepsOf(none)
    await expect(underLock(deps, (lock) => relayVaultCall(deps, lock, v3Calls.decline))).rejects.toThrow(TypeError)
    const refund = v3World(v3Calls.refund)
    const c = fakeCounters()
    expect((await sendV3(refund, v3Calls.refund, undefined, c.counters)).kind).toBe('sent')
    expect([c.asked, refund.giftReads]).toEqual([[], []])
    const old = world()
    expect((await relay(old)).kind).toBe('sent')
    expect(old.calls).not.toContain('readContract')
  })
})
