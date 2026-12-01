// Not covered here: a real BNB Chain node or the deployed vault's live state. A fake EIP-1193 transport answers
// each eth_call by decoding it against the vault ABI and encoding the reply the same way, so this proves the call
// shapes, the arguments sent and the decoding, not live values. A separate live run, not part of this suite, reads
// the deployed vault.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  toEventSelector,
  type Abi,
  type AbiParameter,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { bsc, mainnet } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import { ESCROW_EVENT_NAMES, escrowVault } from '../src/escrow/vault.ts'
import { giftVaultAbi } from '../src/generated/giftVaultAbi.ts'

function vaultOf(generation: string): Address {
  const found = vaultsOn(56).find((vault) => vault.generation === generation)
  if (found === undefined) throw new Error(`The registry has no ${generation} vault on BNB Chain.`)
  return found.address
}

const VAULT = currentVault(56)?.address ?? vaultOf('v3')
const OLD_VAULT = vaultOf('v1-bnb')
const SENDER = getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266')
const CLAIM_KEY = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
const RECIPIENT = getAddress('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc')
const NEXT_APPROVER = getAddress('0x90f79bf6eb2c4f870365e785982e1f101e93b906')
const NVDAB = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const ZERO = '0x0000000000000000000000000000000000000000' as const
const CODEHASH = '0xdf946913977a2ed76735b4b2e66f2272d1a76af911c4e520655888c9e32269f9' as const
const NOTE = `0x${'ab'.repeat(40)}` as const

type RawGift = {
  sender: Address
  token: Address
  claimKey: Address
  gateToken: Address
  amountPerSlot: bigint
  gateMin: bigint
  opensAt: bigint
  expiry: bigint
  slots: number
  claimed: number
  state: number
  note: Hex
}

const EMPTY_GIFT: RawGift = {
  sender: ZERO,
  token: ZERO,
  claimKey: ZERO,
  gateToken: ZERO,
  amountPerSlot: 0n,
  gateMin: 0n,
  opensAt: 0n,
  expiry: 0n,
  slots: 0,
  claimed: 0,
  state: 0,
  note: '0x',
}

const DROP: RawGift = {
  sender: SENDER,
  token: NVDAB,
  claimKey: CLAIM_KEY,
  gateToken: ZERO,
  amountPerSlot: 2_964_217_000_000_000n,
  gateMin: 0n,
  opensAt: 1_796_000_000n,
  expiry: 1_797_000_000n,
  slots: 20,
  claimed: 3,
  state: 1,
  note: NOTE,
}

type Answers = Partial<Record<string, (args: readonly unknown[]) => unknown>>

const encodeResult = encodeFunctionResult as (p: { abi: Abi; functionName: string; result: unknown }) => Hex

function fakeVault(answers: Answers) {
  const calls: { functionName: string; args: readonly unknown[] }[] = []
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
        const [tx] = params as [{ to?: string; data?: Hex; input?: Hex }]
        if (tx.to === undefined || getAddress(tx.to) !== VAULT) throw new Error(`unexpected call to ${String(tx.to)}`)
        const data = tx.data ?? tx.input
        if (data === undefined) throw new Error('eth_call without data')
        const { functionName, args } = decodeFunctionData({ abi: bStockGiftVaultAbi, data })
        calls.push({ functionName, args: args ?? [] })
        const answer = answers[functionName]
        if (answer === undefined) throw new Error(`unexpected vault call ${functionName}`)
        return encodeResult({ abi: bStockGiftVaultAbi, functionName, result: answer(args ?? []) })
      },
    },
    { retryCount: 0 },
  )
  return { client: createPublicClient({ chain: bsc, transport }) as PublicClient, calls }
}

// Flips the case of the first letter, which breaks a checksummed address's checksum without changing its bytes.
function wrongChecksum(address: Address): string {
  const at = address.slice(2).search(/[a-fA-F]/) + 2
  const letter = address.charAt(at)
  const flipped = letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()
  return address.slice(0, at) + flipped + address.slice(at + 1)
}

function silentClient(chain: typeof bsc | typeof mainnet = bsc) {
  let requests = 0
  const transport = custom({
    async request() {
      requests += 1
      throw new Error('no network call was expected')
    },
  })
  return { client: createPublicClient({ chain, transport }) as PublicClient, requests: () => requests }
}

describe('escrowVault reads', () => {
  it('reads a gift in the v3 shape and names state 4 TakenBack, which is Closed in the first Base vault', async () => {
    const { client, calls } = fakeVault({ getGift: () => ({ ...DROP, state: 4 }) })
    const gift = await escrowVault(client, VAULT).getGift(7n)
    expect(gift).toEqual({ ...DROP, state: 'TakenBack' })
    expect(calls).toEqual([{ functionName: 'getGift', args: [7n] }])
  })

  it('reads an id the vault never created as state None', async () => {
    const { client } = fakeVault({ getGift: () => EMPTY_GIFT })
    const gift = await escrowVault(client, VAULT).getGift(999n)
    expect(gift.state).toBe('None')
    expect(gift.sender).toBe(ZERO)
  })

  it('throws on a state number version 3 does not have, never reading it as Open', async () => {
    const { client } = fakeVault({ getGift: () => ({ ...DROP, state: 7 }) })
    await expect(escrowVault(client, VAULT).getGift(7n)).rejects.toThrow(RangeError)
  })

  it('reads the approver term: the epoch, the stop and the approver', async () => {
    const { client } = fakeVault({
      approvalEpoch: () => 5n,
      approverStopped: () => true,
      approver: () => NEXT_APPROVER,
    })
    const vault = escrowVault(client, VAULT)
    expect(await vault.approvalEpoch()).toBe(5n)
    expect(await vault.approverStopped()).toBe(true)
    expect(await vault.approver()).toBe(NEXT_APPROVER)
  })

  it('reads no waiting approver as null and a waiting one as its address and start time', async () => {
    let answer: readonly [Address, bigint] = [ZERO, 0n]
    const { client } = fakeVault({ pendingApprover: () => answer })
    const vault = escrowVault(client, VAULT)
    expect(await vault.pendingApprover()).toBeNull()
    answer = [NEXT_APPROVER, 1_796_172_800n]
    expect(await vault.pendingApprover()).toEqual({ next: NEXT_APPROVER, effectiveAt: 1_796_172_800n })
  })

  it('refuses a half-empty pending approver instead of reading it as nothing waiting', async () => {
    let answer: readonly [Address, bigint] = [ZERO, 1_796_172_800n]
    const { client } = fakeVault({ pendingApprover: () => answer })
    const vault = escrowVault(client, VAULT)
    await expect(vault.pendingApprover()).rejects.toThrow(/half-empty/)
    answer = [NEXT_APPROVER, 0n]
    await expect(vault.pendingApprover()).rejects.toThrow(/half-empty/)
  })

  it('sends gift ids and checksummed addresses for hasClaimed, slotsLeft, liabilities, keyUsed and isListed', async () => {
    const { client, calls } = fakeVault({
      hasClaimed: () => true,
      slotsLeft: () => 17,
      liabilities: () => 59_284_340_000_000_000n,
      keyUsed: () => false,
      isListed: () => true,
    })
    const vault = escrowVault(client, VAULT.toLowerCase())
    expect(await vault.hasClaimed(7n, RECIPIENT.toLowerCase())).toBe(true)
    expect(await vault.slotsLeft(7n)).toBe(17)
    expect(await vault.liabilities(NVDAB)).toBe(59_284_340_000_000_000n)
    expect(await vault.keyUsed(CLAIM_KEY)).toBe(false)
    expect(await vault.isListed(NVDAB.toLowerCase())).toBe(true)
    expect(calls).toEqual([
      { functionName: 'hasClaimed', args: [7n, RECIPIENT] },
      { functionName: 'slotsLeft', args: [7n] },
      { functionName: 'liabilities', args: [NVDAB] },
      { functionName: 'keyUsed', args: [CLAIM_KEY] },
      { functionName: 'isListed', args: [NVDAB] },
    ])
  })

  it('reads the fixed facts: service end, stock code hash, token list, pause and owner', async () => {
    const { client } = fakeVault({
      serviceEnd: () => 1_814_399_999n,
      stockCodehash: () => CODEHASH,
      listedTokens: () => [NVDAB, SENDER],
      paused: () => false,
      owner: () => SENDER,
    })
    const vault = escrowVault(client, VAULT)
    expect(await vault.serviceEnd()).toBe(1_814_399_999n)
    expect(await vault.stockCodehash()).toBe(CODEHASH)
    expect(await vault.listedTokens()).toEqual([NVDAB, SENDER])
    expect(await vault.paused()).toBe(false)
    expect(await vault.owner()).toBe(SENDER)
  })

  it('is made only for a vault the registry lists as version 3 on BNB Chain, checked before any network call', () => {
    const { client, requests } = silentClient()
    const refusal = /not a version 3 Moi vault on BNB Chain/
    expect(escrowVault(client, VAULT.toLowerCase()).address).toBe(VAULT)
    expect(() => escrowVault(client, wrongChecksum(VAULT))).toThrow(refusal)
    expect(() => escrowVault(client, '0x1234')).toThrow(refusal)
    expect(() => escrowVault(client, OLD_VAULT)).toThrow(refusal)
    expect(() => escrowVault(client, SENDER)).toThrow(refusal)
    const otherChain = silentClient(mainnet)
    expect(() => escrowVault(otherChain.client, VAULT)).toThrow(refusal)
    expect(requests() + otherChain.requests()).toBe(0)
  })

  it('refuses a bad gift id or address argument before any network call', async () => {
    const { client, requests } = silentClient()
    const vault = escrowVault(client, VAULT)
    await expect(vault.getGift(-1n)).rejects.toThrow(RangeError)
    await expect(vault.slotsLeft(1n << 256n)).rejects.toThrow(RangeError)
    await expect(vault.getGift(1 as unknown as bigint)).rejects.toThrow(RangeError)
    await expect(vault.hasClaimed(1n, wrongChecksum(RECIPIENT))).rejects.toThrow(TypeError)
    await expect(vault.liabilities('')).rejects.toThrow(TypeError)
    await expect(vault.keyUsed('not an address')).rejects.toThrow(TypeError)
    expect(requests()).toBe(0)
  })

  it('surfaces a failed call as an error, never as a default value', async () => {
    const { client } = fakeVault({
      approverStopped: () => {
        throw new Error('node is down')
      },
    })
    await expect(escrowVault(client, VAULT).approverStopped()).rejects.toThrow()
  })
})

function sampleValue(parameter: AbiParameter): unknown {
  if (parameter.type === 'address') return RECIPIENT
  if (parameter.type === 'bool') return true
  if (parameter.type === 'bytes32') return CODEHASH
  const bits = /^uint(\d+)$/.exec(parameter.type)?.[1]
  if (bits !== undefined) return Number(bits) <= 48 ? 3 : 42n
  throw new Error(`no sample value for ${parameter.type}`)
}

function logFor(eventName: string, address: string = VAULT.toLowerCase()) {
  const event = bStockGiftVaultAbi.find((item) => item.type === 'event' && item.name === eventName)
  if (event === undefined || event.type !== 'event') throw new Error(`no event ${eventName}`)
  const args: Record<string, unknown> = {}
  for (const input of event.inputs) args[input.name] = sampleValue(input)
  const indexed = event.inputs.filter((input) => input.indexed)
  const rest = event.inputs.filter((input) => !input.indexed)
  const topics = encodeEventTopics({
    abi: [event] as Abi,
    eventName,
    args: Object.fromEntries(indexed.map((input) => [input.name, args[input.name]])),
  } as never) as Hex[]
  const data = encodeAbiParameters(rest as readonly AbiParameter[], rest.map((input) => args[input.name]) as never)
  return { log: { address, topics, data }, args }
}

describe('decodeEvent', () => {
  const reader = escrowVault(silentClient().client, VAULT)

  it('decodes the five-field v3 GiftClaimed, with the submitter and the running count', () => {
    const topics = encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftClaimed', args: { giftId: 7n, recipient: RECIPIENT } })
    const data = encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }],
      [SENDER, 2_964_217_000_000_000n, 4],
    )
    expect(reader.decodeEvent({ address: VAULT.toLowerCase(), topics: topics as Hex[], data })).toEqual({
      eventName: 'GiftClaimed',
      args: { giftId: 7n, recipient: RECIPIENT, submitter: SENDER, amount: 2_964_217_000_000_000n, claimedSoFar: 4 },
    })
  })

  it('decodes the same nine events as Base and returns null for the vault events outside that set', () => {
    expect([...ESCROW_EVENT_NAMES]).toEqual([
      'GiftCreated',
      'GiftBought',
      'GiftClaimed',
      'GiftDeclined',
      'GiftTakenBack',
      'DropClosed',
      'GiftRefunded',
      'ApproverHalted',
      'ApproverChanged',
    ])
    const decodes: readonly string[] = ESCROW_EVENT_NAMES
    const names = bStockGiftVaultAbi.filter((item) => item.type === 'event').map((item) => item.name)
    expect(names.length).toBe(19)
    for (const name of names) {
      const { log, args } = logFor(name)
      const event = reader.decodeEvent(log)
      if (decodes.includes(name)) {
        expect(event?.eventName).toBe(name)
        expect(event?.args).toEqual(args)
      } else {
        expect(event).toBeNull()
      }
    }
  })

  it('reads an upper-case topic as the same event', () => {
    const { log, args } = logFor('GiftBought')
    const [topic, ...rest] = log.topics
    const shouted = `0x${String(topic).slice(2).toUpperCase()}` as Hex
    expect(reader.decodeEvent({ ...log, topics: [shouted, ...rest] })).toEqual({ eventName: 'GiftBought', args })
  })

  it('returns null for a log from another address and for a log removed by a reorganisation', () => {
    expect(reader.decodeEvent(logFor('GiftClaimed', OLD_VAULT).log)).toBeNull()
    expect(reader.decodeEvent(logFor('GiftClaimed', SENDER).log)).toBeNull()
    expect(reader.decodeEvent({ ...logFor('GiftClaimed').log, removed: true })).toBeNull()
  })

  it('returns null for an event the vault does not declare, the first BNB vault GiftClaimed included', () => {
    const oldTopics = encodeEventTopics({ abi: giftVaultAbi, eventName: 'GiftClaimed', args: { giftId: 7n, recipient: RECIPIENT } })
    const oldData = encodeAbiParameters([{ type: 'uint256' }], [2_964_217_000_000_000n])
    expect(reader.decodeEvent({ address: VAULT, topics: oldTopics as Hex[], data: oldData })).toBeNull()
    const transfer = toEventSelector('Transfer(address,address,uint256)')
    expect(reader.decodeEvent({ address: VAULT, topics: [transfer], data: '0x' })).toBeNull()
    expect(reader.decodeEvent({ address: VAULT, topics: [], data: '0x' })).toBeNull()
  })

  it('throws for a vault event topic whose data does not decode, so it is never skipped as foreign', () => {
    const { log } = logFor('GiftClaimed')
    expect(() => reader.decodeEvent({ ...log, data: '0x' })).toThrow()
  })
})
