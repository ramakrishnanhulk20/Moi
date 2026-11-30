// Not covered here: a real wallet, Moi's live routes, a live node, or the page around the run. The server is a fake
// behind fetch that signs real ServerOks with a stand-in approver key and quotes a real Binance route for NVDAB; the
// wallet signs with a real key; the chain is an object that lands a purchase only when the wallet or the relay sent
// one; the browser's records are the real sentGifts functions over an in-memory localStorage. These tests prove the
// run's order and its promises: the key before any prompt, the exact Permit2 approval before the challenge, the page
// check before the wallet, the path a wallet takes, the fallback on a wallet that cannot batch, what is kept after a
// payment may be on its way, and that no signature or ServerOk reaches storage.
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import type { BatchCall } from '@moi/bnb/client/batch'
import { payerProofTypedData } from '@moi/escrow/payerProof'
import { BNB_USDT, PERMIT2, moiDomain, permit2BuyTypedData, serverOkDigest, termsHash, type GiftTerms, type Purchase } from '@moi/escrow/typedData'
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, keccak256, toHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount, privateKeyToAddress } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import nvdab from '../../../chains/bnb/core/test/fixtures/escrow-routes/nvdab-1.json' with { type: 'json' }
import type { BnbBuyChain } from '../src/lib/bnbBuyChain.ts'
import { bnbBuyServer, bnbBuyStore, bnbCheck, runBnbBuy, type BnbBuyEvent, type BnbBuyInput, type BnbBuyPorts, type BnbBuyWallet } from '../src/lib/bnbBuyRun.ts'
import { listMaking, type MakingGift } from '../src/lib/sentGifts.ts'
import { currentVaultOn } from '../src/lib/vaults.ts'

const VAULT = currentVaultOn(56)?.address as Address
const PAYER_KEY: Hex = `0x${'a1'.repeat(32)}`
const PAYER = privateKeyToAddress(PAYER_KEY)
const CLAIM_KEY: Hex = `0x${'c1'.repeat(32)}`
const APPROVER = privateKeyToAccount(`0x${'e1'.repeat(32)}`)
const NVDAB = getAddress(nvdab.token)
const SPYB = getAddress('0x7138b48df7D98D7e3cc221BfE7192D0a178182D8')
const QQQB = getAddress('0x205812CdBed920aFf76C6580abD681a46D11efc7')
const BSC_USD = getAddress(BNB_USDT)
const ROUTE = nvdab.swap.tx.data.toLowerCase() as Hex
const AMOUNT_IN = 10n ** 18n
const NOW = BigInt(nvdab.block.timestamp)
const STOCK_OUT = 6_610_307_176_409_894n
const FLOOR = (STOCK_OUT * 99n + 99n) / 100n
const NONCE: Hex = `0x${'ab'.repeat(32)}`
const BATCH_TX = keccak256(toHex('batch'))
const RELAY_TX = keccak256(toHex('relay'))
const ORIGIN = 'https://moi.example'

const INPUT: BnbBuyInput = { token: NVDAB, ticker: 'NVDAB', name: 'NVIDIA', dollars: 1_000_000n, people: 1, note: 'Happy birthday', waitSeconds: 604_800 }

const json = (status: number, value: unknown) => new Response(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? item.toString() : item)), { status })

type Posted = Readonly<{ path: string; text: string; body: Record<string, unknown> }>

type World = {
  time: bigint
  usdt: bigint
  bnb: bigint
  permit2Allowance: bigint
  challengeAhead: bigint
  challengeLag: bigint
  trace: string[]
  posted: Posted[]
  serverOks: Hex[]
  signatures: Hex[]
  sent: { to: Address; data: Hex; gas?: bigint }[]
  batchCalls: (readonly BatchCall[])[]
  landed: Map<Hex, Address>
  writes: string[]
  events: BnbBuyEvent[]
  firstPrompt: { what: string; making: MakingGift[] } | null
  tamper: ((order: Record<string, unknown>) => Record<string, unknown>) | null
  relayAnswer: (() => Response) | null
}

let world: World

function storage(writes: string[]) {
  const items = new Map<string, string>()
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push(String(value))
      items.set(key, String(value))
    },
    removeItem: (key: string) => void items.delete(key),
    clear: () => items.clear(),
    key: () => null,
    get length() {
      return items.size
    },
  }
}

function termsOf(t: Record<string, unknown>): GiftTerms {
  return {
    token: getAddress(String(t.token)),
    slots: Number(t.slots),
    opensAt: BigInt(String(t.opensAt)),
    expiry: BigInt(String(t.expiry)),
    gateToken: getAddress(String(t.gateToken)),
    gateMin: BigInt(String(t.gateMin)),
    claimKey: getAddress(String(t.claimKey)),
  }
}

// Moi's four routes, as the run reaches them through fetch.
async function serve(path: string, init: RequestInit): Promise<Response> {
  const text = String(init.body)
  const body = JSON.parse(text) as Record<string, unknown>
  world.trace.push(`post:${path}`)
  world.posted.push({ path, text, body })
  if (path === '/api/bnb/buy-price') {
    return json(200, { kind: 'price', block: 1n, stockOut: STOCK_OUT, minStockOut: FLOOR, sharesPerSlotAtLeast: FLOOR / BigInt(Number(body.slots)) })
  }
  if (path === '/api/bnb/buy-challenge') {
    const expires = world.time + world.challengeAhead
    world.time += world.challengeLag
    return json(200, { kind: 'challenge', typedData: payerProofTypedData(moiDomain(56, VAULT), PAYER, NONCE, expires) })
  }
  if (path === '/api/bnb/buy-quote') {
    const terms = termsOf(body.terms as Record<string, unknown>)
    const note = body.note as Hex
    const purchase: Purchase = { payer: PAYER, terms: termsHash(terms, note), amountIn: AMOUNT_IN, minStockOut: FLOOR, route: keccak256(ROUTE), deadline: world.time + 300n }
    const serverOk = (await APPROVER.sign({ hash: serverOkDigest(moiDomain(56, VAULT), purchase) })).toLowerCase() as Hex
    world.serverOks.push(serverOk)
    const fields = { kind: 'order', path: body.path, block: 1n, deadline: purchase.deadline, amountIn: AMOUNT_IN, minStockOut: FLOOR, stockOut: STOCK_OUT, routeHash: purchase.route, termsHash: purchase.terms, serverOk }
    const buy = { payer: PAYER, amountIn: AMOUNT_IN, minStockOut: FLOOR, deadline: purchase.deadline }
    const order =
      body.path === 'allowance'
        ? {
            ...fields,
            calls: [
              { to: BSC_USD, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [VAULT, AMOUNT_IN] }), value: 0n },
              { to: VAULT, data: encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: 'buyAndGift', args: [terms, note, body.keyProof as Hex, buy, ROUTE, '0x', serverOk] }), value: 0n },
            ],
            gas: { estimate: 800_000n, limit: 1_040_000n, used: 700_000n, approveUsed: 46_000n },
          }
        : { ...fields, typedData: permit2BuyTypedData(VAULT, purchase, 77n), nonce: 77n, permit2Allowance: { needed: AMOUNT_IN, current: world.permit2Allowance } }
    return json(200, world.tamper === null ? order : world.tamper(JSON.parse(JSON.stringify(order, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)))))
  }
  if (path === '/api/bnb/buy-relay') {
    if (world.relayAnswer !== null) return world.relayAnswer()
    const claimKey = getAddress(String((body.terms as Record<string, unknown>).claimKey))
    world.landed.set(RELAY_TX, claimKey)
    return json(200, { kind: 'sent', hash: RELAY_TX, blockNumber: 2n, bought: { giftId: 7n, amountIn: AMOUNT_IN, received: STOCK_OUT }, reused: false })
  }
  return json(404, { kind: 'refused', code: 'bad_request' })
}

const chain = (): BnbBuyChain => ({
  chainTime: async () => {
    world.trace.push('chainTime')
    return world.time
  },
  nextGiftId: async () => 7n,
  keyUsed: async () => false,
  getGift: async () => null,
  bscUsdBalance: async () => world.usdt,
  bnbBalance: async () => world.bnb,
  permit2Allowance: async () => world.permit2Allowance,
  freshPermit2Nonce: async () => 4_242n,
  mined: async () => ({ status: 'success' }),
  readBack: async (hash, expect) =>
    world.landed.get(hash) === expect.claimKey && expect.payer === PAYER ? { kind: 'found', giftId: 7n, amountIn: expect.amountIn, received: STOCK_OUT, perSlot: STOCK_OUT } : { kind: 'unknown' },
  recovery: { keyUsed: async () => false, nextGiftId: async () => 7n, giftAt: async () => null },
})

type WalletPlan = Readonly<{ batch?: 'supported' | 'unsupported'; batchFault?: () => unknown; permitFault?: unknown }>

function wallet(plan: WalletPlan = {}): BnbBuyWallet {
  const account = privateKeyToAccount(PAYER_KEY)
  const prompt = (what: string) => {
    world.trace.push(`prompt:${what}`)
    world.firstPrompt ??= { what, making: listMaking() }
  }
  return {
    address: PAYER,
    batch:
      plan.batch === undefined
        ? null
        : {
            capabilities: async () => ({ '0x38': { atomic: { status: plan.batch } } }),
            sendCalls: async (calls) => {
              prompt('batch')
              world.batchCalls.push(calls)
              if (plan.batchFault !== undefined) throw plan.batchFault()
              const decoded = decodeFunctionData({ abi: bStockGiftVaultAbi, data: calls[1]?.data ?? '0x' })
              world.landed.set(BATCH_TX, getAddress((decoded.args[0] as GiftTerms).claimKey))
              return { id: 'batch-1' }
            },
            callsStatus: async () => ({ status: 200, chainId: '0x38', atomic: true, receipts: [{ transactionHash: BATCH_TX }] }),
          },
    signTypedData: async (typedData) => {
      prompt(`sign:${typedData.primaryType}`)
      if (typedData.primaryType === 'PermitWitnessTransferFrom' && plan.permitFault !== undefined) throw plan.permitFault
      const signature = await account.signTypedData(typedData as Parameters<typeof account.signTypedData>[0])
      world.signatures.push(signature.toLowerCase() as Hex)
      return signature
    },
    sendTransaction: async (tx) => {
      prompt(`tx:${tx.data.slice(0, 10)}`)
      world.sent.push(tx)
      const hash = keccak256(toHex(`tx-${world.sent.length}`))
      if (getAddress(tx.to) === BSC_USD) {
        const { args } = decodeFunctionData({ abi: erc20Abi, data: tx.data })
        if (getAddress(String(args[0])) === getAddress(PERMIT2)) world.permit2Allowance = args[1] as bigint
      } else {
        const decoded = decodeFunctionData({ abi: bStockGiftVaultAbi, data: tx.data })
        world.landed.set(hash, getAddress((decoded.args[0] as GiftTerms).claimKey))
      }
      return hash
    },
  }
}

const ports = (w: BnbBuyWallet): BnbBuyPorts => ({
  wallet: w,
  chain: chain(),
  server: bnbBuyServer,
  store: {
    ...bnbBuyStore,
    keep: (making) => {
      world.trace.push('keep')
      return bnbBuyStore.keep(making)
    },
  },
  origin: ORIGIN,
  newKey: () => CLAIM_KEY,
  sleep: async () => undefined,
  approver: APPROVER.address,
})

const run = (w: BnbBuyWallet, input: BnbBuyInput = INPUT) => runBnbBuy(input, ports(w), (event) => world.events.push(event))
const firstIndex = (prefix: string) => world.trace.findIndex((entry) => entry.startsWith(prefix))
const quotes = () => world.posted.filter((post) => post.path === '/api/bnb/buy-quote')
const relays = () => world.posted.filter((post) => post.path === '/api/bnb/buy-relay')

beforeEach(() => {
  world = {
    time: NOW,
    usdt: 5n * AMOUNT_IN,
    bnb: 10n ** 15n,
    permit2Allowance: 0n,
    challengeAhead: 300n,
    challengeLag: 0n,
    trace: [],
    posted: [],
    serverOks: [],
    signatures: [],
    sent: [],
    batchCalls: [],
    landed: new Map(),
    writes: [],
    events: [],
    firstPrompt: null,
    tamper: null,
    relayAnswer: null,
  }
  vi.stubGlobal('localStorage', storage(world.writes))
  vi.stubGlobal('fetch', vi.fn(serve))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('runBnbBuy', () => {
  it('the key is saved before the first wallet prompt', async () => {
    const outcome = await run(wallet())
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n })
    expect(firstIndex('keep')).toBeGreaterThanOrEqual(0)
    expect(firstIndex('keep')).toBeLessThan(firstIndex('prompt:'))
    expect(world.firstPrompt?.making.map((m) => m.claimKey)).toEqual([CLAIM_KEY])
    expect(world.firstPrompt?.making[0]?.landsBefore).toBe(Number(NOW) + 900)
  })

  it('the Permit2 approval is exactly the gift\'s amount', async () => {
    await run(wallet())
    expect(world.sent).toHaveLength(1)
    expect(getAddress(world.sent[0]?.to ?? '0x')).toBe(BSC_USD)
    expect(world.sent[0]?.data).toBe(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [getAddress(PERMIT2), AMOUNT_IN] }))
    expect(world.permit2Allowance).toBe(AMOUNT_IN)
  })

  it('the Permit2 approval happens before the challenge', async () => {
    const outcome = await run(wallet())
    expect(outcome.kind).toBe('sent')
    expect(firstIndex('prompt:tx:0x095ea7b3')).toBeGreaterThanOrEqual(0)
    expect(firstIndex('prompt:tx:0x095ea7b3')).toBeLessThan(firstIndex('post:/api/bnb/buy-challenge'))
    expect(world.events[0]).toEqual({ kind: 'path', path: 'permit2', rows: ['allow_permit2', 'prove', 'price', 'sign_payment', 'relay', 'read'] })
  })

  it('no approval when the allowance already covers the gift', async () => {
    world.permit2Allowance = AMOUNT_IN
    const outcome = await run(wallet())
    expect(outcome.kind).toBe('sent')
    expect(world.sent).toEqual([])
    expect(world.events[0]).toEqual({ kind: 'path', path: 'permit2', rows: ['prove', 'price', 'sign_payment', 'relay', 'read'] })
  })

  it('chain time is read again after the challenge', async () => {
    // The challenge runs 400 s past the chain time read before it, which the check refuses (more than 360 s); the
    // server took 100 s to answer, so only a fresh reading lets the proof through.
    world.challengeAhead = 400n
    world.challengeLag = 100n
    world.permit2Allowance = AMOUNT_IN
    const outcome = await run(wallet())
    expect(outcome.kind).toBe('sent')
    const challenge = firstIndex('post:/api/bnb/buy-challenge')
    const reread = world.trace.indexOf('chainTime', challenge)
    expect(reread).toBeGreaterThan(challenge)
    expect(reread).toBeLessThan(firstIndex('prompt:sign:PayerProof'))
  })

  it('a batching wallet takes the allowance path', async () => {
    const outcome = await run(wallet({ batch: 'supported' }))
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n, received: STOCK_OUT })
    expect(quotes().map((post) => post.body.path)).toEqual(['allowance'])
    expect(world.batchCalls).toHaveLength(1)
    expect(world.sent).toEqual([])
    expect(world.events[0]).toEqual({ kind: 'path', path: 'allowance', rows: ['prove', 'price', 'together', 'read'] })
    // A wallet that says it cannot batch atomically, or one the page never offers a batch, pays by Permit2.
    world.permit2Allowance = AMOUNT_IN
    world.posted = []
    await run(wallet({ batch: 'unsupported' }))
    expect(quotes().map((post) => post.body.path)).toEqual(['permit2'])
  })

  it('no_batch with 120 s left reuses the same ServerOk on permit2', async () => {
    world.permit2Allowance = AMOUNT_IN
    const lagging = (left: bigint) => () => {
      world.time = NOW + 300n - left
      return Object.assign(new Error('wallet_sendCalls is not supported'), { code: 5700 })
    }
    const outcome = await run(wallet({ batch: 'supported', batchFault: lagging(120n) }))
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n })
    expect(quotes()).toHaveLength(1)
    expect(relays()[0]?.body).toMatchObject({ serverOk: world.serverOks[0], permitNonce: '4242', buy: { deadline: String(NOW + 300n) } })
    expect(world.trace.filter((entry) => entry === 'prompt:sign:PayerProof')).toHaveLength(1)

    // One second less and the run takes a fresh proof and quote on the Permit2 path instead.
    world.posted = []
    world.serverOks = []
    world.time = NOW
    const fresh = await run(wallet({ batch: 'supported', batchFault: lagging(119n) }))
    expect(fresh.kind).toBe('sent')
    expect(quotes().map((post) => post.body.path)).toEqual(['allowance', 'permit2'])
    expect(relays()[0]?.body.serverOk).toBe(world.serverOks[1])
  })

  it('the route bytes never leave the server on permit2', async () => {
    const bytes = ROUTE.slice(10)
    world.permit2Allowance = AMOUNT_IN
    await run(wallet())
    expect(relays()).toHaveLength(1)
    expect(relays()[0]?.body.routeHash).toBe(keccak256(ROUTE))
    for (const post of world.posted) expect(post.text.includes(bytes)).toBe(false)
    // After a batch the wallet could not send, the bytes the allowance reply carried are not posted back either.
    world.posted = []
    await run(wallet({ batch: 'supported', batchFault: () => Object.assign(new Error('no'), { code: -32601 }) }))
    expect(relays()).toHaveLength(1)
    for (const post of world.posted) expect(post.text.includes(bytes)).toBe(false)
  })

  it('a quote that fails the page check never reaches the wallet', async () => {
    world.permit2Allowance = AMOUNT_IN
    world.tamper = (order) => ({ ...order, minStockOut: String(FLOOR - 1n) })
    const outcome = await run(wallet())
    expect(outcome).toEqual({ kind: 'stopped', reason: 'order_mismatch', code: 'loose_floor', keySaved: false })
    expect(world.trace.filter((entry) => entry.startsWith('prompt:'))).toEqual(['prompt:sign:PayerProof'])
    expect(listMaking()).toEqual([])
    // The same for a batch whose approval asks for more than the gift.
    world.trace = []
    world.tamper = (order) => {
      const calls = order.calls as { data: Hex }[]
      return { ...order, calls: [{ ...calls[0], data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [VAULT, AMOUNT_IN * 2n] }) }, calls[1]] }
    }
    expect(await run(wallet({ batch: 'supported' }))).toMatchObject({ kind: 'stopped', reason: 'order_mismatch', code: 'wrong_approve' })
    expect(world.batchCalls).toEqual([])
  })

  it('after the relay POST the key is kept until landsBefore', async () => {
    world.permit2Allowance = AMOUNT_IN
    world.relayAnswer = () => json(503, { kind: 'refused', code: 'relayer_busy' })
    expect(await run(wallet())).toEqual({ kind: 'stopped', reason: 'relay_refused', code: 'relayer_busy', keySaved: true })
    expect(listMaking()).toMatchObject([{ claimKey: CLAIM_KEY, landsBefore: Number(NOW + 300n), batch: true }])
    world.relayAnswer = () => {
      throw new TypeError('Failed to fetch')
    }
    expect(await run(wallet())).toMatchObject({ kind: 'stopped', reason: 'lost_touch', keySaved: true })
    expect(listMaking()).toHaveLength(1)
  })

  it('the payment signature and ServerOk are never written to storage', async () => {
    await run(wallet())
    await run(wallet({ batch: 'supported' }))
    expect(world.signatures.length).toBeGreaterThanOrEqual(3)
    expect(world.serverOks).toHaveLength(2)
    expect(world.writes.length).toBeGreaterThan(0)
    const secrets = [...world.signatures, ...world.serverOks].map((hex) => hex.slice(2, 66))
    for (const write of world.writes.map((text) => text.toLowerCase())) {
      for (const secret of secrets) expect(write.includes(secret)).toBe(false)
      expect(write).not.toContain('session')
    }
  })

  it('a throw on the way ends the run as unexpected and keeps the saved key', async () => {
    world.permit2Allowance = AMOUNT_IN
    const outcome = await runBnbBuy(INPUT, ports(wallet()), (event) => {
      if (event.kind === 'row' && event.row === 'sign_payment') throw new Error('The page broke.')
    })
    expect(outcome).toEqual({ kind: 'stopped', reason: 'unexpected', keySaved: true })
    expect(listMaking().map((making) => making.claimKey)).toEqual([CLAIM_KEY])
  })

  it('SPYB and QQQB are never priced', async () => {
    for (const token of [SPYB, QQQB]) {
      expect(await bnbCheck({ token, dollars: 1_000_000n, people: 1 }, ports(wallet()))).toEqual({ kind: 'refused', code: 'price:bad_token' })
      expect(await run(wallet(), { ...INPUT, token })).toEqual({ kind: 'stopped', reason: 'not_offered', keySaved: false })
    }
    expect(world.posted).toEqual([])
    expect(world.trace.filter((entry) => entry.startsWith('prompt:') || entry === 'keep')).toEqual([])
  })
})

describe('bnbCheck', () => {
  it('the automatic check opens no wallet', async () => {
    const touched: string[] = []
    const watched = new Proxy(wallet({ batch: 'supported' }), {
      get(target, name) {
        touched.push(String(name))
        return Reflect.get(target, name)
      },
    })
    const priced = await bnbCheck({ token: NVDAB, dollars: 2_000_000n, people: 2 }, ports(watched))
    expect(priced).toEqual({ kind: 'priced', block: 1n, amountIn: 2n * AMOUNT_IN, stockOut: STOCK_OUT, minStockOut: FLOOR, perSlotAtLeast: FLOOR / 2n })
    expect(touched).toEqual([])
    expect(world.posted.map((post) => post.path)).toEqual(['/api/bnb/buy-price'])
    expect(world.posted[0]?.body).toEqual({ chainId: 56, vault: VAULT, token: NVDAB, slots: 2, amountIn: (2n * AMOUNT_IN).toString() })
  })
})
