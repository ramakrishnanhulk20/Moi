import { isAddressEqual, type Address } from 'viem'
import { clFactoryAbi, clPoolAbi, swapRouterAbi } from './abi/aero.ts'
import { b20FactoryAbi } from './abi/b20.ts'
import { aggregatorV3Abi } from './abi/chainlink.ts'
import { B20_FACTORY_ADDRESS } from './b20.ts'
import type { makePublicClient } from './chain.ts'
import { isLaunchStock, type Stock } from './stocks.ts'

export const BASE_MAINNET_CHAIN_ID = 8453

// Aero's current contracts, from its security page. The older Aerodrome
// factories and routers hold none of the deep stock pools, so nothing here may point at them.
export const AERO_CL_FACTORY: Address = '0x9CB220581b91b0C83223012FE69688b92aD07a76'
export const AERO_SWAP_ROUTER: Address = '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418'
export const AERO_METAQUOTER: Address = '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868'
export const BASE_USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

/**
 * The Base mainnet reads the pricing and quoting code makes. Narrow so tests can stand in a fake client. It is
 * taken from the Base client itself because Base blocks carry deposit transactions, which the generic client
 * type does not describe.
 */
export type MainnetReader = Pick<
  ReturnType<typeof makePublicClient>,
  | 'getChainId'
  | 'getBlockNumber'
  | 'getBlock'
  | 'readContract'
  | 'multicall'
  | 'simulateContract'
  | 'simulateCalls'
  | 'estimateGas'
>

export type StockCheck =
  | 'listed'
  | 'chain_id'
  | 'is_pool'
  | 'pool_factory'
  | 'token0'
  | 'token1'
  | 'tick_spacing'
  | 'router_factory'
  | 'feed_decimals'
  | 'b20_initialized'

export type StockVerification = { ok: true } | { ok: false; failed: StockCheck[] }

/** True when the RPC behind `client` is Base mainnet, the only chain the pinned addresses exist on (C32). */
export async function isBaseMainnet(client: Pick<MainnetReader, 'getChainId'>): Promise<boolean> {
  return (await client.getChainId()) === BASE_MAINNET_CHAIN_ID
}

/**
 * Checks that `stock` still trades where we pinned it (C31): it is a launch stock field for field,
 * the RPC is Base mainnet, Aero's factory lists the pool and the pool names that factory back, the pool is
 * USDC (token0) against this stock (token1) at tick spacing 10, the pinned router uses the same factory, the
 * feed reports 8 decimals, and Base's B20 factory created the token. The on-chain checks go out in one
 * multicall at `blockNumber` (latest when omitted). `failed` names every check that did not pass; a check
 * whose read reverts counts as failed. An RPC failure throws, so a caller can tell a broken network from a
 * broken stock.
 */
export async function verifyStock(
  client: MainnetReader,
  stock: Stock,
  blockNumber?: bigint,
): Promise<StockVerification> {
  if (!isLaunchStock(stock)) return { ok: false, failed: ['listed'] }
  if (!(await isBaseMainnet(client))) return { ok: false, failed: ['chain_id'] }
  const failed = await failedPoolChecks(client, stock, blockNumber)
  return failed.length === 0 ? { ok: true } : { ok: false, failed }
}

/** The on-chain half of verifyStock, without the listing and chain checks, for callers that made those. */
export async function failedPoolChecks(
  client: Pick<MainnetReader, 'multicall'>,
  stock: Stock,
  blockNumber?: bigint,
): Promise<StockCheck[]> {
  const [isPool, poolFactory, token0, token1, tickSpacing, routerFactory, feedDecimals, b20Initialized] =
    await client.multicall({
      allowFailure: true,
      blockNumber,
      contracts: [
        { address: AERO_CL_FACTORY, abi: clFactoryAbi, functionName: 'isPool', args: [stock.pool] },
        { address: stock.pool, abi: clPoolAbi, functionName: 'factory' },
        { address: stock.pool, abi: clPoolAbi, functionName: 'token0' },
        { address: stock.pool, abi: clPoolAbi, functionName: 'token1' },
        { address: stock.pool, abi: clPoolAbi, functionName: 'tickSpacing' },
        { address: AERO_SWAP_ROUTER, abi: swapRouterAbi, functionName: 'factory' },
        { address: stock.feed, abi: aggregatorV3Abi, functionName: 'decimals' },
        { address: B20_FACTORY_ADDRESS, abi: b20FactoryAbi, functionName: 'isB20Initialized', args: [stock.token] },
      ],
    })
  const checks: Array<[StockCheck, boolean]> = [
    ['is_pool', isPool.status === 'success' && isPool.result === true],
    ['pool_factory', poolFactory.status === 'success' && isAddressEqual(poolFactory.result, AERO_CL_FACTORY)],
    ['token0', token0.status === 'success' && isAddressEqual(token0.result, BASE_USDC)],
    ['token1', token1.status === 'success' && isAddressEqual(token1.result, stock.token)],
    ['tick_spacing', tickSpacing.status === 'success' && tickSpacing.result === stock.tickSpacing],
    ['router_factory', routerFactory.status === 'success' && isAddressEqual(routerFactory.result, AERO_CL_FACTORY)],
    ['feed_decimals', feedDecimals.status === 'success' && feedDecimals.result === 8],
    ['b20_initialized', b20Initialized.status === 'success' && b20Initialized.result === true],
  ]
  return checks.filter(([, passed]) => !passed).map(([name]) => name)
}

const Q192 = 1n << 192n
const USD8_PER_UNIT_RATIO = 10n ** 10n

/**
 * Dollars per whole stock token, with 8 decimals, from a pool's sqrtPriceX96. The pool price
 * sqrtPriceX96^2 / 2^192 is stock base units per USDC base unit. One whole token is 1e8 base units and costs
 * 1e8 / price USDC base units, which is 1e8 / price / 1e6 dollars, so with 8 decimals the answer is
 * 1e10 / price. Integer division rounds down. Throws for a zero or negative price, which no live pool has.
 */
export function usd8FromSqrtPriceX96(sqrtPriceX96: bigint): bigint {
  if (sqrtPriceX96 <= 0n) throw new RangeError('sqrtPriceX96 must be positive.')
  return (USD8_PER_UNIT_RATIO * Q192) / (sqrtPriceX96 * sqrtPriceX96)
}

/**
 * The pool's mid price for `stock` at `blockNumber`: dollars per whole token with 8 decimals, read from
 * slot0. It includes no fee and no price impact. Throws for a stock that is not a launch stock, for any RPC
 * other than Base mainnet, and on any failed read.
 */
export async function poolMidPriceUsd8(client: MainnetReader, stock: Stock, blockNumber: bigint): Promise<bigint> {
  if (!isLaunchStock(stock)) throw new Error('Not a launch stock.')
  if (!(await isBaseMainnet(client))) throw new Error('The RPC is not Base mainnet.')
  const [sqrtPriceX96] = await client.readContract({
    address: stock.pool,
    abi: clPoolAbi,
    functionName: 'slot0',
    blockNumber,
  })
  return usd8FromSqrtPriceX96(sqrtPriceX96)
}
