import { isAddressEqual, type Address, type Hash, type PublicClient } from 'viem'
import { LAUNCH_STOCKS, type Ticker } from '@moi/base/stocks'
import type { EscrowGift, GiftRef, GiftValueReading } from '@moi/escrow/adapter'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { CHAIN_ID } from '../chain.ts'
import { bStockGiftVaultAbi } from './abi.ts'
import { escrowVault, type EscrowEvent } from './vault.ts'

// V3-C47 on BNB Chain, as ruled (Q5) on 28 November 2026: a gift bought through the vault is worth the BSC-USD it
// spent, which GiftBought records at the creation block, so no oracle is needed. A gift made with createGift has no
// such record and no price source on this chain, so it gets no sponsored gas and no approval; it can still be
// declined, taken back or refunded. The caps themselves live in the shared gate.

export type BStockSymbol = 'AAPLB' | 'NVDAB' | 'TSLAB' | 'MSFTB' | 'AMZNB' | 'GOOGLB' | 'METAB' | 'SPYB' | 'QQQB'

/** The independent price a purchase in one bStock is checked against (V3-C22, V3-C84), read on Base mainnet. */
export type PriceSource = Readonly<{ kind: 'chainlink'; chainId: number; feed: Address; ticker: Ticker; note: string }>

export type BStock = Readonly<{ symbol: BStockSymbol; token: Address; price: PriceSource | null }>

/** Base mainnet, where the Chainlink stock feeds Moi pins are read. */
export const FEED_CHAIN_ID = 8453

// The feeds Base already pins for its launch stocks, taken from that list rather than retyped, so a feed Base
// replaces moves here too. A ticker missing there stops this module loading instead of quietly losing a source.
function chainlinkFeed(ticker: Ticker): PriceSource {
  const stock = LAUNCH_STOCKS.find((candidate) => candidate.ticker === ticker)
  if (stock === undefined) throw new Error(`Base's launch list no longer pins a Chainlink feed for ${ticker}.`)
  return Object.freeze({
    kind: 'chainlink',
    chainId: FEED_CHAIN_ID,
    feed: stock.feed,
    ticker,
    note: `Chainlink ${ticker} feed on Base mainnet, pinned in chains/base/core/src/stocks.ts and verified there by prove:quote`,
  })
}

function bStock(symbol: BStockSymbol, token: string, price: PriceSource | null): BStock {
  const parsed = parseAddress(token)
  if (parsed === null) throw new Error(`The ${symbol} address does not parse.`)
  return Object.freeze({ symbol, token: parsed, price })
}

/**
 * The nine bStocks the version 3 vault lists, by address (the deploy record holds the same nine without names;
 * the tests hold the two equal and the live check reads each symbol). Seven have an independent second price
 * source. SPYB and QQQB have none in the repository, so by Ram's choice of 28 November 2026 they are never offered
 * for purchase until one is pinned; gifts of SPYB or QQQB already held still work through createGift.
 */
export const BSTOCKS: readonly BStock[] = Object.freeze([
  bStock('AAPLB', '0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A', chainlinkFeed('AAPL')),
  bStock('NVDAB', '0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436', chainlinkFeed('NVDA')),
  bStock('TSLAB', '0x5b1910eAaD6450E50f816082Aa078C41F10C292f', chainlinkFeed('TSLA')),
  bStock('MSFTB', '0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0', chainlinkFeed('MSFT')),
  bStock('AMZNB', '0x1a4b499833A79A09ad7Cf1D42D7DacF71e92eb00', chainlinkFeed('AMZN')),
  bStock('GOOGLB', '0x3F53De71c126BdaBAe20f9cD64848d317f6C3238', chainlinkFeed('GOOGL')),
  bStock('METAB', '0x7425889FE94F9d693E8daefE88BCCed6AcFEf4c0', chainlinkFeed('META')),
  bStock('SPYB', '0x7138b48df7D98D7e3cc221BfE7192D0a178182D8', null),
  bStock('QQQB', '0x205812CdBed920aFf76C6580abD681a46D11efc7', null),
])

/** The bStock at `token`, compared after the registry's one address parser, or undefined. */
export function bStockByToken(token: unknown): BStock | undefined {
  const parsed = parseAddress(token)
  return parsed === null ? undefined : BSTOCKS.find((stock) => stock.token === parsed)
}

/**
 * The independent price source for a purchase in `token`, or null: for SPYB, QQQB, any other token and anything
 * that is not an address. The source is never Binance, which quotes the trade and builds its call data (V3-C84).
 * Not covered: the freshness rule and the bound against the trade's own quote, which the purchase quote applies
 * where the two prices meet.
 */
export function priceSourceFor(token: unknown): PriceSource | null {
  return bStockByToken(token)?.price ?? null
}

/** Whether Moi may sign a purchase in `token` at all: only when it has an independent price source. */
export function offeredForPurchase(token: unknown): boolean {
  return priceSourceFor(token) !== null
}

/** BSC-USD, the coin purchases spend, has 18 decimals; the live check reads them from the token. */
export const BSC_USD_DECIMALS = 18
const USD8_SCALE = 10n ** BigInt(BSC_USD_DECIMALS - 8)
const MAX_SLOTS = 500

/**
 * A bought gift's value in dollars with 8 decimals: the BSC-USD it spent, rounded down, for the whole gift and for
 * one of its `slots`, each divided once from the raw amount so the two never round twice. Throws RangeError for an
 * amount below zero or a slot count the vault never stores (1 to 500).
 */
export function purchaseValue(amountIn: bigint, slots: number): GiftValueReading {
  if (typeof amountIn !== 'bigint' || amountIn < 0n) throw new RangeError('amountIn must be a whole number of raw BSC-USD units.')
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) throw new RangeError('slots must be a whole number from 1 to 500.')
  return Object.freeze({ kind: 'priced', perSlotUsd8: amountIn / (USD8_SCALE * BigInt(slots)), totalUsd8: amountIn / USD8_SCALE })
}

/** A binary search over 2^64 blocks takes 64 steps, so more than this means the reads are inconsistent. */
export const MAX_SEARCH_STEPS = 64

/**
 * The block that created `giftId` on `vault`. The vault numbers gifts from 1 and never reuses an id, so the gift
 * exists at block B exactly when nextGiftId at B is above its id; a binary search between `fromBlock` (the vault's
 * deploy block) and the history node's latest block finds the first such block, the method Base uses. Each read is
 * at one old block, so `history` must keep old state. Throws for an id below 1, a gift not created by the latest
 * block, a failed read or a search that does not settle; the caller then finds the gift's own log in that block.
 */
export async function giftCreationBlock(history: PublicClient, vault: Address, giftId: bigint, fromBlock: bigint): Promise<bigint> {
  if (typeof giftId !== 'bigint' || giftId < 1n) throw new RangeError('Gift ids start at 1.')
  const latest = await history.getBlockNumber({ cacheTime: 0 })
  if (fromBlock > latest) throw new RangeError(`fromBlock ${fromBlock} is after the latest block ${latest}.`)
  const exists = async (blockNumber: bigint) =>
    (await history.readContract({ address: vault, abi: bStockGiftVaultAbi, functionName: 'nextGiftId', blockNumber })) > giftId
  if (!(await exists(latest))) throw new Error(`Gift ${giftId} does not exist at block ${latest}.`)
  if (await exists(fromBlock)) return fromBlock
  let absent = fromBlock
  let present = latest
  for (let step = 0; present - absent > 1n; step += 1) {
    if (step >= MAX_SEARCH_STEPS) throw new Error('The search for the creation block did not settle.')
    const middle = absent + (present - absent) / 2n
    if (await exists(middle)) present = middle
    else absent = middle
  }
  return present
}

type Logged<N extends EscrowEvent['eventName']> = Extract<EscrowEvent, { eventName: N }> & Readonly<{ transactionHash: Hash | null }>

/**
 * GiftCreated and GiftBought for `giftId` in block `blockNumber`, each decoded by S2's reader, which counts a log
 * only when this vault emitted it. Throws unless exactly one GiftCreated is there, when more than one GiftBought
 * is, or when a GiftBought sits in another transaction or names a payer other than the gift's sender.
 */
export async function creationEvents(history: PublicClient, vault: Address, giftId: bigint, blockNumber: bigint) {
  const reader = escrowVault(history, vault)
  const logs = await history.getLogs({ address: vault, fromBlock: blockNumber, toBlock: blockNumber })
  const created: Logged<'GiftCreated'>[] = []
  const bought: Logged<'GiftBought'>[] = []
  for (const log of logs) {
    if (log.blockNumber !== blockNumber) throw new Error('The node returned a log from another block.')
    const event = reader.decodeEvent(log)
    if (event?.eventName === 'GiftCreated' && event.args.giftId === giftId) created.push({ ...event, transactionHash: log.transactionHash })
    if (event?.eventName === 'GiftBought' && event.args.giftId === giftId) bought.push({ ...event, transactionHash: log.transactionHash })
  }
  const [gift] = created
  if (created.length !== 1 || gift === undefined) throw new Error(`No single GiftCreated log for gift ${giftId} in block ${blockNumber}.`)
  if (bought.length > 1) throw new Error(`More than one GiftBought log for gift ${giftId}.`)
  const [purchase] = bought
  if (purchase !== undefined) {
    if (purchase.transactionHash === null || purchase.transactionHash !== gift.transactionHash) {
      throw new Error(`GiftBought for gift ${giftId} is not in the transaction that created it.`)
    }
    if (!isAddressEqual(purchase.args.payer, gift.args.sender)) throw new Error(`GiftBought for gift ${giftId} names another payer.`)
  }
  return Object.freeze({ created: gift, bought: purchase })
}

export type ValueDeps = Readonly<{ history: PublicClient; vault: Address }>

// A gift's value at creation is a fact about one past block, so a reading, once made, never changes. It is kept
// against the gift's claim key, which no other gift can ever have, so a reorganised id cannot reuse it.
const MEMO_LIMIT = 4_096

/**
 * The gift's value at its creation block (V3-C47, Q5), as the shared gate reads it: priced from GiftBought.amountIn
 * for a purchase; 'refuse' with detail 'created_without_purchase' for a createGift gift; 'refuse' with
 * 'not_this_vault' for a reference to any other chain or vault. Both refusals are permanent, since neither a past
 * block nor a reference can change. The gift handed in must be the one the vault recorded (token, sender, claim
 * key and slots as GiftCreated logged them), or this throws. A failed read throws and is never remembered, so the
 * gate refuses 'price_unavailable' and a retry reads again. Readings are remembered per gift, at most 4,096, and
 * one search runs per gift however many claims arrive at once.
 * Not covered: a node that lies about old state or logs; `history` is trusted like the main node.
 */
export function bnbValueAtCreation(deps: ValueDeps): (gift: EscrowGift, ref: GiftRef) => Promise<GiftValueReading> {
  const record = vaultByAddress(CHAIN_ID, deps.vault)
  if (record === null || record.generation !== 'v3') throw new Error('Value at creation is read only for the version 3 BNB vault.')
  const { address: vault, deployBlock } = record
  const memo = new Map<string, Promise<GiftValueReading>>()

  async function read(gift: EscrowGift, giftId: bigint): Promise<GiftValueReading> {
    const block = await giftCreationBlock(deps.history, vault, giftId, deployBlock)
    const { created, bought } = await creationEvents(deps.history, vault, giftId, block)
    const logged = created.args
    const same =
      isAddressEqual(logged.token, gift.token) &&
      isAddressEqual(logged.sender, gift.sender) &&
      isAddressEqual(logged.claimKey, gift.claimKey) &&
      logged.slots === gift.slots
    if (!same) throw new Error(`Gift ${giftId} does not match the gift the vault recorded.`)
    if (bought === undefined) return Object.freeze({ kind: 'refuse', detail: 'created_without_purchase', permanent: true })
    return purchaseValue(bought.args.amountIn, logged.slots)
  }

  return async (gift, ref) => {
    if (ref?.chainId !== CHAIN_ID || parseAddress(ref.vault) !== vault) {
      return Object.freeze({ kind: 'refuse', detail: 'not_this_vault', permanent: true })
    }
    const giftId = ref.giftId
    const key = `${giftId}:${String(gift?.claimKey).toLowerCase()}`
    const known = memo.get(key)
    if (known !== undefined) return known
    const reading = read(gift, giftId)
    memo.set(key, reading)
    // A first-in-first-out cut: Map keeps insertion order.
    if (memo.size > MEMO_LIMIT) memo.delete(memo.keys().next().value as string)
    reading.catch(() => memo.delete(key))
    return reading
  }
}
