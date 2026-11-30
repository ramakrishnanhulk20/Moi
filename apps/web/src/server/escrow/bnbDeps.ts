import 'server-only'
import type { Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { makeMainnetClient } from '@moi/base/chain'
import { loadMainnetReadEnv, loadStoreEnv, type MainnetReadEnv, type StoreEnv } from '@moi/base/env'
import { escrowSlotStore } from '@moi/base/escrow/slotStore'
import type { Store } from '@moi/base/store'
import { checkWalletProof, issueWalletChallenge } from '@moi/base/walletProof'
import { allowance, balanceOf, createBscClient, DEFAULT_BSC_RPC_URL, USDT } from '@moi/bnb/chain'
import { EnvError, parseServerEnv, type ServerEnv } from '@moi/bnb/env'
import { bnbEscrowAdapter } from '@moi/bnb/escrow/adapter'
import { simulateBnbBuy, unusedPermit2Nonce } from '@moi/bnb/escrow/buyCalls'
import { createPrivateRpc, PrivateRpcError, privateRpcUrlFrom } from '@moi/bnb/escrow/privateRpc'
import { createEscrowRelayer, type EscrowRelayer } from '@moi/bnb/escrow/relayer'
import { quoteVaultBuy, readBnbSecondPrice, type RouteQuoteDeps, type VaultBuyQuote } from '@moi/bnb/escrow/routeQuote'
import type { WatchStore } from '@moi/bnb/escrow/tokenWatch'
import { bnbValueAtCreation } from '@moi/bnb/escrow/value'
import { escrowVault } from '@moi/bnb/escrow/vault'
import { createUpstashStore, type KvStore } from '@moi/bnb/store'
import { createWeb3Api, type Web3Api } from '@moi/bnb/web3api'
import type { ChainAdapter, ChainBlock, ChainReads, WalletProof } from '@moi/escrow/adapter'
import type { DeclineDeps } from '@moi/escrow/decline'
import { loggableDetail, type GateDeps } from '@moi/escrow/gate'
import type { PayerProofDeps } from '@moi/escrow/payerProof'
import { currentVault, parseAddress } from '@moi/escrow/registry'
import type { SecondPrice, ServerOkChain, VenueReading } from '@moi/escrow/serverOk'
import { PERMIT2 } from '@moi/escrow/typedData'
import type { WalletChallengeDeps } from '@moi/escrow/walletChallenge'
import { toJson } from '../http.ts'
import { DEFAULT_BNB_LOGS_RPC } from '../proofCount.ts'
import { checkVaultApprover } from './approverKeys.ts'
import type { BnbKeeperDeps } from './bnbAlarm.ts'
import type { BnbBuyDeps, BnbBuyReader } from './bnbBuy.ts'
import { bnbVenueReading } from './bnbVenue.ts'
import { makeErc1271Verifier } from './erc1271.ts'
import { EscrowBootError, lazyDeps, type LazyDeps } from './frame.ts'
import { payerProofStore } from './payerProofStore.ts'
import { escrowServices, type EscrowServices } from './services.ts'
import { signatureLog } from './signatureLog.ts'
import { venueReviews } from './venueReview.ts'

// Everything BNB Chain's version 3 routes use, built once per server instance on the first request and kept
// (frame.ts lazyDeps). Nothing serves until the approver key, its setting, the deploy record and the vault's
// approver() agree, the store answers and the history node is on BNB Chain; a failure stops these routes only, and
// the old BNB routes under the catch-all never see it. Every client handed to @moi/bnb is made by @moi/bnb's own
// createBscClient, because that package tells reverts and missing receipts apart by its own copy of viem's error
// classes, and an error from another copy would read as an outage.

/** The setting that names a BNB node keeping old state and logs, for each gift's value at creation (ruling 10). */
export const DEFAULT_BNB_HISTORY_RPC = 'https://bsc-mainnet.public.blastapi.io'
/** The version 3 relayer's day cap in wei unless BNB_ESCROW_RELAYER_DAILY_CAP_WEI names another: 0.01 BNB (ruling 11). */
export const DEFAULT_BNB_ESCROW_DAILY_CAP_WEI = 10_000_000_000_000_000n

type Env = Readonly<Record<string, string | undefined>>
type BscClient = ReturnType<typeof createBscClient>

/** Every BNB version 3 route's deps: the handlers' own deps, and the pieces the operator scripts and tests reach. */
export type BnbDeps = Readonly<{
  vault: Address
  approver: Address
  services: EscrowServices
  client: BscClient
  adapter: ChainAdapter
  relayer: EscrowRelayer
  gate: GateDeps
  decline: DeclineDeps
  challenge: WalletChallengeDeps
  buy: BnbBuyDeps
  keeper: BnbKeeperDeps
}>

/** What the stock list needs, and nothing more, so a price can show where the purchase settings are not set up. */
export type BnbReadDeps = Readonly<{ vault: Address; client: BscClient; api: Web3Api }>

/** Stand-ins for tests. Every one left out is built from `env`. */
export type BnbBootParts = Readonly<{
  services?: EscrowServices
  client?: BscClient
  history?: BscClient
  logs?: BscClient
  feedClient?: RouteQuoteDeps['feedClient']
  kv?: KvStore
}>

type Settings = Readonly<{
  server: ServerEnv
  privateRpcUrl: string
  historyRpc: string
  logsRpc: string
  dailyCapWei: bigint
  feed: MainnetReadEnv
  store: StoreEnv
}>

const WEI = /^[1-9][0-9]{0,30}$/
const PING_SCRIPT = "return redis.call('PING')"
const DEL_SCRIPT = `#!lua flags=allow-key-locking
return redis.call('DEL', KEYS[1])`

const set = (value: string | undefined): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

function log(line: object): void {
  console.log(toJson(line))
}

function httpsSetting(env: Env, name: string, fallback: string, problems: string[]): string {
  const value = set(env[name]) ?? fallback
  try {
    if (new URL(value).protocol === 'https:') return value
  } catch {
    // Reported below with the setting's name only.
  }
  problems.push(`${name} must be an https URL.`)
  return fallback
}

// Every message here names settings and fixed text only; the loaders this calls write theirs the same way.
function readSettings(env: Env, problems: string[]): Settings | undefined {
  let server: ServerEnv | undefined
  try {
    server = parseServerEnv({ ...env })
  } catch (error) {
    problems.push(error instanceof EnvError ? error.message : 'The BNB server settings could not be read.')
  }
  let privateRpcUrl: string | null = null
  try {
    privateRpcUrl = privateRpcUrlFrom(env)
    if (privateRpcUrl === null) problems.push('BNB_PRIVATE_RPC is missing, and a BNB purchase is sent only through the private RPC.')
  } catch (error) {
    problems.push(error instanceof PrivateRpcError ? error.message : 'BNB_PRIVATE_RPC could not be read.')
  }
  const historyRpc = httpsSetting(env, 'BNB_HISTORY_RPC', DEFAULT_BNB_HISTORY_RPC, problems)
  const logsRpc = httpsSetting(env, 'BNB_LOGS_RPC', DEFAULT_BNB_LOGS_RPC, problems)
  const capText = set(env.BNB_ESCROW_RELAYER_DAILY_CAP_WEI)
  if (capText !== undefined && !WEI.test(capText)) problems.push('BNB_ESCROW_RELAYER_DAILY_CAP_WEI must be a whole number of wei above zero.')
  const dailyCapWei = capText !== undefined && WEI.test(capText) ? BigInt(capText) : DEFAULT_BNB_ESCROW_DAILY_CAP_WEI
  const load = <T>(loader: (source: Record<string, string | undefined>) => T): T | undefined => {
    try {
      return loader({ ...env })
    } catch (error) {
      problems.push(error instanceof Error ? error.message : 'A settings loader failed.')
      return undefined
    }
  }
  const feed = load(loadMainnetReadEnv)
  const store = load(loadStoreEnv)
  if (server === undefined || privateRpcUrl === null || feed === undefined || store === undefined) return undefined
  return { server, privateRpcUrl, historyRpc, logsRpc, dailyCapWei, feed, store }
}

/**
 * The bStock watch's store (tokenWatch.ts WatchStore) on the @moi/base store, under its prefix, so the watch's reviews
 * and holds sit beside every other version 3 key. Each method throws when the store does not answer as asked, which
 * the watch reads as 'store_unavailable'. The store's client has no DEL, so del runs one in a script.
 */
export function watchStoreOn(store: Store): WatchStore {
  return Object.freeze({
    prefix: store.prefix,
    get: async (key: string) => {
      const value: unknown = await store.redis.get(key)
      if (value === null || typeof value === 'string') return value
      throw new TypeError('The store answered a read with something that is not text.')
    },
    setIfAbsent: async (key: string, value: string) => {
      const reply: unknown = await store.redis.set(key, value, { nx: true })
      if (reply === 'OK') return true
      if (reply === null) return false
      throw new TypeError('The store did not answer the write.')
    },
    set: async (key: string, value: string) => {
      if ((await store.redis.set(key, value)) !== 'OK') throw new TypeError('The store did not take the write.')
    },
    del: async (key: string) => {
      if (typeof (await store.redis.eval(DEL_SCRIPT, [key], [])) !== 'number') throw new TypeError('The store did not answer the delete.')
    },
  })
}

/**
 * A ServerOkChain for one quote (S7 ruling 2, ruling 1): latestBlock answers the quote's own block, so the ServerOk is
 * decided at the very block the quote's price and route came from, and its deadline is that block's time plus 300.
 * quoteTrade answers the quote's own priceBasis.quote. The second price and the venue are read at that block, the
 * approver state from the chain at that block. Every read named for any other block throws, so the decision can
 * never mix two blocks.
 */
export function bnbServerOkChain(parts: Readonly<{
  adapter: Pick<ChainAdapter, 'chainId' | 'vault' | 'rules' | 'approverAccount'> & Readonly<{ reads: Pick<ChainReads, 'chainId' | 'approverState'> }>
  readSecondPrice: (token: Address, block: ChainBlock) => Promise<SecondPrice>
  readVenue: (block: ChainBlock) => Promise<VenueReading>
}>): (quote: Pick<VaultBuyQuote, 'block' | 'priceBasis'>) => ServerOkChain {
  const { adapter, readSecondPrice, readVenue } = parts
  return (quote) => {
    const pinned: ChainBlock = Object.freeze({ number: quote.block.number, timestamp: quote.block.timestamp })
    const at = (block: ChainBlock | bigint) => {
      const number = typeof block === 'bigint' ? block : block?.number
      if (number !== pinned.number) throw new Error('A ServerOk read named a block other than the quote block.')
    }
    return Object.freeze({
      chainId: adapter.chainId,
      vault: adapter.vault,
      rules: adapter.rules,
      approverAccount: adapter.approverAccount,
      reads: Object.freeze({
        chainId: () => adapter.reads.chainId(),
        latestBlock: async () => pinned,
        approverState: async (vault: Address, blockNumber: bigint) => {
          at(blockNumber)
          return adapter.reads.approverState(vault, blockNumber)
        },
      }),
      quoteTrade: async (_question, block) => {
        at(block)
        return quote.priceBasis.quote
      },
      readSecondPrice: async (token, block) => {
        at(block)
        return readSecondPrice(token, block)
      },
      readVenue: async (_question, block) => {
        at(block)
        return readVenue(pinned)
      },
    })
  }
}

/** The four reads the buy-quote route makes of BNB Chain, at the latest block. */
export function bnbBuyReader(client: BscClient, vault: Address): BnbBuyReader {
  const reader = escrowVault(client, vault)
  return Object.freeze({
    bscUsdBalance: (payer: Address) => balanceOf(USDT, payer, client),
    keyUsed: (claimKey: Address) => reader.keyUsed(claimKey),
    permit2Allowance: (payer: Address) => allowance(USDT, payer, PERMIT2, client),
    permit2Nonce: (payer: Address) => unusedPermit2Nonce(client, payer),
  })
}

async function chainIdOf(client: Pick<BscClient, 'getChainId'>): Promise<number | null> {
  try {
    return await client.getChainId()
  } catch {
    return null
  }
}

async function pings(store: Store): Promise<boolean> {
  try {
    return (await store.redis.eval(PING_SCRIPT, [], [])) === 'PONG'
  } catch {
    return false
  }
}

/**
 * Builds BnbDeps from `env`. First, with no request: the BNB server settings (parseServerEnv: OC_API_KEY,
 * OC_SECRET_KEY, RELAYER_PRIVATE_KEY, MOI_VAULT_ADDRESS, BSC_RPC_URL and the relayer gas ceiling), BNB_PRIVATE_RPC
 * (required: a purchase goes out only through it), BNB_HISTORY_RPC and BNB_LOGS_RPC (https, with their defaults),
 * BNB_ESCROW_RELAYER_DAILY_CAP_WEI (default 0.01 BNB), the Base feed node and the store settings, and the shared
 * services. Then, together: checkVaultApprover('bnb', ...) on the BSC node, the history node's chain id, and a store
 * PING. Throws one EscrowBootError naming every problem found at the first stage that had any, never a value. Then
 * builds the adapter, the relayer with the private RPC and the day cap, and each handler's deps. Makes no request
 * beyond those four checks.
 */
export async function buildBnbDeps(env: Env = process.env, parts: BnbBootParts = {}): Promise<BnbDeps> {
  const problems: string[] = []
  const record = currentVault(56)
  if (record === null || record.generation !== 'v3') throw new EscrowBootError(['The registry lists no version 3 vault on BNB Chain.'])
  const vault = record.address
  const settings = readSettings(env, problems)
  let services: EscrowServices | undefined
  try {
    services = parts.services ?? escrowServices(env)
  } catch (error) {
    problems.push(...(error instanceof EscrowBootError ? error.problems : ['The shared services could not be built.']))
  }
  if (problems.length > 0 || settings === undefined || services === undefined) throw new EscrowBootError(problems)

  const client = parts.client ?? createBscClient(settings.server.BSC_RPC_URL)
  const history = parts.history ?? createBscClient(settings.historyRpc)
  const logs = parts.logs ?? createBscClient(settings.logsRpc)
  const feedClient = parts.feedClient ?? (makeMainnetClient(settings.feed) as unknown as RouteQuoteDeps['feedClient'])
  let kv: KvStore
  try {
    kv = parts.kv ?? createUpstashStore({ url: settings.store.UPSTASH_REDIS_REST_URL, token: settings.store.UPSTASH_REDIS_REST_TOKEN })
  } catch {
    throw new EscrowBootError(['UPSTASH_REDIS_REST_URL must be an https origin with no path for the BNB relayer.'])
  }

  const roles = {
    chainId: () => client.getChainId(),
    approver: (at: Address) => escrowVault(client, at).approver(),
    owner: (at: Address) => escrowVault(client, at).owner(),
  }
  const [approverCheck, historyChain, storeAnswers] = await Promise.all([checkVaultApprover('bnb', roles, env), chainIdOf(history), pings(services.store)])
  if (!approverCheck.ok) problems.push(...approverCheck.problems)
  if (historyChain !== 56) problems.push('The BNB_HISTORY_RPC node did not answer for BNB Chain (56).')
  if (!storeAnswers) problems.push('The store did not answer a ping.')
  if (problems.length > 0 || !approverCheck.ok) throw new EscrowBootError(problems)
  const approverAccount = approverCheck.approver.account
  const { store, shared } = services

  const relayer = createEscrowRelayer({
    account: privateKeyToAccount(settings.server.RELAYER_PRIVATE_KEY),
    client,
    // viem's sendRawTransaction on a public client never retries, so one send is one broadcast.
    walletClient: client,
    privateRpc: createPrivateRpc(settings.privateRpcUrl),
    vault,
    store: kv,
    maxGasPriceWei: settings.server.MOI_RELAYER_MAX_GAS_PRICE_WEI,
    dailyCapWei: settings.dailyCapWei,
    slotValue: bnbValueAtCreation({ history, vault }),
    log,
  })

  // The slot store reads hasClaimed through the adapter it is handed to, so both see one set of reads.
  let built: ChainAdapter | undefined
  const readsOf = (): ChainReads => {
    if (built === undefined) throw new Error('The BNB adapter is not built yet.')
    return built.reads
  }
  const forwarded: Pick<ChainReads, 'chainId' | 'latestBlock' | 'hasClaimed'> = {
    chainId: () => readsOf().chainId(),
    latestBlock: () => readsOf().latestBlock(),
    hasClaimed: (at, giftId, recipient, blockNumber) => readsOf().hasClaimed(at, giftId, recipient, blockNumber),
  }
  const own = <R extends Readonly<{ chainId: number; vault: Address }>>(ref: R): R => {
    if (ref?.chainId !== 56 || parseAddress(ref.vault) !== vault) throw new TypeError('This wallet proof serves only the version 3 BNB vault.')
    return { ...ref, vault }
  }
  const walletProof: WalletProof = Object.freeze({
    issueWalletChallenge: async (c, chainNow) => issueWalletChallenge(store, own(c), chainNow),
    checkWalletProof: async (p, chainNow) => checkWalletProof({ store, client }, own(p), chainNow),
  })
  const adapter = bnbEscrowAdapter({
    client,
    history,
    approverAccount,
    slots: escrowSlotStore({ store, chainId: 56, vault, reads: forwarded }),
    walletProof,
    relayer,
    watchStore: watchStoreOn(store),
  })
  built = adapter

  const payerProof: PayerProofDeps = Object.freeze({
    payerProofStore: payerProofStore(store),
    verifyErc1271: makeErc1271Verifier(56, client),
    identityHashKey: services.identityHashKey,
    serverClock: services.serverClock,
  })
  const venue = bnbVenueReading(client, venueReviews(store))
  const api = createWeb3Api({ apiKey: settings.server.OC_API_KEY, secretKey: settings.server.OC_SECRET_KEY })
  const sigLog = signatureLog(store)

  const buy: BnbBuyDeps = Object.freeze({
    vault,
    store,
    limiters: services.limiters,
    shared,
    rules: adapter.rules,
    payerProof,
    signatureLog: sigLog,
    reader: bnbBuyReader(client, vault),
    tokenWatch: adapter.tokenWatch,
    approver: approverAccount.address,
    quote: (request) => quoteVaultBuy(request, { api, client, feedClient }),
    serverOkChain: bnbServerOkChain({
      adapter,
      readSecondPrice: (token, block) => readBnbSecondPrice({ client, feedClient }, token, block),
      readVenue: (block) => venue(block.number),
    }),
    simulate: (batch) => simulateBnbBuy({ client, batch, log: (detail) => log({ event: 'bnb_buy_simulation', detail: loggableDetail(detail) }) }),
    relayer,
    log,
  })

  return Object.freeze({
    vault,
    approver: approverAccount.address,
    services,
    client,
    adapter,
    relayer,
    gate: { ...shared, adapters: [adapter], log },
    decline: { limits: shared.limits, clientAddress: shared.clientAddress, failureKind: shared.failureKind, adapters: [adapter], log },
    challenge: {
      signIn: shared.signIn,
      limits: shared.limits,
      clientAddress: shared.clientAddress,
      platformCountry: shared.platformCountry,
      failureKind: shared.failureKind,
      adapters: [adapter],
      log,
    },
    buy,
    keeper: Object.freeze({ vault, client, history, logs, relayer, store, signatureLog: sigLog, log }),
  })
}

/**
 * The stock list's deps from `env`: the BSC node (BSC_RPC_URL, https, the public node by default), Binance's Web3 API
 * (OC_API_KEY, OC_SECRET_KEY). Makes no request. Throws an EscrowBootError naming
 * the settings that are missing or malformed.
 */
export function buildBnbReadDeps(env: Env = process.env): BnbReadDeps {
  const problems: string[] = []
  const record = currentVault(56)
  if (record === null || record.generation !== 'v3') throw new EscrowBootError(['The registry lists no version 3 vault on BNB Chain.'])
  const rpc = httpsSetting(env, 'BSC_RPC_URL', DEFAULT_BSC_RPC_URL, problems)
  let api: Web3Api | undefined
  try {
    api = createWeb3Api({ apiKey: env.OC_API_KEY ?? '', secretKey: env.OC_SECRET_KEY ?? '' })
  } catch {
    problems.push('OC_API_KEY and OC_SECRET_KEY are needed for the stock prices.')
  }
  if (problems.length > 0 || api === undefined) throw new EscrowBootError(problems)
  return Object.freeze({ vault: record.address, client: createBscClient(rpc), api })
}

/** BNB's version 3 route deps for this server instance, built on the first request (frame.ts lazyDeps). */
export const bnbDeps: LazyDeps<BnbDeps> = lazyDeps('bnb', () => buildBnbDeps(process.env))
/** The stock list's deps for this server instance, apart from bnbDeps so a price shows without the purchase keys. */
export const bnbReadDeps: LazyDeps<BnbReadDeps> = lazyDeps('bnb-read', () => buildBnbReadDeps(process.env))
