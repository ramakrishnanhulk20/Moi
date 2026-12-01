import { maxUint256, maxUint64, type Address } from 'viem'
import type {
  ApprovalEntry,
  ApprovalRecord,
  ChainReads,
  HistoryCheck,
  LapseNote,
  RecordResult,
  ReleaseResult,
  SlotRecord,
  SlotRef,
  SlotRequest,
  SlotStore,
} from '@moi/escrow/adapter'
import { parseAddress, vaultByAddress } from '@moi/escrow/registry'
import {
  SCRIPTS,
  dropApproval,
  dropReservation,
  readLapses,
  readSlot,
  recordApproval,
  reserveSlot,
  withLock,
  type Store,
} from '../store.ts'

// The one-slot-per-person memory for one version 3 vault, built on today's store.ts. Reservations, approvals,
// lapses and locks are store.ts's own functions and scripts, whose keys already carry the vault inside the gift's
// hash tag {g:<chainId>:<vault>:<giftId>}, so gift 5 of this vault and gift 5 of the old vault never share a key.
// Two things are new. The epoch each approval was signed for lives in this module's own hash beside the record,
// because store.ts's approval entry has no field for it. And a lapse is charged only for a 'wallet' approval signed
// for the vault's epoch now, so releaseSlot and noteLapses are built here from store.ts's release, lapse and claim
// scripts, which take each approval's charge from the caller.

/** What one vault's slot store needs: the store, the vault it serves, and the chain reads for hasClaimed. */
export type EscrowSlotDeps = Readonly<{
  store: Store
  chainId: number
  vault: Address
  reads: Pick<ChainReads, 'chainId' | 'latestBlock' | 'hasClaimed'>
}>

/**
 * The scripts this module adds, exported so a test fake can run the same logic under the same names.
 * `epoch` writes the epoch an approval was signed for, once. The approval hash is the hash of a signature over a
 * digest that includes the epoch, so a second writer can only agree, and a different value means the record
 * cannot be trusted. KEYS[1] is the identity's epoch hash; ARGV is the approval hash and the epoch in decimal.
 */
export const EPOCH_SCRIPTS = {
  epoch: `#!lua flags=allow-key-locking
local current = redis.call('HGET', KEYS[1], ARGV[1])
if current and current ~= ARGV[2] then return 'different' end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 'written'`,
} as const

/**
 * The key whose presence shows the store still holds its whole history (V3-C82): a flush or a restore from an
 * older copy loses it. apps/web's store-history script writes it once and never replaces it; this module only
 * reads it.
 */
export function historyMarkerKey(store: Store): string {
  return `${store.prefix}history`
}

// A marker is whatever that script writes, so only its outer form is held here: printable ASCII with no spaces,
// bounded.
const MARKER = /^[\x21-\x7e]{1,256}$/
const IDENTITY = /^0x[0-9a-fA-F]{64}$/
const LOWER_HASH32 = /^0x[0-9a-f]{64}$/
const NONCE = /^[0-9A-Za-z_-]{16,128}$/
const COUNTRY = /^[A-Z]{2}$/
const DECIMAL64 = /^(0|[1-9][0-9]{0,19})$/
/** The vault's own slot limit, as store.ts holds it. */
const MAX_SLOTS = 500

type Keys = Readonly<{
  tag: string
  identity: string
  id: string
  approvals: string
  live: string
  lapses: string
  epochs: string
}>

// store.ts's parseGift and parseSlot spell these keys; they must stay letter for letter the same, and the tests
// prove it by reading back through store.ts what this module writes, and the reverse.
function keysOf(store: Store, ref: Readonly<{ chainId: number; vault: Address; giftId: bigint; identityHash: string }>): Keys {
  if (typeof ref.giftId !== 'bigint' || ref.giftId < 0n || ref.giftId > maxUint256) throw new TypeError('giftId must be a uint256.')
  if (typeof ref.identityHash !== 'string' || !IDENTITY.test(ref.identityHash)) {
    throw new TypeError('identityHash must be a 32-byte hex hash.')
  }
  const tag = `${store.prefix}{g:${ref.chainId}:${ref.vault.toLowerCase()}:${ref.giftId}}`
  const identity = ref.identityHash.toLowerCase()
  return {
    tag,
    identity,
    id: `${tag}:id:${identity}`,
    approvals: `${tag}:ap:${identity}`,
    live: `${tag}:live`,
    lapses: `${tag}:lp:${identity}`,
    epochs: `${tag}:ep:${identity}`,
  }
}

function uint64(value: unknown, name: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > maxUint64) throw new TypeError(`${name} must be a uint64.`)
  return value
}

function hash32(value: unknown, name: string): string {
  if (typeof value !== 'string' || !IDENTITY.test(value)) throw new TypeError(`${name} must be 32-byte hex.`)
  return value.toLowerCase()
}

// store.ts's recordApproval refuses exactly these, before its own request. They are checked here too, so a field it
// would refuse throws before this module writes the epoch, and nothing is ever written for a record that cannot be.
function checkRecord(a: ApprovalRecord): void {
  if (typeof a.nonce !== 'string' || !NONCE.test(a.nonce)) throw new TypeError('nonce must be 16 to 128 letters, digits, "_" or "-".')
  if (uint64(a.at, 'at') > uint64(a.deadline, 'deadline')) throw new TypeError('at must not be after deadline.')
  uint64(a.readBlock, 'readBlock')
  if (!Number.isSafeInteger(a.slotsLeft) || a.slotsLeft < 0 || a.slotsLeft > MAX_SLOTS) {
    throw new TypeError(`slotsLeft must be a whole number from 0 to ${MAX_SLOTS}.`)
  }
  if (a.path !== 'relayer' && a.path !== 'wallet') throw new TypeError("path must be 'relayer' or 'wallet'.")
  if (typeof a.country !== 'string' || !COUNTRY.test(a.country)) throw new TypeError('country must be an uppercase two-letter code.')
  hash32(a.declarationHash, 'declarationHash')
}

// An approval counts against its person only when the person was handed it to send from their own wallet, and
// only while the vault still accepts it: one signed for an earlier epoch was killed by a stop or an approver
// change before the person could use it (V3-C46).
function charged(entry: Pick<ApprovalEntry, 'path' | 'epoch'>, epochNow: bigint): boolean {
  return entry.path === 'wallet' && entry.epoch === epochNow
}

/**
 * The SlotStore for the version 3 vault `vault` on `chainId` (V3-C25, V3-C46, V3-C82), on store.ts's keys and
 * scripts. Every call names its gift by chain, vault and id, and a call naming any other chain or vault throws before
 * any request, so this store never writes a key of the old vault. Each approval's epoch is written to the identity's
 * epoch hash `<gift tag>:ep:<identity>` before store.ts records the approval, so every recorded approval has one;
 * readSlot answers 'store_unavailable' for an approval without one, and releaseSlot and noteLapses 'pending'.
 * Not covered: an epoch entry outlives its approval once the slot is released or the approval dropped. Entries are
 * read only for approvals the record still holds, and an approval hash never repeats, so a leftover is never read.
 * Throws, before any request, unless `vault` is a version 3 vault on `chainId` in the registry.
 */
export function escrowSlotStore(deps: EscrowSlotDeps): SlotStore {
  const { store, chainId, reads } = deps
  const record = vaultByAddress(chainId, deps.vault)
  if (record === null || record.generation !== 'v3') {
    throw new TypeError(`${String(deps.vault)} is not a version 3 Moi vault on chain ${chainId}.`)
  }
  const vault = record.address

  const own = <R extends Readonly<{ chainId: number; vault: Address }>>(ref: R): R => {
    if (ref?.chainId !== chainId || parseAddress(ref.vault) !== vault) {
      throw new TypeError('This slot store serves only its own version 3 vault.')
    }
    return { ...ref, vault }
  }

  const settle = async (script: string, keys: string[], args: string[], expected: string): Promise<boolean> => {
    try {
      return (await store.redis.eval(script, keys, args)) === expected
    } catch {
      return false
    }
  }

  // SCRIPTS.lapses is a plain HGETALL of KEYS[1], so it reads the epoch hash too. undefined on any doubt.
  const readEpochs = async (key: string): Promise<Map<string, bigint> | undefined> => {
    let reply: unknown
    try {
      reply = await store.redis.eval(SCRIPTS.lapses, [key], [])
    } catch {
      return undefined
    }
    if (!Array.isArray(reply) || reply.length % 2 !== 0) return undefined
    const epochs = new Map<string, bigint>()
    for (let i = 0; i < reply.length; i += 2) {
      const [hash, value] = [reply[i], reply[i + 1]]
      if (typeof hash !== 'string' || !LOWER_HASH32.test(hash) || epochs.has(hash)) return undefined
      if (typeof value !== 'string' || !DECIMAL64.test(value) || BigInt(value) > maxUint64) return undefined
      epochs.set(hash, BigInt(value))
    }
    return epochs
  }

  // A lost reply is settled by reading the entry back; only our own value there counts as written.
  const writeEpoch = async (key: string, approvalHash: string, epoch: bigint): Promise<boolean> => {
    let reply: unknown
    try {
      reply = await store.redis.eval(EPOCH_SCRIPTS.epoch, [key], [approvalHash, epoch.toString()])
    } catch {
      reply = undefined
    }
    if (reply === 'written') return true
    if (reply === 'different') return false
    return (await readEpochs(key))?.get(approvalHash) === epoch
  }

  const readFull = async (ref: SlotRef, keys: Keys): Promise<SlotRecord | undefined | 'store_unavailable'> => {
    const held = await readSlot(store, ref)
    if (typeof held !== 'object') return held
    // Only now: an approval recorded after the record was read has its epoch written already, and is not used.
    const epochs = await readEpochs(keys.epochs)
    if (epochs === undefined) return 'store_unavailable'
    const approvals: ApprovalEntry[] = []
    for (const entry of held.approvals) {
      const epoch = epochs.get(entry.approvalHash)
      if (epoch === undefined) return 'store_unavailable'
      approvals.push({ ...entry, epoch })
    }
    return {
      nonce: held.nonce,
      recipient: held.recipient,
      status: held.status,
      ...(held.email === undefined ? {} : { email: held.email }),
      approvals,
    }
  }

  // The vault's hasClaimed for the slot's recipient at the latest block, with that block's number and time.
  // undefined on any doubt: an RPC on another chain, a failed read, or an answer that is not a boolean.
  const claimRead = async (giftId: bigint, recipient: Address) => {
    try {
      if ((await reads.chainId()) !== chainId) return undefined
      const block = await reads.latestBlock()
      const claimed: unknown = await reads.hasClaimed(vault, giftId, recipient, block.number)
      return typeof claimed === 'boolean' ? { claimed, time: block.timestamp, block: block.number } : undefined
    } catch {
      return undefined
    }
  }

  const markClaimed = (keys: Keys, nonce: string, block: bigint) =>
    settle(SCRIPTS.claim, [keys.id, keys.approvals, keys.live], [nonce, block.toString()], 'claimed')

  return Object.freeze({
    historyIntact: async (): Promise<HistoryCheck> => {
      let marker: unknown
      try {
        marker = await store.redis.get(historyMarkerKey(store))
      } catch {
        return 'store_unavailable'
      }
      return typeof marker === 'string' && MARKER.test(marker) ? 'intact' : 'lost'
    },

    reserveSlot: async (r: SlotRequest) => reserveSlot(store, own(r)),

    readSlot: async (ref: SlotRef) => {
      const bound = own(ref)
      return readFull(bound, keysOf(store, bound))
    },

    releaseSlot: async (ref: SlotRef, chainNow: bigint, epochNow: bigint): Promise<ReleaseResult> => {
      const bound = own(ref)
      const keys = keysOf(store, bound)
      const now = uint64(chainNow, 'chainNow')
      const epoch = uint64(epochNow, 'epochNow')
      const held = await readFull(bound, keys)
      if (held === undefined) return 'released'
      if (held === 'store_unavailable') return 'pending'
      if (held.status === 'claimed') return 'claimed'
      const read = await claimRead(bound.giftId, held.recipient)
      if (read === undefined) return 'pending'
      if (read.claimed) return (await markClaimed(keys, held.nonce, read.block)) ? 'claimed' : 'pending'
      // A claim with deadline D can only land in a block whose time is at most D. Reading hasClaimed at a block
      // past every deadline means no later claim can appear; a lagging node's older block would not prove that.
      if (!held.approvals.every((e) => e.deadline < now && e.deadline < read.time)) return 'pending'
      const recipientKey = `${keys.tag}:rc:${held.recipient.toLowerCase()}`
      const releaseKeys = [keys.id, keys.approvals, recipientKey, keys.lapses]
      if (held.email !== undefined) releaseKeys.push(`${keys.tag}:em:${held.email}`)
      const freed = held.approvals.flatMap((e) => [e.approvalHash, e.deadline.toString(), charged(e, epoch) ? '1' : '0'])
      const args = [held.nonce, String(held.approvals.length), keys.identity, held.email ?? '', ...freed]
      return (await settle(SCRIPTS.release, releaseKeys, args, 'released')) ? 'released' : 'pending'
    },

    noteLapses: async (ref: SlotRef, chainNow: bigint, epochNow: bigint): Promise<LapseNote> => {
      const bound = own(ref)
      const keys = keysOf(store, bound)
      const now = uint64(chainNow, 'chainNow')
      const epoch = uint64(epochNow, 'epochNow')
      const held = await readFull(bound, keys)
      if (held === undefined) return 'noted'
      if (held === 'store_unavailable') return 'pending'
      if (held.status === 'claimed') return 'claimed'
      const passed = held.approvals.filter((e) => e.deadline < now)
      if (passed.length === 0) return 'noted'
      const read = await claimRead(bound.giftId, held.recipient)
      if (read === undefined) return 'pending'
      if (read.claimed) return (await markClaimed(keys, held.nonce, read.block)) ? 'claimed' : 'pending'
      if (!passed.every((e) => e.deadline < read.time)) return 'pending'
      const lapsed = passed.filter((e) => charged(e, epoch))
      if (lapsed.length === 0) return 'noted'
      const args = [held.nonce, ...lapsed.flatMap((e) => [e.approvalHash, e.deadline.toString()])]
      return (await settle(SCRIPTS.lapse, [keys.id, keys.approvals, keys.lapses], args, 'noted')) ? 'noted' : 'pending'
    },

    readLapses: async (ref: SlotRef) => readLapses(store, own(ref)),

    recordApproval: async (a: ApprovalRecord): Promise<RecordResult> => {
      const bound = own(a)
      const keys = keysOf(store, bound)
      const epoch = uint64(a.epoch, 'epoch')
      const approvalHash = hash32(a.approvalHash, 'approvalHash')
      checkRecord(bound)
      if (!(await writeEpoch(keys.epochs, approvalHash, epoch))) return 'store_unavailable'
      const { epoch: _signedFor, ...entry } = bound
      return recordApproval(store, entry)
    },

    dropApproval: async (a: SlotRef & Readonly<{ approvalHash: string; deadline: bigint }>) => dropApproval(store, own(a)),

    dropReservation: async (r: SlotRequest) => dropReservation(store, own(r)),

    withLock: <T>(name: string, ttlMs: number, fn: (stillHeld: () => Promise<boolean>, release: () => Promise<boolean>) => Promise<T>) =>
      withLock(store, name, ttlMs, fn),
  })
}
