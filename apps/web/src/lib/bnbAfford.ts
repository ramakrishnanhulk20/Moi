import { parseAmount } from '@moi/bnb/amounts'
import { assertChain } from '@moi/bnb/chain'
import { WRAP_ASSETS, type WrapAsset } from '@moi/bnb/wrap'
import { erc20Abi, type Address, type PublicClient } from 'viem'
import { bsc } from './bnbChain.ts'

// Whether a wallet can pay for a whole BNB Chain gift before it is asked to sign anything: the USDT for the gift,
// the 5-cent wrap in a coin Moi takes, and BNB for the network fees. A gift whose wrap cannot be paid is locked
// with a link nobody can open, so the page refuses it here, in plain words, instead of halfway through.

/** What a wallet holds on BNB Chain, each in its coin's smallest unit. */
export type BnbBalances = Readonly<{ usdt: bigint; u: bigint; usd1: bigint; usdc: bigint; bnb: bigint }>

/** Whether a gift can go ahead, or the first thing the wallet is short of. */
export type BnbAffordance = 'ok' | 'short_money' | 'short_wrap' | 'short_gas'

// Moi's wrap price, the server's default and what the page tells the sender. The server's request is checked again
// against the core's own ceiling when it arrives; this figure only decides whether to start.
const WRAP_FEE_USD = '0.05'

// 0.0005 BNB in wei, the old BNB page's floor: under this a wallet cannot pay for the four or five transactions
// of a send (two approvals, the purchase, the gift, and a third approval when the wrap is paid in USDT or USDC).
export const LEAST_GAS_BNB = 500_000_000_000_000n

/** Dollar amounts on the page are kept in millionths of a dollar, as on Base. */
export const DOLLAR_PLACES = 6

function asset(symbol: string): WrapAsset {
  const found = WRAP_ASSETS.find((entry) => entry.symbol === symbol)
  if (found === undefined) throw new Error(`The BNB core no longer lists ${symbol} as a wrap coin.`)
  return found
}

const USDT = asset('USDT')
const U = asset('U')
const USD1 = asset('USD1')
const USDC = asset('USDC')

if (USDT.decimals < DOLLAR_PLACES) throw new Error('USDT counts in fewer places than a dollar amount does.')
const USDT_PER_DOLLAR_UNIT = 10n ** BigInt(USDT.decimals - DOLLAR_PLACES)

const feeIn = (coin: WrapAsset) => parseAmount(WRAP_FEE_USD, coin.decimals)

/** A dollar amount in millionths of a dollar as USDT units, with USDT taken at one dollar each. */
export function usdtForDollars(dollars: bigint): bigint {
  return dollars * USDT_PER_DOLLAR_UNIT
}

/**
 * Whether `read` covers a gift of `totalUsdt` USDT units. Checked in this order, and the first shortfall is the
 * answer: USDT for the gift; then 5 cents in one wrap coin, where USDT counts only for what is left once the gift
 * is taken out of it; then at least LEAST_GAS_BNB. Every amount is in its coin's own decimals, from the BNB core's
 * list of wrap coins. Throws RangeError for a total that is not above zero.
 */
export function bnbAfford(read: BnbBalances, totalUsdt: bigint): BnbAffordance {
  if (totalUsdt <= 0n) throw new RangeError('A gift costs more than nothing.')
  if (read.usdt < totalUsdt) return 'short_money'
  const left = read.usdt - totalUsdt
  const wrapCovered = read.u >= feeIn(U) || read.usd1 >= feeIn(USD1) || left >= feeIn(USDT) || read.usdc >= feeIn(USDC)
  if (!wrapCovered) return 'short_wrap'
  if (read.bnb < LEAST_GAS_BNB) return 'short_gas'
  return 'ok'
}

const balanceCall = (coin: WrapAsset, owner: Address) => ({ address: coin.address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }) as const

/**
 * The five balances bnbAfford needs, read from BNB Chain: the four coins in one multicall and BNB itself beside it.
 * Rejects when the reader is not on chain 56 or does not answer.
 */
export async function readBnbBalances(reader: PublicClient, owner: Address): Promise<BnbBalances> {
  // The BNB package carries its own copy of viem's types, which do not match this app's copy even though the
  // reader is the same object at run time.
  await assertChain(reader as unknown as Parameters<typeof assertChain>[0])
  const [coins, bnb] = await Promise.all([
    reader.multicall({
      allowFailure: false,
      multicallAddress: bsc.contracts.multicall3.address,
      contracts: [balanceCall(USDT, owner), balanceCall(U, owner), balanceCall(USD1, owner), balanceCall(USDC, owner)],
    }),
    reader.getBalance({ address: owner }),
  ])
  const [usdt, u, usd1, usdc] = coins
  return { usdt, u, usd1, usdc, bnb }
}
