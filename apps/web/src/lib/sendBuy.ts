import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { parseAddress } from '@moi/escrow/registry'
import { parseAbi, type Address, type Hex, type PublicClient } from 'viem'
import { usdtForDollars } from './bnbAfford.ts'
import { bnbBuyChain, bnbLatestBlock, type BnbBuyChain } from './bnbBuyChain.ts'
import { bnbBuyServer, bnbCheck, type BnbBuyEvent, type BnbBuyPorts, type BnbBuyRow, type BnbBuyServer } from './bnbBuyRun.ts'
import { bnbBuyWords } from './bnbBuyWords.ts'
import { bnbReader } from './bnbChain.ts'
import { baseBuyChain, type BuyChainClient } from './buyChain.ts'
import type { BuyPorts, BuyServerPort } from './buyPorts.ts'
import { recoverBuy, type BuyRecoveryReads, type ChainBlock } from './buyRecovery.ts'
import { baseChallenge, basePrice, baseQuote, baseRelay, type Refused } from './buyRequest.ts'
import { baseCheck, type BuyRow, type BuyRowId, type BuyStopReason, type BuyStopped } from './buyRun.ts'
import { wordsFor } from './buyWords.ts'
import type { RefusalWords } from './claimWords.ts'
import { vaultGiftLink } from './giftLink.ts'
import { latestBlock, readerFor } from './giftRead.ts'
import { sharesText, tokenLabel } from './giftView.ts'
import type { Settled } from './sendRecovery.ts'
import type { RowState } from './sendRun.ts'
import { BASE_NOT_OPEN_WORDS, NO_COUNT } from './sendWords.ts'
import { dropMaking, finishMaking, listMaking, type MakingGift } from './sentGifts.ts'
import { PASSKEY_WALLET } from './sponsor.ts'
import { bStockShares, readVaultGift, v3VaultAddress, type VaultChainId } from './vaultGiftRead.ts'
import { currentVaultOn, vaultByAddress } from './vaults.ts'

// What the send page needs around the two version 3 send engines (buyRun.ts on Base, bnbBuyRun.ts on BNB Chain):
// the price shown before any wallet opens, whether the wallet holds enough, the recovery of a saved key, the
// progress list, the guard that holds an order to the figure shown, and the words for a stop. The engines decide
// what is safe to send; this file only reads, words and wires, so a screen never has to.

/** What the sender has set: the stock, how many people share it, and the total in millionths of a dollar. */
export type PriceAsk = Readonly<{ chainId: VaultChainId; token: Address; people: number; total: bigint }>

/**
 * 'priced': the least each person gets, as the page shows it and the guards hold an order to, in the stock token's
 * smallest unit, and the same as a share count to show. 'refused': the words to show in its place.
 */
export type GiftPrice =
  | Readonly<{ kind: 'priced'; perSlotAtLeast: bigint; sharesAtLeast: string }>
  | Readonly<{ kind: 'refused'; words: RefusalWords }>

/** The one read a BNB share count needs. */
export type TokenReader = Pick<PublicClient, 'multicall'>

/** One amount as a Base stock token counts shares, and the decimal places the token counts them with. */
export type ShareCount = Readonly<{ count: bigint; decimals: number }>

/** What pricing reaches: Moi's price routes, and the chain reads that turn a token amount into shares. */
export type PriceIO = Readonly<{
  baseServer: BuyServerPort
  bnbServer: BnbBuyServer
  /** `amount` as the Base stock token counts shares, with the token's decimals, or undefined when the chain does not answer. */
  baseShares: (token: Address, amount: bigint) => Promise<ShareCount | undefined>
  bnbReader: () => TokenReader
}>

const TOKEN_SHARES_ABI = parseAbi(['function uiMultiplier() view returns (uint256)', 'function decimals() view returns (uint8)'])
const BASE_SHARES_ABI = parseAbi(['function toUIAmount(uint256 amount) view returns (uint256)', 'function decimals() view returns (uint8)'])

// The count and its decimals come from one multicall, so a share count is never written with another token's places.
async function baseShareCount(token: Address, amount: bigint): Promise<ShareCount | undefined> {
  const reader = readerFor(8453)
  if (reader === undefined) return undefined
  try {
    const [count, decimals] = await reader.multicall({
      allowFailure: false,
      contracts: [
        { address: token, abi: BASE_SHARES_ABI, functionName: 'toUIAmount', args: [amount] },
        { address: token, abi: BASE_SHARES_ABI, functionName: 'decimals' },
      ],
    })
    return { count, decimals }
  } catch {
    return undefined
  }
}

const LIVE_PRICE: PriceIO = {
  baseServer: { price: basePrice, challenge: baseChallenge, quote: baseQuote, relay: baseRelay },
  bnbServer: bnbBuyServer,
  baseShares: baseShareCount,
  bnbReader,
}

const refused = (words: RefusalWords): GiftPrice => ({ kind: 'refused', words })

/**
 * The share of the quote the page shows as "at least", in percent. The purchase's own floor is 99 percent of the
 * quote at Send, so a 98 percent display floor holds through a price move of about 1 percent.
 */
export const DISPLAY_FLOOR_PERCENT = 98n

// floor(stockOut x 98 / 100 / slots). Each division cuts, so the figure is never above what the floor shares out.
const shownPerSlot = (stockOut: bigint, slots: number): bigint => (stockOut * DISPLAY_FLOOR_PERCENT) / 100n / BigInt(slots)

async function priceOnBnb(ask: PriceAsk, io: PriceIO): Promise<GiftPrice> {
  const price = await bnbCheck({ token: ask.token, dollars: ask.total, people: ask.people }, { server: io.bnbServer })
  if (price.kind === 'refused') return refused(bnbBuyWords({ reason: 'server_refused', code: price.code, keySaved: false }))
  if (price.kind === 'unreachable') return refused(bnbBuyWords({ reason: 'lost_touch', keySaved: false }))
  const bnbPerSlot = shownPerSlot(price.stockOut, ask.people)
  try {
    const [uiMultiplier, decimals] = await io.bnbReader().multicall({
      allowFailure: false,
      contracts: [
        { address: ask.token, abi: TOKEN_SHARES_ABI, functionName: 'uiMultiplier' },
        { address: ask.token, abi: TOKEN_SHARES_ABI, functionName: 'decimals' },
      ],
    })
    return { kind: 'priced', perSlotAtLeast: bnbPerSlot, sharesAtLeast: sharesText(bStockShares(bnbPerSlot, uiMultiplier), decimals) }
  } catch {
    return refused(NO_COUNT)
  }
}

/**
 * The price of a gift before any wallet opens: what each person gets at least, as the stock token counts shares.
 * Signs nothing, saves nothing and needs no wallet. The figure is DISPLAY_FLOOR_PERCENT of the quote from Moi's price
 * route for the chain, shared among the people and cut. Base asks baseCheck against the version 3 vault and counts
 * the shares with the token's toUIAmount and decimals; BNB Chain asks bnbCheck and counts them with the token's
 * uiMultiplier and decimals; each chain's two token reads go in one multicall. A refusal answers its own words:
 * basePriceRefusal on Base, bnbBuyWords on BNB Chain (lost_touch when Moi did not answer). No vault on Base answers
 * BASE_NOT_OPEN_WORDS, and a share count or decimals the chain would not give, or decimals no token has, answer
 * NO_COUNT. Never throws for an answer Moi or the chain gives.
 */
export async function priceGift(ask: PriceAsk, io: PriceIO = LIVE_PRICE): Promise<GiftPrice> {
  if (ask.chainId === 56) return priceOnBnb(ask, io)
  const vault = currentVaultOn(8453)?.address
  if (vault === undefined) return refused({ text: BASE_NOT_OPEN_WORDS, again: false })
  const price = await baseCheck({ token: ask.token, slots: ask.people, amountIn: ask.total }, { vault, server: io.baseServer })
  if (price.kind !== 'price') return refused(basePriceRefusal(price.code))
  const basePerSlot = shownPerSlot(price.stockOut, ask.people)
  try {
    const shares = await io.baseShares(ask.token, basePerSlot)
    if (shares === undefined) return refused(NO_COUNT)
    return { kind: 'priced', perSlotAtLeast: basePerSlot, sharesAtLeast: sharesText(shares.count, shares.decimals) }
  } catch {
    return refused(NO_COUNT)
  }
}

/** Whether a wallet can pay for a gift: it holds enough, it holds less, or its balance could not be read. */
export type Holds = 'enough' | 'short' | 'unread'

/** The balance reads, on Moi's own reader for each chain. Each throws when the chain does not answer. */
export type BalanceIO = Readonly<{
  /** USDC on Base, in its 6-decimal units. */
  usdcOnBase: (owner: Address) => Promise<bigint>
  /** BSC-USD on BNB Chain, in its 18-decimal units. */
  usdtOnBnb: (owner: Address) => Promise<bigint>
}>

const LIVE_BALANCES: BalanceIO = {
  usdcOnBase: async (owner) => {
    const vault = currentVaultOn(8453)?.address
    if (vault === undefined) throw new Error('Moi has no version 3 vault on Base.')
    return baseBuyChain(vault).usdcBalance(owner)
  },
  usdtOnBnb: (owner) => bnbBuyChain().bscUsdBalance(owner),
}

/**
 * Whether `wallet` holds the gift's `total` (millionths of a dollar): USDC on Base, read through buyChain, and
 * BSC-USD on BNB Chain at one dollar each, read through bnbBuyChain. Only the stablecoin is read; the network fee
 * is the engine's to check. 'unread' for a wallet that is not an address, a total that is not above zero, or a
 * chain that did not answer, so a balance nobody read never lets Send through. Never throws.
 */
export async function walletHolds(chainId: VaultChainId, wallet: string, total: bigint, io: BalanceIO = LIVE_BALANCES): Promise<Holds> {
  const owner = parseAddress(wallet)
  if (owner === null || typeof total !== 'bigint' || total <= 0n) return 'unread'
  try {
    const held: unknown = chainId === 56 ? await io.usdtOnBnb(owner) : await io.usdcOnBase(owner)
    if (typeof held !== 'bigint') return 'unread'
    return held >= (chainId === 56 ? usdtForDollars(total) : total) ? 'enough' : 'short'
  } catch {
    return 'unread'
  }
}

const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined)

/**
 * True for a smart-contract wallet: the passkey wallet ('base_account'), or a wallet whose capabilities for the chain
 * answer atomic.status 'supported', atomic.supported true or atomicBatch.supported true, the three spellings
 * walletPort.ts reads. An atomic.status of 'ready' is a plain account that could become a smart one if its owner
 * agrees, so it is not one yet, and anything else, null included, is a plain account.
 */
export function isSmartWallet(walletClientType: string, capabilities: unknown): boolean {
  if (walletClientType === PASSKEY_WALLET) return true
  const atomic = field(capabilities, 'atomic')
  return field(atomic, 'status') === 'supported' || field(atomic, 'supported') === true || field(field(capabilities, 'atomicBatch'), 'supported') === true
}

/**
 * A Base version 3 vault's reads in the shape recoverBuy takes, on Moi's own Base reader unless a test hands
 * `client`: keyUsed at the block it is given, nextGiftId from baseBuyChain, and giftAt null for a gift whose state
 * is 'None'. Each read throws when the chain does not answer or names a state a version 3 vault does not have.
 */
export function baseRecoveryReads(client?: BuyChainClient): BuyRecoveryReads {
  return {
    keyUsed: async (vault, key, blockNumber) => {
      const reader = client ?? readerFor(8453)
      if (reader === undefined) throw new Error('No reader for Base.')
      return reader.readContract({ address: vault, abi: b20GiftVaultAbi, functionName: 'keyUsed', args: [key], blockNumber })
    },
    nextGiftId: (vault) => baseBuyChain(vault, client).nextGiftId(),
    giftAt: async (vault, id) => {
      const gift = await baseBuyChain(vault, client).getGift(id)
      return gift.state === 'None' ? null : { sender: gift.sender, claimKey: gift.claimKey }
    },
  }
}

/** What settling a saved version 3 key reaches: one chain's vault reads and clock, and this browser's lists. */
export type VaultRecoveryIO = Readonly<{
  chainId: VaultChainId
  reads: BuyRecoveryReads
  /** The latest block, its number and its time in seconds from one read, or undefined when the chain does not answer. */
  now: () => Promise<ChainBlock | undefined>
  finish: (making: MakingGift, giftId: bigint) => boolean
  drop: (claimKey: Hex) => boolean
}>

/** The live wiring for chain `chainId`: Moi's own reader for it and this browser's storage. */
export function liveVaultRecovery(chainId: VaultChainId): VaultRecoveryIO {
  const store = { finish: finishMaking, drop: dropMaking }
  if (chainId === 8453) return { chainId, reads: baseRecoveryReads(), now: () => latestBlock(8453), ...store }
  // Built on the first read, so a reader that cannot be made fails that read and never the page. The clock and the
  // vault reads share one reader.
  let reader: PublicClient | undefined
  let made: BnbBuyChain | undefined
  const bnb = (): BnbBuyChain => (made ??= bnbBuyChain((reader ??= bnbReader())))
  return {
    chainId,
    reads: {
      keyUsed: (vault, key, blockNumber) => bnb().recovery.keyUsed(vault, key, blockNumber),
      nextGiftId: (vault) => bnb().recovery.nextGiftId(vault),
      giftAt: (vault, id) => bnb().recovery.giftAt(vault, id),
    },
    now: async () => {
      try {
        return await bnbLatestBlock((reader ??= bnbReader()))
      } catch {
        return undefined
      }
    },
    ...store,
  }
}

/**
 * How a saved version 3 key settled, in the shapes the unfinished list already shows. A found gift names its chain
 * and vault as well as its id, because each vault numbers its gifts on its own.
 */
export type VaultSettled =
  | Readonly<{ kind: 'found'; giftId: bigint; chainId: VaultChainId; vault: Address }>
  | Extract<Settled, Readonly<{ kind: 'gone' | 'in_flight' | 'unreadable' }>>

async function blockNow(io: Pick<VaultRecoveryIO, 'now'>): Promise<ChainBlock | undefined> {
  try {
    return await io.now()
  } catch {
    return undefined
  }
}

// The record's vault as the registry holds it, or null unless it is a version 3 vault on the chain `io` reads.
// Old records carry no vault or an old one, and their keys belong to the old recovery: they never reach recoverBuy.
const v3VaultOf = (making: MakingGift, io: Pick<VaultRecoveryIO, 'chainId'>): Address | null =>
  making.chainId === io.chainId ? v3VaultAddress(making.chainId, making.vault) : null

/**
 * Settles one saved key of a version 3 purchase, the chain deciding. A record that names no version 3 vault on
 * io's chain, and a clock that does not answer, are 'unreadable' with nothing read or changed. Otherwise recoverBuy
 * with the latest block read first, the key's use read at that block: 'found' puts the gift on the sent list and
 * names its chain and vault (and is 'unreadable' when the browser would not keep it, so the key stays); 'drop' lets
 * the key go ('gone'); 'waiting' is 'in_flight'; 'unknown' is 'unreadable'.
 */
export async function settleVaultMaking(making: MakingGift, io: VaultRecoveryIO): Promise<VaultSettled> {
  const vault = v3VaultOf(making, io)
  if (vault === null) return { kind: 'unreadable', making }
  const block = await blockNow(io)
  if (block === undefined) return { kind: 'unreadable', making }
  const settled = await recoverBuy({ ...making, vault }, io.reads, block)
  switch (settled.kind) {
    case 'found':
      return io.finish(making, settled.giftId) ? { kind: 'found', giftId: settled.giftId, chainId: io.chainId, vault } : { kind: 'unreadable', making }
    case 'drop':
      io.drop(making.claimKey)
      return { kind: 'gone' }
    case 'waiting':
      return { kind: 'in_flight', making }
    case 'unknown':
      return { kind: 'unreadable', making }
  }
}

/** What a gift holds for each person, by its token's own count, and when it can be taken back (Unix seconds). */
export type GiftHold = Readonly<{ shares: string; label: string; expiry: number }>

/**
 * A made gift as the page shows it once linked. `link` is null when this page's origin cannot carry one; `kept` is
 * false when the browser would not put it on the sent list, so its link must be copied now. `chain` is the chain's
 * name as a person reads it.
 */
export type BuyLinked = Readonly<{
  kind: 'linked'
  chainId: VaultChainId
  chain: string
  vault: Address
  giftId: bigint
  link: string | null
  kept: boolean
  people: number
  hold: GiftHold | null
}>

/** What recoverNow reaches besides the vault reads: the saved keys, the page's origin and the gift read. */
export type RecoverNowIO = VaultRecoveryIO &
  Readonly<{
    list: () => readonly MakingGift[]
    origin: string
    hold: (chainId: VaultChainId, vault: Address, giftId: bigint) => Promise<GiftHold | null>
  }>

const liveRecoverNow = (chainId: VaultChainId): RecoverNowIO => ({
  ...liveVaultRecovery(chainId),
  list: listMaking,
  origin: globalThis.location?.origin ?? '',
  hold: (at, vault, giftId) => readHold(at, vault, giftId),
})

const linkOf = (origin: string, chainId: VaultChainId, vault: Address, giftId: bigint, key: Hex): string | null => {
  try {
    return vaultGiftLink(origin, chainId, vault, giftId, key)
  } catch {
    return null
  }
}

/**
 * Looks for the gift at once after a run stopped at not_read_back: the saved record with `claimKey` on `chainId`,
 * settled by recoverBuy. Only a found gift changes anything: it goes on the sent list (finishMaking), and the answer
 * is the linked state, with the link and what the gift holds. Anything else answers null and changes nothing, so
 * the stop's words stand and the key stays for the unfinished list. Never drops a key. Never throws for a read.
 */
export async function recoverNow(chainId: VaultChainId, claimKey: Hex, io: RecoverNowIO = liveRecoverNow(chainId)): Promise<BuyLinked | null> {
  const wanted = typeof claimKey === 'string' ? claimKey.toLowerCase() : ''
  const making = io.list().find((entry) => entry.chainId === chainId && entry.claimKey.toLowerCase() === wanted)
  const vault = making === undefined ? null : v3VaultOf(making, io)
  if (making === undefined || vault === null) return null
  const block = await blockNow(io)
  if (block === undefined) return null
  const settled = await recoverBuy({ ...making, vault }, io.reads, block)
  if (settled.kind !== 'found') return null
  const { giftId } = settled
  const kept = io.finish(making, giftId)
  const hold = await io.hold(chainId, vault, giftId).catch(() => null)
  return {
    kind: 'linked',
    chainId,
    chain: vaultByAddress(chainId, vault)?.chain ?? '',
    vault,
    giftId,
    link: linkOf(io.origin, chainId, vault, giftId, making.claimKey),
    kept,
    people: making.people,
    hold,
  }
}

/**
 * What gift `giftId` holds for each person and when it can be taken back, read from the vault by readVaultGift:
 * sharesText(sharesPerSlot, decimals), tokenLabel(name, symbol) and the expiry. Null when the gift could not be read,
 * is not there, or its share count or decimals would not read. Never throws.
 */
export async function readHold(chainId: VaultChainId, vault: string, giftId: bigint, read: typeof readVaultGift = readVaultGift): Promise<GiftHold | null> {
  try {
    const answer = await read(chainId, vault, giftId)
    if (answer.kind !== 'gift') return null
    const { gift, sharesPerSlot, token } = answer.snapshot
    if (gift.state === 'None' || sharesPerSlot === null || token.decimals === null) return null
    return { shares: sharesText(sharesPerSlot, token.decimals), label: tokenLabel(token.name, token.symbol), expiry: Number(gift.expiry) }
  } catch {
    return null
  }
}

/** One line of the Base progress list, as SendSheet draws it. */
export type BuySheetRow = Readonly<{ id: BuyRowId; state: RowState; hash: Hex | null }>

/** One line of the BNB Chain progress list, as SendSheet draws it. */
export type BnbSheetRow = Readonly<{ id: BnbBuyRow; state: RowState; hash: Hex | null }>

/**
 * The Base list before the run starts: the ownership signature, the price and the read-back, all waiting. The
 * lines of the way the purchase is paid are added as the run reaches them, because the run chooses the way then.
 */
export function baseBuySheet(): readonly BuySheetRow[] {
  return [
    { id: 'prove', state: 'waiting', hash: null },
    { id: 'price', state: 'waiting', hash: null },
    { id: 'read', state: 'waiting', hash: null },
  ]
}

/**
 * The Base list after one of runBaseBuy's rows: the line takes the row's state, and keeps its hash when the row
 * brings none. A line not yet in the list goes in just before 'read', so the payment lines stay in the order the
 * run reached them. Returns a new list.
 */
export function applyBuyRow(rows: readonly BuySheetRow[], row: BuyRow): readonly BuySheetRow[] {
  const at = rows.findIndex((entry) => entry.id === row.row)
  if (at >= 0) return rows.map((entry, index) => (index === at ? { id: entry.id, state: row.state, hash: row.hash ?? entry.hash } : entry))
  const added: BuySheetRow = { id: row.row, state: row.state, hash: row.hash ?? null }
  const read = rows.findIndex((entry) => entry.id === 'read')
  return read < 0 ? [...rows, added] : [...rows.slice(0, read), added, ...rows.slice(read)]
}

/**
 * The BNB Chain list after one of runBnbBuy's events. A 'path' event starts the list over with its lines, all
 * waiting: the run names its lines once it knows whether the Permit2 approval comes first. A 'row' event moves that
 * line on, keeping its hash when the event brings none; a row the list does not hold changes nothing. Returns a new
 * list.
 */
export function applyBnbBuyEvent(rows: readonly BnbSheetRow[] | null, event: BnbBuyEvent): readonly BnbSheetRow[] | null {
  if (event.kind === 'path') return event.rows.map((id): BnbSheetRow => ({ id, state: 'waiting', hash: null }))
  if (rows === null) return null
  return rows.map((entry) => (entry.id === event.row ? { id: entry.id, state: event.state, hash: event.hash ?? entry.hash } : entry))
}

/** The page's own refusal code for an order that would give each person less than the figure the sender saw. */
export const PRICE_MOVED = 'price_moved'

// Ruling R1, exact. The order's own floor is the least the purchase can bring, so it is what must cover the figure
// shown. A head count that is not a whole number from 1 can share nothing out, so it fails closed.
const under = (floor: bigint, slots: number, shown: bigint): boolean => !Number.isSafeInteger(slots) || slots < 1 || floor / BigInt(slots) < shown

/**
 * The ports with server.quote held to the figure shown: an order whose own floor (minStockOut) shared among the
 * gift's slots comes out under `shownPerSlotAtLeast` answers { kind: 'refused', code: PRICE_MOVED } before the run
 * checks it or a wallet sees it, so the page prices the gift again and the sender agrees to the new figure. The
 * "at least" the sender saw therefore always holds. Every other answer, and every other port, passes through unchanged.
 */
export function guardBaseQuote(ports: BuyPorts, shownPerSlotAtLeast: bigint): BuyPorts {
  const quote = ports.server.quote
  const guarded: BuyServerPort['quote'] = async (ask) => {
    const order = await quote(ask)
    return order.kind === 'order' && under(order.minStockOut, ask.terms.slots, shownPerSlotAtLeast) ? ({ kind: 'refused', code: PRICE_MOVED } satisfies Refused) : order
  }
  return { ...ports, server: { ...ports.server, quote: guarded } }
}

/** As guardBaseQuote, for BNB Chain's ports. The request's options pass through to the server. */
export function guardBnbQuote(ports: BnbBuyPorts, shownPerSlotAtLeast: bigint): BnbBuyPorts {
  const quote = ports.server.quote
  const guarded: BnbBuyServer['quote'] = async (ask, options) => {
    const order = await quote(ask, options)
    return order.kind === 'order' && under(order.minStockOut, ask.terms.slots, shownPerSlotAtLeast) ? { kind: 'refused', code: PRICE_MOVED } : order
  }
  return { ...ports, server: { ...ports.server, quote: guarded } }
}

// The stops whose code is Moi's own refusal, with words of its own. Every other code names a rule of the page's
// checks, which says nothing more to a sender.
const CODE_SAYS_WHY: ReadonlySet<BuyStopReason> = new Set(['server_refused', 'relay_refused'])

/**
 * What a stopped Base run says: the stop's own words, then, for a refusal by Moi ('server_refused' or
 * 'relay_refused') that carries a code, that code's words after a space.
 */
export function buyStopText(stop: Pick<BuyStopped, 'reason' | 'code'>): string {
  const said = wordsFor(stop.reason)
  return CODE_SAYS_WHY.has(stop.reason) && typeof stop.code === 'string' && stop.code !== '' ? `${said} ${wordsFor(stop.code)}` : said
}

// The price refusals another try cannot change: the page, the stock or the amount must change first.
const FINAL_PRICE_CODES: ReadonlySet<string> = new Set([
  'bad_request',
  'price:bad_request',
  'price:blocked_place',
  'price:unknown_vault',
  'price:unlisted_token',
  'price:bad_slots',
  'price:bad_amount',
  'price:over_cap',
  'price:too_little_each',
  'price:impact_too_high',
])

/**
 * The words for a refusal of Base's price route, by its code exactly as the server or the page sent it. `again` is
 * false only for the codes no second try could change.
 */
export function basePriceRefusal(code: string): RefusalWords {
  return { text: wordsFor(code), again: !FINAL_PRICE_CODES.has(code) }
}
