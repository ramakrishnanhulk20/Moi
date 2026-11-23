// Not covered here: the live chain and Upstash. A fake client answers every read and a fake Redis runs the token
// watch's own scripts, so this file proves the order of the checks, each refusal code, the signature over the
// parsed values and the use of block time, not how Base Sepolia answers. prove-core-sepolia covers the live
// path; sign-in and country checks are the gate's (gate.test.ts).
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decideApproval, type ApprovalRequest, type ApproverReader } from '../src/approver.ts'
import { POLICY_SCOPES, tokenAllows } from '../src/b20.ts'
import type { ChainReader } from '../src/chain.ts'
import { approvalDigest, moiDomain, moiTypes, recoverStrict } from '../src/eip712.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'
import type { Store, StoreRedis } from '../src/store.ts'
import { TOKEN_WATCH_SCRIPTS, WATCHED_SCOPES, checkToken, readHold, recordReview, type WatchedScope } from '../src/tokenWatch.ts'
import { GiftState, type Gift } from '../src/vault.ts'

const CHAIN_ID = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const token: Address = '0xb2000000000000000000003885BfE5E8e724848a'
const otherB20: Address = '0xb2000000000000000000000Bc107232479fC4073'
const giftSender: Address = '0x874068141B2EC5b49215ec532689fe10091DBdf2'
const recipient: Address = getAddress('0x000000000000000000000000000000000000beef')
const approver = privateKeyToAccount(`0x${'33'.repeat(32)}`)
const claimKey = privateKeyToAccount(`0x${'44'.repeat(32)}`)
const stranger = privateKeyToAccount(`0x${'55'.repeat(32)}`)
const domain = moiDomain(CHAIN_ID, vault)
const giftId = 9n
const now = 1_800_000_000n
const blockNumber = 4_242n
const policyOf: Record<WatchedScope, bigint> = { sender: 11n, receiver: 12n, executor: 13n, seizeExempt: 14n }
const WAD = 10n ** 18n

class FakeRedis {
  readonly strings = new Map<string, string>()
  failing = false
  eval = async (script: string, keys: string[], args: unknown[]) => {
    const [first = '', second = '', third = ''] = keys
    if (script === TOKEN_WATCH_SCRIPTS.review) {
      const previous = this.strings.get(second)
      this.strings.set(first, String(args[0]))
      this.strings.delete(second)
      this.strings.delete(third)
      return previous ?? ''
    }
    if (script === TOKEN_WATCH_SCRIPTS.lift) {
      if (this.strings.get(first) !== args[0] || this.strings.get(second) !== args[1]) return 'changed'
      this.strings.set(first, String(args[2]))
      this.strings.delete(second)
      return 'lifted'
    }
    throw new Error('ERR unknown script')
  }
  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }
  get = async (key: string) => {
    if (this.failing) throw new Error('The operation was aborted due to timeout')
    return this.strings.get(key) ?? null
  }
  set = async (key: string, value: string, opts?: { nx?: boolean }) => {
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }
}

type World = {
  chainId: number
  chain: { id: number } | undefined
  gift: Gift
  liveB20: Address[]
  hasClaimed: boolean
  approver: Address
  blocked: Record<string, Address[]>
  paused: boolean
  gateBalance: bigint
  vaultPaused: boolean
  vaultBalance: bigint
  owed: bigint
  uiMultiplier: bigint
  policyIds: Record<WatchedScope, bigint>
  redis: FakeRedis
  /** Whether the token watch holds a review of the gift's token before the first decision. */
  reviewed: boolean
  seeded?: boolean
  failOn?: string
  // Filled by the fake: the block each read was made at, and how many times the latest block was fetched.
  readBlocks?: unknown[]
  blockFetches?: number
}

function world(overrides: Partial<World> = {}, gift: Partial<Gift> = {}): World {
  return {
    chainId: CHAIN_ID,
    chain: { id: CHAIN_ID },
    gift: {
      token,
      sender: giftSender,
      claimKey: claimKey.address,
      gateToken: zeroAddress,
      amountPerSlot: 1_000_000n,
      gateMin: 0n,
      opensAt: now - 10n,
      expiry: now + 7_200n,
      slots: 1,
      claimed: 0,
      state: GiftState.Open,
      sealedNote: '0x',
      ...gift,
    },
    liveB20: [token, otherB20],
    hasClaimed: false,
    approver: approver.address,
    blocked: {},
    paused: false,
    gateBalance: 0n,
    vaultPaused: false,
    vaultBalance: 3_000_000n,
    owed: 3_000_000n,
    uiMultiplier: WAD,
    policyIds: { ...policyOf },
    redis: new FakeRedis(),
    reviewed: true,
    ...overrides,
  }
}

function fakeClient(w: World): ApproverReader {
  const scopeName = (hash: Hex) => (Object.keys(WATCHED_SCOPES) as WatchedScope[]).find((s) => WATCHED_SCOPES[s] === hash)
  const readContract = async ({
    functionName,
    args = [],
    blockNumber: at,
  }: {
    functionName: string
    args?: readonly unknown[]
    blockNumber?: bigint
  }) => {
    w.readBlocks = [...(w.readBlocks ?? []), at]
    if (w.failOn === functionName) throw new Error('HTTP request failed. Status: 429')
    const has = (list: Address[], account: unknown) => list.some((a) => a.toLowerCase() === String(account).toLowerCase())
    switch (functionName) {
      case 'getGift':
        return args[0] === giftId ? w.gift : { ...w.gift, state: GiftState.None }
      case 'isB20Initialized':
        return has(w.liveB20, args[0])
      case 'hasClaimed':
        return w.hasClaimed
      case 'approver':
        return w.approver
      case 'policyId': {
        const scope = scopeName(args[0] as Hex)
        if (scope === undefined) throw new Error(`unknown scope ${String(args[0])}`)
        return w.policyIds[scope]
      }
      case 'isAuthorized':
        return !has(w.blocked[String(args[0])] ?? [], args[1])
      case 'isPaused':
        return w.paused
      case 'paused':
        return w.vaultPaused
      case 'liabilities':
        return w.owed
      case 'uiMultiplier':
      case 'newUIMultiplier':
        return w.uiMultiplier
      case 'effectiveAt':
        return 0n
      case 'latestRoundData':
        return [1n, 15_000_000_000n, now - 86_000n, now - 86_000n, 1n]
      case 'balanceOf':
        return has([vault], args[0]) ? w.vaultBalance : w.gateBalance
      default:
        throw new Error(`unexpected read ${functionName}`)
    }
  }
  const getBlock = async () => {
    w.blockFetches = (w.blockFetches ?? 0) + 1
    if (w.failOn === 'getBlock') throw new Error('The request took too long to respond.')
    return { number: blockNumber, timestamp: now }
  }
  return {
    chain: w.chain,
    getChainId: async () => {
      if (w.failOn === 'getChainId') throw new Error('The request took too long to respond.')
      return w.chainId
    },
    readContract: readContract as unknown as ChainReader['readContract'],
    getBlock: getBlock as unknown as ApproverReader['getBlock'],
  }
}

async function keySignature(signer = claimKey, forRecipient: Address = recipient, id = giftId): Promise<Hex> {
  return signer.signTypedData({
    domain,
    types: moiTypes,
    primaryType: 'Claim',
    message: { giftId: id, recipient: forRecipient },
  })
}

const storeOf = (w: World): Store => ({ redis: w.redis as unknown as StoreRedis, prefix: 'moi:t:' })

// The token watch needs a reviewed snapshot of the gift's token, recorded once per world before its first
// decision with every read answering, so a test's own failing read is the only one that fails.
async function seed(w: World): Promise<void> {
  if (!w.reviewed || w.seeded === true) return
  const failOn = w.failOn
  w.failOn = undefined
  await recordReview({ client: fakeClient(w), chainId: w.chainId, vault, store: storeOf(w) }, w.gift.token, blockNumber)
  w.failOn = failOn
  w.seeded = true
  w.readBlocks = []
}

async function decide(w: World, req: Partial<ApprovalRequest> = {}) {
  await seed(w)
  const request = { giftId, recipient, keySignature: await keySignature(), ...req }
  return decideApproval({ client: fakeClient(w), vault, approverAccount: approver, store: storeOf(w) }, request)
}

const refusal = (code: string) => ({ kind: 'refuse', code })

afterEach(() => {
  vi.useRealTimers()
})

describe('decideApproval', () => {
  it('approves a clean claim with a deadline 300 s out, signed by the approver over the parsed values', async () => {
    const decision = await decide(world(), { recipient: recipient.toLowerCase() as Address })
    expect(decision.kind).toBe('approve')
    if (decision.kind !== 'approve') return
    expect(decision.deadline).toBe(now + 300n)
    expect(decision.block).toEqual({ number: blockNumber, timestamp: now })
    const signer = await recoverStrict(approvalDigest(domain, giftId, recipient, decision.deadline), decision.approval)
    expect(signer).toBe(approver.address)
  })

  it('reads the latest block once and makes every read at that block number', async () => {
    const w = world()
    expect((await decide(w)).kind).toBe('approve')
    expect(w.blockFetches).toBe(1)
    expect(w.readBlocks?.length).toBeGreaterThanOrEqual(10)
    expect(new Set(w.readBlocks)).toEqual(new Set([blockNumber]))
  })

  it("uses the block's timestamp, not the machine clock, when the two differ by an hour", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Number(now + 3_600n) * 1_000)
    // By the machine clock this gift expired 30 minutes ago; by block time it has 30 minutes left.
    const open = await decide(world({}, { expiry: now + 1_800n }))
    expect(open.kind).toBe('approve')
    if (open.kind === 'approve') expect(open.deadline).toBe(now + 300n)
    // By the machine clock this gift opened 30 minutes ago; by block time it opens in 30 minutes.
    expect(await decide(world({}, { opensAt: now + 1_800n }))).toEqual(refusal('not_open_yet'))
    vi.setSystemTime(Number(now - 3_600n) * 1_000)
    expect(await decide(world({}, { expiry: now + 60n }))).toEqual(refusal('too_close_to_expiry'))
  })

  it('wrong_chain: the RPC reports another chain, or the client has none configured', async () => {
    expect(await decide(world({ chainId: 8453 }))).toEqual(refusal('wrong_chain'))
    expect(await decide(world({ chain: undefined }))).toEqual(refusal('wrong_chain'))
  })

  it('bad_recipient: the recipient does not parse, including a mixed-case address with a bad checksum', async () => {
    expect(await decide(world(), { recipient: 'not-an-address' as Address })).toEqual(refusal('bad_recipient'))
    const badChecksum = '0x000000000000000000000000000000000000BeEf' as Address
    expect(await decide(world(), { recipient: badChecksum })).toEqual(refusal('bad_recipient'))
  })

  it('gift_not_open: ended, every slot taken, or never created', async () => {
    expect(await decide(world({}, { state: GiftState.Claimed }))).toEqual(refusal('gift_not_open'))
    expect(await decide(world({}, { slots: 3, claimed: 3 }))).toEqual(refusal('gift_not_open'))
    expect(await decide(world(), { giftId: 10n, keySignature: await keySignature(claimKey, recipient, 10n) })).toEqual(
      refusal('gift_not_open'),
    )
  })

  it('not_open_yet: before the open time', async () => {
    expect(await decide(world({}, { opensAt: now + 1n }))).toEqual(refusal('not_open_yet'))
  })

  it('too_close_to_expiry: 60 s or less before expiry, or past it', async () => {
    expect(await decide(world({}, { expiry: now + 60n }))).toEqual(refusal('too_close_to_expiry'))
    expect(await decide(world({}, { expiry: now - 1n }))).toEqual(refusal('too_close_to_expiry'))
    expect((await decide(world({}, { expiry: now + 61n }))).kind).toBe('approve')
  })

  it.each([
    ['the zero address', zeroAddress],
    ['the vault', vault],
    ['the gift token', token],
    ['another live B20 token', otherB20],
  ])('bad_recipient: %s', async (_, target) => {
    const w = world({ liveB20: [otherB20] })
    expect(await decide(w, { recipient: target, keySignature: await keySignature(claimKey, target) })).toEqual(
      refusal('bad_recipient'),
    )
  })

  it('already_claimed: this recipient already took a slot', async () => {
    expect(await decide(world({ hasClaimed: true }))).toEqual(refusal('already_claimed'))
  })

  it('bad_key_signature: signed by another key, for another recipient, or malformed', async () => {
    expect(await decide(world(), { keySignature: await keySignature(stranger) })).toEqual(refusal('bad_key_signature'))
    const elsewhere = getAddress('0x000000000000000000000000000000000000cafe')
    expect(await decide(world(), { keySignature: await keySignature(claimKey, elsewhere) })).toEqual(
      refusal('bad_key_signature'),
    )
    expect(await decide(world(), { keySignature: '0x1234' })).toEqual(refusal('bad_key_signature'))
  })

  // otherB20 is MOISTBc, which the gate list trusts on Base Sepolia.
  const gatedOn = (gateToken: Address, gateBalance: bigint, failOn?: string) =>
    world({ gateBalance, failOn }, { gateToken, gateMin: 100_000_000n, slots: 5 })

  it('a holders-only drop goes on for a recipient holding gateMin of a listed gate token at the pinned block', async () => {
    const w = gatedOn(otherB20, 100_000_000n)
    expect((await decide(w)).kind).toBe('approve')
    expect(new Set(w.readBlocks)).toEqual(new Set([blockNumber]))
  })

  it('not_a_holder: the recipient holds one raw unit less than gateMin', async () => {
    expect(await decide(gatedOn(otherB20, 99_999_999n))).toEqual(refusal('not_a_holder'))
  })

  it('gate_token_not_listed: a drop gated on the vault itself, however much it reports', async () => {
    expect(await decide(gatedOn(vault, 10n ** 30n))).toEqual(refusal('gate_token_not_listed'))
  })

  it('upstream_error: the gate balance read fails', async () => {
    expect(await decide(gatedOn(otherB20, 100_000_000n, 'balanceOf'))).toEqual(refusal('upstream_error'))
  })

  it.each([
    ['the vault as sender', 'sender', vault],
    ['the vault as executor', 'executor', vault],
    ['the recipient as receiver', 'receiver', recipient],
    ['the gift sender as sender', 'sender', giftSender],
  ] as const)('token_refuses: the token blocks %s', async (_, scope, account) => {
    const w = world({ blocked: { [policyOf[scope].toString()]: [account] } })
    expect(await decide(w)).toEqual(refusal('token_refuses'))
  })

  it('token_refuses: transfers are paused', async () => {
    expect(await decide(world({ paused: true }))).toEqual(refusal('token_refuses'))
  })

  it('approver_mismatch: the vault answers to another approver', async () => {
    expect(await decide(world({ approver: stranger.address }))).toEqual(refusal('approver_mismatch'))
  })

  it.each(['getChainId', 'getBlock', 'paused', 'getGift', 'isB20Initialized', 'hasClaimed', 'policyId', 'isAuthorized', 'isPaused', 'liabilities', 'uiMultiplier', 'approver'])(
    'upstream_error: the %s read fails',
    async (failOn) => {
      expect(await decide(world({ failOn }))).toEqual(refusal('upstream_error'))
    },
  )

  it('vault_paused: a paused vault refuses before anything about the gift', async () => {
    expect(await decide(world({ vaultPaused: true }))).toEqual(refusal('vault_paused'))
    expect(await decide(world({ vaultPaused: true }, { state: GiftState.Claimed }))).toEqual(refusal('vault_paused'))
  })

  it('reserve_short: the vault holds one raw unit less than its gifts owe, and the token stays held after', async () => {
    const w = world({ vaultBalance: 2_999_999n })
    expect(await decide(w)).toEqual(refusal('reserve_short'))
    expect(await readHold(storeOf(w), CHAIN_ID, token)).toMatchObject({ reason: 'reserve_short' })
    w.vaultBalance = 3_000_000n
    expect(await decide(w)).toEqual(refusal('token_under_review'))
    expect((await decide(world({ vaultBalance: 3_000_000n }))).kind).toBe('approve')
  })

  it('token_under_review: no reviewed snapshot, or a watched value changed since the review', async () => {
    expect(await decide(world({ reviewed: false }))).toEqual(refusal('token_under_review'))
    const w = world()
    expect((await decide(w)).kind).toBe('approve')
    w.policyIds = { ...policyOf, seizeExempt: 99n }
    expect(await decide(w)).toEqual(refusal('token_under_review'))
  })

  it('a pricing hold after a dividend-style multiplier tick does not refuse a claim, which pays raw units', async () => {
    const nvda = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')?.token as Address
    const mainnetDomain = moiDomain(8453, vault)
    const signature = await claimKey.signTypedData({
      domain: mainnetDomain,
      types: moiTypes,
      primaryType: 'Claim',
      message: { giftId, recipient },
    })
    const w = world({ chainId: 8453, chain: { id: 8453 }, liveB20: [nvda] }, { token: nvda })
    expect((await decide(w, { keySignature: signature })).kind).toBe('approve')
    w.uiMultiplier = 1_000_500_389_301_980_219n
    expect((await decide(w, { keySignature: signature })).kind).toBe('approve')
    const watch = { client: fakeClient(w), chainId: 8453, vault, store: storeOf(w) }
    expect(await checkToken(watch, nvda, { number: blockNumber, timestamp: now })).toBe('pricing_hold')
  })

  it('store_unavailable: the token watch cannot read the store', async () => {
    const w = world()
    await seed(w)
    w.redis.failing = true
    expect(await decide(w)).toEqual(refusal('store_unavailable'))
  })

  it('an earlier refusal still wins over a later read that failed', async () => {
    expect(await decide(world({ failOn: 'hasClaimed' }, { state: GiftState.Refunded }))).toEqual(
      refusal('gift_not_open'),
    )
  })
})

describe('tokenAllows', () => {
  it('uses scope hashes equal to keccak256 of their names, so no scope silently reads policy 0', () => {
    expect(POLICY_SCOPES.sender).toBe(keccak256(toHex('TRANSFER_SENDER_POLICY')))
    expect(POLICY_SCOPES.receiver).toBe(keccak256(toHex('TRANSFER_RECEIVER_POLICY')))
    expect(POLICY_SCOPES.executor).toBe(keccak256(toHex('TRANSFER_EXECUTOR_POLICY')))
  })

  it('names every scope that refuses, and the pause', async () => {
    const blocked = { '11': [vault], '12': [recipient], '13': [vault] }
    const result = await tokenAllows(fakeClient(world({ blocked, paused: true })), token, {
      sender: vault,
      receiver: recipient,
      executor: vault,
    })
    expect(result).toEqual({ ok: false, failed: ['sender', 'receiver', 'executor', 'paused'] })
  })
})
