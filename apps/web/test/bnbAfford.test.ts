// Not covered here: a live node, or whether Binance's payment service takes a given coin on a given day. These
// tests prove the sum the page does before a BNB Chain gift starts: each of the four answers at its edge, that
// USDT pays the wrap only from what the gift leaves, that every coin counts in its own 18 places, and that the
// balances are read from chain 56 in one multicall.
import { WRAP_ASSETS } from '@moi/bnb/wrap'
import { getAddress, zeroAddress, type Address, type PublicClient } from 'viem'
import { describe, expect, it } from 'vitest'
import { LEAST_GAS_BNB, bnbAfford, readBnbBalances, usdtForDollars, type BnbBalances } from '../src/lib/bnbAfford.ts'

const E18 = 10n ** 18n
// Five cents in a coin with 18 decimal places.
const FEE = 5n * 10n ** 16n
const GIFT = 5n * E18
const OWNER = getAddress('0x96E854aBDdc5C618ca843956d1303017b586aB75')

const held = (patch: Partial<BnbBalances> = {}): BnbBalances => ({ usdt: GIFT, u: FEE, usd1: 0n, usdc: 0n, bnb: LEAST_GAS_BNB, ...patch })

describe('bnbAfford', () => {
  it('is short of money one unit under the gift, and fine at exactly the gift', () => {
    expect(bnbAfford(held({ usdt: GIFT - 1n }), GIFT)).toBe('short_money')
    expect(bnbAfford(held(), GIFT)).toBe('ok')
  })

  it('is short of the wrap one unit under 5 cents in every coin, and fine at 5 cents in any one of them', () => {
    expect(bnbAfford(held({ u: FEE - 1n, usd1: FEE - 1n, usdc: FEE - 1n, usdt: GIFT + FEE - 1n }), GIFT)).toBe('short_wrap')
    expect(bnbAfford(held({ u: 0n, usd1: FEE }), GIFT)).toBe('ok')
    expect(bnbAfford(held({ u: 0n, usdc: FEE }), GIFT)).toBe('ok')
    expect(bnbAfford(held({ u: 0n, usdt: GIFT + FEE }), GIFT)).toBe('ok')
  })

  it('counts USDT for the wrap only after the gift is taken out of it', () => {
    expect(bnbAfford(held({ u: 0n, usdt: GIFT }), GIFT)).toBe('short_wrap')
  })

  it('is short of gas one wei under the floor, and fine at the floor', () => {
    expect(LEAST_GAS_BNB).toBe(500_000_000_000_000n)
    expect(bnbAfford(held({ bnb: LEAST_GAS_BNB - 1n }), GIFT)).toBe('short_gas')
    expect(bnbAfford(held({ bnb: LEAST_GAS_BNB }), GIFT)).toBe('ok')
  })

  it('answers the first shortfall, and refuses a gift of nothing', () => {
    expect(bnbAfford({ usdt: 0n, u: 0n, usd1: 0n, usdc: 0n, bnb: 0n }, GIFT)).toBe('short_money')
    expect(bnbAfford(held({ u: 0n, bnb: 0n }), GIFT)).toBe('short_wrap')
    expect(() => bnbAfford(held(), 0n)).toThrow(RangeError)
  })

  it('turns millionths of a dollar into USDT units at one dollar each', () => {
    expect(usdtForDollars(12_500_000n)).toBe(12_500_000_000_000_000_000n)
    expect(usdtForDollars(1_000_000n)).toBe(E18)
  })
})

describe('readBnbBalances', () => {
  function reader(chainId: number) {
    const asked: { address: Address; args: readonly unknown[] }[][] = []
    let multicallAddress: Address | undefined
    const client = {
      getChainId: async () => chainId,
      multicall: async (request: { multicallAddress: Address; contracts: { address: Address; args: readonly unknown[] }[] }) => {
        multicallAddress = request.multicallAddress
        asked.push(request.contracts)
        return [1n, 2n, 3n, 4n]
      },
      getBalance: async () => 5n,
    }
    return { client: client as unknown as PublicClient, asked, multicall: () => multicallAddress }
  }

  it('reads USDT, U, USD1 and USDC in one multicall and BNB beside it', async () => {
    const r = reader(56)
    expect(await readBnbBalances(r.client, OWNER)).toEqual({ usdt: 1n, u: 2n, usd1: 3n, usdc: 4n, bnb: 5n })
    const bySymbol = (symbol: string) => WRAP_ASSETS.find((coin) => coin.symbol === symbol)?.address
    expect(r.asked).toHaveLength(1)
    expect(r.asked[0]?.map((call) => call.address)).toEqual(['USDT', 'U', 'USD1', 'USDC'].map(bySymbol))
    expect(r.asked[0]?.every((call) => call.args[0] === OWNER)).toBe(true)
    expect(getAddress(r.multicall() ?? zeroAddress)).toBe(getAddress('0xcA11bde05977b3631167028862bE2a173976CA11'))
  })

  it('refuses a reader on another chain', async () => {
    await expect(readBnbBalances(reader(1).client, OWNER)).rejects.toThrow('expected 56')
  })
})
