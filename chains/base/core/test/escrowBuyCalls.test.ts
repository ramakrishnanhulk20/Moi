// Not covered here: Base mainnet and any real wallet. A fake node behind viem's custom transport answers the gas
// estimate and the eth_simulateV1 block, with a buyAndGift that behaves like the vault behind Aero's fee hook (it
// fails below a set gas limit), so this file proves the bytes each shape carries, the gas rule and every refusal, not
// how the real vault, USDC or the hook answer today. A separate live run, not part of this suite, simulates both
// shapes on the deployed vault. The batch encodings below are the three wallet batch calls Moi has met; a wallet
// that encodes its batch another way is not covered.
import {
  concat,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  parseAbi,
  size,
  slice,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type StateOverride,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import vectors from '../../contracts/test/vectors/v3-base.json' with { type: 'json' }
import { buyNonce, poolRoute, receiveWithAuthorizationTypedData, recoverStrict, termsHash, type GiftTerms } from '@moi/escrow/typedData'
import { erc20Abi } from '../src/abi/erc20.ts'
import { BASE_USDC } from '../src/aero.ts'
import { carriesBuilderCode, DATA_SUFFIX, withBuilderCode } from '../src/builderCode.ts'
import { usdcAllowanceSlot, usdcBalanceSlot } from '../src/quote.ts'
import { LAUNCH_STOCKS, type Stock } from '../src/stocks.ts'
import { b20GiftVaultAbi } from '../src/escrow/abi.ts'
import {
  BUY_GAS_CAP,
  allowanceBatch,
  relayedBuy,
  signedPurchase,
  simulateBuy,
  withAlignedBuilderCode,
  type AllowanceBatch,
  type BuyOrder,
  type BuySimulationReader,
  type RelayedBuy,
} from '../src/escrow/buyCalls.ts'

const VAULT: Address = '0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265'
const OLD_BASE_VAULT: Address = '0xf97e6c5e16233092a566a619c5e74F2303139C74'
const NVDA = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA') as Stock
const MARKER = '80218021802180218021802180218021'
const BLOCK = 63_400_000n
const PAYER = getAddress(vectors.inputs.payer)
const RELAYER = getAddress('0x000000000000000000000000000000000000beef')
const KEY_PROOF = vectors.signatures.keyProof.signature as Hex
const SERVER_OK = vectors.signatures.serverOk.signature as Hex
const ROUTE = poolRoute(10)

const terms: GiftTerms = {
  token: NVDA.token,
  slots: 3,
  opensAt: 0n,
  expiry: 1_795_604_800n,
  gateToken: zeroAddress,
  gateMin: 0n,
  claimKey: getAddress(vectors.inputs.terms.claimKey),
}
const note = vectors.inputs.note as Hex
const order: BuyOrder = {
  vault: VAULT,
  terms,
  note,
  keyProof: KEY_PROOF,
  payer: PAYER,
  amountIn: 5_000_000n,
  minStockOut: 3_300_000n,
  route: ROUTE,
  deadline: 1_795_000_300n,
  serverOk: SERVER_OK,
}
const buyArgs = (payment: Hex, serverOk: Hex = SERVER_OK) =>
  [terms, note, KEY_PROOF, { payer: PAYER, amountIn: order.amountIn, minStockOut: order.minStockOut, deadline: order.deadline }, payment, serverOk] as const

const walletBatchAbi = parseAbi([
  'function execute((address target, uint256 value, bytes data)[] calls)',
  'function executeBatch((address target, uint256 value, bytes data)[] calls)',
  'function execute(bytes32 mode, bytes executionData)',
])
const executionsType = [
  { type: 'tuple[]', components: [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes' }] },
] as const

// The outer transaction data three batching wallets send for [first, last]: an array execute (OKX's 7702 delegate,
// 0x3f707e6b), Coinbase Smart Wallet's executeBatch (0x34fcd5be), and ERC-7579's execute(mode, executionData), where
// the executions are a bytes value nested inside the outer bytes.
function outerBatches(first: Readonly<{ to: Address; data: Hex }>, last: Readonly<{ to: Address; data: Hex }>): Hex[] {
  const calls = [
    { target: first.to, value: 0n, data: first.data },
    { target: last.to, value: 0n, data: last.data },
  ]
  const tuples = calls.map((c) => [c.target, c.value, c.data] as const)
  return [
    encodeFunctionData({ abi: walletBatchAbi, functionName: 'execute', args: [calls] }),
    encodeFunctionData({ abi: walletBatchAbi, functionName: 'executeBatch', args: [calls] }),
    encodeFunctionData({ abi: walletBatchAbi, functionName: 'execute', args: [`0x01${'00'.repeat(31)}`, encodeAbiParameters(executionsType, [tuples])] }),
  ]
}

const endsInMarker = (data: Hex) => data.toLowerCase().endsWith(MARKER)

describe('withAlignedBuilderCode', () => {
  it('ends every batch in the 8021 marker, for every call body from 0 to 200 bytes', () => {
    const approve = { to: BASE_USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [VAULT, 1n] }) }
    for (let length = 0; length <= 200; length += 1) {
      const body = toHex(new Uint8Array(length).map((_, i) => (i * 7 + length) % 256 || 1))
      const aligned = withAlignedBuilderCode(body)
      const zeros = size(aligned) - length - size(DATA_SUFFIX)
      expect(size(aligned) % 32, `${length} bytes`).toBe(0)
      expect(zeros).toBeGreaterThanOrEqual(0)
      expect(zeros).toBeLessThan(32)
      expect(aligned.slice(0, 2 + 2 * length).toLowerCase()).toBe(body.toLowerCase())
      expect(aligned.slice(2 + 2 * length, 2 + 2 * (length + zeros))).toBe('00'.repeat(zeros))
      expect(aligned.toLowerCase().endsWith(DATA_SUFFIX.slice(2).toLowerCase())).toBe(true)
      expect(carriesBuilderCode(aligned)).toBe(true)
      for (const outer of outerBatches(approve, { to: VAULT, data: aligned })) {
        expect(endsInMarker(outer), `${length} bytes, outer ${slice(outer, 0, 4)}`).toBe(true)
        expect(carriesBuilderCode(outer)).toBe(true)
      }
    }
  })

  it('is needed: a call that starts with a selector ends its batch in padding with the plain suffix', () => {
    const body = encodeBuy(buyArgs('0x'))
    expect((size(body) - 4) % 32).toBe(0)
    for (const outer of outerBatches({ to: VAULT, data: '0x' }, { to: VAULT, data: withBuilderCode(body) })) {
      expect(endsInMarker(outer)).toBe(false)
      expect(carriesBuilderCode(outer)).toBe(false)
    }
  })

  it('refuses data that is not whole bytes of hex', () => {
    for (const bad of ['0x1', '1234', '0xzz', 12]) expect(() => withAlignedBuilderCode(bad as Hex), String(bad)).toThrow(TypeError)
  })
})

function encodeBuy(args: ReturnType<typeof buyArgs>): Hex {
  return encodeFunctionData({ abi: b20GiftVaultAbi, functionName: 'buyAndGift', args })
}

describe('allowanceBatch', () => {
  it('approves the vault for exactly amountIn, then buys with an empty payment and the aligned suffix, from the payer', () => {
    const batch = allowanceBatch(order)
    expect(batch.kind).toBe('allowance')
    expect(batch.from).toBe(PAYER)
    expect(batch.ready).toBe(true)
    const [approve, buy] = batch.calls
    expect(approve).toEqual({ to: BASE_USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [VAULT, 5_000_000n] }), value: 0n })
    expect(buy).toEqual({ to: VAULT, data: withAlignedBuilderCode(encodeBuy(buyArgs('0x'))), value: 0n })
    expect(batch.args).toEqual(buyArgs('0x'))
    const decoded = decodeFunctionData({ abi: b20GiftVaultAbi, data: buy.data })
    expect(decoded.functionName).toBe('buyAndGift')
    expect(decoded.args).toEqual(buyArgs('0x'))
    for (const outer of outerBatches(approve, buy)) expect(endsInMarker(outer)).toBe(true)
    expect(Object.isFrozen(batch) && Object.isFrozen(batch.calls)).toBe(true)
  })

  it('is built but not ready while the approver has not signed', () => {
    const { serverOk: _, ...unsigned } = order
    const batch = allowanceBatch(unsigned)
    expect(batch.ready).toBe(false)
    expect(batch.args[5]).toBe('0x')
  })

  it('refuses an order it cannot encode exactly as the vault reads it', () => {
    const highS = `${KEY_PROOF.slice(0, 66)}${'f'.repeat(64)}${KEY_PROOF.slice(-2)}` as Hex
    const vZero = `${KEY_PROOF.slice(0, -2)}00` as Hex
    const bad: Array<[string, Partial<BuyOrder>]> = [
      ['old vault', { vault: OLD_BASE_VAULT }],
      ['wrong checksum', { vault: '0x469CB767C7D82Bd464e44ab65E1B315Bd3bBE265' }],
      ['zero payer', { payer: zeroAddress }],
      ['high s key proof', { keyProof: highS }],
      ['v of 0', { keyProof: vZero }],
      ['short serverOk', { serverOk: slice(SERVER_OK, 0, 64) }],
      ['zero amount', { amountIn: 0n }],
      ['zero minimum', { minStockOut: 0n }],
      ['deadline past uint64', { deadline: 2n ** 64n }],
      ['short route', { route: slice(ROUTE, 0, 31) }],
      ['zero claim key', { terms: { ...terms, claimKey: zeroAddress } }],
      ['no slots', { terms: { ...terms, slots: 0 } }],
      ['long note', { note: toHex(new Uint8Array(513)) }],
    ]
    for (const [label, change] of bad) {
      expect(() => allowanceBatch({ ...order, ...change }), label).toThrow()
      expect(() => signedPurchase({ ...order, ...change }), label).toThrow()
    }
  })
})

describe('signedPurchase and relayedBuy', () => {
  it('asks the payer to sign USDC from the payer to the vault, with the vault\'s own nonce for this route', async () => {
    const signed = signedPurchase(order)
    const t = termsHash(terms, note)
    const nonce = buyNonce(8453, VAULT, t, order.amountIn, order.minStockOut, ROUTE, order.deadline)
    expect(signed.nonce).toBe(nonce)
    expect(signed.typedData).toEqual(
      receiveWithAuthorizationTypedData(VAULT, { payer: PAYER, terms: t, amountIn: 5_000_000n, minStockOut: 3_300_000n, route: ROUTE, deadline: order.deadline }),
    )
    expect(signed.typedData.domain).toMatchObject({ name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC })
    expect(signed.typedData.message).toMatchObject({ from: PAYER, to: VAULT, value: 5_000_000n, validAfter: 0n, validBefore: order.deadline })
    // A route signed for one pool cannot pay for a trade in another.
    expect(signedPurchase({ ...order, route: poolRoute(100) }).nonce).not.toBe(nonce)
    const payer = privateKeyToAccount(generatePrivateKey())
    const mine = signedPurchase({ ...order, payer: payer.address })
    const signature = await payer.signTypedData(mine.typedData)
    expect(await recoverStrict(hashTypedData(mine.typedData), signature)).toBe(payer.address)
  })

  it('hands the relayer the same arguments with the payer\'s signature as the payment, and the plain suffix', () => {
    const payment = `0x${'ab'.repeat(65)}` as Hex
    const relayed = relayedBuy(order, payment, RELAYER)
    expect(relayed).toMatchObject({ kind: 'relayed', vault: VAULT, from: RELAYER, to: VAULT, ready: true })
    expect(relayed.args).toEqual(buyArgs(payment))
    expect(relayed.data).toBe(concat([encodeBuy(buyArgs(payment)), DATA_SUFFIX]))
    expect(endsInMarker(relayed.data)).toBe(true)
    // A smart wallet's longer ERC-1271 answer is carried untouched.
    expect(relayedBuy(order, `0x${'cd'.repeat(200)}`, RELAYER).args[4]).toBe(`0x${'cd'.repeat(200)}`)
  })

  it('refuses an empty payment, which would be the payer-only allowance path, and a bad submitter', () => {
    for (const payment of ['0x', '0x1', 'ab', `0x${'00'.repeat(8_193)}`]) expect(() => relayedBuy(order, payment as Hex, RELAYER), payment.slice(0, 8)).toThrow(TypeError)
    expect(() => relayedBuy(order, `0x${'ab'.repeat(65)}`, zeroAddress)).toThrow(TypeError)
  })
})

type Revert = Readonly<{ revert: Hex }>

type SimWorld = {
  chainId: number
  estimate: bigint | Revert | 'down'
  /** Like Aero's fee hook: buyAndGift fails when its gas limit is below this. */
  needs: bigint
  shortAs: 'IG' | 'out_of_gas'
  buy: 'delivers' | Revert
  approve: 'ok' | Revert
  received: bigint
  remainder: bigint
  spent: bigint
  /** How far the vault's stock balance rises; received less remainder unless set. */
  rise?: bigint
  event: boolean
  simulate: 'ok' | 'down'
}

function simWorld(overrides: Partial<SimWorld> = {}): SimWorld {
  return {
    chainId: base.id,
    estimate: 420_001n,
    needs: 0n,
    shortAs: 'IG',
    buy: 'delivers',
    approve: 'ok',
    received: 3_336_828n,
    remainder: 0n,
    spent: 5_000_000n,
    event: true,
    simulate: 'ok',
    ...overrides,
  }
}

const errorString = [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }] as const
const revertText = (text: string): Revert => ({ revert: encodeErrorResult({ abi: errorString, errorName: 'Error', args: [text] }) })
const revertError = (name: string, args: readonly unknown[] = []): Revert => ({
  revert: encodeErrorResult({ abi: b20GiftVaultAbi, errorName: name, args } as never),
})

class Reverted extends Error {
  code = 3
  data: Hex
  constructor(data: Hex) {
    super('execution reverted')
    this.data = data
  }
}

type Call = Readonly<{ from: Address; to: Address; data: Hex; gas?: Hex }>

function simNode(w: SimWorld) {
  const methods: string[] = []
  const estimates: unknown[][] = []
  const simulations: unknown[][] = []
  const before = 1_000n

  const run = (call: Call) => {
    const to = getAddress(call.to)
    const selector = slice(call.data, 0, 4)
    if (to === NVDA.token && selector === toFunctionSelector('balanceOf(address)')) {
      return { kind: 'balance' as const }
    }
    if (to === BASE_USDC) {
      if (w.approve !== 'ok') return { status: '0x0', returnData: '0x', gasUsed: toHex(30_000n), error: { code: 3, message: 'execution reverted', data: w.approve.revert } }
      return { status: '0x1', returnData: encodeAbiParameters([{ type: 'bool' }], [true]), gasUsed: toHex(46_123n), logs: [] }
    }
    if (to === getAddress(VAULT)) {
      const limit = call.gas === undefined ? 30_000_000n : BigInt(call.gas)
      if (limit < w.needs) {
        if (w.shortAs === 'IG') return { status: '0x0', returnData: '0x', gasUsed: toHex(limit / 2n), error: { code: 3, message: 'execution reverted', data: revertText('IG').revert } }
        return { status: '0x0', returnData: '0x', gasUsed: toHex(limit - limit / 64n + 100n), error: { code: -32015, message: 'out of gas' } }
      }
      if (w.buy !== 'delivers') return { status: '0x0', returnData: '0x', gasUsed: toHex(210_000n), error: { code: 3, message: 'execution reverted', data: w.buy.revert } }
      const logs = w.event
        ? [
            {
              address: VAULT.toLowerCase(),
              topics: encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftBought', args: { giftId: 7n, payer: PAYER } }),
              data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [w.spent, w.received, w.remainder]),
              blockNumber: toHex(BLOCK + 1n),
              transactionHash: `0x${'22'.repeat(32)}`,
              logIndex: '0x0',
            },
          ]
        : []
      return { status: '0x1', returnData: encodeAbiParameters([{ type: 'uint256' }], [7n]), gasUsed: toHex(637_421n), logs }
    }
    throw new Error(`unexpected call to ${to}`)
  }

  const client = createPublicClient({
    chain: base,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        methods.push(method)
        if (method === 'eth_chainId') return toHex(w.chainId)
        if (method === 'eth_blockNumber') return toHex(BLOCK)
        if (method === 'eth_estimateGas') {
          estimates.push(params as unknown[])
          if (w.estimate === 'down') throw new Error('HTTP request failed. Status: 429')
          if (typeof w.estimate !== 'bigint') throw new Reverted(w.estimate.revert)
          return toHex(w.estimate)
        }
        if (method === 'eth_simulateV1') {
          simulations.push(params as unknown[])
          if (w.simulate === 'down') throw new Error('HTTP request failed. Status: 503')
          const [{ blockStateCalls }] = params as [{ blockStateCalls: Array<{ calls: Call[] }> }]
          const [block] = blockStateCalls
          let balanceReads = 0
          const rise = w.rise ?? w.received - w.remainder
          let bought = false
          const calls = (block?.calls ?? []).map((call) => {
            const result = run(call)
            if ('kind' in result) {
              const balance = balanceReads === 0 || !bought ? before : before + rise
              balanceReads += 1
              return { status: '0x1', returnData: encodeAbiParameters([{ type: 'uint256' }], [balance]), gasUsed: toHex(2_600n), logs: [] }
            }
            if (getAddress(call.to) === getAddress(VAULT) && result.status === '0x1') bought = true
            return result
          })
          return [{ number: toHex(BLOCK + 1n), hash: `0x${'11'.repeat(32)}`, timestamp: toHex(1_795_000_002n), gasLimit: '0x8f0d180', gasUsed: '0x1', baseFeePerGas: '0x1', transactions: [], calls }]
        }
        throw new Error(`unexpected ${method}`)
      },
    }),
  })
  return { client: client as unknown as BuySimulationReader, methods, estimates, simulations }
}

const payerBalance: StateOverride = [{ address: BASE_USDC, stateDiff: [{ slot: usdcBalanceSlot(PAYER), value: toHex(5_000_000n, { size: 32 }) }] }]

async function simulate(w: SimWorld, shape: AllowanceBatch | RelayedBuy = allowanceBatch(order), stateOverride?: StateOverride) {
  const node = simNode(w)
  const lines: string[] = []
  const result = await simulateBuy({ client: node.client, shape, ...(stateOverride === undefined ? {} : { stateOverride }), log: (line) => lines.push(line) })
  return { result, lines, ...node }
}

type SimCall = Readonly<{ from: string; to: string; data: Hex; gas?: Hex }>
const simulatedCalls = (simulations: unknown[][]) => (simulations[0]?.[0] as { blockStateCalls: Array<{ calls: SimCall[]; stateOverrides?: unknown }> }).blockStateCalls[0]

describe('simulateBuy', () => {
  it('proves the allowance batch: the estimate sees the approval, and buyAndGift runs at 1.5 times it on top of that block', async () => {
    const batch = allowanceBatch(order)
    const { result, estimates, simulations } = await simulate(simWorld(), batch, payerBalance)
    expect(result).toEqual({
      ok: true,
      blockNumber: BLOCK,
      gas: { estimate: 420_001n, limit: 630_002n, used: 637_421n, approveUsed: 46_123n },
      giftId: 7n,
      spent: 5_000_000n,
      received: 3_336_828n,
      remainder: 0n,
      stockToVault: 3_336_828n,
    })
    const [request, block, overrides] = estimates[0] as [{ from: string; to: string; data: Hex }, string, Record<string, { stateDiff: Record<string, Hex> }>]
    expect(block).toBe(toHex(BLOCK))
    expect(getAddress(request.from)).toBe(PAYER)
    expect(request.data).toBe(batch.calls[1].data)
    // The payer's own balance override and the allowance the batch's first call gives, merged into one USDC entry.
    const usdc = Object.entries(overrides).find(([address]) => getAddress(address) === BASE_USDC)?.[1]
    expect(usdc?.stateDiff).toEqual({
      [usdcBalanceSlot(PAYER)]: toHex(5_000_000n, { size: 32 }),
      [usdcAllowanceSlot(PAYER, VAULT)]: toHex(5_000_000n, { size: 32 }),
    })
    expect(simulations[0]?.[1]).toBe(toHex(BLOCK))
    const sim = simulatedCalls(simulations)
    expect(sim?.calls.map((c) => [getAddress(c.from), getAddress(c.to)])).toEqual([
      [PAYER, NVDA.token],
      [PAYER, BASE_USDC],
      [PAYER, getAddress(VAULT)],
      [PAYER, NVDA.token],
    ])
    expect(sim?.calls[1]?.data).toBe(batch.calls[0].data)
    expect(sim?.calls[2]?.data).toBe(batch.calls[1].data)
    expect(BigInt(sim?.calls[2]?.gas ?? 0)).toBe(630_002n)
    // The run itself carries only the caller's override: the approval there comes from the batch's own first call.
    expect(JSON.stringify(sim?.stateOverrides)).not.toContain(usdcAllowanceSlot(PAYER, VAULT).slice(2))
  })

  it('proves the relayed purchase from the relayer, with no allowance assumed', async () => {
    const relayed = relayedBuy(order, `0x${'ab'.repeat(65)}`, RELAYER)
    const { result, estimates, simulations } = await simulate(simWorld({ remainder: 2n, received: 3_336_830n }), relayed)
    expect(result).toMatchObject({ ok: true, gas: { estimate: 420_001n, limit: 630_002n, used: 637_421n }, received: 3_336_830n, remainder: 2n, stockToVault: 3_336_828n })
    expect(result.ok && 'approveUsed' in result.gas).toBe(false)
    expect(estimates[0]).toHaveLength(2)
    const sim = simulatedCalls(simulations)
    expect(sim?.calls).toHaveLength(3)
    expect(sim?.calls.every((c) => getAddress(c.from) === RELAYER)).toBe(true)
    expect(sim?.calls[1]?.data).toBe(relayed.data)
  })

  it('refuses a limit below the fee hook\'s gas need, and passes one that meets it', async () => {
    // The estimate was taken in a block where the hook's fee was cached; the fresh block needs more than 1.5 times it.
    const short = await simulate(simWorld({ estimate: 400_000n, needs: 600_001n }))
    expect(short.result).toEqual({
      ok: false,
      failure: 'gas_short',
      reason: 'The gas limit is below what Aero\'s fee hook needs.',
      revert: 'IG',
      gas: { estimate: 400_000n, limit: 600_000n, used: 300_000n },
    })
    const ranOut = await simulate(simWorld({ estimate: 400_000n, needs: 600_001n, shortAs: 'out_of_gas' }))
    expect(ranOut.result).toMatchObject({ ok: false, failure: 'gas_short', reason: 'The purchase ran out of gas at 1.5 times the estimate.' })
    expect((await simulate(simWorld({ estimate: 400_000n, needs: 600_000n }))).result.ok).toBe(true)
    // The vault's own gas floors are the same failure.
    const floor = await simulate(simWorld({ buy: revertError('RuleGasTooLow') }))
    expect(floor.result).toMatchObject({ failure: 'gas_short', revert: 'RuleGasTooLow' })
    const estimateFloor = await simulate(simWorld({ estimate: revertError('BalanceReadGasTooLow') }))
    expect(estimateFloor.result).toMatchObject({ failure: 'gas_short', revert: 'BalanceReadGasTooLow' })
  })

  it('refuses a limit above the purchase cap, before simulating', async () => {
    const { result, methods } = await simulate(simWorld({ estimate: (BUY_GAS_CAP * 2n) / 3n + 1n }))
    expect(result).toMatchObject({ ok: false, failure: 'gas_over_cap' })
    expect(methods).not.toContain('eth_simulateV1')
  })

  it('says why a purchase would fail in plain words, and keeps unknown contract text out of the answer', async () => {
    const cases: Array<[Partial<SimWorld>, string, string, string]> = [
      [{ estimate: revertError('BadServerOk') }, 'reverted', 'BadServerOk', 'Moi\'s approval does not match this purchase, or was not signed by the vault\'s approver.'],
      [{ buy: revertError('TooLittleReceived', [1n, 2n]) }, 'reverted', 'TooLittleReceived', 'The pool would deliver less stock than the minimum the sender accepted.'],
      [{ buy: revertText('ERC20: transfer amount exceeds balance') }, 'reverted', 'ERC20: transfer amount exceeds balance', 'The payer does not hold enough USDC.'],
      [{ buy: revertError('EnforcedPause') }, 'reverted', 'EnforcedPause', 'New gifts are paused on this vault.'],
      [{ buy: revertText('visit evil.example to claim') }, 'reverted', 'Error(string)', 'The purchase would fail on chain.'],
      [{ buy: { revert: '0xdeadbeef' } }, 'reverted', '0xdeadbeef', 'The purchase would fail on chain.'],
      [{ approve: revertText('Pausable: paused') }, 'approve_reverted', 'Pausable: paused', 'USDC transfers are paused.'],
    ]
    for (const [change, failure, revert, reason] of cases) {
      const { result, lines } = await simulate(simWorld(change))
      expect(result, revert).toMatchObject({ ok: false, failure, revert, reason })
      expect(JSON.stringify(result, (_, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('evil')
      if (revert === 'Error(string)') expect(lines).toEqual(['revert text: visit evil.example to claim'])
    }
  })

  it('refuses a shape with no serverOk or one that does not match its own arguments, before any request', async () => {
    const { serverOk: _, ...unsigned } = order
    const notReady = await simulate(simWorld(), allowanceBatch(unsigned))
    expect(notReady.result).toEqual({ ok: false, failure: 'not_ready', reason: 'Moi has not approved this purchase yet.' })
    expect(notReady.methods).toEqual([])
    const batch = allowanceBatch(order)
    const other = allowanceBatch({ ...order, amountIn: 6_000_000n })
    const tampered: Array<AllowanceBatch | RelayedBuy> = [
      { ...batch, calls: [other.calls[0], batch.calls[1]] },
      { ...batch, calls: [batch.calls[0], { ...batch.calls[1], data: withBuilderCode(encodeBuy(buyArgs('0x'))) }] },
      { ...batch, from: RELAYER },
      { ...batch, args: other.args },
      { ...relayedBuy(order, `0x${'ab'.repeat(65)}`, RELAYER), data: concat([encodeBuy(buyArgs(`0x${'ab'.repeat(65)}`)), keccak256('0x')]) },
      { ...relayedBuy(order, `0x${'ab'.repeat(65)}`, RELAYER), to: OLD_BASE_VAULT },
    ]
    for (const shape of tampered) {
      const { result, methods } = await simulate(simWorld(), shape)
      expect(result).toMatchObject({ ok: false, failure: 'not_a_purchase' })
      expect(methods).toEqual([])
    }
  })

  it('refuses another chain, a failed read, and a purchase that does not leave the stock in the vault', async () => {
    expect((await simulate(simWorld({ chainId: 84532 }))).result).toMatchObject({ failure: 'wrong_chain' })
    expect((await simulate(simWorld({ estimate: 'down' }))).result).toMatchObject({ failure: 'upstream_error' })
    expect((await simulate(simWorld({ simulate: 'down' }))).result).toMatchObject({ failure: 'upstream_error' })
    expect((await simulate(simWorld({ event: false }))).result).toMatchObject({ failure: 'no_stock' })
    expect((await simulate(simWorld({ rise: 1n }))).result).toMatchObject({ failure: 'no_stock' })
    expect((await simulate(simWorld({ received: 3_299_999n }))).result).toMatchObject({ failure: 'no_stock' })
    const conflict: StateOverride = [
      { address: BASE_USDC, stateDiff: [{ slot: usdcAllowanceSlot(PAYER, VAULT), value: toHex(1n, { size: 32 }) }] },
    ]
    const clash = await simulate(simWorld(), allowanceBatch(order), conflict)
    expect(clash.result).toMatchObject({ failure: 'not_a_purchase' })
    expect(clash.methods).not.toContain('eth_estimateGas')
  })
})
