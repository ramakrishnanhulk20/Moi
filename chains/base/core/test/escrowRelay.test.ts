// Not covered here: a real node, Base's gas price oracle and Upstash. A fake client, wallet and Redis stand in while
// the real escrow/relay.ts, relayer.ts and store.ts code runs over them, so this file proves the shape the
// @moi/escrow gate is handed, the one relay each purchase gets, its record and the real escrow counters' keys,
// not how Base or Upstash answer. relayer.test.ts proves the gas rules, the caps' arithmetic and the event proof;
// A separate live dry run builds these calls for the deployed vault and estimates them on Base mainnet; it is not
// part of this suite.
import { encodeAbiParameters, encodeEventTopics, getAddress, zeroAddress, type Address, type Hash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base, baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { vaultsOn } from '@moi/escrow/registry'
import { b20GiftVaultAbi } from '../src/escrow/abi.ts'
import {
  escrowRelayer,
  COUNTER_TTL_SECONDS,
  PURCHASE_RECORD_TTL_SECONDS,
  COUNTER_SCRIPTS,
  purchaseCounterKeys,
  purchaseRecordKey,
  senderCounterKey,
  relayBuy,
  type PurchaseToRelay,
} from '../src/escrow/relay.ts'
import { DATA_SUFFIX } from '../src/builderCode.ts'
import { purchaseCapsFor, withRelayerLock, type RelayerDeps, type RelayerLock, type RelayerLogLine } from '../src/relayer.ts'
import { SCRIPTS, type Store, type StoreRedis } from '../src/store.ts'

const BASE = 8453
const ESCROW = vaultsOn(BASE).find((v) => v.generation === 'v3')
const OLD_BASE = vaultsOn(BASE).find((v) => v.generation === 'v2-base')
if (ESCROW === undefined || OLD_BASE === undefined) throw new Error('the registry lost a Base vault')
const VAULT = ESCROW.address
const P = 'moi:t:'
const relayerAccount = privateKeyToAccount(`0x${'66'.repeat(32)}`)
const PAYER = getAddress('0x5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e5a1e')
const OTHER_PAYER = getAddress('0x0be50be50be50be50be50be50be50be50be50be5')
const CLAIM_KEY = getAddress('0xc1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1')
const RECIPIENT = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const SENDER = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')
const NVDA = getAddress('0xb20000000000000000000078ee7ce2fE4908108C')
const TX_HASH: Hash = `0x${'ab'.repeat(32)}`
const GIFT_ID = 7n
const AMOUNT_IN = 1_000_000n
// 18 November 2026, 23:58:19 UTC.
const NOW = 1_795_046_299n
const DAY = '2026-11-18'
const GAS_ESTIMATE = 800_000n
const GAS = 1_200_000n
const MAX_FEE = 7_000_000n
const L1_ESTIMATE = 40_000_000_000n
const WORST = GAS * MAX_FEE + L1_ESTIMATE
const REAL_COST = 700_000n * 6_000_000n + 35_000_000_000n
const CAP = 10_000_000_000_000_000n
const lockKey = `${P}lock:relayer:${BASE}`
const daySpendKey = `${P}relayer:${BASE}:spent:${DAY}`

class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly expiries = new Map<string, number>()
  readonly failing = new Set<string>()

  eval = async (script: string, keys: string[], args: unknown[]) => {
    const name = script === COUNTER_SCRIPTS.count ? 'count' : (Object.entries(SCRIPTS).find(([, body]) => body === script)?.[0] ?? '?')
    if (this.failing.has(name)) throw new Error('The operation was aborted due to timeout')
    const [key = ''] = keys
    const [arg = '', ttl] = args.map(String)
    switch (name) {
      case 'unlock':
        if (this.strings.get(key) !== arg) return 0
        this.strings.delete(key)
        return 1
      case 'spend':
      case 'count':
        this.strings.set(key, (BigInt(this.strings.get(key) ?? '0') + BigInt(arg)).toString())
        if (ttl !== undefined) this.expiries.set(key, Number(ttl))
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
    return this.strings.get(key) ?? null
  }

  set = async (key: string, value: string, opts?: { nx?: boolean; px?: number; ex?: number }) => {
    if (this.failing.has(`set ${key}`)) throw new Error('The operation was aborted due to timeout')
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    if (opts?.ex !== undefined) this.expiries.set(key, opts.ex)
    return 'OK'
  }
}

type Log = { address: Address; topics: Hex[]; data: Hex; logIndex: number }

type World = {
  redis: FakeRedis
  pending: number
  calls: string[]
  sent: Array<{ address: unknown; functionName: string; args: readonly unknown[]; gas: bigint; dataSuffix: unknown }>
  logs: RelayerLogLine[]
  receipt: () => { status: 'success' | 'reverted'; logs: Log[] }
  fail: Set<'simulate' | 'receipt'>
  /** Resolves the receipt wait; until it is called every receipt waits. */
  holdReceipts?: Promise<void>
}

function boughtLogs(payer: Address = PAYER): Log[] {
  return [
    {
      address: VAULT,
      topics: encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftCreated', args: { giftId: GIFT_ID, token: NVDA, sender: payer } }) as Hex[],
      data: encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
        [CLAIM_KEY, 990n, 1, 0n, NOW + 86_400n, zeroAddress, 0n],
      ),
      logIndex: 0,
    },
    {
      address: VAULT,
      topics: encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftBought', args: { giftId: GIFT_ID, payer } }) as Hex[],
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [AMOUNT_IN, 990n, 0n]),
      logIndex: 1,
    },
  ]
}

function partyLog(eventName: 'GiftClaimed' | 'GiftDeclined', party: Address): Log {
  const claimed = eventName === 'GiftClaimed'
  return {
    address: VAULT,
    topics: encodeEventTopics(
      claimed
        ? { abi: b20GiftVaultAbi, eventName: 'GiftClaimed', args: { giftId: GIFT_ID, recipient: party } }
        : { abi: b20GiftVaultAbi, eventName: 'GiftDeclined', args: { giftId: GIFT_ID, sender: party } },
    ) as Hex[],
    data: claimed
      ? encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }], [relayerAccount.address, 990n, 1])
      : encodeAbiParameters([{ type: 'uint256' }], [990n]),
    logIndex: 0,
  }
}

function world(more: Partial<World> = {}): World {
  return { redis: new FakeRedis(), pending: 13, calls: [], sent: [], logs: [], receipt: () => ({ status: 'success', logs: boughtLogs() }), fail: new Set(), ...more }
}

function depsOf(w: World, vault: Address = VAULT, chain: typeof base | typeof baseSepolia = base): RelayerDeps {
  const client = {
    chain: base,
    getBlock: async () => ({ number: 2_000n, timestamp: NOW }),
    getTransactionCount: async () => {
      w.calls.push('getTransactionCount')
      return w.pending
    },
    getTransaction: async () => {
      throw new Error('not found')
    },
    getBlockNumber: async () => 2_000n,
    // The vault's getGift, which a claim or decline is counted under the sender of.
    readContract: async () => {
      w.calls.push('readContract')
      return { sender: SENDER }
    },
    simulateContract: async () => {
      w.calls.push('simulateContract')
      if (w.fail.has('simulate')) throw new Error('simulation failed')
      return {}
    },
    estimateContractGas: async (p: { functionName?: string }) => {
      w.calls.push('estimateContractGas')
      return p.functionName === 'buyAndGift' ? GAS_ESTIMATE : 200_000n
    },
    estimateFeesPerGas: async () => ({ maxFeePerGas: MAX_FEE, maxPriorityFeePerGas: 1_000_000n }),
    // viem's estimateL1Fee reads Base's gas price oracle through `call`.
    call: async () => ({ data: encodeAbiParameters([{ type: 'uint256' }], [L1_ESTIMATE]) }),
    waitForTransactionReceipt: async () => {
      w.calls.push('waitForTransactionReceipt')
      await w.holdReceipts
      if (w.fail.has('receipt')) throw new Error('timed out')
      return { blockNumber: 2_001n, gasUsed: 700_000n, effectiveGasPrice: 6_000_000n, l1Fee: 35_000_000_000n, ...w.receipt() }
    },
  }
  const walletClient = {
    account: relayerAccount,
    chain,
    writeContract: async (p: { address: unknown; functionName: string; args: readonly unknown[]; gas: bigint; dataSuffix?: unknown }) => {
      w.calls.push('writeContract')
      w.sent.push({ address: p.address, functionName: p.functionName, args: p.args, gas: p.gas, dataSuffix: p.dataSuffix })
      w.pending += 1
      return TX_HASH
    },
  }
  return {
    chainId: BASE,
    client,
    walletClient,
    vault,
    store: { redis: w.redis as unknown as StoreRedis, prefix: P },
    limits: { maxFeePerGasWei: 500_000_000n, dailyCapWei: CAP },
    log: (line: RelayerLogLine) => w.logs.push(line),
  } as unknown as RelayerDeps
}

const store: Store = { redis: new FakeRedis() as unknown as StoreRedis, prefix: P }
const recordKey = purchaseRecordKey(store, BASE, VAULT, CLAIM_KEY)
const counterKeys = purchaseCounterKeys(store, BASE, DAY, PAYER)

const purchase: PurchaseToRelay = {
  terms: { token: NVDA, slots: 1, opensAt: 0n, expiry: NOW + 86_400n, gateToken: zeroAddress, gateMin: 0n, claimKey: CLAIM_KEY },
  note: '0x666f7220796f75',
  keyProof: `0x${'44'.repeat(65)}`,
  buy: { payer: PAYER, amountIn: AMOUNT_IN, minStockOut: 990n, deadline: NOW + 300n },
  payment: `0x${'55'.repeat(65)}`,
  serverOk: `0x${'77'.repeat(65)}`,
}

async function underLock<T>(deps: RelayerDeps, fn: (lock: RelayerLock) => Promise<T>): Promise<T> {
  const result = await withRelayerLock(deps, fn)
  if (!result.ran) throw new Error(`relayer lock ${result.reason}`)
  return result.value
}

const buyOnce = (w: World, p: PurchaseToRelay = purchase, deps = depsOf(w)) => underLock(deps, (lock) => relayBuy(deps, lock, p))

describe('escrowRelayer: the relayer @moi/escrow\'s gate is handed for the version 3 vault', () => {
  it('has the four functions the gate calls and relayBuy, and refuses deps for any vault but the version 3 one', () => {
    const relayer = escrowRelayer(depsOf(world()))
    for (const part of ['withRelayerLock', 'relayClaim', 'relayDecline', 'refusedBeforeSend', 'relayBuy'] as const) {
      expect(typeof relayer[part]).toBe('function')
    }
    expect(() => escrowRelayer(depsOf(world(), OLD_BASE.address))).toThrow(TypeError)
    expect(() => escrowRelayer({ ...depsOf(world()), chainId: baseSepolia.id })).toThrow(TypeError)
  })

  it('relayClaim sends the v3 claim in B20GiftVault order under the chain relayer lock, and answers with what was claimed', async () => {
    const w = world({ receipt: () => ({ status: 'success', logs: [partyLog('GiftClaimed', RECIPIENT)] }) })
    const relayer = escrowRelayer(depsOf(w))
    const keySignature = `0x${'11'.repeat(65)}` as Hex
    const approval = `0x${'22'.repeat(65)}` as Hex
    let lockHeld = false
    const result = await relayer.withRelayerLock(async (lock) => {
      lockHeld = w.redis.strings.has(lockKey)
      return relayer.relayClaim(lock, { giftId: GIFT_ID, recipient: RECIPIENT, keySignature, deadline: NOW + 300n, approval })
    })
    expect(result).toMatchObject({ ran: true, value: { kind: 'sent', hash: TX_HASH, claimed: { amount: 990n } } })
    expect(lockHeld).toBe(true)
    expect(w.sent).toEqual([
      { address: VAULT, functionName: 'claim', args: [GIFT_ID, RECIPIENT, keySignature, approval, NOW + 300n], gas: 260_000n, dataSuffix: DATA_SUFFIX },
    ])
    // Counted under the sender the vault names, in that sender's own day counter, which expires like the others.
    const senderKey = senderCounterKey(store, BASE, DAY, SENDER)
    expect([w.redis.strings.get(senderKey), w.redis.expiries.get(senderKey)]).toEqual([REAL_COST.toString(), COUNTER_TTL_SECONDS])
  })

  it('a lock withRelayerLock did not make is refused as lock_lost before anything is read', async () => {
    const w = world()
    const relayer = escrowRelayer(depsOf(w))
    const forged = { stillHeld: async () => true, release: async () => true }
    const claim = { giftId: GIFT_ID, recipient: RECIPIENT, keySignature: '0x11' as Hex, deadline: NOW, approval: '0x22' as Hex }
    expect(await relayer.relayClaim(forged, claim)).toMatchObject({ kind: 'refused', code: 'lock_lost' })
    expect(await relayer.relayBuy(forged, purchase)).toMatchObject({ kind: 'refused', code: 'lock_lost' })
    expect(w.calls).toEqual([])
    expect(w.redis.strings.has(recordKey)).toBe(false)
  })

  it('relayDecline sends the v3 decline for the gift\'s sender and refuses one naming anyone else before sending', async () => {
    const keySignature = `0x${'33'.repeat(65)}` as Hex
    const w = world({ receipt: () => ({ status: 'success', logs: [partyLog('GiftDeclined', SENDER)] }) })
    const relayer = escrowRelayer(depsOf(w))
    const decline = (sender: Address) => relayer.withRelayerLock((lock) => relayer.relayDecline(lock, { giftId: GIFT_ID, keySignature, sender }))
    expect(await decline(SENDER)).toMatchObject({ ran: true, value: { kind: 'sent', hash: TX_HASH } })
    expect(await decline(RECIPIENT)).toMatchObject({ ran: true, value: { kind: 'refused', code: 'simulation_failed', detail: 'sender_mismatch' } })
    expect(w.sent.map((s) => [s.functionName, s.args])).toEqual([['decline', [GIFT_ID, keySignature]]])
  })
})

describe('relayBuy: one signed purchase, simulated first, relayed once (V3-C27, V3-C85, R4)', () => {
  it('simulates before it sends, sends once to the v3 vault with the Builder Code, and keeps the outcome a week', async () => {
    const w = world()
    expect(await buyOnce(w)).toMatchObject({ kind: 'sent', hash: TX_HASH, bought: { giftId: GIFT_ID, payer: PAYER, amountIn: AMOUNT_IN } })
    expect(w.calls.indexOf('simulateContract')).toBeLessThan(w.calls.indexOf('writeContract'))
    expect(w.sent).toEqual([
      { address: VAULT, functionName: 'buyAndGift', args: [purchase.terms, purchase.note, purchase.keyProof, purchase.buy, purchase.payment, purchase.serverOk], gas: GAS, dataSuffix: DATA_SUFFIX },
    ])
    expect(w.redis.strings.get(recordKey)).toMatch(new RegExp(`^[0-9a-f]{32}:sent:${TX_HASH}$`))
    expect(w.redis.expiries.get(recordKey)).toBe(PURCHASE_RECORD_TTL_SECONDS)
  })

  it('a failed simulation sends nothing and gives the record back, so a fresh signature can still be relayed', async () => {
    const w = world({ fail: new Set(['simulate']) })
    expect(await buyOnce(w)).toMatchObject({ kind: 'refused', code: 'simulation_failed' })
    expect(w.calls).not.toContain('writeContract')
    expect(w.redis.strings.has(recordKey)).toBe(false)
    w.fail.clear()
    expect((await buyOnce(w)).kind).toBe('sent')
    expect(w.sent).toHaveLength(1)
  })

  it('a second request for the same claim key finds the first, while its receipt is awaited and after, and sends nothing', async () => {
    const w = world()
    let openReceipts: () => void = () => undefined
    w.holdReceipts = new Promise<void>((resolve) => {
      openReceipts = resolve
    })
    const first = buyOnce(w)
    while (!w.calls.includes('waitForTransactionReceipt')) await new Promise((resolve) => setTimeout(resolve, 1))
    expect(await buyOnce(w)).toEqual({ kind: 'relayed_before', status: 'pending' })
    openReceipts()
    expect((await first).kind).toBe('sent')
    expect(await buyOnce(w, { ...purchase, serverOk: `0x${'78'.repeat(65)}` })).toEqual({ kind: 'relayed_before', status: 'sent', hash: TX_HASH })
    expect(w.sent).toHaveLength(1)
  })

  it.each([
    ['timeout', { fail: new Set(['receipt'] as const) }],
    ['reverted', { receipt: () => ({ status: 'reverted' as const, logs: [] }) }],
    ['no_event', { receipt: () => ({ status: 'success' as const, logs: boughtLogs(OTHER_PAYER) }) }],
  ])('a relay that reached the node and ended %s stays recorded, and the same claim key is never relayed again', async (code, more) => {
    const w = world(more)
    expect(await buyOnce(w)).toEqual({ kind: 'refused', code, detail: TX_HASH })
    expect(await buyOnce(world({ redis: w.redis }))).toEqual({ kind: 'relayed_before', status: code, hash: TX_HASH })
    expect(w.sent).toHaveLength(1)
  })

  it.each([
    ['no payment signature, the payer\'s own allowance path', { ...purchase, payment: '0x' as Hex }, 'no_payment'],
    ['the relayer as payer', { ...purchase, buy: { ...purchase.buy, payer: relayerAccount.address } }, 'payer_is_relayer'],
  ])('Moi pays only for its own vault calls: %s is refused before any request', async (_, p, detail) => {
    const w = world()
    expect(await buyOnce(w, p)).toEqual({ kind: 'refused', code: 'not_relayable', detail })
    expect([w.calls, w.redis.strings.has(recordKey)]).toEqual([[], false])
  })

  it('sends nothing when the store cannot take or read the record, or holds one that does not parse', async () => {
    const w = world()
    w.redis.failing.add(`set ${recordKey}`)
    w.redis.failing.add(`get ${recordKey}`)
    expect(await buyOnce(w)).toEqual({ kind: 'refused', code: 'store_unavailable', detail: 'purchase_record' })
    w.redis.failing.clear()
    w.redis.strings.set(recordKey, 'free')
    expect(await buyOnce(w)).toEqual({ kind: 'refused', code: 'store_unavailable', detail: 'purchase_record' })
    expect(w.calls).toEqual([])
  })

  it('throws before any request for a malformed purchase, and gives the record back when relayVaultCall throws', async () => {
    const w = world()
    await expect(buyOnce(w, { ...purchase, note: 'for you' as Hex })).rejects.toThrow(TypeError)
    await expect(buyOnce(w, { ...purchase, terms: { ...purchase.terms, slots: 2 ** 32 } })).rejects.toThrow(TypeError)
    expect([w.calls, w.redis.strings.has(recordKey)]).toEqual([[], false])
    const wrongChain = depsOf(w, VAULT, baseSepolia)
    await expect(underLock(wrongChain, (lock) => relayBuy(wrongChain, lock, purchase))).rejects.toThrow(TypeError)
    expect(w.redis.strings.has(recordKey)).toBe(false)
  })
})

describe('relayBuy: the purchase counters behind the purchases\' share and the payer\'s share (V3-C27)', () => {
  const caps = purchaseCapsFor(CAP)

  it('counts the real cost under the call\'s own payer and the day of chain time, each counter expiring after a week', async () => {
    const w = world()
    expect((await buyOnce(w)).kind).toBe('sent')
    expect([w.redis.strings.get(counterKeys.purchases), w.redis.strings.get(counterKeys.payer)]).toEqual([REAL_COST.toString(), REAL_COST.toString()])
    expect([w.redis.expiries.get(counterKeys.purchases), w.redis.expiries.get(counterKeys.payer)]).toEqual([
      COUNTER_TTL_SECONDS,
      COUNTER_TTL_SECONDS,
    ])
    // The fake runs scripts by name, so the expiry the real script sets is pinned in its text.
    expect(COUNTER_SCRIPTS.count).toContain("redis.call('EXPIRE', KEYS[1], ARGV[2])")
    expect(w.redis.strings.get(daySpendKey)).toBe(REAL_COST.toString())
  })

  it('a payer past their share is refused with the record given back; another payer still buys', async () => {
    const w = world()
    w.redis.strings.set(counterKeys.payer, (caps.payer - WORST + 1n).toString())
    expect(await buyOnce(w)).toMatchObject({ kind: 'refused', code: 'daily_cap', detail: expect.stringContaining(`for payer ${PAYER}`) })
    expect([w.sent, w.redis.strings.has(recordKey)]).toEqual([[], false])
    const other = { ...purchase, buy: { ...purchase.buy, payer: OTHER_PAYER } }
    w.receipt = () => ({ status: 'success', logs: boughtLogs(OTHER_PAYER) })
    expect((await buyOnce(w, other)).kind).toBe('sent')
    expect(w.redis.strings.get(purchaseCounterKeys(store, BASE, DAY, OTHER_PAYER).payer)).toBe(REAL_COST.toString())
  })

  it('every purchase together is held to its share of the day, whoever pays', async () => {
    const w = world()
    w.redis.strings.set(counterKeys.purchases, (caps.purchases - WORST + 1n).toString())
    expect(await buyOnce(w)).toMatchObject({ kind: 'refused', code: 'daily_cap', detail: expect.stringContaining('for purchases') })
    expect(w.sent).toEqual([])
  })

  it('the keys: one record per vault and claim key, counters beside the day\'s own, lowercase after one parser', () => {
    expect(recordKey).toBe(`${P}relayer:${BASE}:buy:${VAULT.toLowerCase()}:${CLAIM_KEY.toLowerCase()}`)
    expect(purchaseRecordKey(store, BASE, VAULT.toLowerCase() as Address, CLAIM_KEY)).toBe(recordKey)
    expect(counterKeys).toEqual({ purchases: `${daySpendKey}:purchases`, payer: `${daySpendKey}:payer:${PAYER.toLowerCase()}` })
    expect(senderCounterKey(store, BASE, DAY, SENDER)).toBe(`${daySpendKey}:sender:${SENDER.toLowerCase()}`)
    expect(() => purchaseCounterKeys(store, BASE, '2026-13-01', PAYER)).toThrow(TypeError)
    expect(() => senderCounterKey(store, BASE, DAY, '0xnot' as Address)).toThrow(TypeError)
    expect(() => purchaseRecordKey(store, BASE, VAULT, '0xC1A1c1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1c1a1' as Address)).toThrow(TypeError)
  })
})
