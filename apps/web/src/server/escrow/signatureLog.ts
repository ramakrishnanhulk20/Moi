import { maxUint256, maxUint64, type Address, type Hex } from 'viem'
import type { Store } from '@moi/base/store'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import { MAX_ALARM_ITEMS, type PriceProvider, type SecondPriceBasis, type ServerOkLog, type ServerOkLogEntry } from '@moi/escrow/serverOk'

// Moi's own record of every ServerOk its approvers sign (V3-C86), one hash per vault (ruling 7): the field is the
// ServerOk digest, the value the entry as JSON with every integer as decimal text. The alarm reads it back to find a
// purchase no entry covers, which is how a stolen approver key shows itself; buy-relay reads it to relay only what
// Moi signed. Entries hold a hash of the signature, never the signature.

/** 400 days, refreshed on every write, so a vault in use keeps its whole log and a retired one's log ends. */
export const SIGNATURE_LOG_RETENTION_SECONDS = 400 * 86_400
/** Fields asked for per HSCAN page; one page's reply stays well under the store's reply size limit. */
export const SIGNATURE_LOG_PAGE = 200

/** The scripts this module runs, exported so a test fake can run the same logic under the same names. */
export const SIGNATURE_LOG_SCRIPTS = {
  record: `#!lua flags=allow-key-locking
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 'recorded'`,
  read: `#!lua flags=no-writes,allow-key-locking
return redis.call('HGET', KEYS[1], ARGV[1])`,
  has: `#!lua flags=no-writes,allow-key-locking
return redis.call('HEXISTS', KEYS[1], ARGV[1])`,
  page: `#!lua flags=no-writes,allow-key-locking
return redis.call('HSCAN', KEYS[1], ARGV[1], 'COUNT', ARGV[2])`,
} as const

export type SignatureLog = ServerOkLog &
  Readonly<{
    /** Whether a ServerOk with this digest was logged for this vault: true, false, or 'store_unavailable'. */
    isLogged: (chainId: number, vault: Address, digest: Hex) => Promise<boolean | 'store_unavailable'>
    /**
     * Every entry logged for this vault that parses. 'too_many' past MAX_ALARM_ITEMS, which findUnloggedPurchases
     * would refuse anyway. An entry that does not parse is left out; it could only have cleared a purchase.
     */
    entriesFor: (chainId: number, vault: Address) => Promise<readonly ServerOkLogEntry[] | 'store_unavailable' | 'too_many'>
  }>

const HEX32 = /^0x[0-9a-fA-F]{64}$/
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/
const PROVIDERS: ReadonlySet<string> = new Set<PriceProvider>(['aero', 'binance', 'chainlink'])
const BASES: ReadonlySet<string> = new Set<SecondPriceBasis>(['within_24h', 'closed_market'])
const MAX_SLOTS = 500
const MAX_TOKEN_DECIMALS = 36

const ADDRESSES = ['vault', 'approver', 'payer', 'token', 'gateToken', 'claimKey'] as const
const HASHES = ['digest', 'signatureHash', 'terms', 'noteHash', 'route'] as const
const UINT64S = ['opensAt', 'expiry', 'deadline', 'blockNumber', 'blockTimestamp', 'signedAt'] as const
const UINT256S = ['gateMin', 'amountIn', 'minStockOut'] as const

// The log's key for one of Moi's version 3 vaults. The registry decides, so no other address ever gets a log.
function logKey(store: Store, chainId: number, vault: unknown): Readonly<{ key: string; vault: Address }> {
  const record = vaultByAddress(chainId, vault)
  if (record === null || record.generation !== 'v3') throw new TypeError('The signature log serves only version 3 Moi vaults.')
  return { key: `${store.prefix}serverok:{${record.chainId}:${record.address.toLowerCase()}}`, vault: record.address }
}

function digestOf(digest: unknown): string {
  if (typeof digest !== 'string' || !HEX32.test(digest)) throw new TypeError('A ServerOk digest is 32 bytes of hex.')
  return digest.toLowerCase()
}

const isUint = (value: unknown, max: bigint): value is bigint => typeof value === 'bigint' && value >= 0n && value <= max
const isHash = (value: unknown): value is string => typeof value === 'string' && HEX32.test(value)
const isCount = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max

// One encoder and one decoder with the same field list, so an entry reads back exactly as it was written. Each
// answers undefined for anything off its shape, so nothing unchecked reaches the store or the alarm.
function encode(e: ServerOkLogEntry): string | undefined {
  if (typeof e !== 'object' || e === null || !Number.isSafeInteger(e.chainId) || e.chainId <= 0) return undefined
  const out: Record<string, unknown> = { chainId: e.chainId }
  for (const name of ADDRESSES) {
    const parsed = parseAddress(e[name])
    if (parsed === null) return undefined
    out[name] = parsed
  }
  for (const name of HASHES) {
    if (!isHash(e[name])) return undefined
    out[name] = e[name].toLowerCase()
  }
  for (const name of UINT64S) {
    if (!isUint(e[name], maxUint64)) return undefined
    out[name] = e[name].toString()
  }
  for (const name of UINT256S) {
    if (!isUint(e[name], maxUint256)) return undefined
    out[name] = e[name].toString()
  }
  if (!isCount(e.slots, MAX_SLOTS) || e.slots < 1) return undefined
  out.slots = e.slots
  const { quote, secondPrice: price, venue } = e
  if (!PROVIDERS.has(quote?.provider) || !isUint(quote.stockOut, maxUint256)) return undefined
  out.quote = { provider: quote.provider, stockOut: quote.stockOut.toString() }
  if (!PROVIDERS.has(price?.provider) || !BASES.has(price.basis) || !isUint(price.usd8PerToken, maxUint256)) return undefined
  if (!isCount(price.tokenDecimals, MAX_TOKEN_DECIMALS) || !isUint(price.updatedAt, maxUint64)) return undefined
  out.secondPrice = {
    provider: price.provider,
    usd8PerToken: price.usd8PerToken.toString(),
    tokenDecimals: price.tokenDecimals,
    updatedAt: price.updatedAt.toString(),
    basis: price.basis,
  }
  const at = parseAddress(venue?.venue)
  if (at === null || !isHash(venue.codeHash) || !isHash(venue.settingsHash)) return undefined
  if (venue.feePpm !== undefined && !isCount(venue.feePpm, Number.MAX_SAFE_INTEGER)) return undefined
  out.venue = {
    venue: at,
    codeHash: venue.codeHash.toLowerCase(),
    settingsHash: venue.settingsHash.toLowerCase(),
    ...(venue.feePpm === undefined ? {} : { feePpm: venue.feePpm }),
  }
  return JSON.stringify(out)
}

function decimal(value: unknown, max: bigint): bigint | undefined {
  if (typeof value !== 'string' || !DECIMAL.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed <= max ? parsed : undefined
}

function decode(raw: unknown): ServerOkLogEntry | undefined {
  if (typeof raw !== 'string') return undefined
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof json !== 'object' || json === null) return undefined
  const j = json as Record<string, unknown>
  if (typeof j.chainId !== 'number' || !Number.isSafeInteger(j.chainId) || j.chainId <= 0) return undefined
  const out: Record<string, unknown> = { chainId: j.chainId }
  for (const name of ADDRESSES) {
    const parsed = parseAddress(j[name])
    if (parsed === null) return undefined
    out[name] = parsed
  }
  for (const name of HASHES) {
    if (!isHash(j[name])) return undefined
    out[name] = (j[name] as string).toLowerCase()
  }
  for (const name of UINT64S) {
    const parsed = decimal(j[name], maxUint64)
    if (parsed === undefined) return undefined
    out[name] = parsed
  }
  for (const name of UINT256S) {
    const parsed = decimal(j[name], maxUint256)
    if (parsed === undefined) return undefined
    out[name] = parsed
  }
  if (!isCount(j.slots, MAX_SLOTS) || j.slots < 1) return undefined
  out.slots = j.slots
  const quote = j.quote as Record<string, unknown> | null | undefined
  const stockOut = decimal(quote?.stockOut, maxUint256)
  if (typeof quote?.provider !== 'string' || !PROVIDERS.has(quote.provider) || stockOut === undefined) return undefined
  out.quote = { provider: quote.provider, stockOut }
  const price = j.secondPrice as Record<string, unknown> | null | undefined
  const usd8PerToken = decimal(price?.usd8PerToken, maxUint256)
  const updatedAt = decimal(price?.updatedAt, maxUint64)
  if (typeof price?.provider !== 'string' || !PROVIDERS.has(price.provider) || typeof price.basis !== 'string' || !BASES.has(price.basis)) return undefined
  if (usd8PerToken === undefined || updatedAt === undefined || !isCount(price.tokenDecimals, MAX_TOKEN_DECIMALS)) return undefined
  out.secondPrice = { provider: price.provider, usd8PerToken, tokenDecimals: price.tokenDecimals, updatedAt, basis: price.basis }
  const venue = j.venue as Record<string, unknown> | null | undefined
  const at = parseAddress(venue?.venue)
  if (at === null || !isHash(venue?.codeHash) || !isHash(venue?.settingsHash)) return undefined
  if (venue.feePpm !== undefined && !isCount(venue.feePpm, Number.MAX_SAFE_INTEGER)) return undefined
  out.venue = {
    venue: at,
    codeHash: venue.codeHash.toLowerCase(),
    settingsHash: venue.settingsHash.toLowerCase(),
    ...(venue.feePpm === undefined ? {} : { feePpm: venue.feePpm }),
  }
  return out as ServerOkLogEntry
}

function pageOf(reply: unknown): Readonly<{ cursor: string; pairs: unknown[] }> | undefined {
  if (!Array.isArray(reply) || reply.length !== 2) return undefined
  const [cursor, pairs] = reply as [unknown, unknown]
  const text = typeof cursor === 'number' ? String(cursor) : cursor
  if (typeof text !== 'string' || !/^[0-9]{1,20}$/.test(text) || !Array.isArray(pairs) || pairs.length % 2 !== 0) return undefined
  return { cursor: text, pairs }
}

/**
 * The signature log for every version 3 vault, on `store`, under `<prefix>serverok:{<chainId>:<vault lowercase>}`.
 * - record writes the entry under its digest and refreshes the 400-day expiry in one script. 'recorded' only once
 *   the store holds exactly this entry, a lost reply settled by reading the field back; 'store_unavailable' for an
 *   entry off the log's shape, for a vault that is not one of Moi's version 3 vaults, or on any doubt.
 * - isLogged and entriesFor read without writing, entriesFor page by page with HSCAN.
 * isLogged and entriesFor throw, before any request, for a vault that is not a version 3 Moi vault on `chainId`, and
 * isLogged for a digest that is not 32 bytes of hex.
 */
export function signatureLog(store: Store): SignatureLog {
  const run = async (script: string, key: string, args: string[]): Promise<unknown> => {
    try {
      return await store.redis.eval(script, [key], args)
    } catch {
      return undefined
    }
  }

  return Object.freeze({
    record: async (entry: ServerOkLogEntry) => {
      let key: string
      try {
        key = logKey(store, entry?.chainId, entry?.vault).key
      } catch {
        return 'store_unavailable'
      }
      const value = encode(entry)
      if (value === undefined) return 'store_unavailable'
      const field = entry.digest.toLowerCase()
      const reply = await run(SIGNATURE_LOG_SCRIPTS.record, key, [field, value, String(SIGNATURE_LOG_RETENTION_SECONDS)])
      if (reply === 'recorded') return 'recorded'
      return (await run(SIGNATURE_LOG_SCRIPTS.read, key, [field])) === value ? 'recorded' : 'store_unavailable'
    },

    isLogged: async (chainId: number, vault: Address, digest: Hex) => {
      const { key } = logKey(store, chainId, vault)
      const reply = await run(SIGNATURE_LOG_SCRIPTS.has, key, [digestOf(digest)])
      if (reply === 1 || reply === '1') return true
      if (reply === 0 || reply === '0') return false
      return 'store_unavailable'
    },

    entriesFor: async (chainId: number, vault: Address) => {
      const { key } = logKey(store, chainId, vault)
      const byDigest = new Map<string, ServerOkLogEntry>()
      // HSCAN always ends, and may hand a field back twice; the page cap is a backstop for a store that misbehaves.
      const maxPages = Math.ceil(MAX_ALARM_ITEMS / SIGNATURE_LOG_PAGE) * 4
      let cursor = '0'
      for (let page = 0; ; page += 1) {
        if (page >= maxPages) return 'too_many'
        const read = pageOf(await run(SIGNATURE_LOG_SCRIPTS.page, key, [cursor, String(SIGNATURE_LOG_PAGE)]))
        if (read === undefined) return 'store_unavailable'
        for (let i = 0; i < read.pairs.length; i += 2) {
          const field = read.pairs[i]
          if (typeof field !== 'string' || !HEX32.test(field)) continue
          const entry = decode(read.pairs[i + 1])
          if (entry !== undefined && entry.digest === field.toLowerCase()) byDigest.set(entry.digest, entry)
        }
        if (byDigest.size > MAX_ALARM_ITEMS) return 'too_many'
        cursor = read.cursor
        if (cursor === '0') break
      }
      return Object.freeze([...byDigest.values()])
    },
  })
}
