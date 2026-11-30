// Not covered here: the Lua scripts themselves (the fake store below runs a copy of each in TypeScript; the live
// run of `npm run prove:count` runs the real ones on Upstash), the live endpoints and their measured limits, the
// viem wiring in proofDeps (the reserve and tally multicalls included), and the two routes. These tests hold the
// scan, the count, the tally against the vault's own gifts, the cursor reset and the details read to their rules.
// Each fake vault's gifts hold the claims its own logs show unless a test says otherwise.
import { encodeAbiParameters, encodeEventTopics, getAbiItem, getAddress, numberToHex, zeroAddress, type AbiEvent, type Address, type Hash, type Hex } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { giftVaultAbi as baseVaultAbi } from '@moi/base/abi/giftVault'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { SCRIPTS, type Store, type StoreRedis } from '@moi/base/store'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { giftVaultAbi as bnbVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import historyFile from '../../../chains/bnb/deployments/claims-history.json' with { type: 'json' }
import teamFile from '../../../chains/team-wallets.json' with { type: 'json' }
import { vaultOn } from '../src/lib/vaults.ts'
import {
  MAX_CLAIM_ROWS,
  PROOF_SCRIPTS,
  ProofUnavailable,
  ReplyTooLarge,
  TEAM_WALLETS,
  parseClaimsHistory,
  parseTeamWallets,
  readProofCount,
  readProofDetails,
  readRecentClaims,
  readScanCursor,
  resetScanCursor,
  type ClaimTally,
  type DetailsDeps,
  type ProofChain,
  type ProofDeps,
  type ReserveReader,
} from '../src/server/proofCount.ts'

// The marker throws outside a React server build; vitest hoists this above the imports.
vi.mock('server-only', () => ({}))

const at = (byte: string) => getAddress(`0x${byte.repeat(20)}`)
const BASE_VAULT = at('ba')
const BNB_VAULT = at('bb')
const BASE_ESCROW_VAULT = at('e8')
const BNB_ESCROW_VAULT = at('e5')
const OTHER_CONTRACT = at('0c')
const TEAM = at('7e')
const TEAM_SENDER = at('7f')
const OUTSIDER = at('5e')
const ALICE = at('a1')
const BOB = at('b0')
const baseEvent = getAbiItem({ abi: baseVaultAbi, name: 'GiftClaimed' }) as AbiEvent
const bnbEvent = getAbiItem({ abi: bnbVaultAbi, name: 'GiftClaimed' }) as AbiEvent
const b20Event = getAbiItem({ abi: b20GiftVaultAbi, name: 'GiftClaimed' }) as AbiEvent
const bStockEvent = getAbiItem({ abi: bStockGiftVaultAbi, name: 'GiftClaimed' }) as AbiEvent

class FakeRedis {
  strings = new Map<string, { value: string; until?: number }>()
  sets = new Map<string, Set<string>>()
  zsets = new Map<string, Map<string, number>>()
  hashes = new Map<string, Map<string, string>>()
  down = false

  private alive(): void {
    if (this.down) throw new Error('store down')
  }

  private setOf(key: string): Set<string> {
    if (!this.sets.has(key)) this.sets.set(key, new Set())
    return this.sets.get(key) as Set<string>
  }

  private read(key: string): string | null {
    const entry = this.strings.get(key)
    return entry === undefined || (entry.until !== undefined && entry.until <= Date.now()) ? null : entry.value
  }

  async get(key: string): Promise<string | null> {
    this.alive()
    return this.read(key)
  }

  async set(key: string, value: string, options?: { nx?: boolean; px?: number }): Promise<'OK' | null> {
    this.alive()
    if (options?.nx === true && this.read(key) !== null) return null
    this.strings.set(key, { value, ...(options?.px === undefined ? {} : { until: Date.now() + options.px }) })
    return 'OK'
  }

  async evalsha(): Promise<never> {
    throw new Error('not used')
  }

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    this.alive()
    if (script === SCRIPTS.unlock) {
      if (this.read(keys[0] as string) !== args[0]) return 0
      this.strings.delete(keys[0] as string)
      return 1
    }
    if (script === SCRIPTS.cursor) {
      const current = this.read(keys[0] as string)
      if (current === null || BigInt(args[0] as string) > BigInt(current)) this.strings.set(keys[0] as string, { value: args[0] as string })
      return this.read(keys[0] as string)
    }
    if (script === PROOF_SCRIPTS.store) {
      for (let i = 0; i < args.length; i += 6) {
        const [member, block, recipient, giftId, sender, index] = args.slice(i, i + 6) as string[]
        const claims = this.zsets.get(keys[0] as string) ?? new Map<string, number>()
        claims.set(member as string, Number(block))
        this.zsets.set(keys[0] as string, claims)
        this.setOf(keys[1] as string).add(recipient as string)
        this.setOf(keys[2] as string).add(recipient as string)
        const senders = this.hashes.get(keys[3] as string) ?? new Map<string, string>()
        senders.set(giftId as string, sender as string)
        this.hashes.set(keys[3] as string, senders)
        this.setOf(keys[Number(index) - 1] as string).add(recipient as string)
      }
      return 'stored'
    }
    if (script === PROOF_SCRIPTS.senders) return args.map((id) => this.hashes.get(keys[0] as string)?.get(id) ?? null)
    if (script === PROOF_SCRIPTS.recent) {
      const claims = [...(this.zsets.get(keys[0] as string) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1])
      return claims.slice(0, Number(args[0])).flatMap(([member, score]) => [member, String(score)])
    }
    if (script === PROOF_SCRIPTS.claims) {
      const claims = [...(this.zsets.get(keys[0] as string) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1])
      return [claims.length, ...claims.slice(0, Number(args[0])).flatMap(([member, score]) => [member, String(score)])]
    }
    if (script === PROOF_SCRIPTS.counted) return this.zsets.get(keys[0] as string)?.size ?? 0
    if (script === PROOF_SCRIPTS.answer) {
      const chains = Number(args[0])
      const size = Number(args[1])
      const team = new Set(args.slice(2, 2 + size))
      const outside = (key: string) => [...this.setOf(key)].filter((member) => !team.has(member)).length
      const out: unknown[] = [outside(keys[0] as string)]
      const everyFromTeam = new Set<string>()
      for (let c = 0; c < chains; c += 1) {
        const first = c * (4 + size) + 1
        const latest = args[2 + size + c] as string
        const seenKey = keys[first + 1] as string
        const seen = this.read(seenKey)
        if (latest !== '' && (seen === null || BigInt(latest) > BigInt(seen))) this.strings.set(seenKey, { value: latest })
        const fromTeam = new Set<string>()
        for (let t = 1; t <= size; t += 1) {
          for (const person of this.setOf(keys[first + 3 + t] as string)) {
            if (team.has(person)) continue
            fromTeam.add(person)
            everyFromTeam.add(person)
          }
        }
        out.push(this.read(keys[first] as string) ?? '', this.read(seenKey) ?? '', this.zsets.get(keys[first + 2] as string)?.size ?? 0, outside(keys[first + 3] as string), fromTeam.size)
      }
      out.push(everyFromTeam.size)
      return out
    }
    throw new Error('unknown script')
  }
}

type RawLog = { address: Address; topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hash }

function claimLog(chain: 'base' | 'bnb', o: { giftId: bigint; recipient: Address; block: bigint; tx: string; from?: Address }): RawLog {
  const event = chain === 'base' ? baseEvent : bnbEvent
  const topics = encodeEventTopics({ abi: [event], eventName: 'GiftClaimed', args: { giftId: o.giftId, recipient: o.recipient } }) as Hex[]
  const data =
    chain === 'base'
      ? encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }], [OTHER_CONTRACT, 5n, 1])
      : encodeAbiParameters([{ type: 'uint256' }], [5n])
  return {
    address: o.from ?? (chain === 'base' ? BASE_VAULT : BNB_VAULT),
    topics,
    data,
    blockNumber: numberToHex(o.block),
    transactionHash: `0x${o.tx.padStart(64, '0')}` as Hash,
  }
}

// A GiftClaimed log of a version 3 vault, both halves encoded from that vault's own event, so a field the event
// gains or reorders breaks the test rather than the count.
function escrowClaimLog(event: AbiEvent, vault: Address, o: { giftId: bigint; recipient: Address; block: bigint; tx: string }): RawLog {
  const topics = encodeEventTopics({ abi: [event], eventName: 'GiftClaimed', args: { giftId: o.giftId, recipient: o.recipient } }) as Hex[]
  const data = encodeAbiParameters(
    event.inputs.filter((input) => input.indexed !== true),
    [OTHER_CONTRACT, 5n, 1],
  )
  return { address: vault, topics, data, blockNumber: numberToHex(o.block), transactionHash: `0x${o.tx.padStart(64, '0')}` as Hash }
}

type FakeChain = {
  latest: bigint
  logs: RawLog[]
  senders: Map<bigint, Address>
  requests: Array<[bigint, bigint]>
  giftReads: bigint[]
  down: boolean
  failWhen?: (from: bigint, to: bigint) => boolean
  tooLargeWhen?: (from: bigint, to: bigint) => boolean
  msPerChunk: number
  /** The claims the vault's gifts really hold, when they differ from what its logs show. */
  held?: Array<{ giftId: bigint; block: bigint }>
  /** The blocks the vault's tally was read at. */
  tallyAt: bigint[]
  tallyDown: boolean
}

const clock = { t: 0 }

function fakeChain(latest: bigint): FakeChain {
  return { latest, logs: [], senders: new Map(), requests: [], giftReads: [], down: false, msPerChunk: 0, tallyAt: [], tallyDown: false }
}

// The vault's own gifts at a block: every gift its logs or `held` name exists, and each holds the claims `held`
// gives it, else the claims its logs from this vault show. Answers both shapes, a first-vault state and a claimed
// field, so one fake serves every vault.
function tallyOf(fake: FakeChain, vault: Address, kind: ClaimTally['kind']): ClaimTally {
  const logged = (block: bigint) =>
    fake.logs.filter((log) => log.address === vault && BigInt(log.blockNumber) <= block).map((log) => ({ giftId: BigInt(log.topics[1] as Hex), block: BigInt(log.blockNumber) }))
  const heldAt = (block: bigint) => (fake.held ?? logged(block)).filter((claim) => claim.block <= block)
  return {
    kind,
    nextGiftId: async (block) => {
      fake.tallyAt.push(block)
      if (fake.tallyDown) throw new Error('tally down')
      return [...logged(block), ...heldAt(block)].reduce((next, claim) => (claim.giftId >= next ? claim.giftId + 1n : next), 1n)
    },
    gifts: async (giftIds, block) =>
      giftIds.map((giftId) => {
        const claimed = heldAt(block).filter((claim) => claim.giftId === giftId).length
        return { state: claimed > 0 ? 2 : 1, claimed }
      }),
  }
}

function readerOf(fake: FakeChain, chainId: number, maxRange: bigint): ProofChain['reader'] {
  return {
    chainId: async () => chainId,
    latestBlock: async () => {
      if (fake.down) throw new Error('chain down')
      return fake.latest
    },
    // Ignores the address asked for on purpose, as a misbehaving endpoint might.
    logs: async ({ topic, fromBlock, toBlock }) => {
      fake.requests.push([fromBlock, toBlock])
      clock.t += fake.msPerChunk
      if (toBlock - fromBlock + 1n > maxRange) throw new Error('wider than the endpoint allows')
      if (fake.tooLargeWhen?.(fromBlock, toBlock) === true) throw new ReplyTooLarge()
      if (fake.failWhen?.(fromBlock, toBlock) === true) throw new Error('chunk failed')
      return fake.logs.filter((log) => BigInt(log.blockNumber) >= fromBlock && BigInt(log.blockNumber) <= toBlock && log.topics[0] === topic)
    },
    gifts: async (giftIds) => {
      fake.giftReads.push(...giftIds)
      return giftIds.map((giftId) => ({ sender: fake.senders.get(giftId) ?? OUTSIDER }))
    },
  }
}

function baseChain(fake: FakeChain, extra: Partial<ProofChain> = {}): ProofChain {
  const tally = tallyOf(fake, extra.vault ?? BASE_VAULT, 'claimed')
  return { chainId: 8453, chain: 'Base', vault: BASE_VAULT, deployBlock: 1_000n, confirmations: 10n, maxRange: 100n, claimEvent: baseEvent, reader: readerOf(fake, 8453, 100n), tally, ...extra }
}

// The first BNB vault, whose single-slot gifts say by their state whether they were claimed.
function bnbChain(fake: FakeChain, extra: Partial<ProofChain> = {}): ProofChain {
  const tally = tallyOf(fake, extra.vault ?? BNB_VAULT, 'state')
  return { chainId: 56, chain: 'BNB Chain', vault: BNB_VAULT, deployBlock: 1_000n, confirmations: 15n, maxRange: 100n, claimEvent: bnbEvent, reader: readerOf(fake, 56, 100n), tally, ...extra }
}

let redis: FakeRedis
let store: Store

function deps(chains: ProofChain[], extra: Partial<ProofDeps> = {}): ProofDeps {
  return { store, chains, team: [TEAM, TEAM_SENDER], budgetMs: 5_000, now: () => clock.t, ...extra }
}

beforeEach(() => {
  redis = new FakeRedis()
  store = { redis: redis as unknown as StoreRedis, prefix: 'moi:test:' }
  clock.t = 0
})

describe('readProofCount', () => {
  it('scans in chunks no wider than the measured range, and the next call resumes from the stored cursor', async () => {
    const fake = fakeChain(1_500n)
    fake.msPerChunk = 2_000
    fake.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_050n, tx: 'a1' }), claimLog('base', { giftId: 2n, recipient: BOB, block: 1_450n, tx: 'b2' }))
    const first = await readProofCount(deps([baseChain(fake)]))
    expect(fake.requests).toEqual([[1_000n, 1_099n], [1_100n, 1_199n], [1_200n, 1_299n]])
    expect(first.chains[0]).toMatchObject({ scannedTo: '1299', claims: 1, people: 1, complete: false, reason: 'catching_up' })

    fake.requests.length = 0
    const second = await readProofCount(deps([baseChain(fake)]))
    expect(fake.requests).toEqual([[1_300n, 1_399n], [1_400n, 1_490n]])
    expect(second.chains[0]).toMatchObject({ scannedTo: '1490', latest: '1500', claims: 2, people: 2, complete: true })
    expect(second.chains[0]?.reason).toBeUndefined()
  })

  it('reports a scan the time budget cut short as incomplete, never as done', async () => {
    const fake = fakeChain(100_000n)
    fake.msPerChunk = 6_000
    const count = await readProofCount(deps([baseChain(fake)]))
    expect(fake.requests).toHaveLength(1)
    expect(count.chains[0]).toMatchObject({ complete: false, reason: 'catching_up', scannedTo: '1099', latest: '100000' })
  })

  it('leaves the cursor where it was when a chunk fails or holds a log that does not parse', async () => {
    const fake = fakeChain(1_400n)
    fake.failWhen = (from) => from === 1_100n
    const first = await readProofCount(deps([baseChain(fake)]))
    expect(first.chains[0]).toMatchObject({ scannedTo: '1099', complete: false, reason: 'chain_unavailable' })

    fake.failWhen = undefined
    const broken = claimLog('base', { giftId: 3n, recipient: ALICE, block: 1_150n, tx: 'c3' })
    fake.logs.push({ ...broken, data: broken.data.slice(0, 66) as Hex })
    fake.requests.length = 0
    const second = await readProofCount(deps([baseChain(fake)]))
    expect(fake.requests[0]).toEqual([1_100n, 1_199n])
    expect(second.chains[0]).toMatchObject({ scannedTo: '1099', claims: 0, complete: false, reason: 'chain_unavailable' })
  })

  it('drops a log from any address but the vault, even when the endpoint returns it', async () => {
    const fake = fakeChain(1_200n)
    fake.logs.push(
      claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1', from: OTHER_CONTRACT }),
      claimLog('base', { giftId: 2n, recipient: BOB, block: 1_020n, tx: 'b2' }),
    )
    const count = await readProofCount(deps([baseChain(fake)]))
    expect(count.chains[0]).toMatchObject({ claims: 1, people: 1, complete: true })
    expect(await readRecentClaims(store, baseChain(fake), 5)).toEqual([{ giftId: 2n, recipient: BOB, txHash: `0x${'b2'.padStart(64, '0')}`, block: 1_020n }])
  })

  it('leaves team wallets out of the people, with both sides checksummed before they are compared', async () => {
    const fake = fakeChain(1_200n)
    fake.logs.push(claimLog('base', { giftId: 1n, recipient: TEAM, block: 1_010n, tx: 'a1' }), claimLog('base', { giftId: 2n, recipient: ALICE, block: 1_011n, tx: 'a2' }))
    const count = await readProofCount(deps([baseChain(fake)], { team: [TEAM.toLowerCase() as Address] }))
    expect(count.chains[0]).toMatchObject({ claims: 2, people: 1 })
    expect(count).toMatchObject({ people: 1, teamWallets: 1 })
  })

  it('counts a recipient once across two claims and across chains', async () => {
    const base = fakeChain(1_200n)
    const bnb = fakeChain(1_200n)
    base.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }), claimLog('base', { giftId: 2n, recipient: ALICE, block: 1_020n, tx: 'a2' }))
    bnb.logs.push(claimLog('bnb', { giftId: 5n, recipient: ALICE, block: 1_030n, tx: 'a5' }))
    const count = await readProofCount(deps([bnbChain(bnb), baseChain(base)]))
    expect(count.chains.map((chain) => [chain.chain, chain.claims, chain.people])).toEqual([['BNB Chain', 1, 1], ['Base', 2, 1]])
    expect(count.people).toBe(1)
  })

  it('counts people who received a gift a team wallet sent on their own line, reading each sender once', async () => {
    const fake = fakeChain(1_200n)
    fake.senders.set(1n, TEAM_SENDER)
    fake.logs.push(
      claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }),
      claimLog('base', { giftId: 1n, recipient: TEAM, block: 1_011n, tx: 'a2' }),
      claimLog('base', { giftId: 2n, recipient: BOB, block: 1_012n, tx: 'b2' }),
    )
    const first = await readProofCount(deps([baseChain(fake)]))
    expect(first.chains[0]).toMatchObject({ claims: 3, people: 2, peopleFromTeamGifts: 1 })

    fake.latest = 1_300n
    fake.logs.push(claimLog('base', { giftId: 1n, recipient: BOB, block: 1_250n, tx: 'b3' }))
    const second = await readProofCount(deps([baseChain(fake)]))
    expect(second.chains[0]).toMatchObject({ claims: 4, people: 2, peopleFromTeamGifts: 2 })
    expect(fake.giftReads).toEqual([1n, 2n])
  })

  it('keeps a failing chain at its last stored numbers, incomplete, while the other chain answers', async () => {
    const base = fakeChain(1_200n)
    const bnb = fakeChain(1_200n)
    base.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }))
    bnb.logs.push(claimLog('bnb', { giftId: 1n, recipient: BOB, block: 1_010n, tx: 'b1' }))
    await readProofCount(deps([bnbChain(bnb), baseChain(base)]))

    base.down = true
    bnb.latest = 1_300n
    const count = await readProofCount(deps([bnbChain(bnb), baseChain(base)]))
    expect(count.chains[0]).toMatchObject({ chain: 'BNB Chain', people: 1, complete: true, scannedTo: '1285' })
    expect(count.chains[1]).toMatchObject({ chain: 'Base', people: 1, claims: 1, scannedTo: '1190', latest: '1200', complete: false, reason: 'chain_unavailable' })
    expect(count.people).toBe(2)
  })

  it('refuses a second scanner while another holds the chain lock', async () => {
    const fake = fakeChain(1_200n)
    await redis.set(`moi:test:lock:proof:8453:${BASE_VAULT.toLowerCase()}`, 'another-scanner', { nx: true, px: 60_000 })
    const count = await readProofCount(deps([baseChain(fake)]))
    expect(fake.requests).toEqual([])
    expect(count.chains[0]).toMatchObject({ complete: false, reason: 'busy', scannedTo: '999' })
  })

  it('two vaults on one chain id scan under their own locks', async () => {
    const first = fakeChain(1_200n)
    const escrow = fakeChain(1_200n)
    escrow.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'e1', from: BASE_ESCROW_VAULT }))
    await redis.set(`moi:test:lock:proof:8453:${BASE_VAULT.toLowerCase()}`, 'another-scanner', { nx: true, px: 60_000 })
    const count = await readProofCount(deps([baseChain(first), baseChain(escrow, { vault: BASE_ESCROW_VAULT })]))
    expect(first.requests).toEqual([])
    expect(count.chains[0]).toMatchObject({ chainId: 8453, vault: BASE_VAULT, complete: false, reason: 'busy', scannedTo: '999' })
    expect(escrow.requests).toEqual([[1_000n, 1_099n], [1_100n, 1_190n]])
    expect(count.chains[1]).toMatchObject({ chainId: 8453, vault: BASE_ESCROW_VAULT, claims: 1, people: 1, scannedTo: '1190', complete: true })
    expect(count.chains[1]?.reason).toBeUndefined()
  })

  it('two vaults on one chain keep their own cursors and claims', async () => {
    const first = fakeChain(1_200n)
    const escrow = fakeChain(1_200n)
    first.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }))
    escrow.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_150n, tx: 'e1', from: BASE_ESCROW_VAULT }))
    escrow.failWhen = () => true
    const chains = () => [baseChain(first), baseChain(escrow, { vault: BASE_ESCROW_VAULT, deployBlock: 1_100n })]
    const stalled = await readProofCount(deps(chains()))
    expect(stalled.chains.map((chain) => [chain.vault, chain.scannedTo, chain.claims, chain.complete])).toEqual([
      [BASE_VAULT, '1190', 1, true],
      [BASE_ESCROW_VAULT, '1099', 0, false],
    ])

    escrow.failWhen = undefined
    first.requests.length = 0
    escrow.requests.length = 0
    first.latest = 1_300n
    escrow.latest = 1_300n
    const count = await readProofCount(deps(chains()))
    expect(first.requests).toEqual([[1_191n, 1_290n]])
    expect(escrow.requests).toEqual([[1_100n, 1_199n], [1_200n, 1_290n]])
    expect(count.chains.map((chain) => [chain.chainId, chain.vault, chain.people, chain.claims, chain.scannedTo])).toEqual([
      [8453, BASE_VAULT, 1, 1, '1290'],
      [8453, BASE_ESCROW_VAULT, 1, 1, '1290'],
    ])
    expect(count.people).toBe(1)
  })

  it('a person reached by team gifts in two vaults counts once in the overall team figure', async () => {
    const first = fakeChain(1_200n)
    const escrow = fakeChain(1_200n)
    first.senders.set(1n, TEAM_SENDER)
    escrow.senders.set(4n, TEAM_SENDER)
    first.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }))
    escrow.logs.push(claimLog('base', { giftId: 4n, recipient: ALICE, block: 1_020n, tx: 'e4', from: BASE_ESCROW_VAULT }))
    const count = await readProofCount(deps([baseChain(first), baseChain(escrow, { vault: BASE_ESCROW_VAULT })]))
    expect(count.chains.map((chain) => [chain.vault, chain.people, chain.peopleFromTeamGifts])).toEqual([
      [BASE_VAULT, 1, 1],
      [BASE_ESCROW_VAULT, 1, 1],
    ])
    expect(count).toMatchObject({ people: 1, peopleFromTeamGifts: 1 })
  })

  it('the overall team figure never exceeds people', async () => {
    const first = fakeChain(1_200n)
    const escrow = fakeChain(1_200n)
    first.senders.set(1n, TEAM_SENDER)
    first.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }))
    escrow.logs.push(claimLog('base', { giftId: 1n, recipient: BOB, block: 1_020n, tx: 'b1', from: BASE_ESCROW_VAULT }))
    const chains = () => [baseChain(first), baseChain(escrow, { vault: BASE_ESCROW_VAULT })]
    const count = await readProofCount(deps(chains()))
    expect(count.chains.map((chain) => chain.peopleFromTeamGifts)).toEqual([1, 0])
    expect(count).toMatchObject({ people: 2, peopleFromTeamGifts: 1 })

    // A store that answers a team figure above people is out of shape, so the call refuses rather than show it.
    const answer = redis.eval.bind(redis)
    redis.eval = async (script, keys, args) => {
      const reply = await answer(script, keys, args)
      if (script === PROOF_SCRIPTS.answer && Array.isArray(reply)) reply[reply.length - 1] = 3
      return reply
    }
    await expect(readProofCount(deps(chains()))).rejects.toMatchObject({ code: 'store_unavailable' })
  })

  it('a new vault claim decodes on both chains', async () => {
    const base = fakeChain(1_200n)
    const bnb = fakeChain(1_200n)
    base.logs.push(escrowClaimLog(b20Event, BASE_ESCROW_VAULT, { giftId: 7n, recipient: ALICE, block: 1_010n, tx: 'e7' }))
    bnb.logs.push(escrowClaimLog(bStockEvent, BNB_ESCROW_VAULT, { giftId: 9n, recipient: BOB, block: 1_020n, tx: 'f9' }))
    const chains = [bnbChain(bnb, { vault: BNB_ESCROW_VAULT, claimEvent: bStockEvent }), baseChain(base, { vault: BASE_ESCROW_VAULT, claimEvent: b20Event })]
    const count = await readProofCount(deps(chains))
    expect(count.chains.map((chain) => [chain.chain, chain.claims, chain.people, chain.complete])).toEqual([['BNB Chain', 1, 1, true], ['Base', 1, 1, true]])
    expect(await readRecentClaims(store, chains[0] as ProofChain, 5)).toEqual([{ giftId: 9n, recipient: BOB, txHash: txOf('f9'), block: 1_020n }])
    expect(await readRecentClaims(store, chains[1] as ProofChain, 5)).toEqual([{ giftId: 7n, recipient: ALICE, txHash: txOf('e7'), block: 1_010n }])
    expect(count.people).toBe(2)
  })

  it('splits a chunk in half while the endpoint says its reply is too large', async () => {
    const fake = fakeChain(1_110n)
    fake.tooLargeWhen = (from, to) => to - from + 1n > 25n
    fake.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_040n, tx: 'a1' }))
    const count = await readProofCount(deps([baseChain(fake)]))
    expect(fake.requests.slice(0, 4)).toEqual([[1_000n, 1_099n], [1_000n, 1_049n], [1_000n, 1_024n], [1_025n, 1_049n]])
    expect(count.chains[0]).toMatchObject({ scannedTo: '1100', claims: 1, complete: true })
  })

  it('starts BNB from its claims history, then scans live from the block after it', async () => {
    const fake = fakeChain(2_100n)
    fake.senders.set(1n, TEAM_SENDER)
    const history = {
      throughGiftId: 2n,
      scannedThroughBlock: 2_000n,
      claims: [
        { giftId: 1n, recipient: ALICE, txHash: `0x${'1'.repeat(64)}` as Hash, block: 1_100n },
        { giftId: 2n, recipient: BOB, txHash: `0x${'2'.repeat(64)}` as Hash, block: 1_200n },
      ],
    }
    fake.logs.push(claimLog('bnb', { giftId: 3n, recipient: OUTSIDER, block: 2_050n, tx: 'c3' }))
    fake.held = [...history.claims, { giftId: 3n, block: 2_050n }]
    const count = await readProofCount(deps([bnbChain(fake, { history })]))
    expect(fake.requests).toEqual([[2_001n, 2_085n]])
    expect(count.chains[0]).toMatchObject({ claims: 3, vaultClaims: 3, people: 3, peopleFromTeamGifts: 1, scannedTo: '2085', complete: true })
  })

  it('bridges the history to the logs window only when no gift was made after it', async () => {
    const history = { throughGiftId: 1n, scannedThroughBlock: 2_000n, claims: [{ giftId: 1n, recipient: ALICE, txHash: `0x${'1'.repeat(64)}` as Hash, block: 1_100n }] }
    const archive = (next: bigint) => ({ chainId: async () => 56, nextGiftId: async () => next })

    const bridged = fakeChain(10_000n)
    bridged.held = [...history.claims]
    const ok = await readProofCount(deps([bnbChain(bridged, { history, logsWindow: 1_000n, archive: archive(2n) })]))
    expect(bridged.requests[0]).toEqual([9_000n, 9_099n])
    expect(ok.chains[0]).toMatchObject({ claims: 1, scannedTo: '9985', complete: true })

    redis = new FakeRedis()
    store = { redis: redis as unknown as StoreRedis, prefix: 'moi:test:' }
    const gap = fakeChain(10_000n)
    const refused = await readProofCount(deps([bnbChain(gap, { history, logsWindow: 1_000n, archive: archive(3n) })]))
    expect(gap.requests).toEqual([])
    expect(refused.chains[0]).toMatchObject({ claims: 1, scannedTo: '2000', complete: false, reason: 'history_gap' })

    const behind = fakeChain(2_100n)
    await readProofCount(deps([bnbChain(behind, { history, logsWindow: 1_000n, archive: archive(2n) })]))
    behind.latest = 50_000n
    const late = await readProofCount(deps([bnbChain(behind, { history, logsWindow: 1_000n, archive: archive(2n) })]))
    expect(late.chains[0]).toMatchObject({ scannedTo: '2085', complete: false, reason: 'behind_window' })
  })

  it('counts a live claim only when the official node holds it in a successful receipt', async () => {
    const fake = fakeChain(1_200n)
    const real = claimLog('bnb', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' })
    const forged = claimLog('bnb', { giftId: 2n, recipient: BOB, block: 1_020n, tx: 'b2' })
    fake.logs.push(real, forged)
    const receipts = new Map<string, unknown>([
      [real.transactionHash, { status: '0x1', blockNumber: real.blockNumber, logs: [real] }],
      [forged.transactionHash, { status: '0x1', blockNumber: forged.blockNumber, logs: [claimLog('bnb', { giftId: 2n, recipient: OUTSIDER, block: 1_020n, tx: 'b2' })] }],
    ])
    // On the chain, gift 2 went to OUTSIDER: the logs endpoint changed its recipient.
    fake.held = [{ giftId: 1n, block: 1_010n }, { giftId: 2n, block: 1_020n }]
    const lines: unknown[] = []
    const confirm = { chainId: async () => 56, receipt: async (hash: Hash) => receipts.get(hash) ?? null }
    const count = await readProofCount(deps([bnbChain(fake, { confirm })], { log: (line) => lines.push(line) }))
    // The forged claim is never counted, and the real one it hid leaves the line short of what the vault holds.
    expect(count.chains[0]).toMatchObject({ claims: 1, people: 1, vaultClaims: 2, complete: false, reason: 'history_gap' })
    expect(lines).toContainEqual({ event: 'proof_claim_unconfirmed', chainId: 56, txHash: forged.transactionHash })

    fake.latest = 1_300n
    fake.logs.push(claimLog('bnb', { giftId: 3n, recipient: BOB, block: 1_250n, tx: 'c3' }))
    const unknown = await readProofCount(deps([bnbChain(fake, { confirm })]))
    expect(unknown.chains[0]).toMatchObject({ claims: 1, scannedTo: '1185', complete: false, reason: 'chain_unavailable' })
  })

  it('a vault whose counted claims fall short of what its gifts hold is incomplete', async () => {
    // The endpoint answers gift 1's claim and an empty list where gift 2's was, as publicnode does for old blocks.
    const fake = fakeChain(1_200n)
    fake.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }))
    fake.held = [{ giftId: 1n, block: 1_010n }, { giftId: 2n, block: 1_020n }]
    const lines: unknown[] = []
    const count = await readProofCount(deps([baseChain(fake)], { log: (line) => lines.push(line) }))
    expect(count.chains[0]).toMatchObject({ claims: 1, vaultClaims: 2, scannedTo: '1190', complete: false, reason: 'history_gap' })
    expect(fake.tallyAt).toEqual([1_190n])
    expect(lines).toContainEqual({ event: 'proof_claims_missing', chainId: 8453, vault: BASE_VAULT, block: '1190', counted: 1, held: 2 })

    // More counted than the vault's gifts hold is a gap as well, never a number above what the chain shows.
    const ahead = fakeChain(1_200n)
    ahead.logs.push(claimLog('bnb', { giftId: 1n, recipient: BOB, block: 1_010n, tx: 'b1' }))
    ahead.held = []
    const over = await readProofCount(deps([bnbChain(ahead)]))
    expect(over.chains[0]).toMatchObject({ claims: 1, vaultClaims: 0, complete: false, reason: 'history_gap' })
  })

  it('a vault whose counted claims match is complete', async () => {
    // The first BNB vault: gifts 1 and 3 are Claimed, gift 2 is still Open, so its gifts hold two claims.
    const fake = fakeChain(1_200n)
    fake.logs.push(claimLog('bnb', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }), claimLog('bnb', { giftId: 3n, recipient: BOB, block: 1_030n, tx: 'b3' }))
    const count = await readProofCount(deps([bnbChain(fake)]))
    expect(count.chains[0]).toMatchObject({ claims: 2, vaultClaims: 2, scannedTo: '1185', complete: true })
    expect(count.chains[0]?.reason).toBeUndefined()
    expect(fake.tallyAt).toEqual([1_185n])

    // A tally the endpoint does not answer is no check, so the line is never complete without one.
    fake.tallyDown = true
    const unread = await readProofCount(deps([bnbChain(fake)]))
    expect(unread.chains[0]).toMatchObject({ claims: 2, complete: false, reason: 'chain_unavailable' })
    expect(unread.chains[0]?.vaultClaims).toBeUndefined()
  })

  it('a rescan moves the cursor back to the deploy block or the history end and keeps every stored claim', async () => {
    const fake = fakeChain(1_200n)
    fake.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }))
    const chain = baseChain(fake)
    expect(await resetScanCursor(store, chain)).toEqual({ before: null, after: null })
    await readProofCount(deps([chain]))
    expect(await resetScanCursor(store, chain)).toEqual({ before: 1_190n, after: 999n })
    expect(await readRecentClaims(store, chain, 5)).toHaveLength(1)

    fake.requests.length = 0
    const again = await readProofCount(deps([chain]))
    expect(fake.requests[0]).toEqual([1_000n, 1_099n])
    expect(again.chains[0]).toMatchObject({ claims: 1, people: 1, scannedTo: '1190', complete: true })

    const bnb = fakeChain(2_100n)
    const history = { throughGiftId: 1n, scannedThroughBlock: 2_000n, claims: [{ giftId: 1n, recipient: BOB, txHash: `0x${'1'.repeat(64)}` as Hash, block: 1_100n }] }
    bnb.held = [...history.claims]
    const first = bnbChain(bnb, { history })
    await readProofCount(deps([first]))
    expect(await resetScanCursor(store, first)).toEqual({ before: 2_085n, after: 2_000n })
    expect(await readScanCursor(store, first)).toBe(2_000n)

    await redis.set(`moi:test:lock:proof:56:${BNB_VAULT.toLowerCase()}`, 'another-scanner', { nx: true, px: 60_000 })
    expect(await resetScanCursor(store, first)).toBe('busy')
  })

  it('gives a second caller the running call, so two callers make one scan, and reuses the answer for 15 seconds', async () => {
    const fake = fakeChain(1_200n)
    fake.logs.push(claimLog('base', { giftId: 1n, recipient: ALICE, block: 1_010n, tx: 'a1' }))
    const shared = deps([baseChain(fake)])
    const first = readProofCount(shared)
    const second = readProofCount(shared)
    expect(second).toBe(first)
    const count = await first
    expect(fake.requests).toEqual([[1_000n, 1_099n], [1_100n, 1_190n]])

    clock.t += 14_999
    expect(await readProofCount(shared)).toBe(count)
    expect(fake.requests).toHaveLength(2)

    clock.t += 1
    fake.latest = 1_300n
    const later = await readProofCount(shared)
    expect(fake.requests).toHaveLength(3)
    expect(later.chains[0]).toMatchObject({ scannedTo: '1290', claims: 1 })
  })

  it('throws when the store does not answer, and when no chain answers with nothing stored', async () => {
    redis.down = true
    await expect(readProofCount(deps([baseChain(fakeChain(1_200n))]))).rejects.toMatchObject({ code: 'store_unavailable' })
    redis.down = false
    const down = fakeChain(1_200n)
    down.down = true
    const failure = await readProofCount(deps([baseChain(down)])).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProofUnavailable)
    expect(failure).toMatchObject({ code: 'chain_unavailable' })
  })
})

const TOKEN_A = at('a0')
const TOKEN_B = at('b9')
const TEAM_LIST = [
  { address: TEAM, role: 'test wallet', chains: ['base'] },
  { address: TEAM_SENDER, role: 'test sender', chains: ['bnb'] },
]
const txOf = (tx: string) => `0x${tx.padStart(64, '0')}`

function detailsDeps(chains: ProofChain[], extra: Partial<DetailsDeps> = {}): DetailsDeps {
  return { ...deps(chains), teamList: TEAM_LIST, ...extra }
}

type FakeToken = { token: Address; held: bigint; owed: bigint; symbol: string; decimals: number }

// Hands the token list back in lowercase, so the read must checksum it before it compares or reports a token.
function reservesOf(tokens: FakeToken[], blocks: bigint[] = []): ReserveReader {
  return {
    listedTokens: async (blockNumber) => {
      blocks.push(blockNumber)
      return tokens.map((t) => t.token.toLowerCase())
    },
    tokens: async (asked, blockNumber) => {
      blocks.push(blockNumber)
      return asked.map((token) => {
        const t = tokens.find((entry) => entry.token === token)
        return t === undefined ? [] : [t.held, t.owed, t.symbol, t.decimals]
      })
    },
  }
}

describe('readProofDetails', () => {
  it('lists stored claims newest first with team flags for recipient and sender, without scanning again', async () => {
    const fake = fakeChain(1_200n)
    fake.senders.set(2n, TEAM_SENDER)
    fake.logs.push(
      claimLog('bnb', { giftId: 1n, recipient: TEAM, block: 1_010n, tx: 'a1' }),
      claimLog('bnb', { giftId: 2n, recipient: ALICE, block: 1_020n, tx: 'a2' }),
      claimLog('bnb', { giftId: 3n, recipient: BOB, block: 1_030n, tx: 'b3' }),
    )
    const chain = bnbChain(fake)
    await readProofCount(deps([chain]))
    fake.requests.length = 0
    fake.giftReads.length = 0

    const team = [TEAM.toLowerCase(), TEAM_SENDER.toLowerCase()] as Address[]
    const details = await readProofDetails(detailsDeps([chain], { team }))
    expect(details.chains[0]).toMatchObject({ chainId: 56, chain: 'BNB Chain', vault: BNB_VAULT, explorer: 'https://bscscan.com/tx/', claimsTotal: 3 })
    expect(details.chains[0]?.claims).toEqual([
      { giftId: '3', recipient: BOB, recipientIsTeam: false, sender: OUTSIDER, senderIsTeam: false, txHash: txOf('b3'), block: '1030' },
      { giftId: '2', recipient: ALICE, recipientIsTeam: false, sender: TEAM_SENDER, senderIsTeam: true, txHash: txOf('a2'), block: '1020' },
      { giftId: '1', recipient: TEAM, recipientIsTeam: true, sender: OUTSIDER, senderIsTeam: false, txHash: txOf('a1'), block: '1010' },
    ])
    expect(details.teamWallets).toEqual(TEAM_LIST)
    expect(fake.requests).toEqual([])
    expect(fake.giftReads).toEqual([])
    await expect(readProofDetails(detailsDeps([chain], { teamList: TEAM_LIST.slice(0, 1) }))).rejects.toThrow(TypeError)
  })

  it('reads a sender the store has not cached once, then caches it with its claim', async () => {
    const fake = fakeChain(1_200n)
    fake.senders.set(7n, TEAM_SENDER)
    const at8453 = `moi:test:proof:{proof}:8453:${BASE_VAULT.toLowerCase()}`
    redis.zsets.set(`${at8453}:claims`, new Map([[`7:${ALICE}:0x${'7'.repeat(64)}`, 1_050]]))

    const first = await readProofDetails(detailsDeps([baseChain(fake)]))
    const second = await readProofDetails(detailsDeps([baseChain(fake)]))
    expect(fake.giftReads).toEqual([7n])
    for (const details of [first, second]) expect(details.chains[0]?.claims).toMatchObject([{ giftId: '7', recipient: ALICE, sender: TEAM_SENDER, senderIsTeam: true }])
    expect(redis.hashes.get(`${at8453}:senders`)?.get('7')).toBe(TEAM_SENDER)
    expect(redis.sets.get(`${at8453}:from:${TEAM_SENDER.toLowerCase()}`)?.has(ALICE)).toBe(true)
    expect(redis.zsets.get(`${at8453}:claims`)?.size).toBe(1)
  })

  it(`lists at most ${MAX_CLAIM_ROWS} claims, newest first, and still counts every stored claim`, async () => {
    const fake = fakeChain(1_300n)
    for (let i = 1; i <= 205; i += 1) fake.logs.push(claimLog('base', { giftId: BigInt(i), recipient: ALICE, block: 999n + BigInt(i), tx: i.toString(16) }))
    const chain = baseChain(fake)
    await readProofCount(deps([chain]))

    const details = await readProofDetails(detailsDeps([chain]))
    const rows = details.chains[0]?.claims ?? []
    expect(details.chains[0]?.claimsTotal).toBe(205)
    expect(rows).toHaveLength(MAX_CLAIM_ROWS)
    expect([rows[0]?.giftId, rows.at(-1)?.giftId]).toEqual(['205', '6'])
    expect(rows.every((row, i) => i === 0 || BigInt(row.block) < BigInt(rows[i - 1]?.block ?? 0))).toBe(true)
  })

  it('reads every listed token at one block, says which are covered and which are short, and refuses a symbol that reorders text', async () => {
    const fake = fakeChain(1_200n)
    const blocks: bigint[] = []
    const tokens = [
      { token: TOKEN_A, held: 500n, owed: 500n, symbol: 'NVDAb', decimals: 18 },
      { token: TOKEN_B, held: 99n, owed: 100n, symbol: 'TSLAx', decimals: 6 },
    ]
    const details = await readProofDetails(detailsDeps([baseChain(fake, { reserves: reservesOf(tokens, blocks) })]))
    expect(details.chains[0]).toMatchObject({ reservesBlock: '1190', reservesError: false })
    expect(details.chains[0]?.reserves).toEqual([
      { token: TOKEN_A, symbol: 'NVDAb', decimals: 18, held: '500', owed: '500', covered: true },
      { token: TOKEN_B, symbol: 'TSLAx', decimals: 6, held: '99', owed: '100', covered: false },
    ])
    expect(blocks).toEqual([1_190n, 1_190n])

    const reordering = { token: TOKEN_A, held: 500n, owed: 500n, symbol: '‮NVDAb', decimals: 18 }
    const overridden = await readProofDetails(detailsDeps([baseChain(fake, { reserves: reservesOf([reordering]) })]))
    expect(overridden.chains[0]).toMatchObject({ reserves: [], reservesBlock: '', reservesError: true })
  })

  it('marks one chain whose reserve read fails as not read, and keeps its claims and the other chain', async () => {
    const base = fakeChain(1_200n)
    const bnb = fakeChain(1_200n)
    bnb.logs.push(claimLog('bnb', { giftId: 1n, recipient: BOB, block: 1_010n, tx: 'b1' }))
    const failing: ReserveReader = {
      listedTokens: async () => {
        throw new Error('reserves down')
      },
      tokens: async () => [],
    }
    const chains = [bnbChain(bnb, { reserves: failing }), baseChain(base, { reserves: reservesOf([{ token: TOKEN_A, held: 1n, owed: 0n, symbol: 'NVDAb', decimals: 18 }]) })]
    await readProofCount(deps(chains))

    const lines: unknown[] = []
    const details = await readProofDetails(detailsDeps(chains, { log: (line) => lines.push(line) }))
    expect(details.chains[0]).toMatchObject({ chain: 'BNB Chain', reserves: [], reservesBlock: '', reservesError: true, claimsTotal: 1 })
    expect(details.chains[0]?.claims).toMatchObject([{ giftId: '1', recipient: BOB }])
    expect(details.chains[1]).toMatchObject({ chain: 'Base', reservesBlock: '1190', reservesError: false, reserves: [{ token: TOKEN_A, covered: true }] })
    expect(lines).toEqual([{ event: 'proof_reserves_unread', chainId: 56 }])
  })
})

describe('the published lists', () => {
  it('reads the team wallet list as checksummed addresses, and refuses a malformed one', () => {
    expect(TEAM_WALLETS).toHaveLength(11)
    for (const wallet of TEAM_WALLETS) expect(getAddress(wallet)).toBe(wallet)
    expect(TEAM_WALLETS).not.toContain(zeroAddress)
    const good = { address: TEAM, role: 'test wallet', chains: ['base'] }
    expect(parseTeamWallets({ updated: '2026-11-25', wallets: [good] })).toEqual([TEAM])
    for (const wallets of [[{ ...good, address: TEAM.toLowerCase() }], [{ ...good, role: '' }], [{ ...good, chains: ['solana'] }], [good, good], []]) {
      expect(() => parseTeamWallets({ updated: '2026-11-25', wallets })).toThrow(TypeError)
    }
    expect(() => parseTeamWallets({ wallets: [good] })).toThrow(TypeError)
    expect((teamFile as { wallets: unknown[] }).wallets).toHaveLength(11)
  })

  it('team list names both new approvers', () => {
    expect(TEAM_WALLETS).toContain('0x00C6131dFbC2329164A8253953C785f491E411B9')
    expect(TEAM_WALLETS).toContain('0x0e07D888f6D2F7fF69c68282b3202EAfC707A39a')
  })

  it('reads the BNB claims history as one claim per gift, and refuses one that is not', () => {
    const vault = vaultOn('BNB Chain')
    const ref = { chainId: 56, address: getAddress(vault?.address ?? zeroAddress), deployBlock: BigInt(vault?.deployBlock ?? 0) }
    const history = parseClaimsHistory(historyFile, ref)
    expect(history.claims).toHaveLength(Number(history.throughGiftId))
    expect(new Set(history.claims.map((claim) => claim.giftId)).size).toBe(history.claims.length)
    const file = historyFile as { claims: unknown[] }
    expect(() => parseClaimsHistory({ ...file, claims: [...file.claims.slice(1), file.claims[1]] }, ref)).toThrow(TypeError)
    expect(() => parseClaimsHistory({ ...file, claims: file.claims.slice(1) }, ref)).toThrow(TypeError)
    expect(() => parseClaimsHistory({ ...file, vault: BASE_VAULT }, ref)).toThrow(TypeError)
  })
})
