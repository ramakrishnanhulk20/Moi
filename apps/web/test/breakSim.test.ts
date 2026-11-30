// Not covered here: the /break page itself; whether the public nodes still accept these calls today (the live
// proof in the build notes reruns them); and the live demo gifts' own replies. Every run here supplies its own
// gift: BNB gift 14 and Base Sepolia gift 264 (the same Base vault code), so no test depends on which demo gift is
// live. Node replies are real ones recorded on 27 November 2026 from bsc-dataseed.bnbchain.org, sepolia.base.org
// and mainnet.base.org; the few failure replies are built from them.
import { readFileSync } from 'node:fs'
import { giftVaultAbi as baseVaultAbi } from '@moi/base/abi/giftVault'
import { moiDomain, moiTypes } from '@moi/base/eip712'
import { giftVaultAbi as bnbVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import { CLAIM_TYPES, claimDomain } from '@moi/bnb/gift'
import {
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionResult,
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

// The engine reads this test config in place of the live one: BNB gift 14, whose replies are recorded, and no Base
// gift. The live config is checked on its own, under "the demo gifts".
vi.mock('../src/lib/breakGifts.ts', async (importOriginal) => {
  const live = await importOriginal<typeof import('../src/lib/breakGifts.ts')>()
  return {
    ...live,
    BREAK_GIFTS: Object.freeze({ base: Object.freeze({ ...live.BREAK_GIFTS.base, giftId: null }), bnb: Object.freeze({ ...live.BREAK_GIFTS.bnb, giftId: 14n }) }),
  }
})

const { privateKeyToAccount } = await import('viem/accounts')
const { BREAK_GIFTS, BREAK_RECORDED } = await vi.importActual<typeof import('../src/lib/breakGifts.ts')>('../src/lib/breakGifts.ts')
const { VAULTS } = await import('../src/lib/vaults.ts')
const { boundedFetch, readBreakGift, runBreak, runBreakOn, sanctionedAddress } = await import('../src/lib/breakSim.ts')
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

const simulateParams = (sent: Sent[]) => {
  const call = sent.find((s) => s.method === 'eth_simulateV1')
  if (call === undefined) throw new Error('no simulation was sent')
  return (JSON.parse(call.body) as { params: [{ blockStateCalls: Record<string, unknown>[] }, string] }).params
}

const aggregate3 = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[] returnData)',
])

/** The recorded first read with one of its answers replaced, as a node would give it. */
function withAnswer(exchange: Exchange, index: number, word: bigint): Exchange {
  const reply = JSON.parse(exchange.body) as { result: Hex }
  const answers = decodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', data: reply.result })
  const changed = answers.map((answer, i) => (i === index ? { ...answer, returnData: encodeAbiParameters([{ type: 'uint256' }], [word]) } : answer))
  return { ...exchange, body: JSON.stringify({ ...reply, result: encodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', result: changed }) }) }
}

const at = (exchanges: Exchange[], index: number): Exchange => {
  const exchange = exchanges[index]
  if (exchange === undefined) throw new Error(`no exchange ${index}`)
  return exchange
}

beforeEach(() => {
  minted.keys.length = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the demo gifts', () => {
  it('names Base gift 2 and BNB gift 16 on their mainnet vaults, and the recorded take-backs of Base gift 3 and BNB gift 14', () => {
    expect(BREAK_GIFTS.base).toMatchObject({ chainId: 8453, vault: '0xf97e6c5e16233092a566a619c5e74F2303139C74', giftId: 2n, rpc: 'https://mainnet.base.org' })
    expect(BREAK_GIFTS.bnb).toMatchObject({ chainId: 56, vault: '0x808EB6B3dC1ad50Ca114F5eA9d053BEAd958975C', giftId: 16n, rpc: 'https://bsc-dataseed.bnbchain.org' })
    for (const chain of ['base', 'bnb'] as const) {
      const listed = VAULTS.find((vault) => vault.chainId === BREAK_GIFTS[chain].chainId && vault.live)
      expect(listed?.address).toBe(BREAK_GIFTS[chain].vault)
    }
    expect(BREAK_RECORDED).toEqual({
      base: { txHash: '0xac863703a1381d2c61bb5b03a18906e20af3e519317d5f6942fa7c19bb10e8d7', giftId: 3n, block: 64117755n, at: 1796013926n },
      bnb: { txHash: '0x406fdc2478042537d1a7bcb016ba2c1e3897d5535464f45f0252a11b3909bca3', giftId: 14n, block: 136072320n, at: 1795797681n },
    })
  })
})

describe('runBreak on recorded replies', () => {
  const expected = {
    claim_ok: { result: 'paid', reasons: [null] },
    claim_sanctioned: { result: 'refused', reasons: ['UserSanctioned', 'PolicyForbids'] },
    claim_expired: { result: 'refused', reasons: ['GiftExpired'] },
    refund_after_expiry: { result: 'returned', reasons: [null] },
  } as const

  it.each(['bnb', 'sepolia'].flatMap((chain) => Object.keys(expected).map((scenario) => `${chain}-${scenario}`)))(
    '%s gives the chain\'s answer, at its block, in at most 6 read calls one at a time to the public node',
    async (name) => {
      const { f, outcome, node } = await rerun(name)
      const want = expected[f.scenario]
      expect(plain(outcome)).toEqual(f.outcome)
      expect(outcome.result).toBe(want.result)
      expect(want.reasons).toContain(outcome.reason)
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

  it('runs the configured BNB gift (14 in this test config) through runBreak the same way', async () => {
    const f = fixture('bnb-claim_ok')
    const outcome = await runBreak('bnb', 'claim_ok', { fetchFn: replay(f.exchanges).fetchFn })
    expect(plain(outcome)).toEqual(f.outcome)
  })

  it('moves the clock to one second past expiry only in the expiry scenarios', async () => {
    for (const [name, expiry] of [['bnb-claim_expired', 1795784292n], ['sepolia-refund_after_expiry', 1796108770n]] as const) {
      const { node } = await rerun(name)
      expect(simulateParams(node.sent)[0].blockStateCalls[0]?.blockOverrides).toEqual({ time: toHex(expiry + 1n) })
    }
    const { node } = await rerun('bnb-claim_ok')
    expect(simulateParams(node.sent)[0].blockStateCalls[0]?.blockOverrides).toBeUndefined()
  })

  it('does not move the clock for a gift that has already run out', async () => {
    const { outcome, node } = await rerun('bnb-refund_after_expiry', (e) => [withAnswer(at(e, 0), 1, 1795784292n + 10n), at(e, 1)])
    expect(simulateParams(node.sent)[0].blockStateCalls[0]?.blockOverrides).toBeUndefined()
    expect(outcome.result).toBe('returned')
    expect(outcome.note).toContain('did not need to move')
  })
})

describe('the throwaway keys (B2)', () => {
  it.each(['bnb-claim_ok', 'sepolia-claim_ok'])('%s: the keys appear in no request, their addresses only as stand-ins, their signatures only in the simulation', async (name) => {
    const { f, node } = await rerun(name)
    const base = f.target.chain === 'base'
    expect(minted.keys).toHaveLength(base ? 2 : 1)
    const everything = node.sent.map((s) => s.body.toLowerCase()).join('\n')
    for (const key of minted.keys) expect(everything).not.toContain(key.slice(2).toLowerCase())

    const [simulation, ...reads] = [...node.sent].reverse()
    const params = simulateParams(node.sent)
    const block = params[0].blockStateCalls[0] as { calls: { data: Hex }[]; stateOverrides: Record<string, { stateDiff: Record<string, Hex> }> }
    const standIns = Object.values(block.stateOverrides).flatMap((o) => Object.values(o.stateDiff)).join(' ').toLowerCase()
    const withoutOverrides = JSON.stringify({ ...block, stateOverrides: null }).toLowerCase()
    const addresses = minted.keys.map((key) => privateKeyToAccount(key).address)
    for (const address of addresses) {
      expect(standIns).toContain(address.slice(2).toLowerCase())
      expect(withoutOverrides).not.toContain(address.slice(2).toLowerCase())
      for (const read of reads) expect(read.body.toLowerCase()).not.toContain(address.slice(2).toLowerCase())
    }

    const data = block.calls[0]?.data ?? '0x'
    const gift = BigInt(f.target.giftId ?? 0)
    if (base) {
      const { args } = decodeFunctionData({ abi: baseVaultAbi, data })
      if (args === undefined || args.length !== 5) throw new Error('not a Base claim')
      const [giftId, recipient, keySignature, deadline, approval] = args as readonly [bigint, `0x${string}`, Hex, bigint, Hex]
      const domain = moiDomain(f.target.chainId, f.target.vault)
      expect(await recoverTypedDataAddress({ domain, types: moiTypes, primaryType: 'Claim', message: { giftId, recipient }, signature: keySignature })).toBe(addresses[0])
      expect(await recoverTypedDataAddress({ domain, types: moiTypes, primaryType: 'Approval', message: { giftId, recipient, deadline }, signature: approval })).toBe(addresses[1])
      expect(giftId).toBe(gift)
      for (const read of reads) expect(read.body).not.toContain(keySignature.slice(2))
    } else {
      const { args } = decodeFunctionData({ abi: bnbVaultAbi, data })
      if (args === undefined || args.length !== 3) throw new Error('not a BNB claim')
      const [giftId, recipient, signature] = args as readonly [bigint, `0x${string}`, Hex]
      const domain = claimDomain(f.target.vault, f.target.chainId)
      expect(await recoverTypedDataAddress({ domain, types: CLAIM_TYPES, primaryType: 'Claim', message: { giftId, recipient }, signature })).toBe(addresses[0])
      expect(giftId).toBe(gift)
      for (const read of reads) expect(read.body).not.toContain(signature.slice(2))
    }
    expect(simulation?.method).toBe('eth_simulateV1')
  })
})

describe('a blocked address is shown only when the token list says so (B4)', () => {
  it('pays an address the live list calls clear, even in the sanctioned scenario', async () => {
    const { outcome } = await rerun('sepolia-claim_sanctioned-clear')
    expect(outcome).toMatchObject({ result: 'paid', reason: null, recipient: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96' })
    expect(outcome.note).toContain('does not block this address today')
  })

  it('never shows a list refusal the list does not back', async () => {
    const refused = fixture('sepolia-claim_sanctioned').exchanges
    const { outcome } = await rerun('sepolia-claim_sanctioned-clear', (e) => [at(e, 0), at(e, 1), at(e, 2), at(refused, 3)])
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

describe('unavailable, with a plain note, never a guess', () => {
  const recorded = (name: string) => fixture(name).exchanges
  const rpcError = (error: object, status = 200): Exchange => ({ method: 'eth_simulateV1', status, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error }) })

  it('runs nothing on a chain with no demo gift', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    const noGift: BreakTarget = { ...BREAK_GIFTS.base, chain: 'base', giftId: null }
    const outcome = await runBreakOn(noGift, 'claim_ok', { fetchFn })
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'no_gift', block: null })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it.each(['bnb-gift15-claim_ok', 'base-gift1-claim_ok'])('%s: a gift that is no longer open is not simulated', async (name) => {
    const { outcome, node } = await rerun(name)
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'GiftNotOpen' })
    expect(outcome.block).not.toBeNull()
    expect(outcome.note).toContain('already been claimed')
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
    const byCode = await rerun('sepolia-claim_ok', (e) => [at(e, 0), rpcError({ code: -32011, message: 'request limit reached' })])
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

  it('shows no refusal when its own stand-in key did not take', async () => {
    // The vault's BadSigner (0x61330e93), the answer gift 14 gives a key that is not its own.
    const badSigner = { ...at(recorded('bnb-claim_expired'), 1) }
    badSigner.body = badSigner.body.replaceAll('0xb19ac4e3', '0x61330e93')
    const { outcome } = await rerun('bnb-claim_ok', (e) => [at(e, 0), badSigner])
    expect(outcome).toMatchObject({ result: 'unavailable', reason: 'stand_in_failed' })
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
  // The block time the recorded first read reported: the second answer of its aggregate3 call.
  const recordedBlockTime = (f: Fixture): bigint => {
    const reply = JSON.parse(at(f.exchanges, 0).body) as { result: Hex }
    const answers = decodeFunctionResult({ abi: aggregate3, functionName: 'aggregate3', data: reply.result })
    const time = answers[1]
    if (time === undefined) throw new Error('the recorded read has no block time')
    return decodeFunctionResult({ abi: parseAbi(['function getCurrentBlockTimestamp() view returns (uint256 timestamp)']), functionName: 'getCurrentBlockTimestamp', data: time.returnData })
  }

  it('reads the BNB demo gift and its token at one block', async () => {
    const f = fixture('bnb-readBreakGift')
    vi.stubGlobal('fetch', replay(f.exchanges).fetchFn)
    expect(plain(await readBreakGift('bnb'))).toEqual({ ...(f.value as object), time: recordedBlockTime(f).toString() })
  })

  it('returns the block time of the block it read, as the recorded block reported it', async () => {
    const f = fixture('bnb-readBreakGift')
    vi.stubGlobal('fetch', replay(f.exchanges).fetchFn)
    const read = await readBreakGift('bnb')
    // 06:35:30 UTC on 27 November 2026, the second the fixture was recorded.
    expect(recordedBlockTime(f)).toBe(1_795_761_330n)
    expect(read?.time).toBe(1_795_761_330n)
  })

  it('is null, without a node call, on a chain with no demo gift (Base in this test config)', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchFn)
    expect(await readBreakGift('base')).toBeNull()
    expect(fetchFn).not.toHaveBeenCalled()
  })
})
