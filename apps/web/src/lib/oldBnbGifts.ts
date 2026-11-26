import { parseGiftId, parseLink } from '@moi/bnb/gift'
import { getAddress, zeroAddress, type Hex } from 'viem'
import type { MakingGift, SentGift } from './sentGifts.ts'

// The gifts the first BNB Chain site kept in this browser, so the sent list can show them too. That site saved
// them per sender under its own keys and in its own shapes. This file only reads those keys: it never writes or
// deletes one, so the first site goes on working exactly as it did.

/** What the first site kept, as records of this site. */
export type OldBnbGifts = Readonly<{ making: readonly MakingGift[]; sent: readonly SentGift[] }>

const BNB_CHAIN_ID = 56
// The first site wrote the sender into the key's name, lowercased.
const OLD_KEY = /^moi:(links|pending):(0x[0-9a-f]{40})$/
const KEY_TEXT = /^0x[0-9a-fA-F]{64}$/
const HEX_TEXT = /^0x(?:[0-9a-fA-F]{2})*$/
// The BNB core sets a pending gift's landsBefore to its expiry less the vault's one hour MIN_LIFETIME.
const VAULT_MIN_LIFETIME = 3_600

const NOTHING: OldBnbGifts = Object.freeze({ making: [], sent: [] })

const chainSeconds = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function listAt(storage: Storage, name: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(name) ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function asMaking(value: unknown, sender: string): MakingGift | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  // A record filed under another sender's name is not one the first site wrote.
  if (typeof v.senderAddress !== 'string' || v.senderAddress.toLowerCase() !== sender) return null
  if (typeof v.claimKey !== 'string' || !KEY_TEXT.test(v.claimKey)) return null
  if (typeof v.sealedNote !== 'string' || !HEX_TEXT.test(v.sealedNote)) return null
  if (!chainSeconds(v.createdAt) || !chainSeconds(v.landsBefore)) return null
  return {
    chainId: BNB_CHAIN_ID,
    sender: getAddress(sender),
    claimKey: v.claimKey.toLowerCase() as Hex,
    firstId: '1',
    stock: zeroAddress,
    ticker: '',
    name: '',
    usdcIn: '0',
    people: 1,
    expiry: String(v.landsBefore + VAULT_MIN_LIFETIME),
    note: v.sealedNote as Hex,
    madeAt: v.createdAt,
    stage: 'started',
    // The first site marked a key whose making call the wallet refused; the chain still has the last word.
    stoppedAt: v.declined === true ? v.createdAt : null,
    landsBefore: v.landsBefore,
  }
}

function asSent(value: unknown, sender: string): SentGift | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.symbol !== 'string' || typeof v.createdAt !== 'number' || !Number.isFinite(v.createdAt) || v.createdAt < 0) return null
  let giftId: bigint
  try {
    giftId = parseGiftId(typeof v.giftId === 'string' ? v.giftId : '')
  } catch {
    return null
  }
  const final = v.final === 'Claimed' ? 'claimed' : v.final === 'Refunded' ? 'refunded' : null
  let claimKey: Hex | null = null
  if (final === null) {
    try {
      const link = parseLink(typeof v.link === 'string' ? v.link : '')
      if (link.giftId !== giftId) return null
      claimKey = link.claimKey
    } catch {
      return null
    }
  }
  return {
    chainId: BNB_CHAIN_ID,
    giftId: giftId.toString(),
    sender: getAddress(sender),
    claimKey,
    ticker: v.symbol.replace(/[^\x20-\x7e]/g, '').slice(0, 16),
    name: '',
    usdcIn: '0',
    people: 1,
    // The first site timed its links by the device clock in milliseconds.
    madeAt: Math.floor(v.createdAt / 1000),
    final,
    wrapped: false,
  }
}

/**
 * Every gift the first BNB Chain site kept in this browser, for every sender it kept them for: its unfinished
 * keys (`moi:pending:<sender>`) as gifts being made, and its links (`moi:links:<sender>`) as sent gifts. The first
 * site kept no stock address, no name and no dollar figure, so on every record here `stock` is the zero address,
 * `name` is empty and `usdcIn` is '0', which is not an amount to show. It kept no wrap state either, so every sent
 * gift reads as unwrapped: wrapping a gift that is already wrapped costs nothing. A link whose key does not read,
 * or whose gift number differs from its record's, is left out, as is anything else this file does not recognise.
 * Answers nothing at all when the browser's storage cannot be read.
 */
export function oldBnbGifts(): OldBnbGifts {
  try {
    const storage = globalThis.localStorage
    if (storage === undefined || storage === null) return NOTHING
    const names: string[] = []
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index)
      if (name !== null) names.push(name)
    }
    const making: MakingGift[] = []
    const sent: SentGift[] = []
    for (const name of names) {
      const match = OLD_KEY.exec(name)
      if (match === null) continue
      const [, kind, sender = ''] = match
      for (const entry of listAt(storage, name)) {
        if (kind === 'pending') {
          const record = asMaking(entry, sender)
          if (record !== null) making.push(record)
        } else {
          const record = asSent(entry, sender)
          if (record !== null) sent.push(record)
        }
      }
    }
    return { making, sent }
  } catch {
    return NOTHING
  }
}
