// Not covered here: a live node, or the gas price a wallet really picks. These tests prove the sum the page does
// before a BNB Chain gift starts: each of the three answers at its edge, that no answer asks for anything beyond USDT
// and BNB, that USDT counts in its own 18 places, the BNB floor of each way a new-vault purchase is paid, and that the
// balances are read from chain 56 with one USDT read and one BNB read.
import { USDT } from '@moi/bnb/chain'
import { getAddress, type Address, type PublicClient } from 'viem'
import { describe, expect, it } from 'vitest'
import { APPROVE_GAS, FLOOR_GAS_PRICE_WEI, LEAST_GAS_BNB, bnbAfford, bnbBuyAfford, bnbGasFloor, readBnbBalances, usdtForDollars, type BnbBalances } from '../src/lib/bnbAfford.ts'
import { BUY_GAS_MOST } from '../src/lib/bnbBuyCheck.ts'

const E18 = 10n ** 18n
const GIFT = 5n * E18
const OWNER = getAddress('0x96E854aBDdc5C618ca843956d1303017b586aB75')

const held = (patch: Partial<BnbBalances> = {}): BnbBalances => ({ usdt: GIFT, bnb: LEAST_GAS_BNB, ...patch })

describe('bnbAfford', () => {
  it('is short of money one unit under the gift, and fine at exactly the gift', () => {
    expect(bnbAfford(held({ usdt: GIFT - 1n }), GIFT)).toBe('short_money')
    expect(bnbAfford(held(), GIFT)).toBe('ok')
  })

  it('asks nothing of the wallet beyond the gift itself and BNB: no leftover USDT, no other coin', () => {
    expect(bnbAfford({ usdt: GIFT, bnb: LEAST_GAS_BNB }, GIFT)).toBe('ok')
    const answers = new Set<string>()
    for (const usdt of [0n, GIFT - 1n, GIFT, GIFT + 1n, 10n * GIFT]) {
      for (const bnb of [0n, LEAST_GAS_BNB - 1n, LEAST_GAS_BNB, 10n * LEAST_GAS_BNB]) answers.add(bnbAfford({ usdt, bnb }, GIFT))
    }
    expect([...answers].sort()).toEqual(['ok', 'short_gas', 'short_money'])
    expect(answers.has('short_wrap')).toBe(false)
  })

  it('is short of gas one wei under the floor, and fine at the floor', () => {
    expect(LEAST_GAS_BNB).toBe(500_000_000_000_000n)
    expect(bnbAfford(held({ bnb: LEAST_GAS_BNB - 1n }), GIFT)).toBe('short_gas')
    expect(bnbAfford(held({ bnb: LEAST_GAS_BNB }), GIFT)).toBe('ok')
  })

  it('answers the first shortfall, and refuses a gift of nothing', () => {
    expect(bnbAfford({ usdt: 0n, bnb: 0n }, GIFT)).toBe('short_money')
    expect(bnbAfford(held({ bnb: 0n }), GIFT)).toBe('short_gas')
    expect(() => bnbAfford(held(), 0n)).toThrow(RangeError)
  })

  it('turns millionths of a dollar into USDT units at one dollar each', () => {
    expect(usdtForDollars(12_500_000n)).toBe(12_500_000_000_000_000_000n)
    expect(usdtForDollars(1_000_000n)).toBe(E18)
  })
})

describe('bnbBuyAfford by path', () => {
  const PURCHASE_FLOOR = (APPROVE_GAS + BUY_GAS_MOST) * FLOOR_GAS_PRICE_WEI

  it('the allowance batch needs BNB for the approval and the purchase at the most gas Moi gives it', () => {
    expect(bnbGasFloor('allowance')).toBe(166_000_000_000_000n)
    expect(bnbBuyAfford(held({ bnb: PURCHASE_FLOOR - 1n }), GIFT, 'allowance')).toBe('short_gas')
    expect(bnbBuyAfford(held({ bnb: PURCHASE_FLOOR }), GIFT, 'allowance')).toBe('ok')
  })

  it('Permit2 with an approval to send needs BNB for that approval only', () => {
    expect(bnbGasFloor('permit2_approve')).toBe(APPROVE_GAS * FLOOR_GAS_PRICE_WEI)
    expect(bnbBuyAfford(held({ bnb: APPROVE_GAS * FLOOR_GAS_PRICE_WEI - 1n }), GIFT, 'permit2_approve')).toBe('short_gas')
    expect(bnbBuyAfford(held({ bnb: APPROVE_GAS * FLOOR_GAS_PRICE_WEI }), GIFT, 'permit2_approve')).toBe('ok')
  })

  it('Permit2 with the allowance already there needs no BNB at all: Moi pays', () => {
    expect(bnbGasFloor('permit2')).toBe(0n)
    expect(bnbBuyAfford(held({ bnb: 0n }), GIFT, 'permit2')).toBe('ok')
  })

  it('two transactions need the same BNB as the batch', () => {
    expect(bnbGasFloor('two_transactions')).toBe(PURCHASE_FLOOR)
    expect(bnbBuyAfford(held({ bnb: PURCHASE_FLOOR - 1n }), GIFT, 'two_transactions')).toBe('short_gas')
  })

  it('on every path the BSC-USD is checked first, and a gift of nothing is refused', () => {
    for (const path of ['allowance', 'permit2_approve', 'permit2', 'two_transactions'] as const) {
      expect(bnbBuyAfford({ usdt: GIFT - 1n, bnb: 0n }, GIFT, path)).toBe('short_money')
      expect(() => bnbBuyAfford(held(), 0n, path)).toThrow(RangeError)
    }
  })
})

describe('readBnbBalances', () => {
  function reader(chainId: number) {
    const reads: { address: Address; functionName: string; args: readonly unknown[] }[] = []
    const balances: Address[] = []
    let multicalls = 0
    const client = {
      getChainId: async () => chainId,
      readContract: async (request: { address: Address; functionName: string; args: readonly unknown[] }) => {
        reads.push(request)
        return 1n
      },
      multicall: async () => {
        multicalls += 1
        return []
      },
      getBalance: async ({ address }: { address: Address }) => {
        balances.push(address)
        return 5n
      },
    }
    return { client: client as unknown as PublicClient, reads, balances, multicalls: () => multicalls }
  }

  it('reads the wallet\'s USDT and its BNB, and nothing else', async () => {
    const r = reader(56)
    expect(await readBnbBalances(r.client, OWNER)).toEqual({ usdt: 1n, bnb: 5n })
    expect(r.reads).toHaveLength(1)
    expect(r.reads[0]).toMatchObject({ address: getAddress(USDT), functionName: 'balanceOf', args: [OWNER] })
    expect(r.balances).toEqual([OWNER])
    expect(r.multicalls()).toBe(0)
  })

  it('refuses a reader on another chain before it reads any balance', async () => {
    const r = reader(1)
    await expect(readBnbBalances(r.client, OWNER)).rejects.toThrow('expected 56')
    expect(r.reads).toEqual([])
    expect(r.balances).toEqual([])
  })
})
