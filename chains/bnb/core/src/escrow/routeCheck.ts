import {
  concat,
  decodeAbiParameters,
  encodeAbiParameters,
  getContractAddress,
  isHex,
  keccak256,
  maxUint256,
  maxUint64,
  numberToHex,
  zeroAddress,
  type AbiParameter,
  type Address,
  type Hex,
} from 'viem'
import { parseAddress } from '@moi/escrow/registry'
import { USDT } from '../chain.ts'

// The router call data a version 3 BNB vault hands Binance's trading contract in buyAndGift, checked from the bytes
// alone, so nothing Binance says about a route is taken on trust. The trading contract publishes no source, so the
// layout here is read from its live answers and from traced calls (docs/RD-BRIEF-VAULTS-BNB.md Q2): the trading
// contract pulls the input from its caller, hands the route to one inner router, and sends everything it receives
// back to its caller. Every field below has a stated meaning or a required value, the bytes must re-encode to
// exactly themselves, and anything else is refused. The vault still enforces its own limits on chain (exact
// approval, input restored, minimum received, other gifts untouched), so this check guards the purchase Moi signs,
// not the other gifts.

function pin(address: string): Address {
  const parsed = parseAddress(address)
  if (parsed === null) throw new Error(`${address} is not an address.`)
  return parsed
}

/** BStockGiftVault.TRADE_SELECTOR, the one trading contract function the vault will call. */
export const TRADE_SELECTOR: Hex = '0xad43f73d'
/** The router the trading contract hands every route to, in every route seen from October to 30 November 2026. */
export const INNER_ROUTER: Address = pin('0x3d90f66B534Dd8482b181e24655A9e8265316BE9')
export const INNER_SELECTOR: Hex = '0x47ee97ff'
/**
 * The trading contract's own fee recipient. The trading contract reverts "positiveSlippage recipient mismatch" for
 * any other (reference/vaults-bnb/q2-fee-sim-output.txt), so a change means its owner changed a setting and a person
 * should look before Moi signs again.
 */
export const FEE_RECIPIENT: Address = pin('0xd2a27f8FdbaAeC431D59046A8BCe4E5db665A271')

/**
 * Topaz CL's pool factory on BNB Chain, the fourth word of every Topaz CL hop. Proven on 30 November 2026: each Topaz
 * pool in a live route answers factory() with it, it answers getPool(token0, token1, tickSpacing) with that pool,
 * and each pool's address is the clone this factory deploys for the hop's tokens and spacing (PoolAddress.sol in the
 * Sourcify-verified source of TOPAZ_CL_POOL_IMPLEMENTATION; checked by separate live scripts, not part of the tests).
 */
export const TOPAZ_CL_FACTORY: Address = pin('0x73DC984D9490286E735548f61dfCCec67Af82ed9')
/** The CLPool code every Topaz pool clones: the factory's poolImplementation(), verified on Sourcify (solc 0.7.6). */
export const TOPAZ_CL_POOL_IMPLEMENTATION: Address = pin('0x18e68051d1b1fB44cb539cA4436F112D28577AF7')
// OpenZeppelin's Clones creation code around the implementation, as Clones.predictDeterministicAddress hashes it.
const CLONE_HEAD: Hex = '0x3d602d80600a3d3981f3363d3d373d3d3d363d73'
const CLONE_TAIL: Hex = '0x5af43d82803e903d91602b57fd5bf3'

/** The longest call data checked. Real routes run 1.6 to 3.2 KB; the cap bounds the decoding work. */
export const MAX_ROUTE_BYTES = 16_384
// Every route seen ends the inner call with these 64 zero bytes after its arguments. They are no field this check
// can name, so anything there is refused.
const TRAILER_BYTES = 64
const MAX_BATCHES = 8
const MAX_HOPS = 4
const MAX_VENUES_PER_HOP = 8
const MAX_V4_STEPS = 4
// A hop's venues split its input in parts of 10,000.
const WEIGHT_TOTAL = 10_000n
const ADDRESS_LIMIT = 1n << 160n
const WEIGHT_MASK = 0xffffn
// rawData is the pool address in the low 160 bits, the venue's weight in the next 16 and a direction flag in the top
// bit. The 79 bits between are zero in every route seen.
const RAW_RESERVED_MASK = (1n << 79n) - 1n

const BSC_USD = pin(USDT)

const outerParams = [
  { name: 'orderId', type: 'uint256' },
  { name: 'reserved', type: 'uint256' },
  { name: 'router', type: 'address' },
  { name: 'fromToken', type: 'address' },
  { name: 'fromAmount', type: 'uint256' },
  { name: 'toToken', type: 'address' },
  { name: 'minReturn', type: 'uint256' },
  { name: 'feeRecipient', type: 'address' },
  { name: 'quotedOut', type: 'uint256' },
  { name: 'routerData', type: 'bytes' },
] as const

const hopComponents = [
  { name: 'adapters', type: 'address[]' },
  { name: 'assetTo', type: 'address[]' },
  { name: 'rawData', type: 'uint256[]' },
  { name: 'venueData', type: 'bytes[]' },
  { name: 'fromToken', type: 'uint256' },
] as const

const innerParams = [
  { name: 'orderId', type: 'uint256' },
  { name: 'reservedA', type: 'uint256' },
  { name: 'reservedB', type: 'uint256' },
  { name: 'reservedC', type: 'uint256' },
  { name: 'quotedOut', type: 'uint256' },
  { name: 'reservedD', type: 'uint256' },
  {
    name: 'base',
    type: 'tuple',
    components: [
      { name: 'fromToken', type: 'uint256' },
      { name: 'toToken', type: 'address' },
      { name: 'fromTokenAmount', type: 'uint256' },
      { name: 'minReturnAmount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
  },
  { name: 'batchAmounts', type: 'uint256[]' },
  { name: 'batches', type: 'tuple[][]', components: hopComponents },
  // Market-maker orders: signed quotes from a trading desk. Read only for their count, which must be zero.
  { name: 'makerOrders', type: 'uint256[]' },
] as const

// The venue data each hop carries for its adapter, in the six layouts seen live (30 November 2026).
const concentratedPoolParams = [
  { name: 'priceLimit', type: 'uint256' },
  { name: 'pool', type: 'bytes' },
] as const
const concentratedPoolInner = [
  { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'reserved', type: 'uint256' },
] as const
// Topaz CL pools are keyed by tick spacing, and the fourth word names the factory that deployed the pool.
const topazPoolInner = [
  { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'factory', type: 'address' },
] as const
const pairParams = [
  { name: 'tokenIn', type: 'address' },
  { name: 'tokenOut', type: 'address' },
  { name: 'extra', type: 'bytes' },
] as const
const uniswapV4Params = [
  {
    name: 'route',
    type: 'tuple',
    components: [
      { name: 'currencyIn', type: 'address' },
      {
        name: 'path',
        type: 'tuple[]',
        components: [
          { name: 'currency', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickSpacing', type: 'int24' },
          { name: 'hooks', type: 'address' },
          { name: 'hookData', type: 'bytes' },
        ],
      },
    ],
  },
] as const
const pancakeV4Params = [
  {
    name: 'route',
    type: 'tuple',
    components: [
      { name: 'currencyIn', type: 'address' },
      {
        name: 'path',
        type: 'tuple[]',
        components: [
          { name: 'currency', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'hooks', type: 'address' },
          { name: 'poolManager', type: 'address' },
          { name: 'hookData', type: 'bytes' },
          { name: 'parameters', type: 'bytes32' },
        ],
      },
    ],
  },
] as const

export type VenueKind = 'pool_only' | 'concentrated_pool' | 'topaz_cl' | 'pair' | 'uniswap_v4' | 'pancake_v4'

/** One venue of one hop, as the bytes name it. `pool` is null where the venue is a shared pool manager. */
export type RouteVenue = Readonly<{ kind: VenueKind; adapter: Address; pool: Address | null; weight: bigint }>
export type RouteHop = Readonly<{ fromToken: Address; venues: readonly RouteVenue[] }>
export type RouteBatch = Readonly<{ amount: bigint; hops: readonly RouteHop[] }>

/** What the call data says, once every check passed. */
export type CheckedRoute = Readonly<{
  orderId: bigint
  stock: Address
  amountIn: bigint
  /** The route's own last second, which the inner router enforces ("Route: expired"). */
  deadline: bigint
  /** The stock the route was quoted to deliver, in raw units. */
  quotedOut: bigint
  /** The two minimums the trading contract and its router enforce themselves. */
  minReturn: bigint
  innerMinReturn: bigint
  batches: readonly RouteBatch[]
}>

export type RouteRefusal =
  | 'bad_expectation'
  | 'not_bytes'
  | 'too_long'
  | 'wrong_selector'
  | 'undecodable'
  | 'unknown_router'
  | 'unknown_field'
  | 'trailer_set'
  | 'fee_recipient'
  | 'input_not_bsc_usd'
  | 'amount_mismatch'
  | 'output_not_stock'
  | 'deadline_too_early'
  | 'market_maker_order'
  | 'quote_mismatch'
  | 'bad_minimum'
  | 'too_many_parts'
  | 'hop_input_elsewhere'
  | 'unknown_venue'
  | 'venue_mismatch'
  | 'venue_hook'

export type RouteCheck = Readonly<{ ok: true; route: CheckedRoute }> | Readonly<{ ok: false; reason: RouteRefusal }>

export type RouteExpectation = Readonly<{
  /** The gift's stock. */
  stock: unknown
  /** The BSC-USD, in raw units, the vault approves the trading contract for. */
  amountIn: bigint
  /** The deadline the ServerOk for this purchase carries; the route must live at least as long. */
  serverOkDeadline: bigint
}>

const refuse = (reason: RouteRefusal): RouteCheck => ({ ok: false, reason })

// One parser for every address compared here, so both sides of a comparison come out of the same function.
const same = (a: unknown, b: unknown): boolean => {
  const left = parseAddress(a)
  return left !== null && left === parseAddress(b)
}

function wordAddress(word: bigint): Address | null {
  if (word < 0n || word >= ADDRESS_LIMIT) return null
  return parseAddress(numberToHex(word, { size: 20 }))
}

// Decoding follows offsets wherever they point and ignores bytes nothing points to, so a value is only what the bytes
// say when encoding it again gives back exactly those bytes: no gap, no overlap, no dirty padding, nothing after.
function decodeExactly<const P extends readonly AbiParameter[]>(params: P, data: Hex) {
  const values = decodeAbiParameters(params, data)
  let canonical: boolean
  try {
    canonical = encodeAbiParameters(params, values as never).toLowerCase() === data.toLowerCase()
  } catch {
    canonical = false
  }
  return { values, canonical }
}

function tryExactly<const P extends readonly AbiParameter[]>(params: P, data: Hex) {
  try {
    const decoded = decodeExactly(params, data)
    return decoded.canonical ? decoded.values : null
  } catch {
    return null
  }
}

/** `pool`, where a layout fixes it, is the only pool the venue data can mean. */
type Venue = Readonly<{ kind: VenueKind; tokenIn?: Address; tokenOut?: Address; pool?: Address; hooked: boolean }>

// PoolAddress.computeAddress in the verified Topaz source: the factory's clone at salt (token0, token1, tickSpacing).
function topazPool(tokenA: Address, tokenB: Address, tickSpacing: number): Address {
  const [token0, token1] = BigInt(tokenA) < BigInt(tokenB) ? [tokenA, tokenB] : [tokenB, tokenA]
  const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'int24' }], [token0, token1, tickSpacing]))
  const bytecode = concat([CLONE_HEAD, TOPAZ_CL_POOL_IMPLEMENTATION, CLONE_TAIL])
  return getContractAddress({ opcode: 'CREATE2', from: TOPAZ_CL_FACTORY, salt, bytecode })
}

// A venue's data must read as exactly one of the six layouts. Its own fixed fields must then hold their only seen
// value, so a price limit, an extra blob, a hook or another factory is never passed over as harmless.
function readVenue(data: Hex): Venue | 'unknown' {
  if (data === '0x') return { kind: 'pool_only', hooked: false }
  const found: Venue[] = []
  const concentrated = tryExactly(concentratedPoolParams, data)
  if (concentrated !== null) {
    const [priceLimit, pool] = concentrated
    if (priceLimit !== 0n) return 'unknown'
    // The two pool layouts share their words; the fourth decides which one it is, so they never both match.
    const v3 = tryExactly(concentratedPoolInner, pool)
    const topaz = tryExactly(topazPoolInner, pool)
    if (v3 !== null && v3[3] === 0n) found.push({ kind: 'concentrated_pool', tokenIn: v3[0], tokenOut: v3[1], hooked: false })
    else if (topaz !== null && same(topaz[3], TOPAZ_CL_FACTORY) && topaz[2] > 0) {
      found.push({ kind: 'topaz_cl', tokenIn: topaz[0], tokenOut: topaz[1], pool: topazPool(topaz[0], topaz[1], topaz[2]), hooked: false })
    } else return 'unknown'
  }
  const pair = tryExactly(pairParams, data)
  if (pair !== null) {
    if (pair[2] !== '0x') return 'unknown'
    found.push({ kind: 'pair', tokenIn: pair[0], tokenOut: pair[1], hooked: false })
  }
  const uniswap = tryExactly(uniswapV4Params, data)
  if (uniswap !== null) {
    const { currencyIn, path } = uniswap[0]
    const last = path[path.length - 1]
    if (last === undefined || path.length > MAX_V4_STEPS) return 'unknown'
    const hooked = path.some((step) => step.hooks !== zeroAddress || step.hookData !== '0x')
    found.push({ kind: 'uniswap_v4', tokenIn: currencyIn, tokenOut: last.currency, hooked })
  }
  const pancake = tryExactly(pancakeV4Params, data)
  if (pancake !== null) {
    const { currencyIn, path } = pancake[0]
    const last = path[path.length - 1]
    if (last === undefined || path.length > MAX_V4_STEPS || path.some((step) => step.poolManager === zeroAddress)) return 'unknown'
    const hooked = path.some((step) => step.hooks !== zeroAddress || step.hookData !== '0x')
    found.push({ kind: 'pancake_v4', tokenIn: currencyIn, tokenOut: last.currency, hooked })
  }
  const [only] = found
  return found.length === 1 && only !== undefined ? only : 'unknown'
}

function expectationOf(expect: RouteExpectation): Readonly<{ stock: Address; amountIn: bigint; serverOkDeadline: bigint }> | null {
  if (typeof expect !== 'object' || expect === null) return null
  const stock = parseAddress(expect.stock)
  const { amountIn, serverOkDeadline } = expect
  if (stock === null || stock === BSC_USD || stock === zeroAddress) return null
  if (typeof amountIn !== 'bigint' || amountIn <= 0n || amountIn > maxUint256) return null
  if (typeof serverOkDeadline !== 'bigint' || serverOkDeadline < 0n || serverOkDeadline > maxUint64) return null
  return { stock, amountIn, serverOkDeadline }
}

/**
 * Checks `routerCallData` for a purchase of `expect.stock` with exactly `expect.amountIn` BSC-USD, from the bytes
 * alone. Passes only when, in this order:
 * 1. the bytes are whole hex bytes, at most MAX_ROUTE_BYTES, and call TRADE_SELECTOR;
 * 2. the trading call and the inner router call (INNER_ROUTER, INNER_SELECTOR) decode in their known layouts and
 *    re-encode to exactly the same bytes, the inner call followed by 64 zero bytes, so no byte is left unnamed and
 *    no approval or extra call can ride along anywhere;
 * 3. no market-maker order is in the route (those are signed desk quotes with their own short life);
 * 4. every word with no known meaning is zero (where a receiver or a fee split would sit), and the fee recipient is
 *    the trading contract's own FEE_RECIPIENT, so the output can only go back to the caller;
 * 5. both input fields name BSC-USD for exactly amountIn, the batch amounts add up to amountIn, and each batch's
 *    first hop starts from BSC-USD;
 * 6. both output fields name the stock, and every last hop whose venue names its output names the stock;
 * 7. the route's own deadline is no earlier than expect.serverOkDeadline;
 * 8. the route's quote is the same in both places it appears, and both its minimums sit between zero and that quote;
 * 9. each hop hands its input only to its own adapter or pool, its venues' weights add up to 10,000, and each venue's
 *    data reads as exactly one known layout, with no hook, naming the hop's own input token, and a Topaz CL hop's
 *    factory is TOPAZ_CL_FACTORY and its pool is the one that factory deploys for its tokens and tick spacing.
 * Never throws: anything malformed refuses. Not covered, and where it is: the trading contract's address (the vault
 * pins it, and quoteVaultBuy checks the answer's `to`); the code of the adapters, pools and pool managers a route
 * names (whatever Binance picks, held to the outcome by the vault's balance checks and by the simulation of the
 * whole purchase); the tokens a multi-hop route passes through between its first input and its last output; and
 * the price, which the second-price check judges.
 */
export function checkRoute(routerCallData: unknown, expect: RouteExpectation): RouteCheck {
  try {
    return check(routerCallData, expect)
  } catch {
    return refuse('undecodable')
  }
}

function check(routerCallData: unknown, expect: RouteExpectation): RouteCheck {
  const want = expectationOf(expect)
  if (want === null) return refuse('bad_expectation')
  if (typeof routerCallData !== 'string' || !isHex(routerCallData, { strict: true }) || routerCallData.length % 2 !== 0 || routerCallData.length < 10) {
    return refuse('not_bytes')
  }
  if ((routerCallData.length - 2) / 2 > MAX_ROUTE_BYTES) return refuse('too_long')
  const data = routerCallData.toLowerCase() as Hex
  if (data.slice(0, 10) !== TRADE_SELECTOR) return refuse('wrong_selector')

  const outer = decodeExactly(outerParams, `0x${data.slice(10)}`)
  if (!outer.canonical) return refuse('undecodable')
  const [, outerReserved, router, outerFrom, fromAmount, outerTo, minReturn, feeRecipient, quotedOut, routerData] = outer.values
  if (!same(router, INNER_ROUTER)) return refuse('unknown_router')
  const call = routerData.toLowerCase()
  if (call.slice(0, 10) !== INNER_SELECTOR) return refuse('unknown_router')
  const args = call.slice(10)
  if (args.length < 2 * TRAILER_BYTES) return refuse('undecodable')
  if (!/^0+$/.test(args.slice(args.length - 2 * TRAILER_BYTES))) return refuse('trailer_set')
  const inner = decodeExactly(innerParams, `0x${args.slice(0, args.length - 2 * TRAILER_BYTES)}`)
  const [orderId, reservedA, reservedB, reservedC, innerQuotedOut, reservedD, base, batchAmounts, batches, makerOrders] = inner.values
  if (makerOrders.length !== 0) return refuse('market_maker_order')
  if (!inner.canonical) return refuse('undecodable')

  if (outerReserved !== 0n || reservedA !== 0n || reservedB !== 0n || reservedC !== 0n || reservedD !== 0n) return refuse('unknown_field')
  if (!same(feeRecipient, FEE_RECIPIENT)) return refuse('fee_recipient')
  if (!same(outerFrom, BSC_USD) || !same(wordAddress(base.fromToken), BSC_USD)) return refuse('input_not_bsc_usd')
  if (fromAmount !== want.amountIn || base.fromTokenAmount !== want.amountIn) return refuse('amount_mismatch')
  if (!same(outerTo, want.stock) || !same(base.toToken, want.stock)) return refuse('output_not_stock')
  if (base.deadline > maxUint64) return refuse('unknown_field')
  if (base.deadline < want.serverOkDeadline) return refuse('deadline_too_early')
  if (quotedOut === 0n || innerQuotedOut !== quotedOut) return refuse('quote_mismatch')
  if (minReturn === 0n || minReturn > quotedOut || base.minReturnAmount === 0n || base.minReturnAmount > quotedOut) return refuse('bad_minimum')

  if (batches.length === 0 || batches.length > MAX_BATCHES) return refuse('too_many_parts')
  if (batchAmounts.length !== batches.length) return refuse('amount_mismatch')
  let split = 0n
  for (const amount of batchAmounts) {
    if (amount === 0n) return refuse('amount_mismatch')
    split += amount
  }
  if (split !== want.amountIn) return refuse('amount_mismatch')

  const checked: RouteBatch[] = []
  for (const [b, hops] of batches.entries()) {
    if (hops.length === 0 || hops.length > MAX_HOPS) return refuse('too_many_parts')
    const outHops: RouteHop[] = []
    for (const [h, hop] of hops.entries()) {
      const fromToken = wordAddress(hop.fromToken)
      if (fromToken === null) return refuse('unknown_field')
      if (h === 0 && fromToken !== BSC_USD) return refuse('input_not_bsc_usd')
      const count = hop.adapters.length
      if (count === 0 || count > MAX_VENUES_PER_HOP) return refuse('too_many_parts')
      if (hop.assetTo.length !== count || hop.rawData.length !== count || hop.venueData.length !== count) return refuse('undecodable')
      const venues: RouteVenue[] = []
      let weights = 0n
      for (let i = 0; i < count; i += 1) {
        const adapter = parseAddress(hop.adapters[i])
        const raw = hop.rawData[i]
        const data = hop.venueData[i]
        if (adapter === null || adapter === zeroAddress || raw === undefined || data === undefined) return refuse('undecodable')
        if (((raw >> 176n) & RAW_RESERVED_MASK) !== 0n) return refuse('unknown_field')
        const weight = (raw >> 160n) & WEIGHT_MASK
        if (weight === 0n) return refuse('amount_mismatch')
        weights += weight
        const poolWord = raw & (ADDRESS_LIMIT - 1n)
        const pool = poolWord === 0n ? null : wordAddress(poolWord)
        if (!same(hop.assetTo[i], adapter) && (pool === null || !same(hop.assetTo[i], pool))) return refuse('hop_input_elsewhere')
        const venue = readVenue(data)
        if (venue === 'unknown') return refuse('unknown_venue')
        if (venue.hooked) return refuse('venue_hook')
        if (venue.tokenIn !== undefined && !same(venue.tokenIn, fromToken)) return refuse('venue_mismatch')
        if (venue.pool !== undefined && (pool === null || !same(venue.pool, pool))) return refuse('venue_mismatch')
        if (h === hops.length - 1 && venue.tokenOut !== undefined && !same(venue.tokenOut, want.stock)) return refuse('output_not_stock')
        venues.push(Object.freeze({ kind: venue.kind, adapter, pool, weight }))
      }
      if (weights !== WEIGHT_TOTAL) return refuse('amount_mismatch')
      outHops.push(Object.freeze({ fromToken, venues: Object.freeze(venues) }))
    }
    const amount = batchAmounts[b]
    if (amount === undefined) return refuse('undecodable')
    checked.push(Object.freeze({ amount, hops: Object.freeze(outHops) }))
  }

  return {
    ok: true,
    route: Object.freeze({
      orderId,
      stock: want.stock,
      amountIn: want.amountIn,
      deadline: base.deadline,
      quotedOut,
      minReturn,
      innerMinReturn: base.minReturnAmount,
      batches: Object.freeze(checked),
    }),
  }
}
