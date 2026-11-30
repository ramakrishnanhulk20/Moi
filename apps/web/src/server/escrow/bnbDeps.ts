import 'server-only'
import { toHex, type Address } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { makeMainnetClient } from '@moi/base/chain'
import { loadMainnetReadEnv, loadStoreEnv, type MainnetReadEnv, type StoreEnv } from '@moi/base/env'
import { escrowSlotStore } from '@moi/base/escrow/slotStore'
import type { Store } from '@moi/base/store'
import { checkWalletProof, issueWalletChallenge } from '@moi/base/walletProof'
import { allowance, balanceOf, createBscClient, DEFAULT_BSC_RPC_URL, USDT } from '@moi/bnb/chain'
import { EnvError, parseServerEnv, type ServerEnv } from '@moi/bnb/env'
import { bStockGiftVaultAbi } from '@moi/bnb/escrow/abi'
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
import { loadBnbEscrowRecord, type BnbEscrowRecord } from '@moi/escrow/records'
import { currentVault, parseAddress } from '@moi/escrow/registry'
import type { SecondPrice, ServerOkChain, VenueReading } from '@moi/escrow/serverOk'
import { PERMIT2 } from '@moi/escrow/typedData'
import type { WalletChallengeDeps } from '@moi/escrow/walletChallenge'
import { toJson } from '../http.ts'
import { checkVaultApprover, strictKeyAccount, withTimeout } from './approverKeys.ts'
import type { BnbKeeperDeps } from './bnbAlarm.ts'
import type { BnbBuyDeps, BnbBuyReader } from './bnbBuy.ts'
import { bnbVenueReading } from './bnbVenue.ts'
import { makeErc1271Verifier } from './erc1271.ts'
import { EscrowBootError, lazyDeps, type LazyDeps } from './frame.ts'
import { payerProofStore } from './payerProofStore.ts'
import { FIRST_GIFT_ID } from './purchaseAlarm.ts'
import { escrowServices, type EscrowServices } from './services.ts'
import { signatureLog } from './signatureLog.ts'
import { venueReviews } from './venueReview.ts'

// Everything BNB Chain's version 3 routes use, built once per server instance on the first request and kept
// (frame.ts lazyDeps). Nothing serves until the approver key, its setting, the deploy record and the vault's
// approver() agree, the store answers, and the history and logs nodes prove they answer what Moi reads from them; a
// failure stops these routes only, and the old BNB routes under the catch-all never see it. The purchase part is built
// on top of the exits and needs settings they never read, so a gift can still be claimed, handed back or refunded
// while purchases are not set up. Every client handed to @moi/bnb is made by @moi/bnb's own createBscClient, because
// that package tells reverts and missing receipts apart by its own copy of viem's error classes, and an error from
// another copy would read as an outage.

/**
 * Blocks from the version 3 vault's deploy block that each BNB node must answer eth_getLogs over at start-up. They hold
 * the vault's deploy transaction and nothing else of the vault's, so the right answer is known before asking.
 */
export const BNB_NODE_PROOF_BLOCKS = 5_000n
/**
 * The vault's own logs in its deploy transaction's receipt on the official BSC node (read 30 November 2026). A node that
 * answers fewer over BNB_NODE_PROOF_BLOCKS is dropping old logs without saying so, and each gift's value and the
 * purchase alarm read logs from these nodes.
 */
export const BNB_DEPLOY_RECEIPT_LOGS = 11
/** The version 3 relayer's day cap in wei unless BNB_ESCROW_RELAYER_DAILY_CAP_WEI names another: 0.01 BNB (ruling 11). */
export const DEFAULT_BNB_ESCROW_DAILY_CAP_WEI = 10_000_000_000_000_000n
/**
 * The relayer's gas price ceiling in wei unless MOI_RELAYER_MAX_GAS_PRICE_WEI names another: 3 gwei, the default
 * @moi/bnb's parseServerEnv gives, which escrowBnbDeps.test.ts holds this equal to.
 */
export const DEFAULT_BNB_RELAYER_MAX_GAS_PRICE_WEI = 3_000_000_000n

type Env = Readonly<Record<string, string | undefined>>
type BscClient = ReturnType<typeof createBscClient>

/**
 * What the exits run on (claims, hand-backs, wallet challenges and the daily keeper), and what the purchase part is
 * built on, with no purchase setting read: no BNB_PRIVATE_RPC, OC_API_KEY, OC_SECRET_KEY or Base feed node.
 */
export type BnbExitDeps = Readonly<{
  vault: Address
  approver: Address
  services: EscrowServices
  client: BscClient
  adapter: ChainAdapter
  relayer: EscrowRelayer
  /** Whether the relayer holds BNB_PRIVATE_RPC, the only way it sends a purchase. */
  relaysPurchases: boolean
  gate: GateDeps
  decline: DeclineDeps
  challenge: WalletChallengeDeps
  keeper: BnbKeeperDeps
}>

/**
 * Every BNB version 3 route's deps. `buy` is null while the purchase settings are missing or malformed: the purchase
 * routes then answer 'unavailable' with 503, as for deps that could not be built, and every exit still serves.
 */
export type BnbDeps = BnbExitDeps & Readonly<{ buy: BnbBuyDeps | null }>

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
  /** The version 3 deploy record the approver and node checks hold the chain to. */
  record?: BnbEscrowRecord
}>

type ExitSettings = Readonly<{
  relayerAccount: PrivateKeyAccount
  bscRpc: string
  maxGasPriceWei: bigint
  privateRpcUrl: string | null
  historyRpc: string
  logsRpc: string
  dailyCapWei: bigint
  store: StoreEnv
}>

type BuySettings = Readonly<{ server: ServerEnv; feed: MainnetReadEnv }>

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

// A node setting with no default: a public node that drops old logs or state answers as if there were none.
function requiredHttps(env: Env, name: string, why: string, problems: string[]): string | undefined {
  const value = set(env[name])
  if (value === undefined) {
    problems.push(`${name} is missing, and ${why}`)
    return undefined
  }
  try {
    if (new URL(value).protocol === 'https:') return value
  } catch {
    // Reported below with the setting's name only.
  }
  problems.push(`${name} must be an https URL.`)
  return undefined
}

function weiSetting(env: Env, name: string, fallback: bigint, problems: string[]): bigint {
  const text = set(env[name])
  if (text === undefined) return fallback
  if (WEI.test(text)) return BigInt(text)
  problems.push(`${name} must be a whole number of wei above zero.`)
  return fallback
}

function loadWith<T>(env: Env, loader: (source: Record<string, string | undefined>) => T, problems: string[]): T | undefined {
  try {
    return loader({ ...env })
  } catch (error) {
    problems.push(error instanceof Error ? error.message : 'A settings loader failed.')
    return undefined
  }
}

// Every message here names settings and fixed text only; the loaders this calls write theirs the same way. The rules
// for RELAYER_PRIVATE_KEY, BSC_RPC_URL and MOI_RELAYER_MAX_GAS_PRICE_WEI are parseServerEnv's, which the exits do not
// call because it also requires the purchase settings.
function readExitSettings(env: Env, problems: string[]): ExitSettings | undefined {
  const relayerAccount = strictKeyAccount(env.RELAYER_PRIVATE_KEY)
  if (relayerAccount === undefined) problems.push(`RELAYER_PRIVATE_KEY is ${set(env.RELAYER_PRIVATE_KEY) === undefined ? 'missing' : 'malformed'}.`)
  const bscRpc = httpsSetting(env, 'BSC_RPC_URL', DEFAULT_BSC_RPC_URL, problems)
  const maxGasPriceWei = weiSetting(env, 'MOI_RELAYER_MAX_GAS_PRICE_WEI', DEFAULT_BNB_RELAYER_MAX_GAS_PRICE_WEI, problems)
  const dailyCapWei = weiSetting(env, 'BNB_ESCROW_RELAYER_DAILY_CAP_WEI', DEFAULT_BNB_ESCROW_DAILY_CAP_WEI, problems)
  const historyRpc = requiredHttps(env, 'BNB_HISTORY_RPC', "each gift's value and the purchase alarm's gift counter are read from it.", problems)
  const logsRpc = requiredHttps(env, 'BNB_LOGS_RPC', "the purchase alarm reads the vault's events from it.", problems)
  // The exits send nothing privately, but a relayer holding the private RPC can tell whether a purchase stuck at one of
  // the shared wallet's nonces may still land, so a claim need not wait out that purchase's deadline. A value that
  // does not read is left out here; the purchase settings refuse it by name.
  let privateRpcUrl: string | null
  try {
    privateRpcUrl = privateRpcUrlFrom(env)
  } catch {
    privateRpcUrl = null
  }
  const store = loadWith(env, loadStoreEnv, problems)
  if (relayerAccount === undefined || historyRpc === undefined || logsRpc === undefined || store === undefined) return undefined
  return { relayerAccount, bscRpc, maxGasPriceWei, privateRpcUrl, historyRpc, logsRpc, dailyCapWei, store }
}

// The settings only a purchase needs: Binance's Web3 API keys (with the rest of parseServerEnv's server settings, as
// before the split), the private RPC every purchase goes out through, and the Base node the second price is read from.
function readBuySettings(env: Env, problems: string[]): BuySettings | undefined {
  let server: ServerEnv | undefined
  try {
    server = parseServerEnv({ ...env })
  } catch (error) {
    problems.push(error instanceof EnvError ? error.message : 'The BNB server settings could not be read.')
  }
  try {
    if (privateRpcUrlFrom(env) === null) problems.push('BNB_PRIVATE_RPC is missing, and a BNB purchase is sent only through the private RPC.')
  } catch (error) {
    problems.push(error instanceof PrivateRpcError ? error.message : 'BNB_PRIVATE_RPC could not be read.')
  }
  const feed = loadWith(env, loadMainnetReadEnv, problems)
  if (problems.length > 0 || server === undefined || feed === undefined) return undefined
  return { server, feed }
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

async function pings(store: Store): Promise<boolean> {
  try {
    return (await store.redis.eval(PING_SCRIPT, [], [])) === 'PONG'
  } catch {
    return false
  }
}

/** The reads the start-up proof makes of a history or logs node. */
export type ProvenNode = Pick<BscClient, 'getChainId' | 'request' | 'readContract'>

async function passes(check: () => Promise<boolean>): Promise<boolean> {
  try {
    return await check()
  } catch {
    return false
  }
}

// The answer is held like input: exactly BNB_DEPLOY_RECEIPT_LOGS logs, each the vault's own, from its deploy
// transaction, and none marked removed. A list that is merely not empty can still be missing logs.
async function answersDeployLogs(node: Pick<BscClient, 'request'>, vault: Address, deploy: BnbEscrowRecord): Promise<boolean> {
  const fromBlock = toHex(deploy.block)
  const toBlock = toHex(deploy.block + BNB_NODE_PROOF_BLOCKS - 1n)
  const raw: unknown = await withTimeout(() => node.request({ method: 'eth_getLogs', params: [{ address: vault, fromBlock, toBlock }] }))
  if (!Array.isArray(raw) || raw.length !== BNB_DEPLOY_RECEIPT_LOGS) return false
  return raw.every((entry: unknown) => {
    const log = (typeof entry === 'object' && entry !== null ? entry : {}) as Readonly<{ address?: unknown; transactionHash?: unknown; removed?: unknown }>
    return (
      typeof log.address === 'string' &&
      log.address.toLowerCase() === vault.toLowerCase() &&
      typeof log.transactionHash === 'string' &&
      log.transactionHash.toLowerCase() === deploy.deployTx &&
      log.removed !== true
    )
  })
}

/**
 * What the node `setting` names failed of the start-up proof, as fixed text naming the setting, never its value: it
 * reports BNB Chain; it answers eth_getLogs over the vault's first BNB_NODE_PROOF_BLOCKS blocks with exactly its deploy
 * transaction's BNB_DEPLOY_RECEIPT_LOGS logs; and, with `oldState`, it answers the vault's nextGiftId at the deploy
 * block as FIRST_GIFT_ID, which only a node keeping old state can. Each read fails after APPROVER_CHECK_TIMEOUT_MS.
 */
export async function nodeProblems(
  setting: 'BNB_HISTORY_RPC' | 'BNB_LOGS_RPC',
  node: ProvenNode,
  vault: Address,
  deploy: BnbEscrowRecord,
  oldState: boolean,
): Promise<string[]> {
  if (!(await passes(async () => (await withTimeout(() => node.getChainId())) === 56))) return [`The ${setting} node did not answer for BNB Chain (56).`]
  const counterAtDeploy = () => node.readContract({ address: vault, abi: bStockGiftVaultAbi, functionName: 'nextGiftId', blockNumber: deploy.block })
  const [logs, counter] = await Promise.all([
    passes(() => answersDeployLogs(node, vault, deploy)),
    oldState ? passes(async () => (await withTimeout(counterAtDeploy)) === FIRST_GIFT_ID) : Promise.resolve(true),
  ])
  const problems: string[] = []
  if (!counter) problems.push(`The ${setting} node did not answer nextGiftId ${FIRST_GIFT_ID} at the vault's deploy block, so it does not keep old state.`)
  if (!logs) {
    problems.push(`The ${setting} node did not answer eth_getLogs over the vault's first ${BNB_NODE_PROOF_BLOCKS} blocks with its deploy transaction's ${BNB_DEPLOY_RECEIPT_LOGS} logs.`)
  }
  return problems
}

/**
 * Builds the exits' deps from `env`. First, with no request: RELAYER_PRIVATE_KEY, BSC_RPC_URL (the public node by
 * default) and MOI_RELAYER_MAX_GAS_PRICE_WEI (3 gwei by default) under parseServerEnv's rules, BNB_HISTORY_RPC and
 * BNB_LOGS_RPC (required, https, no default), BNB_ESCROW_RELAYER_DAILY_CAP_WEI (0.01 BNB by default), the store settings,
 * and the shared services; BNB_PRIVATE_RPC is taken when it reads and left out when it does not. Then, together:
 * checkVaultApprover('bnb', ...) on the BSC node, nodeProblems for the history node (its chain, the deploy window's
 * logs and the counter at the deploy block) and for the logs node (its chain and the deploy window's logs), and a store
 * PING. Throws one EscrowBootError naming every problem found at the first stage that had any, never a value. Then
 * builds the relayer with the day cap, the adapter, and the claim, decline, wallet challenge and keeper deps. Never
 * reads OC_API_KEY, OC_SECRET_KEY or the Base feed node, and makes no request beyond those checks.
 */
export async function buildBnbExitDeps(env: Env = process.env, parts: BnbBootParts = {}): Promise<BnbExitDeps> {
  const problems: string[] = []
  const record = currentVault(56)
  if (record === null || record.generation !== 'v3') throw new EscrowBootError(['The registry lists no version 3 vault on BNB Chain.'])
  const vault = record.address
  const settings = readExitSettings(env, problems)
  let services: EscrowServices | undefined
  try {
    services = parts.services ?? escrowServices(env)
  } catch (error) {
    problems.push(...(error instanceof EscrowBootError ? error.problems : ['The shared services could not be built.']))
  }
  if (problems.length > 0 || settings === undefined || services === undefined) throw new EscrowBootError(problems)

  const client = parts.client ?? createBscClient(settings.bscRpc)
  const history = parts.history ?? createBscClient(settings.historyRpc)
  const logs = parts.logs ?? createBscClient(settings.logsRpc)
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
  const deploy = parts.record ?? loadBnbEscrowRecord()
  const [approverCheck, historyProblems, logsProblems, storeAnswers] = await Promise.all([
    checkVaultApprover('bnb', roles, env, deploy),
    nodeProblems('BNB_HISTORY_RPC', history, vault, deploy, true),
    nodeProblems('BNB_LOGS_RPC', logs, vault, deploy, false),
    pings(services.store),
  ])
  if (!approverCheck.ok) problems.push(...approverCheck.problems)
  problems.push(...historyProblems, ...logsProblems)
  if (!storeAnswers) problems.push('The store did not answer a ping.')
  if (problems.length > 0 || !approverCheck.ok) throw new EscrowBootError(problems)
  const approverAccount = approverCheck.approver.account
  const { store, shared } = services

  const relayer = createEscrowRelayer({
    account: settings.relayerAccount,
    client,
    // viem's sendRawTransaction on a public client never retries, so one send is one broadcast.
    walletClient: client,
    privateRpc: settings.privateRpcUrl === null ? null : createPrivateRpc(settings.privateRpcUrl),
    vault,
    store: kv,
    maxGasPriceWei: settings.maxGasPriceWei,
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

  return Object.freeze({
    vault,
    approver: approverAccount.address,
    services,
    client,
    adapter,
    relayer,
    relaysPurchases: settings.privateRpcUrl !== null,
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
    keeper: Object.freeze({ vault, client, history, logs, relayer, store, signatureLog: signatureLog(store), log }),
  })
}

/**
 * The purchase routes' deps on top of `exit`, from `env`, with no request: the BNB server settings (parseServerEnv:
 * OC_API_KEY, OC_SECRET_KEY, RELAYER_PRIVATE_KEY, MOI_VAULT_ADDRESS, BSC_RPC_URL and the relayer gas ceiling),
 * BNB_PRIVATE_RPC (required: a purchase goes out only through it, and the exits' relayer must hold it) and the Base
 * feed node. Throws one EscrowBootError naming every problem, never a value. The relayer, adapter, store and services
 * are the exits' own, so a purchase and a claim share one relayer and one send lock.
 */
export function buildBnbBuyDeps(exit: BnbExitDeps, env: Env = process.env, parts: Pick<BnbBootParts, 'feedClient'> = {}): BnbBuyDeps {
  const problems: string[] = []
  const settings = readBuySettings(env, problems)
  if (settings !== undefined && !exit.relaysPurchases) problems.push('BNB_PRIVATE_RPC is not the setting the relayer was built with.')
  if (problems.length > 0 || settings === undefined) throw new EscrowBootError(problems)

  const { vault, client, adapter, relayer, services } = exit
  const { store, shared } = services
  const feedClient = parts.feedClient ?? (makeMainnetClient(settings.feed) as unknown as RouteQuoteDeps['feedClient'])
  const api = createWeb3Api({ apiKey: settings.server.OC_API_KEY, secretKey: settings.server.OC_SECRET_KEY })
  const payerProof: PayerProofDeps = Object.freeze({
    payerProofStore: payerProofStore(store),
    verifyErc1271: makeErc1271Verifier(56, client),
    identityHashKey: services.identityHashKey,
    serverClock: services.serverClock,
  })
  const venue = bnbVenueReading(client, venueReviews(store))

  return Object.freeze({
    vault,
    store,
    limiters: services.limiters,
    shared,
    rules: adapter.rules,
    payerProof,
    signatureLog: signatureLog(store),
    reader: bnbBuyReader(client, vault),
    tokenWatch: adapter.tokenWatch,
    approver: exit.approver,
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
}

/**
 * BnbDeps from `env`: buildBnbExitDeps, which throws as it does, then buildBnbBuyDeps on top. When the purchase part
 * cannot be built, `buy` is null and its problems go to the log once, as one escrow_deps_failed line for 'bnb-buy'
 * naming settings only; its settings cannot change while the instance lives, so it is not tried again.
 */
export async function buildBnbDeps(env: Env = process.env, parts: BnbBootParts = {}): Promise<BnbDeps> {
  const exit = await buildBnbExitDeps(env, parts)
  let buy: BnbBuyDeps | null = null
  try {
    buy = buildBnbBuyDeps(exit, env, parts)
  } catch (error) {
    log({ event: 'escrow_deps_failed', route: 'bnb-buy', ...(error instanceof EscrowBootError ? { problems: error.problems } : { name: error instanceof Error ? error.name : 'unknown' }) })
  }
  return Object.freeze({ ...exit, buy })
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
