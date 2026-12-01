// Not covered here: a live chain and the real Base and BNB adapters, which their own suites run behind this
// approver. A fake adapter answers every read, so this file proves the order of the checks, each refusal code, that
// the approval is signed over the epoch read at the decision block, and the deadline bounds; not how a node, a
// token's rules or the token watch really answer.
import { getAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChainReads, EscrowGift, HolderGate, TokenCheck } from '../src/adapter.ts'
import { decideApproval, type ApprovalRequest, type ApproverDeps } from '../src/approver.ts'
import { vaultsOn } from '../src/registry.ts'
import { approvalDigest, claimTypedData, moiDomain, recoverStrict } from '../src/typedData.ts'

const CHAIN_ID = 8453
const [oldVaultRecord, vaultRecord] = vaultsOn(CHAIN_ID)
if (vaultRecord === undefined || oldVaultRecord === undefined) throw new Error('the registry lost a Base vault')
const vault = vaultRecord.address
const oldVault = oldVaultRecord.address
const token: Address = getAddress('0xb2000000000000000000003885bfe5e8e724848a')
const giftSender: Address = getAddress('0x874068141b2ec5b49215ec532689fe10091dbdf2')
const recipient: Address = getAddress('0x000000000000000000000000000000000000beef')
const usdc: Address = getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913')
const approver = privateKeyToAccount(`0x${'33'.repeat(32)}`)
const claimKey = privateKeyToAccount(`0x${'44'.repeat(32)}`)
const stranger = privateKeyToAccount(`0x${'55'.repeat(32)}`)
const domain = moiDomain(CHAIN_ID, vault)
const giftId = 9n
const now = 1_800_000_000n
const blockNumber = 4_242n
const EPOCH = 3n

type World = {
  rpcChainId: number
  gift: EscrowGift
  epoch: bigint
  stopped: boolean
  /** The vault's pause, which no claim check may read. */
  paused: boolean
  approver: Address
  refused: Address[]
  claimed: boolean
  gate: HolderGate
  rulesAllow: boolean
  balance: bigint
  owed: bigint
  watch: TokenCheck
  failOn?: string
  signer?: (args: Parameters<typeof approver.signTypedData>[0]) => Promise<Hex>
  reads: Array<[string, bigint | undefined]>
  blockFetches: number
  signed: number
}

function world(overrides: Partial<World> = {}, gift: Partial<EscrowGift> = {}): World {
  return {
    rpcChainId: CHAIN_ID,
    gift: {
      sender: giftSender,
      token,
      claimKey: claimKey.address,
      gateToken: '0x0000000000000000000000000000000000000000',
      amountPerSlot: 1_000_000n,
      gateMin: 0n,
      opensAt: now - 10n,
      expiry: now + 7_200n,
      slots: 1,
      claimed: 0,
      state: 'Open',
      note: '0x',
      ...gift,
    },
    epoch: EPOCH,
    stopped: false,
    paused: false,
    approver: approver.address,
    refused: [usdc],
    claimed: false,
    gate: 'no_gate',
    rulesAllow: true,
    balance: 3_000_000n,
    owed: 3_000_000n,
    watch: 'ok',
    reads: [],
    blockFetches: 0,
    signed: 0,
    ...overrides,
  }
}

function fakeReads(w: World): ChainReads {
  const read = async <T>(name: string, at: bigint | undefined, answer: () => T): Promise<T> => {
    w.reads.push([name, at])
    await Promise.resolve()
    if (w.failOn === name) throw new Error('HTTP request failed. Status: 429')
    return answer()
  }
  return {
    chainId: () => read('chainId', undefined, () => w.rpcChainId),
    latestBlock: async () => {
      w.blockFetches += 1
      return read('latestBlock', undefined, () => ({ number: blockNumber, timestamp: now }))
    },
    blockNumber: () => read('blockNumber', undefined, () => blockNumber),
    readGift: (_, id, at) => read('readGift', at, () => (id === giftId ? w.gift : { ...w.gift, state: 'None' as const })),
    approverState: (_, at) => read('approverState', at, () => ({ approver: w.approver, epoch: w.epoch, stopped: w.stopped })),
    hasClaimed: (_, __, ___, at) => read('hasClaimed', at, () => w.claimed),
    refusesRecipient: (_, who, at) => read('refusesRecipient', at, () => w.refused.some((a) => a.toLowerCase() === who.toLowerCase())),
    holderGate: (_, __, at) => read('holderGate', at, () => w.gate),
    tokenRulesAllow: (_, at) => read('tokenRulesAllow', at, () => w.rulesAllow),
    reserve: (_, __, at) => read('reserve', at, () => ({ balance: w.balance, owed: w.owed })),
  }
}

function depsOf(w: World, over: Partial<ApproverDeps> = {}): ApproverDeps {
  return {
    chainId: CHAIN_ID,
    vault,
    reads: fakeReads(w),
    approverAccount: {
      address: approver.address,
      signTypedData: (async (args: Parameters<typeof approver.signTypedData>[0]) => {
        w.signed += 1
        return (w.signer ?? approver.signTypedData)(args)
      }) as typeof approver.signTypedData,
    },
    tokenWatch: {
      checkToken: async (_, block) => {
        w.reads.push(['checkToken', block.number])
        if (w.failOn === 'checkToken') throw new Error('timeout')
        return w.watch
      },
    },
    ...over,
  }
}

const keySignature = (signer = claimKey, forRecipient: Address = recipient, id = giftId, on = domain): Promise<Hex> =>
  signer.signTypedData(claimTypedData(on, id, forRecipient))

async function decide(w: World, req: Partial<ApprovalRequest> = {}, over: Partial<ApproverDeps> = {}) {
  return decideApproval(depsOf(w, over), { giftId, recipient, keySignature: await keySignature(), ...req })
}

const refusal = (code: string) => ({ kind: 'refuse', code })

// The server clock sits at the block's time unless a test moves it, so the 10-minute bound is what it tests.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Number(now) * 1_000)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('decideApproval: an approval', () => {
  it('is signed by the approver over Approval(giftId, recipient, deadline, epoch), 300 s past block time', async () => {
    const w = world()
    const decision = await decide(w, { recipient: recipient.toLowerCase() as Address })
    expect(decision).toMatchObject({ kind: 'approve', deadline: now + 300n, epoch: EPOCH, block: { number: blockNumber, timestamp: now } })
    if (decision.kind !== 'approve') return
    expect(await recoverStrict(approvalDigest(domain, giftId, recipient, now + 300n, EPOCH), decision.approval)).toBe(approver.address)
  })

  it('binds the epoch read at the decision block: the same approval proves nothing for the epoch before or after', async () => {
    const w = world({ epoch: 7n })
    const decision = await decide(w)
    if (decision.kind !== 'approve') throw new Error(`refused: ${decision.code}`)
    expect(decision.epoch).toBe(7n)
    expect(w.reads).toContainEqual(['approverState', blockNumber])
    for (const other of [6n, 8n]) {
      const digest = approvalDigest(domain, giftId, recipient, decision.deadline, other)
      expect(await recoverStrict(digest, decision.approval)).not.toBe(approver.address)
    }
  })

  it('reads the latest block once and makes every read at that block number', async () => {
    const w = world()
    expect((await decide(w)).kind).toBe('approve')
    expect(w.blockFetches).toBe(1)
    const pinned = w.reads.filter(([name]) => !['chainId', 'latestBlock'].includes(name))
    expect(pinned.map(([name]) => name).sort()).toEqual(
      ['approverState', 'checkToken', 'hasClaimed', 'holderGate', 'readGift', 'refusesRecipient', 'reserve', 'tokenRulesAllow'].sort(),
    )
    expect(new Set(pinned.map(([, at]) => at))).toEqual(new Set([blockNumber]))
  })

  it("uses the block's time for the gift's own dates when the server clock runs an hour ahead", async () => {
    vi.setSystemTime(Number(now + 3_600n) * 1_000)
    expect(await decide(world({}, { expiry: now + 1_800n }))).toMatchObject({ kind: 'approve', deadline: now + 300n })
    expect(await decide(world({}, { opensAt: now + 1_800n }))).toEqual(refusal('not_open_yet'))
  })
})

describe('decideApproval: the stop and the pause', () => {
  it('approver_stopped: a stopped approver refuses before anything about the gift, and nothing is signed', async () => {
    const w = world({ stopped: true })
    expect(await decide(w)).toEqual(refusal('approver_stopped'))
    expect(await decide(world({ stopped: true }, { state: 'Claimed' }))).toEqual(refusal('approver_stopped'))
    expect(w.signed).toBe(0)
  })

  it('a paused vault still gets approvals: claims stay open through a pause (V3-C7), and no check reads it', async () => {
    const w = world({ paused: true })
    expect((await decide(w)).kind).toBe('approve')
    expect(w.reads.map(([name]) => name)).not.toContain('paused')
  })
})

describe('decideApproval: the vault', () => {
  it.each([
    ["Base's old vault, which takes no v3 approval", CHAIN_ID, oldVault],
    ['an address that is no Moi vault', CHAIN_ID, getAddress('0x00000000000000000000000000000000000c0ffe')],
    ["the Base vault's address named on BNB Chain", 56, vault],
  ])('unknown_vault: %s, before any read', async (_, chainId, at) => {
    const w = world()
    expect(await decide(w, {}, { chainId, vault: at })).toEqual(refusal('unknown_vault'))
    expect(w.reads).toEqual([])
  })

  it('wrong_chain: the RPC reports another chain', async () => {
    expect(await decide(world({ rpcChainId: 56 }))).toEqual(refusal('wrong_chain'))
  })

  it('approver_mismatch: the vault answers to another approver', async () => {
    expect(await decide(world({ approver: stranger.address }))).toEqual(refusal('approver_mismatch'))
  })
})

describe('decideApproval: the gift and the recipient', () => {
  it('bad_recipient: the recipient does not parse, including a mixed-case address with a bad checksum', async () => {
    expect(await decide(world(), { recipient: 'not-an-address' as Address })).toEqual(refusal('bad_recipient'))
    expect(await decide(world(), { recipient: '0x000000000000000000000000000000000000BeEf' as Address })).toEqual(refusal('bad_recipient'))
  })

  it('gift_not_open: ended, every slot taken, or never created', async () => {
    expect(await decide(world({}, { state: 'Claimed' }))).toEqual(refusal('gift_not_open'))
    expect(await decide(world({}, { state: 'TakenBack' }))).toEqual(refusal('gift_not_open'))
    expect(await decide(world({}, { slots: 3, claimed: 3 }))).toEqual(refusal('gift_not_open'))
    expect(await decide(world(), { giftId: 10n, keySignature: await keySignature(claimKey, recipient, 10n) })).toEqual(refusal('gift_not_open'))
  })

  it('not_open_yet before opensAt, and too_close_to_expiry at 60 s or less, or past it', async () => {
    expect(await decide(world({}, { opensAt: now + 1n }))).toEqual(refusal('not_open_yet'))
    expect(await decide(world({}, { expiry: now + 60n }))).toEqual(refusal('too_close_to_expiry'))
    expect(await decide(world({}, { expiry: now - 1n }))).toEqual(refusal('too_close_to_expiry'))
    expect((await decide(world({}, { expiry: now + 61n }))).kind).toBe('approve')
  })

  it.each([
    ['the zero address', '0x0000000000000000000000000000000000000000' as Address],
    ['the vault', vault],
    ['the gift token', token],
    ['an address the vault itself refuses (USDC on Base)', usdc],
  ])('bad_recipient: %s', async (_, target) => {
    expect(await decide(world(), { recipient: target, keySignature: await keySignature(claimKey, target) })).toEqual(refusal('bad_recipient'))
  })

  it('already_claimed: this recipient already took a slot', async () => {
    expect(await decide(world({ claimed: true }))).toEqual(refusal('already_claimed'))
  })

  it('bad_key_signature: another key, another recipient, a malformed one, or a claim signed for the old vault', async () => {
    const elsewhere = getAddress('0x000000000000000000000000000000000000cafe')
    const oldDomain = { ...domain, version: '2', verifyingContract: oldVault } as unknown as typeof domain
    for (const sig of [
      await keySignature(stranger),
      await keySignature(claimKey, elsewhere),
      '0x1234' as Hex,
      await keySignature(claimKey, recipient, giftId, oldDomain),
    ]) {
      expect(await decide(world(), { keySignature: sig })).toEqual(refusal('bad_key_signature'))
    }
  })
})

describe('decideApproval: the gate, the token and the reserve', () => {
  it('a holder passes the gate; every other gate answer is its own refusal, and an unknown one is upstream_error', async () => {
    expect((await decide(world({ gate: 'holder' }))).kind).toBe('approve')
    for (const gate of ['not_a_holder', 'gate_token_not_listed', 'upstream_error'] as const) {
      expect(await decide(world({ gate }))).toEqual(refusal(gate))
    }
    expect(await decide(world({ gate: 'maybe' as HolderGate }))).toEqual(refusal('upstream_error'))
  })

  it("token_refuses: the token's rules refuse the payout or the sender", async () => {
    expect(await decide(world({ rulesAllow: false }))).toEqual(refusal('token_refuses'))
  })

  it('reserve_short: the vault holds one raw unit less than its gifts owe', async () => {
    expect(await decide(world({ balance: 2_999_999n }))).toEqual(refusal('reserve_short'))
  })

  it('the token watch: a hold refuses, a pricing hold does not, and a store it cannot read refuses', async () => {
    expect(await decide(world({ watch: 'under_review' }))).toEqual(refusal('token_under_review'))
    expect((await decide(world({ watch: 'pricing_hold' }))).kind).toBe('approve')
    expect(await decide(world({ watch: 'store_unavailable' }))).toEqual(refusal('store_unavailable'))
    expect(await decide(world({ watch: 'upstream_error' }))).toEqual(refusal('upstream_error'))
  })
})

describe('decideApproval: the deadline and the signature', () => {
  it('deadline_too_far: a latest block more than 300 s ahead of the server clock never gets an approval signed', async () => {
    vi.setSystemTime(Number(now - 301n) * 1_000)
    const ahead = world()
    expect(await decide(ahead)).toEqual(refusal('deadline_too_far'))
    expect(ahead.signed).toBe(0)
    vi.setSystemTime(Number(now - 300n) * 1_000)
    expect(await decide(world())).toMatchObject({ kind: 'approve', deadline: now + 300n })
  })

  it('bad_approval_signature: a signer that answers v as 0 or 1, or with another key, hands nothing out', async () => {
    const lowV = world({
      signer: async (args) => {
        const sig = await approver.signTypedData(args)
        return `${sig.slice(0, 130)}${sig.endsWith('1b') ? '00' : '01'}` as Hex
      },
    })
    expect(await decide(lowV)).toEqual(refusal('bad_approval_signature'))
    expect(await decide(world({ signer: (args) => stranger.signTypedData(args) }))).toEqual(refusal('bad_approval_signature'))
  })
})

describe('decideApproval: failed reads', () => {
  it.each(['chainId', 'latestBlock', 'approverState', 'readGift', 'refusesRecipient', 'hasClaimed', 'tokenRulesAllow', 'reserve', 'checkToken'])(
    'upstream_error: the %s read fails',
    async (failOn) => {
      expect(await decide(world({ failOn }))).toEqual(refusal('upstream_error'))
    },
  )

  it('upstream_error: an approver state that does not parse', async () => {
    expect(await decide(world({ epoch: -1n }))).toEqual(refusal('upstream_error'))
  })

  it('an earlier refusal still wins over a later read that failed', async () => {
    expect(await decide(world({ failOn: 'hasClaimed' }, { state: 'Refunded' }))).toEqual(refusal('gift_not_open'))
  })
})
