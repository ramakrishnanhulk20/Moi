// Not covered here: BNB Chain itself, the deployed vault, Binance's trading contract and any real wallet. A fake node
// behind viem's custom transport answers the gas estimate and the eth_simulateV1 block, so this file proves the bytes
// the allowance batch carries, the Permit2 nonce rule, the gas rule and the plain words, not how the real vault,
// BSC-USD or a route answer today. A separate live run, not part of this suite, simulates real routes through the
// deployed vault.
import { readFileSync } from 'node:fs'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { currentVault } from '@moi/escrow/registry'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import {
  allowanceBatch,
  bscUsdAllowanceSlot,
  permit2Purchase,
  simulateBnbBuy,
  unusedPermit2Nonce,
  type BnbBuyOrder,
  type BnbSimulationReader,
} from '../src/escrow/buyCalls.ts'
import { DEFAULT_GAS_CAPS, paddedGasLimit } from '../src/escrow/relayer.ts'

const vector = JSON.parse(readFileSync(new URL('../../contracts/test/vectors/v3-bnb.json', import.meta.url), 'utf8'))

const VAULT = currentVault(56)?.address as Address
const BSC_USD = getAddress('0x55d398326f99059fF775485246999027B3197955')
const PERMIT2 = getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3')
const PAYER = getAddress(vector.buy.payer)
const STOCK = getAddress(vector.terms.token)
const AMOUNT_IN = BigInt(vector.buy.amountIn)
const MIN_OUT = BigInt(vector.buy.minStockOut)
const HEAD = 136_565_146n
const HEAD_TIME = 1_796_019_568n

const order: BnbBuyOrder = {
  vault: VAULT,
  terms: {
    token: STOCK,
    slots: Number(vector.terms.slots),
    opensAt: BigInt(vector.terms.opensAt),
    expiry: BigInt(vector.terms.expiry),
    gateToken: getAddress(vector.terms.gateToken),
    gateMin: BigInt(vector.terms.gateMin),
    claimKey: getAddress(vector.terms.claimKey),
  },
  note: vector.note,
  keyProof: vector.keyProof.signature,
  payer: PAYER,
  amountIn: AMOUNT_IN,
  minStockOut: MIN_OUT,
  deadline: BigInt(vector.buy.deadline),
  routerCallData: vector.routerCallData,
  serverOk: vector.serverOk.signature,
}

class Reverted extends Error {
  code = 3
  data: Hex
  constructor(data: Hex) {
    super('execution reverted')
    this.data = data
  }
}

const errorString = [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }] as const
const revertText = (text: string): Hex => encodeErrorResult({ abi: errorString, errorName: 'Error', args: [text] })
const revertError = (name: string): Hex => encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: name } as never)

type World = { estimate: bigint | { revert: Hex }; buy: 'delivers' | { revert: Hex }; received: bigint; remainder: bigint }

function world(overrides: Partial<World> = {}): World {
  return { estimate: 700_000n, buy: 'delivers', received: 3n * 30_000_000_000_000_000n, remainder: 0n, ...overrides }
}

// A BNB node whose vault buys when its allowance is in place. It records every method and every override it is sent.
function node(w: World) {
  const methods: string[] = []
  const estimates: unknown[][] = []
  const simulations: unknown[][] = []
  const before = 5_000n
  const client = createPublicClient({
    chain: bsc,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        methods.push(method)
        if (method === 'eth_chainId') return toHex(56)
        if (method === 'eth_getBlockByNumber') return { number: toHex(HEAD), timestamp: toHex(HEAD_TIME), hash: `0x${'aa'.repeat(32)}`, transactions: [] }
        if (method === 'eth_estimateGas') {
          estimates.push(params as unknown[])
          if (typeof w.estimate !== 'bigint') throw new Reverted(w.estimate.revert)
          return toHex(w.estimate)
        }
        if (method === 'eth_simulateV1') {
          simulations.push(params as unknown[])
          const [{ blockStateCalls }] = params as [{ blockStateCalls: Array<{ calls: Array<{ to: Address; data: Hex }> }> }]
          let bought = false
          const calls = (blockStateCalls[0]?.calls ?? []).map((call) => {
            const to = getAddress(call.to)
            if (to === STOCK) {
              const balance = bought ? before + w.received - w.remainder : before
              return { status: '0x1', returnData: encodeAbiParameters([{ type: 'uint256' }], [balance]), gasUsed: toHex(2_600n), logs: [] }
            }
            if (to === BSC_USD) return { status: '0x1', returnData: encodeAbiParameters([{ type: 'bool' }], [true]), gasUsed: toHex(46_000n), logs: [] }
            if (w.buy !== 'delivers') return { status: '0x0', returnData: '0x', gasUsed: toHex(210_000n), error: { code: 3, message: 'execution reverted', data: w.buy.revert } }
            bought = true
            const logs = [
              {
                address: VAULT.toLowerCase(),
                topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftBought', args: { giftId: 12n, payer: PAYER } }),
                data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [AMOUNT_IN, w.received, w.remainder]),
                blockNumber: toHex(HEAD + 1n),
                transactionHash: `0x${'22'.repeat(32)}`,
                logIndex: '0x0',
              },
            ]
            return { status: '0x1', returnData: encodeAbiParameters([{ type: 'uint256' }], [12n]), gasUsed: toHex(690_000n), logs }
          })
          return [{ number: toHex(HEAD + 1n), hash: `0x${'11'.repeat(32)}`, timestamp: toHex(HEAD_TIME + 1n), gasLimit: '0x8f0d180', gasUsed: '0x1', baseFeePerGas: '0x1', transactions: [], calls }]
        }
        throw new Error(`unexpected ${method}`)
      },
    }),
  })
  return { client: client as unknown as BnbSimulationReader, methods, estimates, simulations }
}

async function simulate(w: World, cap?: bigint) {
  const fake = node(w)
  const lines: string[] = []
  const result = await simulateBnbBuy({ client: fake.client, batch: allowanceBatch(order), ...(cap === undefined ? {} : { cap }), log: (line) => lines.push(line) })
  return { ...fake, result, lines }
}

describe('the BNB purchase calls', () => {
  it('the batch approves exactly amountIn to the vault', () => {
    const batch = allowanceBatch(order)
    const [approve, buy] = batch.calls
    expect(batch.from).toBe(PAYER)
    expect(approve.to).toBe(BSC_USD)
    expect(approve.value).toBe(0n)
    expect(decodeFunctionData({ abi: erc20Abi, data: approve.data })).toEqual({ functionName: 'approve', args: [VAULT, AMOUNT_IN] })
    expect(buy.to).toBe(VAULT)
    const call = decodeFunctionData({ abi: bStockGiftVaultAbi, data: buy.data })
    expect(call.functionName).toBe('buyAndGift')
    const [, , , b, routerCallData, payment, serverOk] = call.args as readonly unknown[]
    // The empty payment is what makes the vault pull from its caller, the payer.
    expect(payment).toBe('0x')
    expect(b).toEqual({ payer: PAYER, amountIn: AMOUNT_IN, minStockOut: MIN_OUT, deadline: BigInt(vector.buy.deadline) })
    expect(routerCallData).toBe(vector.routerCallData.toLowerCase())
    expect(serverOk).toBe(vector.serverOk.signature.toLowerCase())
    // No Builder Code on BNB Chain: the call is exactly the encoded arguments, with nothing after them.
    expect(encodeFunctionData({ abi: bStockGiftVaultAbi, functionName: 'buyAndGift', args: call.args as never })).toBe(buy.data)
    expect(() => allowanceBatch({ ...order, amountIn: 0n })).toThrow(RangeError)
    expect(() => allowanceBatch({ ...order, payer: VAULT })).toThrow(TypeError)
    expect(() => allowanceBatch({ ...order, vault: getAddress(vector.vault) })).toThrow(TypeError)
  })

  it('the Permit2 nonce is unused in the bitmap', async () => {
    const taken = (1n << 200n) + 0x05n
    const free = (7n << 120n) + 0xffn
    const tried = [taken, free]
    const reads: Array<{ address: Address; args: readonly unknown[] }> = []
    const reader = {
      readContract: async ({ address, args }: { address: Address; args: readonly [Address, bigint] }) => {
        reads.push({ address, args })
        // The word for `taken` has its bit 5 set; every other word is empty.
        return args[1] === taken >> 8n ? 1n << 5n : 0n
      },
    } as unknown as Parameters<typeof unusedPermit2Nonce>[0]
    const nonce = await unusedPermit2Nonce(reader, PAYER, () => tried.shift() as bigint)
    expect(nonce).toBe(free)
    expect(reads).toEqual([
      { address: PERMIT2, args: [PAYER, taken >> 8n] },
      { address: PERMIT2, args: [PAYER, free >> 8n] },
    ])
    const signed = permit2Purchase(order, nonce)
    expect(signed.typedData.message).toMatchObject({ permitted: { token: BSC_USD, amount: AMOUNT_IN }, spender: VAULT, nonce: free, deadline: order.deadline })
    const allUsed = { readContract: async () => (1n << 256n) - 1n } as unknown as Parameters<typeof unusedPermit2Nonce>[0]
    await expect(unusedPermit2Nonce(allUsed, PAYER)).rejects.toThrow('already used')
  })

  it('the simulation answers in plain words from a fixed list', async () => {
    const ok = await simulate(world())
    expect(ok.result).toMatchObject({ ok: true, giftId: 12n, spent: AMOUNT_IN, gas: { estimate: 700_000n, limit: paddedGasLimit(700_000n), used: 690_000n } })
    // The estimate ran with the payer's allowance to the vault in place, and the block one second after the head.
    expect(JSON.stringify(ok.estimates)).toContain(bscUsdAllowanceSlot(PAYER, VAULT))
    expect(JSON.stringify(ok.simulations)).toContain(`"time":"${toHex(HEAD_TIME + 1n)}"`)

    const cases: Array<[Partial<World>, string, string, string]> = [
      [{ estimate: { revert: revertError('BadServerOk') } }, 'reverted', 'BadServerOk', "Moi's approval does not match this purchase, or was not signed by the vault's approver."],
      [{ buy: { revert: revertError('StockShort') } }, 'reverted', 'StockShort', 'The trade would deliver less stock than the minimum the sender accepted.'],
      [{ buy: { revert: revertText('BEP20: transfer amount exceeds balance') } }, 'reverted', 'BEP20: transfer amount exceeds balance', 'The payer does not hold enough BSC-USD.'],
      [{ buy: { revert: revertText('visit evil.example to claim') } }, 'reverted', 'Error(string)', 'The purchase would fail on chain.'],
      [{ buy: { revert: '0xdeadbeef' } }, 'reverted', '0xdeadbeef', 'The purchase would fail on chain.'],
      [{ buy: { revert: revertError('RuleGasTooLow') } }, 'gas_short', 'RuleGasTooLow', "The gas limit leaves too little for the stock token's rule checks."],
    ]
    for (const [change, failure, revert, reason] of cases) {
      const { result, lines } = await simulate(world(change))
      expect(result, revert).toMatchObject({ ok: false, failure, revert, reason })
      expect(JSON.stringify(result, (_, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('evil')
      if (revert === 'Error(string)') expect(lines).toEqual(['revert text: visit evil.example to claim'])
    }
    const short = await simulate(world({ remainder: 1n, received: 10n }))
    expect(short.result).toMatchObject({ ok: false, failure: 'no_stock' })
  })

  it('a gas need over the purchase cap is refused', async () => {
    const cap = DEFAULT_GAS_CAPS.buyAndGift
    // The largest estimate whose padded limit still fits passes; one more unit of gas does not, and nothing is simulated.
    const fits = (cap * 100n) / 130n
    expect(paddedGasLimit(fits)).toBeLessThanOrEqual(cap)
    expect((await simulate(world({ estimate: fits }))).result).toMatchObject({ ok: true })
    const over = await simulate(world({ estimate: fits + 1n }))
    expect(over.result).toMatchObject({ ok: false, failure: 'gas_over_cap', gas: { estimate: fits + 1n, limit: paddedGasLimit(fits + 1n) } })
    expect(over.methods).not.toContain('eth_simulateV1')
    const lower = await simulate(world(), 500_000n)
    expect(lower.result).toMatchObject({ ok: false, failure: 'gas_over_cap' })
  })
})
