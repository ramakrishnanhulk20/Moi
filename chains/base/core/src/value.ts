import {
  BaseError,
  ContractFunctionZeroDataError,
  isAddressEqual,
  type Address,
  type PublicClient,
} from 'viem'
import { giftVaultAbi } from './abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID, type MainnetReader } from './aero.ts'
import { BASE_SEPOLIA_CHAIN_ID, SEPOLIA_TEST_TOKENS } from './gateTokens.ts'
import { giftValueUsd8, readCreationPrice, readGiftPrice, type CreationBasis, type CreationPrice, type GiftPrice } from './price.ts'
import { LAUNCH_STOCKS, stockByToken, type Ticker } from './stocks.ts'
import type { Gift } from './vault.ts'

// Threat model C24, as decided on 26 November 2026: at the creation block a personal gift is worth at most $105
// and a drop at most $1,050. A sender pays at most $100 and $1,000 (the send page's limits), and the 5 percent
// between is room for the price to move before the gift lands, the same room the send check asks for. We pay a
// claim's gas only when one slot was worth at least $0.50 at creation. Dollars carry 8 decimals, like the feeds.
export const PERSONAL_GIFT_CAP_USD8 = 10_500_000_000n
export const DROP_CAP_USD8 = 105_000_000_000n
export const SPONSOR_GAS_FLOOR_USD8 = 50_000_000n

/** The vault's own slot limit (MAX_SLOTS), so a value outside it is a gift the vault never stores. */
const MAX_SLOTS = 500

/** A binary search over 2^64 blocks takes 64 steps, so more than this means the reads are inconsistent. */
export const MAX_SEARCH_STEPS = 64

// The testnet tokens have no market. Each borrows one launch stock's live mainnet price so the value rules can
// run end to end on Base Sepolia, always marked 'testnet_stand_in'.
const STAND_INS: ReadonlyArray<readonly [Address, Ticker]> = Object.freeze([
  [SEPOLIA_TEST_TOKENS.moistc, 'NVDA'],
  [SEPOLIA_TEST_TOKENS.moistbc, 'TSLA'],
] as const)

export type ValueBasis = CreationBasis | 'testnet_stand_in'

/**
 * `feedBlock`, on a mainnet gift, is the block readCreationPrice compared the answer's multiplier at, and
 * `priceBlock` the block it was priced at when that was not the creation block ('first_price_after_change').
 */
export type GiftValue =
  | { kind: 'priced'; perSlotUsd8: bigint; totalUsd8: bigint; basis: ValueBasis; feedBlock?: bigint; priceBlock?: bigint }
  | { kind: 'refuse'; reason: 'not_a_launch_stock' | 'price_refused'; detail: string; feedBlock?: bigint; priceBlock?: bigint }

export type PricedGift = Extract<GiftValue, { kind: 'priced' }>

export type CapsDecision =
  | { allowed: true; sponsorGas: boolean }
  | { allowed: false; reason: 'over_personal_cap' | 'over_drop_cap' }

/** `chainId` is the network the gift lives on; prices always come from `mainnetClient`. */
export type ValueDeps = Readonly<{ chainId: number; mainnetClient: MainnetReader }>

export type CreationBlockReader = Pick<PublicClient, 'getBlockNumber' | 'readContract' | 'getContractEvents'>

/**
 * The block that created `giftId` on `vault` (C24 measures value there). The vault numbers gifts from 1 and
 * never reuses an id, so the gift exists at block B exactly when the public nextGiftId at B is above its id.
 * A binary search between `fromBlock` (the vault's deploy block) and the latest block finds the first such
 * block in about log2(blocks) reads, each at one historical block, so it needs an RPC that keeps old state.
 * The answer counts only once the vault's GiftCreated log for that id is found in that very block, which
 * also catches a `fromBlock` later than the gift.
 * Throws for an id below 1, a `fromBlock` after the latest block, a gift not created by the latest block, a
 * failed read, a search that does not settle, or a missing GiftCreated log. Nothing here sends a transaction.
 */
export async function giftCreationBlock(
  client: CreationBlockReader,
  vault: Address,
  giftId: bigint,
  fromBlock: bigint,
): Promise<bigint> {
  if (typeof giftId !== 'bigint' || giftId < 1n) throw new RangeError('Gift ids start at 1.')
  if (typeof fromBlock !== 'bigint' || fromBlock < 0n) throw new RangeError('fromBlock must be a block number.')
  const latest = await client.getBlockNumber()
  if (fromBlock > latest) throw new RangeError(`fromBlock ${fromBlock} is after the latest block ${latest}.`)

  const exists = async (blockNumber: bigint) => (await nextGiftIdAt(client, vault, blockNumber)) > giftId
  if (!(await exists(latest))) throw new Error(`Gift ${giftId} does not exist at block ${latest}.`)

  let found = fromBlock
  if (!(await exists(fromBlock))) {
    let absent = fromBlock
    let present = latest
    for (let step = 0; present - absent > 1n; step += 1) {
      if (step >= MAX_SEARCH_STEPS) throw new Error('The search for the creation block did not settle.')
      const middle = absent + (present - absent) / 2n
      if (await exists(middle)) present = middle
      else absent = middle
    }
    found = present
  }

  const created = await client.getContractEvents({
    address: vault,
    abi: giftVaultAbi,
    eventName: 'GiftCreated',
    args: { giftId },
    fromBlock: found,
    toBlock: found,
    strict: true,
  })
  const matching = created.filter(
    (log) =>
      isAddressEqual(log.address, vault) &&
      log.args.giftId === giftId &&
      log.blockNumber === found &&
      log.removed !== true,
  )
  if (matching.length !== 1) throw new Error(`No GiftCreated log for gift ${giftId} in block ${found}.`)
  return found
}

async function nextGiftIdAt(client: CreationBlockReader, vault: Address, blockNumber: bigint): Promise<bigint> {
  try {
    return await client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'nextGiftId', blockNumber })
  } catch (error) {
    // A call to an address with no code returns no data. The Sepolia record's deploy block is the deploy
    // script's start, 126 blocks before the vault existed, so there that means "no gift yet". Every other
    // failure throws, and a wrong guess here cannot pass the GiftCreated check.
    if (error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionZeroDataError)) return 0n
    throw error
  }
}

/**
 * What one slot and the whole gift were worth in dollars with 8 decimals (C24), as raw amount times the
 * feed's total-return price, never multiplied by the token's multiplier again, in integers rounding down.
 * On Base mainnet the gift's own launch stock is priced by readCreationPrice at `creationBlock`, which must be a
 * mainnet block, so an answer made before the token changed its multiplier is never used: the gift is priced at
 * the first fair answer after the change (basis 'first_price_after_change', at `priceBlock`), or refused
 * 'price_pending' until there is one ('price_never_came' after a week with none); the block the multiplier check
 * ran at comes back as `feedBlock`. On Base
 * Sepolia MOISTc is priced as NVDA and MOISTBc as TSLA
 * by readGiftPrice at the latest mainnet block (testnet blocks have no mainnet price), with basis
 * 'testnet_stand_in' so it is never mistaken for a real value; `creationBlock` is not used there. Any other token
 * or chain is 'not_a_launch_stock'; a refused price, or a failed read of the latest mainnet block, is
 * 'price_refused' with the reason. Throws RangeError for an amount or slot count the vault never stores.
 */
export async function giftValue(
  deps: ValueDeps,
  gift: Pick<Gift, 'token' | 'amountPerSlot' | 'slots'>,
  creationBlock: bigint,
): Promise<GiftValue> {
  checkGiftShape(gift)
  if (deps.chainId === BASE_MAINNET_CHAIN_ID) {
    const stock = stockByToken(gift.token)
    if (stock === undefined) return refuse('not_a_launch_stock', `token ${gift.token} on chain ${deps.chainId}`)
    return valued(gift, await readCreationPrice(deps.mainnetClient, stock, creationBlock))
  }
  if (deps.chainId === BASE_SEPOLIA_CHAIN_ID) {
    const ticker = STAND_INS.find(([token]) => isAddressEqual(token, gift.token))?.[1]
    const stock = LAUNCH_STOCKS.find((candidate) => candidate.ticker === ticker)
    if (stock === undefined) return refuse('not_a_launch_stock', `token ${gift.token} on chain ${deps.chainId}`)
    let latest: bigint
    try {
      latest = await deps.mainnetClient.getBlockNumber()
    } catch {
      return refuse('price_refused', 'upstream_error')
    }
    return valued(gift, await readGiftPrice(deps.mainnetClient, stock, latest), 'testnet_stand_in')
  }
  return refuse('not_a_launch_stock', `chain ${deps.chainId}`)
}

function valued(
  gift: Pick<Gift, 'amountPerSlot' | 'slots'>,
  priced: CreationPrice | GiftPrice,
  standIn?: 'testnet_stand_in',
): GiftValue {
  const feedBlock = 'feedBlock' in priced && priced.feedBlock !== undefined ? { feedBlock: priced.feedBlock } : {}
  const priceBlock = 'priceBlock' in priced && priced.priceBlock !== undefined ? { priceBlock: priced.priceBlock } : {}
  if (priced.kind === 'refuse') return { ...refuse('price_refused', priced.reason), ...feedBlock, ...priceBlock }
  return {
    kind: 'priced',
    perSlotUsd8: giftValueUsd8(gift.amountPerSlot, priced.answer),
    // Priced from the raw total, so the total rounds down once instead of once per slot.
    totalUsd8: giftValueUsd8(gift.amountPerSlot * BigInt(gift.slots), priced.answer),
    basis: standIn ?? priced.basis,
    ...feedBlock,
    ...priceBlock,
  }
}

/**
 * The C24 caps for a priced gift. A personal gift (one slot) may be worth at most PERSONAL_GIFT_CAP_USD8 in
 * total and a drop at most DROP_CAP_USD8, each limit itself allowed. Within the caps, sponsorGas is true only
 * when one slot is worth at least SPONSOR_GAS_FLOOR_USD8. Throws for anything but a priced value or a slot
 * count the vault never stores, so a refused price can never read as allowed.
 */
export function capsDecision(gift: Pick<Gift, 'slots'>, value: PricedGift): CapsDecision {
  checkSlots(gift.slots)
  if (value?.kind !== 'priced' || typeof value.totalUsd8 !== 'bigint' || typeof value.perSlotUsd8 !== 'bigint') {
    throw new TypeError('capsDecision needs a priced gift value.')
  }
  if (gift.slots === 1) {
    if (value.totalUsd8 > PERSONAL_GIFT_CAP_USD8) return { allowed: false, reason: 'over_personal_cap' }
  } else if (value.totalUsd8 > DROP_CAP_USD8) {
    return { allowed: false, reason: 'over_drop_cap' }
  }
  return { allowed: true, sponsorGas: value.perSlotUsd8 >= SPONSOR_GAS_FLOOR_USD8 }
}

function checkGiftShape(gift: Pick<Gift, 'amountPerSlot' | 'slots'>): void {
  if (typeof gift.amountPerSlot !== 'bigint' || gift.amountPerSlot <= 0n) {
    throw new RangeError('amountPerSlot must be above zero.')
  }
  checkSlots(gift.slots)
}

function checkSlots(slots: number): void {
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS) throw new RangeError('slots must be 1 to 500.')
}

function refuse(reason: 'not_a_launch_stock' | 'price_refused', detail: string): GiftValue {
  return { kind: 'refuse', reason, detail }
}
