import { assertChain, USDT } from '@moi/bnb/chain'
import { erc20Abi, getAddress, type Address, type PublicClient } from 'viem'

// Whether a wallet can pay for a whole BNB Chain gift before it is asked to sign anything: the USDT for the gift
// and BNB for the network fees. Moi pays the fee to open a gift, so nothing else is asked of the sender.

/** What a wallet holds on BNB Chain: USDT in its smallest unit, and BNB in wei. */
export type BnbBalances = Readonly<{ usdt: bigint; bnb: bigint }>

/** Whether a gift can go ahead, or the first thing the wallet is short of. */
export type BnbAffordance = 'ok' | 'short_money' | 'short_gas'

// 0.0005 BNB in wei, the old BNB page's floor: under this a wallet cannot pay for the four transactions of a
// send (two approvals, the purchase and the gift).
export const LEAST_GAS_BNB = 500_000_000_000_000n

/** Dollar amounts on the page are kept in millionths of a dollar, as on Base. */
export const DOLLAR_PLACES = 6

// USDT on BNB Smart Chain counts in 18 places, unlike USDT on most other chains.
const USDT_DECIMALS = 18
const USDT_ADDRESS: Address = getAddress(USDT)

const USDT_PER_DOLLAR_UNIT = 10n ** BigInt(USDT_DECIMALS - DOLLAR_PLACES)

/** A dollar amount in millionths of a dollar as USDT units, with USDT taken at one dollar each. */
export function usdtForDollars(dollars: bigint): bigint {
  return dollars * USDT_PER_DOLLAR_UNIT
}

/**
 * Whether `read` covers a gift of `totalUsdt` USDT units. Checked in this order, and the first shortfall is the
 * answer: USDT for the gift, then at least LEAST_GAS_BNB. Throws RangeError for a total that is not above zero.
 */
export function bnbAfford(read: BnbBalances, totalUsdt: bigint): BnbAffordance {
  if (totalUsdt <= 0n) throw new RangeError('A gift costs more than nothing.')
  if (read.usdt < totalUsdt) return 'short_money'
  if (read.bnb < LEAST_GAS_BNB) return 'short_gas'
  return 'ok'
}

/**
 * The two balances bnbAfford needs, read from BNB Chain: the wallet's USDT and its BNB.
 * Rejects when the reader is not on chain 56 or does not answer.
 */
export async function readBnbBalances(reader: PublicClient, owner: Address): Promise<BnbBalances> {
  // The BNB package carries its own copy of viem's types, which do not match this app's copy even though the
  // reader is the same object at run time.
  await assertChain(reader as unknown as Parameters<typeof assertChain>[0])
  const [usdt, bnb] = await Promise.all([reader.readContract({ address: USDT_ADDRESS, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }), reader.getBalance({ address: owner })])
  return { usdt, bnb }
}
