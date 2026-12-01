// A fake chain adapter and fake shared services for the gate, decline and wallet challenge tests. Each fake keeps
// the contract adapter.ts states, the slot store mirroring @moi/base store.ts's scripts, with the one v3 change:
// a lapse is charged only for a 'wallet' approval signed for the vault's current epoch. Nothing here touches a
// network; chains/base/core/test/escrowGate.test.ts and chains/bnb/core/test/escrowAdapter.test.ts hold the real
// Base and BNB adapters to these contracts.
import { randomBytes } from 'node:crypto'
import { getAddress, keccak256, stringToBytes, toHex, verifyTypedData, type Address, type Hash, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type {
  ApprovalEntry,
  ApprovalRecord,
  ChainAdapter,
  ClaimToRelay,
  DeclineToRelay,
  EscrowGift,
  GiftValueReading,
  HistoryCheck,
  LockResult,
  RegionRules,
  RelayRefusalCode,
  SharedServices,
  SignInResult,
  SlotRecord,
  SlotRef,
  SlotRequest,
  SlotStore,
  StampDecision,
  TokenCheck,
  WalletProofTypedData,
} from '../src/adapter.ts'
import { walletProofTypes } from '../src/adapter.ts'
import { vaultsOn } from '../src/registry.ts'

export const BASE = 8453
export const BNB = 56
const [baseOld, baseV3] = vaultsOn(BASE)
const [bnbOld, bnbV3] = vaultsOn(BNB)
if (baseOld === undefined || baseV3 === undefined || bnbOld === undefined || bnbV3 === undefined) {
  throw new Error('the registry lost a vault')
}
export const BASE_VAULT = baseV3.address
export const BNB_VAULT = bnbV3.address
export const OLD_BASE_VAULT = baseOld.address
export const OLD_BNB_VAULT = bnbOld.address

export const GIFT_ID = 12n
export const LATEST = 2_000n
export const NOW = 1_800_000_000n
export const EPOCH = 3n
export const TX_HASH: Hash = `0x${'ab'.repeat(32)}`
export const hashKey = `0x${'5e'.repeat(32)}` as const
export const approver = privateKeyToAccount(`0x${'33'.repeat(32)}`)
export const claimKey = privateKeyToAccount(`0x${'44'.repeat(32)}`)
export const wrongKey = privateKeyToAccount(`0x${'55'.repeat(32)}`)
export const outside = privateKeyToAccount(`0x${'77'.repeat(32)}`)
export const smartWallet = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
export const otherSmartWallet = getAddress('0x00000000000000000000000000000000000c0ffe')
export const stranger = getAddress('0x000000000000000000000000000000000000beef')
export const GIFT_SENDER = getAddress('0x874068141b2ec5b49215ec532689fe10091dbdf2')
export const STOCK = getAddress('0xb2000000000000000000003885bfe5e8e724848a')
export const CLIENT_IP = '203.0.113.7'
export const CLIENT_NET = '203.0.113.0/24'

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** Shaped like an identity token and signed by nobody; the fake sign-in knows it or not. */
export const jwt = (sub: string) => `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ sub })}.${'c2lnbmF0dXJl'.repeat(8)}`
export const TOKEN = jwt('one')
export const OTHER_TOKEN = jwt('two')
export const LINKED_TOKEN = jwt('link')
export const UNKNOWN_TOKEN = jwt('nobody')
export const identityOf = (userId: string): Hex => keccak256(stringToBytes(`identity:${userId}`))
export const mailboxOf = (email: string): Hex => keccak256(stringToBytes(`mailbox:${email}`))
export const ME = identityOf('did:privy:me')
export const OTHER = identityOf('did:privy:other')

// Base's list as chains/base/core/src/country.ts holds it, and BNB Chain's union with Binance's own.
const UKRAINE = new Map([['UA', new Set(['43', '40', '14', '09'])]])
export const BASE_REGIONS: RegionRules = {
  blockedCountries: new Set(['US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'GB', 'CA', 'AU', 'SG', 'CU', 'IR', 'KP', 'SY']),
  blockedRegions: UKRAINE,
}
export const BNB_REGIONS: RegionRules = {
  blockedCountries: new Set([...BASE_REGIONS.blockedCountries, 'NL', 'JP']),
  blockedRegions: UKRAINE,
}
export const BASE_DECLARATION: Hex = '0x9a1834989d2c6e8eb215541210e47d4ae0157f99ea258d66b34127f8208192fa'
export const BNB_DECLARATION: Hex = keccak256(stringToBytes('A BNB Chain declaration wording, for tests only.'))
export const IN = new Headers({ 'x-vercel-ip-country': 'IN' })

type Account = Readonly<{ identityHash: Hex; emailHash?: Hex; wallets: readonly Address[] } | 'linked'>
type LimitKind = 'client' | 'clientAggregate' | 'clientIpv4Aggregate' | 'identity' | 'gift'

export type World = {
  chainId: number
  vault: Address
  gift: EscrowGift
  claimedBy: Set<string>
  chainNow: bigint
  epoch: bigint
  stopped: boolean
  /** The vault's pause: nothing on the claim path may read it. */
  paused: boolean
  nodeBehindClaim?: boolean
  holders?: Set<string>
  value?: GiftValueReading
  usd8PerSlot: bigint
  stamp?: StampDecision
  watch: TokenCheck
  users: Record<string, Account>
  blockedLimit?: LimitKind
  failingLimit?: LimitKind
  ceilings?: Partial<Record<LimitKind, number>>
  limits: string[]
  signInCalls: number
  chainCalls: string[]
  signed: number
  store: FakeSlotStore
  challenges: Map<string, { wallet: Address; identity: string; expiresAt: bigint; chainId: number; vault: string; giftId: bigint }>
  failChallenge?: boolean
  relayerLock?: string
  relayCalls: string[]
  sent: Array<ClaimToRelay | DeclineToRelay>
  simulateFails?: boolean
  relayDetail?: string
  receiptFails?: boolean
  dailyCapReached?: boolean
  approvalsSeenAtSend: number[]
  relayerLockAtMark: boolean[]
}

export function world(gift: Partial<EscrowGift> = {}, more: Partial<World> = {}): World {
  const w: World = {
    chainId: BASE,
    vault: BASE_VAULT,
    gift: {
      sender: GIFT_SENDER,
      token: STOCK,
      claimKey: claimKey.address,
      gateToken: '0x0000000000000000000000000000000000000000',
      amountPerSlot: 1_000_000n,
      gateMin: 0n,
      opensAt: NOW - 10n,
      expiry: NOW + 7_200n,
      slots: 1,
      claimed: 0,
      state: 'Open',
      note: '0x',
      ...gift,
    },
    claimedBy: new Set(),
    chainNow: NOW,
    epoch: EPOCH,
    stopped: false,
    paused: false,
    usd8PerSlot: 1_600_000_000n,
    watch: 'ok',
    users: {
      [TOKEN]: { identityHash: ME, emailHash: mailboxOf('ana.lopez@example.com'), wallets: [smartWallet] },
      [OTHER_TOKEN]: { identityHash: OTHER, emailHash: mailboxOf('bo.chen@example.com'), wallets: [otherSmartWallet] },
      [LINKED_TOKEN]: 'linked',
    },
    limits: [],
    signInCalls: 0,
    chainCalls: [],
    signed: 0,
    store: undefined as unknown as FakeSlotStore,
    challenges: new Map(),
    relayCalls: [],
    sent: [],
    approvalsSeenAtSend: [],
    relayerLockAtMark: [],
    ...more,
  }
  if (more.store === undefined) w.store = new FakeSlotStore(w)
  return w
}

/** The same world on BNB Chain's version 3 vault, with BNB Chain's rules and no country stamp. */
export function bnbWorld(gift: Partial<EscrowGift> = {}, more: Partial<World> = {}): World {
  return world(gift, { chainId: BNB, vault: BNB_VAULT, ...more })
}

/** One more signed-in person: their own identity, mailbox, wallet, token and client address. */
export function person(w: World, n: number, mailbox = `person${n}@example.com`) {
  const identityHash = identityOf(`did:privy:person-${n}`)
  const wallet = getAddress(`0x${(0xd00n + BigInt(n)).toString(16).padStart(40, '0')}`)
  const token = jwt(`person-${n}`)
  w.users[token] = { identityHash, emailHash: mailboxOf(mailbox), wallets: [wallet] }
  return { token, wallet, ip: `203.0.113.${100 + n}`, identity: identityHash }
}

const giftKey = (r: SlotRef | Pick<SlotRef, 'chainId' | 'vault' | 'giftId'>) => `${r.chainId}:${r.vault.toLowerCase()}:${r.giftId}`
const slotKey = (r: SlotRef) => `${giftKey(r)}:${r.identityHash.toLowerCase()}`

type Held = { nonce: string; recipient: Address; status: 'pending' | 'claimed'; email?: string }

/** The slot store, holding what store.ts's Redis keys hold, in maps. */
export class FakeSlotStore implements SlotStore {
  readonly records = new Map<string, Held>()
  readonly approvals = new Map<string, Map<string, ApprovalEntry>>()
  /** Per gift: approval hash to its deadline, and the block a claim by its identity was seen at. */
  readonly live = new Map<string, Map<string, { deadline: bigint; seen?: bigint }>>()
  readonly recipients = new Map<string, string>()
  readonly mailboxes = new Map<string, string>()
  readonly lapses = new Map<string, Map<string, bigint>>()
  readonly locks = new Map<string, string>()
  readonly failing = new Set<string>()
  history: HistoryCheck = 'intact'
  calls: string[] = []

  constructor(private readonly w: World) {}

  private async op(name: string): Promise<boolean> {
    this.calls.push(name)
    await Promise.resolve()
    return this.failing.has(name)
  }

  private approvalsOf(k: string): Map<string, ApprovalEntry> {
    const existing = this.approvals.get(k)
    if (existing !== undefined) return existing
    const created = new Map<string, ApprovalEntry>()
    this.approvals.set(k, created)
    return created
  }

  /** Every approval recorded for `identity` on the world's own gift. */
  approvalList(identity: string): ApprovalEntry[] {
    const ref = { chainId: this.w.chainId, vault: this.w.vault, giftId: GIFT_ID, identityHash: identity }
    return [...(this.approvals.get(slotKey(ref))?.values() ?? [])]
  }

  historyIntact = async (): Promise<HistoryCheck> => ((await this.op('history')) ? 'store_unavailable' : this.history)

  reserveSlot = async (r: SlotRequest) => {
    if (await this.op('reserve')) return 'store_unavailable' as const
    const k = slotKey(r)
    const held = this.records.get(k)
    if (held !== undefined) return held.nonce === r.nonce && held.recipient === r.recipient ? ('held' as const) : ('taken_by_identity' as const)
    const identity = r.identityHash.toLowerCase()
    if (r.emailHash !== undefined) {
      const holder = this.mailboxes.get(`${giftKey(r)}:${r.emailHash.toLowerCase()}`)
      if (holder !== undefined && holder !== identity) return 'taken_by_identity' as const
    }
    const owner = this.recipients.get(`${giftKey(r)}:${r.recipient.toLowerCase()}`)
    if (owner !== undefined && owner !== identity) return 'recipient_taken' as const
    this.records.set(k, { nonce: r.nonce, recipient: r.recipient, status: 'pending', ...(r.emailHash === undefined ? {} : { email: r.emailHash.toLowerCase() }) })
    this.recipients.set(`${giftKey(r)}:${r.recipient.toLowerCase()}`, identity)
    if (r.emailHash !== undefined) this.mailboxes.set(`${giftKey(r)}:${r.emailHash.toLowerCase()}`, identity)
    return 'reserved' as const
  }

  readSlot = async (ref: SlotRef): Promise<SlotRecord | undefined | 'store_unavailable'> => {
    if (await this.op('read')) return 'store_unavailable'
    return this.peek(ref)
  }

  private peek(ref: SlotRef): SlotRecord | undefined | 'store_unavailable' {
    const held = this.records.get(slotKey(ref))
    const approvals = [...(this.approvals.get(slotKey(ref))?.values() ?? [])]
    if (held === undefined) return approvals.length === 0 ? undefined : 'store_unavailable'
    return { ...held, approvals }
  }

  recordApproval = async (a: ApprovalRecord) => {
    if (await this.op('record')) return 'store_unavailable' as const
    const k = slotKey(a)
    if (this.records.get(k)?.nonce !== a.nonce) return 'not_holder' as const
    if (this.approvals.get(k)?.has(a.approvalHash) === true) return 'recorded' as const
    const live = this.live.get(giftKey(a)) ?? new Map<string, { deadline: bigint; seen?: bigint }>()
    let count = 0
    for (const [hash, entry] of [...live.entries()]) {
      if (entry.deadline < a.at) live.delete(hash)
      else if (entry.seen === undefined || a.readBlock < entry.seen) count += 1
    }
    if (count >= a.slotsLeft) return 'gift_full' as const
    live.set(a.approvalHash, { deadline: a.deadline })
    this.live.set(giftKey(a), live)
    const { deadline, path, approvalHash, declarationHash, country, at, epoch } = a
    this.approvalsOf(k).set(approvalHash, { deadline, path, approvalHash, declarationHash, country, at, epoch })
    return 'recorded' as const
  }

  private markClaimed(ref: SlotRef, block: bigint): void {
    const held = this.records.get(slotKey(ref))
    if (held === undefined) return
    held.status = 'claimed'
    this.w.relayerLockAtMark.push(this.w.relayerLock !== undefined)
    const mine = this.approvals.get(slotKey(ref))
    for (const [hash, entry] of this.live.get(giftKey(ref)) ?? []) {
      if (mine?.has(hash) === true && entry.seen === undefined) entry.seen = block
    }
  }

  // An approval counts against its person only on the wallet path and for the epoch the vault shows now.
  private charged(entry: ApprovalEntry, epochNow: bigint): boolean {
    return entry.path === 'wallet' && entry.epoch === epochNow
  }

  private async claimRead(recipient: Address) {
    this.w.chainCalls.push('hasClaimed')
    return { claimed: this.w.claimedBy.has(recipient.toLowerCase()), time: this.w.chainNow, block: LATEST }
  }

  private freeSlot(ref: SlotRef, held: Held, lapsed: readonly ApprovalEntry[], epochNow: bigint): void {
    const k = slotKey(ref)
    for (const entry of lapsed) {
      if (!this.charged(entry, epochNow)) continue
      const record = this.lapses.get(k) ?? new Map<string, bigint>()
      record.set(entry.approvalHash, entry.deadline)
      this.lapses.set(k, record)
    }
    this.records.delete(k)
    this.approvals.delete(k)
    const identity = ref.identityHash.toLowerCase()
    const recipientKey = `${giftKey(ref)}:${held.recipient.toLowerCase()}`
    if (this.recipients.get(recipientKey) === identity) this.recipients.delete(recipientKey)
    if (held.email !== undefined && this.mailboxes.get(`${giftKey(ref)}:${held.email}`) === identity) {
      this.mailboxes.delete(`${giftKey(ref)}:${held.email}`)
    }
  }

  releaseSlot = async (ref: SlotRef, chainNow: bigint, epochNow: bigint) => {
    if (await this.op('release')) return 'pending' as const
    const record = this.peek(ref)
    if (record === undefined) return 'released' as const
    if (record === 'store_unavailable') return 'pending' as const
    if (record.status === 'claimed') return 'claimed' as const
    const read = await this.claimRead(record.recipient)
    if (read.claimed) {
      this.markClaimed(ref, read.block)
      return 'claimed' as const
    }
    if (!record.approvals.every((e) => e.deadline < chainNow && e.deadline < read.time)) return 'pending' as const
    this.freeSlot(ref, record, record.approvals, epochNow)
    return 'released' as const
  }

  noteLapses = async (ref: SlotRef, chainNow: bigint, epochNow: bigint) => {
    if (await this.op('lapse')) return 'pending' as const
    const record = this.peek(ref)
    if (record === undefined) return 'noted' as const
    if (record === 'store_unavailable') return 'pending' as const
    if (record.status === 'claimed') return 'claimed' as const
    const passed = record.approvals.filter((e) => e.deadline < chainNow)
    if (passed.length === 0) return 'noted' as const
    const read = await this.claimRead(record.recipient)
    if (read.claimed) {
      this.markClaimed(ref, read.block)
      return 'claimed' as const
    }
    if (!passed.every((e) => e.deadline < read.time)) return 'pending' as const
    const k = slotKey(ref)
    for (const entry of passed.filter((e) => this.charged(e, epochNow))) {
      const lapses = this.lapses.get(k) ?? new Map<string, bigint>()
      lapses.set(entry.approvalHash, entry.deadline)
      this.lapses.set(k, lapses)
    }
    return 'noted' as const
  }

  readLapses = async (ref: SlotRef) => {
    if (await this.op('lapses')) return 'store_unavailable' as const
    const entries = [...(this.lapses.get(slotKey(ref))?.values() ?? [])]
    return { count: entries.length, lastDeadline: entries.reduce((a, b) => (b > a ? b : a), 0n) }
  }

  dropApproval = async (a: SlotRef & Readonly<{ approvalHash: string; deadline: bigint }>) => {
    if (await this.op('unrecord')) return 'store_unavailable' as const
    if (this.records.get(slotKey(a))?.status === 'claimed') return 'kept' as const
    const live = this.live.get(giftKey(a))
    const entry = live?.get(a.approvalHash)
    if (entry !== undefined && entry.seen !== undefined) return 'kept' as const
    live?.delete(a.approvalHash)
    this.approvals.get(slotKey(a))?.delete(a.approvalHash)
    return 'dropped' as const
  }

  dropReservation = async (r: SlotRequest) => {
    if (await this.op('drop')) return 'store_unavailable' as const
    const held = this.records.get(slotKey(r))
    if (held === undefined || held.nonce !== r.nonce || held.status !== 'pending') return 'kept' as const
    if ((this.approvals.get(slotKey(r))?.size ?? 0) !== 0) return 'kept' as const
    if ((held.email ?? '') !== (r.emailHash?.toLowerCase() ?? '')) return 'kept' as const
    this.freeSlot(r, held, [], 0n)
    return 'dropped' as const
  }

  withLock = async <T>(
    name: string,
    _ttlMs: number,
    fn: (stillHeld: () => Promise<boolean>, release: () => Promise<boolean>) => Promise<T>,
  ): Promise<LockResult<T>> => {
    if (await this.op('lock')) return { ran: false, reason: 'store_unavailable' }
    if (this.locks.has(name)) return { ran: false, reason: 'busy' }
    const token = randomBytes(8).toString('hex')
    this.locks.set(name, token)
    let released: boolean | undefined
    const release = async () => {
      if (released === undefined) {
        released = this.locks.get(name) === token
        if (released) this.locks.delete(name)
      }
      return released
    }
    const stillHeld = async () => this.locks.get(name) === token
    let value: T
    try {
      value = await fn(stillHeld, release)
    } catch (error) {
      await release()
      throw error
    }
    return { ran: true, value, lost: !(await release()) }
  }
}

const REFUSED_BEFORE_SEND: ReadonlySet<string> = new Set([
  'lock_lost',
  'relayer_unsettled',
  'store_unavailable',
  'rpc_unavailable',
  'simulation_failed',
  'gas_price_ceiling',
  'daily_cap',
])

/** The chain adapter for the world's vault, every read counted. */
export function adapterOf(w: World): ChainAdapter {
  const count = (name: string) => {
    w.chainCalls.push(name)
  }
  const refused = (code: RelayRefusalCode) => ({ kind: 'refused' as const, code, ...(w.relayDetail === undefined ? {} : { detail: w.relayDetail }) })
  const beforeSend = (): ReturnType<typeof refused> | undefined => {
    w.relayCalls.push('simulate')
    if (w.simulateFails === true) return refused('simulation_failed')
    if (w.dailyCapReached === true) return refused('daily_cap')
    return undefined
  }
  return {
    chainId: w.chainId,
    vault: w.vault,
    rules: w.chainId === BNB ? { regions: BNB_REGIONS, declarationHash: BNB_DECLARATION } : { regions: BASE_REGIONS, declarationHash: BASE_DECLARATION },
    approverAccount: {
      address: approver.address,
      signTypedData: (async (args: Parameters<typeof approver.signTypedData>[0]) => {
        w.signed += 1
        return approver.signTypedData(args)
      }) as typeof approver.signTypedData,
    },
    reads: {
      chainId: async () => {
        count('chainId')
        return w.chainId
      },
      latestBlock: async () => {
        count('latestBlock')
        return { number: LATEST, timestamp: w.chainNow }
      },
      blockNumber: async () => {
        count('blockNumber')
        return LATEST
      },
      readGift: async (_, giftId) => {
        count('readGift')
        return giftId === GIFT_ID ? w.gift : { ...w.gift, amountPerSlot: 0n, slots: 0, state: 'None' }
      },
      approverState: async () => {
        count('approverState')
        return { approver: approver.address, epoch: w.epoch, stopped: w.stopped }
      },
      hasClaimed: async (_, __, recipient) => {
        count('hasClaimed')
        return w.claimedBy.has(recipient.toLowerCase())
      },
      refusesRecipient: async () => {
        count('refusesRecipient')
        return false
      },
      holderGate: async (gift, recipient) => {
        count('holderGate')
        if (gift.gateToken === '0x0000000000000000000000000000000000000000') return 'no_gate'
        return w.holders?.has(recipient.toLowerCase()) === true ? 'holder' : 'not_a_holder'
      },
      tokenRulesAllow: async () => {
        count('tokenRulesAllow')
        return true
      },
      reserve: async () => {
        count('reserve')
        return { balance: 5_000_000n, owed: 5_000_000n }
      },
    },
    tokenWatch: {
      checkToken: async () => {
        count('checkToken')
        return w.watch
      },
    },
    valueAtCreation: async (gift) => {
      count('valueAtCreation')
      return w.value ?? { kind: 'priced', perSlotUsd8: w.usd8PerSlot, totalUsd8: w.usd8PerSlot * BigInt(gift.slots) }
    },
    slots: w.store,
    walletProof: {
      issueWalletChallenge: async (c, chainNow) => {
        w.store.calls.push('challenge')
        if (w.failChallenge === true) return 'store_unavailable'
        const nonce = toHex(randomBytes(32))
        const expiresAt = chainNow + 300n
        w.challenges.set(nonce, { wallet: c.wallet, identity: c.identityHash.toLowerCase(), expiresAt, chainId: c.chainId, vault: c.vault, giftId: c.giftId })
        return proofTypedData(c.chainId, c.vault, c.giftId, c.wallet, nonce, expiresAt)
      },
      checkWalletProof: async (p, chainNow) => {
        w.store.calls.push('take')
        const stored = w.challenges.get(p.nonce)
        w.challenges.delete(p.nonce)
        if (stored === undefined || stored.chainId !== p.chainId || stored.vault !== p.vault || stored.giftId !== p.giftId) return 'unknown_or_used'
        if (stored.identity !== p.identityHash.toLowerCase()) return 'wrong_identity'
        if (stored.wallet !== p.wallet || stored.expiresAt !== p.expiresAt) return 'unknown_or_used'
        if (chainNow > stored.expiresAt) return 'expired'
        const typed = proofTypedData(p.chainId, p.vault, p.giftId, stored.wallet, p.nonce, stored.expiresAt)
        return (await verifyTypedData({ ...typed, address: stored.wallet, signature: p.signature })) ? 'ok' : 'bad_signature'
      },
    },
    relayer: {
      withRelayerLock: async (fn, options) => {
        const giveUpAt = Date.now() + (options?.waitMs ?? 0)
        while (w.relayerLock !== undefined) {
          if (Date.now() + 250 > giveUpAt) return { ran: false, reason: 'busy' }
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        w.relayerLock = 'ours'
        try {
          const lock = { stillHeld: async () => w.relayerLock === 'ours', release: async () => true }
          return { ran: true, value: await fn(lock), lost: false }
        } finally {
          w.relayerLock = undefined
        }
      },
      relayClaim: async (_, claim) => {
        const stop = beforeSend()
        if (stop !== undefined) return stop
        w.relayCalls.push('send')
        w.sent.push(claim)
        w.approvalsSeenAtSend.push(w.store.approvalList(ME).length)
        if (w.receiptFails === true) return refused('timeout')
        w.claimedBy.add(claim.recipient.toLowerCase())
        const claimed = w.gift.claimed + 1
        w.gift = { ...w.gift, claimed, state: claimed >= w.gift.slots ? 'Claimed' : 'Open' }
        return { kind: 'sent', hash: TX_HASH, blockNumber: w.nodeBehindClaim === true ? LATEST + 1n : LATEST, claimed: { amount: w.gift.amountPerSlot } }
      },
      relayDecline: async (_, decline) => {
        const stop = beforeSend()
        if (stop !== undefined) return stop
        w.relayCalls.push('send')
        w.sent.push(decline)
        w.gift = { ...w.gift, state: 'Declined' }
        return { kind: 'sent', hash: TX_HASH, blockNumber: LATEST }
      },
      refusedBeforeSend: (code) => typeof code === 'string' && REFUSED_BEFORE_SEND.has(code),
    },
    ...(w.chainId === BASE
      ? {
          countryStamp: async () => {
            count('countryStamp')
            return w.stamp ?? { allowed: true }
          },
        }
      : {}),
  }
}

function proofTypedData(chainId: number, vault: Address, giftId: bigint, wallet: Address, nonce: Hex, expiresAt: bigint): WalletProofTypedData {
  return {
    domain: { name: 'Moi wallet proof', version: '1', chainId, verifyingContract: vault },
    types: walletProofTypes,
    primaryType: 'WalletProof',
    message: { giftId, wallet, nonce, expiresAt },
  }
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const RAW_COUNTRY = /^[A-Za-z]{2}$/
const RAW_REGION = /^[A-Za-z0-9]{1,3}$/

/** The shared services, every call counted. Client addresses are IPv4 only here. */
export function sharedOf(w: World): SharedServices {
  const counts = new Map<string, number>()
  const limit = (kind: LimitKind, key: string): 'ok' | 'limited' | 'store_unavailable' => {
    w.limits.push(`${kind} ${key}`)
    if (w.failingLimit === kind) return 'store_unavailable'
    const used = (counts.get(`${kind} ${key}`) ?? 0) + 1
    counts.set(`${kind} ${key}`, used)
    const ceiling = w.ceilings?.[kind]
    return w.blockedLimit !== kind && (ceiling === undefined || used <= ceiling) ? 'ok' : 'limited'
  }
  return {
    identityHashKey: hashKey,
    signIn: {
      tokenLooksValid: (token: unknown): token is string =>
        typeof token === 'string' && token.length >= 64 && token.length <= 4_096 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token),
      checkSignIn: async (token): Promise<SignInResult> => {
        w.signInCalls += 1
        const user = w.users[token]
        if (user === undefined) return { kind: 'refuse', reason: 'invalid_token' }
        if (user === 'linked') return { kind: 'refuse', reason: 'linked_account' }
        return { kind: 'ok', provider: 'email', ...user }
      },
    },
    limits: {
      checkLimits: async (k, options) => {
        const checks: Array<[LimitKind, string]> = options?.clientCounted === true ? [] : [['client', `ip:${k.clientKey}`]]
        if (k.aggregateKey !== undefined) checks.push([k.aggregateKey.endsWith('/24') ? 'clientIpv4Aggregate' : 'clientAggregate', `net:${k.aggregateKey}`])
        if (k.identityHash !== undefined) checks.push(['identity', `id:${k.identityHash.toLowerCase()}`])
        if (k.giftKey !== undefined) checks.push(['gift', `gift:${k.giftKey}`])
        for (const [kind, key] of checks) {
          await Promise.resolve()
          const answer = limit(kind, key)
          if (answer !== 'ok') return answer
        }
        return 'ok'
      },
    },
    clientAddress: (ip, options) => {
      const m = IPV4.exec(ip)
      if (m === null) throw new TypeError('Not an IP address.')
      return options?.ipv4Aggregate === true ? { address: ip, aggregate: `${m[1]}.${m[2]}.${m[3]}.0/24` } : { address: ip }
    },
    platformCountry: (headers) => {
      const code = (value: string | null, raw: RegExp) => (value !== null && raw.test(value) ? value.toUpperCase() : null)
      return { country: code(headers.get('x-vercel-ip-country'), RAW_COUNTRY), region: code(headers.get('x-vercel-ip-country-region'), RAW_REGION) }
    },
    failureKind: (error) => (error instanceof Error ? error.constructor.name : 'unknown'),
  }
}
