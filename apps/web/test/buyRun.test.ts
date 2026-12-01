// Not covered here: a real wallet, Moi's live routes, Base itself or the page that draws the rows. These tests drive
// the Base send through stand-ins for every port: the key is saved before any prompt, chain time is read again where
// the order of steps needs it, each kind of wallet takes its own way, a quote that fails the page's check never
// reaches the wallet, the key is let go at once only when nothing could land, a batch the wallet cannot send reuses
// the same ServerOk on the signed path only with room left, nothing secret is written to the browser's storage, and a
// batch whose logs name no transaction is found by its key through Moi's reader with eth_call alone.
import { payerProofTypedData } from '@moi/escrow/payerProof'
import { moiDomain, poolRoute, receiveWithAuthorizationTypedData, serverOkDigest, termsHash, type Purchase } from '@moi/escrow/typedData'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { allowanceBatch } from '@moi/base/escrow/buyCalls'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAbiItem,
  hashTypedData,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { privateKeyToAccount, privateKeyToAddress } from 'viem/accounts'
import { base } from 'viem/chains'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { baseBuyChain, type BuyChainClient, type ReadBackExpect } from '../src/lib/buyChain.ts'
import type { BuyPorts } from '../src/lib/buyPorts.ts'
import type { BaseOrder, QuoteAsk, RelayAsk } from '../src/lib/buyRequest.ts'
import { baseCheck, chooseWay, runBaseBuy, type BaseBuyInput, type BuyRow } from '../src/lib/buyRun.ts'
import { dropMaking, finishMaking, keepMaking, type MakingGift } from '../src/lib/sentGifts.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const VAULT = currentVaultOn(8453)?.address as Address
const PAYER: Address = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c'
const APPROVER_KEY: Hex = `0x${'5a'.repeat(32)}`
const CLAIM_KEY: Hex = `0x${'c1'.repeat(32)}`
const TOKEN = LAUNCH_STOCKS[0]?.token as Address
const T0 = 1_795_000_000n
const PROOF_SIG: Hex = `0x${'11'.repeat(65)}`
const PAYMENT_SIG: Hex = `0x${'22'.repeat(65)}`
const TX: Hex = `0x${'aa'.repeat(32)}`
const APPROVE_TX: Hex = `0x${'bb'.repeat(32)}`
const PAYMASTER = 'https://moi.example/api/base/paymaster'

const INPUT: BaseBuyInput = {
  claimKey: CLAIM_KEY,
  token: TOKEN,
  slots: 2,
  expiry: 1_800_000_000n,
  note: '0xabcdef',
  amountIn: 5_000_000n,
  ticker: 'AAPL',
  name: 'Apple',
  smartWallet: false,
}

type Setup = Partial<{
  times: readonly bigint[]
  canBatch: boolean
  eth: bigint
  deployed: boolean
  paymasterUrl: string
  proofFault: object
  paymentFault: object
  batchFault: object
  challengeExpires: (firstNow: bigint) => bigint
  tamper: (order: BaseOrder) => BaseOrder
  store: BuyPorts['store']
  landingLogs: readonly Log[]
}>

type Seen = {
  events: string[]
  kept: MakingGift[]
  dropped: Hex[]
  quotes: QuoteAsk[]
  relays: RelayAsk[]
  signed: unknown[]
  batches: { calls: readonly unknown[]; paymasterUrl: string | undefined }[]
  sentOne: unknown[]
  readBacks: { hash: Hex; expect: ReadBackExpect }[]
  byKey: { expect: ReadBackExpect; firstId: bigint }[]
  orders: BaseOrder[]
  rows: BuyRow[]
}

// An order exactly as buy-quote builds it for `ask`, approved by the test approver, due 300 s after `now`.
async function orderFor(ask: QuoteAsk, now: bigint): Promise<BaseOrder> {
  const route = poolRoute(10)
  const purchase: Purchase = { payer: ask.payer, terms: termsHash(ask.terms, ask.note), amountIn: ask.amountIn, minStockOut: 990_000n, route, deadline: now + 300n }
  const serverOk = await privateKeyToAccount(APPROVER_KEY).sign({ hash: serverOkDigest(moiDomain(8453, VAULT), purchase) })
  const common = { kind: 'order', blockNumber: 40_000_000n, deadline: purchase.deadline, amountIn: ask.amountIn, minStockOut: 990_000n, stockOut: 1_000_000n, priceImpactBps: 12n, route, termsHash: purchase.terms, serverOk } as const
  if (ask.path === 'signed') {
    const typedData = receiveWithAuthorizationTypedData(VAULT, purchase)
    return { ...common, path: 'signed', typedData, nonce: typedData.message.nonce }
  }
  const batch = allowanceBatch({ vault: VAULT, terms: ask.terms, note: ask.note, keyProof: ask.keyProof, payer: ask.payer, amountIn: ask.amountIn, minStockOut: 990_000n, route, deadline: purchase.deadline, serverOk })
  return { ...common, path: 'allowance', calls: batch.calls, gas: { estimate: 600_000n, limit: 900_000n, used: 620_000n, approveUsed: 46_000n } }
}

function setUp(setup: Setup = {}): { ports: BuyPorts; seen: Seen } {
  const seen: Seen = { events: [], kept: [], dropped: [], quotes: [], relays: [], signed: [], batches: [], sentOne: [], readBacks: [], byKey: [], orders: [], rows: [] }
  const times = [...(setup.times ?? [])]
  let last = T0 - 1n
  let firstNow: bigint | undefined
  const fault = (shape: object) => Object.assign(new Error('The wallet said no.'), shape)
  const ports: BuyPorts = {
    vault: VAULT,
    approver: privateKeyToAddress(APPROVER_KEY),
    origin: 'https://moi.example',
    paymasterUrl: setup.paymasterUrl,
    wallet: {
      address: PAYER,
      canBatch: async () => {
        seen.events.push('canBatch')
        return setup.canBatch ?? true
      },
      sendBatch: async (calls, accepted, paymasterUrl) => {
        seen.events.push('batch')
        seen.batches.push({ calls, paymasterUrl })
        if (setup.batchFault !== undefined) throw fault(setup.batchFault)
        accepted()
        return { kind: 'landed', logs: setup.landingLogs ?? [{ address: VAULT, transactionHash: TX, topics: [], data: '0x' } as unknown as Log] }
      },
      sendOne: async (call) => {
        seen.events.push('sendOne')
        seen.sentOne.push(call)
        return seen.sentOne.length === 1 ? APPROVE_TX : TX
      },
      signTypedData: async (typedData) => {
        seen.events.push('sign')
        seen.signed.push(typedData)
        if (typedData.primaryType === 'PayerProof') {
          if (setup.proofFault !== undefined) throw fault(setup.proofFault)
          return PROOF_SIG
        }
        if (setup.paymentFault !== undefined) throw fault(setup.paymentFault)
        return PAYMENT_SIG
      },
    },
    chain: {
      now: async () => {
        seen.events.push('now')
        last = times.shift() ?? last + 1n
        firstNow ??= last
        return last
      },
      nextGiftId: async () => {
        seen.events.push('nextGiftId')
        return 7n
      },
      ethBalance: async () => setup.eth ?? 10n ** 15n,
      hasCode: async () => setup.deployed ?? false,
      waitMined: async (hash) => {
        seen.events.push('waitMined')
        return hash === APPROVE_TX || hash === TX ? 'success' : 'unknown'
      },
      giftByKey: async (expect, firstId) => {
        seen.events.push('giftByKey')
        seen.byKey.push({ expect, firstId })
        return { giftId: 7n, received: 990_000n }
      },
      readBack: async (hash, expect) => {
        seen.events.push('readBack')
        seen.readBacks.push({ hash, expect })
        return { giftId: 7n, received: 990_500n }
      },
    },
    server: {
      price: async () => {
        seen.events.push('price')
        return { kind: 'price', blockNumber: 40_000_000n, stockOut: 1_000_000n, minStockOut: 990_000n, priceImpactBps: 12n, sharesPerSlotAtLeast: 495_000n }
      },
      challenge: async (ask) => {
        seen.events.push('challenge')
        const expires = setup.challengeExpires?.(firstNow ?? T0) ?? (firstNow ?? T0) + 300n
        const typed = payerProofTypedData(moiDomain(8453, ask.vault), ask.payer, `0x${'ab'.repeat(32)}`, expires)
        return { kind: 'challenge', typedData: JSON.parse(JSON.stringify(typed, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))) }
      },
      quote: async (ask) => {
        seen.events.push('quote')
        seen.quotes.push(ask)
        const order = await orderFor(ask, last)
        const handed = setup.tamper?.(order) ?? order
        seen.orders.push(handed)
        return handed
      },
      relay: async (ask) => {
        seen.events.push('relay')
        seen.relays.push(ask)
        return { kind: 'relayed', hash: TX, blockNumber: 40_000_010n, giftId: 7n, amountIn: ask.buy.amountIn }
      },
    },
    store: setup.store ?? {
      keep: (making) => {
        seen.events.push('keep')
        seen.kept.push(making)
        return true
      },
      drop: (key) => {
        seen.events.push('drop')
        seen.dropped.push(key)
        return true
      },
      finish: () => {
        seen.events.push('finish')
        return true
      },
    },
  }
  return { ports, seen }
}

const run = (setup: Setup = {}, input: BaseBuyInput = INPUT) => {
  const { ports, seen } = setUp(setup)
  return runBaseBuy(input, ports, (row) => seen.rows.push(row)).then((outcome) => ({ outcome, seen }))
}

const PROMPTS = new Set(['sign', 'batch', 'sendOne'])

const KEY_ADDRESS = privateKeyToAddress(CLAIM_KEY)
// Live Base gift 4's split: its GiftBought said 1,317,833 received, and the vault keeps 658,916 for each of 2 people.
const PER_SLOT = 658_916n
const QUICK = { tries: 5, gapMs: 1 }
const NO_GIFT = { sender: zeroAddress, token: zeroAddress, claimKey: zeroAddress, gateToken: zeroAddress, amountPerSlot: 0n, gateMin: 0n, opensAt: 0n, expiry: 0n, slots: 0, claimed: 0, state: 0, note: '0x' } as const

// The vault's GiftCreated for gift 7 as an EIP-7702 or EIP-5792 wallet hands it back: no transaction hash on it.
function createdWithoutHash(): Log {
  const event = getAbiItem({ abi: b20GiftVaultAbi, name: 'GiftCreated' })
  const topics = encodeEventTopics({ abi: [event], eventName: 'GiftCreated', args: { giftId: 7n, token: TOKEN, sender: PAYER } })
  const data = encodeAbiParameters(event.inputs.filter((input) => !input.indexed), [KEY_ADDRESS, PER_SLOT, 2, 0n, INPUT.expiry, zeroAddress, 0n])
  return { address: VAULT, topics, data } as unknown as Log
}

// A Base node that answers the vault's eth_call reads and refuses eth_getLogs with "request limit reached", as Base's
// public node does every time. The key reads as unused `lag` times before the purchase shows, as on a node behind.
function laggingNode(lag: number) {
  const asked: string[] = []
  let keyReads = 0
  const landed = () => keyReads > lag
  const client = createPublicClient({
    chain: base,
    transport: custom(
      {
        request: async ({ method, params }: { method: string; params?: unknown }) => {
          asked.push(method)
          if (method === 'eth_blockNumber') return toHex(40_000_100n)
          if (method === 'eth_getLogs') throw new Error('request limit reached')
          if (method !== 'eth_call') throw new Error(`Unexpected method ${method}`)
          const [request] = params as [{ data: Hex }]
          const read = decodeFunctionData({ abi: b20GiftVaultAbi, data: request.data })
          if (read.functionName === 'keyUsed') {
            keyReads += 1
            return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'keyUsed', result: read.args[0] === KEY_ADDRESS && landed() })
          }
          if (read.functionName === 'nextGiftId') return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'nextGiftId', result: landed() ? 8n : 7n })
          if (read.functionName === 'getGift') {
            const ours = read.args[0] === 7n && landed()
            const gift = ours ? { ...NO_GIFT, sender: PAYER, token: TOKEN, claimKey: KEY_ADDRESS, amountPerSlot: PER_SLOT, expiry: INPUT.expiry, slots: 2, state: 1, note: INPUT.note } : NO_GIFT
            return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'getGift', result: gift })
          }
          throw new Error(`Unexpected read ${read.functionName}`)
        },
      },
      { retryCount: 0 },
    ),
  })
  return { client: client as unknown as BuyChainClient, asked, keyReads: () => keyReads }
}

// A batch send whose landing carries `logs`, read back through Moi's own Base reads on `node`.
async function runOnNode(node: ReturnType<typeof laggingNode>, logs: readonly Log[]) {
  const { ports, seen } = setUp({ landingLogs: logs })
  const reads = baseBuyChain(VAULT, node.client, QUICK, QUICK)
  const chain = { ...reads, now: ports.chain.now, nextGiftId: ports.chain.nextGiftId, ethBalance: ports.chain.ethBalance, hasCode: ports.chain.hasCode }
  const outcome = await runBaseBuy(INPUT, { ...ports, chain }, (row) => seen.rows.push(row))
  return { outcome, seen }
}

const readStates = (seen: Seen) => seen.rows.filter((row) => row.row === 'read').map((row) => row.state)

describe('chooseWay', () => {
  it('follows the path rules for every kind of wallet', () => {
    const plain = { canBatch: false, sponsored: false, ethEnough: true, smartWallet: false, deployed: false }
    expect(chooseWay({ ...plain, smartWallet: true, sponsored: true, canBatch: true, ethEnough: false, deployed: true })).toBe('batch')
    expect(chooseWay({ ...plain, smartWallet: true, sponsored: true, deployed: true })).toBe('batch')
    expect(chooseWay({ ...plain, canBatch: true })).toBe('batch')
    expect(chooseWay({ ...plain, canBatch: true, ethEnough: false })).toBe('signed')
    expect(chooseWay(plain)).toBe('signed')
    expect(chooseWay({ ...plain, smartWallet: true, deployed: true })).toBe('signed')
    expect(chooseWay({ ...plain, smartWallet: true })).toBe('two')
  })
})

describe('runBaseBuy', () => {
  it('the key is saved before the first wallet prompt', async () => {
    const { outcome, seen } = await run()
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n, received: 990_500n, way: 'batch' })
    const firstPrompt = seen.events.findIndex((event) => PROMPTS.has(event))
    expect(seen.events.indexOf('keep')).toBeGreaterThanOrEqual(0)
    expect(seen.events.indexOf('keep')).toBeLessThan(firstPrompt)
    expect(seen.events.indexOf('keep')).toBeLessThan(seen.events.indexOf('canBatch'))
    expect(seen.kept[0]).toMatchObject({ vault: VAULT, claimKey: CLAIM_KEY, firstId: '7', landsBefore: Number(T0) + 900, batch: true, stage: 'started', stoppedAt: null })
  })

  it('a page that cannot write the link stops before anything is saved or asked of a wallet', async () => {
    // Plain http away from localhost, an origin with a path, and no origin at all: linkOf would answer null for each.
    for (const origin of ['http://moigift.site', 'https://moigift.site/send', '']) {
      const { ports, seen } = setUp()
      const outcome = await runBaseBuy(INPUT, { ...ports, origin }, (row) => seen.rows.push(row))
      expect(outcome).toEqual({ kind: 'stopped', reason: 'bad_input', holding: 'nothing' })
      expect(seen.events).toEqual([])
      expect(seen.rows).toEqual([])
    }
    const local = await run({}, INPUT)
    expect(local.outcome).toMatchObject({ kind: 'sent', link: expect.stringMatching(/^https:\/\/moi\.example\/g\//) })
  })

  it('chain time is read again after the challenge', async () => {
    // 400 s from the first reading is past the 360 s a challenge may run; from the second, 60 s later, it is not.
    const { outcome, seen } = await run({ times: [T0, T0 + 60n], challengeExpires: (first) => first + 400n })
    expect(outcome).toMatchObject({ kind: 'sent' })
    const challenge = seen.events.indexOf('challenge')
    expect(seen.events.slice(challenge, challenge + 3)).toEqual(['challenge', 'now', 'sign'])
    const early = await run({ times: [T0, T0], challengeExpires: (first) => first + 400n })
    expect(early.outcome).toMatchObject({ kind: 'stopped', reason: 'proof_mismatch', code: 'too_far' })
  })

  it('a passkey wallet goes through the paymaster on the allowance path', async () => {
    // Deployed and holding no ETH, so only the sponsor keeps it off the signed path.
    const { outcome, seen } = await run({ paymasterUrl: PAYMASTER, eth: 0n, deployed: true }, { ...INPUT, smartWallet: true })
    expect(outcome).toMatchObject({ kind: 'sent', way: 'batch' })
    expect(seen.quotes.map((ask) => ask.path)).toEqual(['allowance'])
    expect(seen.batches).toHaveLength(1)
    expect(seen.batches[0]?.paymasterUrl).toBe(PAYMASTER)
    expect(seen.relays).toHaveLength(0)
  })

  it('a batching wallet with no ETH and no sponsor takes the signed path', async () => {
    const { outcome, seen } = await run({ eth: 0n })
    expect(outcome).toMatchObject({ kind: 'sent', way: 'signed' })
    expect(seen.quotes.map((ask) => ask.path)).toEqual(['signed'])
    expect(seen.batches).toHaveLength(0)
    expect(seen.relays).toHaveLength(1)
    expect(seen.relays[0]?.payment).toBe(PAYMENT_SIG)
    expect(seen.readBacks[0]?.hash).toBe(TX)
  })

  it('an undeployed smart wallet never takes the signed path', async () => {
    const smart = { ...INPUT, smartWallet: true }
    const batching = await run({ eth: 0n, deployed: false }, smart)
    expect(batching.seen.quotes.map((ask) => ask.path)).toEqual(['allowance'])
    expect(batching.outcome).toMatchObject({ kind: 'sent', way: 'batch' })

    const plain = await run({ canBatch: false, deployed: false }, smart)
    expect(plain.outcome).toMatchObject({ kind: 'sent', way: 'two' })
    expect(plain.seen.quotes.map((ask) => ask.path)).toEqual(['allowance'])
    expect(plain.seen.sentOne).toHaveLength(2)
    expect(plain.seen.sentOne[1]).toMatchObject({ gas: 900_000n })

    const cannot = await run({ deployed: false, batchFault: { code: 5700 } }, smart)
    expect(cannot.outcome).toMatchObject({ kind: 'stopped', reason: 'no_batch', holding: 'in_flight' })
    for (const { seen } of [batching, plain, cannot]) {
      expect(seen.relays).toHaveLength(0)
      expect(seen.signed.filter((typed) => (typed as { primaryType: string }).primaryType !== 'PayerProof')).toHaveLength(0)
    }
  })

  it('no_batch with 120 s left reuses the same ServerOk on the signed path', async () => {
    // Readings: the start, after the challenge (the quote is due 300 s after it), at the check, at the fallback.
    const quoted = T0 + 1n
    const deadline = quoted + 300n
    const { outcome, seen } = await run({ times: [T0, quoted, quoted + 1n, deadline - 120n], batchFault: { code: 5700 } })
    expect(outcome).toMatchObject({ kind: 'sent', way: 'signed' })
    expect(seen.quotes).toHaveLength(1)
    expect(seen.relays).toHaveLength(1)
    const order = seen.orders[0]
    expect(seen.relays[0]?.serverOk).toBe(order?.serverOk)
    const purchase: Purchase = { payer: PAYER, terms: order?.termsHash as Hex, amountIn: INPUT.amountIn, minStockOut: 990_000n, route: poolRoute(10), deadline }
    expect(hashTypedData(seen.signed[1] as Parameters<typeof hashTypedData>[0])).toBe(hashTypedData(receiveWithAuthorizationTypedData(VAULT, purchase)))
  })

  it('no_batch with less than 120 s left stops', async () => {
    const quoted = T0 + 1n
    const { outcome, seen } = await run({ times: [T0, quoted, quoted + 1n, quoted + 300n - 119n], batchFault: { code: 5700 } })
    expect(outcome).toEqual({ kind: 'stopped', reason: 'no_batch', holding: 'in_flight' })
    expect(seen.relays).toHaveLength(0)
    expect(seen.signed).toHaveLength(1)
    expect(seen.dropped).toHaveLength(0)
  })

  it('a quote that fails the page check never reaches the wallet', async () => {
    for (const tamper of [
      (order: BaseOrder): BaseOrder => ({ ...order, minStockOut: 989_999n }),
      (order: BaseOrder): BaseOrder => ({ ...order, serverOk: PAYMENT_SIG }),
      (order: BaseOrder): BaseOrder => (order.path === 'allowance' ? { ...order, calls: [order.calls[1], order.calls[0]] } : order),
    ]) {
      const { outcome, seen } = await run({ tamper })
      expect(outcome).toMatchObject({ kind: 'stopped', reason: 'order_mismatch', holding: 'nothing' })
      expect(seen.events.filter((event) => PROMPTS.has(event))).toEqual(['sign'])
      expect(seen.dropped).toEqual([CLAIM_KEY])
    }
  })

  it('a refused payer proof drops the key at once', async () => {
    const { outcome, seen } = await run({ proofFault: { code: 4001 } })
    expect(outcome).toEqual({ kind: 'stopped', reason: 'proof_refused', holding: 'nothing' })
    expect(seen.dropped).toEqual([CLAIM_KEY])
    expect(seen.quotes).toHaveLength(0)
  })

  it('after a batch prompt the key is kept until landsBefore', async () => {
    const { outcome, seen } = await run({ times: [T0, T0 + 1n, T0 + 2n], batchFault: { code: 4001 } })
    expect(outcome).toEqual({ kind: 'stopped', reason: 'batch_refused', holding: 'in_flight' })
    expect(seen.dropped).toHaveLength(0)
    expect(seen.kept.at(-1)?.landsBefore).toBe(Number(T0 + 1n + 300n))
    expect(seen.kept.at(-1)?.claimKey).toBe(CLAIM_KEY)

    // The wallet could not batch, so the signed path took over, and its USDC signature was refused: still kept.
    const fallen = await run({ batchFault: { code: 5700 }, paymentFault: { code: 4001 } })
    expect(fallen.outcome).toEqual({ kind: 'stopped', reason: 'signature_refused', holding: 'in_flight' })
    expect(fallen.seen.dropped).toHaveLength(0)
  })

  describe('with the browser\'s own storage', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('the payment signature and ServerOk are never written to storage', async () => {
      const written: string[] = []
      const area = new Map<string, string>()
      vi.stubGlobal('localStorage', {
        getItem: (name: string) => area.get(name) ?? null,
        setItem: (name: string, value: string) => {
          written.push(value)
          area.set(name, value)
        },
        removeItem: (name: string) => void area.delete(name),
      })
      const store = { keep: keepMaking, drop: dropMaking, finish: finishMaking }
      const signed = await run({ eth: 0n, store })
      const stopped = await run({ batchFault: { code: 4001 }, store })
      expect(signed.outcome).toMatchObject({ kind: 'sent', kept: true })
      expect(stopped.outcome).toMatchObject({ kind: 'stopped', holding: 'in_flight' })
      expect(written.length).toBeGreaterThan(0)
      const secrets = [PAYMENT_SIG, PROOF_SIG, ...[...signed.seen.orders, ...stopped.seen.orders].map((order) => order.serverOk), `0x${'ab'.repeat(32)}`]
      for (const value of written) {
        for (const secret of secrets) expect(value.toLowerCase()).not.toContain(secret.slice(2).toLowerCase())
      }
    })
  })

  it('the automatic check opens no wallet', async () => {
    const { ports, seen } = setUp()
    const price = await baseCheck({ token: TOKEN, slots: 2, amountIn: 5_000_000n }, ports)
    expect(price).toMatchObject({ kind: 'price', minStockOut: 990_000n, sharesPerSlotAtLeast: 495_000n })
    expect(seen.events).toEqual(['price'])
  })
})

describe('a batch whose logs name no transaction', () => {
  it('ends sent with the gift found by its key, and no node is asked for logs', async () => {
    const node = laggingNode(0)
    const { outcome, seen } = await runOnNode(node, [createdWithoutHash()])
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n, received: PER_SLOT * 2n, way: 'batch', kept: true, link: expect.stringMatching(/^https:\/\/moi\.example\/g\//) })
    expect(seen.events).toContain('finish')
    expect(node.asked).not.toContain('eth_getLogs')
    expect(new Set(node.asked)).toEqual(new Set(['eth_call']))
  })

  it('a purchase the node shows late keeps the read working until it is found, never failed', async () => {
    const node = laggingNode(2)
    const { outcome, seen } = await runOnNode(node, [createdWithoutHash()])
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n })
    expect(node.keyReads()).toBe(3)
    expect(readStates(seen)).toEqual(['working', 'done'])
  })

  it('a gift not found within the window stops at not_read_back with the key kept', async () => {
    const node = laggingNode(Number.POSITIVE_INFINITY)
    const { outcome, seen } = await runOnNode(node, [createdWithoutHash()])
    expect(outcome).toEqual({ kind: 'stopped', reason: 'not_read_back', holding: 'in_flight', code: 'no_lead' })
    expect(seen.dropped).toHaveLength(0)
    expect(seen.events).not.toContain('finish')
    expect(node.keyReads()).toBe(QUICK.tries)
    expect(node.asked).not.toContain('eth_getLogs')
    expect(readStates(seen)).toEqual(['working', 'failed'])
  })

  it('a batch whose logs name one transaction is still read back from its receipt', async () => {
    const { outcome, seen } = await run()
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n, received: 990_500n, way: 'batch' })
    expect(seen.readBacks.map((read) => read.hash)).toEqual([TX])
    expect(seen.byKey).toHaveLength(0)
    expect(readStates(seen)).toEqual(['working', 'done'])
  })
})
