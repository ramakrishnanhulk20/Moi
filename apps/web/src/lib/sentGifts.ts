import type { Address, Hex } from 'viem'
import { firstVaultOn, vaultByAddress } from './vaults.ts'

// What this browser keeps for someone who sends gifts: the key of a gift while it is being made, and the gifts
// already made. A gift's key is the gift's link, so it is saved before a wallet is asked for anything, and a tab
// that closes halfway can never lose it. Nothing here is logged, sent anywhere or put in an address: these
// functions only read and write the browser's own storage, and every access is guarded because a browser can
// block storage outright.
//
// Two vaults share one chain id on Base and on BNB Chain, so gift 5 of one is not gift 5 of the other. A saved
// gift is named by its chain, its vault and its id together (sentGiftKey). Records saved before there were two
// vaults carry no vault and mean their chain's first vault, which is what every page before then read.

/** A gift whose key is saved and whose making has begun. `stage` says how far it got. */
export type MakingGift = Readonly<{
  chainId: number
  /** The vault the gift is made in, checksummed. Absent from older records, which mean their chain's first vault. */
  vault?: Address
  sender: Address
  claimKey: Hex
  /** The vault's next gift id when the key was saved: the gift, if it exists, has this id or a later one. */
  firstId: string
  stock: Address
  ticker: string
  name: string
  /** Dollars paid, in millionths of a dollar: USDC on Base, and on BNB Chain the USDT paid at one dollar each. */
  usdcIn: string
  people: number
  expiry: string
  note: Hex
  /** Chain time, in seconds, when the key was saved. */
  madeAt: number
  /** 'bought' once the stock is in the sender's wallet and only the gift itself is left to make. */
  stage: 'started' | 'bought'
  /**
   * Chain time when a run stopped with nothing made, or null. Some wallets say no to a thing they did send, so
   * the key is not dropped on the spot: it waits, and the chain has the last word on whether it was used.
   */
  stoppedAt: number | null
  /**
   * Chain time after which the gift's own making call can no longer be mined, where the chain's code names one.
   * On BNB Chain the vault refuses a gift with under an hour to run, so a key still unused past this made nothing.
   */
  landsBefore?: number
  /**
   * True when the gift was to be made as one batch the wallet sends. The wallet may have sent it even after saying
   * no, so a batch record is never given a stoppedAt: its key is let go only once the chain says it was never used
   * and its time has run out.
   */
  batch?: true
}>

/** How a gift ended. Once it has, nothing about it can change. */
export type FinalState = 'claimed' | 'declined' | 'taken_back' | 'closed' | 'refunded'

/** A gift that is on the chain. `claimKey` is null once the gift has ended: the key has done its job and is erased. */
export type SentGift = Readonly<{
  chainId: number
  /** The vault the gift is in, checksummed. Absent from older records, which mean their chain's first vault. */
  vault?: Address
  giftId: string
  sender: Address
  claimKey: Hex | null
  ticker: string
  name: string
  /** Dollars paid, in millionths of a dollar: USDC on Base, and on BNB Chain the USDT paid at one dollar each. */
  usdcIn: string
  people: number
  madeAt: number
  final: FinalState | null
}>

const MAKING = 'moi:making'
const SENT = 'moi:sent'
const PROBE = 'moi:probe'

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const KEY = /^0x[0-9a-fA-F]{64}$/
const HEX = /^0x(?:[0-9a-fA-F]{2})*$/
const DIGITS = /^(0|[1-9][0-9]{0,77})$/
const GIFT_ID = /^[1-9][0-9]{0,77}$/
const FINALS: readonly string[] = ['claimed', 'declined', 'taken_back', 'closed', 'refunded']

const watchers = new Set<() => void>()
let version = 0

function changed(): void {
  version += 1
  for (const notify of watchers) notify()
}

/** Calls `notify` whenever the saved gifts change, in this tab or another. Returns the way to stop. */
export function watchSentGifts(notify: () => void): () => void {
  watchers.add(notify)
  const onStorage = (event: StorageEvent) => {
    if (event.key === MAKING || event.key === SENT || event.key === null) changed()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    watchers.delete(notify)
    window.removeEventListener('storage', onStorage)
  }
}

/** A number that goes up each time the saved gifts change: what a page watches to know when to read again. */
export function sentGiftsVersion(): number {
  return version
}

function area(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** True when this browser lets the page write a value, read it back and remove it. */
export function storageWorks(): boolean {
  try {
    const storage = area()
    if (storage === null) return false
    storage.setItem(PROBE, '1')
    const kept = storage.getItem(PROBE) === '1'
    storage.removeItem(PROBE)
    return kept
  } catch {
    return false
  }
}

// A value that is not a JSON list is read as empty: it holds nothing this page could use. Entries this page
// does not recognise are kept as they are, so an older or newer version of the page never erases a key.
function readList(name: string): unknown[] | null {
  try {
    const storage = area()
    if (storage === null) return null
    const text = storage.getItem(name)
    if (text === null) return []
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return null
  }
}

function writeList(name: string, list: unknown[]): boolean {
  try {
    const storage = area()
    if (storage === null) return false
    if (list.length === 0) storage.removeItem(name)
    else storage.setItem(name, JSON.stringify(list))
    changed()
    return true
  } catch {
    return false
  }
}

const text = (value: unknown, most: number): string => (typeof value === 'string' ? value.slice(0, most) : '')
const wholeNumber = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0

// The vault a stored value names on `chainId`: undefined when it names none, the checksummed address of one of
// Moi's vaults on that chain, or null for anything else. A record whose vault is null is not read at all, never
// read as its chain's first vault, so a gift in one vault is never shown or ended as a gift in another.
function savedVault(chainId: number, value: unknown): Address | null | undefined {
  if (value === undefined) return undefined
  return vaultByAddress(chainId, value)?.address ?? null
}

/**
 * The one name of a saved gift, `<chainId>:<vault>:<giftId>`, for every list key, lookup and finals key. A gift
 * that names no vault has its chain's first vault. The vault goes through the registry's one address parser, so a
 * lowercase and a checksummed address give the same name. A vault that is not one of Moi's on that chain, or a
 * chain with no first vault, gives an empty vault part, which no gift in a Moi vault ever has.
 */
export function sentGiftKey(gift: Readonly<{ chainId: number; vault?: string; giftId: string | bigint }>): string {
  const vault = gift.vault === undefined ? firstVaultOn(gift.chainId) : vaultByAddress(gift.chainId, gift.vault)
  return `${gift.chainId}:${vault?.address ?? ''}:${gift.giftId}`
}

function asMaking(value: unknown): MakingGift | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (!wholeNumber(v.chainId) || !wholeNumber(v.madeAt) || !wholeNumber(v.people) || v.people < 1) return null
  if (typeof v.sender !== 'string' || !ADDRESS.test(v.sender)) return null
  if (typeof v.stock !== 'string' || !ADDRESS.test(v.stock)) return null
  if (typeof v.claimKey !== 'string' || !KEY.test(v.claimKey)) return null
  if (typeof v.note !== 'string' || !HEX.test(v.note)) return null
  if (typeof v.firstId !== 'string' || !GIFT_ID.test(v.firstId)) return null
  if (typeof v.usdcIn !== 'string' || !DIGITS.test(v.usdcIn)) return null
  if (typeof v.expiry !== 'string' || !DIGITS.test(v.expiry)) return null
  const vault = savedVault(v.chainId, v.vault)
  if (vault === null) return null
  return {
    chainId: v.chainId,
    ...(vault === undefined ? {} : { vault }),
    sender: v.sender as Address,
    claimKey: v.claimKey as Hex,
    firstId: v.firstId,
    stock: v.stock as Address,
    ticker: text(v.ticker, 16),
    name: text(v.name, 64),
    usdcIn: v.usdcIn,
    people: v.people,
    expiry: v.expiry,
    note: v.note as Hex,
    madeAt: v.madeAt,
    stage: v.stage === 'bought' ? 'bought' : 'started',
    stoppedAt: wholeNumber(v.stoppedAt) ? v.stoppedAt : null,
    ...(wholeNumber(v.landsBefore) ? { landsBefore: v.landsBefore } : {}),
    ...(v.batch === true ? { batch: true as const } : {}),
  }
}

function asSent(value: unknown): SentGift | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (!wholeNumber(v.chainId) || !wholeNumber(v.madeAt) || !wholeNumber(v.people) || v.people < 1) return null
  if (typeof v.giftId !== 'string' || !GIFT_ID.test(v.giftId)) return null
  if (typeof v.sender !== 'string' || !ADDRESS.test(v.sender)) return null
  if (typeof v.usdcIn !== 'string' || !DIGITS.test(v.usdcIn)) return null
  const vault = savedVault(v.chainId, v.vault)
  if (vault === null) return null
  const final = typeof v.final === 'string' && FINALS.includes(v.final) ? (v.final as FinalState) : null
  // A key left beside an ended gift is not read, so it never reaches the screen.
  const claimKey = final === null && typeof v.claimKey === 'string' && KEY.test(v.claimKey) ? (v.claimKey as Hex) : null
  return {
    chainId: v.chainId,
    ...(vault === undefined ? {} : { vault }),
    giftId: v.giftId,
    sender: v.sender as Address,
    claimKey,
    ticker: text(v.ticker, 16),
    name: text(v.name, 64),
    usdcIn: v.usdcIn,
    people: v.people,
    madeAt: v.madeAt,
    final,
  }
}

const hasKey = (entry: unknown, claimKey: string): boolean =>
  typeof entry === 'object' && entry !== null && typeof (entry as { claimKey?: unknown }).claimKey === 'string' && (entry as { claimKey: string }).claimKey.toLowerCase() === claimKey.toLowerCase()

const isGift = (entry: unknown, key: string): boolean => {
  const sent = asSent(entry)
  return sent !== null && sentGiftKey(sent) === key
}

/** The gifts whose making has begun and not finished, oldest first. */
export function listMaking(): MakingGift[] {
  return (readList(MAKING) ?? []).map(asMaking).filter((entry): entry is MakingGift => entry !== null)
}

/**
 * Saves a gift's key before anything is sent. False when the browser would not keep it, or the record names a
 * vault that is not one of Moi's on its chain, and then nothing may be sent.
 */
export function keepMaking(making: MakingGift): boolean {
  const vault = savedVault(making.chainId, making.vault)
  if (vault === null) return false
  const list = readList(MAKING)
  if (list === null) return false
  const record = vault === undefined ? making : { ...making, vault }
  const saved = writeList(MAKING, [...list.filter((entry) => !hasKey(entry, making.claimKey)), record])
  // Read back, because a browser in a private window can accept a write and keep nothing.
  return saved && listMaking().some((entry) => hasKey(entry, making.claimKey))
}

const isBatch = (entry: unknown): boolean => typeof entry === 'object' && entry !== null && (entry as { batch?: unknown }).batch === true

/**
 * Changes how far a saved gift has got. False when the browser would not keep the change. A batch record takes no
 * stoppedAt: that is dropped from the change, so a wallet's no never shortens the wait on its key.
 */
export function patchMaking(claimKey: Hex, patch: Partial<Pick<MakingGift, 'stage' | 'stoppedAt'>>): boolean {
  const list = readList(MAKING)
  if (list === null) return false
  const forBatch = { ...patch }
  delete forBatch.stoppedAt
  return writeList(
    MAKING,
    list.map((entry) => (hasKey(entry, claimKey) ? { ...(entry as object), ...(isBatch(entry) ? forBatch : patch) } : entry)),
  )
}

/** Forgets a saved key. Only for a key the chain says was never used, or whose gift is safely on the sent list. */
export function dropMaking(claimKey: Hex): boolean {
  const list = readList(MAKING)
  if (list === null) return false
  return writeList(
    MAKING,
    list.filter((entry) => !hasKey(entry, claimKey)),
  )
}

/** The gifts sent from this browser, newest first. */
export function listSent(): SentGift[] {
  return (readList(SENT) ?? [])
    .map(asSent)
    .filter((entry): entry is SentGift => entry !== null)
    .sort((a, b) => b.madeAt - a.madeAt || Number(BigInt(b.giftId) - BigInt(a.giftId)))
}

/**
 * Adds a gift to the sent list. A gift already there, the same chain, vault and id, is replaced, unless it has
 * ended: its key is not put back on the device. False when the browser would not keep it, or the gift names a
 * vault that is not one of Moi's on its chain.
 */
export function keepSent(gift: SentGift): boolean {
  const vault = savedVault(gift.chainId, gift.vault)
  if (vault === null) return false
  const list = readList(SENT)
  if (list === null) return false
  const key = sentGiftKey(gift)
  if (list.some((entry) => isGift(entry, key) && asSent(entry)?.final !== null)) return true
  const record = vault === undefined ? gift : { ...gift, vault }
  return writeList(SENT, [...list.filter((entry) => !isGift(entry, key)), record])
}

/**
 * The gift is on the chain: it goes on the sent list first, and only then is its saved key let go. If the list
 * would not take it, the key stays where it is. False in that case.
 */
export function finishMaking(making: MakingGift, giftId: bigint): boolean {
  const kept = keepSent({
    chainId: making.chainId,
    ...(making.vault === undefined ? {} : { vault: making.vault }),
    giftId: giftId.toString(),
    sender: making.sender,
    claimKey: making.claimKey,
    ticker: making.ticker,
    name: making.name,
    usdcIn: making.usdcIn,
    people: making.people,
    madeAt: making.madeAt,
    final: null,
  })
  if (kept) dropMaking(making.claimKey)
  return kept
}

// A finals key in either spelling, put in the form sentGiftKey writes: `<chainId>:<vault>:<giftId>`, or
// `<chainId>:<giftId>` as pages before version 3 write it, which names the chain's first vault. Null for anything
// else, a vault that is not one of Moi's on that chain included, so an answer read from one vault never ends a
// gift in another.
function finalsKey(name: string): string | null {
  const parts = name.split(':')
  if (parts.length !== 2 && parts.length !== 3) return null
  const chain = parts[0] ?? ''
  const giftId = parts[parts.length - 1] ?? ''
  const chainId = Number(chain)
  if (!DIGITS.test(chain) || !Number.isSafeInteger(chainId) || !GIFT_ID.test(giftId)) return null
  if (parts.length === 2) return sentGiftKey({ chainId, giftId })
  const vault = parts[1] ?? ''
  return vaultByAddress(chainId, vault) === null ? null : sentGiftKey({ chainId, vault, giftId })
}

/**
 * Marks each gift named in `finals` as ended and erases its key, so no key stays on the device for a gift that
 * can no longer be opened. `finals` is keyed by sentGiftKey, `${chainId}:${vault}:${giftId}`; the older
 * `${chainId}:${giftId}` still names the chain's first vault. True when a record changed and was saved.
 */
export function sealEnded(finals: Readonly<Record<string, FinalState>>): boolean {
  const list = readList(SENT)
  if (list === null) return false
  const ended = new Map<string, FinalState>()
  for (const [name, final] of Object.entries(finals)) {
    const key = finalsKey(name)
    if (key !== null) ended.set(key, final)
  }
  let touched = false
  const next = list.map((entry) => {
    const sent = asSent(entry)
    const final = sent === null ? undefined : ended.get(sentGiftKey(sent))
    if (sent === null || final === undefined) return entry
    if (sent.final === final && !('claimKey' in (entry as object) && (entry as { claimKey: unknown }).claimKey !== null)) return entry
    touched = true
    return { ...sent, claimKey: null, final }
  })
  return touched && writeList(SENT, next)
}

/**
 * Takes a gift off the sent list. For a gift that has ended, when its sender no longer wants the line. With no
 * `vault`, the gift is the one in its chain's first vault.
 */
export function dropSent(chainId: number, giftId: string, vault?: string): boolean {
  const list = readList(SENT)
  if (list === null) return false
  const key = sentGiftKey({ chainId, vault, giftId })
  return writeList(
    SENT,
    list.filter((entry) => !isGift(entry, key)),
  )
}
