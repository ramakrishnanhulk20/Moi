// Proves gift pricing and the stock purchase against Base mainnet for all ten launch stocks. Every read is an
// eth_call and every purchase is an eth_simulateV1 run with a state override: nothing is signed or sent. The
// only setting it loads is BASE_MAINNET_RPC; no key is read. Per stock it shows the token's own transfer rules
// for the swap, the multiplier state, the price, the check a gift created at that block would get (the first block
// dated at or after the feed's answer, found by searching block timestamps, and the multiplier there), and per
// size the quote with each call's gas estimate, the limit
// set, the gas path (estimate or searched) and the final simulation at those limits; for two sizes it simulates the finished quote once more, as an
// independent run at the same limits. Every call handed over must end with Moi's Builder Code, read back with
// ox. It exits 0 only when every stock verifies, every token check and price read answers, every quote either
// succeeds or is refused for a stated market reason, every call carries the Builder Code, and every simulation
// is ok.
// Run: npm run prove:quote
import { randomBytes } from 'node:crypto'
import { formatUnits, getAddress, toHex, type Address } from 'viem'
import { BASE_MAINNET_CHAIN_ID, verifyStock } from '../src/aero.ts'
import { b20TokenAbi } from '../src/abi/b20.ts'
import { tokenAllows } from '../src/b20.ts'
import { BUILDER_CODE, carriesBuilderCode, DATA_SUFFIX } from '../src/builderCode.ts'
import { assertChainId, makePublicClient } from '../src/chain.ts'
import { loadMainnetReadEnv } from '../src/env.ts'
import {
  judgeGiftPrice,
  multiplierChanging,
  poolGapBps,
  readCreationPrice,
  readGiftPrice,
  readPriceInputs,
  type GiftPrice,
  type PriceInputs,
} from '../src/price.ts'
import { quoteBuy, simulateBuy, type QuoteResult } from '../src/quote.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'
import { readProjectEnv } from './project-env.ts'

const SIZES_USDC = [1_000_000n, 10_000_000n, 100_000_000n, 1_000_000_000n]
const SIMULATED_USDC = new Set([10_000_000n, 100_000_000n])
// The public RPC allows about 25 requests a second, counted per batch entry. A quote now makes about 27 (the
// pool checks, the token's rules, the price inputs, the pool price, the quote, two gas estimates and the final
// simulation), so a pause
// between steps keeps the run near ten a second.
const PAUSE_MS = 2_500
// Refusals that say something about the market or the issuer, not about this code or the RPC.
const MARKET_REFUSALS = new Set(['impact_too_high', 'partial_fill', 'bad_amount', 'token_refuses', 'multiplier_change'])

type Client = ReturnType<typeof makePublicClient>

let failures = 0
let quotesHandedOver = 0
let quotesSearched = 0
let callsSuffixed = 0
function fail(what: string): void {
  failures += 1
  console.log(`    FAIL: ${what}`)
}

const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS))
const dollars = (usd8: bigint) => `$${formatUnits(usd8, 8)}`
const usdc = (raw: bigint) => `$${formatUnits(raw, 6)}`
const shares = (raw: bigint, ticker: string) => `${formatUnits(raw, 8)} ${ticker} (${raw} raw)`
const wad = (value: bigint) => formatUnits(value, 18)
const freshAddress = (): Address => getAddress(toHex(randomBytes(20)))

function describePrice(price: GiftPrice): string {
  return price.kind === 'fresh' ? `fresh, ${price.basis}` : `refused: ${price.reason}`
}

const priceKey = (price: GiftPrice) => JSON.stringify(price, (_, v) => (typeof v === 'bigint' ? v.toString() : v))

async function proveTokenRules(client: Client, stock: Stock): Promise<void> {
  const receiver = freshAddress()
  try {
    const allowed = await tokenAllows(client, stock.token, { sender: stock.pool, executor: stock.pool, receiver })
    const verdict = allowed.ok ? 'ok' : `REFUSES ${allowed.failed.join(', ')}`
    console.log(`  token    ${verdict} (pool as sender and executor, fresh ${receiver} as receiver, transfer pause)`)
  } catch (error) {
    fail(`token checks: ${(error as Error).message}`)
  }
}

function describeMultiplier(inputs: PriceInputs): string {
  const scheduled =
    inputs.effectiveAt > inputs.blockTimestamp
      ? `scheduled: ${wad(inputs.newUIMultiplier)} at ${inputs.effectiveAt}`
      : inputs.effectiveAt === 0n
        ? 'nothing scheduled (effectiveAt 0)'
        : `not scheduled; last change took effect at ${inputs.effectiveAt}`
  const verdict = multiplierChanging(inputs) ? 'refused: multiplier_change' : 'no change pending'
  return `${wad(inputs.uiMultiplier)}, ${scheduled}, ${verdict}`
}

async function provePrice(client: Client, stock: Stock): Promise<void> {
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 })
  const verdict = await readGiftPrice(client, stock, blockNumber)
  let inputs
  try {
    inputs = await readPriceInputs(client, stock, blockNumber)
  } catch (error) {
    fail(`price inputs at block ${blockNumber}: ${(error as Error).message}`)
    return
  }
  console.log(`  multiplier ${describeMultiplier(inputs)} (block ${blockNumber})`)
  const age = inputs.blockTimestamp - inputs.updatedAt
  const gap = inputs.answer > 0n ? `${poolGapBps(inputs.poolMidUsd8, inputs.answer)} bps` : 'n/a'
  console.log(
    `  price    feed ${dollars(inputs.answer)}, age ${age} s, ${describePrice(verdict)}; ` +
      `pool mid ${dollars(inputs.poolMidUsd8)}, gap ${gap} (block ${blockNumber})`,
  )
  if (verdict.kind === 'refuse' && verdict.reason === 'upstream_error') fail('the price read failed')
  if (priceKey(judgeGiftPrice(inputs)) !== priceKey(verdict)) fail('readGiftPrice and the raw inputs disagree')
  if (verdict.kind !== 'fresh') return
  await pause()
  await proveCreationCheck(client, stock, blockNumber, inputs)
}

// The check a gift created at `blockNumber` would get: the block search on real block timestamps, then the
// multiplier where the answer was made. The found block and its parent are read again on their own.
async function proveCreationCheck(client: Client, stock: Stock, blockNumber: bigint, inputs: PriceInputs): Promise<void> {
  const creation = await readCreationPrice(client, stock, blockNumber)
  if (creation.feedBlock === undefined) {
    fail(`creation check gave no feed block: ${creation.kind === 'refuse' ? creation.reason : creation.kind}`)
    return
  }
  const feedBlock = creation.feedBlock
  const [found, parent, then] = await Promise.all([
    client.getBlock({ blockNumber: feedBlock }),
    client.getBlock({ blockNumber: feedBlock - 1n }),
    client.readContract({ address: stock.token, abi: b20TokenAbi, functionName: 'uiMultiplier', blockNumber: feedBlock - 1n }),
  ])
  console.log(
    `  creation answer dated ${inputs.updatedAt}; first block at or after it ${feedBlock} (dated ${found.timestamp}, ` +
      `parent dated ${parent.timestamp}); multiplier then ${wad(then)}, at block ${blockNumber} ${wad(inputs.uiMultiplier)}: ` +
      `${creation.kind === 'fresh' ? 'priced' : `refused: ${creation.reason}`}`,
  )
  if (found.timestamp < inputs.updatedAt || parent.timestamp >= inputs.updatedAt) fail('the search did not find the first block at or after the answer')
  if ((creation.kind === 'fresh') !== (then === inputs.uiMultiplier)) fail('the creation check and the multiplier reads disagree')
}

async function proveQuote(client: Client, stock: Stock, usdcIn: bigint): Promise<void> {
  const buyer = freshAddress()
  // The refusal itself carries only a fixed code; the router's or the RPC's words arrive in the log line.
  let logged = ''
  const result: QuoteResult = await quoteBuy(client, { stock, usdcIn, buyer, recipient: buyer }, (line) => {
    logged = line.detail
  })
  const label = usdc(usdcIn).padEnd(10)
  if (result.kind === 'refuse') {
    const why =
      result.reason === 'token_refuses'
        ? ` (${result.failed.join(', ')})`
        : logged !== ''
          ? ` (log: ${logged})`
          : ''
    console.log(`  ${label} refused: ${result.reason}${why}`)
    if (!MARKET_REFUSALS.has(result.reason)) fail(`quote refused ${result.reason}`)
    return
  }
  const [approve, swap] = result.calls
  const final = result.simulated
  quotesHandedOver += 1
  if (result.gasPath === 'searched') quotesSearched += 1
  console.log(
    `  ${label} out ${shares(result.amountOut, stock.ticker)}, min ${result.minOut}, ` +
      `impact ${result.priceImpactBps} bps (block ${result.blockNumber})`,
  )
  console.log(
    `             gas estimate approve ${result.gasEstimate.approve}, swap ${result.gasEstimate.swap}; ` +
      `limit set approve ${approve.gas}, swap ${swap.gas} (gas path ${result.gasPath}); ` +
      'final simulation on the quote block at those limits ok: ' +
      `spent ${usdc(final.usdcSpent)}, received ${final.stockReceived} raw, ` +
      `used approve ${final.gasUsed.approve}, swap ${final.gasUsed.swap}`,
  )
  const suffixed = result.calls.filter((call) => call.data.endsWith(DATA_SUFFIX.slice(2)) && carriesBuilderCode(call.data))
  callsSuffixed += suffixed.length
  console.log(`             Builder Code ${BUILDER_CODE} read back from ${suffixed.length} of ${result.calls.length} calls`)
  if (suffixed.length !== result.calls.length) fail('a call handed over does not end with the Builder Code')
  if (approve.gas < result.gasEstimate.approve || swap.gas < result.gasEstimate.swap) fail('a gas limit is below its estimate')
  if (final.usdcSpent !== usdcIn || final.stockReceived < result.minOut) fail('the final simulation was not ok')
  if (!SIMULATED_USDC.has(usdcIn)) return
  await pause()
  let why = ''
  const simulated = await simulateBuy(client, result, buyer, {
    log: (detail) => {
      why = detail
    },
  })
  if ('failure' in simulated) {
    console.log(`             again from fresh ${buyer}: ${simulated.failure} (log: ${why})`)
    fail(`simulation of ${usdc(usdcIn)} reverted`)
    return
  }
  console.log(
    `             again from fresh ${buyer} at the same limits: ${simulated.ok ? 'ok' : 'NOT OK'}, ` +
      `spent ${usdc(simulated.usdcSpent)}, received ${simulated.stockReceived} raw (min ${result.minOut}), ` +
      `used approve ${simulated.gasUsed.approve}, swap ${simulated.gasUsed.swap}`,
  )
  if (!simulated.ok) fail(`simulation of ${usdc(usdcIn)} was not ok`)
}

async function main(): Promise<void> {
  const env = loadMainnetReadEnv(readProjectEnv())
  const client = makePublicClient('base', env.BASE_MAINNET_RPC)
  await assertChainId(client, BASE_MAINNET_CHAIN_ID)
  const head = await client.getBlockNumber({ cacheTime: 0 })
  console.log(
    `Base mainnet (chain ${BASE_MAINNET_CHAIN_ID}) via ${new URL(env.BASE_MAINNET_RPC).host}, from block ${head}. ` +
      'Reads and simulations only: nothing is signed or sent.',
  )

  let verified = 0
  for (const stock of LAUNCH_STOCKS) {
    console.log(`\n${stock.ticker}  token ${stock.token}  pool ${stock.pool}  feed ${stock.feed}`)
    const verification = await verifyStock(client, stock)
    if (verification.ok) {
      verified += 1
      console.log('  verify   ok')
    } else {
      console.log(`  verify   FAILED: ${verification.failed.join(', ')}`)
      fail(`${stock.ticker} did not verify`)
      continue
    }
    await pause()
    await proveTokenRules(client, stock)
    await pause()
    await provePrice(client, stock)
    for (const usdcIn of SIZES_USDC) {
      await pause()
      await proveQuote(client, stock, usdcIn)
    }
  }

  console.log(
    `\n${verified} of ${LAUNCH_STOCKS.length} stocks verified; ${quotesHandedOver} quotes handed over, ` +
      `${quotesSearched} of them needed the gas search; ${callsSuffixed} of ${2 * quotesHandedOver} calls carry ` +
      `the Builder Code; ${failures} failure(s).`,
  )
  process.exitCode = failures === 0 ? 0 : 1
}

main().catch((error: unknown) => {
  console.error(`prove-quote-mainnet stopped: ${(error as Error).message}`)
  process.exitCode = 1
})
