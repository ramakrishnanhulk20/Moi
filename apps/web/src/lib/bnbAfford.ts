import { assertChain, USDT } from '@moi/bnb/chain'
import { erc20Abi, getAddress, type Address, type PublicClient } from 'viem'
import { BUY_GAS_MOST } from './bnbBuyCheck.ts'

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
 * How a purchase into the version 3 vault is paid, as far as the sender's BNB is concerned. 'allowance': one batch
 * from the sender, the approval and the purchase. 'permit2_approve': Moi sends the purchase, but the sender first
 * approves Permit2 in a transaction of their own. 'permit2': Moi sends the purchase and pays its fee. 'two_transactions':
 * the approval and the purchase, sent one after the other by the sender.
 */
export type BnbPayPath = 'allowance' | 'permit2_approve' | 'permit2' | 'two_transactions'

/**
 * The gas price the floor assumes: 0.1 gwei, twice BNB Chain's 0.05 gwei minimum that Moi's purchases were measured at
 * (30 November 2026). A wallet that asks for more says so itself, and the run stops with no fee.
 */
export const FLOOR_GAS_PRICE_WEI = 100_000_000n
/** A BSC-USD approval, with room over the 46,000 or so it uses. */
export const APPROVE_GAS = 60_000n

/**
 * The least BNB, in wei, a wallet needs for the fees it pays itself on `path`: the gas each of its own transactions may
 * use at FLOOR_GAS_PRICE_WEI. The purchase is counted at BUY_GAS_MOST, the most Moi ever gives it, because a wallet
 * checks its balance against the whole gas limit before it sends. Moi pays the fee on 'permit2', so that floor is zero.
 */
export function bnbGasFloor(path: BnbPayPath): bigint {
  switch (path) {
    case 'allowance':
    case 'two_transactions':
      return (APPROVE_GAS + BUY_GAS_MOST) * FLOOR_GAS_PRICE_WEI
    case 'permit2_approve':
      return APPROVE_GAS * FLOOR_GAS_PRICE_WEI
    case 'permit2':
      return 0n
  }
}

/**
 * Whether `read` covers a purchase of `totalUsdt` BSC-USD units paid on `path`: the BSC-USD first, then the BNB floor
 * for that path. Throws RangeError for a total that is not above zero.
 */
export function bnbBuyAfford(read: BnbBalances, totalUsdt: bigint, path: BnbPayPath): BnbAffordance {
  if (totalUsdt <= 0n) throw new RangeError('A gift costs more than nothing.')
  if (read.usdt < totalUsdt) return 'short_money'
  if (read.bnb < bnbGasFloor(path)) return 'short_gas'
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
