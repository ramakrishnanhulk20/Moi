import 'server-only'
import type { Address } from 'viem'
import type { ChainAdapter, ChainBlock } from '@moi/escrow/adapter'
import type { DeclineDeps } from '@moi/escrow/decline'
import { loggableDetail, type GateDeps } from '@moi/escrow/gate'
import { loadBaseEscrowRecord, type BaseEscrowRecord } from '@moi/escrow/records'
import type { SecondPrice, ServerOkChain } from '@moi/escrow/serverOk'
import type { WalletChallengeDeps } from '@moi/escrow/walletChallenge'
import { erc20Abi } from '@moi/base/abi/erc20'
import { BASE_MAINNET_CHAIN_ID, BASE_USDC, type MainnetReader } from '@moi/base/aero'
import { makeMainnetClient } from '@moi/base/chain'
import { loadMainnetChainEnv, loadMainnetReadEnv, type MainnetChainEnv, type MainnetReadEnv } from '@moi/base/env'
import { BASE_ESCROW_VAULT, baseEscrowAdapter } from '@moi/base/escrow/adapter'
import { simulateBuy } from '@moi/base/escrow/buyCalls'
import { quoteBuy, type BuyQuote } from '@moi/base/escrow/buyQuote'
import { escrowRelayer, type EscrowRelayer } from '@moi/base/escrow/relay'
import { escrowVault } from '@moi/base/escrow/vault'
import { multiplierChanging, readPriceInputs, SEQUENCER_GRACE_SECONDS } from '@moi/base/price'
import { makeRelayerWalletClient, relayerLimits, type RelayerDeps } from '@moi/base/relayer'
import { stockByToken } from '@moi/base/stocks'
import type { Store } from '@moi/base/store'
import { readJsonBody, toJson } from '../http.ts'
import { APPROVER_CHECK_TIMEOUT_MS, checkVaultApprover, type VaultApprover } from './approverKeys.ts'
import type { BaseBuyChain, BaseBuyDeps } from './baseBuy.ts'
import { baseVenueId, readBaseVenue, type BaseVenueReader } from './baseVenue.ts'
import { makeErc1271Verifier } from './erc1271.ts'
import { EscrowBootError, lazyDeps, type LazyDeps } from './frame.ts'
import { payerProofStore } from './payerProofStore.ts'
import { escrowServices, type EscrowServices } from './services.ts'
import { signatureLog, type SignatureLog } from './signatureLog.ts'
import { venueReviews, type VenueReviews } from './venueReview.ts'

// Everything the version 3 Base routes run on, built once per server instance and only after the start-up checks
// pass (ruling 23): the vault's approver key, its setting, the deploy record and the vault's approver() are one
// address, the vault's owner is no key this server holds, and the store answers. Any problem stops these routes
// alone; the first vault's routes and BNB Chain's never build any of this.

export type BaseMainnetClient = ReturnType<typeof makeMainnetClient>

export type BaseEscrowDeps = Readonly<{
  client: BaseMainnetClient
  store: Store
  approver: VaultApprover
  adapter: ChainAdapter
  relayer: EscrowRelayer
  /** The Base relayer, as the keeper takes it. Its day key is the one the first vault's sends count on. */
  relayerDeps: RelayerDeps
  signatureLog: SignatureLog
  venueReviews: VenueReviews
  gate: GateDeps
  decline: DeclineDeps
  challenge: WalletChallengeDeps
  buy: BaseBuyDeps
  log: (line: object) => void
}>

/** How the build reaches each outside service. Tests stand in fakes; the server uses baseEscrowConnectors. */
export type BaseEscrowConnectors = Readonly<{
  services: (env: Record<string, string | undefined>) => EscrowServices
  mainnetClient: (env: MainnetReadEnv) => BaseMainnetClient
  /** PING on the store's own client; the answer must be 'PONG'. */
  pingStore: (store: Store) => Promise<unknown>
  record: () => BaseEscrowRecord
}>

export const baseEscrowConnectors: BaseEscrowConnectors = Object.freeze({
  services: (env: Record<string, string | undefined>) => escrowServices(env),
  mainnetClient: (env: MainnetReadEnv) => makeMainnetClient(env),
  pingStore: async (store: Store) => {
    // The store's type leaves PING out on purpose; the client underneath is a full Upstash client, as boot.ts uses.
    const ping = (store.redis as unknown as { ping?: unknown }).ping
    if (typeof ping !== 'function') throw new Error('The store client cannot PING.')
    return (ping as () => Promise<unknown>).call(store.redis)
  },
  record: loadBaseEscrowRecord,
})

// One line of JSON per event. Every caller writes its lines from parsed values and its own codes only.
function log(line: object): void {
  console.log(toJson(line))
}

async function withTimeout<T>(work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The check ran past its time limit.')), APPROVER_CHECK_TIMEOUT_MS)
  })
  try {
    return await Promise.race([Promise.resolve().then(work), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function storeProblem(connectors: BaseEscrowConnectors, store: Store): Promise<string | undefined> {
  try {
    return (await withTimeout(() => connectors.pingStore(store))) === 'PONG' ? undefined : 'The store answered PING with something other than PONG.'
  } catch {
    return 'The store did not answer PING.'
  }
}

function chainlinkNone(detail: string): SecondPrice {
  return { kind: 'none', detail }
}

/**
 * The second price for a Base purchase (V3-C22, V3-C84): the stock's Chainlink answer at `blockNumber`, with the
 * token's own decimals read at that block. 'none' for a token that is not a launch stock, an answer that is not
 * positive, a sequencer that is down or came up within SEQUENCER_GRACE_SECONDS, and a share multiplier change the
 * answer may not include (price.ts multiplierChanging). Freshness and the gap to the quote are decideServerOk's.
 * Throws on any failed read, which decideServerOk refuses as second_price_unavailable.
 */
export async function chainlinkSecondPrice(client: MainnetReader, token: Address, blockNumber: bigint): Promise<SecondPrice> {
  const stock = stockByToken(token)
  if (stock === undefined) return chainlinkNone('not_a_launch_stock')
  const [inputs, decimals] = await Promise.all([
    readPriceInputs(client, stock, blockNumber),
    client.readContract({ address: stock.token, abi: erc20Abi, functionName: 'decimals', blockNumber }),
  ])
  if (inputs.answer <= 0n) return chainlinkNone('nonpositive')
  if (inputs.sequencerAnswer !== 0n) return chainlinkNone('sequencer_down')
  if (inputs.blockTimestamp - inputs.sequencerStartedAt <= SEQUENCER_GRACE_SECONDS) return chainlinkNone('sequencer_grace')
  if (multiplierChanging(inputs)) return chainlinkNone('multiplier_change')
  return { kind: 'price', provider: 'chainlink', token: stock.token, usd8PerToken: inputs.answer, tokenDecimals: Number(decimals), updatedAt: inputs.updatedAt }
}

export type ServerOkChainParts = Readonly<{
  adapter: Pick<ChainAdapter, 'chainId' | 'vault' | 'rules' | 'approverAccount' | 'reads'>
  client: MainnetReader & BaseVenueReader
  venueReviews: Pick<VenueReviews, 'readReviewed'>
}>

/**
 * The ServerOkChain for one Base purchase, pinned to its quote (ruling 1, S7 ruling 2): latestBlock answers the
 * quote's own block and time, so the deadline is that block's time plus 300 seconds and every read decideServerOk
 * makes is at that block; quoteTrade answers the quote itself (quoteBuy's basis); readSecondPrice is
 * chainlinkSecondPrice; readVenue is baseVenue.ts's fingerprint beside the review stored for the stock's pool, and
 * throws when the route asked about is not the vault's poolRoute at that block or the review cannot be read. Each read
 * throws for any block but the quote's. Throws TypeError for a block that is not the quote's.
 */
export function baseServerOkChain(parts: ServerOkChainParts, quote: BuyQuote, block: ChainBlock): ServerOkChain {
  if (block?.number !== quote.blockNumber || typeof block.timestamp !== 'bigint') throw new TypeError('A ServerOk is decided at its quote\'s own block.')
  const { adapter, client } = parts
  const at: ChainBlock = Object.freeze({ number: block.number, timestamp: block.timestamp })
  const pinnedTo = (asked: ChainBlock) => {
    if (asked?.number !== at.number || asked.timestamp !== at.timestamp) throw new Error('Asked about a block other than the quote\'s.')
  }
  return Object.freeze({
    chainId: adapter.chainId,
    vault: adapter.vault,
    rules: adapter.rules,
    approverAccount: adapter.approverAccount,
    reads: Object.freeze({
      chainId: () => adapter.reads.chainId(),
      latestBlock: async () => at,
      approverState: (vault: Address, blockNumber: bigint) => adapter.reads.approverState(vault, blockNumber),
    }),
    quoteTrade: async (_question, asked) => {
      pinnedTo(asked)
      return quote.basis
    },
    readSecondPrice: async (token, asked) => {
      pinnedTo(asked)
      return chainlinkSecondPrice(client, token, at.number)
    },
    readVenue: async (question, asked) => {
      pinnedTo(asked)
      const pool = baseVenueId(question.token)
      if (pool === undefined) throw new TypeError('The token is not one of Moi\'s Base launch stocks.')
      const [reviewed, current] = await Promise.all([parts.venueReviews.readReviewed(BASE_MAINNET_CHAIN_ID, pool), readBaseVenue(client, question.token, at.number)])
      if (reviewed === 'store_unavailable') throw new Error('The venue review could not be read.')
      if (typeof question.route !== 'string' || current.route !== question.route.toLowerCase()) throw new Error('The route is not the vault\'s for this token.')
      return { reviewed, current: current.fingerprint }
    },
  })
}

function buyChain(client: BaseMainnetClient): BaseBuyChain {
  const vault = escrowVault(client, BASE_ESCROW_VAULT)
  // Upstream words go to the log only as plain text with no "/", so no RPC address rides along.
  const detailLog = (event: string) => (detail: unknown) => log({ event, detail: loggableDetail(detail) })
  return Object.freeze({
    usdcBalance: (payer: Address) => client.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [payer] }),
    keyUsed: (claimKey: Address) => vault.keyUsed(claimKey),
    quote: (q: Readonly<{ token: Address; slots: number; amountIn: bigint }>) =>
      quoteBuy({ client, vault: BASE_ESCROW_VAULT, ...q, log: (line) => log({ event: 'buy_quote_detail', code: line.code, detail: loggableDetail(line.detail) }) }),
    block: async (blockNumber: bigint) => {
      const block = await client.getBlock({ blockNumber })
      if (block.number !== blockNumber) throw new Error('The RPC answered for another block.')
      return { number: blockNumber, timestamp: block.timestamp }
    },
    simulate: (shape) => simulateBuy({ client, shape, log: detailLog('buy_simulation_detail') }),
  })
}

/**
 * Builds the version 3 Base routes' deps from `env`, failing closed: every settings loader must pass (the shared
 * services, BASE_MAINNET_RPC with its fallback, the Base relayer key and limits); then, side by side, checkVaultApprover
 * ('base') through the vault reader on that client and a store PING, each held to APPROVER_CHECK_TIMEOUT_MS. Every
 * problem found is collected into one EscrowBootError, written from setting names and fixed text only. Only once all
 * pass are the relayer, the adapter, the payer proof, the signature log and the venue reviews built, none of which
 * makes a request.
 */
export async function buildBaseEscrowDeps(
  env: Record<string, string | undefined> = process.env,
  connectors: BaseEscrowConnectors = baseEscrowConnectors,
): Promise<BaseEscrowDeps> {
  const problems: string[] = []
  const load = <T>(loader: (source: Record<string, string | undefined>) => T): T | undefined => {
    try {
      return loader(env)
    } catch (error) {
      // The loaders write their messages from setting names only.
      if (error instanceof EscrowBootError) problems.push(...error.problems)
      else problems.push(error instanceof Error ? error.message : 'A settings loader failed.')
      return undefined
    }
  }
  const services = load<EscrowServices>(connectors.services)
  const readEnv = load<MainnetReadEnv>(loadMainnetReadEnv)
  const chainEnv = load<MainnetChainEnv>(loadMainnetChainEnv)
  if (services === undefined || readEnv === undefined || chainEnv === undefined) throw new EscrowBootError(problems)

  const client = connectors.mainnetClient(readEnv)
  const record = connectors.record()
  const reader = {
    chainId: () => client.getChainId(),
    approver: async (vault: Address) => escrowVault(client, vault).approver(),
    owner: async (vault: Address) => escrowVault(client, vault).owner(),
  }
  const [approver, storeAnswer] = await Promise.all([checkVaultApprover('base', reader, env, record), storeProblem(connectors, services.store)])
  if (!approver.ok) problems.push(...approver.problems)
  if (storeAnswer !== undefined) problems.push(storeAnswer)
  if (approver.ok && approver.approver.vault !== BASE_ESCROW_VAULT) problems.push('The Base deploy record and the vault registry name different vaults.')
  if (problems.length > 0 || !approver.ok) throw new EscrowBootError(problems)

  const { store, shared } = services
  const relayerDeps: RelayerDeps = Object.freeze({
    chainId: BASE_MAINNET_CHAIN_ID,
    client,
    walletClient: makeRelayerWalletClient('base', readEnv.BASE_MAINNET_RPC, chainEnv.BASE_MAINNET_RELAYER_KEY),
    vault: BASE_ESCROW_VAULT,
    store,
    limits: relayerLimits({
      RELAYER_MAX_FEE_PER_GAS_WEI: chainEnv.BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI,
      RELAYER_DAILY_CAP_WEI: chainEnv.BASE_MAINNET_RELAYER_DAILY_CAP_WEI,
    }),
    log,
  })
  const relayer = escrowRelayer(relayerDeps)
  const adapter = baseEscrowAdapter({ client, store, approverAccount: approver.approver.account, relayer })
  const signatures = signatureLog(store)
  const reviews = venueReviews(store)
  const payerProof = Object.freeze({
    payerProofStore: payerProofStore(store),
    verifyErc1271: makeErc1271Verifier(BASE_MAINNET_CHAIN_ID, client),
    identityHashKey: services.identityHashKey,
    serverClock: services.serverClock,
  })
  const buy: BaseBuyDeps = Object.freeze({
    shared,
    limiters: services.limiters,
    adapter,
    payerProof,
    signatureLog: signatures,
    chain: buyChain(client),
    serverOkChain: (quote: BuyQuote, block: ChainBlock) => baseServerOkChain({ adapter, client, venueReviews: reviews }, quote, block),
    relayer,
    log,
  })
  const adapters = Object.freeze([adapter])
  return Object.freeze({
    client,
    store,
    approver: approver.approver,
    adapter,
    relayer,
    relayerDeps,
    signatureLog: signatures,
    venueReviews: reviews,
    gate: Object.freeze({ ...shared, adapters, log }),
    decline: Object.freeze({ ...shared, adapters, log }),
    challenge: Object.freeze({ ...shared, adapters, log }),
    buy,
    log,
  })
}

/** The version 3 Base routes' deps for this instance, built on first use (frame.ts lazyDeps). */
export const baseEscrowDeps: LazyDeps<BaseEscrowDeps> = lazyDeps('base-escrow', () => buildBaseEscrowDeps())

/**
 * Whether the request's body is a JSON object with its own `vault` field (ruling 21): a claim, decline or wallet
 * challenge for a version 3 vault names its vault, and one for the first vault never did. Read from a copy, so the
 * request is left whole for whichever route takes it, under http.ts's same size cap; anything that does not read as
 * such an object is false and goes to the first vault's handler, which refuses it as before.
 */
export async function bodyNamesVault(request: Request): Promise<boolean> {
  let read: Awaited<ReturnType<typeof readJsonBody>>
  try {
    read = await readJsonBody(request.clone())
  } catch {
    return false
  }
  if (!read.ok) return false
  const { body } = read
  return typeof body === 'object' && body !== null && !Array.isArray(body) && Object.hasOwn(body, 'vault')
}
