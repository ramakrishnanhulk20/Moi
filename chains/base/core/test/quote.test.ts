// Not covered here: Base mainnet. A fake client answers every read, gas estimate and simulation, so this file
// proves the purchase arithmetic, each refusal and the exact calls handed over, not how Aero's pools answer
// today or whether the node's gas estimate covers the fee hook's reserve. prove-quote-mainnet runs quoteBuy
// and simulateBuy against the real network for all ten stocks.
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionData,
  getAddress,
  keccak256,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { describe, expect, it } from 'vitest'
import { metaquoterAbi, swapRouterAbi } from '../src/abi/aero.ts'
import { erc20Abi } from '../src/abi/erc20.ts'
import {
  AERO_CL_FACTORY,
  AERO_METAQUOTER,
  AERO_SWAP_ROUTER,
  BASE_MAINNET_CHAIN_ID,
  BASE_USDC,
  type MainnetReader,
} from '../src/aero.ts'
import { POLICY_SCOPES, type TokenRefusal } from '../src/b20.ts'
import { carriesBuilderCode, DATA_SUFFIX, withBuilderCode, withoutBuilderCode } from '../src/builderCode.ts'
import { loadMainnetReadEnv } from '../src/env.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import {
  MAX_USDC_IN,
  SWAP_GAS_SEARCH_STEPS,
  USDC_IN_PRICE_FLOOR,
  gasWithMargin,
  minimumOut,
  priceImpactBps,
  quoteBuy,
  quoteDeadline,
  simulateBuy,
  usdcAllowanceSlot,
  usdcBalanceSlot,
  type BuyQuote,
  type PurchaseToSimulate,
  type QuoteLogLine,
  type QuoteRequest,
} from '../src/quote.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'

describe('loadMainnetReadEnv', () => {
  it('returns the mainnet RPC, frozen, and ignores every other variable, keys included', () => {
    const env = loadMainnetReadEnv({
      BASE_MAINNET_RPC: 'https://mainnet.base.org',
      SEPOLIA_APPROVER_KEY: `0x${'1a'.repeat(32)}`,
    })
    expect(env).toEqual({ BASE_MAINNET_RPC: 'https://mainnet.base.org' })
    expect(Object.isFrozen(env)).toBe(true)
  })

  it('names a missing or empty BASE_MAINNET_RPC', () => {
    expect(() => loadMainnetReadEnv({})).toThrow('Environment variables missing BASE_MAINNET_RPC.')
    expect(() => loadMainnetReadEnv({ BASE_MAINNET_RPC: '' })).toThrow(
      'Environment variables missing BASE_MAINNET_RPC.',
    )
  })

  it('refuses plain http and non-URLs without printing the value', () => {
    const plain = 'http://mainnet.base.org/secret-path'
    let message = ''
    try {
      loadMainnetReadEnv({ BASE_MAINNET_RPC: plain })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe('Environment variables malformed BASE_MAINNET_RPC.')
    expect(message).not.toContain('secret-path')
    expect(() => loadMainnetReadEnv({ BASE_MAINNET_RPC: 'mainnet.base.org' })).toThrow(
      'Environment variables malformed BASE_MAINNET_RPC.',
    )
  })
})

const stock = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA') as Stock
const BLOCK = 58_400_000n
const T = 2_000_000_000n
const buyer: Address = getAddress('0x00000000000000000000000000000000000b0b01')
const stranger: Address = getAddress('0x00000000000000000000000000000000000d0d02')
// At sqrtPriceX96 = 2^96 one USDC unit is worth exactly one stock unit, so 51 USDC buying 50e6 stock units
// pays 51/50 = 1.02 times the mid price: exactly 200 bps.
const MID = 1n << 96n
const USDC_IN = 51_000_000n
const AT_LIMIT_OUT = 50_000_000n
const WAD = 10n ** 18n

type QuoteWorld = {
  chainId: number
  blockNumberReturned: bigint
  amountOut: bigint
  sqrtPriceX96After: bigint
  tickSpacing: number
  tokenRefuses: TokenRefusal[]
  feedUpdatedAt: bigint
  uiMultiplier: bigint
  newUIMultiplier: bigint
  effectiveAt: bigint
  simulation: 'delivers' | 'short' | 'reverts_tf' | 'reverts_silently' | 'reverts_custom' | 'down'
  approveEstimate: bigint
  swapEstimate: bigint
  // Like Aero's fee hook: the simulated swap fails when its gas limit is below this, with "IG" or by running out.
  swapNeedsLimit: bigint
  swapFailsAs: 'IG' | 'out_of_gas'
  estimateFails?: boolean
  failOn?: 'getBlockNumber' | 'getBlock' | 'multicall' | 'slot0' | 'quote' | 'token'
}

function quoteWorld(overrides: Partial<QuoteWorld> = {}): QuoteWorld {
  return {
    chainId: BASE_MAINNET_CHAIN_ID,
    blockNumberReturned: BLOCK,
    amountOut: AT_LIMIT_OUT,
    sqrtPriceX96After: MID - 1_000_000n,
    tickSpacing: 10,
    tokenRefuses: [],
    feedUpdatedAt: T - 600n,
    uiMultiplier: WAD,
    newUIMultiplier: WAD,
    effectiveAt: 0n,
    simulation: 'delivers',
    approveEstimate: APPROVE_ESTIMATE,
    swapEstimate: SWAP_ESTIMATE,
    swapNeedsLimit: 0n,
    swapFailsAs: 'IG',
    ...overrides,
  }
}

const APPROVE_ESTIMATE = 46_000n
// 130,001 x 1.2 is 156,001.2, so the swap's gas shows the rounding up.
const SWAP_ESTIMATE = 130_001n

// The shapes viem gives a failed eth_simulateV1 call that has no ABI: the revert wrapped in an execution error.
function simulatedRevert(cause: ContractFunctionRevertedError | ContractFunctionZeroDataError) {
  return new ContractFunctionExecutionError(cause, { abi: [], functionName: '<unknown>', contractAddress: AERO_SWAP_ROUTER })
}
const errorString = [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }] as const
const revertWith = (reason: string) =>
  simulatedRevert(
    new ContractFunctionRevertedError({
      abi: [],
      data: encodeErrorResult({ abi: errorString, errorName: 'Error', args: [reason] }),
      functionName: '<unknown>',
    }),
  )
const swapReverts = {
  reverts_tf: () => revertWith('TF'),
  reverts_silently: () => simulatedRevert(new ContractFunctionZeroDataError({ functionName: '<unknown>' })),
  reverts_custom: () =>
    simulatedRevert(new ContractFunctionRevertedError({ abi: [], data: '0xdeadbeef', functionName: '<unknown>' })),
}

type Seen = {
  kind: string
  blockNumber?: bigint
  account?: unknown
  args?: readonly unknown[]
  to?: unknown
  data?: unknown
  stateOverride?: unknown
}

// A different policy id per scope, so a refusal can only come from the scope it was set on.
const POLICY_IDS: Record<Hex, bigint> = {
  [POLICY_SCOPES.sender]: 11n,
  [POLICY_SCOPES.receiver]: 12n,
  [POLICY_SCOPES.executor]: 13n,
}

type FakeContract = { address: string; functionName: string }

function quoteClient(w: QuoteWorld, seen: Seen[] = []): MainnetReader {
  const fail = (step: QuoteWorld['failOn']) => {
    if (w.failOn === step) throw new Error('HTTP request failed. Status: 429')
  }
  const poolAnswer = ({ functionName, address }: FakeContract): unknown => {
    if (functionName === 'isPool' || functionName === 'isB20Initialized') return true
    if (functionName === 'factory') return AERO_CL_FACTORY
    if (functionName === 'token0') return BASE_USDC
    if (functionName === 'token1') return stock.token
    if (functionName === 'tickSpacing') return w.tickSpacing
    if (functionName === 'decimals') return 8
    throw new Error(`unexpected read ${functionName} on ${address}`)
  }
  // readPriceInputs asks for these with allowFailure false, so they come back bare.
  const priceAnswer = ({ functionName, address }: FakeContract): unknown => {
    if (functionName === 'slot0') return [MID, 0, 0, 1, 1, true]
    if (functionName === 'uiMultiplier') return w.uiMultiplier
    if (functionName === 'newUIMultiplier') return w.newUIMultiplier
    if (functionName === 'effectiveAt') return w.effectiveAt
    if (address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, T - 1_000_000n, T, 1n]
    if (address === stock.feed) return [7n, 16_000_000_000n, w.feedUpdatedAt, w.feedUpdatedAt, 7n]
    throw new Error(`unexpected read ${functionName} on ${address}`)
  }
  const fake = {
    getChainId: async () => w.chainId,
    getBlockNumber: async () => {
      fail('getBlockNumber')
      return BLOCK
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      seen.push({ kind: 'getBlock', blockNumber })
      fail('getBlock')
      return { number: w.blockNumberReturned, timestamp: T }
    },
    multicall: async (p: { contracts: FakeContract[]; blockNumber: bigint; allowFailure: boolean }) => {
      seen.push({ kind: 'multicall', blockNumber: p.blockNumber })
      fail('multicall')
      if (p.allowFailure === false) return p.contracts.map(priceAnswer)
      return p.contracts.map((c) => ({ status: 'success', result: poolAnswer(c) }))
    },
    readContract: async (p: { functionName: string; blockNumber: bigint; args?: readonly unknown[] }) => {
      seen.push({ kind: p.functionName, blockNumber: p.blockNumber, args: p.args })
      if (p.functionName === 'slot0') {
        fail('slot0')
        return [MID, 0, 0, 1, 1, true]
      }
      fail('token')
      if (p.functionName === 'isPaused') return w.tokenRefuses.includes('paused')
      if (p.functionName === 'policyId') return POLICY_IDS[p.args?.[0] as Hex]
      if (p.functionName === 'isAuthorized') {
        const scope = (Object.keys(POLICY_IDS) as Hex[]).find((key) => POLICY_IDS[key] === p.args?.[0])
        return !w.tokenRefuses.some((refused) => refused !== 'paused' && POLICY_SCOPES[refused] === scope)
      }
      throw new Error(`unexpected read ${p.functionName}`)
    },
    simulateContract: async (p: {
      address: Address
      functionName: string
      args: readonly unknown[]
      account: unknown
      blockNumber: bigint
    }) => {
      seen.push({ kind: `${p.address}:${p.functionName}`, blockNumber: p.blockNumber, account: p.account, args: p.args })
      fail('quote')
      return { result: [w.amountOut, w.sqrtPriceX96After, 3] }
    },
    estimateGas: async (p: { account: unknown; to: Address; data: Hex; blockNumber: bigint; stateOverride?: unknown }) => {
      seen.push({ kind: 'estimateGas', account: p.account, to: p.to, data: p.data, blockNumber: p.blockNumber, stateOverride: p.stateOverride })
      if (w.estimateFails) throw new Error('Execution reverted with reason: STF.')
      return p.to === AERO_SWAP_ROUTER ? w.swapEstimate : w.approveEstimate
    },
    simulateCalls: async (p: {
      account: unknown
      blockNumber?: bigint
      calls: ReadonlyArray<{ data?: Hex; gas?: bigint }>
    }) => {
      seen.push({ kind: 'simulateCalls', account: p.account, args: p.calls, blockNumber: p.blockNumber })
      if (w.simulation === 'down') throw new Error('HTTP request failed. Status: 503')
      const approval = decodeFunctionData({ abi: erc20Abi, data: p.calls[2]?.data ?? '0x' })
      const approved = approval.args[1] as bigint
      const delivered = w.simulation === 'short' ? minimumOut(w.amountOut) - 1n : w.amountOut
      const values = [approved, 0n, true, delivered, 0n, delivered]
      const gas = [25_000n, 25_000n, 41_000n, 120_000n, 25_000n, 25_000n]
      const swapLimit = p.calls[3]?.gas
      const short = swapLimit !== undefined && swapLimit < w.swapNeedsLimit
      const outOfGas = short && w.swapFailsAs === 'out_of_gas'
      const revert = outOfGas
        ? simulatedRevert(new ContractFunctionZeroDataError({ functionName: '<unknown>' }))
        : short
          ? revertWith('IG')
          : w.simulation in swapReverts
            ? swapReverts[w.simulation as keyof typeof swapReverts]()
            : undefined
      return {
        results: values.map((result, index) =>
          index === 3 && revert !== undefined
            ? { status: 'failure', error: revert, gasUsed: outOfGas ? (swapLimit as bigint) : 30_000n }
            : { status: 'success', result, gasUsed: gas[index] },
        ),
      }
    },
  }
  return fake as unknown as MainnetReader
}

const request = (overrides: Partial<QuoteRequest> = {}): QuoteRequest => ({
  stock,
  usdcIn: USDC_IN,
  buyer,
  recipient: buyer,
  ...overrides,
})
const quote = (w: Partial<QuoteWorld> = {}, r: Partial<QuoteRequest> = {}) =>
  quoteBuy(quoteClient(quoteWorld(w)), request(r))
// Standard 3: the refusal is a fixed code and the upstream words reach only the log.
async function quoteLogged(w: Partial<QuoteWorld> = {}): Promise<{ result: unknown; logged: QuoteLogLine[] }> {
  const logged: QuoteLogLine[] = []
  const result = await quoteBuy(quoteClient(quoteWorld(w)), request(), (line) => logged.push(line))
  return { result, logged }
}
const failedWith = (reason: 'simulation_failed' | 'upstream_error', detail: string) => ({
  result: { kind: 'refuse', reason },
  logged: [{ event: 'quote_refused', reason, detail }],
})
const refusal = (reason: string) => ({ kind: 'refuse', reason })

async function goodQuote(): Promise<BuyQuote> {
  const result = await quote()
  if (result.kind !== 'quote') throw new Error(`expected a quote, got ${result.reason}`)
  return result
}

describe('purchase arithmetic', () => {
  it('sets the minimum out at 99 percent of the quote, rounded down', () => {
    expect(minimumOut(50_000_000n)).toBe(49_500_000n)
    expect(minimumOut(101n)).toBe(99n)
    expect(minimumOut(1n)).toBe(0n)
  })

  it('sets the deadline 300 s after the quote block', () => {
    expect(quoteDeadline(T)).toBe(T + 300n)
  })

  it('measures price impact against the mid price before the trade, rounded up', () => {
    expect(priceImpactBps(USDC_IN, AT_LIMIT_OUT, MID)).toBe(200n)
    // 51,000,000 / 49,999,999 is 1.02000002..., just over 200 bps.
    expect(priceImpactBps(USDC_IN, AT_LIMIT_OUT - 1n, MID)).toBe(201n)
    expect(priceImpactBps(1_000_000n, 1_000_000n, MID)).toBe(0n)
    // Better than mid: 1,000,000 / 1,010,000 - 1 is -99.0099 bps, which rounds up to -99.
    expect(priceImpactBps(1_000_000n, 1_010_000n, MID)).toBe(-99n)
    // At 2^95 one stock unit costs 4 USDC units, so 4,000,000 in for 990,000 out pays 1.010101 times the mid,
    // 101.0101 bps, rounded up to 102.
    expect(priceImpactBps(4_000_000n, 990_000n, 1n << 95n)).toBe(102n)
    expect(() => priceImpactBps(1n, 0n, MID)).toThrow(RangeError)
  })

  it('finds the USDC balance slot the saved mainnet simulation used for 0x2222...2222', () => {
    expect(usdcBalanceSlot('0x2222222222222222222222222222222222222222')).toBe(
      '0x3d7fc000e3f5fa268818a8a2c201da9ba83d04d1d8c60bde02e1e461f3fe95bf',
    )
  })

  it('uses the Metaquoter selector checked with cast and the swap signature from a real trace', () => {
    const quoter = metaquoterAbi.find((f) => f.name === 'quoteExactInputSingleV3')
    const swap = swapRouterAbi.find((f) => f.name === 'exactInputSingle')
    if (quoter === undefined || swap === undefined) throw new Error('fragment missing')
    expect(toFunctionSelector(quoter)).toBe('0x0a674142')
    expect(toFunctionSelector(swap)).toBe(
      toFunctionSelector('function exactInputSingle((address,address,int24,address,uint256,uint256,uint256,uint160))'),
    )
  })
})

describe('quoteBuy', () => {
  it('hands over an exact approval to the pinned router and an exact-in swap with our minimum and deadline', async () => {
    const seen: Seen[] = []
    const result = await quoteBuy(quoteClient(quoteWorld(), seen), request())
    if (result.kind !== 'quote') throw new Error(`expected a quote, got ${result.reason}`)
    expect(result).toMatchObject({
      kind: 'quote',
      blockNumber: BLOCK,
      amountOut: AT_LIMIT_OUT,
      minOut: 49_500_000n,
      deadline: T + 300n,
      priceImpactBps: 200n,
    })
    const [approveCall, swapCall] = result.calls
    expect(Object.keys(approveCall).sort()).toEqual(['data', 'gas', 'to'])
    expect(Object.keys(swapCall).sort()).toEqual(['data', 'gas', 'to'])
    expect(approveCall.to).toBe(BASE_USDC)
    expect(decodeFunctionData({ abi: erc20Abi, data: approveCall.data })).toEqual({
      functionName: 'approve',
      args: [AERO_SWAP_ROUTER, USDC_IN],
    })
    expect(approveCall.data).toBe(
      withBuilderCode(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [AERO_SWAP_ROUTER, USDC_IN] })),
    )
    expect(swapCall.to).toBe(AERO_SWAP_ROUTER)
    expect(decodeFunctionData({ abi: swapRouterAbi, data: swapCall.data })).toEqual({
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: BASE_USDC,
          tokenOut: stock.token,
          tickSpacing: 10,
          recipient: buyer,
          deadline: T + 300n,
          amountIn: USDC_IN,
          amountOutMinimum: 49_500_000n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    })
    for (const call of result.calls) {
      expect(call.data.endsWith(DATA_SUFFIX.slice(2))).toBe(true)
      expect(carriesBuilderCode(call.data)).toBe(true)
    }
    expect(seen.find((s) => s.kind.endsWith(':quoteExactInputSingleV3'))).toEqual({
      kind: `${AERO_METAQUOTER}:quoteExactInputSingleV3`,
      blockNumber: BLOCK,
      account: buyer,
      args: [stock.pool, BASE_USDC, USDC_IN, 0n],
    })
    expect(seen.every((s) => s.blockNumber === BLOCK)).toBe(true)
    expect(seen.map((s) => s.kind).sort()).toEqual(
      [
        'simulateCalls',
        'estimateGas',
        'estimateGas',
        'getBlock',
        'multicall',
        'multicall',
        'slot0',
        `${AERO_METAQUOTER}:quoteExactInputSingleV3`,
        'isPaused',
        ...['policyId', 'isAuthorized', 'policyId', 'isAuthorized', 'policyId', 'isAuthorized'],
      ].sort(),
    )
  })

  it('asks the token, at the quote block, about the pool as sender and executor and the buyer as receiver', async () => {
    const seen: Seen[] = []
    await quoteBuy(quoteClient(quoteWorld(), seen), request())
    const asked = seen.filter((s) => s.kind === 'isAuthorized')
    expect(asked.map((s) => s.args).sort()).toEqual(
      [
        [11n, stock.pool],
        [12n, buyer],
        [13n, stock.pool],
      ].sort(),
    )
    expect(asked.every((s) => s.blockNumber === BLOCK)).toBe(true)
    expect(seen.find((s) => s.kind === 'isPaused')).toMatchObject({ blockNumber: BLOCK, args: [0] })
  })

  it('refuses with token_refuses for each failing scope and for a paused token, naming what failed', async () => {
    for (const refused of ['sender', 'executor', 'receiver', 'paused'] as const) {
      expect(await quote({ tokenRefuses: [refused] })).toEqual({
        kind: 'refuse',
        reason: 'token_refuses',
        failed: [refused],
      })
    }
    expect(await quote({ tokenRefuses: ['receiver', 'paused'] })).toEqual({
      kind: 'refuse',
      reason: 'token_refuses',
      failed: ['receiver', 'paused'],
    })
  })

  it('names the token refusal even when the quote also reverts', async () => {
    expect(await quote({ tokenRefuses: ['receiver'], failOn: 'quote' })).toMatchObject({ reason: 'token_refuses' })
  })

  it('takes the fast path: approval at 1.2 and swap at 1.5 times the estimate, proved by one simulation on the quote block', async () => {
    const seen: Seen[] = []
    const result = await quoteBuy(quoteClient(quoteWorld(), seen), request())
    if (result.kind !== 'quote') throw new Error(`expected a quote, got ${result.reason}`)
    expect(result.gasEstimate).toEqual({ approve: APPROVE_ESTIMATE, swap: SWAP_ESTIMATE })
    // 130,001 x 1.5 is 195,001.5, rounded up.
    expect(result.calls.map((call) => call.gas)).toEqual([55_200n, 195_002n])
    expect(result.gasPath).toBe('estimate')
    expect(result.simulated).toEqual({
      usdcSpent: USDC_IN,
      stockReceived: AT_LIMIT_OUT,
      gasUsed: { approve: 41_000n, swap: 120_000n },
    })
    const estimates = seen.filter((s) => s.kind === 'estimateGas')
    // C43: both estimates run the exact bytes handed over, Builder Code included.
    expect(estimates.find((s) => s.to === BASE_USDC)).toEqual({
      kind: 'estimateGas',
      account: buyer,
      to: BASE_USDC,
      data: result.calls[0].data,
      blockNumber: BLOCK,
      stateOverride: undefined,
    })
    expect(estimates.find((s) => s.to === AERO_SWAP_ROUTER)).toEqual({
      kind: 'estimateGas',
      account: buyer,
      to: AERO_SWAP_ROUTER,
      data: result.calls[1].data,
      blockNumber: BLOCK,
      stateOverride: [
        {
          address: BASE_USDC,
          stateDiff: [
            { slot: usdcBalanceSlot(buyer), value: toHex(USDC_IN, { size: 32 }) },
            { slot: usdcAllowanceSlot(buyer, AERO_SWAP_ROUTER), value: toHex(USDC_IN, { size: 32 }) },
          ],
        },
      ],
    })
    const simulated = seen.filter((s) => s.kind === 'simulateCalls')
    expect(simulated).toHaveLength(1)
    expect(simulated[0]?.account).toBe(buyer)
    expect(simulated[0]?.blockNumber).toBe(BLOCK)
    // The final simulation runs exactly the calls handed over, gas limits included.
    expect(simulated[0]?.args?.slice(2, 4)).toEqual(result.calls)
  })

  it('never hands over a gas limit below the estimate', async () => {
    for (const estimate of [1n, 5n, 99_999n, 406_000n, 999_999n]) {
      const result = await quote({ approveEstimate: estimate, swapEstimate: estimate })
      if (result.kind !== 'quote') throw new Error(`expected a quote, got ${result.reason}`)
      expect(result.calls.map((call) => call.gas)).toEqual([gasWithMargin(estimate), gasWithMargin(estimate, 150n)])
      expect(result.calls.every((call) => call.gas > estimate)).toBe(true)
    }
  })

  it('searches upward when the first limit falls short for gas, then hands over 1.2 times the lowest that worked', async () => {
    // First limit 600,000 falls short of the 700,000 the fake hook needs. Eight halvings between 600,000 and the
    // 2,000,000 cap end at 703,906; 1.2 times that is 844,687.2, rounded up.
    for (const swapFailsAs of ['IG', 'out_of_gas'] as const) {
      const seen: Seen[] = []
      const world = quoteWorld({ swapEstimate: 400_000n, swapNeedsLimit: 700_000n, swapFailsAs })
      const result = await quoteBuy(quoteClient(world, seen), request())
      if (result.kind !== 'quote') throw new Error(`expected a quote, got ${result.reason}`)
      expect(result.gasPath).toBe('searched')
      expect(result.calls[1].gas).toBe(844_688n)
      const simulated = seen.filter((s) => s.kind === 'simulateCalls')
      expect(simulated).toHaveLength(1 + SWAP_GAS_SEARCH_STEPS + 1)
      expect(simulated.every((s) => s.blockNumber === BLOCK)).toBe(true)
      // The last simulation is the verification at exactly the limit handed over.
      expect(simulated.at(-1)?.args?.slice(2, 4)).toEqual(result.calls)
    }
  })

  it('refuses when the search finds no limit up to the cap, or 1.2 times the one it finds is above the cap', async () => {
    expect(await quoteLogged({ swapEstimate: 400_000n, swapNeedsLimit: 2_100_000n })).toEqual(
      failedWith('simulation_failed', 'swap reverted: IG; no swap gas limit up to 2000000 worked'),
    )
    expect(await quoteLogged({ swapEstimate: 400_000n, swapNeedsLimit: 1_800_000n })).toEqual(
      failedWith('simulation_failed', 'swap reverted: IG; the swap needs 1803125 and 1.2 times that is above the 2000000 cap'),
    )
  })

  it('never searches after a revert that is not for gas', async () => {
    for (const simulation of ['reverts_tf', 'reverts_silently'] as const) {
      const seen: Seen[] = []
      const result = await quoteBuy(quoteClient(quoteWorld({ simulation }), seen), request())
      expect(result).toMatchObject({ kind: 'refuse', reason: 'simulation_failed' })
      expect(seen.filter((s) => s.kind === 'simulateCalls')).toHaveLength(1)
    }
  })

  it('refuses simulation_failed when the gas estimate fails', async () => {
    expect(await quoteLogged({ estimateFails: true })).toEqual(
      failedWith('simulation_failed', 'gas estimate failed: Execution reverted with reason: STF.'),
    )
  })

  it('finds the USDC allowance slot as keccak256(abi.encode(spender, keccak256(abi.encode(owner, 10))))', () => {
    const owner: Address = '0x2222222222222222222222222222222222222222'
    const inner = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, 10n]))
    const outer = keccak256(
      encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [AERO_SWAP_ROUTER, inner]),
    )
    expect(usdcAllowanceSlot(owner, AERO_SWAP_ROUTER)).toBe(outer)
    expect(usdcAllowanceSlot(AERO_SWAP_ROUTER, owner)).not.toBe(outer)
  })

  it('rounds the gas margin up and refuses a non-positive estimate', () => {
    expect(gasWithMargin(46_000n)).toBe(55_200n)
    expect(gasWithMargin(130_001n)).toBe(156_002n)
    expect(gasWithMargin(1n)).toBe(2n)
    expect(() => gasWithMargin(0n)).toThrow(RangeError)
  })

  it('refuses simulation_failed when the simulated swap reverts, with the decoded revert in the log only', async () => {
    expect(await quoteLogged({ simulation: 'reverts_tf' })).toEqual(failedWith('simulation_failed', 'swap reverted: TF'))
    expect(await quoteLogged({ simulation: 'reverts_silently' })).toEqual(
      failedWith('simulation_failed', 'swap reverted: no reason given'),
    )
    expect(await quoteLogged({ simulation: 'reverts_custom' })).toEqual(failedWith('simulation_failed', 'swap reverted: 0xdeadbeef'))
  })

  it('upstream_error from a failed read logs the RPC words and returns none of them', async () => {
    expect(await quoteLogged({ failOn: 'multicall' })).toEqual(failedWith('upstream_error', 'HTTP request failed. Status: 429'))
  })

  it('refuses simulation_failed when the simulation delivers under the minimum or cannot run', async () => {
    expect(await quoteLogged({ simulation: 'short' })).toEqual(
      failedWith('simulation_failed', 'the swap delivered 49499999 for a minimum of 49500000 and spent 51000000 of 51000000'),
    )
    expect(await quoteLogged({ simulation: 'down' })).toEqual(
      failedWith('simulation_failed', 'upstream_error: HTTP request failed. Status: 503'),
    )
  })

  it('refuses a price impact of 201 bps', async () => {
    expect(await quote({ amountOut: AT_LIMIT_OUT - 1n })).toEqual(refusal('impact_too_high'))
  })

  it('refuses an amount that is zero, negative, over $1,000 or not an integer, and accepts exactly $1,000', async () => {
    expect(await quote({}, { usdcIn: 0n })).toEqual(refusal('bad_amount'))
    expect(await quote({}, { usdcIn: -1n })).toEqual(refusal('bad_amount'))
    expect(await quote({}, { usdcIn: MAX_USDC_IN + 1n })).toEqual(refusal('bad_amount'))
    expect(await quote({}, { usdcIn: 10 as unknown as bigint })).toEqual(refusal('bad_amount'))
    expect(await quote({ amountOut: 990_000_000n }, { usdcIn: MAX_USDC_IN })).toMatchObject({ kind: 'quote' })
  })

  it('refuses dust whose minimum out would round to nothing', async () => {
    expect(await quote({ amountOut: 1n }, { usdcIn: 1n })).toEqual(refusal('bad_amount'))
  })

  it('refuses a zero or malformed recipient or buyer', async () => {
    expect(await quote({}, { recipient: zeroAddress })).toEqual(refusal('zero_recipient'))
    expect(await quote({}, { recipient: '0x1234' as Address })).toEqual(refusal('zero_recipient'))
    expect(await quote({}, { buyer: zeroAddress })).toEqual(refusal('zero_recipient'))
  })

  it('refuses a recipient other than the buyer, and treats a lower-case copy of the buyer as the buyer', async () => {
    expect(await quote({}, { recipient: stranger })).toEqual(refusal('recipient_not_buyer'))
    expect(await quote({}, { recipient: buyer.toLowerCase() as Address })).toMatchObject({ kind: 'quote' })
  })

  it('refuses a stock that is not listed or whose pool fails a check, even if the quote also fails', async () => {
    const other = LAUNCH_STOCKS[0] as Stock
    const unlisted: Address = '0xb2000000000000000000003885BfE5E8e724848a'
    expect(await quote({}, { stock: { ...stock, pool: other.pool } })).toEqual(refusal('stock_unverified'))
    expect(await quote({}, { stock: { ...stock, token: unlisted } })).toEqual(refusal('stock_unverified'))
    expect(await quote({ tickSpacing: 50 })).toEqual(refusal('stock_unverified'))
    expect(await quote({ tickSpacing: 50, failOn: 'quote' })).toEqual(refusal('stock_unverified'))
  })

  it('refuses a stock mid-split by the gift price rule, and quotes one whose split the feed has caught up with', async () => {
    const flipped = { uiMultiplier: 2n * WAD, newUIMultiplier: 2n * WAD }
    expect(await quote({ newUIMultiplier: 2n * WAD, effectiveAt: T + 1n })).toEqual(refusal('multiplier_change'))
    expect(await quote({ ...flipped, effectiveAt: T })).toEqual(refusal('multiplier_change'))
    expect(await quote({ ...flipped, effectiveAt: T - 599n })).toEqual(refusal('multiplier_change'))
    expect(await quote({ ...flipped, effectiveAt: T - 600n })).toEqual(refusal('multiplier_change'))
    expect(await quote({ ...flipped, effectiveAt: T - 601n })).toMatchObject({ kind: 'quote' })
  })

  it('refuses a quote that ran the pool down to the price floor, the Metaquoter partial fill', async () => {
    expect(await quote({ sqrtPriceX96After: USDC_IN_PRICE_FLOOR })).toEqual(refusal('partial_fill'))
    expect(await quote({ sqrtPriceX96After: USDC_IN_PRICE_FLOOR - 1n })).toEqual(refusal('partial_fill'))
    expect(await quote({ sqrtPriceX96After: USDC_IN_PRICE_FLOOR + 1n })).toMatchObject({ kind: 'quote' })
  })

  it('refuses with upstream_error on a wrong chain, a failed read, a reverted quote or a mismatched block', async () => {
    expect(await quote({ chainId: 84532 })).toEqual(refusal('upstream_error'))
    for (const failOn of ['getBlockNumber', 'getBlock', 'multicall', 'slot0', 'quote', 'token'] as const) {
      expect(await quote({ failOn })).toEqual(refusal('upstream_error'))
    }
    expect(await quote({ blockNumberReturned: BLOCK - 1n })).toEqual(refusal('upstream_error'))
  })
})

type SimWorld = {
  chainId: number
  usdcAfter: bigint
  stockBefore: bigint
  stockAfter: bigint
  revertAt?: number
  transportDown?: boolean
}

type SimSeen = { account?: unknown; calls?: ReadonlyArray<unknown>; stateOverrides?: unknown }

function simClient(w: SimWorld, seen: SimSeen[] = []): MainnetReader {
  const fake = {
    getChainId: async () => w.chainId,
    simulateCalls: async (p: SimSeen) => {
      seen.push(p)
      if (w.transportDown) throw new Error('HTTP request failed. Status: 503')
      const values = [USDC_IN, w.stockBefore, '0x01', '0x02', w.usdcAfter, w.stockAfter]
      const gas = [25_000n, 25_000n, 46_000n, 130_000n, 25_000n, 25_000n]
      return {
        results: values.map((result, index) =>
          index === w.revertAt
            ? { status: 'failure', error: new Error('execution reverted: Too little received'), gasUsed: 30_000n }
            : { status: 'success', result, gasUsed: gas[index] },
        ),
      }
    },
  }
  return fake as unknown as MainnetReader
}

const delivered = (q: BuyQuote, overrides: Partial<SimWorld> = {}): SimWorld => ({
  chainId: BASE_MAINNET_CHAIN_ID,
  usdcAfter: 0n,
  stockBefore: 7n,
  stockAfter: 7n + q.amountOut,
  ...overrides,
})

type SwapChange = Partial<{
  recipient: Address
  tokenIn: Address
  tokenOut: Address
  tickSpacing: number
  sqrtPriceLimitX96: bigint
}>

function withSwap(q: BuyQuote, change: SwapChange): PurchaseToSimulate {
  const decoded = decodeFunctionData({ abi: swapRouterAbi, data: q.calls[1].data })
  if (decoded.functionName !== 'exactInputSingle') throw new Error('not a swap')
  const [params] = decoded.args
  const data = encodeFunctionData({
    abi: swapRouterAbi,
    functionName: 'exactInputSingle',
    args: [{ ...params, ...change }],
  })
  return { ...q, calls: [q.calls[0], { to: q.calls[1].to, data: withBuilderCode(data) }] }
}

const unsuffixed = (data: Hex): Hex => withoutBuilderCode(data) as Hex

describe('simulateBuy', () => {
  it('reads balances, runs the two calls and reads again, from the buyer, with only its USDC overridden', async () => {
    const q = await goodQuote()
    const seen: SimSeen[] = []
    const result = await simulateBuy(simClient(delivered(q), seen), q, buyer)
    expect(result).toEqual({
      ok: true,
      usdcSpent: USDC_IN,
      stockReceived: q.amountOut,
      gasUsed: { approve: 46_000n, swap: 130_000n },
    })
    const [sent] = seen
    expect(sent?.account).toBe(buyer)
    expect(sent?.calls).toEqual([
      { to: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [buyer] },
      { to: stock.token, abi: erc20Abi, functionName: 'balanceOf', args: [buyer] },
      q.calls[0],
      q.calls[1],
      { to: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [buyer] },
      { to: stock.token, abi: erc20Abi, functionName: 'balanceOf', args: [buyer] },
    ])
    expect(sent?.stateOverrides).toEqual([
      { address: BASE_USDC, stateDiff: [{ slot: usdcBalanceSlot(buyer), value: toHex(USDC_IN, { size: 32 }) }] },
    ])
  })

  it('is not ok when less than the minimum arrives or the USDC spent differs from the quote', async () => {
    const q = await goodQuote()
    const short = await simulateBuy(simClient(delivered(q, { stockAfter: 7n + q.minOut - 1n })), q, buyer)
    expect(short).toMatchObject({ ok: false, stockReceived: q.minOut - 1n })
    const atMin = await simulateBuy(simClient(delivered(q, { stockAfter: 7n + q.minOut })), q, buyer)
    expect(atMin).toMatchObject({ ok: true })
    const underSpent = await simulateBuy(simClient(delivered(q, { usdcAfter: 1n })), q, buyer)
    expect(underSpent).toMatchObject({ ok: false, usdcSpent: USDC_IN - 1n })
  })

  it('returns the revert of the call that failed', async () => {
    const q = await goodQuote()
    const logged: string[] = []
    expect(await simulateBuy(simClient(delivered(q, { revertAt: 3 })), q, buyer, { log: (d) => logged.push(d) })).toEqual({
      ok: false,
      failure: 'swap_reverted',
    })
    expect(logged).toEqual(['swap reverted: execution reverted: Too little received'])
    expect(await simulateBuy(simClient(delivered(q, { revertAt: 2 })), q, buyer)).toEqual({ ok: false, failure: 'approve_reverted' })
  })

  it('reports a failed RPC or a wrong chain as upstream_error', async () => {
    const q = await goodQuote()
    const down = await simulateBuy(simClient(delivered(q, { transportDown: true })), q, buyer)
    expect(down).toEqual({ ok: false, failure: 'upstream_error' })
    const wrong = await simulateBuy(simClient(delivered(q, { chainId: 1 })), q, buyer)
    expect(wrong).toEqual({ ok: false, failure: 'wrong_chain' })
  })

  it('refuses to simulate a swap that pays someone other than the buyer it simulates from', async () => {
    const q = await goodQuote()
    const seen: SimSeen[] = []
    const client = simClient(delivered(q), seen)
    expect(await simulateBuy(client, withSwap(q, { recipient: stranger }), buyer)).toEqual({ ok: false, failure: 'pays_someone_else' })
    expect(await simulateBuy(client, q, stranger)).toEqual({ ok: false, failure: 'pays_someone_else' })
    expect(seen).toHaveLength(0)
  })

  it('refuses to simulate calls that are not the purchase quoteBuy builds', async () => {
    const q = await goodQuote()
    const seen: SimSeen[] = []
    const client = simClient(delivered(q), seen)
    const approveTo = (spender: Address, amount: bigint) =>
      encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
    const tampered: PurchaseToSimulate[] = [
      { ...q, minOut: q.minOut - 1n },
      { ...q, deadline: q.deadline + 1n },
      { ...q, calls: [{ to: AERO_SWAP_ROUTER, data: q.calls[0].data }, q.calls[1]] },
      { ...q, calls: [q.calls[0], { to: AERO_METAQUOTER, data: q.calls[1].data }] },
      { ...q, calls: [{ to: BASE_USDC, data: approveTo(AERO_METAQUOTER, USDC_IN) }, q.calls[1]] },
      { ...q, calls: [{ to: BASE_USDC, data: approveTo(AERO_SWAP_ROUTER, USDC_IN + 1n) }, q.calls[1]] },
      { ...q, calls: [q.calls[1], q.calls[0]] },
      withSwap(q, { recipient: zeroAddress }),
      withSwap(q, { tokenOut: '0xb2000000000000000000003885BfE5E8e724848a' }),
      withSwap(q, { tickSpacing: 50 }),
      withSwap(q, { sqrtPriceLimitX96: 1n }),
      withSwap(q, { tokenIn: stock.token }),
      { ...q, calls: [{ ...q.calls[0], gas: 0n }, q.calls[1]] },
      { ...q, calls: [q.calls[0], { ...q.calls[1], gas: 1 as unknown as bigint }] },
      // C43: no Builder Code, the code twice, or bytes slipped in between the call and the code.
      { ...q, calls: [{ ...q.calls[0], data: unsuffixed(q.calls[0].data) }, q.calls[1]] },
      { ...q, calls: [q.calls[0], { ...q.calls[1], data: unsuffixed(q.calls[1].data) }] },
      { ...q, calls: [{ ...q.calls[0], data: withBuilderCode(q.calls[0].data) }, q.calls[1]] },
      { ...q, calls: [q.calls[0], { ...q.calls[1], data: withBuilderCode(`${unsuffixed(q.calls[1].data)}00`) }] },
    ]
    for (const bad of tampered) {
      expect(await simulateBuy(client, bad, buyer)).toEqual({ ok: false, failure: 'not_a_purchase' })
    }
    expect(seen).toHaveLength(0)
    expect(await simulateBuy(client, q, zeroAddress)).toMatchObject({ ok: false })
  })
})
