// Not covered here: Base mainnet, Aero and the real vault. quoteBuy is replaced by a fixed quote (quote.test.ts
// proves it), and a fake client stands in for the feed, the token watch reads and eth_simulateV1, keeping a
// small ledger so a bundle's balances move as the real calls would move them, and the pool's price moves by a set
// amount on the swap. So this file proves the order of the checks, every refusal code, the amountPerSlot
// rounding, the exact four calls with their Builder Code, the two simulations and the gas they set, and the
// judgement at the deadline on the pool after the swap; not how far a real swap moves a real pool, which
// prove-send shows when it runs the same code against Base mainnet and Base Sepolia.
import {
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { erc20Abi } from '../src/abi/erc20.ts'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import { AERO_SWAP_ROUTER, BASE_USDC, usd8FromSqrtPriceX96, type MainnetReader } from '../src/aero.ts'
import { carriesBuilderCode, DATA_SUFFIX, withBuilderCode, withoutBuilderCode } from '../src/builderCode.ts'
import { DECLARATION_V1_HASH } from '../src/declaration.ts'
import { moiDomain, moiTypes } from '../src/eip712.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import { quoteBuy, usdcBalanceSlot, type BuyQuote } from '../src/quote.ts'
import type { Limiter, Limiters } from '../src/ratelimit.ts'
import {
  NO_VAULT_SPENDER,
  amountPerSlotFor,
  fitsWithHeadroom,
  prepareGift,
  type SendDeps,
  type SendLogLine,
  type SendResult,
} from '../src/send.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'
import type { Store, StoreRedis } from '../src/store.ts'
import { TOKEN_WATCH_SCRIPTS, WATCHED_SCOPES, checkToken, recordReview, type WatchedScope } from '../src/tokenWatch.ts'

vi.mock('../src/quote.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/quote.ts')>()
  return { ...actual, quoteBuy: vi.fn() }
})

const MAINNET = 8453
const stock = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA') as Stock
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const buyer: Address = getAddress('0x00000000000000000000000000000000000b0b01')
const claimKey = privateKeyToAccount(`0x${'44'.repeat(32)}`)
const stranger = privateKeyToAccount(`0x${'55'.repeat(32)}`)
const T = 2_000_000_000n
const LATEST = 58_400_010n
const QUOTE_BLOCK = 58_400_011n
const WAD = 10n ** 18n
// At sqrtPriceX96 = 2^96 the pool's mid is exactly $100 a token, the same as the feed's answer.
const PRICE_USD8 = 10_000_000_000n
const FAIR_SQRT = 1n << 96n
const USDC_IN = 50_000_000n
const AMOUNT_OUT = 50_000_000n
const MIN_OUT = 49_500_000n
const APPROVE_NEEDS = 30_000n
const HOUR = 3_600n
const CREATE_NEEDS = 150_000n

class FakeRedis {
  readonly strings = new Map<string, string>()
  failing = false
  eval = async (script: string, keys: string[], args: unknown[]) => {
    const [first = '', second = '', third = ''] = keys
    if (script === TOKEN_WATCH_SCRIPTS.review) {
      const previous = this.strings.get(second)
      this.strings.set(first, String(args[0]))
      this.strings.delete(second)
      this.strings.delete(third)
      return previous ?? ''
    }
    if (script === TOKEN_WATCH_SCRIPTS.lift) {
      if (this.strings.get(first) !== args[0] || this.strings.get(second) !== args[1]) return 'changed'
      this.strings.set(first, String(args[2]))
      this.strings.delete(second)
      return 'lifted'
    }
    throw new Error('ERR unknown script')
  }
  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }
  get = async (key: string) => {
    if (this.failing) throw new Error('The operation was aborted due to timeout')
    return this.strings.get(key) ?? null
  }
  set = async (key: string, value: string, opts?: { nx?: boolean }) => {
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }
}

type World = {
  now: bigint
  uiMultiplier: bigint
  feedUpdatedAt: bigint
  poolSqrt: bigint
  /** The pool's sqrtPriceX96 once the swap has run; the pool does not move when unset. */
  poolSqrtAfter?: bigint
  paused: boolean
  amountOut: bigint
  createReverts: boolean
  simulateDown: boolean
  vaultOwed: bigint
  vaultBalance: bigint
  simulations: Array<{ calls: ReadonlyArray<Record<string, unknown>>; stateOverrides?: unknown; blockNumber?: bigint }>
}

function world(more: Partial<World> = {}): World {
  return {
    now: T,
    uiMultiplier: WAD,
    feedUpdatedAt: T - 600n,
    poolSqrt: FAIR_SQRT,
    paused: false,
    amountOut: AMOUNT_OUT,
    createReverts: false,
    simulateDown: false,
    vaultOwed: 7_000n,
    vaultBalance: 7_000n,
    simulations: [],
    ...more,
  }
}

const createdTopics = (giftId: bigint) =>
  encodeEventTopics({ abi: giftVaultAbi, eventName: 'GiftCreated', args: { giftId, token: stock.token, sender: buyer } }) as Hex[]

function fakeClient(w: World): MainnetReader {
  const policyIds: Record<WatchedScope, bigint> = { sender: 11n, receiver: 12n, executor: 13n, seizeExempt: 129n }
  const readContract = async ({ functionName, args = [] }: { functionName: string; args?: readonly unknown[] }) => {
    switch (functionName) {
      case 'policyId':
        return policyIds[(Object.keys(WATCHED_SCOPES) as WatchedScope[]).find((s) => WATCHED_SCOPES[s] === args[0]) as WatchedScope]
      case 'isPaused':
        return w.paused
      case 'uiMultiplier':
      case 'newUIMultiplier':
        return w.uiMultiplier
      case 'latestRoundData':
        return [7n, PRICE_USD8, w.feedUpdatedAt, w.feedUpdatedAt, 7n]
      case 'effectiveAt':
        return 0n
      case 'isAuthorized':
        return true
      case 'balanceOf':
        return w.vaultBalance
      case 'liabilities':
        return w.vaultOwed
      default:
        throw new Error(`unexpected read ${functionName}`)
    }
  }
  const multicall = async ({ contracts }: { contracts: Array<{ address: string; functionName: string }> }) =>
    contracts.map(({ address, functionName }) => {
      if (functionName === 'slot0') return [w.poolSqrt, 0, 0, 1, 1, true]
      if (functionName === 'uiMultiplier' || functionName === 'newUIMultiplier') return w.uiMultiplier
      if (functionName === 'effectiveAt') return 0n
      if (address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, T - 1_000_000n, T, 1n]
      if (address === stock.feed) return [7n, PRICE_USD8, w.feedUpdatedAt, w.feedUpdatedAt, 7n]
      throw new Error(`unexpected multicall ${functionName}`)
    })
  // A small ledger: the swap pays the buyer, createGift pulls exactly the gift into the vault and emits its event.
  const simulateCalls = async (p: { calls: ReadonlyArray<Record<string, unknown>>; stateOverrides?: unknown; blockNumber?: bigint }) => {
    w.simulations.push(p)
    if (w.simulateDown) throw new Error('HTTP request failed. Status: 503')
    const balances = new Map<string, bigint>([
      [`${BASE_USDC}:${buyer}`.toLowerCase(), p.stateOverrides === undefined ? 0n : USDC_IN],
      [`${stock.token}:${buyer}`.toLowerCase(), 0n],
      [`${stock.token}:${vault}`.toLowerCase(), w.vaultBalance],
    ])
    let owed = w.vaultOwed
    let poolSqrt = w.poolSqrt
    const key = (token: unknown, account: unknown) => `${String(token)}:${String(account)}`.toLowerCase()
    const move = (token: Address, from: Address, to: Address, amount: bigint) => {
      balances.set(key(token, from), (balances.get(key(token, from)) ?? 0n) - amount)
      balances.set(key(token, to), (balances.get(key(token, to)) ?? 0n) + amount)
    }
    const results = p.calls.map((call) => {
      if ('abi' in call) {
        if (call.functionName === 'slot0') return { status: 'success', result: [poolSqrt, 0, 0, 1, 1, true], gasUsed: 25_000n, logs: [] }
        const args = call.args as readonly unknown[]
        const result = call.functionName === 'liabilities' ? owed : (balances.get(key(call.to, args[0])) ?? 0n)
        return { status: 'success', result, gasUsed: 25_000n, logs: [] }
      }
      const to = call.to as Address
      const body = withoutBuilderCode(call.data as Hex)
      const gas = call.gas as bigint | undefined
      const outOfGas = (needs: bigint) => gas !== undefined && gas < needs
      const revert = { status: 'failure', error: new ContractFunctionRevertedError({ abi: giftVaultAbi, data: '0x', functionName: 'createGift' }), gasUsed: 1n, logs: [] }
      if (body === undefined) return revert
      if (to === BASE_USDC) return { status: 'success', result: '0x', gasUsed: 46_000n, logs: [] }
      if (to === AERO_SWAP_ROUTER) {
        move(BASE_USDC, buyer, AERO_SWAP_ROUTER, USDC_IN)
        balances.set(key(stock.token, buyer), (balances.get(key(stock.token, buyer)) ?? 0n) + w.amountOut)
        poolSqrt = w.poolSqrtAfter ?? w.poolSqrt
        return { status: 'success', result: '0x', gasUsed: 130_000n, logs: [] }
      }
      if (to === stock.token) return outOfGas(APPROVE_NEEDS) ? revert : { status: 'success', result: '0x', gasUsed: APPROVE_NEEDS, logs: [] }
      if (to === vault) {
        if (w.createReverts || outOfGas(CREATE_NEEDS)) return revert
        const decoded = decodeFunctionData({ abi: giftVaultAbi, data: body })
        if (decoded.functionName !== 'createGift') return revert
        const [params] = decoded.args
        const total = params.amountPerSlot * BigInt(params.slots)
        move(stock.token, buyer, vault, total)
        owed += total
        const data = encodeAbiParameters(
          [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
          [params.claimKey, params.amountPerSlot, params.slots, params.opensAt, params.expiry, params.gateToken, params.gateMin],
        )
        return { status: 'success', result: '0x', gasUsed: CREATE_NEEDS, logs: [{ address: vault, topics: createdTopics(41n), data }] }
      }
      return revert
    })
    return { results }
  }
  return {
    getChainId: async () => MAINNET,
    getBlockNumber: async () => LATEST,
    getBlock: async ({ blockNumber }: { blockNumber?: bigint }) => ({ number: blockNumber ?? LATEST, timestamp: w.now }),
    readContract,
    multicall,
    simulateCalls,
  } as unknown as MainnetReader
}

function fixedQuote(amountOut = AMOUNT_OUT): BuyQuote {
  const minOut = (amountOut * 99n) / 100n
  return {
    kind: 'quote',
    blockNumber: QUOTE_BLOCK,
    amountOut,
    minOut,
    deadline: T + 300n,
    priceImpactBps: 10n,
    calls: [
      { to: BASE_USDC, data: withBuilderCode(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [AERO_SWAP_ROUTER, USDC_IN] })), gas: 55_200n },
      { to: AERO_SWAP_ROUTER, data: withBuilderCode('0x414bf389'), gas: 195_002n },
    ],
    gasEstimate: { approve: 46_000n, swap: 130_001n },
    gasPath: 'estimate',
    simulated: { usdcSpent: USDC_IN, stockReceived: amountOut, gasUsed: { approve: 41_000n, swap: 120_000n } },
  }
}

async function keyProofFor(signer = claimKey, onVault: Address = vault): Promise<Hex> {
  return signer.signTypedData({ domain: moiDomain(MAINNET, onVault), types: moiTypes, primaryType: 'KeyProof', message: { sender: buyer } })
}

async function giftRequest(over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return {
    chainId: MAINNET,
    stock: stock.token,
    usdcIn: USDC_IN.toString(),
    buyer,
    slots: 1,
    claimKey: claimKey.address,
    keyProof: await keyProofFor(),
    opensAt: '0',
    expiry: (T + 7n * 86_400n).toString(),
    gateToken: zeroAddress,
    gateMin: '0',
    sealedNote: '0x',
    declarationHash: DECLARATION_V1_HASH,
    ...over,
  }
}

const CLIENT_IP = '203.0.113.7'
const germany = { headers: new Headers({ 'x-vercel-ip-country': 'DE' }), clientIp: CLIENT_IP }

type LimitAnswer = 'limited' | 'timeout' | 'throw'
type LimitAnswers = Partial<Record<keyof Limiters, LimitAnswer>>

// Limiters that only record what they were asked to count, and answer as told.
function fakeLimiters(asked: string[], answers: LimitAnswers): Limiters {
  const one = (name: keyof Limiters): Limiter => ({
    limit: async (identifier: string) => {
      asked.push(`${name} ${identifier}`)
      const answer = answers[name]
      if (answer === 'throw') throw new Error('the store is down')
      const base = { success: answer !== 'limited', limit: 1, remaining: 0, reset: 0, pending: Promise.resolve() }
      return answer === 'timeout' ? { ...base, reason: 'timeout' as const } : base
    },
  })
  return {
    client: one('client'),
    clientAggregate: one('clientAggregate'),
    clientIpv4Aggregate: one('clientIpv4Aggregate'),
    identity: one('identity'),
    gift: one('gift'),
    send: one('send'),
  }
}

type Setup = { w: World; deps: SendDeps; logs: SendLogLine[]; redis: FakeRedis; limits: string[] }

async function setup(more: Partial<World> = {}, onVault: Address | null = vault, reviewed = true, answers: LimitAnswers = {}): Promise<Setup> {
  const w = world(more)
  const redis = new FakeRedis()
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: 'moi:t:' }
  const client = fakeClient(w)
  if (reviewed) await recordReview({ client, chainId: MAINNET, vault: onVault, store }, stock.token, 1n)
  const logs: SendLogLine[] = []
  const limits: string[] = []
  const limiters = fakeLimiters(limits, answers)
  return { w, redis, logs, limits, deps: { mainnetClient: client, vault: onVault, store, limiters, log: (line) => logs.push(line) } }
}

const refused = (code: string) => ({ kind: 'refuse', code })

// The sqrtPriceX96 whose pool mid is exactly `usd8`, so a gap lands on a whole basis point.
function sqrtFor(usd8: bigint): bigint {
  const target = ((10n ** 10n) << 192n) / usd8
  let x = target
  let y = (x + 1n) / 2n
  while (y < x) {
    x = y
    y = (x + target / x) / 2n
  }
  for (const candidate of [x, x - 1n, x + 1n]) if (usd8FromSqrtPriceX96(candidate) === usd8) return candidate
  throw new Error(`no sqrtPriceX96 gives exactly ${usd8}`)
}

beforeEach(() => {
  vi.mocked(quoteBuy).mockResolvedValue(fixedQuote())
})

afterEach(() => {
  vi.mocked(quoteBuy).mockReset()
})

describe('amountPerSlotFor and fitsWithHeadroom', () => {
  it('splits the minimum out per slot, rounding down, so the gift never needs more than was bought', () => {
    expect(amountPerSlotFor(10_000_001n, 3)).toBe(3_333_333n)
    expect(amountPerSlotFor(2n, 3)).toBe(0n)
    expect(amountPerSlotFor(49_500_000n, 1)).toBe(49_500_000n)
    expect(() => amountPerSlotFor(1n, 0)).toThrow(RangeError)
  })

  it('a gift fits only when 105 percent of its value, rounded up, is within $105 for one friend and $1,050 for a drop', () => {
    // $100.00 raised by 5 percent is exactly $105.00; one unit more rounds up past it.
    expect(fitsWithHeadroom(1, 10_000_000_000n, 10_000_000_000n)).toBe(true)
    expect(fitsWithHeadroom(1, 10_000_000_001n, 10_000_000_001n)).toBe(false)
    expect(fitsWithHeadroom(5, 20_000_000_000n, 100_000_000_000n)).toBe(true)
    expect(fitsWithHeadroom(5, 20_000_000_000n, 100_000_000_001n)).toBe(false)
  })

  it('a $100 purchase whose minimum out is worth $99.50 fits with its headroom', () => {
    expect(fitsWithHeadroom(1, 9_950_000_000n, 9_950_000_000n)).toBe(true)
  })
})

describe('prepareGift on a chain with a vault', () => {
  it('hands over all four calls, each ending with the Builder Code, proven by a second simulation at their gas', async () => {
    const { deps, w, logs } = await setup()
    const result = await prepareGift(deps, await giftRequest({ slots: 3 }), germany)
    if (result.kind !== 'bundle') throw new Error(`expected a bundle, got ${result.code}`)
    expect(result).toMatchObject({ kind: 'bundle', blockNumber: QUOTE_BLOCK, minOut: MIN_OUT, slots: 3, amountPerSlot: 16_500_000n, total: 49_500_000n })
    const [usdcApprove, swap, stockApprove, create] = result.calls
    expect([usdcApprove, swap]).toEqual(fixedQuote().calls)
    for (const call of result.calls) {
      expect(call.data.endsWith(DATA_SUFFIX.slice(2))).toBe(true)
      expect(carriesBuilderCode(call.data)).toBe(true)
    }
    expect(stockApprove.to).toBe(stock.token)
    expect(decodeFunctionData({ abi: erc20Abi, data: withoutBuilderCode(stockApprove.data) as Hex }).args).toEqual([vault, 49_500_000n])
    expect(create.to).toBe(vault)
    const decoded = decodeFunctionData({ abi: giftVaultAbi, data: withoutBuilderCode(create.data) as Hex })
    expect(decoded.args).toEqual([
      {
        token: stock.token,
        amountPerSlot: 16_500_000n,
        slots: 3,
        claimKey: claimKey.address,
        opensAt: 0n,
        expiry: T + 7n * 86_400n,
        gateToken: zeroAddress,
        gateMin: 0n,
        sealedNote: '0x',
      },
      await keyProofFor(),
    ])
    expect([stockApprove.gas, create.gas]).toEqual([36_000n, 180_000n])
    // Two runs on the quote block with only the buyer's USDC overridden; the second at exactly the gas handed over.
    expect(w.simulations).toHaveLength(2)
    expect(w.simulations.every((s) => s.blockNumber === QUOTE_BLOCK)).toBe(true)
    expect(w.simulations[1]?.stateOverrides).toEqual([
      { address: BASE_USDC, stateDiff: [{ slot: usdcBalanceSlot(buyer), value: `0x${USDC_IN.toString(16).padStart(64, '0')}` }] },
    ])
    expect(w.simulations[1]?.calls.slice(4, 8)).toEqual(result.calls)
    // Each run ends by reading the pinned pool after the swap.
    for (const s of w.simulations) expect(s.calls.at(-1)).toMatchObject({ to: stock.pool, functionName: 'slot0' })
    expect(logs).toEqual([
      expect.objectContaining({
        event: 'send_bundled',
        simulated: expect.objectContaining({
          usdcSpent: USDC_IN.toString(),
          vaultStockChange: '49500000',
          liabilitiesChange: '49500000',
          poolMidAfterUsd8: PRICE_USD8.toString(),
        }),
      }),
    ])
  })

  it('bad_key_proof: signed by another key, or for another vault', async () => {
    const { deps } = await setup()
    expect(await prepareGift(deps, await giftRequest({ keyProof: await keyProofFor(stranger) }), germany)).toEqual(refused('bad_key_proof'))
    const elsewhere = getAddress('0x000000000000000000000000000000000000cafe')
    expect(await prepareGift(deps, await giftRequest({ keyProof: await keyProofFor(claimKey, elsewhere) }), germany)).toEqual(
      refused('bad_key_proof'),
    )
  })

  it('simulation_failed: createGift reverts, or the swap delivers under the minimum, and nothing is handed over', async () => {
    const reverts = await setup({ createReverts: true })
    expect(await prepareGift(reverts.deps, await giftRequest(), germany)).toEqual(refused('simulation_failed'))
    expect(reverts.logs[0]?.detail).toContain('createGift reverted')
    const short = await setup({ amountOut: MIN_OUT - 1n })
    expect(await prepareGift(short.deps, await giftRequest(), germany)).toEqual(refused('simulation_failed'))
  })

  it('upstream_error: the simulation cannot run, and the RPC words stay in the log', async () => {
    const { deps, logs } = await setup({ simulateDown: true })
    const result = await prepareGift(deps, await giftRequest(), germany)
    expect(result).toEqual(refused('upstream_error'))
    expect(JSON.stringify(result, (_, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('HTTP')
    expect(logs[0]?.detail).toBe('HTTP request failed. Status: 503')
  })
})

describe('prepareGift on Base mainnet with no vault yet', () => {
  it('a pool pushed past the limit by the swap is refused there too, after the simulation', async () => {
    const { deps, w } = await setup({ feedUpdatedAt: T - 30n * HOUR, poolSqrt: sqrtFor(10_400_000_000n), poolSqrtAfter: sqrtFor(10_712_000_000n) }, null)
    expect(await prepareGift(deps, await giftRequest({ keyProof: `0x${'11'.repeat(65)}` }), germany)).toEqual(refused('pool_unfair'))
    expect(w.simulations).toHaveLength(1)
  })

  it('simulates through the stock approval to the stand-in spender and answers vault_not_deployed', async () => {
    const { deps, w, logs } = await setup({}, null)
    expect(await prepareGift(deps, await giftRequest({ keyProof: `0x${'11'.repeat(65)}` }), germany)).toEqual(refused('vault_not_deployed'))
    expect(w.simulations).toHaveLength(1)
    expect(w.simulations[0]?.calls.at(-1)).toMatchObject({ to: stock.pool, functionName: 'slot0' })
    const sent = w.simulations[0]?.calls.slice(2, 5) ?? []
    expect(sent.map((c) => c.to)).toEqual([BASE_USDC, AERO_SWAP_ROUTER, stock.token])
    expect(decodeFunctionData({ abi: erc20Abi, data: withoutBuilderCode(sent[2]?.data as Hex) as Hex }).args).toEqual([NO_VAULT_SPENDER, MIN_OUT])
    expect(logs).toEqual([
      expect.objectContaining({
        event: 'send_no_vault',
        code: 'vault_not_deployed',
        simulated: {
          usdcSpent: USDC_IN.toString(),
          stockReceived: AMOUNT_OUT.toString(),
          stockApproveGasUsed: APPROVE_NEEDS.toString(),
          poolMidAfterUsd8: PRICE_USD8.toString(),
        },
      }),
    ])
  })
})

describe('prepareGift send ceiling (C29)', () => {
  const limited = (answers: LimitAnswers) => setup({}, vault, true, answers)

  it('counts one send on the caller address and the /24 around it, in that order, and never on the request ceiling', async () => {
    const s = await setup()
    expect((await prepareGift(s.deps, await giftRequest(), germany)).kind).toBe('bundle')
    expect(s.limits).toEqual([`send send:${CLIENT_IP}`, 'clientIpv4Aggregate net:203.0.113.0/24'])
  })

  it('counts an IPv6 caller on its /64 and the /48 around it', async () => {
    const s = await setup()
    expect((await prepareGift(s.deps, await giftRequest(), { ...germany, clientIp: '2001:db8:abcd:12::9' })).kind).toBe('bundle')
    expect(s.limits).toEqual(['send send:2001:db8:abcd:12::/64', 'clientAggregate net:2001:db8:abcd::/48'])
  })

  it('rate_limited: an address over its send ceiling is refused before the /24 is counted or the chain is read', async () => {
    const s = await limited({ send: 'limited' })
    const getBlock = vi.spyOn(s.deps.mainnetClient, 'getBlock')
    expect(await prepareGift(s.deps, await giftRequest(), germany)).toEqual(refused('rate_limited'))
    expect(s.limits).toEqual([`send send:${CLIENT_IP}`])
    expect(getBlock).not.toHaveBeenCalled()
    expect(quoteBuy).not.toHaveBeenCalled()
    expect(s.w.simulations).toHaveLength(0)
    expect(s.logs).toEqual([{ event: 'send_refused', code: 'rate_limited', detail: 'client_address', stock: stock.ticker }])
  })

  it('rate_limited: a /24 or a /48 over its ceiling, before the chain is read', async () => {
    const v4 = await limited({ clientIpv4Aggregate: 'limited' })
    expect(await prepareGift(v4.deps, await giftRequest(), germany)).toEqual(refused('rate_limited'))
    const v6 = await limited({ clientAggregate: 'limited' })
    expect(await prepareGift(v6.deps, await giftRequest(), { ...germany, clientIp: '2001:db8:abcd:12::9' })).toEqual(refused('rate_limited'))
    expect(quoteBuy).not.toHaveBeenCalled()
  })

  it.each(['throw', 'timeout'] as const)('store_unavailable when the limit check answers with a %s, never a pass', async (answer) => {
    const s = await limited({ send: answer })
    expect(await prepareGift(s.deps, await giftRequest(), germany)).toEqual(refused('store_unavailable'))
    expect(quoteBuy).not.toHaveBeenCalled()
    expect(s.logs[0]).toMatchObject({ code: 'store_unavailable', detail: 'rate_limit' })
  })

  it.each([
    ['no address', ''],
    ['a word', 'unknown'],
    ['a forwarded list', '203.0.113.7, 10.0.0.1'],
    ['an address with a port', '203.0.113.7:443'],
  ])('rate_limited when the platform gave %s, and nothing is counted or read', async (_, clientIp) => {
    const s = await setup()
    expect(await prepareGift(s.deps, await giftRequest(), { ...germany, clientIp })).toEqual(refused('rate_limited'))
    expect(s.limits).toEqual([])
    expect(quoteBuy).not.toHaveBeenCalled()
    expect(s.logs[0]).toMatchObject({ code: 'rate_limited', detail: 'no_client_address' })
  })

  it('rate_limited when the address is not a string at all', async () => {
    const s = await setup()
    const meta = { ...germany, clientIp: undefined } as unknown as typeof germany
    expect(await prepareGift(s.deps, await giftRequest(), meta)).toEqual(refused('rate_limited'))
    expect(s.limits).toEqual([])
  })

  it('a request a local check refuses is never counted, so junk costs no store command', async () => {
    const stranger = privateKeyToAccount(`0x${'77'.repeat(32)}`)
    const cases: Array<[string, Record<string, unknown>, typeof germany]> = [
      ['bad_request', await giftRequest({ slots: 0 }), germany],
      ['blocked_place', await giftRequest(), { ...germany, headers: new Headers({ 'x-vercel-ip-country': 'US' }) }],
      ['declaration_required', await giftRequest({ declarationHash: `0x${'00'.repeat(32)}` }), germany],
      ['quote_refused:stock_unverified', await giftRequest({ stock: '0xb2000000000000000000003885BfE5E8e724848a' }), germany],
      ['gate_token_not_listed', await giftRequest({ slots: 5, gateToken: vault, gateMin: '1' }), germany],
      ['bad_key_proof', await giftRequest({ keyProof: await keyProofFor(stranger) }), germany],
    ]
    for (const [code, request, meta] of cases) {
      const s = await setup()
      expect(await prepareGift(s.deps, request, meta)).toEqual(refused(code))
      expect(s.limits).toEqual([])
    }
  })

  it('a send the token watch then refuses was still counted: the work it cost is what the ceiling is for', async () => {
    const s = await setup({}, vault, false)
    expect(await prepareGift(s.deps, await giftRequest(), germany)).toEqual(refused('token_under_review'))
    expect(s.limits).toHaveLength(2)
  })
})

describe('prepareGift refusals', () => {
  const run = async (request: Record<string, unknown>, s?: Setup, meta = germany): Promise<SendResult> =>
    prepareGift((s ?? (await setup())).deps, request, meta)

  it.each([
    ['an extra field', { extra: 1 }],
    ['Base Sepolia', { chainId: 84532 }],
    ['a malformed buyer', { buyer: '0x1234' }],
    ['zero slots', { slots: 0 }],
    ['501 slots', { slots: 501 }],
    ['a fractional amount', { usdcIn: '1.5' }],
    ['the zero claim key', { claimKey: zeroAddress }],
    ['a short key proof', { keyProof: '0x1234' }],
    ['a note over 512 bytes', { sealedNote: `0x${'ab'.repeat(513)}` }],
    ['an expiry past uint64', { expiry: (2n ** 64n).toString() }],
  ])('bad_request: %s', async (_, change) => {
    expect(await run(await giftRequest(change))).toEqual(refused('bad_request'))
  })

  it('blocked_place: a blocked country, or no platform country at all', async () => {
    expect(await run(await giftRequest(), undefined, { ...germany, headers: new Headers({ 'x-vercel-ip-country': 'US' }) })).toEqual(
      refused('blocked_place'),
    )
    expect(await run(await giftRequest(), undefined, { ...germany, headers: new Headers() })).toEqual(refused('blocked_place'))
  })

  it('declaration_required: any hash but the current declaration', async () => {
    expect(await run(await giftRequest({ declarationHash: `0x${'00'.repeat(32)}` }))).toEqual(refused('declaration_required'))
  })

  it('quote_refused:stock_unverified: a token that is not a launch stock, before the token watch or a quote', async () => {
    const s = await setup()
    expect(await run(await giftRequest({ stock: '0xb2000000000000000000003885BfE5E8e724848a' }), s)).toEqual(
      refused('quote_refused:stock_unverified'),
    )
    expect(quoteBuy).not.toHaveBeenCalled()
  })

  it('gate_token_not_listed: a holders-only gift gated on a token that is not on our list', async () => {
    expect(await run(await giftRequest({ slots: 5, gateToken: vault, gateMin: '1' }))).toEqual(refused('gate_token_not_listed'))
  })

  it('too_little_each: a $50 drop for 51 people, before anything is counted or read; for 50 people it goes through', async () => {
    const s = await setup()
    expect(await run(await giftRequest({ slots: 51 }), s)).toEqual(refused('too_little_each'))
    expect(s.limits).toEqual([])
    expect(quoteBuy).not.toHaveBeenCalled()
    expect(s.w.simulations).toHaveLength(0)
    expect(await run(await giftRequest({ slots: 50 }))).toMatchObject({ kind: 'bundle', slots: 50 })
  })

  it('too_little_each is for drops only: a personal gift under $1 is not refused for it', async () => {
    vi.mocked(quoteBuy).mockResolvedValue({ kind: 'refuse', reason: 'bad_amount' })
    expect(await run(await giftRequest({ usdcIn: '500000' }))).toEqual(refused('quote_refused:bad_amount'))
  })

  it('token_under_review: no review yet, or a watched value changed, and no quote is asked for', async () => {
    expect(await run(await giftRequest(), await setup({}, vault, false))).toEqual(refused('token_under_review'))
    const changed = await setup()
    changed.w.paused = true
    expect(await run(await giftRequest(), changed)).toEqual(refused('token_under_review'))
    expect(quoteBuy).not.toHaveBeenCalled()
  })

  it('pricing_hold: a dividend-style multiplier tick holds a send but not a claim, and lifts once the feed updates', async () => {
    const s = await setup()
    s.w.uiMultiplier = 1_000_500_389_301_980_219n
    expect(await run(await giftRequest(), s)).toEqual(refused('pricing_hold'))
    expect(quoteBuy).not.toHaveBeenCalled()
    // The approver refuses claims only on 'under_review'; a pricing hold leaves them open.
    const watch = { client: s.deps.mainnetClient, chainId: MAINNET, vault, store: s.deps.store }
    expect(await checkToken(watch, stock.token, { number: LATEST, timestamp: T })).toBe('pricing_hold')
    s.w.now = T + 1_000n
    s.w.feedUpdatedAt = T + 400n
    vi.mocked(quoteBuy).mockResolvedValue({ ...fixedQuote(), deadline: T + 1_300n })
    expect((await run(await giftRequest(), s)).kind).toBe('bundle')
  })

  it('store_unavailable: the token watch cannot read the store', async () => {
    const s = await setup()
    s.redis.failing = true
    expect(await run(await giftRequest(), s)).toEqual(refused('store_unavailable'))
  })

  it("quote_refused:<reason>: the quote's own refusal, as a code", async () => {
    vi.mocked(quoteBuy).mockResolvedValue({ kind: 'refuse', reason: 'impact_too_high' })
    expect(await run(await giftRequest())).toEqual(refused('quote_refused:impact_too_high'))
  })

  it('price_unavailable: a feed answer older than 96 hours', async () => {
    expect(await run(await giftRequest(), await setup({ feedUpdatedAt: T - 400_000n }))).toEqual(refused('price_unavailable'))
  })

  it('pool_unfair: the pool 23 percent off a fresh feed, and off a feed on the 96 hour basis', async () => {
    const offSqrt = (FAIR_SQRT * 9n) / 10n
    expect(await run(await giftRequest(), await setup({ poolSqrt: offSqrt }))).toEqual(refused('pool_unfair'))
    expect(await run(await giftRequest(), await setup({ poolSqrt: offSqrt, feedUpdatedAt: T - 100_000n }))).toEqual(refused('pool_unfair'))
  })

  it('bad_amount: a minimum out smaller than the slot count', async () => {
    vi.mocked(quoteBuy).mockResolvedValue({ ...fixedQuote(), minOut: 2n })
    expect(await run(await giftRequest({ slots: 3 }))).toEqual(refused('bad_amount'))
  })

  it('too_close_to_cap: a personal gift worth $101 has no 5 percent headroom under $105', async () => {
    vi.mocked(quoteBuy).mockResolvedValue(fixedQuote(102_020_203n))
    expect(await run(await giftRequest())).toEqual(refused('too_close_to_cap'))
  })

  it('price_unavailable: a quote whose deadline is before its own block', async () => {
    vi.mocked(quoteBuy).mockResolvedValue({ ...fixedQuote(), deadline: T - 1n })
    expect(await run(await giftRequest())).toEqual(refused('price_unavailable'))
  })

  it('every refusal is a kind and a fixed code, and nothing else', async () => {
    const s = await setup({ createReverts: true })
    const result = await prepareGift(s.deps, await giftRequest(), germany)
    expect(Object.keys(result).sort()).toEqual(['code', 'kind'])
  })
})

describe('prepareGift judges the gift as the vault and the value rule will see it', () => {
  const at = async (more: Partial<World>) => {
    const s = await setup(more)
    return { s, result: await prepareGift(s.deps, await giftRequest(), germany) }
  }

  it('a feed 30 h old, the pool 4 percent above it and a buy that lifts it 3 percent more: refused, nothing handed over', async () => {
    const { s, result } = await at({ feedUpdatedAt: T - 30n * HOUR, poolSqrt: sqrtFor(10_400_000_000n), poolSqrtAfter: sqrtFor(10_712_000_000n) })
    expect(result).toEqual(refused('pool_unfair'))
    expect(s.logs[0]?.detail).toBe('at_creation_pool_disagrees')
    expect(s.w.simulations).toHaveLength(2)
  })

  it('on the 96 hour basis the pool after the swap may sit 475 bps from the feed, not 476', async () => {
    const weekend = { feedUpdatedAt: T - 30n * HOUR, poolSqrt: sqrtFor(10_400_000_000n) }
    expect((await at({ ...weekend, poolSqrtAfter: sqrtFor(10_475_000_000n) })).result.kind).toBe('bundle')
    const over = await at({ ...weekend, poolSqrtAfter: sqrtFor(10_476_000_000n) })
    expect(over.result).toEqual(refused('pool_unfair'))
    expect(over.s.logs[0]?.detail).toBe('at_creation_pool_headroom')
  })

  it('an honest weekend gift: a feed 60 h old, the pool 1 percent above and a buy of half a percent, is handed over', async () => {
    const { result } = await at({ feedUpdatedAt: T - 60n * HOUR, poolSqrt: sqrtFor(10_100_000_000n), poolSqrtAfter: sqrtFor(10_150_000_000n) })
    expect(result).toMatchObject({ kind: 'bundle', amountPerSlot: MIN_OUT, valueUsd8: { total: 4_950_000_000n } })
  })

  it('a feed 95 h 58 min old is refused at the send, before any simulation, because it is stale by the deadline', async () => {
    const { s, result } = await at({ feedUpdatedAt: T - 95n * HOUR - 58n * 60n })
    expect(result).toEqual(refused('price_unavailable'))
    expect(s.logs[0]?.detail).toBe('at_creation_stale')
    expect(s.w.simulations).toHaveLength(0)
  })

  it('a feed 23 h 58 min old leaves the 24 hour basis by the deadline, so the pool after the swap is held to 475 bps', async () => {
    const { s, result } = await at({ feedUpdatedAt: T - 23n * HOUR - 58n * 60n, poolSqrt: sqrtFor(10_400_000_000n), poolSqrtAfter: sqrtFor(10_480_000_000n) })
    expect(result).toEqual(refused('pool_unfair'))
    expect(s.logs[0]?.detail).toBe('at_creation_pool_headroom')
  })

  it('on the 24 hour basis the value rule ignores the pool, so a 7 percent gap after the swap is still handed over', async () => {
    const { result } = await at({ poolSqrt: sqrtFor(10_400_000_000n), poolSqrtAfter: sqrtFor(10_700_000_000n) })
    expect(result.kind).toBe('bundle')
  })

  it('a personal gift whose minimum out is worth $99.50 is handed over with its headroom', async () => {
    vi.mocked(quoteBuy).mockResolvedValue(fixedQuote(100_505_051n))
    const { result } = await at({ amountOut: 100_505_051n })
    expect(result).toMatchObject({ kind: 'bundle', minOut: 99_500_000n, valueUsd8: { total: 9_950_000_000n } })
  })

  it('the cap is held at the pool price after the swap: a $95 gift fits at a pool 4 percent up, not at 5.3 percent', async () => {
    vi.mocked(quoteBuy).mockResolvedValue(fixedQuote(95_959_596n))
    const pushed = await at({ amountOut: 95_959_596n, poolSqrt: sqrtFor(10_400_000_000n), poolSqrtAfter: sqrtFor(10_530_000_000n) })
    expect(pushed.result).toEqual(refused('too_close_to_cap'))
    expect(pushed.s.w.simulations).toHaveLength(2)
    expect((await at({ amountOut: 95_959_596n, poolSqrt: sqrtFor(10_400_000_000n) })).result.kind).toBe('bundle')
  })

  it('a pool below the feed never lowers the value the cap is held at', async () => {
    // Valued at the pool 2 percent below the feed, a $101 gift would look like $98.98 and pass; at the feed it does not.
    vi.mocked(quoteBuy).mockResolvedValue(fixedQuote(100_000_000n))
    expect((await at({ amountOut: 100_000_000n, poolSqrt: sqrtFor(9_700_000_000n), poolSqrtAfter: sqrtFor(9_800_000_000n) })).result.kind).toBe('bundle')
    vi.mocked(quoteBuy).mockResolvedValue(fixedQuote(102_020_203n))
    expect((await at({ amountOut: 102_020_203n, poolSqrt: sqrtFor(9_700_000_000n), poolSqrtAfter: sqrtFor(9_800_000_000n) })).result).toEqual(refused('too_close_to_cap'))
  })
})
