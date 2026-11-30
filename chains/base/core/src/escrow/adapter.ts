import { isAddress, isAddressEqual, maxUint256, type Address } from 'viem'
import type {
  ApproverAccount,
  ChainAdapter,
  ChainBlock,
  ChainReads,
  ClaimRelayer,
  EscrowGift,
  GiftRef,
  GiftValueReading,
  RegionRules,
  WalletProof,
} from '@moi/escrow/adapter'
import { parseAddress, vaultsOn } from '@moi/escrow/registry'
import { erc20Abi } from '../abi/erc20.ts'
import { BASE_MAINNET_CHAIN_ID, type MainnetReader } from '../aero.ts'
import { tokenAllows } from '../b20.ts'
import { assertChainId, type ChainReader } from '../chain.ts'
import { countryDecision } from '../country.ts'
import { DECLARATION_V1_HASH } from '../declaration.ts'
import { gateDecision } from '../gateTokens.ts'
import { readCountryStamp, stampDecision } from '../stamp.ts'
import { readCreationBlock, writeCreationBlock, type Store } from '../store.ts'
import { MAX_SEARCH_STEPS, type CreationBlockReader } from '../value.ts'
import { cachedGiftValue } from '../valueCache.ts'
import { isLiveB20 } from '../vault.ts'
import { checkWalletProof, issueWalletChallenge, type WalletProofReader } from '../walletProof.ts'
import { b20GiftVaultAbi } from './abi.ts'
import { escrowSlotStore } from './slotStore.ts'
import { escrowTokenWatch } from './tokenWatch.ts'
import { escrowVault } from './vault.ts'

// Base's side of the version 3 gate: every read, rule and store the chain-neutral gate in @moi/escrow asks of a
// chain, built from @moi/base's own modules for Moi's version 3 vault on Base. The approver key and the relayer are
// handed in, so this file holds no key and sends nothing.

const BASE = BASE_MAINNET_CHAIN_ID
const served = vaultsOn(BASE).filter((vault) => vault.generation === 'v3')
const [record] = served
if (served.length !== 1 || record === undefined) throw new Error('The registry must list exactly one version 3 vault on Base.')

/** B20GiftVault on Base mainnet, the vault this adapter serves, from its deploy record. */
export const BASE_ESCROW_VAULT: Address = record.address
const DEPLOY_BLOCK = record.deployBlock

/** Every read the adapter makes, on Base mainnet. One viem public client answers all of them. */
export type BaseEscrowClient = MainnetReader & CreationBlockReader & WalletProofReader & ChainReader

export type BaseEscrowAdapterDeps = Readonly<{
  client: BaseEscrowClient
  /** The store's Redis and prefix: slots, approvals, epochs, the token watch, the value verdicts. */
  store: Store
  /** The version 3 vault's own approver key (V3-C81). Its setting is read in apps/web, never here. */
  approverAccount: ApproverAccount
  /** The relayer for this vault, built in S9. */
  relayer: ClaimRelayer
}>

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const REGION_CHARS = `${LETTERS}0123456789`

function* everyRegion(): Generator<string> {
  for (const a of REGION_CHARS) {
    yield a
    for (const b of REGION_CHARS) {
      yield `${a}${b}`
      for (const c of REGION_CHARS) yield `${a}${b}${c}`
    }
  }
}

// country.ts keeps Base's list to itself and answers only through countryDecision, so the rules are read out of that
// one predicate over every value it accepts: each two-letter country, and in a country whose regions it splits, each
// region of one to three letters and digits. The gate's list can then never drift from the one Base's routes use.
function regionRulesOf(decide: typeof countryDecision): RegionRules {
  const blockedCountries = new Set<string>()
  const blockedRegions = new Map<string, Set<string>>()
  for (const a of LETTERS) {
    for (const b of LETTERS) {
      const country = `${a}${b}`
      const bare = decide(country, null)
      if (bare.allowed) continue
      if (bare.reason === 'blocked_country') blockedCountries.add(country)
      if (bare.reason !== 'blocked_region') continue
      const regions = new Set<string>()
      for (const region of everyRegion()) if (!decide(country, region).allowed) regions.add(region)
      blockedRegions.set(country, regions)
    }
  }
  return { blockedCountries, blockedRegions }
}

/** Base's region list (V3-C26) as the gate's RegionRules, read out of country.ts's countryDecision. */
export const BASE_REGION_RULES: RegionRules = regionRulesOf(countryDecision)

// USDC carries 6 decimals and the gate's dollars carry 8.
const USDC_TO_USD8 = 100n
const NOT_BOUGHT = 'none'
const SPENT = /^[1-9][0-9]{0,77}$/
const MAX_SLOTS = 500

// The read helpers in vault.ts, b20.ts and escrow/vault.ts read the client's block. Pinning them here means every
// answer one decision rests on comes from the block whose number it was handed.
function pinned(client: ChainReader, blockNumber: bigint): ChainReader {
  const readContract = ((parameters: Parameters<ChainReader['readContract']>[0]) =>
    client.readContract({ ...parameters, blockNumber })) as ChainReader['readContract']
  return { chain: client.chain, getChainId: () => client.getChainId(), readContract }
}

function blockOf(block: Readonly<{ number: bigint | null; timestamp: bigint }>): ChainBlock {
  if (typeof block?.number !== 'bigint' || typeof block.timestamp !== 'bigint') throw new Error('The RPC returned a block with no number.')
  return { number: block.number, timestamp: block.timestamp }
}

function ownVault(vault: unknown): Address {
  if (parseAddress(vault) !== BASE_ESCROW_VAULT) throw new TypeError('This adapter reads only its own version 3 vault on Base.')
  return BASE_ESCROW_VAULT
}

function ownGift<R extends GiftRef>(ref: R): R {
  if (ref?.chainId !== BASE) throw new TypeError('This adapter serves only Base mainnet.')
  return { ...ref, vault: ownVault(ref.vault) }
}

/**
 * The block that created `giftId` in the version 3 vault (V3-C47 measures value there), found exactly as value.ts's
 * giftCreationBlock finds one in the old vault, read with the version 3 ABI: a binary search on the public
 * nextGiftId between the vault's deploy block and the latest block, accepted only once the vault's GiftCreated log
 * for that id is found in that very block. Throws for an id below 1, a gift not created by the latest block, a
 * failed read, a search that does not settle, or a missing log. Nothing here sends a transaction.
 */
export async function escrowCreationBlock(client: CreationBlockReader, giftId: bigint): Promise<bigint> {
  if (typeof giftId !== 'bigint' || giftId < 1n || giftId > maxUint256) throw new RangeError('Gift ids start at 1.')
  const vault = BASE_ESCROW_VAULT
  const latest = await client.getBlockNumber({ cacheTime: 0 })
  if (DEPLOY_BLOCK > latest) throw new RangeError(`The vault's deploy block is after the latest block ${latest}.`)
  const exists = async (blockNumber: bigint) =>
    (await client.readContract({ address: vault, abi: b20GiftVaultAbi, functionName: 'nextGiftId', blockNumber })) > giftId
  if (!(await exists(latest))) throw new Error(`Gift ${giftId} does not exist at block ${latest}.`)

  let found = DEPLOY_BLOCK
  if (!(await exists(DEPLOY_BLOCK))) {
    let absent = DEPLOY_BLOCK
    let present = latest
    for (let step = 0; present - absent > 1n; step += 1) {
      if (step >= MAX_SEARCH_STEPS) throw new Error('The search for the creation block did not settle.')
      const middle = absent + (present - absent) / 2n
      if (await exists(middle)) present = middle
      else absent = middle
    }
    found = present
  }

  const created = await client.getContractEvents({
    address: vault,
    abi: b20GiftVaultAbi,
    eventName: 'GiftCreated',
    args: { giftId },
    fromBlock: found,
    toBlock: found,
    strict: true,
  })
  const matching = created.filter(
    (log) => parseAddress(log.address) === vault && log.args.giftId === giftId && log.blockNumber === found && log.removed !== true,
  )
  if (matching.length !== 1) throw new Error(`No GiftCreated log for gift ${giftId} in block ${found}.`)
  return found
}

function priced(gift: Pick<EscrowGift, 'slots'>, spent: bigint): GiftValueReading {
  if (!Number.isInteger(gift.slots) || gift.slots < 1 || gift.slots > MAX_SLOTS) throw new RangeError('slots must be 1 to 500.')
  const totalUsd8 = spent * USDC_TO_USD8
  return { kind: 'priced', perSlotUsd8: totalUsd8 / BigInt(gift.slots), totalUsd8 }
}

function unavailable(detail: string): GiftValueReading {
  return { kind: 'store_unavailable', detail }
}

/**
 * Builds the ChainAdapter for Moi's version 3 vault on Base, B20GiftVault at BASE_ESCROW_VAULT (V3-C25, C46, C47,
 * C48, C50, C68, C71, C82). Every read goes to that vault through escrow/vault.ts, pinned to the block it is handed,
 * and a read naming any other vault throws.
 * - refusesRecipient: the addresses the vault itself refuses beyond zero, itself and the gift's token: its own USDC()
 *   and ROUTER(), read from the vault, and any live B20 by Base's factory (V3-C24; the real guard is the own-wallet
 *   rule, V3-C71).
 * - tokenRulesAllow: b20.ts's tokenAllows, live at the block: the payout's scopes (the vault as sender and executor,
 *   the recipient as receiver, and the transfer pause) and the original sender's own sender scope (V3-C48).
 * - holderGate: gateTokens.ts's gateDecision on Base's list of gate tokens.
 * - valueAtCreation: a purchase is worth the USDC it spent, from the vault's own GiftBought log in the gift's
 *   creation block; a createGift gift is priced by Chainlink at that block through valueCache.ts, as today (Q5).
 * - rules: Base's region list and declaration; countryStamp: Coinbase's stamp, which can only deny (V3-C50).
 * - slots, tokenWatch: slotStore.ts and tokenWatch.ts here, keyed by this vault; walletProof: walletProof.ts.
 * Throws unless the client names Base mainnet, the approver is an account with an address and a signer, and the
 * relayer has its four functions.
 */
export function baseEscrowAdapter(deps: BaseEscrowAdapterDeps): ChainAdapter {
  const { client, store, approverAccount, relayer } = deps
  if (client?.chain?.id !== BASE) throw new TypeError('The Base adapter needs a Base mainnet client.')
  if (typeof approverAccount?.address !== 'string' || !isAddress(approverAccount.address) || typeof approverAccount.signTypedData !== 'function') {
    throw new TypeError('The approver must be an account that can sign typed data.')
  }
  const relayerParts = ['withRelayerLock', 'relayClaim', 'relayDecline', 'refusedBeforeSend'] as const
  if (!relayerParts.every((part) => typeof relayer?.[part] === 'function')) throw new TypeError('The relayer is missing a function.')

  const reads: ChainReads = Object.freeze({
    chainId: () => client.getChainId(),
    latestBlock: async () => blockOf(await client.getBlock({ blockTag: 'latest' })),
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    readGift: async (vault: Address, giftId: bigint, blockNumber?: bigint) =>
      escrowVault(blockNumber === undefined ? client : pinned(client, blockNumber), ownVault(vault)).getGift(giftId),
    approverState: async (vault: Address, blockNumber: bigint) => {
      const at = escrowVault(pinned(client, blockNumber), ownVault(vault))
      const [approver, epoch, stopped] = await Promise.all([at.approver(), at.approvalEpoch(), at.approverStopped()])
      return { approver, epoch, stopped }
    },
    hasClaimed: async (vault: Address, giftId: bigint, recipient: Address, blockNumber: bigint) =>
      escrowVault(pinned(client, blockNumber), ownVault(vault)).hasClaimed(giftId, recipient),
    refusesRecipient: async (vault: Address, recipient: Address, blockNumber: bigint) => {
      const at = pinned(client, blockNumber)
      const address = ownVault(vault)
      const [usdc, router, liveB20] = await Promise.all([
        at.readContract({ address, abi: b20GiftVaultAbi, functionName: 'USDC' }),
        at.readContract({ address, abi: b20GiftVaultAbi, functionName: 'ROUTER' }),
        isLiveB20(at, recipient),
      ])
      return isAddressEqual(recipient, usdc) || isAddressEqual(recipient, router) || liveB20 !== false
    },
    holderGate: async (gift: EscrowGift, recipient: Address, blockNumber: bigint) => {
      try {
        return await gateDecision(client, BASE, gift, recipient, blockNumber)
      } catch {
        return 'upstream_error'
      }
    },
    tokenRulesAllow: async (q: Readonly<{ token: Address; vault: Address; recipient: Address; sender: Address }>, blockNumber: bigint) => {
      const at = pinned(client, blockNumber)
      const vault = ownVault(q.vault)
      const [payout, origin] = await Promise.all([
        tokenAllows(at, q.token, { sender: vault, executor: vault, receiver: q.recipient }),
        tokenAllows(at, q.token, { sender: q.sender }),
      ])
      return payout.ok && origin.ok
    },
    reserve: async (token: Address, vault: Address, blockNumber: bigint) => {
      const at = pinned(client, blockNumber)
      const address = ownVault(vault)
      const [balance, owed] = await Promise.all([
        at.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [address] }),
        escrowVault(at, address).liabilities(token),
      ])
      return { balance, owed }
    },
  })

  // SET NX with no expiry: a gift's creation block never changes, so a second writer can only agree. A lost reply is
  // settled by reading the value back.
  const writeOnce = async (key: string, value: string): Promise<'written' | 'different' | 'store_unavailable'> => {
    let reply: unknown
    try {
      reply = await store.redis.set(key, value, { nx: true })
    } catch {
      reply = undefined
    }
    if (reply === 'OK') return 'written'
    try {
      const current = await store.redis.get(key)
      if (current === value) return 'written'
      return typeof current === 'string' ? 'different' : 'store_unavailable'
    } catch {
      return 'store_unavailable'
    }
  }

  // undefined for a gift createGift made, which Chainlink prices. A purchase's record is the vault's own log, read
  // once and kept under the gift's hash tag as the USDC it spent, or as NOT_BOUGHT.
  const purchaseValue = async (gift: EscrowGift, ref: GiftRef): Promise<GiftValueReading | undefined> => {
    const key = `${store.prefix}{g:${BASE}:${BASE_ESCROW_VAULT.toLowerCase()}:${ref.giftId}}:buy`
    let stored: unknown
    try {
      stored = await store.redis.get(key)
    } catch {
      return unavailable('purchase_read')
    }
    if (stored === NOT_BOUGHT) return undefined
    if (stored !== null) return typeof stored === 'string' && SPENT.test(stored) ? priced(gift, BigInt(stored)) : unavailable('purchase_malformed')

    // V3-C32: a value stored for good must never come from another chain's answers.
    await assertChainId(client, BASE)
    const cached = await readCreationBlock(store, ref)
    if (cached === 'store_unavailable') return unavailable('creation_block')
    let creationBlock = cached
    if (creationBlock === undefined) {
      creationBlock = await escrowCreationBlock(client, ref.giftId)
      const written = await writeCreationBlock(store, ref, creationBlock)
      if (written !== 'written') return unavailable(`creation_block_${written}`)
    }
    const logs = await client.getContractEvents({
      address: BASE_ESCROW_VAULT,
      abi: b20GiftVaultAbi,
      eventName: 'GiftBought',
      args: { giftId: ref.giftId },
      fromBlock: creationBlock,
      toBlock: creationBlock,
      strict: true,
    })
    const bought = logs.filter(
      (log) =>
        parseAddress(log.address) === BASE_ESCROW_VAULT &&
        log.args.giftId === ref.giftId &&
        log.blockNumber === creationBlock &&
        log.removed !== true,
    )
    if (bought.length > 1) throw new Error(`Gift ${ref.giftId} has ${bought.length} GiftBought logs.`)
    const [log] = bought
    if (log === undefined) {
      const written = await writeOnce(key, NOT_BOUGHT)
      return written === 'written' ? undefined : unavailable(`purchase_${written}`)
    }
    // The log is the vault's own, and it must describe this very gift: its payer is the sender, and what it kept is
    // exactly the slots the gift owes, the rest having gone back to the payer.
    const { payer, amountIn, received, remainder } = log.args
    if (!isAddressEqual(payer, gift.sender) || amountIn <= 0n || received - remainder !== gift.amountPerSlot * BigInt(gift.slots)) {
      // The log and the gift are both fixed at the creation block, so a later read finds the same mismatch.
      return { kind: 'refuse', detail: 'purchase_does_not_match_gift', permanent: true }
    }
    const written = await writeOnce(key, amountIn.toString())
    return written === 'written' ? priced(gift, amountIn) : unavailable(`purchase_${written}`)
  }

  const valueAtCreation = async (gift: EscrowGift, ref: GiftRef): Promise<GiftValueReading> => {
    const giftRef = ownGift(ref)
    const bought = await purchaseValue(gift, giftRef)
    if (bought !== undefined) return bought
    // The creation block is stored by now, so valueCache.ts reads it rather than searching with the old ABI.
    const verdict = await cachedGiftValue({ store, mainnetClient: client, client, deployBlock: DEPLOY_BLOCK }, gift, giftRef)
    if (verdict.kind === 'priced') return { kind: 'priced', perSlotUsd8: verdict.perSlotUsd8, totalUsd8: verdict.totalUsd8 }
    if (verdict.kind === 'store_unavailable') return unavailable(verdict.detail)
    return { kind: 'refuse', detail: `${verdict.reason}: ${verdict.detail}`, permanent: verdict.permanent }
  }

  const walletProof: WalletProof = Object.freeze({
    issueWalletChallenge: async (c, chainNow) => issueWalletChallenge(store, ownGift(c), chainNow),
    checkWalletProof: async (p, chainNow) => checkWalletProof({ store, client }, ownGift(p), chainNow),
  })

  return Object.freeze({
    chainId: BASE,
    vault: BASE_ESCROW_VAULT,
    reads,
    rules: Object.freeze({ regions: BASE_REGION_RULES, declarationHash: DECLARATION_V1_HASH }),
    approverAccount,
    tokenWatch: escrowTokenWatch({ client, chainId: BASE, vault: BASE_ESCROW_VAULT, store }),
    valueAtCreation,
    slots: escrowSlotStore({ store, chainId: BASE, vault: BASE_ESCROW_VAULT, reads }),
    walletProof,
    relayer,
    countryStamp: async (recipient: Address) => stampDecision(await readCountryStamp(client, recipient)),
  })
}
