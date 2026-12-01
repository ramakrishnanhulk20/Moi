// Not covered here: Coinbase's real paymaster, a real passkey wallet, the live store and its Lua scripts (the
// fake store below runs a copy of each in TypeScript), Coinbase's own allowlist, whether a sender really is a
// Coinbase Smart Wallet, which the route does not check, and how a live wallet writes its Builder Code suffix
// beyond the one suffix recorded from the chain. The version 3 purchase is signed by a throwaway approver key that
// stands in for the record's, and the vault's own checks on a purchase (key proof, windows, the pool) are not run.
// These tests hold the route to its rules with stand-ins for the upstream, the store and the rate limiter: what is
// forwarded, what is refused before anything leaves the server, the one suffix a wallet may add after the batch,
// how the daily limits count, and that the upstream's URL is never shown.
import { swapRouterAbi } from '@moi/base/abi/aero'
import { AERO_SWAP_ROUTER, BASE_USDC } from '@moi/base/aero'
import { DATA_SUFFIX, withBuilderCode, withoutBuilderCode } from '@moi/base/builderCode'
import { loadMainnetDeployment } from '@moi/base/deployment'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { allowanceBatch, withAlignedBuilderCode, type AllowanceBatch } from '@moi/base/escrow/buyCalls'
import type { Limiters } from '@moi/base/ratelimit'
import { giftCallData } from '@moi/base/send'
import { LAUNCH_STOCKS } from '@moi/base/stocks'
import type { StoreRedis } from '@moi/base/store'
import { loadBaseEscrowRecord } from '@moi/escrow/records'
import { keyProofTypedData, moiDomain, poolRoute, serverOkTypedData, termsHash, type GiftTerms } from '@moi/escrow/typedData'
import { encodeFunctionData, erc20Abi, getAddress, maxUint256, parseAbi, size, stringToHex, zeroAddress, type Address, type Hex } from 'viem'
import { entryPoint06Address, entryPoint07Address } from 'viem/account-abstraction'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PAYMASTER_SCRIPTS,
  SPONSOR_DEADLINE_MARGIN_SECONDS,
  answerPaymaster,
  answerSponsorStatus,
  paymasterSetup,
  type PaymasterDeps,
  type PaymasterLogLine,
  type PaymasterSetup,
} from '../src/server/paymaster.ts'

// The marker throws outside a React server build; vitest hoists this above the imports.
vi.mock('server-only', () => ({}))

// One test makes the version 3 record fail to load; every other read gets the real record.
const escrowRecord = vi.hoisted(() => ({ fails: false }))
vi.mock('@moi/escrow/records', async (importOriginal) => {
  const real = await importOriginal<typeof import('@moi/escrow/records')>()
  return {
    ...real,
    loadBaseEscrowRecord: () => {
      if (escrowRecord.fails) throw new Error(`${real.RECORD_FILES.baseEscrow} is not a version 3 Base vault record`)
      return real.loadBaseEscrowRecord()
    },
  }
})

const at = (byte: string) => getAddress(`0x${byte.repeat(20)}`)
const deployment = loadMainnetDeployment()
if (deployment === null) throw new Error('The Base mainnet vault is not deployed.')
const VAULT = deployment.vault
const STOCK = LAUNCH_STOCKS[0]
const OTHER_STOCK = LAUNCH_STOCKS[1]
if (STOCK === undefined || OTHER_STOCK === undefined) throw new Error('The launch list is too short.')
const SENDER = at('ab')
const SECOND_SENDER = at('cd')
const STRANGER = at('5e')
const UNLISTED = at('b3')
const SECRET = 'k3yS3cr3tPaymasterTok3n'
const UPSTREAM_URL = `https://api.developer.coinbase.com/rpc/v1/base/${SECRET}`
const USDC_IN = 25_000_000n
const MIN_OUT = 90_000_000n
const DEADLINE = 1_800_000_300n
const EXPIRY = 1_800_604_800n
const KEY_PROOF = `0x${'11'.repeat(65)}` as Hex
const INIT_CODE = `0x0ba5ed0c6aa8c49038f819e587e2633c4a9f428a${'3f'.repeat(68)}` as Hex
const PAYMASTER_AND_DATA = `0x${'2f'.repeat(20)}${'ab'.repeat(40)}` as Hex
const NOW = Date.UTC(2026, 10, 25, 12, 0, 0)
const DAY_MS = 86_400_000
const ESCROW = loadBaseEscrowRecord()
const ESCROW_VAULT = ESCROW.address
const ESCROW_DOMAIN = moiDomain(8453, ESCROW_VAULT)
// Fresh on every run, so no key is ever written down. APPROVER stands in for the record's approver.
const APPROVER = privateKeyToAccount(generatePrivateKey())
const IMPOSTOR = privateKeyToAccount(generatePrivateKey())
const CLAIM_KEY = privateKeyToAccount(generatePrivateKey())
const NOW_SECONDS = BigInt(NOW / 1000)
const BUY_DEADLINE = NOW_SECONDS + 300n
const NOTE = stringToHex('for your birthday')

// Written from the Solidity signature, not copied from the route, so a wrong copy of the wallet's ABI shows.
const walletAbi = parseAbi([
  'function executeBatch((address target, uint256 value, bytes data)[] calls)',
  'function execute(address target, uint256 value, bytes data)',
])

type Call = { target: Address; value: bigint; data: Hex }
type Tamper = Partial<{ sender: Address; stock: Address; recipient: Address; usdcSpender: Address; stockSpender: Address; giftToken: Address }>

// Built as the server builds a gift: the purchase as quote.ts encodes it, the gift by send.ts's own giftCallData,
// each with Moi's Builder Code after the encoding.
function giftCalls(t: Tamper = {}): Call[] {
  const stock = t.stock ?? STOCK!.token
  const usdcAllow = withBuilderCode(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [t.usdcSpender ?? AERO_SWAP_ROUTER, USDC_IN] }))
  const purchase = withBuilderCode(
    encodeFunctionData({
      abi: swapRouterAbi,
      functionName: 'exactInputSingle',
      args: [
        {
          tokenIn: BASE_USDC,
          tokenOut: stock,
          tickSpacing: 10,
          recipient: t.recipient ?? t.sender ?? SENDER,
          deadline: DEADLINE,
          amountIn: USDC_IN,
          amountOutMinimum: MIN_OUT,
          sqrtPriceLimitX96: 0n,
        },
      ],
    }),
  )
  const made = giftCallData(
    {
      token: t.giftToken ?? stock,
      amountPerSlot: MIN_OUT / 2n,
      keyProof: KEY_PROOF,
      terms: { slots: 2, claimKey: STRANGER, opensAt: 0n, expiry: EXPIRY, gateToken: zeroAddress, gateMin: 0n, sealedNote: '0x' },
    },
    t.stockSpender ?? VAULT,
  )
  return [
    { target: BASE_USDC, value: 0n, data: usdcAllow },
    { target: AERO_SWAP_ROUTER, value: 0n, data: purchase },
    { target: stock, value: 0n, data: made.approve },
    { target: VAULT, value: 0n, data: made.create },
  ]
}

const batch = (calls: Call[]) => encodeFunctionData({ abi: walletAbi, functionName: 'executeBatch', args: [calls] })

function userOperation(callData: Hex, sender: Address = SENDER, extra: Record<string, string> = {}) {
  return {
    sender,
    nonce: '0x0',
    initCode: INIT_CODE,
    callData,
    callGasLimit: '0x0',
    verificationGasLimit: '0x0',
    preVerificationGas: '0x0',
    maxFeePerGas: '0x3b9aca00',
    maxPriorityFeePerGas: '0xf4240',
    paymasterAndData: '0x',
    signature: `0x${'00'.repeat(65)}`,
    ...extra,
  }
}

function rpc(method: string, operation: unknown, more: Partial<{ id: unknown; entryPoint: unknown; chainId: unknown; context: unknown }> = {}) {
  const params: unknown[] = [operation, more.entryPoint ?? entryPoint06Address, more.chainId ?? '0x2105']
  if (Object.hasOwn(more, 'context')) params.push(more.context)
  return { jsonrpc: '2.0', id: Object.hasOwn(more, 'id') ? more.id : 1, method, params }
}

const stub = (calls: Call[] = giftCalls(), sender: Address = SENDER) => rpc('pm_getPaymasterStubData', userOperation(batch(calls), sender))
const real = (calls: Call[] = giftCalls(), sender: Address = SENDER) => rpc('pm_getPaymasterData', userOperation(batch(calls), sender), { context: null })

// The count script and the read script, run in TypeScript on the same keys and arguments.
class CountingRedis {
  counts = new Map<string, number>()
  down = false

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    if (this.down) throw new Error('store down')
    if (script === PAYMASTER_SCRIPTS.read) return keys.map((key) => String(this.counts.get(key) ?? 0))
    if (script !== PAYMASTER_SCRIPTS.count) throw new Error('unknown script')
    const [mine = '', all = ''] = keys
    const [perSender = 0, total = 0] = args.map(Number)
    if ((this.counts.get(mine) ?? 0) >= perSender) return 'sender_limit'
    if ((this.counts.get(all) ?? 0) >= total) return 'daily_limit'
    this.counts.set(mine, (this.counts.get(mine) ?? 0) + 1)
    this.counts.set(all, (this.counts.get(all) ?? 0) + 1)
    return 'counted'
  }
}

function limiters(allow: () => boolean = () => true): Limiters {
  const one = { limit: async () => ({ success: allow(), limit: 30, remaining: 0, reset: 0, pending: Promise.resolve() }) }
  return { client: one, clientAggregate: one, clientIpv4Aggregate: one, identity: one, gift: one, send: one } as unknown as Limiters
}

let redis: CountingRedis
let deps: PaymasterDeps
let upstream: (body: string, signal: AbortSignal | undefined) => Promise<Response>
let sent: Array<{ url: string; body: string }>
const UPSTREAM_RESULT = { paymasterAndData: PAYMASTER_AND_DATA, sponsor: { name: 'Moi', icon: 'https://moi.example/icon.png' }, isFinal: false }

beforeEach(() => {
  redis = new CountingRedis()
  deps = {
    upstreamUrl: UPSTREAM_URL,
    perSender: 5,
    total: 200,
    vault: VAULT,
    escrowVault: ESCROW_VAULT,
    escrowApprover: APPROVER.address,
    store: { redis: redis as unknown as StoreRedis, prefix: 'moi:test:' },
    limiters: limiters(),
    now: () => NOW,
    timeoutMs: 1_000,
  }
  sent = []
  upstream = async (body) => Response.json({ jsonrpc: '2.0', id: (JSON.parse(body) as { id: unknown }).id, result: UPSTREAM_RESULT })
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: String(init?.body) })
    return upstream(String(init?.body), init?.signal ?? undefined)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  escrowRecord.fails = false
})

function post(body: unknown, raw?: string): Request {
  return new Request('http://localhost/api/base/paymaster', { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) })
}

// Every reply and every log line in this file passes through here, and none may show the upstream's URL.
function neverShown(texts: readonly string[]): void {
  for (const text of texts) {
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('api.developer.coinbase.com')
  }
}

type Asked = { status: number; json: Record<string, unknown>; lines: PaymasterLogLine[]; headers: Headers }

async function ask(body: unknown, o: Partial<{ raw: string; deps: Partial<PaymasterDeps>; ip: string; setup: PaymasterSetup }> = {}): Promise<Asked> {
  const lines: PaymasterLogLine[] = []
  const setup = o.setup ?? { kind: 'ready', deps: { ...deps, ...o.deps } }
  const response = await answerPaymaster(post(body, o.raw), setup, { headers: new Headers(), clientIp: o.ip ?? '203.0.113.7' }, (line) => lines.push(line))
  const text = await response.text()
  neverShown([text, ...lines.map((line) => JSON.stringify(line))])
  return { status: response.status, json: JSON.parse(text) as Record<string, unknown>, lines, headers: response.headers }
}

async function status(query = '', o: Partial<{ deps: Partial<PaymasterDeps>; setup: PaymasterSetup }> = {}): Promise<Asked> {
  const lines: PaymasterLogLine[] = []
  const setup = o.setup ?? { kind: 'ready', deps: { ...deps, ...o.deps } }
  const response = await answerSponsorStatus(new Request(`http://localhost/api/base/paymaster${query}`), setup, (line) => lines.push(line))
  const text = await response.text()
  neverShown([text, ...lines.map((line) => JSON.stringify(line))])
  return { status: response.status, json: JSON.parse(text) as Record<string, unknown>, lines, headers: response.headers }
}

const errorOf = (asked: Asked) => asked.json.error as { code: number; message: string }

describe('a real gift', () => {
  it('forwards the stub request exactly as sent and returns the upstream result unchanged', async () => {
    const body = rpc('pm_getPaymasterStubData', userOperation(batch(giftCalls())), { id: 'moi-7' })
    const asked = await ask(body)
    expect(asked.status).toBe(200)
    expect(asked.headers.get('cache-control')).toBe('no-store')
    expect(asked.json).toEqual({ jsonrpc: '2.0', id: 'moi-7', result: UPSTREAM_RESULT })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe(UPSTREAM_URL)
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual(body)
    expect(asked.lines).toEqual([{ event: 'paymaster', decision: 'forwarded', method: 'pm_getPaymasterStubData', sender: SENDER }])
  })

  it('forwards the real request for a wallet already deployed, with its context, and counts it once', async () => {
    const body = rpc('pm_getPaymasterData', userOperation(batch(giftCalls()), SENDER, { initCode: '0x' }), { id: 3, context: {} })
    const asked = await ask(body)
    expect(asked.json).toEqual({ jsonrpc: '2.0', id: 3, result: UPSTREAM_RESULT })
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual(body)
    expect([...redis.counts.values()]).toEqual([1, 1])
  })
})

type Refusal = Readonly<{ name: string; body: () => unknown; code: string; rpc: number; decision: string }>

const slipped = (): Call[] => {
  const calls = giftCalls()
  const create = calls[3] as Call
  calls[3] = { ...create, data: withBuilderCode(`${withoutBuilderCode(create.data) as Hex}${'00'.repeat(32)}` as Hex) }
  return calls
}
const valued = (): Call[] => giftCalls().map((call, i) => (i === 1 ? { ...call, value: 1n } : call))
const unsuffixed = (): Call[] => giftCalls().map((call, i) => (i === 0 ? { ...call, data: withoutBuilderCode(call.data) as Hex } : call))
const single = () => encodeFunctionData({ abi: walletAbi, functionName: 'execute', args: [BASE_USDC, 0n, (giftCalls()[0] as Call).data] })

const REFUSALS: readonly Refusal[] = [
  { name: 'a fifth call', body: () => real([...giftCalls(), giftCalls()[0] as Call]), code: 'not_a_moi_gift', rpc: -32602, decision: 'call_count' },
  { name: 'three calls', body: () => real(giftCalls().slice(0, 3)), code: 'not_a_moi_gift', rpc: -32602, decision: 'call_count' },
  { name: 'a swap paying another recipient', body: () => real(giftCalls({ recipient: STRANGER })), code: 'not_a_moi_gift', rpc: -32602, decision: 'swap_recipient' },
  { name: 'a stock not on the list', body: () => real(giftCalls({ stock: UNLISTED })), code: 'not_a_moi_gift', rpc: -32602, decision: 'swap_stock' },
  { name: 'a USDC approve to another spender', body: () => real(giftCalls({ usdcSpender: STRANGER })), code: 'not_a_moi_gift', rpc: -32602, decision: 'usdc_spender' },
  { name: 'a stock approve to another spender', body: () => real(giftCalls({ stockSpender: STRANGER })), code: 'not_a_moi_gift', rpc: -32602, decision: 'stock_spender' },
  { name: 'a createGift for a different token', body: () => real(giftCalls({ giftToken: OTHER_STOCK.token })), code: 'not_a_moi_gift', rpc: -32602, decision: 'gift_token' },
  { name: 'a call with value', body: () => real(valued()), code: 'not_a_moi_gift', rpc: -32602, decision: 'call_value' },
  { name: 'data without the Builder Code', body: () => real(unsuffixed()), code: 'not_a_moi_gift', rpc: -32602, decision: 'builder_code' },
  { name: 'bytes slipped before the Builder Code', body: () => real(slipped()), code: 'not_a_moi_gift', rpc: -32602, decision: 'gift_call' },
  { name: 'a single execute instead of the batch', body: () => rpc('pm_getPaymasterData', userOperation(single())), code: 'not_a_moi_gift', rpc: -32602, decision: 'not_execute_batch' },
  { name: 'bytes after the batch', body: () => rpc('pm_getPaymasterData', userOperation(`${batch(giftCalls())}ab` as Hex)), code: 'not_a_moi_gift', rpc: -32602, decision: 'not_execute_batch' },
  { name: 'another chainId', body: () => rpc('pm_getPaymasterData', userOperation(batch(giftCalls())), { chainId: '0x14a34' }), code: 'wrong_chain', rpc: -32602, decision: 'wrong_chain' },
  { name: 'another entryPoint', body: () => rpc('pm_getPaymasterData', userOperation(batch(giftCalls())), { entryPoint: entryPoint07Address }), code: 'wrong_entry_point', rpc: -32602, decision: 'wrong_entry_point' },
  { name: 'a v0.7 user operation', body: () => rpc('pm_getPaymasterData', userOperation(batch(giftCalls()), SENDER, { factory: VAULT })), code: 'bad_user_operation', rpc: -32602, decision: 'bad_user_operation' },
  { name: 'an unknown method', body: () => rpc('eth_sendUserOperation', userOperation(batch(giftCalls()))), code: 'method_not_found', rpc: -32601, decision: 'method_not_found' },
  { name: 'a batch body', body: () => [real()], code: 'bad_request', rpc: -32600, decision: 'batch' },
]

describe('anything else', () => {
  it.each(REFUSALS)('refuses $name with a fixed code and never forwards it', async ({ body, code, rpc: rpcCode, decision }) => {
    const asked = await ask(body())
    expect(asked.status).toBe(200)
    expect(errorOf(asked)).toEqual({ code: rpcCode, message: code })
    expect(asked.lines).toHaveLength(1)
    expect(asked.lines[0]?.decision).toBe(decision)
    expect(sent).toHaveLength(0)
    expect(redis.counts.size).toBe(0)
  })

  it('refuses an oversized body before reading it as a request', async () => {
    const body = rpc('pm_getPaymasterStubData', userOperation(batch(giftCalls()), SENDER, { signature: `0x${'00'.repeat(9_000)}` }))
    const asked = await ask(body)
    expect(asked.status).toBe(413)
    expect(asked.json).toEqual({ kind: 'refused', code: 'bad_request' })
    expect(asked.lines).toEqual([{ event: 'paymaster', decision: 'bad_body' }])
    expect(sent).toHaveLength(0)
  })

  it('refuses a caller over its request ceiling, or one the platform gave no address for', async () => {
    const limited = await ask(stub(), { deps: { limiters: limiters(() => false) } })
    expect(errorOf(limited).message).toBe('rate_limited')
    const nameless = await ask(stub(), { ip: '' })
    expect(errorOf(nameless).message).toBe('rate_limited')
    expect(nameless.lines[0]?.decision).toBe('no_client_address')
    expect(sent).toHaveLength(0)
  })

  it('refuses the real request when the store does not answer', async () => {
    redis.down = true
    const asked = await ask(real())
    expect(errorOf(asked).message).toBe('store_unavailable')
    expect(sent).toHaveLength(0)
  })
})

const MARKER = '8021'.repeat(8)

// ERC-8021 schema 0 as a wallet writes it: the codes joined by commas, their length in one byte, schema id 0 and
// the marker. `length` and `schema` write a frame that lies about what it holds.
function suffixOf(codes: string, o: Partial<{ length: number; schema: string }> = {}): Hex {
  const text = stringToHex(codes)
  return `${text}${(o.length ?? size(text)).toString(16).padStart(2, '0')}${o.schema ?? '00'}${MARKER}` as Hex
}

// The suffix that closes the user operation's call data in Base mainnet transaction
// 0x453fd208013726324b110196a014b892e3a03131a4adc93cd4632cc02f90c51c, from a Coinbase Smart Wallet: another app's
// code and the wallet's own bc_mnip merged into one suffix, written after the executeBatch's zero padding.
const ON_CHAIN_SUFFIX: Hex = '0x62635f646933706b6e6a312c62635f6d6e6970130080218021802180218021802180218021'
// The same shape naming Moi, as that wallet writes it when a Moi batch asks for the Builder Code.
const MERGED_SUFFIX = suffixOf('bc_p21amm1z,bc_mnip')
const SUFFIX_64 = suffixOf(`bc_p21amm1z,bc_${'x'.repeat(31)}`)
const SUFFIX_65 = suffixOf(`bc_p21amm1z,bc_${'x'.repeat(32)}`)
// Moi's code in the other two schemas, as ox 1.8.18 writes them; ox reads Moi's code back from the first.
const SCHEMA_1_SUFFIX: Hex = `0x000000bc7e6457e610fe52dcc0ca5b3ce59c8e8021050262635f703231616d6d317a0b01${MARKER}`
const SCHEMA_2_SUFFIX: Hex = `0xa161616b62635f703231616d6d317a000f02${MARKER}`

const endedWith = (suffix: Hex) => `${batch(giftCalls())}${suffix.slice(2)}` as Hex

// A refusal's request with the merged suffix after its call data, as a wallet that honours Moi's ask sends it.
function suffixedRequest(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(suffixedRequest)
  const request = body as { params: [{ callData: Hex }, ...unknown[]] }
  const [operation, ...rest] = request.params
  return { ...request, params: [{ ...operation, callData: `${operation.callData}${MERGED_SUFFIX.slice(2)}` }, ...rest] }
}

const ALLOWED_SUFFIXES: ReadonlyArray<Readonly<{ name: string; suffix: Hex }>> = [
  { name: "Moi's own suffix", suffix: DATA_SUFFIX },
  { name: "Moi's code merged with the wallet's bc_mnip, as the Coinbase wallet writes it", suffix: MERGED_SUFFIX },
  { name: "the wallet's code first", suffix: suffixOf('bc_mnip,bc_p21amm1z') },
  { name: 'a suffix of exactly 64 bytes naming Moi', suffix: SUFFIX_64 },
]

const REFUSED_SUFFIXES: ReadonlyArray<Readonly<{ name: string; suffix: Hex }>> = [
  { name: 'the suffix seen on chain, which names another app and the wallet but not Moi', suffix: ON_CHAIN_SUFFIX },
  { name: "the wallet's own code alone", suffix: suffixOf('bc_mnip') },
  { name: "codes that only look like Moi's", suffix: suffixOf('BC_P21AMM1Z,bc_p21amm1zz') },
  { name: 'a suffix of 65 bytes naming Moi', suffix: SUFFIX_65 },
  { name: 'a longer suffix naming Moi', suffix: suffixOf(`bc_p21amm1z,${'bc_mnip,'.repeat(10)}bc_mnip`) },
  { name: "a stray byte after Moi's suffix", suffix: `${DATA_SUFFIX}ab` },
  { name: "a stray byte between the batch and Moi's suffix", suffix: `0xab${DATA_SUFFIX.slice(2)}` },
  { name: "Moi's suffix twice", suffix: `${DATA_SUFFIX}${DATA_SUFFIX.slice(2)}` },
  { name: 'schema 1 naming Moi with a registry', suffix: SCHEMA_1_SUFFIX },
  { name: 'schema 2 naming Moi as its app', suffix: SCHEMA_2_SUFFIX },
  { name: 'an unknown schema around Moi', suffix: suffixOf('bc_p21amm1z', { schema: '07' }) },
  { name: 'a length that runs into the batch', suffix: suffixOf('bc_p21amm1z', { length: 20 }) },
  { name: 'a length shorter than the codes', suffix: suffixOf('bc_p21amm1z', { length: 5 }) },
  { name: 'a length past the cap', suffix: suffixOf('bc_p21amm1z', { length: 255 }) },
  { name: 'no codes at all', suffix: suffixOf('') },
  { name: 'an empty code beside Moi', suffix: suffixOf('bc_p21amm1z,') },
  { name: 'two commas in a row', suffix: suffixOf('bc_p21amm1z,,bc_mnip') },
  { name: 'a code with a space in it', suffix: suffixOf('bc_p21amm1z, bc_mnip') },
  { name: 'a code outside ASCII', suffix: suffixOf('bc_p21amm1z,bc_é') },
  { name: 'the marker alone', suffix: `0x${MARKER}` },
]

describe('a suffix the wallet adds after the batch', () => {
  it('is built here byte for byte as ox and the chain write it', () => {
    expect(suffixOf('bc_p21amm1z')).toBe(DATA_SUFFIX)
    expect(suffixOf('bc_di3pknj1,bc_mnip')).toBe(ON_CHAIN_SUFFIX)
    expect(MERGED_SUFFIX).toBe(`0x62635f703231616d6d317a2c62635f6d6e69701300${MARKER}`)
    expect([size(DATA_SUFFIX), size(MERGED_SUFFIX), size(SUFFIX_64), size(SUFFIX_65)]).toEqual([29, 37, 64, 65])
  })

  it.each(ALLOWED_SUFFIXES)('allows $name, and forwards the request with the suffix still on', async ({ suffix }) => {
    const stubBody = rpc('pm_getPaymasterStubData', userOperation(endedWith(suffix)))
    const realBody = rpc('pm_getPaymasterData', userOperation(endedWith(suffix)), { context: null })
    expect((await ask(stubBody)).json.result).toEqual(UPSTREAM_RESULT)
    expect((await ask(realBody)).json.result).toEqual(UPSTREAM_RESULT)
    expect(sent.map(({ body }) => JSON.parse(body) as unknown)).toEqual([stubBody, realBody])
    expect([...redis.counts.values()]).toEqual([1, 1])
  })

  it.each(REFUSED_SUFFIXES)('refuses $name', async ({ suffix }) => {
    const asked = await ask(rpc('pm_getPaymasterData', userOperation(endedWith(suffix)), { context: null }))
    expect(errorOf(asked)).toEqual({ code: -32602, message: 'not_a_moi_gift' })
    expect(asked.lines[0]?.decision).toBe('not_execute_batch')
    expect(sent).toHaveLength(0)
    expect(redis.counts.size).toBe(0)
  })

  it.each(REFUSALS)('still refuses $name when the wallet adds the merged suffix', async ({ body, code, rpc: rpcCode, decision }) => {
    const asked = await ask(suffixedRequest(body()))
    expect(errorOf(asked)).toEqual({ code: rpcCode, message: code })
    expect(asked.lines).toHaveLength(1)
    expect(asked.lines[0]?.decision).toBe(decision)
    expect(sent).toHaveLength(0)
    expect(redis.counts.size).toBe(0)
  })
})

type BuyChange = Partial<{ payer: Address; token: Address; deadline: bigint; signer: PrivateKeyAccount; signedMinOut: bigint }>

// Built as the server builds a version 3 purchase: buyCalls' allowanceBatch, carrying a ServerOk the approver signed over
// the purchase. `signer` and `signedMinOut` sign something other than what the batch carries.
async function purchase(c: BuyChange = {}): Promise<AllowanceBatch> {
  const payer = c.payer ?? SENDER
  const deadline = c.deadline ?? BUY_DEADLINE
  const route = poolRoute(STOCK!.tickSpacing)
  const terms: GiftTerms = { token: c.token ?? STOCK!.token, slots: 2, opensAt: 0n, expiry: EXPIRY, gateToken: zeroAddress, gateMin: 0n, claimKey: CLAIM_KEY.address }
  const keyProof = await CLAIM_KEY.signTypedData(keyProofTypedData(ESCROW_DOMAIN, payer))
  const signed = { payer, terms: termsHash(terms, NOTE), amountIn: USDC_IN, minStockOut: c.signedMinOut ?? MIN_OUT, route, deadline }
  const serverOk = await (c.signer ?? APPROVER).signTypedData(serverOkTypedData(ESCROW_DOMAIN, signed))
  return allowanceBatch({ vault: ESCROW_VAULT, terms, note: NOTE, keyProof, payer, amountIn: USDC_IN, minStockOut: MIN_OUT, route, deadline, serverOk })
}

const walletCallsOf = (made: AllowanceBatch): Call[] => made.calls.map(({ to, value, data }) => ({ target: to, value, data }))
const buyCalls = async (c: BuyChange = {}): Promise<Call[]> => walletCallsOf(await purchase(c))
const approveData = (spender: Address, amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] })

function buyAndGiftData(made: AllowanceBatch, payment: Hex): Hex {
  const [terms, note, keyProof, buy, , serverOk] = made.args
  return encodeFunctionData({ abi: b20GiftVaultAbi, functionName: 'buyAndGift', args: [terms, note, keyProof, buy, payment, serverOk] })
}

// The batch with call `index` changed by `change`, which also sees the purchase it was built from.
async function changed(index: number, change: (call: Call, made: AllowanceBatch) => Call, c: BuyChange = {}): Promise<Call[]> {
  const made = await purchase(c)
  return walletCallsOf(made).map((call, i) => (i === index ? change(call, made) : call))
}

type BuyRefusal = Readonly<{ name: string; decision: string; calls: () => Promise<Call[]> }>

const BUY_REFUSALS: readonly BuyRefusal[] = [
  { name: 'ETH on the purchase call', decision: 'call_value', calls: () => changed(1, (call) => ({ ...call, value: 1n })) },
  { name: 'a third call', decision: 'call_count', calls: async () => [...(await buyCalls()), { target: BASE_USDC, value: 0n, data: approveData(STRANGER, 1n) }] },
  { name: 'the approve sent to another token', decision: 'buy_usdc_target', calls: () => changed(0, (call) => ({ ...call, target: STOCK!.token })) },
  { name: 'an approve that carries the Builder Code', decision: 'buy_usdc_call', calls: () => changed(0, (call) => ({ ...call, data: withBuilderCode(call.data) })) },
  { name: 'an approve to the first vault', decision: 'buy_usdc_spender', calls: () => changed(0, (call) => ({ ...call, data: approveData(VAULT, USDC_IN) })) },
  { name: 'an unlimited approve', decision: 'buy_usdc_amount', calls: () => changed(0, (call) => ({ ...call, data: approveData(ESCROW_VAULT, maxUint256) })) },
  { name: 'the purchase sent to the first vault', decision: 'buy_target', calls: () => changed(1, (call) => ({ ...call, target: VAULT })) },
  {
    name: 'a takeBack in place of the purchase',
    decision: 'buy_call',
    calls: () => changed(1, (call) => ({ ...call, data: withAlignedBuilderCode(encodeFunctionData({ abi: b20GiftVaultAbi, functionName: 'takeBack', args: [1n] })) })),
  },
  {
    name: 'the Builder Code not word-aligned',
    decision: 'buy_builder_code',
    calls: () => changed(1, (call, made) => ({ ...call, data: withBuilderCode(buyAndGiftData(made, '0x')) })),
  },
  {
    name: 'bytes slipped before the Builder Code',
    decision: 'buy_builder_code',
    calls: () => changed(1, (call, made) => ({ ...call, data: withAlignedBuilderCode(`${buyAndGiftData(made, '0x')}ab`) })),
  },
  { name: 'a purchase paid by another wallet', decision: 'buy_payer', calls: () => buyCalls({ payer: STRANGER }) },
  {
    name: 'a payment that is not empty',
    decision: 'buy_payment',
    calls: () => changed(1, (call, made) => ({ ...call, data: withAlignedBuilderCode(buyAndGiftData(made, `0x${'22'.repeat(65)}`)) })),
  },
  { name: 'a stock not on the list', decision: 'buy_stock', calls: () => buyCalls({ token: UNLISTED }) },
  { name: 'a deadline in the past', decision: 'buy_expired', calls: () => buyCalls({ deadline: NOW_SECONDS - 60n }) },
  { name: 'a deadline of this very second', decision: 'buy_expired', calls: () => buyCalls({ deadline: NOW_SECONDS }) },
  { name: 'a deadline one second short of the margin', decision: 'buy_expired', calls: () => buyCalls({ deadline: NOW_SECONDS + 59n }) },
  { name: 'a serverOk signed by another key', decision: 'buy_server_ok', calls: () => buyCalls({ signer: IMPOSTOR }) },
  { name: 'a serverOk for a different minStockOut', decision: 'buy_server_ok', calls: () => buyCalls({ signedMinOut: MIN_OUT - 1n }) },
]

async function refusedAs(calls: Call[], decision: string): Promise<void> {
  const asked = await ask(real(calls))
  expect(errorOf(asked)).toEqual({ code: -32602, message: 'not_a_moi_gift' })
  expect(asked.lines).toEqual([{ event: 'paymaster', decision, method: 'pm_getPaymasterData', sender: SENDER }])
  expect(sent).toHaveLength(0)
  expect(redis.counts.size).toBe(0)
}

describe('a version 3 purchase', () => {
  it('sponsors the v3 purchase batch', async () => {
    const calls = await buyCalls()
    expect(batch(calls).endsWith(MARKER)).toBe(true)
    expect((await ask(stub(calls))).json.result).toEqual(UPSTREAM_RESULT)
    const asked = await ask(real(calls))
    expect(asked.json).toEqual({ jsonrpc: '2.0', id: 1, result: UPSTREAM_RESULT })
    expect(asked.lines).toEqual([{ event: 'paymaster', decision: 'forwarded', method: 'pm_getPaymasterData', sender: SENDER }])
    expect(sent.map(({ body }) => JSON.parse(body) as unknown)).toEqual([stub(calls), real(calls)])
    expect([...redis.counts.values()]).toEqual([1, 1])
  })

  it('sponsors a v3 purchase whose deadline is exactly the margin away', async () => {
    const calls = await buyCalls({ deadline: NOW_SECONDS + SPONSOR_DEADLINE_MARGIN_SECONDS })
    expect((await ask(real(calls))).json.result).toEqual(UPSTREAM_RESULT)
  })

  it('sponsors the v3 batch with a wallet suffix after it', async () => {
    const body = rpc('pm_getPaymasterData', userOperation(`${batch(await buyCalls())}${MERGED_SUFFIX.slice(2)}` as Hex), { context: null })
    const asked = await ask(body)
    expect(asked.json.result).toEqual(UPSTREAM_RESULT)
    expect(asked.lines[0]?.decision).toBe('forwarded')
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual(body)
  })

  it.each(BUY_REFUSALS)('refuses a v3 batch with $name ($decision)', async ({ calls, decision }) => {
    await refusedAs(await calls(), decision)
  })

  it('the four-call batch for the first vault still passes', async () => {
    const asked = await ask(real())
    expect(asked.json.result).toEqual(UPSTREAM_RESULT)
    expect(asked.lines).toEqual([{ event: 'paymaster', decision: 'forwarded', method: 'pm_getPaymasterData', sender: SENDER }])
  })

  it('a v3 batch aimed at the first vault is refused', async () => {
    const calls = (await buyCalls()).map((call, i) => (i === 0 ? { ...call, data: approveData(VAULT, USDC_IN) } : { ...call, target: VAULT }))
    await refusedAs(calls, 'buy_usdc_spender')
  })

  it('a four-call batch aimed at the v3 vault is refused', async () => {
    const calls = giftCalls({ stockSpender: ESCROW_VAULT }).map((call, i) => (i === 3 ? { ...call, target: ESCROW_VAULT } : call))
    await refusedAs(calls, 'stock_spender')
  })
})

describe('the daily limits', () => {
  it('never counts the stub request', async () => {
    for (let i = 0; i < 10; i += 1) expect((await ask(stub())).json.result).toEqual(UPSTREAM_RESULT)
    expect(redis.counts.size).toBe(0)
    for (let i = 0; i < 5; i += 1) expect((await ask(real())).json.result).toEqual(UPSTREAM_RESULT)
    expect(errorOf(await ask(real())).message).toBe('sender_limit')
    expect(sent).toHaveLength(15)
  })

  it('holds each sender to its own count for the UTC day, and starts again the next day', async () => {
    const two = { deps: { perSender: 2 } }
    expect((await ask(real(), two)).json.result).toEqual(UPSTREAM_RESULT)
    expect((await ask(real(), two)).json.result).toEqual(UPSTREAM_RESULT)
    const third = await ask(real(), two)
    expect(errorOf(third)).toEqual({ code: -32005, message: 'sender_limit' })
    expect(third.lines[0]).toEqual({ event: 'paymaster', decision: 'sender_limit', method: 'pm_getPaymasterData', sender: SENDER })
    expect((await ask(real(giftCalls({ sender: SECOND_SENDER }), SECOND_SENDER), two)).json.result).toEqual(UPSTREAM_RESULT)
    expect((await ask(real(), { deps: { perSender: 2, now: () => NOW + DAY_MS } })).json.result).toEqual(UPSTREAM_RESULT)
    expect(sent).toHaveLength(4)
  })

  it('holds every sender together to the day total', async () => {
    const three = { deps: { total: 3 } }
    for (const byte of ['a1', 'a2', 'a3']) {
      expect((await ask(real(giftCalls({ sender: at(byte) }), at(byte)), three)).json.result).toEqual(UPSTREAM_RESULT)
    }
    const fourth = await ask(real(giftCalls({ sender: at('a4') }), at('a4')), three)
    expect(errorOf(fourth)).toEqual({ code: -32005, message: 'daily_limit' })
    expect(sent).toHaveLength(3)
  })
})

describe('the upstream', () => {
  it('turns a timeout into upstream_timeout', async () => {
    upstream = (_body, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason))
      })
    const asked = await ask(stub(), { deps: { timeoutMs: 50 } })
    expect(errorOf(asked)).toEqual({ code: -32603, message: 'upstream_timeout' })
    expect(asked.lines[0]?.decision).toBe('upstream_timeout')
  })

  it('turns an upstream error, a failed status and a reply with no paymaster into upstream_error', async () => {
    upstream = async (body) =>
      Response.json({ jsonrpc: '2.0', id: (JSON.parse(body) as { id: unknown }).id, error: { code: -32002, message: `request denied by ${UPSTREAM_URL}: target address not in allowed contracts` } })
    const refused = await ask(stub())
    expect(errorOf(refused)).toEqual({ code: -32603, message: 'upstream_error' })
    expect(refused.lines[0]).toMatchObject({ decision: 'upstream_error', upstreamCode: -32002 })

    upstream = async () => new Response(`upstream ${UPSTREAM_URL} is down`, { status: 500 })
    const failed = await ask(stub())
    expect(errorOf(failed).message).toBe('upstream_error')
    expect(failed.lines[0]).toMatchObject({ decision: 'upstream_error', upstreamStatus: 500 })

    upstream = async () => Response.json({ jsonrpc: '2.0', id: 1, result: { paymasterAndData: '0x', note: UPSTREAM_URL } })
    expect(errorOf(await ask(stub())).message).toBe('upstream_error')
  })

  it('never shows the upstream URL in a reply or a log line', async () => {
    const shown: string[] = []
    const record = async (asked: Promise<Asked>) => {
      const { json, lines } = await asked
      shown.push(JSON.stringify(json), ...lines.map((line) => JSON.stringify(line)))
    }
    await record(ask(real()))
    upstream = async () => new Response(`no ${UPSTREAM_URL}`, { status: 502 })
    await record(ask(stub()))
    upstream = async () => {
      throw new TypeError(`fetch failed for ${UPSTREAM_URL}`)
    }
    await record(ask(stub()))
    await record(ask(rpc('eth_chainId', {})))
    await record(status(`?sender=${SENDER}`))
    expect(shown.length).toBeGreaterThan(8)
    neverShown(shown)
  })
})

describe('the settings', () => {
  const store = { UPSTASH_REDIS_REST_URL: 'https://example.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'token' }

  it('answers sponsor_unavailable while CDP_PAYMASTER_URL is unset', async () => {
    const setup = paymasterSetup(store)
    expect(setup).toEqual({ kind: 'unavailable', reason: 'unset' })
    const asked = await ask(stub(), { setup })
    expect(asked.status).toBe(503)
    expect(asked.json).toEqual({ kind: 'refused', code: 'sponsor_unavailable' })
    expect(asked.lines).toEqual([{ event: 'paymaster', decision: 'sponsor_unavailable', reason: 'unset' }])
    expect(sent).toHaveLength(0)
  })

  it('sponsors nothing on a malformed setting, and reads the defaults when the limits are blank', () => {
    expect(paymasterSetup({ ...store, CDP_PAYMASTER_URL: 'http://api.developer.coinbase.com/rpc' })).toEqual({ kind: 'unavailable', reason: 'bad_url' })
    expect(paymasterSetup({ ...store, CDP_PAYMASTER_URL: UPSTREAM_URL, PAYMASTER_DAILY_GIFTS_PER_SENDER: 'five' })).toEqual({ kind: 'unavailable', reason: 'bad_per_sender' })
    expect(paymasterSetup({ ...store, CDP_PAYMASTER_URL: UPSTREAM_URL, PAYMASTER_DAILY_GIFTS_TOTAL: '0' })).toEqual({ kind: 'unavailable', reason: 'bad_total' })
    expect(paymasterSetup({ CDP_PAYMASTER_URL: UPSTREAM_URL })).toEqual({ kind: 'unavailable', reason: 'no_store' })
    const ready = paymasterSetup({ ...store, CDP_PAYMASTER_URL: UPSTREAM_URL })
    expect(ready.kind).toBe('ready')
    if (ready.kind === 'ready') expect([ready.deps.perSender, ready.deps.total, ready.deps.vault, ready.deps.timeoutMs]).toEqual([5, 200, VAULT, 10_000])
  })

  it('setup is unavailable with no_escrow when the record fails', async () => {
    const ready = paymasterSetup({ ...store, CDP_PAYMASTER_URL: UPSTREAM_URL })
    expect(ready.kind === 'ready' ? [ready.deps.escrowVault, ready.deps.escrowApprover] : ready).toEqual([ESCROW.address, ESCROW.approver])
    const calls = await buyCalls()
    escrowRecord.fails = true
    const setup = paymasterSetup({ ...store, CDP_PAYMASTER_URL: UPSTREAM_URL })
    expect(setup).toEqual({ kind: 'unavailable', reason: 'no_escrow' })
    const asked = await ask(real(calls), { setup })
    expect(asked.status).toBe(503)
    expect(asked.json).toEqual({ kind: 'refused', code: 'sponsor_unavailable' })
    expect(asked.lines).toEqual([{ event: 'paymaster', decision: 'sponsor_unavailable', reason: 'no_escrow' }])
    expect(sent).toHaveLength(0)
  })
})

describe('the sponsor status', () => {
  it('says unavailable while CDP_PAYMASTER_URL is unset', async () => {
    const setup: PaymasterSetup = { kind: 'unavailable', reason: 'unset' }
    const plain = await status('', { setup })
    expect(plain.status).toBe(200)
    expect(plain.headers.get('cache-control')).toBe('no-store')
    expect(plain.json).toEqual({ kind: 'sponsor', available: false, perSenderLeft: null })
    expect((await status(`?sender=${SENDER}`, { setup })).json).toEqual({ kind: 'sponsor', available: false, perSenderLeft: 0 })
  })

  it("reads a sender's gifts left today without ever counting one", async () => {
    expect((await status()).json).toEqual({ kind: 'sponsor', available: true, perSenderLeft: null })
    expect((await status(`?sender=${SENDER}`)).json).toEqual({ kind: 'sponsor', available: true, perSenderLeft: 5 })
    await ask(real())
    await ask(real())
    for (let i = 0; i < 3; i += 1) expect((await status(`?sender=${SENDER}`)).json).toEqual({ kind: 'sponsor', available: true, perSenderLeft: 3 })
    expect([...redis.counts.values()]).toEqual([2, 2])
    expect((await status(`?sender=${SECOND_SENDER}`)).json).toEqual({ kind: 'sponsor', available: true, perSenderLeft: 5 })
  })

  it('says unavailable once the day total is used up, or when the store does not answer', async () => {
    await ask(real(), { deps: { total: 1 } })
    expect((await status(`?sender=${SENDER}`, { deps: { total: 1 } })).json).toEqual({ kind: 'sponsor', available: false, perSenderLeft: 4 })
    redis.down = true
    const down = await status(`?sender=${SENDER}`)
    expect(down.json).toEqual({ kind: 'sponsor', available: false, perSenderLeft: 0 })
    expect(down.lines[0]?.decision).toBe('store_unavailable')
  })

  it('refuses a sender that is not one checksummed address', async () => {
    const lower = SENDER.toLowerCase()
    expect(lower).not.toBe(SENDER)
    for (const query of ['?sender=abc', `?sender=${lower}`, '?sender=', `?sender=${SENDER}&sender=${SECOND_SENDER}`]) {
      const asked = await status(query)
      expect(asked.status).toBe(400)
      expect(asked.json).toEqual({ kind: 'refused', code: 'bad_request' })
    }
    expect(redis.counts.size).toBe(0)
  })
})
