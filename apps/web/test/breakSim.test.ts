// Not covered here: the /break page itself; whether the public nodes still accept these calls today (a separate
// live proof, not part of this suite, reruns them); and how the demo gifts stand after the replies were recorded.
// Every run here supplies its own gift: Base gift 2 and BNB gift 2 in the new vaults, and two that are no longer
// open (Base gift 3, BNB gift 1). Node replies are real ones recorded on 30 November 2026 from mainnet.base.org and
// bsc-dataseed.bnbchain.org; the few failure replies are built from them. The storage layouts are forge inspect's.
import { readFileSync } from 'node:fs'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
import { approvalTypedData, claimTypedData, declineTypedData, moiDomain } from '@moi/escrow/typedData'
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  hexToBigInt,
  keccak256,
  pad,
  parseAbi,
  recoverTypedDataAddress,
  toHex,
  type Hex,
} from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const minted = vi.hoisted(() => ({ keys: [] as Hex[] }))

vi.mock('viem/accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem/accounts')>()
  return {
    ...actual,
    generatePrivateKey: () => {
      const key = actual.generatePrivateKey()
      minted.keys.push(key)
      return key
    },
  }
})

// The engine reads this test config in place of the live one: BNB gift 2, whose replies are recorded, and no Base
// gift. The live config is checked on its own, under "the demo gifts".
vi.mock('../src/lib/breakGifts.ts', async (importOriginal) => {
  const live = await importOriginal<typeof import('../src/lib/breakGifts.ts')>()
  return {
    ...live,
    BREAK_GIFTS: Object.freeze({ base: Object.freeze({ ...live.BREAK_GIFTS.base, giftId: null }), bnb: Object.freeze({ ...live.BREAK_GIFTS.bnb, giftId: 2n }) }),
  }
})

const { privateKeyToAccount } = await import('viem/accounts')
const { BREAK_GIFTS, BREAK_RECORDED } = await vi.importActual<typeof import('../src/lib/breakGifts.ts')>('../src/lib/breakGifts.ts')
const { currentVaultOn } = await import('../src/lib/vaults.ts')
const { EXPECTED_REFUSALS, VAULT_STORAGE, boundedFetch, claimStandIns, readBreakGift, runBreak, runBreakOn, sanctionedAddress } = await import('../src/lib/breakSim.ts')
type BreakTarget = import('../src/lib/breakSim.ts').BreakTarget
type BreakOutcome = import('../src/lib/breakSim.ts').BreakOutcome

type Exchange = { method: string; status: number; body: string }
type Fixture = {
  target: Omit<BreakTarget, 'giftId'> & { giftId: string | null }
  scenario: BreakOutcome['scenario']
  recipient: `0x${string}` | null
  exchanges: Exchange[]
  outcome: Record<string, unknown>
  value?: unknown
}

const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`./fixtures/break/${name}.json`, import.meta.url), 'utf8')) as Fixture
const targetOf = (f: Fixture): BreakTarget => ({ ...f.target, giftId: f.target.giftId === null ? null : BigInt(f.target.giftId) })
const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))

type Sent = { url: string; method: string; body: string }

function replay(exchanges: readonly Exchange[]) {
  const sent: Sent[] = []
  let inFlight = 0
  let peak = 0
  const fetchFn: typeof fetch = async (input, init) => {
    inFlight += 1
    peak = Math.max(peak, inFlight)
    try {
      const body = String(init?.body)
      const method = (JSON.parse(body) as { method: string }).method
      sent.push({ url: String(input), method, body })
      const next = exchanges[sent.length - 1]
      if (next === undefined || next.method !== method) throw new Error(`unexpected call ${sent.length}: ${method}`)
      await new Promise((resolve) => setTimeout(resolve, 1))
      return new Response(next.body, { status: next.status, headers: { 'content-type': 'application/json' } })
    } finally {
      inFlight -= 1
    }
  }
  return { fetchFn, sent, peak: () => peak }
}

async function rerun(name: string, swap: (exchanges: Exchange[]) => Exchange[] = (e) => e) {
  const f = fixture(name)
  const node = replay(swap(f.exchanges))
  const outcome = await runBreakOn(targetOf(f), f.scenario, { fetchFn: node.fetchFn, ...(f.recipient === null ? {} : { recipient: f.recipient }) })
  return { f, outcome, node }
}

type SimBlock = {
  calls: { from: string; to: string; data: Hex }[]
  stateOverrides?: Record<string, { stateDiff: Record<string, Hex> }>
  blockOverrides?: Record<string, string>
}

const simulateParams = (sent: Sent[]) => {
  const call = sent.find((s) => s.method === 'eth_simulateV1')
  if (call === undefined) throw new Error('no simulation was sent')
  return (JSON.parse(call.body) as { params: [{ blockStateCalls: SimBlock[] }, string] }).params
}

const simulatedBlock = (sent: Sent[]): SimBlock => {
  const block = simulateParams(sent)[0].blockStateCalls[0]
  if (block === undefined) throw new Error('the simulation has no block')
  return block
}

const aggregate3 = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
])

const at = (exchanges: Exchange[], index: number): Exchange => {
  const exchange = exchanges[index]
  if (exchange === undefined) throw new Error(`no exchange ${index}`)
  return exchange
}

/** The answers of a recorded first read, which reads, in order: block, block time, chain, gift, epoch, stop flag. */
function firstRead(f: Fixture) {
  const reply = JSON.parse(at(f.exchanges, 0).body) as { result: Hex }
  return decodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', data: reply.result })
}

function answerOf(f: Fixture, index: number): Hex {
  const answer = firstRead(f)[index]
  if (answer === undefined) throw new Error(`the recorded read has no answer ${index}`)
  return answer.returnData
}

/** The recorded first read with one of its answers replaced, as a node would give it. */
function withAnswer(exchange: Exchange, index: number, word: bigint): Exchange {
  const reply = JSON.parse(exchange.body) as { result: Hex }
  const answers = decodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', data: reply.result })
  const changed = answers.map((answer, i) => (i === index ? { ...answer, returnData: encodeAbiParameters([{ type: 'uint256' }], [word]) } : answer))
  return { ...exchange, body: JSON.stringify({ ...reply, result: encodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', result: changed }) }) }
}

/** A recorded simulation reply with one revert selector swapped for another. */
const withRevert = (exchange: Exchange, from: Hex, to: Hex): Exchange => ({ ...exchange, body: exchange.body.replaceAll(from, to) })

const selector = (errorName: string): Hex => encodeErrorResult({ abi: bStockGiftVaultAbi, errorName } as Parameters<typeof encodeErrorResult>[0])

/** The revert data a recorded simulation reply carries for its one call. */
function revertOf(exchange: Exchange): Hex {
  const reply = JSON.parse(exchange.body) as { result: { calls: { error?: { data?: Hex } }[] }[] }
  const data = reply.result[0]?.calls[0]?.error?.data
  if (data === undefined) throw new Error('the recorded reply has no revert')
  return data
}

/** A recorded run whose simulation reverts with `data` in place of the recorded revert. */
const revertingWith =
  (data: Hex) =>
  (exchanges: Exchange[]): Exchange[] => {
    const last = at(exchanges, exchanges.length - 1)
    return [...exchanges.slice(0, -1), withRevert(last, revertOf(last), data)]
  }

const recordedGift = (f: Fixture) => decodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'getGift', data: answerOf(f, 3) })
const recordedEpoch = (f: Fixture) => decodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'approvalEpoch', data: answerOf(f, 4) })

beforeEach(() => {
  minted.keys.length = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the demo gifts', () => {
  it('names Base gift 2 and BNB gift 2 in the new vaults, and the recorded hand-backs of Base gift 3 and BNB gift 3', () => {
    expect(BREAK_GIFTS.base).toMatchObject({ chainId: 8453, vault: '0x469cb767C7D82Bd464e44ab65E1B315Bd3bBE265', giftId: 2n, rpc: 'https://mainnet.base.org' })
    expect(BREAK_GIFTS.bnb).toMatchObject({ chainId: 56, vault: '0x550B6Daa1559D044440dCb64403047698B7fDB37', giftId: 2n, rpc: 'https://bsc-dataseed.bnbchain.org' })
    for (const chain of ['base', 'bnb'] as const) {
      const current = currentVaultOn(BREAK_GIFTS[chain].chainId)
      expect(current?.generation).toBe('v3')
      expect(current?.address).toBe(BREAK_GIFTS[chain].vault)
    }
    expect(BREAK_RECORDED).toEqual({
      base: { txHash: '0xee3c74dc4e33088075ce869d6b47363895c35d2e7d28024feef9dbe1ffff6aad', giftId: 3n, block: 64274063n, at: 1796045188n },
      bnb: { txHash: '0x8f28ab167b9c5acee72e0e72e45b0240a39b33db6204ff3ce59f61997011d5f7', giftId: 3n, block: 136623056n, at: 1796045661n },
    })
  })
})

describe('the storage the stand-ins write', () => {
  type Entry = { label: string; slot: string; offset: number; type: string }
  type Layout = { storage: Entry[]; types: Record<string, { members?: Entry[] }> }
  const layoutOf = (chain: string): Layout =>
    (JSON.parse(readFileSync(new URL(`./fixtures/break/${chain}-vault-storage.json`, import.meta.url), 'utf8')) as { layout: Layout }).layout

  it.each(['base', 'bnb'])('matches the %s vault as forge inspect lays it out', (chain) => {
    const layout = layoutOf(chain)
    const place = (label: string) => {
      const entry = layout.storage.find((e) => e.label === label)
      if (entry === undefined) throw new Error(`no ${label}`)
      return { slot: BigInt(entry.slot), offset: entry.offset, type: entry.type }
    }
    const sharing = (slot: bigint) => layout.storage.filter((e) => BigInt(e.slot) === slot).map((e) => e.label)

    expect(place('_gifts').slot).toBe(VAULT_STORAGE.gifts)
    const gift = Object.entries(layout.types).find(([name]) => name.startsWith('t_struct(Gift)'))?.[1].members ?? []
    const key = gift.find((m) => m.label === 'claimKey')
    expect({ slot: BigInt(key?.slot ?? -1), offset: key?.offset }).toEqual({ slot: VAULT_STORAGE.claimKeyWord, offset: 0 })
    expect(gift.filter((m) => BigInt(m.slot) === VAULT_STORAGE.claimKeyWord).map((m) => m.label)).toEqual(['claimKey'])

    expect(place('_approver')).toEqual({ slot: VAULT_STORAGE.approverSlot, offset: 0, type: 't_address' })
    expect(place('_approvalEpoch')).toEqual({ slot: VAULT_STORAGE.approverSlot, offset: VAULT_STORAGE.epochByte, type: 't_uint64' })
    expect(sharing(VAULT_STORAGE.approverSlot)).toEqual(['_approver', '_approvalEpoch'])
    expect(place('_pendingApprover')).toEqual({ slot: VAULT_STORAGE.pendingSlot, offset: 0, type: 't_address' })
    expect(place('_approverEffectiveAt')).toEqual({ slot: VAULT_STORAGE.pendingSlot, offset: 20, type: 't_uint64' })
    expect(place('_approverStopped')).toEqual({ slot: VAULT_STORAGE.pendingSlot, offset: VAULT_STORAGE.stoppedByte, type: 't_bool' })
    expect(sharing(VAULT_STORAGE.pendingSlot)).toEqual(['_pendingApprover', '_approverEffectiveAt', '_approverStopped'])
  })

  it('keeps the live epoch beside the stand-in approver, and the live stop flag with no change waiting', () => {
    const key = '0x1111111111111111111111111111111111111111'
    const approver = '0x2222222222222222222222222222222222222222'
    const record = hexToBigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [2n, 8n])))
    const word = (value: bigint) => pad(toHex(value), { size: 32 })
    expect(claimStandIns(2n, key, approver, 0n, false)).toEqual([
      { slot: word(record + 2n), value: word(hexToBigInt(key)) },
      { slot: word(13n), value: word(hexToBigInt(approver)) },
      { slot: word(14n), value: word(0n) },
    ])
    const [, epochWord, stopWord] = claimStandIns(2n, key, approver, 7n, true)
    expect(epochWord?.value).toBe(word((7n << 160n) | hexToBigInt(approver)))
    expect(stopWord?.value).toBe(word(1n << 224n))
  })
})

describe('runBreak on recorded replies', () => {
  const expected = {
    claim_ok: { result: 'paid', reason: { base: null, bnb: null } },
    claim_sanctioned: { result: 'refused', reason: { base: 'PolicyForbids', bnb: 'UserSanctioned' } },
    claim_expired: { result: 'refused', reason: { base: 'GiftExpired', bnb: 'GiftExpired' } },
    take_back_stranger: { result: 'refused', reason: { base: 'NotSender', bnb: 'NotSender' } },
    decline_wrong_key: { result: 'refused', reason: { base: 'BadKeySignature', bnb: 'BadKeySignature' } },
    refund_after_expiry: { result: 'returned', reason: { base: null, bnb: null } },
  } as const

  it.each(['base', 'bnb'].flatMap((chain) => Object.keys(expected).map((scenario) => `${chain}-${scenario}`)))(
    "%s gives the vault's own answer, at its block, in at most 6 read calls one at a time to the public node",
    async (name) => {
      const { f, outcome, node } = await rerun(name)
      const want = expected[f.scenario]
      // The recorded outcomes pre-date the clock flag. These replays all run on a gift that is still open, so the clock moves in the two expiry scenarios and nowhere else.
      expect(plain(outcome)).toEqual({ ...f.outcome, clockMoved: f.scenario === 'claim_expired' || f.scenario === 'refund_after_expiry' })
      expect(outcome.result).toBe(want.result)
      expect(outcome.reason).toBe(want.reason[f.target.chain])
      if (outcome.result === 'refused') expect(outcome.moved).toEqual([])
      else expect(outcome.moved.some((move) => move.to === outcome.recipient && move.amount > 0n)).toBe(true)
      // B3: the outcome names the block, and the simulation ran on exactly that block's state.
      expect(outcome.block).not.toBeNull()
      expect(simulateParams(node.sent)[1]).toBe(toHex(outcome.block ?? 0n))
      // B1 and B5.
      expect(node.sent.length).toBeLessThanOrEqual(6)
      expect(node.peak()).toBe(1)
      for (const call of node.sent) {
        expect(['eth_call', 'eth_simulateV1']).toContain(call.method)
        expect(new URL(call.url).href).toBe(new URL(f.target.rpc).href)
      }
    },
  )

  it('runs the configured BNB gift (2 in this test config) through runBreak the same way', async () => {
    const f = fixture('bnb-claim_ok')
    const outcome = await runBreak('bnb', 'claim_ok', { fetchFn: replay(f.exchanges).fetchFn })
    expect(plain(outcome)).toEqual({ ...f.outcome, clockMoved: false })
  })

  it('moves the clock to one second past expiry only in the expiry scenarios', async () => {
    for (const [name, expiry] of [['base-claim_expired', 1803821043n], ['bnb-refund_after_expiry', 1803821549n]] as const) {
      const { node, outcome } = await rerun(name)
      expect(simulatedBlock(node.sent).blockOverrides).toEqual({ time: toHex(expiry + 1n) })
      expect(outcome.clockMoved).toBe(true)
    }
    for (const name of ['bnb-claim_ok', 'base-take_back_stranger', 'bnb-decline_wrong_key']) {
      const { node, outcome } = await rerun(name)
      expect(simulatedBlock(node.sent).blockOverrides).toBeUndefined()
      expect(outcome.clockMoved).toBe(false)
    }
  })

  it('does not move the clock for a gift that has already run out', async () => {
    const { outcome, node } = await rerun('bnb-refund_after_expiry', (e) => [withAnswer(at(e, 0), 1, 1803821549n + 10n), at(e, 1)])
    expect(simulatedBlock(node.sent).blockOverrides).toBeUndefined()
    expect(outcome.result).toBe('returned')
    expect(outcome.clockMoved).toBe(false)
    expect(outcome.note).toContain('did not need to move')
  })
})

describe('the throwaway keys (B2)', () => {
  it.each(['base-claim_ok', 'bnb-claim_ok'])(
    '%s: the keys appear in no request, their addresses only as stand-ins, the approval carries the live epoch',
    async (name) => {
      const { f, node } = await rerun(name)
      expect(minted.keys).toHaveLength(2)
      const everything = node.sent.map((s) => s.body.toLowerCase()).join('\n')
      for (const key of minted.keys) expect(everything).not.toContain(key.slice(2).toLowerCase())

      const [simulation, ...reads] = [...node.sent].reverse()
      const block = simulatedBlock(node.sent)
      const standIns = Object.values(block.stateOverrides ?? {}).flatMap((o) => Object.values(o.stateDiff)).join(' ').toLowerCase()
      const withoutOverrides = JSON.stringify({ ...block, stateOverrides: null }).toLowerCase()
      const [claimKey, approver] = minted.keys.map((key) => privateKeyToAccount(key).address)
      if (claimKey === undefined || approver === undefined) throw new Error('two keys were not made')
      for (const address of [claimKey, approver]) {
        expect(standIns).toContain(address.slice(2).toLowerCase())
        expect(withoutOverrides).not.toContain(address.slice(2).toLowerCase())
        for (const read of reads) expect(read.body.toLowerCase()).not.toContain(address.slice(2).toLowerCase())
      }

      // The v3 claim: claim(giftId, recipient, keySignature, approverSignature, deadline), anyone may send it.
      const data = block.calls[0]?.data ?? '0x'
      const abi = f.target.chain === 'base' ? b20GiftVaultAbi : bStockGiftVaultAbi
      const decoded = decodeFunctionData({ abi, data })
      expect(decoded.functionName).toBe('claim')
      const [giftId, recipient, keySignature, approval, deadline] = decoded.args as readonly [bigint, `0x${string}`, Hex, Hex, bigint]
      expect(giftId).toBe(BigInt(f.target.giftId ?? 0))
      const epoch = recordedEpoch(f)
      const domain = moiDomain(f.target.chainId, f.target.vault)
      expect(await recoverTypedDataAddress({ ...claimTypedData(domain, giftId, recipient), signature: keySignature })).toBe(claimKey)
      expect(await recoverTypedDataAddress({ ...approvalTypedData(domain, giftId, recipient, deadline, epoch), signature: approval })).toBe(approver)
      for (const read of reads) {
        expect(read.body).not.toContain(keySignature.slice(2))
        expect(read.body).not.toContain(approval.slice(2))
      }

      // Exactly the three stand-in words, at the slots forge inspect gives, with the live epoch and stop flag kept.
      const stopped = decodeFunctionResult({ abi: b20GiftVaultAbi, functionName: 'approverStopped', data: answerOf(f, 5) })
      const written = Object.entries(block.stateOverrides?.[f.target.vault.toLowerCase()]?.stateDiff ?? block.stateOverrides?.[f.target.vault]?.stateDiff ?? {})
      expect(written.map(([slot, value]) => ({ slot, value }))).toEqual(claimStandIns(giftId, claimKey, approver, epoch, stopped))
      expect(simulation?.method).toBe('eth_simulateV1')
    },
  )

  it('signs the approval for the epoch the vault reports and keeps that epoch in the approver word', async () => {
    // Epoch 0 is what both vaults report today, so a reply moved to epoch 5 is what tells a live read from a fixed one.
    const { f, node } = await rerun('base-claim_ok', (e) => [withAnswer(at(e, 0), 4, 5n), at(e, 1)])
    const block = simulatedBlock(node.sent)
    const [giftId, recipient, , approval, deadline] = decodeFunctionData({ abi: b20GiftVaultAbi, data: block.calls[0]?.data ?? '0x' }).args as readonly [bigint, `0x${string}`, Hex, Hex, bigint]
    const approver = privateKeyToAccount(minted.keys[1] ?? '0x').address
    const domain = moiDomain(f.target.chainId, f.target.vault)
    expect(await recoverTypedDataAddress({ ...approvalTypedData(domain, giftId, recipient, deadline, 5n), signature: approval })).toBe(approver)
    expect(await recoverTypedDataAddress({ ...approvalTypedData(domain, giftId, recipient, deadline, 0n), signature: approval })).not.toBe(approver)
    const diff = Object.values(block.stateOverrides ?? {}).flatMap((o) => Object.entries(o.stateDiff))
    expect(diff).toContainEqual([pad(toHex(13n), { size: 32 }), pad(toHex((5n << 160n) | hexToBigInt(approver)), { size: 32 })])
  })

  it.each(['base-decline_wrong_key', 'bnb-decline_wrong_key'])("%s: the hand-back is signed by a throwaway key that is not the gift's, and nothing is swapped in", async (name) => {
    const { f, node } = await rerun(name)
    expect(minted.keys).toHaveLength(1)
    const block = simulatedBlock(node.sent)
    expect(block.stateOverrides).toBeUndefined()
    const decoded = decodeFunctionData({ abi: f.target.chain === 'base' ? b20GiftVaultAbi : bStockGiftVaultAbi, data: block.calls[0]?.data ?? '0x' })
    expect(decoded.functionName).toBe('decline')
    const [giftId, signature] = decoded.args as readonly [bigint, Hex]
    const signer = await recoverTypedDataAddress({ ...declineTypedData(moiDomain(f.target.chainId, f.target.vault), giftId), signature })
    expect(signer).toBe(privateKeyToAccount(minted.keys[0] ?? '0x').address)
    expect(signer).not.toBe(recordedGift(f).claimKey)
  })

  it.each(['base-take_back_stranger', 'bnb-take_back_stranger'])('%s: the take-back comes from a wallet that is not the sender, with no key and nothing swapped in', async (name) => {
    const { f, node } = await rerun(name)
    expect(minted.keys).toHaveLength(0)
    const block = simulatedBlock(node.sent)
    expect(block.stateOverrides).toBeUndefined()
    const decoded = decodeFunctionData({ abi: f.target.chain === 'base' ? b20GiftVaultAbi : bStockGiftVaultAbi, data: block.calls[0]?.data ?? '0x' })
    expect(decoded).toMatchObject({ functionName: 'takeBack', args: [BigInt(f.target.giftId ?? 0)] })
    expect(block.calls[0]?.from.toLowerCase()).not.toBe(recordedGift(f).sender.toLowerCase())
  })
})

describe('a blocked address is shown only when the token list says so (B4)', () => {
  it('pays an address the live list calls clear, even in the sanctioned scenario', async () => {
    const { outcome } = await rerun('base-claim_sanctioned-clear')
    expect(outcome).toMatchObject({ result: 'paid', reason: null, recipient: '0x000000000000000000000000000000000000bEEF' })
    expect(outcome.note).toContain('does not block this address today')
  })

  it('never shows a list refusal the list does not back', async () => {
    const refused = fixture('base-claim_sanctioned').exchanges
    const { outcome } = await rerun('base-claim_sanctioned-clear', (e) => [at(e, 0), at(e, 1), at(e, 2), at(refused, 3)])
    expect(outcome.result).toBe('unavailable')
    expect(outcome.reason).toBe('disagreement')
  })

  it('reads the BNB list live for the default address and for a clear one', async () => {
    for (const [name, candidate] of [['bnb-sanctionedAddress', undefined], ['bnb-sanctionedAddress-clear', '0x96E854aBDdc5C618ca843956d1303017b586aB75']] as const) {
      const f = fixture(name)
      vi.stubGlobal('fetch', replay(f.exchanges).fetchFn)
      expect(plain(await sanctionedAddress('bnb', candidate))).toEqual(f.value)
    }
  })
})

describe('a refusal is shown as the attack stopped only for the reason its row tests', () => {
  const LIST_ERRORS = parseAbi(['error UserSanctioned()', 'error UserBlocked()'])
  const listError = (errorName: string): Hex => encodeErrorResult({ abi: LIST_ERRORS, errorName } as Parameters<typeof encodeErrorResult>[0])

  it('names the refusals that prove each attack was stopped, and none for the runs that should pay or return', () => {
    expect(Object.isFrozen(EXPECTED_REFUSALS)).toBe(true)
    expect(Object.fromEntries(Object.entries(EXPECTED_REFUSALS).map(([scenario, names]) => [scenario, [...names].sort()]))).toEqual({
      claim_ok: [],
      claim_sanctioned: ['PolicyForbids', 'UserBlocked', 'UserSanctioned'],
      claim_expired: ['GiftExpired'],
      refund_after_expiry: [],
      take_back_stranger: ['NotSender'],
      decline_wrong_key: ['BadKeySignature'],
    })
  })

  it.each(['base-claim_sanctioned', 'bnb-claim_sanctioned'])('%s: a stop the snapshot saw is not shown as the token list refusing the address', async (name) => {
    const { outcome } = await rerun(name, (e) => revertingWith(selector('ApproverStopped'))([withAnswer(at(e, 0), 5, 1n), ...e.slice(1)]))
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'disagreement', moved: [] })
  })

  it.each(['base-take_back_stranger', 'bnb-take_back_stranger'])('%s: a refusal this page has no name for is not shown as the stranger being turned away', async (name) => {
    const { outcome } = await rerun(name, revertingWith('0xdeadbeef'))
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'disagreement', moved: [] })
    expect(outcome.note).toBe('The chain refused for a reason this test does not check, so nothing is shown.')
  })

  it.each(['base-decline_wrong_key', 'bnb-decline_wrong_key'])('%s: GiftExpired is not shown as the wrong key being refused', async (name) => {
    const { outcome } = await rerun(name, revertingWith(selector('GiftExpired')))
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'disagreement', moved: [] })
  })

  it.each([
    ['base-claim_sanctioned', 'PolicyForbids'],
    ['bnb-claim_sanctioned', 'UserSanctioned'],
    ['bnb-claim_sanctioned', 'UserBlocked'],
    ['base-claim_expired', 'GiftExpired'],
    ['bnb-claim_expired', 'GiftExpired'],
    ['base-take_back_stranger', 'NotSender'],
    ['bnb-take_back_stranger', 'NotSender'],
    ['base-decline_wrong_key', 'BadKeySignature'],
    ['bnb-decline_wrong_key', 'BadKeySignature'],
  ])('%s reverting with %s, the refusal its row tests, is shown as refused', async (name, errorName) => {
    const recorded = fixture(name).outcome.reason
    const { f, outcome } = await rerun(name, recorded === errorName ? undefined : revertingWith(listError(errorName)))
    expect(EXPECTED_REFUSALS[f.scenario].has(errorName)).toBe(true)
    expect(outcome).toMatchObject({ result: 'refused', reason: errorName, moved: [] })
  })
})

describe('unavailable, with a plain note, never a guess', () => {
  const recorded = (name: string) => fixture(name).exchanges
  const rpcError = (error: object, status = 200): Exchange => ({ method: 'eth_simulateV1', status, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error }) })

  it('runs nothing on a chain with no demo gift', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    const noGift: BreakTarget = { ...BREAK_GIFTS.base, chain: 'base', giftId: null }
    const outcome = await runBreakOn(noGift, 'claim_ok', { fetchFn })
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'no_gift', block: null, clockMoved: false })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it.each([
    ['base-gift3-claim_ok', 'Gift 3 was handed back to its sender, so there is nothing to run it on.'],
    ['bnb-gift1-claim_ok', 'Gift 1 has already been claimed, so there is nothing to run it on.'],
  ])('%s: a gift that is no longer open is not simulated', async (name, note) => {
    const { outcome, node } = await rerun(name)
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'GiftNotOpen', note })
    expect(outcome.block).not.toBeNull()
    expect(node.sent.map((s) => s.method)).toEqual(['eth_call'])
  })

  it('says so when the node does not offer the simulation', async () => {
    const { outcome } = await rerun('bnb-claim_ok', (e) => [at(e, 0), rpcError({ code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' })])
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'method_refused' })
  })

  it('says so when the node rate-limits, by status or by error code', async () => {
    const byStatus = await rerun('bnb-claim_ok', () => [{ method: 'eth_call', status: 429, body: 'Too Many Requests' }])
    expect(byStatus.outcome.reason).toBe('rate_limited')
    // Base's public node, word for word, when it is over its limit.
    const byCode = await rerun('base-claim_ok', (e) => [at(e, 0), rpcError({ code: -32011, message: 'request limit reached' })])
    expect(byCode.outcome.reason).toBe('rate_limited')
  })

  it('gives up on a node that has not answered in 8 seconds', async () => {
    vi.useFakeTimers()
    let settled = false
    const pending = runBreak('bnb', 'claim_ok', { fetchFn: () => new Promise<Response>(() => {}) }).then((outcome) => {
      settled = true
      return outcome
    })
    await vi.advanceTimersByTimeAsync(7_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toMatchObject({ result: 'unavailable', reason: 'timeout', note: 'The public node did not answer within 8 seconds.' })
  })

  it('says so when the node cannot be reached', async () => {
    const outcome = await runBreak('bnb', 'claim_ok', { fetchFn: () => Promise.reject(new TypeError('fetch failed')) })
    expect(outcome.reason).toBe('unreachable')
  })

  it('refuses an answer for another chain', async () => {
    const { outcome } = await rerun('bnb-claim_ok', (e) => [withAnswer(at(e, 0), 2, 1n)])
    expect(outcome.reason).toBe('wrong_chain')
  })

  it('shows no refusal when its own stand-in did not take', async () => {
    const expiredReply = at(recorded('bnb-claim_expired'), 1)
    for (const errorName of ['BadApproval', 'BadKeySignature', 'ApproverStopped']) {
      const { outcome } = await rerun('bnb-claim_ok', (e) => [at(e, 0), withRevert(expiredReply, selector('GiftExpired'), selector(errorName))])
      expect(outcome).toMatchObject({ result: 'unavailable', reason: 'stand_in_failed' })
    }
  })

  it('carries a real stop into the simulation, and does not show the ordinary claim it refuses as an attack stopped', async () => {
    const stoppedReply = withRevert(at(recorded('base-claim_expired'), 1), selector('GiftExpired'), selector('ApproverStopped'))
    const { outcome, node } = await rerun('base-claim_ok', (e) => [withAnswer(at(e, 0), 5, 1n), stoppedReply])
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'disagreement', moved: [] })
    const diff = Object.values(simulatedBlock(node.sent).stateOverrides ?? {}).flatMap((o) => Object.entries(o.stateDiff))
    expect(diff).toContainEqual([pad(toHex(14n), { size: 32 }), pad(toHex(1n << 224n), { size: 32 })])
  })

  it("never shows a stranger's take-back or a wrong key's hand-back as going through", async () => {
    const success = at(recorded('base-refund_after_expiry'), 1)
    for (const name of ['base-take_back_stranger', 'base-decline_wrong_key']) {
      const { outcome } = await rerun(name, (e) => [at(e, 0), success])
      expect(outcome).toMatchObject({ result: 'unavailable', reason: 'bad_answer' })
    }
  })

  it('refuses an address that does not parse without calling the node', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    const outcome = await runBreak('bnb', 'claim_ok', { fetchFn, recipient: '0x1234' })
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'bad_input' })
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('the one way out to the network (B1, B5)', () => {
  it('lets through only reads to the named node, six at most, one at a time', async () => {
    const node = 'https://bsc-dataseed.bnbchain.org'
    const reply = () => new Response('{"jsonrpc":"2.0","id":1,"result":"0x"}', { status: 200 })
    const send = vi.fn<typeof fetch>(async () => reply())
    const request = (method: string) => ({ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }) })
    const bounded = boundedFetch(send, node)
    for (const method of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'eth_getStorageAt']) {
      await expect(bounded(node, request(method))).rejects.toMatchObject({ kind: 'not_allowed' })
    }
    await expect(bounded('https://moigift.site/api/claim', request('eth_call'))).rejects.toMatchObject({ kind: 'not_allowed' })
    expect(send).not.toHaveBeenCalled()

    let release: (r: Response) => void = () => {}
    const slow = boundedFetch(async () => new Promise<Response>((resolve) => (release = resolve)), node)
    const first = slow(node, request('eth_call'))
    await expect(slow(node, request('eth_call'))).rejects.toMatchObject({ kind: 'budget' })
    release(reply())
    await first

    for (let i = 0; i < 6; i += 1) await bounded(node, request(i % 2 === 0 ? 'eth_call' : 'eth_simulateV1'))
    await expect(bounded(node, request('eth_call'))).rejects.toMatchObject({ kind: 'budget' })
    expect(send).toHaveBeenCalledTimes(6)
  })
})

describe('readBreakGift', () => {
  const recordedBlockTime = (f: Fixture): bigint =>
    decodeFunctionResult({ abi: parseAbi(['function getCurrentBlockTimestamp() view returns (uint256 timestamp)']), functionName: 'getCurrentBlockTimestamp', data: answerOf(f, 1) })

  it('reads the BNB demo gift and its token at one block', async () => {
    const f = fixture('bnb-readBreakGift')
    vi.stubGlobal('fetch', replay(f.exchanges).fetchFn)
    expect(plain(await readBreakGift('bnb'))).toEqual({ ...(f.value as object), time: recordedBlockTime(f).toString() })
  })

  it('returns the block time of the block it read, as the recorded block reported it', async () => {
    const f = fixture('bnb-readBreakGift')
    vi.stubGlobal('fetch', replay(f.exchanges).fetchFn)
    const read = await readBreakGift('bnb')
    // 13:55:47 UTC on 30 November 2026, the second the fixture was recorded.
    expect(recordedBlockTime(f)).toBe(1_796_046_947n)
    expect(read?.time).toBe(1_796_046_947n)
    expect(read?.state).toBe('Open')
  })

  it('is null, without a node call, on a chain with no demo gift (Base in this test config)', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchFn)
    expect(await readBreakGift('base')).toBeNull()
    expect(fetchFn).not.toHaveBeenCalled()
  })
})
