// Not covered here: the real Base RPC and the real Upstash store (scratchpad/s12a/base/boot-live.mjs reads both, and
// routes-live.mjs walks the routes on a dev server), the Lua scripts themselves (the fake store below runs a copy of
// each), quoteBuy, simulateBuy and relayBuy (their own suites in chains/base/core; here the chain port stands in for
// them), and the Next.js frame around the handlers (escrowServer.test.ts and escrowBaseRoutes.test.ts).
import {
  encodeAbiParameters,
  getAddress,
  encodeEventTopics,
  keccak256,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChainReads, TokenCheck } from '@moi/escrow/adapter'
import { payerProofTypedData, takePayerProof } from '@moi/escrow/payerProof'
import { loadBaseEscrowRecord } from '@moi/escrow/records'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { minStockOutFloor, venueCheck, type ServerOkLogEntry } from '@moi/escrow/serverOk'
import { keyProofTypedData, moiDomain, poolRoute, receiveWithAuthorizationTypedData, recoverStrict, serverOkDigest, termsHash } from '@moi/escrow/typedData'
import { AERO_CL_FACTORY, BASE_USDC, type MainnetReader } from '@moi/base/aero'
import { clientAddressKeys } from '@moi/base/clientAddress'
import { readPlatformCountry } from '@moi/base/country'
import { DECLARATION_V1_HASH } from '@moi/base/declaration'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { BASE_REGION_RULES } from '@moi/base/escrow/adapter'
import type { BuySimulation } from '@moi/base/escrow/buyCalls'
import type { BuyQuote, BuyQuoteResult } from '@moi/base/escrow/buyQuote'
import type { BuyRelayResult, PurchaseToRelay } from '@moi/base/escrow/relay'
import { failureKind } from '@moi/base/failure'
import type { Limiters } from '@moi/base/ratelimit'
import { RELAYER_LOCK_WAIT_MS } from '@moi/base/relayer'
import { LAUNCH_STOCKS, type Stock } from '@moi/base/stocks'
import { SCRIPTS, type Store, type StoreRedis } from '@moi/base/store'
import { BASE_ALARM_FINAL_BLOCKS, BASE_ALARM_WINDOW_BLOCKS, runBaseAlarm, type BaseAlarmReader } from '../src/server/escrow/baseAlarm.ts'
import { BUY_RELAY_WAIT_MS, QUOTE_BLOCK_MAX_AGE_SECONDS, baseBuyChallenge, baseBuyQuote, baseBuyRelay, type BaseBuyDeps } from '../src/server/escrow/baseBuy.ts'
import { baseBuyPrice, priceCache, type BasePriceDeps } from '../src/server/escrow/basePrice.ts'
import { baseServerOkChain, buildBaseEscrowDeps, type BaseEscrowConnectors, type BaseMainnetClient } from '../src/server/escrow/baseDeps.ts'
import { readBaseVenue, type BaseVenueReader } from '../src/server/escrow/baseVenue.ts'
import { EscrowBootError, escrowReply, type EscrowAnswer, type Handled, type RouteContext } from '../src/server/escrow/frame.ts'
import { PAYER_PROOF_SCRIPTS, payerProofStore } from '../src/server/escrow/payerProofStore.ts'
import { buildEscrowServices } from '../src/server/escrow/services.ts'
import { SIGNATURE_LOG_SCRIPTS, signatureLog } from '../src/server/escrow/signatureLog.ts'
import { venueReviews } from '../src/server/escrow/venueReview.ts'

vi.mock('server-only', () => ({}))

afterEach(() => {
  vi.restoreAllMocks()
})

const record = currentVault(8453)
if (record === null) throw new Error('The registry has no version 3 Base vault.')
const BASE_VAULT = record.address
const BNB_VAULT = currentVault(56)?.address ?? zeroAddress
const OLD_BASE_VAULT = vaultsOn(8453).find((vault) => vault.generation !== 'v3')?.address ?? zeroAddress
function launchStock(ticker: Stock['ticker']): Stock {
  const found = LAUNCH_STOCKS.find((stock) => stock.ticker === ticker)
  if (found === undefined) throw new Error(`${ticker} is not a launch stock.`)
  return found
}
const NVDA = launchStock('NVDA')
const ROUTE = poolRoute(NVDA.tickSpacing)

const hashOf = (seed: string): Hex => keccak256(toHex(seed))
const addressOf = (seed: string): Address => getAddress(`0x${hashOf(seed).slice(26)}`)

// The store's three commands, with each script the routes run copied in TypeScript under its exported name.
class FakeRedis {
  readonly strings = new Map<string, string>()
  readonly hashes = new Map<string, Map<string, string>>()
  failEval = false

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null
  }

  async set(key: string, value: string, options?: { nx?: boolean }): Promise<'OK' | null> {
    if (options?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    if (this.failEval) throw new Error('store unreachable')
    const [k1 = '', k2 = ''] = keys
    const [a1 = '', a2 = ''] = args
    switch (script) {
      case PAYER_PROOF_SCRIPTS.take: {
        const value = this.strings.get(k1)
        if (value === undefined) return this.strings.get(k2) ?? null
        this.strings.delete(k1)
        this.strings.set(k2, value)
        return value
      }
      case SIGNATURE_LOG_SCRIPTS.record: {
        const hash = this.hashes.get(k1) ?? new Map<string, string>()
        hash.set(a1, a2)
        this.hashes.set(k1, hash)
        return 'recorded'
      }
      case SIGNATURE_LOG_SCRIPTS.read:
        return this.hashes.get(k1)?.get(a1) ?? null
      case SIGNATURE_LOG_SCRIPTS.has:
        return this.hashes.get(k1)?.has(a1) === true ? 1 : 0
      case SIGNATURE_LOG_SCRIPTS.page:
        return ['0', [...(this.hashes.get(k1) ?? new Map<string, string>()).entries()].flat()]
      case SCRIPTS.cursor: {
        const current = this.strings.get(k1)
        if (current === undefined || BigInt(a1) > BigInt(current)) this.strings.set(k1, a1)
        return this.strings.get(k1) ?? null
      }
      default:
        throw new Error('The fake store does not know this script.')
    }
  }
}

function fakeStore(): { redis: FakeRedis; store: Store } {
  const redis = new FakeRedis()
  return { redis, store: Object.freeze({ redis: redis as unknown as StoreRedis, prefix: 'moi:test:' }) }
}

const POOL_CODE: Hex = '0x363d3d373d3d3d363d731642634c8cb1c9f1b84c9a1a08534f8c3f4e89f85af43d82803e903d91602b57fd5bf3'
const HOOK = addressOf('hook')
const HOOK_CODE: Hex = '0x6080604052348015600f57600080fd5b50'

type VenueSetup = { chainId: number; factory: Address; hook: Address; route: Hex; poolCode: Hex; hookCode: Hex }

// One stand-in for the Base client's price and venue reads, recording the block each read was pinned to.
function chainClient(over: Partial<VenueSetup> & { answer?: bigint; updatedAt?: bigint; times?: (block: bigint) => bigint } = {}) {
  const setup: VenueSetup = { chainId: 8453, factory: AERO_CL_FACTORY, hook: HOOK, route: ROUTE, poolCode: POOL_CODE, hookCode: HOOK_CODE, ...over }
  const pinned: Array<Readonly<{ read: string; block: unknown }>> = []
  const timeOf = over.times ?? ((block: bigint) => QUOTE_TIME + (block - QUOTE_BLOCK) * 2n)
  const client = {
    getChainId: async () => setup.chainId,
    getBlock: async (args: { blockNumber?: bigint; blockTag?: string }) => {
      pinned.push({ read: 'getBlock', block: args.blockNumber ?? args.blockTag })
      const number = args.blockNumber ?? QUOTE_BLOCK + 5n
      return { number, timestamp: timeOf(number) }
    },
    multicall: async (args: { blockNumber: bigint }) => {
      pinned.push({ read: 'multicall', block: args.blockNumber })
      const updatedAt = over.updatedAt ?? QUOTE_TIME - 600n
      return [
        [7n, over.answer ?? PRICE_USD8, updatedAt, updatedAt, 7n],
        [3n, 0n, QUOTE_TIME - 10_000n, QUOTE_TIME - 10_000n, 3n],
        [2n ** 96n, 0, 0, 0, 0, true],
        10n ** 18n,
        10n ** 18n,
        0n,
      ]
    },
    readContract: async (args: { address: Address; functionName: string; blockNumber?: bigint }) => {
      pinned.push({ read: args.functionName, block: args.blockNumber })
      if (args.functionName === 'decimals') return 8
      if (args.functionName === 'factory') return setup.factory
      if (args.functionName === 'poolRoute') return setup.route
      if (args.functionName === 'getPoolSwapHook') return setup.hook
      throw new Error(`unexpected read ${args.functionName}`)
    },
    getCode: async (args: { address: Address; blockNumber: bigint }) => {
      pinned.push({ read: 'getCode', block: args.blockNumber })
      return args.address === NVDA.pool ? setup.poolCode : setup.hookCode
    },
  }
  return { client: client as unknown as MainnetReader & BaseVenueReader, pinned }
}

describe('Base venue fingerprint', () => {
  it('the venue fingerprint covers the pool and hook code, the hook and the route, read at one block', async () => {
    const { client, pinned } = chainClient()
    const venue = await readBaseVenue(client, NVDA.token, 123n)
    expect(venue.pool).toBe(NVDA.pool)
    expect(venue.hook).toBe(HOOK)
    expect(venue.route).toBe(ROUTE)
    expect(venue.fingerprint.venue).toBe(NVDA.pool)
    expect(venue.fingerprint.codeHash).toBe(
      keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [keccak256(POOL_CODE), keccak256(HOOK_CODE)])),
    )
    expect(venue.fingerprint.settingsHash).toBe(
      keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'bytes32' }], [AERO_CL_FACTORY, HOOK, ROUTE])),
    )
    expect(pinned.map((read) => read.block)).toEqual(pinned.map(() => 123n))
    // The pool's fee moves block by block, so it is never read for the fingerprint.
    expect(pinned.map((read) => read.read)).not.toContain('fee')

    const reviewed = venue.fingerprint
    const changes: Array<[string, Partial<VenueSetup>]> = [
      ['the pool code', { poolCode: `${POOL_CODE}00` }],
      ['the hook code', { hookCode: `${HOOK_CODE}00` }],
      ['another hook with the same code', { hook: addressOf('another hook') }],
      ['the route', { route: poolRoute(20) }],
      ['the factory', { factory: addressOf('factory') }],
    ]
    for (const [what, change] of changes) {
      const moved = await readBaseVenue(chainClient(change).client, NVDA.token, 123n)
      expect(venueCheck({ reviewed, current: moved.fingerprint }).verdict, what).toBe('changed')
    }
    expect(venueCheck({ reviewed, current: (await readBaseVenue(client, NVDA.token, 124n)).fingerprint }).verdict).toBe('unchanged')

    const bare = await readBaseVenue(chainClient({ hook: zeroAddress }).client, NVDA.token, 123n)
    expect(bare.hookCodeHash).toBe(zeroHash)

    await expect(readBaseVenue(client, addressOf('not a stock'), 123n)).rejects.toThrow(TypeError)
    await expect(readBaseVenue(chainClient({ chainId: 1 }).client, NVDA.token, 123n)).rejects.toThrow('not Base mainnet')
    await expect(readBaseVenue(chainClient({ poolCode: '0x' }).client, NVDA.token, 123n)).rejects.toThrow('pool has no code')
    await expect(readBaseVenue(chainClient({ hookCode: '0x' }).client, NVDA.token, 123n)).rejects.toThrow('hook has no code')
    await expect(readBaseVenue(chainClient({ route: '0x1234' }).client, NVDA.token, 123n)).rejects.toThrow('poolRoute')
  })
})

describe('Base escrow boot', () => {
  const approverKey = generatePrivateKey()
  const approver = privateKeyToAccount(approverKey)
  const owner = addressOf('owner')
  const env = {
    UPSTASH_REDIS_REST_URL: 'https://store.example',
    UPSTASH_REDIS_REST_TOKEN: 'store-token',
    NEXT_PUBLIC_PRIVY_APP_ID: 'a'.repeat(25),
    IDENTITY_HASH_KEY: generatePrivateKey(),
    BASE_MAINNET_RPC: 'https://base.example',
    BASE_MAINNET_APPROVER_KEY: generatePrivateKey(),
    BASE_MAINNET_RELAYER_KEY: generatePrivateKey(),
    BASE_VAULT_APPROVER_KEY: approverKey,
    BASE_VAULT_APPROVER: approver.address,
  }
  const connectors = (over: Partial<{ approver: Address; ping: () => Promise<unknown> }> = {}): BaseEscrowConnectors => ({
    services: (source) => buildEscrowServices(source, new Map()),
    mainnetClient: () =>
      ({
        chain: { id: 8453 },
        getChainId: async () => 8453,
        readContract: async (args: { address: Address; functionName: string }) => {
          if (args.address !== BASE_VAULT) throw new Error('read another vault')
          return args.functionName === 'approver' ? (over.approver ?? approver.address) : owner
        },
      }) as unknown as BaseMainnetClient,
    pingStore: over.ping ?? (async () => 'PONG'),
    record: () => ({ ...loadBaseEscrowRecord(), approver: approver.address }),
  })
  const problemsOf = async (work: Promise<unknown>): Promise<readonly string[]> => {
    try {
      await work
    } catch (error) {
      if (error instanceof EscrowBootError) return error.problems
      throw error
    }
    return []
  }
  const leaks = (problems: readonly string[]) =>
    problems.some((line) => [approverKey, approver.address, env.BASE_MAINNET_RELAYER_KEY].some((secret) => line.toLowerCase().includes(secret.slice(2).toLowerCase())))

  it('boot refuses when the approver key does not match the vault', async () => {
    const agreed = await buildBaseEscrowDeps(env, connectors())
    expect(agreed.approver.account.address).toBe(approver.address)
    expect(agreed.adapter.vault).toBe(BASE_VAULT)
    expect(agreed.gate.adapters).toEqual([agreed.adapter])
    expect(agreed.relayerDeps.chainId).toBe(8453)
    expect(agreed.relayerDeps.vault).toBe(BASE_VAULT)

    const onChain = await problemsOf(buildBaseEscrowDeps(env, connectors({ approver: addressOf('someone else') })))
    expect(onChain).toContain("The Base vault's approver() is not the key in BASE_VAULT_APPROVER_KEY.")
    const setting = await problemsOf(buildBaseEscrowDeps({ ...env, BASE_VAULT_APPROVER: addressOf('someone else') }, connectors()))
    expect(setting).toContain('BASE_VAULT_APPROVER_KEY is not the key of the address BASE_VAULT_APPROVER names.')
    const shared = await problemsOf(buildBaseEscrowDeps({ ...env, BASE_MAINNET_RELAYER_KEY: approverKey }, connectors()))
    expect(shared).toContain('BASE_VAULT_APPROVER_KEY and BASE_MAINNET_RELAYER_KEY must be different keys.')
    const missing = await problemsOf(buildBaseEscrowDeps({ ...env, BASE_VAULT_APPROVER_KEY: '' }, connectors()))
    expect(missing).toContain('BASE_VAULT_APPROVER_KEY is missing.')
    for (const problems of [onChain, setting, shared, missing]) expect(leaks(problems)).toBe(false)
  })

  it('boot refuses when the store does not answer', async () => {
    const silent = await problemsOf(buildBaseEscrowDeps(env, connectors({ ping: () => Promise.reject(new Error('https://store.example down')) })))
    expect(silent).toEqual(['The store did not answer PING.'])
    const odd = await problemsOf(buildBaseEscrowDeps(env, connectors({ ping: async () => 'OK' })))
    expect(odd).toEqual(['The store answered PING with something other than PONG.'])
    // Both checks run, so one start names every problem.
    const both = await problemsOf(buildBaseEscrowDeps(env, connectors({ approver: addressOf('someone else'), ping: async () => 'OK' })))
    expect(both).toHaveLength(2)
    const unset = await problemsOf(buildBaseEscrowDeps({ ...env, UPSTASH_REDIS_REST_TOKEN: '' }, connectors()))
    expect(unset.join(' ')).toContain('UPSTASH_REDIS_REST_TOKEN')
  })
})

const QUOTE_BLOCK = 40_000_000n
const QUOTE_TIME = 1_800_000_000n
const PRICE_USD8 = 18_000_000_000n
const AMOUNT_IN = 1_000_000n
// What 1 USDC buys at $180 for a token with 8 decimals, within a basis point.
const STOCK_OUT = 555_555n
const LOCK = Object.freeze({ stillHeld: async () => true, release: async () => true })

const payer = privateKeyToAccount(generatePrivateKey())
const claimKey = privateKeyToAccount(generatePrivateKey())
const IDENTITY_HASH_KEY = '0x1111111111111111111111111111111111111111111111111111111111111111'

type Harness = Readonly<{
  deps: BaseBuyDeps
  redis: FakeRedis
  store: Store
  lines: object[]
  limited: string[]
  reads: Array<Readonly<{ read: string; block: unknown }>>
  approverBlocks: bigint[]
  watched: unknown[]
  chainCalls: string[]
  relayed: PurchaseToRelay[]
  relayWaits: unknown[]
}>

type HarnessOptions = Partial<{
  balance: bigint
  keyUsed: boolean
  quote: BuyQuoteResult
  watch: TokenCheck
  simulation: BuySimulation
  clock: bigint
  reviewed: boolean
  venue: Partial<VenueSetup>
  relay: BuyRelayResult
  failBalance: boolean
  answer: bigint
}>

function quoteAt(token: Address, slots: number, amountIn: bigint): BuyQuote {
  return Object.freeze({
    kind: 'quote',
    chainId: 8453,
    vault: BASE_VAULT,
    token,
    slots,
    amountIn,
    blockNumber: QUOTE_BLOCK,
    stockOut: STOCK_OUT,
    priceImpactBps: 12n,
    minStockOut: minStockOutFloor(STOCK_OUT),
    route: ROUTE,
    basis: Object.freeze({ provider: 'aero', token, amountIn, route: ROUTE, stockOut: STOCK_OUT }),
  })
}

async function harness(over: HarnessOptions = {}): Promise<Harness> {
  const { redis, store } = fakeStore()
  const approver = privateKeyToAccount(generatePrivateKey())
  const lines: object[] = []
  const limited: string[] = []
  const watched: unknown[] = []
  const approverBlocks: bigint[] = []
  const chainCalls: string[] = []
  const relayed: PurchaseToRelay[] = []
  const relayWaits: unknown[] = []
  const limiter = { limit: async (identifier: string) => (limited.push(identifier), { success: true, limit: 12, remaining: 11, reset: 0, pending: Promise.resolve() }) }
  const limiters = { client: limiter, clientAggregate: limiter, clientIpv4Aggregate: limiter, identity: limiter, gift: limiter, send: limiter } as unknown as Limiters
  const adapter = {
    chainId: 8453,
    vault: BASE_VAULT,
    rules: { regions: BASE_REGION_RULES, declarationHash: DECLARATION_V1_HASH },
    approverAccount: approver,
    tokenWatch: {
      checkToken: async (_token: Address, block: unknown) => {
        watched.push(block)
        return over.watch ?? 'ok'
      },
    },
  }
  const reads = {
    chainId: async () => 8453,
    latestBlock: async () => {
      throw new Error('A ServerOk must never read the latest block.')
    },
    approverState: async (_vault: Address, blockNumber: bigint) => {
      approverBlocks.push(blockNumber)
      return { approver: approver.address, epoch: 1n, stopped: false }
    },
  } as unknown as ChainReads
  const { client, pinned } = chainClient({ ...over.venue, ...(over.answer === undefined ? {} : { answer: over.answer }) })
  const reviews = venueReviews(store)
  if (over.reviewed !== false) {
    const current = await readBaseVenue(chainClient().client, NVDA.token, QUOTE_BLOCK)
    expect(await reviews.record(8453, NVDA.pool, current.fingerprint)).toBe('recorded')
  }
  pinned.length = 0
  const deps: BaseBuyDeps = {
    shared: { platformCountry: readPlatformCountry, clientAddress: clientAddressKeys, failureKind, identityHashKey: IDENTITY_HASH_KEY },
    limiters,
    adapter,
    payerProof: {
      payerProofStore: payerProofStore(store),
      verifyErc1271: async () => false,
      identityHashKey: IDENTITY_HASH_KEY,
      serverClock: () => over.clock ?? QUOTE_TIME + 4n,
    },
    signatureLog: signatureLog(store),
    chain: {
      usdcBalance: async () => {
        chainCalls.push('usdcBalance')
        if (over.failBalance === true) throw new Error('https://base.example/v2/secret-key timed out')
        return over.balance ?? 5_000_000n
      },
      keyUsed: async () => {
        chainCalls.push('keyUsed')
        return over.keyUsed ?? false
      },
      quote: async (q) => {
        chainCalls.push('quote')
        return over.quote ?? quoteAt(q.token, q.slots, q.amountIn)
      },
      block: async (blockNumber) => {
        chainCalls.push('block')
        return { number: blockNumber, timestamp: QUOTE_TIME + (blockNumber - QUOTE_BLOCK) * 2n }
      },
      simulate: async () => {
        chainCalls.push('simulate')
        return (
          over.simulation ?? {
            ok: true,
            blockNumber: QUOTE_BLOCK + 3n,
            gas: { estimate: 640_000n, limit: 960_000n, used: 637_000n, approveUsed: 46_000n },
            giftId: 9n,
            spent: AMOUNT_IN,
            received: STOCK_OUT,
            remainder: 0n,
            stockToVault: STOCK_OUT,
          }
        )
      },
    },
    serverOkChain: (quote, block) => baseServerOkChain({ adapter: { ...adapter, reads }, client, venueReviews: reviews }, quote, block),
    relayer: {
      withRelayerLock: async <T>(fn: (lock: typeof LOCK) => Promise<T>, options?: unknown) => {
        relayWaits.push(options)
        return { ran: true as const, value: await fn(LOCK), lost: false }
      },
      relayBuy: async (_lock: unknown, purchase: PurchaseToRelay) => {
        relayed.push(purchase)
        return (
          over.relay ?? {
            kind: 'sent',
            hash: hashOf('relayed tx') as Hash,
            blockNumber: QUOTE_BLOCK + 9n,
            costWei: 1_000n,
            bought: { giftId: 9n, payer: purchase.buy.payer, amountIn: purchase.buy.amountIn },
          }
        )
      },
    } as unknown as BaseBuyDeps['relayer'],
    log: (line) => lines.push(line),
  }
  return { deps, redis, store, lines, limited, reads: pinned, approverBlocks, watched, chainCalls, relayed, relayWaits }
}

const FR = { 'x-vercel-ip-country': 'FR' }
const contextFor = (request: Request, headers: Record<string, string> = FR, clientIp = '203.0.113.7'): RouteContext => ({
  request,
  meta: { headers: new Headers(headers), clientIp },
})
const routeRequest = (route: string, cookie?: string) =>
  new Request(`https://moigift.site/api/base/${route}`, { method: 'POST', ...(cookie === undefined ? {} : { headers: { cookie } }) })

async function answered(handled: Handled): Promise<Readonly<{ status: number; json: Record<string, unknown>; cookies: string[] }>> {
  const response = escrowReply(handled)
  return { status: response.status, json: (await response.json()) as Record<string, unknown>, cookies: response.headers.getSetCookie() }
}

// A challenge for the payer, signed by the payer's wallet, in the session `cookie` names or a fresh one.
async function provePayer(h: Harness, cookie?: string): Promise<Readonly<{ cookie: string; payerProof: { nonce: Hex; signature: Hex } }>> {
  const handled = (await baseBuyChallenge(h.deps, { chainId: 8453, vault: BASE_VAULT, payer: payer.address }, contextFor(routeRequest('buy-challenge', cookie)))) as EscrowAnswer
  const result = handled.result as unknown as { kind: string; typedData: Parameters<typeof payer.signTypedData>[0] & { message: { nonce: Hex } } }
  expect(result.kind).toBe('challenge')
  const session = cookie ?? handled.setCookies[0]?.split(';')[0]
  if (session === undefined) throw new Error('No session cookie came back.')
  return { cookie: session, payerProof: { nonce: result.typedData.message.nonce, signature: await payer.signTypedData(result.typedData) } }
}

const TERMS = {
  token: NVDA.token,
  slots: 1,
  opensAt: '0',
  expiry: '1810000000',
  gateToken: zeroAddress,
  gateMin: '0',
  claimKey: claimKey.address,
}
const PARSED_TERMS = { token: NVDA.token, slots: 1, opensAt: 0n, expiry: 1_810_000_000n, gateToken: zeroAddress, gateMin: 0n, claimKey: claimKey.address }

async function quoteBody(over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const keyProof = await claimKey.signTypedData(keyProofTypedData(moiDomain(8453, BASE_VAULT), payer.address))
  return {
    chainId: 8453,
    vault: BASE_VAULT,
    payer: payer.address,
    terms: TERMS,
    note: '0x',
    amountIn: AMOUNT_IN.toString(),
    declarationHash: DECLARATION_V1_HASH,
    keyProof,
    path: 'allowance',
    ...over,
  }
}

async function loggedEntries(store: Store): Promise<readonly ServerOkLogEntry[]> {
  const entries = await signatureLog(store).entriesFor(8453, BASE_VAULT)
  if (typeof entries === 'string') throw new Error(`The signature log answered ${entries}.`)
  return entries
}

async function quote(h: Harness, over: Record<string, unknown> = {}, cookie?: string) {
  const proof = await provePayer(h, cookie)
  const body = await quoteBody({ payerProof: proof.payerProof, ...over })
  return { result: (await baseBuyQuote(h.deps, body, contextFor(routeRequest('buy-quote', proof.cookie)))) as Record<string, unknown>, proof }
}

describe('Base buy routes', () => {
  it('buy-challenge issues a session cookie and a payer proof challenge', async () => {
    const h = await harness()
    const first = await answered(await baseBuyChallenge(h.deps, { chainId: 8453, vault: BASE_VAULT, payer: payer.address }, contextFor(routeRequest('buy-challenge'))))
    expect(first.status).toBe(200)
    expect(first.json.kind).toBe('challenge')
    const typed = first.json.typedData as { domain: Record<string, unknown>; primaryType: string; message: Record<string, string> }
    expect(typed.domain).toEqual({ name: 'Moi', version: '3', chainId: 8453, verifyingContract: BASE_VAULT })
    expect(typed.primaryType).toBe('PayerProof')
    expect(typed.message.payer).toBe(payer.address)
    expect(typed.message.expires).toBe((QUOTE_TIME + 4n + 300n).toString())
    expect(first.cookies).toHaveLength(1)
    expect(first.cookies[0]).toMatch(/^moi_buy_session=[A-Za-z0-9_-]{43}; Path=\/api; Max-Age=1800; HttpOnly; Secure; SameSite=Strict$/)
    expect(h.limited).toEqual(['send:203.0.113.7', 'net:203.0.113.0/24'])

    // The challenge is bound to that session: the same answer passes only with it.
    const cookie = first.cookies[0]?.split(';')[0] ?? ''
    const session = cookie.slice('moi_buy_session='.length)
    const signature = await payer.signTypedData(
      payerProofTypedData(moiDomain(8453, BASE_VAULT), payer.address, typed.message.nonce as Hex, BigInt(typed.message.expires ?? '0')),
    )
    const answer = { chainId: 8453, vault: BASE_VAULT, payer: payer.address, nonce: typed.message.nonce ?? '', signature }
    expect(await takePayerProof(h.deps.payerProof, { ...answer, session: 'S'.repeat(43) })).toBe('wrong_session')
    const again = await provePayer(h, cookie)
    expect(again.cookie).toBe(cookie)
    expect(await takePayerProof(h.deps.payerProof, { chainId: 8453, vault: BASE_VAULT, payer: payer.address, session, ...again.payerProof })).toBe('ok')
    const held = await answered(await baseBuyChallenge(h.deps, { chainId: 8453, vault: BASE_VAULT, payer: payer.address }, contextFor(routeRequest('buy-challenge', cookie))))
    expect(held.cookies).toEqual([])

    for (const body of [
      { chainId: 56, vault: BNB_VAULT, payer: payer.address },
      { chainId: 8453, vault: OLD_BASE_VAULT, payer: payer.address },
      { chainId: 8453, vault: BASE_VAULT, payer: zeroAddress },
      { chainId: 8453, vault: BASE_VAULT, payer: payer.address, extra: 1 },
    ]) {
      const refused = await answered(await baseBuyChallenge(h.deps, body, contextFor(routeRequest('buy-challenge'))))
      expect(refused.json, JSON.stringify(body)).toEqual({ kind: 'refused', code: 'bad_request' })
      expect(refused.cookies).toEqual([])
    }
  })

  it('buy-quote refuses without a session cookie', async () => {
    const h = await harness()
    const proof = await provePayer(h)
    const body = await quoteBody({ payerProof: proof.payerProof })
    const missing = await answered(await baseBuyQuote(h.deps, body, contextFor(routeRequest('buy-quote'))))
    expect(missing.json).toEqual({ kind: 'refused', code: 'quote:no_session' })
    expect(missing.cookies).toEqual([])
    const malformed = await answered(await baseBuyQuote(h.deps, body, contextFor(routeRequest('buy-quote', 'moi_buy_session=short'))))
    expect(malformed.json).toEqual({ kind: 'refused', code: 'quote:no_session' })
    // Nothing was read from the chain, and the challenge is still there for the right session.
    expect(h.chainCalls).toEqual([])
    expect((await baseBuyQuote(h.deps, body, contextFor(routeRequest('buy-quote', proof.cookie))) as { kind: string }).kind).toBe('order')
  })

  it('buy-quote refuses a key proof from another key', async () => {
    const h = await harness()
    const stranger = privateKeyToAccount(generatePrivateKey())
    const wrongKey = await stranger.signTypedData(keyProofTypedData(moiDomain(8453, BASE_VAULT), payer.address))
    expect((await quote(h, { keyProof: wrongKey })).result).toEqual({ kind: 'refused', code: 'quote:bad_key_proof' })
    // The right key over another sender is no proof for this payer either.
    const otherSender = await claimKey.signTypedData(keyProofTypedData(moiDomain(8453, BASE_VAULT), stranger.address))
    expect((await quote(h, { keyProof: otherSender })).result).toEqual({ kind: 'refused', code: 'quote:bad_key_proof' })
    const otherVault = await claimKey.signTypedData(keyProofTypedData(moiDomain(56, BNB_VAULT), payer.address))
    expect((await quote(h, { keyProof: otherVault })).result).toEqual({ kind: 'refused', code: 'quote:bad_key_proof' })
    expect(h.chainCalls).not.toContain('quote')
  })

  it('buy-quote refuses a claim key already used', async () => {
    const h = await harness({ keyUsed: true })
    expect((await quote(h)).result).toEqual({ kind: 'refused', code: 'quote:key_used' })
    expect(h.chainCalls).toEqual(['usdcBalance', 'keyUsed'])
  })

  it("buy-quote signs ServerOk at the quote's own block", async () => {
    const h = await harness()
    const { result, proof } = await quote(h)
    expect(result.kind).toBe('order')
    const deadline = QUOTE_TIME + 300n
    expect(result).toMatchObject({ path: 'allowance', blockNumber: QUOTE_BLOCK, deadline, amountIn: AMOUNT_IN, minStockOut: minStockOutFloor(STOCK_OUT), stockOut: STOCK_OUT, route: ROUTE })
    const terms32 = termsHash(PARSED_TERMS, '0x')
    expect(result.termsHash).toBe(terms32)
    const purchase = { payer: payer.address, terms: terms32, amountIn: AMOUNT_IN, minStockOut: minStockOutFloor(STOCK_OUT), route: ROUTE, deadline }
    expect(await recoverStrict(serverOkDigest(moiDomain(8453, BASE_VAULT), purchase), result.serverOk)).toBe(h.deps.adapter.approverAccount.address)

    // Every read the decision made was at the quote's block, never the chain's latest.
    expect(h.reads.length).toBeGreaterThan(0)
    expect(h.reads.every((read) => read.block === QUOTE_BLOCK)).toBe(true)
    expect(h.approverBlocks).toEqual([QUOTE_BLOCK])
    expect(h.watched).toEqual([{ number: QUOTE_BLOCK, timestamp: QUOTE_TIME }])
    const logged = await h.deps.signatureLog.isLogged(8453, BASE_VAULT, serverOkDigest(moiDomain(8453, BASE_VAULT), purchase))
    expect(logged).toBe(true)
    const entries = await signatureLog(h.store).entriesFor(8453, BASE_VAULT)
    expect(Array.isArray(entries) ? entries.map((e) => [e.blockNumber, e.blockTimestamp, e.deadline]) : entries).toEqual([[QUOTE_BLOCK, QUOTE_TIME, deadline]])

    const calls = result.calls as ReadonlyArray<{ to: Address }>
    expect(calls.map((call) => call.to)).toEqual([BASE_USDC, BASE_VAULT])
    expect(result.gas).toMatchObject({ limit: 960_000n })
    const text = JSON.stringify(h.lines)
    for (const secret of [proof.cookie.split('=')[1] ?? '', proof.payerProof.signature, String(result.serverOk)]) expect(text).not.toContain(secret)

    // The signed path: the USDC authorization for exactly this purchase, valid until the same deadline.
    const signed = (await quote(h, { path: 'signed' }, proof.cookie)).result
    expect(signed.kind).toBe('order')
    const expected = receiveWithAuthorizationTypedData(BASE_VAULT, { ...purchase, deadline: signed.deadline as bigint })
    expect(signed.typedData).toEqual(expected)
    expect(signed.nonce).toBe(expected.message.nonce)
    expect(signed.calls).toBeUndefined()

    // A quote block the server's clock says is old is a node that fell behind: no ServerOk.
    const late = await harness({ clock: QUOTE_TIME + QUOTE_BLOCK_MAX_AGE_SECONDS + 1n })
    expect((await quote(late)).result).toEqual({ kind: 'refused', code: 'quote:stale_block' })
    expect(await signatureLog(late.store).entriesFor(8453, BASE_VAULT)).toEqual([])
  })

  it('buy-quote refuses a venue whose fingerprint was not reviewed', async () => {
    const h = await harness({ reviewed: false })
    expect((await quote(h)).result).toEqual({ kind: 'refused', code: 'approval:venue_not_reviewed' })
    expect(await signatureLog(h.store).entriesFor(8453, BASE_VAULT)).toEqual([])

    const current = await readBaseVenue(chainClient().client, NVDA.token, QUOTE_BLOCK)
    expect(await venueReviews(h.store).record(8453, NVDA.pool, current.fingerprint)).toBe('recorded')
    expect((await quote(h)).result.kind).toBe('order')

    // The factory now names another hook for the pool: the review no longer stands.
    const moved = await harness({ venue: { hook: addressOf('a new hook') } })
    expect((await quote(moved)).result).toEqual({ kind: 'refused', code: 'approval:venue_changed' })
    // A venue whose route is not the one the quote signs for is not read as unchanged.
    const rerouted = await harness({ venue: { route: poolRoute(20) } })
    expect((await quote(rerouted)).result).toEqual({ kind: 'refused', code: 'approval:upstream_error' })
  })

  it('buy-quote prefixes each refusal with its step', async () => {
    const cases: Array<[string, HarnessOptions, Record<string, unknown>, string]> = [
      ['too little USDC', { balance: AMOUNT_IN - 1n }, {}, 'quote:insufficient_balance'],
      ['a refused quote', { quote: { kind: 'refused', code: 'impact_too_high' } }, {}, 'quote:impact_too_high'],
      ['a held token', { watch: 'under_review' }, {}, 'quote:token_under_review'],
      ['a pricing hold', { watch: 'pricing_hold' }, {}, 'quote:pricing_hold'],
      ['a body the route does not know', {}, { path: 'relayed' }, 'quote:bad_request'],
      ['a node that fails', { failBalance: true }, {}, 'quote:upstream_error'],
      ['no payer proof', {}, { payerProof: undefined }, 'approval:payer_not_proven'],
      ['the wrong declaration', {}, { declarationHash: hashOf('another declaration') }, 'approval:declaration_required'],
      ['a price the feed disagrees with', { answer: PRICE_USD8 * 2n }, {}, 'approval:price_off'],
      [
        'a purchase that reverts',
        { simulation: { ok: false, failure: 'reverted', reason: 'The payer does not hold enough USDC.', revert: 'ERC20: transfer amount exceeds balance' } },
        {},
        'simulate:reverted',
      ],
    ]
    for (const [what, options, body, code] of cases) {
      const h = await harness(options)
      const proof = await provePayer(h)
      const request = await quoteBody({ payerProof: proof.payerProof, ...body })
      if (body.payerProof === undefined && 'payerProof' in body) delete request.payerProof
      const reply = await answered(await baseBuyQuote(h.deps, request, contextFor(routeRequest('buy-quote', proof.cookie))))
      expect(reply.json, what).toEqual({ kind: 'refused', code })
      expect(reply.status, what).not.toBe(500)
    }
    // A node failure's words never reach the reply or the log.
    const failing = await harness({ failBalance: true })
    await quote(failing)
    expect(JSON.stringify(failing.lines)).not.toContain('secret-key')
  })

  it("buy-relay refuses a ServerOk that is not in Moi's log", async () => {
    const h = await harness()
    const ordered = (await quote(h, { path: 'signed' })).result
    expect(ordered.kind).toBe('order')
    const payment = await payer.signTypedData(ordered.typedData as never)
    const body = {
      chainId: 8453,
      vault: BASE_VAULT,
      terms: TERMS,
      note: '0x',
      keyProof: (await quoteBody()).keyProof,
      buy: { payer: payer.address, amountIn: AMOUNT_IN.toString(), minStockOut: String(ordered.minStockOut), deadline: String(ordered.deadline) },
      payment,
      serverOk: ordered.serverOk,
    }
    const relay = (b: unknown) => baseBuyRelay(h.deps, b, contextFor(routeRequest('buy-relay')))

    // One raw unit more or less, or another deadline, is a purchase Moi never signed for.
    for (const buy of [
      { ...body.buy, minStockOut: String(minStockOutFloor(STOCK_OUT) - 1n) },
      { ...body.buy, amountIn: String(AMOUNT_IN - 1n) },
      { ...body.buy, deadline: String((ordered.deadline as bigint) + 1n) },
    ]) {
      expect(await answered(await relay({ ...body, buy })), JSON.stringify(buy)).toMatchObject({ json: { kind: 'refused', code: 'not_approved' } })
    }
    expect(await answered(await relay({ ...body, terms: { ...TERMS, slots: 2 } }))).toMatchObject({ json: { kind: 'refused', code: 'not_approved' } })
    expect(h.relayed).toEqual([])

    h.redis.failEval = true
    expect(await answered(await relay(body))).toMatchObject({ json: { kind: 'refused', code: 'store_unavailable' } })
    h.redis.failEval = false
    expect(h.relayed).toEqual([])

    const sent = await answered(await relay(body))
    expect(sent.json).toEqual({ kind: 'relayed', hash: hashOf('relayed tx'), blockNumber: String(QUOTE_BLOCK + 9n), giftId: '9', amountIn: AMOUNT_IN.toString() })
    expect(h.relayWaits).toEqual([{ waitMs: BUY_RELAY_WAIT_MS }])
    expect(BUY_RELAY_WAIT_MS).toBe(RELAYER_LOCK_WAIT_MS)
    expect(h.relayed).toEqual([
      {
        terms: PARSED_TERMS,
        note: '0x',
        keyProof: String(body.keyProof).toLowerCase(),
        buy: { payer: payer.address, amountIn: AMOUNT_IN, minStockOut: minStockOutFloor(STOCK_OUT), deadline: ordered.deadline },
        payment: payment.toLowerCase(),
        serverOk: ordered.serverOk,
      },
    ])

    const [entry] = await loggedEntries(h.store)
    if (entry === undefined) throw new Error('The quote logged no ServerOk.')
    const before = await harness({ relay: { kind: 'relayed_before', status: 'sent', hash: hashOf('first tx') as Hash } })
    expect(await before.deps.signatureLog.record(entry)).toBe('recorded')
    expect((await answered(await baseBuyRelay(before.deps, body, contextFor(routeRequest('buy-relay'))))).json).toEqual({ kind: 'relayed_before', status: 'sent', hash: hashOf('first tx') })
    const refused = await harness({ relay: { kind: 'refused', code: 'simulation_failed', detail: 'https://base.example/key reverted' } })
    expect(await refused.deps.signatureLog.record(entry)).toBe('recorded')
    expect((await answered(await baseBuyRelay(refused.deps, body, contextFor(routeRequest('buy-relay'))))).json).toEqual({ kind: 'refused', code: 'relay_failed:simulation_failed' })
    expect(JSON.stringify(refused.lines)).not.toContain('base.example')
    expect(await answered(await relay({ ...body, vault: OLD_BASE_VAULT }))).toMatchObject({ json: { kind: 'refused', code: 'bad_request' } })
    expect(await answered(await relay({ ...body, payment: '0x' }))).toMatchObject({ json: { kind: 'refused', code: 'bad_request' } })
  })

  it('every buy route refuses a blocked or missing country', async () => {
    const places: Array<Record<string, string>> = [
      { 'x-vercel-ip-country': 'US' },
      { 'x-vercel-ip-country': 'GB' },
      { 'x-vercel-ip-country': 'UA', 'x-vercel-ip-country-region': '43' },
      { 'x-vercel-ip-country': 'UA' },
      {},
      { 'x-vercel-ip-country': 'F1' },
    ]
    const h = await harness()
    const proof = await provePayer(h)
    h.limited.length = 0
    const body = await quoteBody({ payerProof: proof.payerProof })
    for (const headers of places) {
      const at = (route: string) => contextFor(routeRequest(route, proof.cookie), headers)
      const challenge = await answered(await baseBuyChallenge(h.deps, { chainId: 8453, vault: BASE_VAULT, payer: payer.address }, at('buy-challenge')))
      expect(challenge.json, JSON.stringify(headers)).toEqual({ kind: 'refused', code: 'blocked_place' })
      expect(challenge.status).toBe(403)
      expect(challenge.cookies).toEqual([])
      expect((await answered(await baseBuyQuote(h.deps, body, at('buy-quote')))).json).toEqual({ kind: 'refused', code: 'quote:blocked_place' })
      expect((await answered(await baseBuyRelay(h.deps, {}, at('buy-relay')))).json).toEqual({ kind: 'refused', code: 'blocked_place' })
    }
    // Nothing was counted, read or relayed for any of them.
    expect(h.limited).toEqual([])
    expect(h.chainCalls).toEqual([])
    expect(h.relayed).toEqual([])
    // The same request from an allowed place goes on.
    expect((await baseBuyQuote(h.deps, body, contextFor(routeRequest('buy-quote', proof.cookie))) as { kind: string }).kind).toBe('order')
  })
})

describe('Base log lines', () => {
  it('no new log line carries a raw IP', async () => {
    const h = await harness()
    const priceLines: object[] = []
    const priceDeps: BasePriceDeps = {
      shared: h.deps.shared,
      limiters: h.deps.limiters,
      adapter: { chainId: 8453, vault: BASE_VAULT, rules: h.deps.adapter.rules },
      latestBlock: async () => QUOTE_BLOCK,
      quote: async (ask) => quoteAt(ask.token, ask.slots, ask.amountIn),
      cache: priceCache(),
      log: (line) => priceLines.push(line),
    }
    const priceBody = { chainId: 8453, vault: BASE_VAULT, token: NVDA.token, slots: 1, amountIn: AMOUNT_IN.toString() }
    // Every Base purchase route and the price, from one IPv4 caller and one IPv6 caller.
    const hashes: unknown[] = []
    for (const ip of ['198.51.100.23', '2001:db8:abcd:12:1:2:3:4']) {
      const at = (route: string, cookie?: string) => contextFor(routeRequest(route, cookie), FR, ip)
      h.lines.length = 0
      priceLines.length = 0
      const challenge = (await baseBuyChallenge(h.deps, { chainId: 8453, vault: BASE_VAULT, payer: payer.address }, at('buy-challenge'))) as EscrowAnswer
      const cookie = challenge.setCookies[0]?.split(';')[0] ?? ''
      const typedData = (challenge.result as unknown as { typedData: Parameters<typeof payer.signTypedData>[0] & { message: { nonce: Hex } } }).typedData
      const body = await quoteBody({ payerProof: { nonce: typedData.message.nonce, signature: await payer.signTypedData(typedData) } })
      expect(((await baseBuyQuote(h.deps, body, at('buy-quote', cookie))) as { kind: string }).kind).toBe('order')
      await baseBuyRelay(h.deps, {}, at('buy-relay'))
      expect((await baseBuyPrice(priceDeps, priceBody, at('buy-price'))) as { kind: string }).toMatchObject({ kind: 'price' })

      const lines = [...h.lines, ...priceLines] as Array<Record<string, unknown>>
      expect(lines.map((line) => line.event)).toEqual(expect.arrayContaining(['buy_challenge', 'buy_order', 'buy_relay_refused', 'buy_price']))
      const text = JSON.stringify(lines)
      for (const raw of ['198.51.100', '2001:db8', 'clientKey']) expect(text, ip).not.toContain(raw)
      // One keyed hash per caller, the same on every route line, so the lines still group by caller. The ServerOk
      // decision's own line names no caller at all.
      expect(lines.filter((line) => line.event === 'server_ok_signed').map((line) => Object.keys(line))).toEqual([expect.not.arrayContaining(['clientHash'])])
      const own = new Set(lines.filter((line) => String(line.event).startsWith('buy_')).map((line) => line.clientHash))
      expect(own.size, ip).toBe(1)
      const [hash] = own
      expect(hash).toMatch(/^[0-9a-f]{64}$/)
      hashes.push(hash)
    }
    expect(hashes[0]).not.toBe(hashes[1])
  })
})

describe('Base purchase alarm', () => {
  const deployBlock = record.deployBlock
  const tx = hashOf('purchase tx')

  function purchaseLogs(blockNumber: bigint) {
    const giftId = 1n
    const boughtTopics = encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftBought', args: { giftId, payer: payer.address } })
    const createdTopics = encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftCreated', args: { giftId, token: NVDA.token, sender: payer.address } })
    const created = encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
      [claimKey.address, STOCK_OUT, 1, 0n, 1_810_000_000n, zeroAddress, 0n],
    )
    const bought = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [AMOUNT_IN, STOCK_OUT, 0n])
    const common = { address: BASE_VAULT.toLowerCase(), blockNumber, transactionHash: tx, blockHash: hashOf('block'), transactionIndex: 0, removed: false }
    return [
      { ...common, topics: createdTopics, data: created, logIndex: 0 },
      { ...common, topics: boughtTopics, data: bought, logIndex: 1 },
      // The same event from another contract is never the vault's.
      { ...common, address: addressOf('imitator'), topics: boughtTopics, data: bought, logIndex: 2 },
    ]
  }

  // A Base node with one purchase, gift 1, in `purchaseBlock`; the vault's counter moves past it there. Its logs answer
  // only the GiftCreated the alarm asks for; the receipt holds the whole transaction.
  function alarmNode(latest: bigint, purchaseBlock: bigint) {
    const windows: Array<[bigint, bigint]> = []
    const blockReads: bigint[] = []
    const counterReads: bigint[] = []
    const cacheTimes: unknown[] = []
    const receipts: Hash[] = []
    const createdTopic = encodeEventTopics({ abi: b20GiftVaultAbi, eventName: 'GiftCreated' })[0]
    const client = {
      chain: { id: 8453 },
      getChainId: async () => 8453,
      getBlockNumber: async (args?: { cacheTime?: number }) => {
        cacheTimes.push(args?.cacheTime)
        return latest
      },
      getLogs: async (args: { address: Address; fromBlock: bigint; toBlock: bigint; events: readonly unknown[] }) => {
        expect(args.address).toBe(BASE_VAULT)
        expect(args.events).toHaveLength(1)
        windows.push([args.fromBlock, args.toBlock])
        const inRange = purchaseBlock >= args.fromBlock && purchaseBlock <= args.toBlock ? purchaseLogs(purchaseBlock) : []
        return inRange.filter((log) => log.topics[0] === createdTopic)
      },
      getTransactionReceipt: async (args: { hash: Hash }) => {
        receipts.push(args.hash)
        if (args.hash !== tx) throw new Error('Transaction receipt could not be found.')
        return { status: 'success', transactionHash: tx, blockNumber: purchaseBlock, logs: purchaseLogs(purchaseBlock) }
      },
      getBlock: async (args: { blockNumber: bigint }) => {
        blockReads.push(args.blockNumber)
        return { number: args.blockNumber, timestamp: QUOTE_TIME }
      },
      readContract: async (args: { address: Address; functionName: string; blockNumber: bigint }) => {
        if (args.address !== BASE_VAULT || args.functionName !== 'nextGiftId') throw new Error('The alarm reads only the vault\'s gift counter.')
        counterReads.push(args.blockNumber)
        return args.blockNumber >= purchaseBlock ? 2n : 1n
      },
    } as unknown as BaseAlarmReader
    return { client, windows, blockReads, counterReads, cacheTimes, receipts }
  }

  it('the alarm reads events only up to ten blocks behind the latest', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const latest = deployBlock + 2n * BASE_ALARM_WINDOW_BLOCKS + 2_000n
    const purchaseBlock = deployBlock + BASE_ALARM_WINDOW_BLOCKS + 7n
    const { client, windows, blockReads, cacheTimes, receipts } = alarmNode(latest, purchaseBlock)
    const { store } = fakeStore()

    const run = await runBaseAlarm({ client, store, signatureLog: signatureLog(store) })
    expect(BASE_ALARM_FINAL_BLOCKS).toBe(10n)
    expect(run.kind).toBe('scanned')
    if (run.kind !== 'scanned') return
    expect(run.toBlock).toBe(latest - 10n)
    expect(windows.at(-1)?.[1]).toBe(latest - 10n)
    expect(windows.every(([, to]) => to <= latest - 10n)).toBe(true)
    expect(windows[0]?.[0]).toBe(deployBlock)
    expect(cacheTimes).toEqual([0])
    expect(run.purchases).toBe(1)
    expect(run.unlogged).toEqual([{ giftId: 1n, transactionHash: tx, payer: payer.address, amountIn: AMOUNT_IN, reason: 'not_logged' }])
    // The purchase came from its receipt, where the imitator's GiftBought is dropped as another contract's.
    expect(receipts).toEqual([tx])
    expect(blockReads).toEqual([purchaseBlock])
    expect(errors).toHaveBeenCalledTimes(1)

    // The next run starts where this one stopped and reads nothing until ten more blocks are behind the tip.
    windows.length = 0
    expect(await runBaseAlarm({ client, store, signatureLog: signatureLog(store) })).toEqual({ kind: 'up_to_date', nextBlock: latest - 9n })
    expect(windows).toEqual([])
  })

  it('the alarm reads Base in 50,000-block windows', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const latest = deployBlock + 2n * 50_000n + 2_000n
    const { client, windows, counterReads } = alarmNode(latest, deployBlock + 50_007n)
    const { store } = fakeStore()
    const run = await runBaseAlarm({ client, store, signatureLog: signatureLog(store) })
    expect(BASE_ALARM_WINDOW_BLOCKS).toBe(50_000n)
    expect(run).toMatchObject({ kind: 'scanned', caughtUp: true })
    expect(windows).toEqual([
      [deployBlock, deployBlock + 49_999n],
      [deployBlock + 50_000n, deployBlock + 99_999n],
      [deployBlock + 100_000n, latest - 10n],
    ])
    // The counter is read once at the end of each window, on the same node, never before the vault existed.
    expect(counterReads).toEqual(windows.map(([, to]) => to))
  })
})
