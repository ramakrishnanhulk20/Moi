// Not covered here: Binance's live API and live chain state. Binance's answers are replayed from
// test/fixtures/escrow-routes (captured 30 November 2026 with the feed reading taken at the same moment; no key or
// signature header was recorded), and two fake nodes answer the BNB block and multipliers and the Base feed reads.
// A separate live run, not part of this suite, runs quoteVaultBuy live and simulates each route through the
// deployed vault.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, getAddress, keccak256, numberToHex, parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import { base, bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { quoteVaultBuy, readBnbSecondPrice, type RouteQuoteDeps, type VaultBuyRequest, type VaultBuyResult } from '../src/escrow/routeQuote.ts'
import { Web3ApiError, type ApiPath, type Web3Api } from '../src/web3api.ts'

const FIXTURES = new URL('./fixtures/escrow-routes/', import.meta.url)
const VAULT = getAddress('0x550B6Daa1559D044440dCb64403047698B7fDB37')
const OLD_VAULT = getAddress('0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C')
const PAYER = getAddress('0x2222222222222222222222222222222222222222')
const STRANGER = getAddress('0x1111111111111111111111111111111111111111')
const SPYB = getAddress('0x7138b48df7D98D7e3cc221BfE7192D0a178182D8')
const QQQB = getAddress('0x205812CdBed920aFf76C6580abD681a46D11efc7')
const BSC_USD = getAddress('0x55d398326f99059fF775485246999027B3197955')
const SEQUENCER = getAddress('0xBCF85224fc0756B9Fa45aA7892530B47e10b6433')
const WAD = 10n ** 18n
const HOUR = 3_600n

type Swap = {
  executionMode: string
  rfq?: unknown
  routerResult: { fromTokenAmount: string; toTokenAmount: string; toToken: { tokenContractAddress: string } }
  tx: { from: string; to: string; data: Hex; value: string; minReceiveAmount: string }
}
type Fixture = {
  symbol: string
  token: Address
  amountIn: string
  block: { number: string; timestamp: string }
  quote: { executionMode: string; fromTokenAmount: string; toTokenAmount: string }[]
  swap: Swap
  secondPrice: {
    feed: Address
    answer: string
    updatedAt: string
    baseToken: Address
    baseMultiplier: string
    bnbMultiplier: string
    baseBlock: { number: string; timestamp: string }
  }
}

const fixtures: Fixture[] = readdirSync(fileURLToPath(FIXTURES))
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((name) => JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8')) as Fixture)
const fixture = (symbol: string, dollars = 1n) => {
  const found = fixtures.find((f) => f.symbol === symbol && BigInt(f.amountIn) === dollars * WAD)
  if (found === undefined) throw new Error(`no fixture for ${symbol} at $${dollars}`)
  return structuredClone(found)
}

const readAbi = parseAbi([
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
  'function decimals() view returns (uint8)',
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
])

type Answer = unknown | Error
type Calls = { path: ApiPath; params: Record<string, string> }[]

function fakeApi(f: Fixture, more: Partial<{ quote: (wallet: string) => Answer; swap: (wallet: string) => Answer }> = {}) {
  const calls: Calls = []
  const api: Web3Api = {
    async get(path, params) {
      calls.push({ path, params })
      const wallet = params.userWalletAddress ?? ''
      const answer = path === '/api/v1/dex/aggregator/quote' ? (more.quote ?? (() => f.quote))(wallet) : (more.swap ?? (() => f.swap))(wallet)
      if (answer instanceof Error) throw answer
      return structuredClone(answer)
    },
    async post() {
      throw new Error('unexpected post')
    },
  }
  return { api, calls }
}

type Bnb = { chainId: number; timestamp: bigint; ui: bigint; next: bigint; effectiveAt: bigint; down: boolean }
type Feed = {
  chainId: number
  answer: bigint
  updatedAt: bigint
  feedDecimals: number
  sequencer: bigint
  sequencerStartedAt: bigint
  baseUi: bigint
  baseNext: bigint
  baseEffectiveAt: bigint
  down: boolean
}

function node(chain: typeof bsc | typeof base, chainId: () => number, block: () => { number: bigint; timestamp: bigint }, call: (to: Address, name: string) => unknown, down: () => boolean) {
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        if (down()) throw new Error('node is down')
        if (method === 'eth_chainId') return numberToHex(chainId())
        if (method === 'eth_getBlockByNumber') {
          const { number, timestamp } = block()
          return { number: numberToHex(number), timestamp: numberToHex(timestamp), hash: `0x${'dd'.repeat(32)}`, transactions: [] }
        }
        if (method === 'eth_call') {
          const [tx] = params as [{ to: string; data: Hex }]
          const { functionName } = decodeFunctionData({ abi: readAbi, data: tx.data })
          return encodeFunctionResult({ abi: readAbi, functionName, result: call(getAddress(tx.to), functionName) as never })
        }
        throw new Error(`unexpected ${method}`)
      },
    },
    { retryCount: 0 },
  )
  return createPublicClient({ chain, transport }) as PublicClient
}

function deps(f: Fixture, more: Partial<{ bnb: Partial<Bnb>; feed: Partial<Feed>; api: ReturnType<typeof fakeApi> }> = {}) {
  const sp = f.secondPrice
  const bnb: Bnb = { chainId: 56, timestamp: BigInt(f.block.timestamp), ui: BigInt(sp.bnbMultiplier), next: BigInt(sp.bnbMultiplier), effectiveAt: 0n, down: false, ...more.bnb }
  const feed: Feed = {
    chainId: 8453,
    answer: BigInt(sp.answer),
    updatedAt: BigInt(sp.updatedAt),
    feedDecimals: 8,
    sequencer: 0n,
    sequencerStartedAt: 1_700_000_000n,
    baseUi: BigInt(sp.baseMultiplier),
    baseNext: BigInt(sp.baseMultiplier),
    baseEffectiveAt: 0n,
    down: false,
    ...more.feed,
  }
  const client = node(
    bsc,
    () => bnb.chainId,
    () => ({ number: BigInt(f.block.number), timestamp: bnb.timestamp }),
    (to, name) => {
      if (to !== getAddress(f.token)) throw new Error(`unexpected BNB call to ${to}`)
      return { uiMultiplier: bnb.ui, newUIMultiplier: bnb.next, effectiveAt: bnb.effectiveAt, decimals: 18 }[name]
    },
    () => bnb.down,
  )
  const feedClient = node(
    base,
    () => feed.chainId,
    () => ({ number: BigInt(sp.baseBlock.number), timestamp: BigInt(sp.baseBlock.timestamp) }),
    (to, name) => {
      if (to === getAddress(sp.feed)) return name === 'decimals' ? feed.feedDecimals : [1n, feed.answer, feed.updatedAt, feed.updatedAt, 1n]
      if (to === SEQUENCER) return [1n, feed.sequencer, feed.sequencerStartedAt, feed.sequencerStartedAt, 1n]
      if (to === getAddress(sp.baseToken)) return { uiMultiplier: feed.baseUi, newUIMultiplier: feed.baseNext, effectiveAt: feed.baseEffectiveAt }[name]
      throw new Error(`unexpected Base call to ${to}`)
    },
    () => feed.down,
  )
  const api = more.api ?? fakeApi(f)
  const built: RouteQuoteDeps = { api: api.api, client, feedClient }
  return { deps: built, calls: api.calls }
}

const request = (f: Fixture, more: Partial<VaultBuyRequest> = {}): VaultBuyRequest => ({ token: f.token, amountIn: BigInt(f.amountIn), payer: PAYER, vault: VAULT, ...more })
const codeOf = (result: VaultBuyResult) => (result.kind === 'refused' ? `${result.code}${result.detail === null ? '' : `:${result.detail}`}` : 'quoted')

describe('quoteVaultBuy on the captured answers', () => {
  it('quotes each of the seven stocks at $1 and NVDAB at $10 for the vault itself', async () => {
    expect(fixtures.map((f) => `${f.symbol}-${BigInt(f.amountIn) / WAD}`)).toEqual(['AAPLB-1', 'AMZNB-1', 'GOOGLB-1', 'METAB-1', 'MSFTB-1', 'NVDAB-1', 'NVDAB-10', 'TSLAB-1'])
    for (const f of fixtures) {
      const { deps: d, calls } = deps(f)
      const result = await quoteVaultBuy(request(f), d)
      expect(codeOf(result), f.symbol).toBe('quoted')
      if (result.kind !== 'quoted') continue
      const q = result.quote
      const stockOut = BigInt(f.swap.routerResult.toTokenAmount)
      const sp = f.secondPrice
      expect(q.builtFor).toBe('vault')
      expect(q.vaultRefusal).toBeNull()
      expect(calls.map((c) => c.params.userWalletAddress)).toEqual([VAULT, VAULT])
      expect(calls[1]?.params.slippagePercent).toBe('1')
      expect(q.routerCallData).toBe(f.swap.tx.data.toLowerCase())
      expect(q.routeHash).toBe(keccak256(f.swap.tx.data))
      expect(q.stockOut).toBe(stockOut)
      expect(q.minStockOut).toBe((stockOut * 99n + 99n) / 100n)
      expect(q.serverOkDeadline).toBe(BigInt(f.block.timestamp) + 300n)
      expect(q.routeDeadline >= q.serverOkDeadline).toBe(true)
      expect(q.priceBasis.quote).toEqual({ provider: 'binance', token: getAddress(f.token), amountIn: BigInt(f.amountIn), route: keccak256(f.swap.tx.data), stockOut })
      expect(q.priceBasis.secondPrice).toEqual({
        kind: 'price',
        provider: 'chainlink',
        token: getAddress(f.token),
        usd8PerToken: (BigInt(sp.answer) * BigInt(sp.bnbMultiplier)) / BigInt(sp.baseMultiplier),
        tokenDecimals: 18,
        updatedAt: BigInt(sp.updatedAt),
      })
      expect(q.priceBasis.gapBps <= 500n).toBe(true)
    }
  })

  it('asks for the payer only when Binance refuses the vault address, and keeps what Binance said', async () => {
    const f = fixture('NVDAB')
    const refusal = new Web3ApiError('/api/v1/dex/aggregator/quote', 200, '40001', 'userWalletAddress must be a wallet')
    const api = fakeApi(f, {
      quote: (wallet) => (wallet === VAULT ? refusal : f.quote),
      swap: (wallet) => ({ ...f.swap, tx: { ...f.swap.tx, from: wallet } }),
    })
    const result = await quoteVaultBuy(request(f), deps(f, { api }).deps)
    expect(codeOf(result)).toBe('quoted')
    if (result.kind === 'quoted') {
      expect(result.quote.builtFor).toBe('payer')
      expect(result.quote.vaultRefusal).toEqual({ httpStatus: 200, code: '40001', message: 'userWalletAddress must be a wallet' })
    }
    expect(api.calls.map((c) => c.params.userWalletAddress)).toEqual([VAULT, PAYER, PAYER])

    const both = fakeApi(f, { quote: () => refusal })
    const refused = await quoteVaultBuy(request(f), deps(f, { api: both }).deps)
    expect(codeOf(refused)).toBe('upstream_unavailable:/api/v1/dex/aggregator/quote')
    if (refused.kind === 'refused') expect(refused.vaultRefusal?.code).toBe('40001')
  })

  it('does not ask for another address when Binance is down', async () => {
    const f = fixture('NVDAB')
    const api = fakeApi(f, { quote: () => new Web3ApiError('/api/v1/dex/aggregator/quote', 0, null, 'timed out after 10000 ms') })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api }).deps))).toBe('upstream_unavailable:/api/v1/dex/aggregator/quote')
    expect(api.calls).toHaveLength(1)
    const gateway = fakeApi(f, { swap: () => new Web3ApiError('/api/v1/dex/aggregator/swap', 502, null, 'bad gateway') })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api: gateway }).deps))).toBe('upstream_unavailable:/api/v1/dex/aggregator/swap')
    expect(gateway.calls).toHaveLength(2)
  })

  it('refuses an RFQ or later-settled route wherever Binance marks it', async () => {
    const f = fixture('TSLAB')
    const rfqQuote = fakeApi(f, { quote: () => [{ ...f.quote[0], executionMode: 'RFQ' }] })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api: rfqQuote }).deps))).toBe('rfq_route:quote')
    expect(rfqQuote.calls).toHaveLength(1)
    const rfqSwap = fakeApi(f, { swap: () => ({ ...f.swap, executionMode: 'RFQ' }) })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api: rfqSwap }).deps))).toBe('rfq_route:swap')
    const rfqField = fakeApi(f, { swap: () => ({ ...f.swap, rfq: { typedDataToSign: {} } }) })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api: rfqField }).deps))).toBe('rfq_route:swap')
    const unknownMode = fakeApi(f, { quote: () => [{ ...f.quote[0], executionMode: 'FLASH' }] })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api: unknownMode }).deps))).toBe('quote_refused:quote_mode')
  })

  it('refuses a route not sent to the pinned trading contract or not calling its one function', async () => {
    const f = fixture('AAPLB')
    const elsewhere = fakeApi(f, { swap: () => ({ ...f.swap, tx: { ...f.swap.tx, to: STRANGER } }) })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api: elsewhere }).deps))).toBe('quote_refused:not_trading_contract')
    const otherFunction = fakeApi(f, { swap: () => ({ ...f.swap, tx: { ...f.swap.tx, data: `0x12345678${f.swap.tx.data.slice(10)}` } }) })
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api: otherFunction }).deps))).toBe('route_refused:wrong_selector')
  })

  it('refuses an answer that disagrees with the request or with its own bytes', async () => {
    const f = fixture('MSFTB')
    const swap = (more: Partial<Swap['tx']>, result: Partial<Swap['routerResult']> = {}) =>
      fakeApi(f, { swap: () => ({ ...f.swap, routerResult: { ...f.swap.routerResult, ...result }, tx: { ...f.swap.tx, ...more } }) })
    const cases: [ReturnType<typeof fakeApi>, string][] = [
      [fakeApi(f, { quote: () => [{ ...f.quote[0], fromTokenAmount: '1' }] }), 'quote_refused:quote_terms'],
      [fakeApi(f, { quote: () => [{ ...f.quote[0], toToken: { tokenContractAddress: SPYB } }] }), 'quote_refused:quote_tokens'],
      [fakeApi(f, { quote: () => ({ routes: 'none' }) }), 'quote_refused:quote_shape'],
      [swap({ from: PAYER }), 'quote_refused:swap_wallet'],
      [swap({ value: '1' }), 'quote_refused:swap_value'],
      [swap({ minReceiveAmount: '1' }), 'quote_refused:bytes_disagree'],
      [swap({}, { toTokenAmount: '1' }), 'quote_refused:bytes_disagree'],
      [swap({}, { toToken: { tokenContractAddress: SPYB } }), 'quote_refused:swap_tokens'],
      [fakeApi(f, { swap: () => ({ ...f.swap, tx: null }) }), 'quote_refused:swap_mode'],
    ]
    for (const [api, code] of cases) expect(codeOf(await quoteVaultBuy(request(f), deps(f, { api }).deps)), code).toBe(code)
  })

  it('refuses SPYB, QQQB, any other token, any other vault and a bad amount or payer before asking anyone', async () => {
    const f = fixture('NVDAB')
    const cases: [Partial<VaultBuyRequest>, string][] = [
      [{ token: SPYB }, 'no_independent_price'],
      [{ token: QQQB }, 'no_independent_price'],
      [{ token: BSC_USD }, 'bad_token'],
      [{ token: 'NVDAB' }, 'bad_token'],
      [{ vault: OLD_VAULT }, 'unknown_vault'],
      [{ vault: STRANGER }, 'unknown_vault'],
      [{ amountIn: 0n }, 'bad_amount'],
      [{ amountIn: 1_000n * WAD + 1n }, 'bad_amount'],
      [{ payer: VAULT }, 'bad_payer'],
      [{ payer: '0x0000000000000000000000000000000000000000' }, 'bad_payer'],
      [{ payer: 'nobody' }, 'bad_payer'],
    ]
    for (const [more, code] of cases) {
      const { deps: d, calls } = deps(f)
      expect(codeOf(await quoteVaultBuy(request(f, more), d)), code).toBe(code)
      expect(calls).toHaveLength(0)
    }
    expect(codeOf(await quoteVaultBuy(null as unknown as VaultBuyRequest, deps(f).deps))).toBe('bad_request')
  })

  it('refuses a route that ends before the ServerOk deadline', async () => {
    const f = fixture('METAB')
    const later = BigInt(f.block.timestamp) + 400n
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { bnb: { timestamp: later } }).deps))).toBe('route_refused:deadline_too_early')
  })
})

describe('the second price', () => {
  it('applies both tokens multipliers to the Chainlink answer', async () => {
    const f = fixture('NVDAB')
    const { client, feedClient } = deps(f, { bnb: { ui: 12n * WAD / 10n, next: 12n * WAD / 10n }, feed: { answer: 15_000_000_000n, baseUi: 15n * WAD / 10n, baseNext: 15n * WAD / 10n } }).deps
    const block = { number: BigInt(f.block.number), timestamp: BigInt(f.block.timestamp) }
    expect(await readBnbSecondPrice({ client, feedClient }, getAddress(f.token), block)).toMatchObject({ kind: 'price', usd8PerToken: 12_000_000_000n })
    expect(await readBnbSecondPrice({ client, feedClient }, SPYB, block)).toEqual({ kind: 'none', detail: 'no_source' })
  })

  it('refuses a Binance price the second source does not back, and a second source it cannot trust', async () => {
    const f = fixture('GOOGLB')
    const answer = BigInt(f.secondPrice.answer)
    const deadline = BigInt(f.block.timestamp) + 300n
    const ui = BigInt(f.secondPrice.baseMultiplier)
    const cases: [Partial<{ bnb: Partial<Bnb>; feed: Partial<Feed> }>, string][] = [
      [{ feed: { answer: (answer * 106n) / 100n } }, 'price_off'],
      [{ feed: { answer: (answer * 94n) / 100n } }, 'price_off'],
      [{ feed: { updatedAt: deadline - 96n * HOUR - 1n } }, 'second_price_stale'],
      [{ feed: { updatedAt: BigInt(f.block.timestamp) + 1n } }, 'second_price_unavailable:future'],
      [{ feed: { answer: 0n } }, 'second_price_unavailable:nonpositive'],
      [{ feed: { feedDecimals: 18 } }, 'second_price_unavailable:feed_decimals'],
      [{ feed: { sequencer: 1n } }, 'second_price_unavailable:sequencer_down'],
      [{ feed: { sequencerStartedAt: BigInt(f.secondPrice.baseBlock.timestamp) - HOUR } }, 'second_price_unavailable:sequencer_grace'],
      [{ feed: { baseNext: ui + 1n, baseEffectiveAt: BigInt(f.secondPrice.baseBlock.timestamp) + HOUR } }, 'second_price_unavailable:base_multiplier_change'],
      [{ bnb: { next: BigInt(f.secondPrice.bnbMultiplier) + 1n, effectiveAt: BigInt(f.block.timestamp) + HOUR } }, 'second_price_unavailable:bnb_multiplier_change'],
      [{ feed: { down: true } }, 'second_price_unavailable:read_failed'],
      [{ feed: { chainId: 1 } }, 'second_price_unavailable:read_failed'],
    ]
    for (const [more, code] of cases) expect(codeOf(await quoteVaultBuy(request(f), deps(f, more).deps)), code).toBe(code)
  })

  it('refuses a BNB node on another chain or one that does not answer', async () => {
    const f = fixture('AMZNB')
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { bnb: { chainId: 1 } }).deps))).toBe('wrong_chain')
    expect(codeOf(await quoteVaultBuy(request(f), deps(f, { bnb: { down: true } }).deps))).toBe('chain_unavailable:chain_id')
  })
})
