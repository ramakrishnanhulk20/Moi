import { randomBytes } from 'node:crypto'
import { Redis } from '@upstash/redis'
import { getAddress, isAddress, maxUint64, maxUint256, type Address, type Hash } from 'viem'
import { giftVaultAbi } from './abi/giftVault.ts'
import type { ChainReader } from './chain.ts'
import type { StoreEnv } from './env.ts'

/** The calls store.ts and the rate limiters make. Narrow on purpose, so tests can stand in a fake. */
export type StoreRedis = Pick<Redis, 'eval' | 'evalsha' | 'get' | 'set'>

export type Store = Readonly<{ redis: StoreRedis; prefix: string }>

/** Every production key starts with this. A version bump moves to fresh keys instead of misreading old ones. */
export const STORE_PREFIX = 'moi:v1:'
/** One Upstash request, retries included, gives up after this long and counts as unreachable. */
export const STORE_REQUEST_TIMEOUT_MS = 1_000

// A prefix may not hold braces, or it would become the hash tag and lock unrelated gifts together.
const PREFIX_PATTERN = /^moi:[a-z0-9_-]+(?::[a-z0-9_-]+)*:$/
const IDENTITY_PATTERN = /^0x[0-9a-fA-F]{64}$/
const NONCE_PATTERN = /^[0-9A-Za-z_-]{16,128}$/

/**
 * The store on Upstash Redis. `options.prefix` replaces `moi:v1:` for test runs, so a test can never touch
 * live keys; it must start with `moi:`, end with `:`, and hold no braces.
 * Throws on a malformed prefix. Makes no request.
 */
export function makeStore(env: StoreEnv, options: { prefix?: string } = {}): Store {
  const prefix = options.prefix ?? STORE_PREFIX
  if (!PREFIX_PATTERN.test(prefix)) throw new TypeError('The store prefix is malformed.')
  // The client replays a command whose reply was lost, up to five times, and in 1.41.0 even `retry: false`
  // replays once. So correctness comes from nonces, never from retry settings: every write carries a random
  // value we can read back, and a missing or odd reply is settled by reading it. Raw replies keep identity
  // hashes and nonces as the exact strings we wrote. Auto-pipelining is off because 1.41.0 can hand one
  // command another's result when a command fails while a pipeline is being built.
  const redis = new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    automaticDeserialization: false,
    enableAutoPipelining: false,
    signal: () => AbortSignal.timeout(STORE_REQUEST_TIMEOUT_MS),
  })
  return Object.freeze({ redis, prefix })
}

// Every key of one gift shares the hash tag {g:<chainId>:<vault lowercase>:<giftId>}, the same form
// walletProof.ts uses, so a script on one gift locks only that gift on Upstash, different gifts run in
// parallel, and a redeployed vault's gift ids never meet the old ones. Every key a script touches is in KEYS.
export type GiftRef = Readonly<{ chainId: number; vault: Address; giftId: bigint }>

type SlotRef = GiftRef & Readonly<{ identityHash: string }>

type ParsedSlot = Readonly<{
  identity: string
  vault: Address
  idKey: string
  approvalsKey: string
  liveKey: string
  lapseKey: string
  tag: string
}>

function parseGift(store: Store, ref: GiftRef): Readonly<{ vault: Address; tag: string }> {
  if (!Number.isSafeInteger(ref.chainId) || ref.chainId <= 0) throw new TypeError('chainId must be a positive integer.')
  if (typeof ref.vault !== 'string' || !isAddress(ref.vault)) throw new TypeError('vault must be an address.')
  if (typeof ref.giftId !== 'bigint' || ref.giftId < 0n || ref.giftId > maxUint256) {
    throw new TypeError('giftId must be a uint256.')
  }
  const vault = getAddress(ref.vault)
  return { vault, tag: `${store.prefix}{g:${ref.chainId}:${vault.toLowerCase()}:${ref.giftId}}` }
}

function parseSlot(store: Store, ref: SlotRef): ParsedSlot {
  const { vault, tag } = parseGift(store, ref)
  if (typeof ref.identityHash !== 'string' || !IDENTITY_PATTERN.test(ref.identityHash)) {
    throw new TypeError('identityHash must be a 32-byte hex hash.')
  }
  const identity = ref.identityHash.toLowerCase()
  return {
    identity,
    vault,
    idKey: `${tag}:id:${identity}`,
    approvalsKey: `${tag}:ap:${identity}`,
    liveKey: `${tag}:live`,
    lapseKey: `${tag}:lp:${identity}`,
    tag,
  }
}

function recipientKey(slot: ParsedSlot, recipient: Address): string {
  return `${slot.tag}:rc:${recipient.toLowerCase()}`
}

function mailboxKey(slot: ParsedSlot, email: string): string {
  return `${slot.tag}:em:${email}`
}

function parseEmailHash(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !IDENTITY_PATTERN.test(value)) throw new TypeError('emailHash must be a 32-byte hex hash.')
  return value.toLowerCase()
}

// C20: only an approval the person was handed to send from their own wallet can lapse against them. A relayer
// approval that never landed, whether its send timed out, reverted, logged no event or was never mined, was ours
// to deliver, so it frees the slot without costing the person anything.
function chargedAsLapse(entry: Pick<ApprovalEntry, 'path'>): boolean {
  return entry.path === 'wallet'
}

// The keys and arguments the release script needs for a record held with or without a mailbox, freeing exactly
// the approvals given, which the caller read and found lapsed, each with '1' when it counts against the person.
function releaseTarget(
  slot: ParsedSlot,
  nonce: string,
  recipient: Address,
  email: string | undefined,
  approvals: readonly Pick<ApprovalEntry, 'approvalHash' | 'deadline' | 'path'>[],
) {
  const keys = [slot.idKey, slot.approvalsKey, recipientKey(slot, recipient), slot.lapseKey]
  const freed = approvals.flatMap((e) => [e.approvalHash, e.deadline.toString(), chargedAsLapse(e) ? '1' : '0'])
  const args = [nonce, String(approvals.length), slot.identity, email ?? '', ...freed]
  return { keys: email === undefined ? keys : [...keys, mailboxKey(slot, email)], args, email: email ?? '' }
}

function parseRecipient(value: unknown): Address {
  if (typeof value !== 'string' || !isAddress(value)) throw new TypeError('recipient must be an address.')
  return getAddress(value)
}

function parseNonce(value: unknown): string {
  if (typeof value !== 'string' || !NONCE_PATTERN.test(value)) {
    throw new TypeError('nonce must be 16 to 128 letters, digits, "_" or "-".')
  }
  return value
}

/** The Lua scripts, exported so the test fake can run the same logic under the same names. */
export const SCRIPTS = {
  // KEYS[3], when given, is the mailbox pointer: another identity on the same mailbox holds this gift's slot.
  reserve: `#!lua flags=allow-key-locking
local nonce = redis.call('HGET', KEYS[1], 'nonce')
if nonce then
  if nonce == ARGV[1] and redis.call('HGET', KEYS[1], 'recipient') == ARGV[2] then return 'held' end
  return 'taken_by_identity'
end
if KEYS[3] then
  local holder = redis.call('GET', KEYS[3])
  if holder and holder ~= ARGV[3] then return 'taken_by_identity' end
end
local owner = redis.call('GET', KEYS[2])
if owner and owner ~= ARGV[3] then return 'recipient_taken' end
redis.call('HSET', KEYS[1], 'nonce', ARGV[1], 'recipient', ARGV[2], 'status', 'pending')
redis.call('SET', KEYS[2], ARGV[3])
if KEYS[3] then
  redis.call('HSET', KEYS[1], 'email', ARGV[4])
  redis.call('SET', KEYS[3], ARGV[3])
end
return 'reserved'`,
  read: `#!lua flags=no-writes,allow-key-locking
return { redis.call('HGETALL', KEYS[1]), redis.call('HGETALL', KEYS[2]) }`,
  // Keyed on the approval hash, so a replayed command finds its own approval and records nothing twice.
  // KEYS[3] holds the gift's approvals as approval hash -> deadline, or deadline:block once a claim by that
  // identity was seen at that block. Entries past their deadline at chain time ARGV[5] can never land again and
  // are dropped. A live entry counts unless its claim was seen at or before ARGV[7], the block the slots left
  // (ARGV[6]) were read at, since the chain already subtracted that claim. Decimal strings compare by length,
  // then by text, which stays exact at any size. Entries are added only while fewer are live than slots are
  // left, and claims are capped by the gift's 500 slots, so the loop never passes about 1,000 entries.
  record: `#!lua flags=allow-key-locking
if redis.call('HGET', KEYS[1], 'nonce') ~= ARGV[1] then return 'not_holder' end
if redis.call('HEXISTS', KEYS[2], ARGV[2]) == 1 then return 'recorded' end
local function below(a, b) return #a < #b or (#a == #b and a < b) end
local live = 0
local held = redis.call('HGETALL', KEYS[3])
for i = 1, #held, 2 do
  local deadline, seen = string.match(held[i + 1], '^(%d+):(%d+)$')
  if not deadline then deadline = held[i + 1] end
  if below(deadline, ARGV[5]) then
    redis.call('HDEL', KEYS[3], held[i])
  elseif (not seen) or below(ARGV[7], seen) then
    live = live + 1
  end
end
if live >= tonumber(ARGV[6]) then return 'gift_full' end
redis.call('HSET', KEYS[3], ARGV[2], ARGV[4])
redis.call('HSET', KEYS[2], ARGV[2], ARGV[3])
return 'recorded'`,
  // Marks the identity's live approvals with the block its claim was seen at, keeping the first mark.
  claim: `#!lua flags=allow-key-locking
if redis.call('HGET', KEYS[1], 'nonce') ~= ARGV[1] then return 'changed' end
redis.call('HSET', KEYS[1], 'status', 'claimed')
local held = redis.call('HGETALL', KEYS[3])
for i = 1, #held, 2 do
  if redis.call('HEXISTS', KEYS[2], held[i]) == 1 and not string.find(held[i + 1], ':', 1, true) then
    redis.call('HSET', KEYS[3], held[i], held[i + 1] .. ':' .. ARGV[2])
  end
end
return 'claimed'`,
  // Frees the slot only if nothing changed since the caller read it: same nonce, still pending, exactly the
  // approvals it read (ARGV[2] of them, named from ARGV[5] on as hash, deadline and charge triples; none for
  // dropReservation), since an unsent approval can also be deleted, and the same mailbox (ARGV[4], empty for
  // none), whose pointer KEYS[5] goes with it. Each approval freed lapsed unclaimed; one charged '1', a wallet
  // approval, is copied to the identity's lapse record KEYS[4], which outlives the slot. An identity is handed a
  // new approval only once its last one passed its 300-second deadline, and two charged lapses end its approvals
  // on the gift, so the loops stay short.
  release: `#!lua flags=allow-key-locking
if redis.call('HGET', KEYS[1], 'nonce') ~= ARGV[1] then return 'changed' end
if redis.call('HGET', KEYS[1], 'status') ~= 'pending' then return 'changed' end
if redis.call('HLEN', KEYS[2]) ~= tonumber(ARGV[2]) then return 'changed' end
for i = 5, #ARGV, 3 do
  if redis.call('HEXISTS', KEYS[2], ARGV[i]) == 0 then return 'changed' end
end
if (redis.call('HGET', KEYS[1], 'email') or '') ~= ARGV[4] then return 'changed' end
for i = 5, #ARGV, 3 do
  if ARGV[i + 2] == '1' then redis.call('HSET', KEYS[4], ARGV[i], ARGV[i + 1]) end
end
redis.call('DEL', KEYS[1], KEYS[2])
if redis.call('GET', KEYS[3]) == ARGV[3] then redis.call('DEL', KEYS[3]) end
if KEYS[5] and redis.call('GET', KEYS[5]) == ARGV[3] then redis.call('DEL', KEYS[5]) end
return 'released'`,
  // Copies the named approvals (hash and deadline pairs from ARGV[2] on) to the lapse record KEYS[3], only
  // while the slot is still held under nonce ARGV[1], pending, and still holds each one. Writing a lapse twice
  // is a no-op, so a replay is harmless.
  lapse: `#!lua flags=allow-key-locking
if redis.call('HGET', KEYS[1], 'nonce') ~= ARGV[1] then return 'changed' end
if redis.call('HGET', KEYS[1], 'status') ~= 'pending' then return 'changed' end
for i = 2, #ARGV, 2 do
  if redis.call('HEXISTS', KEYS[2], ARGV[i]) == 1 then redis.call('HSET', KEYS[3], ARGV[i], ARGV[i + 1]) end
end
return 'noted'`,
  lapses: `#!lua flags=no-writes,allow-key-locking
return redis.call('HGETALL', KEYS[1])`,
  // Deletes one approval that never left the server: its live entry KEYS[3] and its record KEYS[2], keyed by
  // its hash ARGV[1]. A live entry that no longer holds its plain deadline ARGV[2] carries a claim mark, and a
  // claimed slot keeps its history, so both are 'kept'. Deleting twice is a no-op.
  unrecord: `#!lua flags=allow-key-locking
if redis.call('HGET', KEYS[1], 'status') == 'claimed' then return 'kept' end
local live = redis.call('HGET', KEYS[3], ARGV[1])
if live and live ~= ARGV[2] then return 'kept' end
redis.call('HDEL', KEYS[3], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
return 'dropped'`,
  // Deletes the lock only while it still holds our token, so a lock that expired and was taken by another
  // process is never released from under it.
  unlock: `#!lua flags=allow-key-locking
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`,
  // Lua holds numbers as doubles, which round above 2^53 wei (0.009 ETH), so the exact total is read back as
  // the string Redis keeps rather than taken from INCRBY's own reply. ARGV[1] is negative for a give-back.
  spend: `#!lua flags=allow-key-locking
redis.call('INCRBY', KEYS[1], ARGV[1])
return redis.call('GET', KEYS[1])`,
  // Moves the cursor forward only, so a keeper that lost its lock can never wind it back. Canonical decimal
  // strings compare by length, then by text, which stays exact at any size.
  cursor: `#!lua flags=allow-key-locking
local current = redis.call('GET', KEYS[1])
if (not current) or #ARGV[1] > #current or (#ARGV[1] == #current and ARGV[1] > current) then
  redis.call('SET', KEYS[1], ARGV[1])
end
return redis.call('GET', KEYS[1])`,
  floorAdd: `#!lua flags=allow-key-locking
for i = 1, #ARGV do redis.call('SADD', KEYS[1], ARGV[i]) end
return 'recorded'`,
  floorHas: `#!lua flags=no-writes,allow-key-locking
local found = {}
for i = 1, #ARGV do found[i] = redis.call('SISMEMBER', KEYS[1], ARGV[i]) end
return found`,
} as const

export type SlotStatus = 'pending' | 'claimed'

export type ApprovalEntry = Readonly<{
  deadline: bigint
  path: 'relayer' | 'wallet'
  approvalHash: string
  declarationHash: string
  country: string
  at: bigint
}>

export type SlotRecord = Readonly<{
  nonce: string
  recipient: Address
  status: SlotStatus
  /** The mailbox hash the slot was reserved under, when the sign-in named one. */
  email?: string
  approvals: ApprovalEntry[]
}>

/**
 * The identity's record for one gift, read in one atomic script: undefined when there is none, 'unavailable'
 * when the store did not answer or answered anything that does not parse.
 */
async function readParsedSlot(store: Store, slot: ParsedSlot): Promise<SlotRecord | undefined | 'unavailable'> {
  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.read, [slot.idKey, slot.approvalsKey], [])
  } catch {
    return 'unavailable'
  }
  if (!Array.isArray(reply) || reply.length !== 2) return 'unavailable'
  const fields = pairs(reply[0])
  const approvalFields = pairs(reply[1])
  if (fields === undefined || approvalFields === undefined) return 'unavailable'
  if (fields.size === 0) return approvalFields.size === 0 ? undefined : 'unavailable'
  try {
    const status = fields.get('status')
    if (status !== 'pending' && status !== 'claimed') return 'unavailable'
    const approvals = [...approvalFields.entries()].map(([hash, entry]) => parseEntry(hash, entry))
    const email = fields.get('email')
    if (email !== undefined && !HASH32_PATTERN.test(email)) return 'unavailable'
    return {
      nonce: parseNonce(fields.get('nonce')),
      recipient: parseRecipient(fields.get('recipient')),
      status,
      ...(email === undefined ? {} : { email }),
      approvals,
    }
  } catch {
    return 'unavailable'
  }
}

/**
 * One person's record for one gift, read in one atomic script with no side effect (C20): the nonce and
 * recipient it is held under, its status, and every approval recorded for it with its deadline. undefined when
 * there is no record; 'store_unavailable' when the store fails or holds anything that does not parse.
 * Throws on a malformed chainId, vault, giftId or identityHash, before any request.
 */
export async function readSlot(store: Store, ref: SlotRef): Promise<SlotRecord | undefined | 'store_unavailable'> {
  const record = await readParsedSlot(store, parseSlot(store, ref))
  return record === 'unavailable' ? 'store_unavailable' : record
}

function pairs(flat: unknown): Map<string, string> | undefined {
  if (!Array.isArray(flat) || flat.length % 2 !== 0) return undefined
  const map = new Map<string, string>()
  for (let i = 0; i < flat.length; i += 2) {
    const [field, value] = [flat[i], flat[i + 1]]
    if (typeof field !== 'string' || typeof value !== 'string' || map.has(field)) return undefined
    map.set(field, value)
  }
  return map
}

const HASH32_PATTERN = /^0x[0-9a-f]{64}$/
const COUNTRY_PATTERN = /^[A-Z]{2}$/
const SECONDS_PATTERN = /^(0|[1-9][0-9]{0,19})$/

function parseEntry(hash: string, raw: string): ApprovalEntry {
  const value: unknown = JSON.parse(raw)
  if (typeof value !== 'object' || value === null) throw new TypeError('approval entry is not an object')
  const e = value as Record<string, unknown>
  if (
    e.approvalHash !== hash ||
    !HASH32_PATTERN.test(hash) ||
    typeof e.declarationHash !== 'string' ||
    !HASH32_PATTERN.test(e.declarationHash) ||
    (e.path !== 'relayer' && e.path !== 'wallet') ||
    typeof e.country !== 'string' ||
    !COUNTRY_PATTERN.test(e.country) ||
    typeof e.deadline !== 'string' ||
    !SECONDS_PATTERN.test(e.deadline) ||
    typeof e.at !== 'string' ||
    !SECONDS_PATTERN.test(e.at)
  ) {
    throw new TypeError('approval entry is malformed')
  }
  return {
    deadline: BigInt(e.deadline),
    path: e.path,
    approvalHash: hash,
    declarationHash: e.declarationHash,
    country: e.country,
    at: BigInt(e.at),
  }
}

export type ReserveResult = 'reserved' | 'held' | 'taken_by_identity' | 'recipient_taken' | 'store_unavailable'

const RESERVE_REPLIES: ReadonlySet<unknown> = new Set(['reserved', 'held', 'taken_by_identity', 'recipient_taken'])

/** One person's claim on one gift's slot. `emailHash` is the sign-in's mailbox hash, when it named one. */
export type SlotRequest = Readonly<{
  chainId: number
  vault: Address
  giftId: bigint
  identityHash: string
  recipient: Address
  nonce: string
  emailHash?: string
}>

/**
 * Takes this gift's one slot for one person, atomically, before anything is signed (C20). One script decides:
 * - 'held' when the identity already holds the slot under this same nonce and recipient (a replayed request);
 * - 'taken_by_identity' when the identity holds the slot under another nonce or recipient, or already claimed,
 *   and also when another identity reserved this gift under the same `emailHash`, so one mailbox spelled two
 *   ways, or reached through an email and a Google sign-in, is one person;
 * - 'recipient_taken' when another identity holds the slot for this recipient;
 * - 'reserved' when it wrote the record {nonce, recipient, status 'pending', the mailbox hash if any, no
 *   approvals}, the recipient's back-pointer and the mailbox's. Records never expire: only releaseSlot and
 *   dropReservation free a slot, and the pointers go with it.
 * A null, failed or unexpected reply is never read as success: the record is read back, and only our own
 * nonce and recipient there count as 'reserved'. Anything else, including a failed read, is
 * 'store_unavailable', which means no approval.
 * Throws on a malformed chainId, vault, giftId, identityHash, recipient, nonce or emailHash, before any request.
 */
export async function reserveSlot(store: Store, r: SlotRequest): Promise<ReserveResult> {
  const slot = parseSlot(store, r)
  const recipient = parseRecipient(r.recipient)
  const nonce = parseNonce(r.nonce)
  const email = parseEmailHash(r.emailHash)
  const keys = [slot.idKey, recipientKey(slot, recipient), ...(email === undefined ? [] : [mailboxKey(slot, email)])]
  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.reserve, keys, [nonce, recipient, slot.identity, email ?? ''])
  } catch {
    reply = undefined
  }
  if (RESERVE_REPLIES.has(reply)) return reply as ReserveResult

  const record = await readParsedSlot(store, slot)
  if (typeof record === 'object' && record.nonce === nonce && record.recipient === recipient) return 'reserved'
  return 'store_unavailable'
}

export type RecordResult = 'recorded' | 'not_holder' | 'gift_full' | 'store_unavailable'

const RECORD_REPLIES: ReadonlySet<unknown> = new Set(['recorded', 'not_holder', 'gift_full'])
/** The vault's own slot limit, so a count of slots left above it is a reading the vault never gives. */
const MAX_SLOTS = 500

function parseSeconds(value: unknown, name: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > maxUint64) throw new TypeError(`${name} must be uint64 seconds.`)
  return value
}

function parseHash32(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) throw new TypeError(`${name} must be 32-byte hex.`)
  return value.toLowerCase()
}

/**
 * Adds one issued approval to the identity's record for this gift, only while that identity still holds the
 * slot under `nonce` (C20, C25), and only while the gift has a slot for it: the same script refuses
 * 'gift_full' when the gift's live approvals already equal `slotsLeft`. `slotsLeft` is the gift's slots less
 * those claimed, read at block `readBlock`, and `at` is that block's time. An approval is live while its
 * deadline is at or after `at` and no claim by its identity was seen at or before `readBlock`; one seen later
 * still counts, since the slots read did not subtract it yet. So a gift never holds more approvals that can
 * still land than slots left.
 * The entry holds the approval's deadline, the claim path, the approval's hash, the declaration wording's
 * hash, the platform country and `at`; the identity is only ever its hash, never a raw email. Recording the
 * same approval again is a no-op that answers 'recorded'.
 * The caller hands an approval out only after 'recorded': on 'not_holder', 'gift_full' or 'store_unavailable'
 * the signed approval must be dropped.
 * A failed or unexpected reply is settled by reading the record back. Throws on any malformed field (an
 * uppercase two-letter country, 32-byte hex hashes, uint64 seconds and block with `at` not after `deadline`,
 * `slotsLeft` a whole number from 0 to 500).
 */
export async function recordApproval(
  store: Store,
  a: Readonly<{
    chainId: number
    vault: Address
    giftId: bigint
    identityHash: string
    nonce: string
    deadline: bigint
    path: 'relayer' | 'wallet'
    approvalHash: string
    declarationHash: string
    country: string
    at: bigint
    slotsLeft: number
    readBlock: bigint
  }>,
): Promise<RecordResult> {
  const slot = parseSlot(store, a)
  const nonce = parseNonce(a.nonce)
  const deadline = parseSeconds(a.deadline, 'deadline')
  const at = parseSeconds(a.at, 'at')
  if (at > deadline) throw new TypeError('at must not be after deadline.')
  const readBlock = parseUint(a.readBlock, 'readBlock', maxUint64)
  if (!Number.isSafeInteger(a.slotsLeft) || a.slotsLeft < 0 || a.slotsLeft > MAX_SLOTS) {
    throw new TypeError(`slotsLeft must be a whole number from 0 to ${MAX_SLOTS}.`)
  }
  if (a.path !== 'relayer' && a.path !== 'wallet') throw new TypeError("path must be 'relayer' or 'wallet'.")
  if (typeof a.country !== 'string' || !COUNTRY_PATTERN.test(a.country)) {
    throw new TypeError('country must be an uppercase two-letter code.')
  }
  const approvalHash = parseHash32(a.approvalHash, 'approvalHash')
  const entry = JSON.stringify({
    deadline: deadline.toString(),
    path: a.path,
    approvalHash,
    declarationHash: parseHash32(a.declarationHash, 'declarationHash'),
    country: a.country,
    at: at.toString(),
  })

  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.record, [slot.idKey, slot.approvalsKey, slot.liveKey], [
      nonce,
      approvalHash,
      entry,
      deadline.toString(),
      at.toString(),
      String(a.slotsLeft),
      readBlock.toString(),
    ])
  } catch {
    reply = undefined
  }
  if (RECORD_REPLIES.has(reply)) return reply as RecordResult

  const record = await readParsedSlot(store, slot)
  if (typeof record === 'object' && record.nonce === nonce && record.approvals.some((e) => e.approvalHash === approvalHash)) {
    return 'recorded'
  }
  return 'store_unavailable'
}

/** The chain reads releaseSlot makes. Narrow on purpose, so tests can stand in a fake client. */
export type ReleaseReader = Pick<ChainReader, 'getChainId' | 'readContract'> & {
  getBlock: (args: { blockTag: 'latest' }) => Promise<{ number: bigint; timestamp: bigint }>
}

export type ReleaseResult = 'released' | 'claimed' | 'pending'

type ClaimRead = Readonly<{ claimed: boolean; time: bigint; block: bigint }>

// The vault's hasClaimed for the slot's recipient at the latest block, with that block's number and time.
// undefined on any doubt: an RPC on another chain, a failed read, or an answer that is not a boolean.
async function readClaimed(
  client: ReleaseReader,
  k: GiftRef,
  vault: Address,
  recipient: Address,
): Promise<ClaimRead | undefined> {
  try {
    if ((await client.getChainId()) !== k.chainId) return undefined
    const block = await client.getBlock({ blockTag: 'latest' })
    const claimed: unknown = await client.readContract({
      address: vault,
      abi: giftVaultAbi,
      functionName: 'hasClaimed',
      args: [k.giftId, recipient],
      blockNumber: block.number,
    })
    return typeof claimed === 'boolean' ? { claimed, time: block.timestamp, block: block.number } : undefined
  } catch {
    return undefined
  }
}

async function markSlotClaimed(store: Store, slot: ParsedSlot, nonce: string, block: bigint): Promise<boolean> {
  return settle(store, SCRIPTS.claim, [slot.idKey, slot.approvalsKey, slot.liveKey], [nonce, block.toString()], 'claimed')
}

/**
 * Settles one identity's slot for one gift (C20):
 * - 'claimed' when the vault's hasClaimed(giftId, recipient) is true at the latest block. The record is kept
 *   forever, so that identity can never take this gift's slot again, and its approvals are marked with the
 *   block the claim was seen at, after which recordApproval stops counting them against the slots left.
 * - 'released' when hasClaimed is false and every recorded approval's deadline is before both `chainNow` and
 *   the timestamp of the block that hasClaimed was read at, so no approval can still land; both records are
 *   deleted, but only if nothing changed since they were read, and each of those approvals on the 'wallet' path
 *   is kept in the identity's lapse record (readLapses), which the release leaves in place. A 'relayer' approval
 *   that never landed was ours to deliver, so it is freed without a lapse. Also 'released' when there is no
 *   record.
 * - 'pending' otherwise, and on any doubt: an RPC on the wrong chain, a failed chain or store read, a record
 *   that does not parse, a record that changed in between, or a lost reply. A later call settles it.
 * Throws on a malformed chainId, vault, giftId, identityHash or chainNow, before any request.
 */
export async function releaseSlot(
  store: Store,
  client: ReleaseReader,
  k: Readonly<{ chainId: number; vault: Address; giftId: bigint; identityHash: string }>,
  chainNow: bigint,
): Promise<ReleaseResult> {
  const slot = parseSlot(store, k)
  const now = parseSeconds(chainNow, 'chainNow')

  const record = await readParsedSlot(store, slot)
  if (record === undefined) return 'released'
  if (record === 'unavailable') return 'pending'
  if (record.status === 'claimed') return 'claimed'

  const read = await readClaimed(client, k, slot.vault, record.recipient)
  if (read === undefined) return 'pending'
  if (read.claimed) return (await markSlotClaimed(store, slot, record.nonce, read.block)) ? 'claimed' : 'pending'
  // A claim with deadline D can only land in a block whose time is at most D. Reading hasClaimed at a block
  // past every deadline means no later claim can appear; a lagging node's older block would not prove that.
  if (!record.approvals.every((e) => e.deadline < now && e.deadline < read.time)) return 'pending'

  const target = releaseTarget(slot, record.nonce, record.recipient, record.email, record.approvals)
  return (await settle(store, SCRIPTS.release, target.keys, target.args, 'released')) ? 'released' : 'pending'
}

export type LapseNote = 'noted' | 'claimed' | 'pending'

/**
 * Records as lapses the approvals in one identity's record for one gift whose deadline is before `chainNow`
 * and before the time of the block the vault's hasClaimed(giftId, recipient) was read at, once that read is
 * false (C20). A lapse is an approval the person was handed to send from their own wallet ('wallet' path) that
 * reached its deadline with no claim on chain; readLapses counts them. A 'relayer' approval that ended the same
 * way was ours to deliver and is never a lapse, though the chain is still read for it, so a claim it made is
 * marked. The record and the slot stay as they are.
 * - 'noted' when every such wallet approval is now in the lapse record, or there is none, or no record at all;
 * - 'claimed' when hasClaimed is true, and the slot is then marked claimed exactly as releaseSlot marks it;
 * - 'pending' on any doubt: a failed or wrong-chain read, a block not yet past a deadline, a record that does
 *   not parse or changed in between, or a lost reply. Nothing is recorded; a later call settles it.
 * Throws on a malformed chainId, vault, giftId, identityHash or chainNow, before any request.
 */
export async function noteLapses(
  store: Store,
  client: ReleaseReader,
  k: Readonly<{ chainId: number; vault: Address; giftId: bigint; identityHash: string }>,
  chainNow: bigint,
): Promise<LapseNote> {
  const slot = parseSlot(store, k)
  const now = parseSeconds(chainNow, 'chainNow')

  const record = await readParsedSlot(store, slot)
  if (record === undefined) return 'noted'
  if (record === 'unavailable') return 'pending'
  if (record.status === 'claimed') return 'claimed'
  const passed = record.approvals.filter((e) => e.deadline < now)
  if (passed.length === 0) return 'noted'

  const read = await readClaimed(client, k, slot.vault, record.recipient)
  if (read === undefined) return 'pending'
  if (read.claimed) return (await markSlotClaimed(store, slot, record.nonce, read.block)) ? 'claimed' : 'pending'
  if (!passed.every((e) => e.deadline < read.time)) return 'pending'
  const charged = passed.filter(chargedAsLapse)
  if (charged.length === 0) return 'noted'

  const args = [record.nonce, ...charged.flatMap((e) => [e.approvalHash, e.deadline.toString()])]
  const keys = [slot.idKey, slot.approvalsKey, slot.lapseKey]
  return (await settle(store, SCRIPTS.lapse, keys, args, 'noted')) ? 'noted' : 'pending'
}

/** How many approvals of one identity on one gift lapsed, and the latest deadline among them (0 for none). */
export type LapseRecord = Readonly<{ count: number; lastDeadline: bigint }>

/**
 * One identity's lapse record for one gift, as noteLapses and releaseSlot wrote it (C20). The record never
 * expires. 'store_unavailable' when the store fails or holds an entry that is not a 32-byte hash and a uint64
 * deadline. Throws on a malformed chainId, vault, giftId or identityHash, before any request.
 */
export async function readLapses(store: Store, ref: SlotRef): Promise<LapseRecord | 'store_unavailable'> {
  const slot = parseSlot(store, ref)
  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.lapses, [slot.lapseKey], [])
  } catch {
    return 'store_unavailable'
  }
  const entries = pairs(reply)
  if (entries === undefined) return 'store_unavailable'
  let lastDeadline = 0n
  for (const [hash, deadline] of entries) {
    if (!HASH32_PATTERN.test(hash) || !SECONDS_PATTERN.test(deadline) || BigInt(deadline) > maxUint64) return 'store_unavailable'
    if (BigInt(deadline) > lastDeadline) lastDeadline = BigInt(deadline)
  }
  return { count: entries.size, lastDeadline }
}

export type DropApprovalResult = 'dropped' | 'kept' | 'store_unavailable'

/**
 * Deletes one recorded approval that never left the server, so it holds no slot (C20, C27): its entry in the
 * gift's live approvals and its entry in the identity's record, both found by `approvalHash` and nothing else.
 * The live entry goes only while it still holds `deadline` alone, as recordApproval wrote it.
 * - 'dropped' when neither entry is left, whether this call removed them or they were already gone;
 * - 'kept' when the slot is claimed, or a claim was seen against the live entry;
 * - 'store_unavailable' when the store's answer leaves it unclear. A lost reply is settled by running the same
 *   compare-and-delete once more, which a replay cannot harm.
 * Throws on a malformed chainId, vault, giftId, identityHash, approvalHash or deadline, before any request.
 */
export async function dropApproval(
  store: Store,
  a: Readonly<{ chainId: number; vault: Address; giftId: bigint; identityHash: string; approvalHash: string; deadline: bigint }>,
): Promise<DropApprovalResult> {
  const slot = parseSlot(store, a)
  const approvalHash = parseHash32(a.approvalHash, 'approvalHash')
  const deadline = parseSeconds(a.deadline, 'deadline').toString()
  const keys = [slot.idKey, slot.approvalsKey, slot.liveKey]
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let reply: unknown
    try {
      reply = await store.redis.eval(SCRIPTS.unrecord, keys, [approvalHash, deadline])
    } catch {
      reply = undefined
    }
    if (reply === 'dropped' || reply === 'kept') return reply
  }
  return 'store_unavailable'
}

export type DropResult = 'dropped' | 'kept' | 'store_unavailable'

/**
 * Gives back a reservation that never got an approval, at once, so the person can name another wallet (C20).
 * A compare-and-delete in one script: the record and its recipient pointer go only while the record is still
 * held under `nonce`, still pending, and holds no approval at all. Anything recorded keeps the slot for
 * releaseSlot to settle from the chain.
 * - 'dropped' when the record is gone, whether this call removed it or a lost reply hid that it did;
 * - 'kept' when it holds an approval, another nonce, or a claim;
 * - 'store_unavailable' when the store's answer leaves it unclear. The slot then stays, which is the safe side.
 * `emailHash` must be the one the slot was reserved under, so its mailbox pointer goes too; a record reserved
 * under another mailbox, or none, is 'kept'.
 * Throws on a malformed chainId, vault, giftId, identityHash, recipient, nonce or emailHash, before any request.
 */
export async function dropReservation(store: Store, r: SlotRequest): Promise<DropResult> {
  const slot = parseSlot(store, r)
  const recipient = parseRecipient(r.recipient)
  const nonce = parseNonce(r.nonce)
  const target = releaseTarget(slot, nonce, recipient, parseEmailHash(r.emailHash), [])
  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.release, target.keys, target.args)
  } catch {
    reply = undefined
  }
  if (reply === 'released') return 'dropped'
  if (reply === 'changed') return 'kept'
  const record = await readParsedSlot(store, slot)
  if (record === undefined) return 'dropped'
  if (
    typeof record === 'object' &&
    (record.nonce !== nonce || record.status !== 'pending' || record.approvals.length > 0 || (record.email ?? '') !== target.email)
  ) {
    return 'kept'
  }
  return 'store_unavailable'
}

async function settle(store: Store, script: string, keys: string[], args: string[], expected: unknown): Promise<boolean> {
  try {
    return (await store.redis.eval(script, keys, args)) === expected
  } catch {
    return false
  }
}

const BLOCK_PATTERN = /^(0|[1-9][0-9]{0,19})$/

function creationBlockKey(store: Store, ref: GiftRef): string {
  return `${parseGift(store, ref).tag}:cb`
}

// The value is read back like any input: decimal digits only, inside uint64, as writeCreationBlock writes it.
function parseStoredBlock(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || !BLOCK_PATTERN.test(value)) return undefined
  const block = BigInt(value)
  return block <= maxUint64 ? block : undefined
}

/**
 * The block that created this gift, as an earlier writeCreationBlock stored it under the gift's hash tag, so a
 * repeat claim skips the chain search (C24 measures value at that block). undefined when nothing is stored;
 * 'store_unavailable' when the store fails or holds anything but a uint64 in decimal digits.
 * Throws on a malformed chainId, vault or giftId, before any request.
 */
export async function readCreationBlock(store: Store, ref: GiftRef): Promise<bigint | undefined | 'store_unavailable'> {
  const key = creationBlockKey(store, ref)
  let value: unknown
  try {
    value = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return undefined
  return parseStoredBlock(value) ?? 'store_unavailable'
}

export type WriteBlockResult = 'written' | 'different' | 'store_unavailable'

/**
 * Stores the block that created this gift, once: a SET NX with no expiry, so a stored value is never
 * overwritten. A gift's creation block never changes, so a second writer can only agree with the first.
 * - 'written' when the store now holds `block`, whether this call wrote it or an earlier one did; a lost or
 *   replayed reply is settled by reading the value back.
 * - 'different' when it already holds another block, which is left as it is.
 * - 'store_unavailable' when the store fails or the read-back does not parse.
 * Throws on a malformed chainId, vault, giftId or block (uint64), before any request.
 */
export async function writeCreationBlock(store: Store, ref: GiftRef, block: bigint): Promise<WriteBlockResult> {
  const key = creationBlockKey(store, ref)
  if (typeof block !== 'bigint' || block < 0n || block > maxUint64) throw new TypeError('block must be a uint64.')
  return writeOnce(store, key, block.toString(), (stored) => {
    const parsed = parseStoredBlock(stored)
    return parsed === undefined ? undefined : parsed === block
  })
}

// SET NX with no expiry, so the first value stays for good. A lost or replayed reply is settled by reading the
// value back: `same` says whether what is stored is ours, or undefined when it does not parse.
async function writeOnce(
  store: Store,
  key: string,
  value: string,
  same: (stored: unknown) => boolean | undefined,
): Promise<WriteBlockResult> {
  let reply: unknown
  try {
    reply = await store.redis.set(key, value, { nx: true })
  } catch {
    reply = undefined
  }
  if (reply === 'OK') return 'written'
  let current: unknown
  try {
    current = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  const matches = same(current)
  if (matches === undefined) return 'store_unavailable'
  return matches ? 'written' : 'different'
}

// A stored verdict is JSON text from valueCache.ts, so printable ASCII within a size cap is all the store checks.
const VERDICT_PATTERN = /^[\x20-\x7e]{1,512}$/

function verdictKey(store: Store, ref: GiftRef): string {
  return `${parseGift(store, ref).tag}:val`
}

/**
 * The value verdict stored for this gift by writeGiftVerdict, as the exact text written (C24, C30). undefined
 * when there is none; 'store_unavailable' when the store fails or holds anything but printable ASCII of 1 to
 * 512 characters. Throws on a malformed chainId, vault or giftId, before any request.
 */
export async function readGiftVerdict(store: Store, ref: GiftRef): Promise<string | undefined | 'store_unavailable'> {
  const key = verdictKey(store, ref)
  let value: unknown
  try {
    value = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return undefined
  return typeof value === 'string' && VERDICT_PATTERN.test(value) ? value : 'store_unavailable'
}

/**
 * Stores this gift's value verdict once, under `<gift hash tag>:val` with no expiry, exactly as
 * writeCreationBlock stores its block: 'written' when the store now holds `verdict`, 'different' when it already
 * held another, which stays, 'store_unavailable' on doubt.
 * Throws on a malformed chainId, vault or giftId, or a verdict outside printable ASCII of 1 to 512 characters,
 * before any request.
 */
export async function writeGiftVerdict(store: Store, ref: GiftRef, verdict: string): Promise<WriteBlockResult> {
  const key = verdictKey(store, ref)
  if (typeof verdict !== 'string' || !VERDICT_PATTERN.test(verdict)) {
    throw new TypeError('verdict must be printable ASCII of 1 to 512 characters.')
  }
  return writeOnce(store, key, verdict, (stored) =>
    typeof stored === 'string' && VERDICT_PATTERN.test(stored) ? stored === verdict : undefined,
  )
}

const LOCK_NAME_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/
/** The longest a lock may be held. Anything longer than a function's own time limit only delays recovery. */
export const MAX_LOCK_TTL_MS = 900_000

export type LockResult<T> =
  | { ran: true; value: T; lost: boolean }
  | { ran: false; reason: 'busy' | 'store_unavailable' }

/**
 * Runs `fn` while holding the lock `name`, for the relayer nonce and the keeper (C27, C30). The lock is a
 * SET NX PX of a random token, so it frees itself after `ttlMs` if this process dies.
 * - { ran: false, reason: 'busy' } when another holder has it; 'store_unavailable' when the store's answer
 *   leaves it unclear. `fn` does not run in either case.
 * - { ran: true, value, lost } otherwise. `fn` receives `stillHeld()`, which re-reads the token and is false
 *   once the lock expired or the store cannot say; check it before each step that must not overlap another
 *   holder. `fn` also receives `release()`, which gives the lock up at once, before `fn` ends, and answers
 *   whether it was still ours; later calls give the same answer, and the rest of `fn` runs without the lock.
 *   `lost` is true when the release, early or at the end, found the lock no longer ours, or could not tell,
 *   so expiry inside `fn` is always reported. The release deletes the lock only while it still holds our token.
 * If `fn` throws, the lock is released and the error passes through.
 * Throws on a malformed name (lowercase letters, digits, ":", "_", "-", up to 64) or a ttlMs outside 1 to
 * 900,000, before any request.
 */
export async function withLock<T>(
  store: Store,
  name: string,
  ttlMs: number,
  fn: (stillHeld: () => Promise<boolean>, release: () => Promise<boolean>) => Promise<T>,
): Promise<LockResult<T>> {
  if (typeof name !== 'string' || !LOCK_NAME_PATTERN.test(name)) throw new TypeError('The lock name is malformed.')
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_LOCK_TTL_MS) {
    throw new TypeError(`ttlMs must be an integer from 1 to ${MAX_LOCK_TTL_MS}.`)
  }
  const key = `${store.prefix}lock:${name}`
  const token = randomBytes(16).toString('hex')

  const taken = await takeLock(store, key, token, ttlMs)
  if (taken !== 'taken') return { ran: false, reason: taken }

  const stillHeld = async (): Promise<boolean> => {
    try {
      return (await store.redis.get(key)) === token
    } catch {
      return false
    }
  }
  let releasing: Promise<boolean> | undefined
  const release = (): Promise<boolean> => {
    releasing ??= settle(store, SCRIPTS.unlock, [key], [token], 1)
    return releasing
  }
  let value: T
  try {
    value = await fn(stillHeld, release)
  } catch (error) {
    await release()
    throw error
  }
  return { ran: true, value, lost: !(await release()) }
}

async function takeLock(
  store: Store,
  key: string,
  token: string,
  ttlMs: number,
): Promise<'taken' | 'busy' | 'store_unavailable'> {
  let reply: unknown
  try {
    reply = await store.redis.set(key, token, { nx: true, px: ttlMs })
  } catch {
    reply = undefined
  }
  if (reply === 'OK') return 'taken'
  // A replayed SET NX answers null even when the first try took the lock, so the token decides.
  let current: unknown
  try {
    current = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  if (current === token) return 'taken'
  if (typeof current === 'string') return 'busy'
  return reply === null && current === null ? 'busy' : 'store_unavailable'
}

// The relayer's and the keeper's own state, one key each per network and relayer address: the nonce the
// relayer last handed the node, the nonce and hash of that last send, the hash of each recent send by its nonce,
// the first chain time that nonce was seen ahead of the chain, the day's spend, the keeper's cursor and its set
// of gifts below the floor. Each script here touches a single key, so none
// needs a hash tag. Every value is written and read back as plain decimal text, the one form both sides parse.
const DECIMAL_PATTERN = /^(0|[1-9][0-9]{0,77})$/
const DAY_PATTERN = /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/
const SPEND_MAX = 2n ** 63n - 1n
/** The most gift ids one below-floor read or write may carry, so a script's run time stays bounded. */
export const MAX_FLOOR_BATCH = 500

function parseChainId(chainId: unknown): number {
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new TypeError('chainId must be a positive integer.')
  }
  return chainId
}

function relayerKey(
  store: Store,
  chainId: number,
  relayer: Address,
  field: 'nonce' | 'nonce_unsettled' | 'last_send',
): string {
  if (typeof relayer !== 'string' || !isAddress(relayer)) throw new TypeError('relayer must be an address.')
  return `${store.prefix}relayer:${parseChainId(chainId)}:${relayer.toLowerCase()}:${field}`
}

function spendKey(store: Store, chainId: number, day: string): string {
  if (typeof day !== 'string' || !DAY_PATTERN.test(day)) throw new TypeError('day must be YYYY-MM-DD.')
  return `${store.prefix}relayer:${parseChainId(chainId)}:spent:${day}`
}

/** One vault on one network: the keeper's cursor and below-floor set belong to it, never to the chain. */
export type VaultRef = Readonly<{ chainId: number; vault: Address }>

// A new vault on the same network starts again from gift 1, so its keeper state may never be the old vault's.
// Both keys share the hash tag {v:<chainId>:<vault lowercase>}.
function keeperKey(store: Store, ref: VaultRef, field: 'cursor' | 'below_floor'): string {
  if (typeof ref?.vault !== 'string' || !isAddress(ref.vault)) throw new TypeError('vault must be an address.')
  return `${store.prefix}keeper:{v:${parseChainId(ref.chainId)}:${ref.vault.toLowerCase()}}:${field}`
}

function parseUint(value: unknown, name: string, max: bigint = maxUint256): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > max) {
    throw new TypeError(`${name} must be a whole number from 0 to ${max}.`)
  }
  return value
}

function parseStoredUint(value: unknown, max: bigint = maxUint256): bigint | undefined {
  if (typeof value !== 'string' || !DECIMAL_PATTERN.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed <= max ? parsed : undefined
}

async function readUint(store: Store, key: string, max?: bigint): Promise<bigint | undefined | 'store_unavailable'> {
  let value: unknown
  try {
    value = await store.redis.get(key)
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return undefined
  return parseStoredUint(value, max) ?? 'store_unavailable'
}

// A SET whose reply is lost may still have landed, so the value read back decides.
async function writeExact(
  store: Store,
  key: string,
  value: string,
  options?: { ex: number },
): Promise<'written' | 'store_unavailable'> {
  let reply: unknown
  try {
    reply = await (options === undefined ? store.redis.set(key, value) : store.redis.set(key, value, options))
  } catch {
    reply = undefined
  }
  if (reply === 'OK') return 'written'
  try {
    return (await store.redis.get(key)) === value ? 'written' : 'store_unavailable'
  } catch {
    return 'store_unavailable'
  }
}

/**
 * The nonce the relayer last handed the node on this network, `<prefix>relayer:<chainId>:<address>:nonce`
 * (C27). undefined when none was ever written; 'store_unavailable' when the store fails or holds anything but
 * decimal digits within uint64. Throws on a malformed chainId or address, before any request.
 */
export async function readRelayerNonce(
  store: Store,
  chainId: number,
  relayer: Address,
): Promise<bigint | undefined | 'store_unavailable'> {
  return readUint(store, relayerKey(store, chainId, relayer, 'nonce'), maxUint64)
}

/**
 * Stores the next nonce the relayer may use, overwriting the last one. Only the holder of the relayer lock
 * writes it. 'written' once the store holds exactly that value, a lost reply settled by reading it back.
 * Throws on a malformed chainId, address or nonce (uint64), before any request.
 */
export async function writeRelayerNonce(
  store: Store,
  chainId: number,
  relayer: Address,
  nonce: bigint,
): Promise<'written' | 'store_unavailable'> {
  const key = relayerKey(store, chainId, relayer, 'nonce')
  return writeExact(store, key, parseUint(nonce, 'nonce', maxUint64).toString())
}

/** The relayer's last send on one network: the nonce it used and the hash the node gave back for it. */
export type RelayerSend = Readonly<{ nonce: bigint; hash: Hash }>

const SEND_PATTERN = /^(0|[1-9][0-9]{0,19}):(0x[0-9a-f]{64})$/

/**
 * The relayer's last send, `<prefix>relayer:<chainId>:<address>:last_send`, stored as `<nonce>:<hash>` (C27),
 * so a node that has not counted it yet can still be asked for it by hash. undefined when none was written;
 * 'store_unavailable' when the store fails or holds anything but a uint64 and a lowercase 32-byte hash.
 * Throws on a malformed chainId or address, before any request.
 */
export async function readRelayerLastSend(
  store: Store,
  chainId: number,
  relayer: Address,
): Promise<RelayerSend | undefined | 'store_unavailable'> {
  let value: unknown
  try {
    value = await store.redis.get(relayerKey(store, chainId, relayer, 'last_send'))
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return undefined
  const match = typeof value === 'string' ? SEND_PATTERN.exec(value) : null
  if (match === null) return 'store_unavailable'
  const nonce = BigInt(match[1] ?? '')
  return nonce <= maxUint64 ? { nonce, hash: match[2] as Hash } : 'store_unavailable'
}

/**
 * Stores the relayer's last send, replacing the one before. Only the holder of the relayer lock writes it,
 * once the node has taken the transaction. The hash is kept in lowercase, the one form readRelayerLastSend
 * accepts. 'written' once the store holds exactly that value, a lost reply settled by reading it back.
 * Throws on a malformed chainId, address, nonce (uint64) or hash (32-byte hex), before any request.
 */
export async function writeRelayerLastSend(
  store: Store,
  chainId: number,
  relayer: Address,
  send: RelayerSend,
): Promise<'written' | 'store_unavailable'> {
  const key = relayerKey(store, chainId, relayer, 'last_send')
  const nonce = parseUint(send?.nonce, 'nonce', maxUint64)
  return writeExact(store, key, `${nonce}:${parseHash32(send?.hash, 'hash')}`)
}

/**
 * How long the hash of each relayer send is kept under its nonce. It is only needed while that send could still
 * be stuck, so a send that has stood unmined this long is replaced at the current price instead.
 */
export const RELAYER_SENT_TTL_SECONDS = 604_800

const HASH_PATTERN = /^0x[0-9a-f]{64}$/

function relayerSentKey(store: Store, chainId: number, relayer: Address, nonce: bigint): string {
  if (typeof relayer !== 'string' || !isAddress(relayer)) throw new TypeError('relayer must be an address.')
  return `${store.prefix}relayer:${parseChainId(chainId)}:${relayer.toLowerCase()}:sent:${parseUint(nonce, 'nonce', maxUint64)}`
}

/**
 * The hash the relayer's send at `nonce` got from the node, `<prefix>relayer:<chainId>:<address>:sent:<nonce>`
 * (C27), so a send stuck at that nonce can be read back and outbid. undefined when none was written or it expired;
 * 'store_unavailable' when the store fails or holds anything but a lowercase 32-byte hash.
 * Throws on a malformed chainId, address or nonce (uint64), before any request.
 */
export async function readRelayerSentAt(
  store: Store,
  chainId: number,
  relayer: Address,
  nonce: bigint,
): Promise<Hash | undefined | 'store_unavailable'> {
  let value: unknown
  try {
    value = await store.redis.get(relayerSentKey(store, chainId, relayer, nonce))
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return undefined
  return typeof value === 'string' && HASH_PATTERN.test(value) ? (value as Hash) : 'store_unavailable'
}

/**
 * Stores the hash of the relayer's send at its nonce for RELAYER_SENT_TTL_SECONDS, replacing an earlier send at
 * that nonce, so a replacement is the one the next replacement must outbid. Only the holder of the relayer lock
 * writes it. 'written' once the store holds exactly that hash, a lost reply settled by reading it back.
 * Throws on a malformed chainId, address, nonce (uint64) or hash (32-byte hex), before any request.
 */
export async function writeRelayerSentAt(
  store: Store,
  chainId: number,
  relayer: Address,
  send: RelayerSend,
): Promise<'written' | 'store_unavailable'> {
  const key = relayerSentKey(store, chainId, relayer, parseUint(send?.nonce, 'nonce', maxUint64))
  return writeExact(store, key, parseHash32(send?.hash, 'hash'), { ex: RELAYER_SENT_TTL_SECONDS })
}

/** The store's nonce first seen ahead of the chain's pending nonce, and the block time it was first seen. */
export type UnsettledMark = Readonly<{ nonce: bigint; since: bigint }>

const MARK_PATTERN = /^(0|[1-9][0-9]{0,19}):(0|[1-9][0-9]{0,19})$/

function markValue(mark: UnsettledMark): string {
  return `${parseUint(mark?.nonce, 'nonce', maxUint64)}:${parseUint(mark?.since, 'since', maxUint64)}`
}

/**
 * The unsettled-nonce mark, `<prefix>relayer:<chainId>:<address>:nonce_unsettled`, stored as `<nonce>:<since>`.
 * It names the nonce it was set for, so a mark left from an earlier episode never shortens a later wait.
 * undefined when there is none; 'store_unavailable' on a failure or a value that does not parse.
 * Throws on a malformed chainId or address, before any request.
 */
export async function readUnsettledMark(
  store: Store,
  chainId: number,
  relayer: Address,
): Promise<UnsettledMark | undefined | 'store_unavailable'> {
  let value: unknown
  try {
    value = await store.redis.get(relayerKey(store, chainId, relayer, 'nonce_unsettled'))
  } catch {
    return 'store_unavailable'
  }
  if (value === null) return undefined
  if (typeof value !== 'string' || !MARK_PATTERN.test(value)) return 'store_unavailable'
  const [nonce = '', since = ''] = value.split(':')
  const mark = { nonce: BigInt(nonce), since: BigInt(since) }
  return mark.nonce <= maxUint64 && mark.since <= maxUint64 ? mark : 'store_unavailable'
}

/**
 * Writes the unsettled-nonce mark, replacing any other. Only the holder of the relayer lock writes it.
 * Throws on a malformed chainId, address, nonce or since (uint64 each), before any request.
 */
export async function writeUnsettledMark(
  store: Store,
  chainId: number,
  relayer: Address,
  mark: UnsettledMark,
): Promise<'written' | 'store_unavailable'> {
  return writeExact(store, relayerKey(store, chainId, relayer, 'nonce_unsettled'), markValue(mark))
}

/**
 * Deletes the unsettled-nonce mark only while it still holds `mark`, with the compare-and-delete script the
 * lock uses. 'cleared' when the mark is gone or holds another value; 'store_unavailable' on doubt.
 * Throws on a malformed chainId, address or mark, before any request.
 */
export async function clearUnsettledMark(
  store: Store,
  chainId: number,
  relayer: Address,
  mark: UnsettledMark,
): Promise<'cleared' | 'store_unavailable'> {
  const key = relayerKey(store, chainId, relayer, 'nonce_unsettled')
  const value = markValue(mark)
  if (await settle(store, SCRIPTS.unlock, [key], [value], 1)) return 'cleared'
  try {
    return (await store.redis.get(key)) !== value ? 'cleared' : 'store_unavailable'
  } catch {
    return 'store_unavailable'
  }
}

/**
 * What the relayer has spent on `day` (YYYY-MM-DD, the UTC date of a block's time), in wei, from
 * `<prefix>relayer:<chainId>:spent:<day>` (C27). 0n when nothing was spent; 'store_unavailable' when the store
 * fails or holds anything but decimal digits within a 64-bit counter.
 * Throws on a malformed chainId or day, before any request.
 */
export async function readDaySpend(store: Store, chainId: number, day: string): Promise<bigint | 'store_unavailable'> {
  return (await readUint(store, spendKey(store, chainId, day), SPEND_MAX)) ?? 0n
}

/**
 * Adds `wei` to the day's spend with INCRBY and returns the new total, read back exactly. The counter never
 * expires, so each day's spend stays on record. A reply lost and replayed by the client adds the cost twice;
 * that only brings the cap closer, the safe side, so it is left as it is.
 * Throws on a malformed chainId or day, or a wei outside 0 to 2^63 - 1, before any request.
 */
export async function addDaySpend(
  store: Store,
  chainId: number,
  day: string,
  wei: bigint,
): Promise<bigint | 'store_unavailable'> {
  const key = spendKey(store, chainId, day)
  return incrementDaySpend(store, key, parseUint(wei, 'wei', SPEND_MAX).toString())
}

/**
 * Takes `wei` back off the day's spend with the same INCRBY script and returns the new total, read back
 * exactly (C27): the part of the relayer's worst-case reservation a send did not use, or all of it for a send
 * that never went out. Not covered: a reply lost and replayed by the client takes `wei` off twice, which
 * under-counts the day by that much; addDaySpend's replay errs the other way.
 * 'store_unavailable' when the store fails or the total that comes back is not a 64-bit count.
 * Throws on a malformed chainId or day, or a wei outside 0 to 2^63 - 1, before any request.
 */
export async function giveBackDaySpend(
  store: Store,
  chainId: number,
  day: string,
  wei: bigint,
): Promise<bigint | 'store_unavailable'> {
  const key = spendKey(store, chainId, day)
  return incrementDaySpend(store, key, (-parseUint(wei, 'wei', SPEND_MAX)).toString())
}

async function incrementDaySpend(store: Store, key: string, amount: string): Promise<bigint | 'store_unavailable'> {
  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.spend, [key], [amount])
  } catch {
    return 'store_unavailable'
  }
  return parseStoredUint(reply, SPEND_MAX) ?? 'store_unavailable'
}

/**
 * The keeper's cursor for one vault, `<prefix>keeper:{v:<chainId>:<vault>}:cursor`: the lowest gift id that may
 * still need work (C30). 1n before the first run. 'store_unavailable' on a failure or a value that is not a
 * gift id. Throws on a malformed chainId or vault, before any request.
 */
export async function readKeeperCursor(store: Store, ref: VaultRef): Promise<bigint | 'store_unavailable'> {
  const cursor = await readUint(store, keeperKey(store, ref, 'cursor'))
  if (cursor === undefined) return 1n
  return cursor === 'store_unavailable' || cursor < 1n ? 'store_unavailable' : cursor
}

/**
 * Moves the cursor forward to `cursor`, never back, in one script, and returns the value the store now holds.
 * 'store_unavailable' when the store fails or the reply does not parse.
 * Throws on a malformed chainId or vault, or a cursor below 1, before any request.
 */
export async function advanceKeeperCursor(
  store: Store,
  ref: VaultRef,
  cursor: bigint,
): Promise<bigint | 'store_unavailable'> {
  const key = keeperKey(store, ref, 'cursor')
  if (parseUint(cursor, 'cursor') < 1n) throw new TypeError('cursor must be a gift id, from 1.')
  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.cursor, [key], [cursor.toString()])
  } catch {
    return 'store_unavailable'
  }
  return parseStoredUint(reply) ?? 'store_unavailable'
}

function parseGiftIds(giftIds: unknown): string[] {
  if (!Array.isArray(giftIds) || giftIds.length > MAX_FLOOR_BATCH) {
    throw new TypeError(`giftIds must be an array of at most ${MAX_FLOOR_BATCH}.`)
  }
  return giftIds.map((id: unknown) => {
    if (parseUint(id, 'giftId') < 1n) throw new TypeError('giftId must be from 1.')
    return String(id)
  })
}

/**
 * Adds gifts to `<prefix>keeper:{v:<chainId>:<vault>}:below_floor`, the vault's set of expired gifts valued
 * once below the C24 floor, which the keeper's cursor may pass (C30). Adding a gift twice is a no-op, so a
 * replay is harmless. Throws on a malformed chainId or vault, a gift id below 1, or more than MAX_FLOOR_BATCH
 * ids, before any request.
 */
export async function recordBelowFloor(
  store: Store,
  ref: VaultRef,
  giftIds: readonly bigint[],
): Promise<'recorded' | 'store_unavailable'> {
  const key = keeperKey(store, ref, 'below_floor')
  const ids = parseGiftIds(giftIds)
  if (ids.length === 0) return 'recorded'
  return (await settle(store, SCRIPTS.floorAdd, [key], ids, 'recorded')) ? 'recorded' : 'store_unavailable'
}

/**
 * Whether each gift is in the below-floor set, in the order given, read in one script with no side effect.
 * 'store_unavailable' when the store fails or the reply is not one 0 or 1 per id.
 * Throws as recordBelowFloor does, before any request.
 */
export async function readBelowFloor(
  store: Store,
  ref: VaultRef,
  giftIds: readonly bigint[],
): Promise<boolean[] | 'store_unavailable'> {
  const key = keeperKey(store, ref, 'below_floor')
  const ids = parseGiftIds(giftIds)
  if (ids.length === 0) return []
  let reply: unknown
  try {
    reply = await store.redis.eval(SCRIPTS.floorHas, [key], ids)
  } catch {
    return 'store_unavailable'
  }
  if (!Array.isArray(reply) || reply.length !== ids.length) return 'store_unavailable'
  const found: boolean[] = []
  for (const entry of reply) {
    if (entry === 1 || entry === '1') found.push(true)
    else if (entry === 0 || entry === '0') found.push(false)
    else return 'store_unavailable'
  }
  return found
}
