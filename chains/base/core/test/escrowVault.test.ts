// Not covered here: a real node. A fake transport answers each eth_call by decoding it with the generated ABI, so
// this file proves which function and arguments every read sends, that it goes to the v3 vault only, and how each
// answer is typed and named, not how Base answers. A separate live run, not part of this suite, reads the deployed
// vault. Reads batched through Multicall3 are not exercised here; the live read runs through the package's
// batching client.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  isAddress,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { base, bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import vectors from '../../contracts/test/vectors/v3-base.json' with { type: 'json' }
import record from '../../contracts/deployments/base-mainnet-vault-v3.json' with { type: 'json' }
import { buyNonce, poolRoute, termsHash, type GiftTerms } from '@moi/escrow/typedData'
import { b20GiftVaultAbi } from '../src/escrow/abi.ts'
import { ESCROW_EVENT_NAMES, escrowVault, type EscrowEventName } from '../src/escrow/vault.ts'

const VAULT: Address = '0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265'
const OLD_BASE_VAULT: Address = '0xf97e6c5e16233092a566a619c5e74F2303139C74'
const BNB_V3_VAULT: Address = '0x550B6Daa1559D044440dCb64403047698B7fDB37'
const NVDA = getAddress(vectors.inputs.terms.token)
const UNLISTED = getAddress('0xb200000000000000000000000000000000000001')
const sender = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')
const claimKey = getAddress(vectors.inputs.terms.claimKey)
const recipient = getAddress(vectors.inputs.recipient)
const approverKey = getAddress(record.approver)

const terms: GiftTerms = {
  token: NVDA,
  slots: Number(vectors.inputs.terms.slots),
  opensAt: BigInt(vectors.inputs.terms.opensAt),
  expiry: BigInt(vectors.inputs.terms.expiry),
  gateToken: getAddress(vectors.inputs.terms.gateToken),
  gateMin: BigInt(vectors.inputs.terms.gateMin),
  claimKey,
}
const note = vectors.inputs.note as Hex

type Answer = (args: readonly unknown[]) => unknown

// null builds a client that names no chain; undefined would take the default.
function fakeChain(answers: Readonly<Record<string, Answer>>, chain: typeof base | typeof bsc | null = base) {
  const calls: Array<{ to: Address; functionName: string; args: readonly unknown[] }> = []
  const methods: string[] = []
  const client = createPublicClient({
    chain: chain ?? undefined,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        methods.push(method)
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
        const [call] = params as [{ to: Address; data: Hex }]
        const { functionName, args } = decodeFunctionData({ abi: b20GiftVaultAbi, data: call.data })
        calls.push({ to: call.to, functionName, args: args ?? [] })
        const answer = answers[functionName]
        if (answer === undefined) throw new Error(`no answer for ${functionName}`)
        return encodeFunctionResult({ abi: b20GiftVaultAbi, functionName, result: answer(args ?? []) } as never)
      },
    }),
  })
  return { client, calls, methods }
}

const storedGift = (state: number) => ({
  sender,
  token: NVDA,
  claimKey,
  gateToken: terms.gateToken,
  amountPerSlot: 1_100_000n,
  gateMin: terms.gateMin,
  opensAt: terms.opensAt,
  expiry: terms.expiry,
  slots: 3,
  claimed: 1,
  state,
  note,
})

const emptyGift = {
  sender: zeroAddress,
  token: zeroAddress,
  claimKey: zeroAddress,
  gateToken: zeroAddress,
  amountPerSlot: 0n,
  gateMin: 0n,
  opensAt: 0n,
  expiry: 0n,
  slots: 0,
  claimed: 0,
  state: 0,
  note: '0x',
}

describe('escrowVault', () => {
  it('makes a reader only for a version 3 vault the registry lists on Base, before any request', () => {
    const wrongChecksum = `0x469CB767C7D82Bd464e44ab65E1B315Bd3bBE265` as Address
    expect(isAddress(wrongChecksum, { strict: true })).toBe(false)
    const refusals: Array<[typeof base | typeof bsc | null, Address]> = [
      [base, OLD_BASE_VAULT],
      [bsc, BNB_V3_VAULT],
      [base, BNB_V3_VAULT],
      [base, wrongChecksum],
      [base, getAddress('0x000000000000000000000000000000000000dEaD')],
      [null, VAULT],
    ]
    for (const [chain, vault] of refusals) {
      const fake = fakeChain({}, chain)
      expect(fake.client.chain?.id).toBe(chain?.id)
      expect(() => escrowVault(fake.client, vault), `${chain?.name ?? 'no chain'} ${vault}`).toThrow(
        /not a version 3 Moi vault/,
      )
      expect(fake.methods).toEqual([])
    }
    const lower = escrowVault(fakeChain({}).client, VAULT.toLowerCase() as Address)
    expect(lower.address).toBe(VAULT)
    expect(lower.chainId).toBe(8453)
  })

  it('reads the v3 gift record field for field and names its state as a version 3 state', async () => {
    const fake = fakeChain({ getGift: () => storedGift(4) })
    const gift = await escrowVault(fake.client, VAULT).getGift(42n)
    // 4 is TakenBack in v3 and Closed in the old Base vault, and v3 puts sender before token.
    expect(gift).toEqual({ ...storedGift(4), state: 'TakenBack' })
    expect(fake.calls).toEqual([{ to: VAULT, functionName: 'getGift', args: [42n] }])
  })

  it('reads a never-created id as None and refuses a state number v3 does not have', async () => {
    const reader = escrowVault(fakeChain({ getGift: ([id]) => (id === 0n ? emptyGift : storedGift(7)) }).client, VAULT)
    expect((await reader.getGift(0n)).state).toBe('None')
    await expect(reader.getGift(1n)).rejects.toThrow(RangeError)
  })

  it('reads the approver, its epoch, a stop and a waiting change', async () => {
    const effectiveAt = 1_800_172_800n
    let pending: readonly [Address, bigint] = [sender, effectiveAt]
    const fake = fakeChain({
      approver: () => approverKey,
      approvalEpoch: () => 3n,
      approverStopped: () => true,
      pendingApprover: () => pending,
    })
    const reader = escrowVault(fake.client, VAULT)
    expect(await reader.approver()).toBe(approverKey)
    expect(await reader.approvalEpoch()).toBe(3n)
    expect(await reader.approverStopped()).toBe(true)
    expect(await reader.pendingApprover()).toEqual({ next: sender, effectiveAt })
    pending = [zeroAddress, 0n]
    expect(await reader.pendingApprover()).toBeNull()
    pending = [zeroAddress, effectiveAt]
    await expect(reader.pendingApprover()).rejects.toThrow(/no approver/)
    expect(fake.calls.map((call) => call.functionName)).toEqual([
      'approver',
      'approvalEpoch',
      'approverStopped',
      'pendingApprover',
      'pendingApprover',
      'pendingApprover',
    ])
  })

  it('reads claims, slots, what is owed and used keys with the arguments given', async () => {
    const fake = fakeChain({
      hasClaimed: ([id, who]) => id === 42n && who === recipient,
      slotsLeft: ([id]) => (id === 42n ? 2 : 0),
      liabilities: ([token]) => (token === NVDA ? 3_300_000n : 0n),
      keyUsed: ([key]) => key === claimKey,
    })
    const reader = escrowVault(fake.client, VAULT)
    expect(await reader.hasClaimed(42n, recipient)).toBe(true)
    expect(await reader.hasClaimed(42n, sender)).toBe(false)
    expect(await reader.slotsLeft(42n)).toBe(2)
    expect(await reader.liabilities(NVDA)).toBe(3_300_000n)
    expect(await reader.keyUsed(claimKey)).toBe(true)
    expect(await reader.keyUsed(sender)).toBe(false)
    expect(fake.calls.every((call) => call.to === VAULT)).toBe(true)
  })

  it('sends the vectors purchase inputs unchanged to poolRoute, tickSpacingOf, termsHash and buyNonce', async () => {
    const spacing = (token: unknown) => (token === NVDA ? Number(vectors.inputs.tickSpacing) : 0)
    const fake = fakeChain({
      tickSpacingOf: ([token]) => spacing(token),
      poolRoute: ([token]) => poolRoute(spacing(token)),
      termsHash: ([t, n]) => termsHash(t as GiftTerms, n as Hex),
      buyNonce: ([t, amountIn, minOut, route, deadline]) =>
        buyNonce(base.id, VAULT, t as Hex, amountIn as bigint, minOut as bigint, route as Hex, deadline as bigint),
    })
    const reader = escrowVault(fake.client, VAULT)
    expect(await reader.tickSpacingOf(NVDA)).toBe(10)
    expect(await reader.tickSpacingOf(UNLISTED)).toBe(0)
    expect(await reader.poolRoute(NVDA)).toBe(vectors.inputs.route)
    // The vault hashes the terms it was sent, so a field sent out of order would change the hash.
    expect(await reader.termsHash(terms, note)).toBe(vectors.termsHash)

    const inputs = [
      vectors.termsHash as Hex,
      BigInt(vectors.inputs.amountIn),
      BigInt(vectors.inputs.minStockOut),
      vectors.inputs.route as Hex,
      BigInt(vectors.inputs.deadline),
    ] as const
    expect(await reader.buyNonce(...inputs)).toBe(buyNonce(base.id, VAULT, ...inputs))
    expect(fake.calls.at(-1)).toEqual({ to: VAULT, functionName: 'buyNonce', args: [...inputs] })
  })

  it('reads the service end, the token list, pause and the owner', async () => {
    const tokens = record.tokens.map((token) => getAddress(token))
    const reader = escrowVault(
      fakeChain({
        serviceEnd: () => BigInt(record.serviceEnd),
        listedTokens: () => tokens,
        paused: () => false,
        owner: () => getAddress(record.owner),
      }).client,
      VAULT,
    )
    expect(await reader.serviceEnd()).toBe(1_814_399_999n)
    expect(await reader.listedTokens()).toEqual(tokens)
    expect(await reader.paused()).toBe(false)
    expect(await reader.owner()).toBe(getAddress(record.owner))
  })

  it('throws on a malformed address or an id out of range before any request', async () => {
    const fake = fakeChain({ liabilities: () => 0n, getGift: () => emptyGift })
    const reader = escrowVault(fake.client, VAULT)
    await expect(reader.liabilities('0x1234' as Address)).rejects.toThrow()
    await expect(reader.keyUsed('0x469CB767C7D82Bd464e44ab65E1B315Bd3bBE265' as Address)).rejects.toThrow()
    await expect(reader.getGift(-1n)).rejects.toThrow()
    expect(fake.methods).toEqual([])
  })
})

const EVENT_ARGS: Readonly<Record<EscrowEventName, Record<string, unknown>>> = {
  GiftCreated: {
    giftId: 42n,
    token: NVDA,
    sender,
    claimKey,
    amountPerSlot: 1_100_000n,
    slots: 3,
    opensAt: terms.opensAt,
    expiry: terms.expiry,
    gateToken: terms.gateToken,
    gateMin: terms.gateMin,
  },
  GiftBought: { giftId: 42n, payer: sender, amountIn: 5_000_000n, received: 3_300_002n, remainder: 2n },
  GiftClaimed: { giftId: 42n, recipient, submitter: sender, amount: 1_100_000n, claimedSoFar: 2 },
  GiftDeclined: { giftId: 7n, sender, amount: 1_100_000n },
  GiftTakenBack: { giftId: 7n, sender, amount: 1_100_000n },
  DropClosed: { giftId: 42n, sender, amount: 2_200_000n, unclaimedSlots: 2 },
  GiftRefunded: { giftId: 42n, sender, amount: 1_100_000n, unclaimedSlots: 1 },
  ApproverHalted: { approver: approverKey },
  ApproverChanged: { previous: approverKey, current: sender, stopLifted: true },
}

function logOf(eventName: string, args: Record<string, unknown>, address: string = VAULT.toLowerCase()) {
  const event = b20GiftVaultAbi.find((item) => item.type === 'event' && item.name === eventName)
  if (event === undefined || event.type !== 'event') throw new Error(`no event ${eventName}`)
  const topics = encodeEventTopics({ abi: [event], eventName, args } as never) as Hex[]
  const body = event.inputs.filter((input) => !input.indexed)
  const data = encodeAbiParameters(body, body.map((input) => args[input.name]) as never)
  return { address, topics, data, removed: false }
}

describe('escrowVault.decodeEvent', () => {
  const reader = escrowVault(fakeChain({}).client, VAULT)

  it.each(ESCROW_EVENT_NAMES.map((name) => [name]))('decodes %s from the vault, its address in lowercase', (name) => {
    expect(reader.decodeEvent(logOf(name, EVENT_ARGS[name]))).toEqual({ eventName: name, args: EVENT_ARGS[name] })
  })

  it('reads an upper-case topic the same as its lowercase form', () => {
    const log = logOf('GiftClaimed', EVENT_ARGS.GiftClaimed)
    const [first, ...rest] = log.topics
    const shouted = { ...log, topics: [`0x${(first ?? '').slice(2).toUpperCase()}` as Hex, ...rest] }
    expect(reader.decodeEvent(shouted)?.eventName).toBe('GiftClaimed')
  })

  it('returns null for a look-alike from another address, a removed log, no topics and other vault events', () => {
    const claimed = logOf('GiftClaimed', EVENT_ARGS.GiftClaimed)
    expect(reader.decodeEvent({ ...claimed, address: OLD_BASE_VAULT })).toBeNull()
    expect(reader.decodeEvent({ ...claimed, address: 'not an address' })).toBeNull()
    expect(reader.decodeEvent({ ...claimed, removed: true })).toBeNull()
    expect(reader.decodeEvent({ ...claimed, topics: [] })).toBeNull()
    expect(reader.decodeEvent(logOf('TokenListed', { token: NVDA }))).toBeNull()
    expect(reader.decodeEvent(logOf('ApproverScheduled', { current: approverKey, next: sender, effectiveAt: 1n }))).toBeNull()
  })

  it('throws for a vault log that carries a decoded event topic but not its shape', () => {
    const claimed = logOf('GiftClaimed', EVENT_ARGS.GiftClaimed)
    expect(() => reader.decodeEvent({ ...claimed, data: claimed.data.slice(0, 66) as Hex })).toThrow()
    expect(() => reader.decodeEvent({ ...claimed, topics: claimed.topics.slice(0, 2) })).toThrow()
  })
})
