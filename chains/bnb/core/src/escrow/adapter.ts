import { isAddressEqual, zeroAddress, type Address, type PublicClient } from 'viem'
import type { ApproverAccount, ChainAdapter, ChainReads, ClaimRelayer, HolderGate, SlotStore, WalletProof } from '@moi/escrow/adapter'
import { currentVault, parseAddress } from '@moi/escrow/registry'
import { CHAIN_ID } from '../chain.ts'
import { bnbChainRules } from './region.ts'
import { atBlock, refusesRecipient, tokenRulesAllow } from './rules.ts'
import { bnbTokenWatch, readReserve, type WatchStore } from './tokenWatch.ts'
import { bnbValueAtCreation } from './value.ts'
import { escrowVault } from './vault.ts'

// BNB Chain's side of the shared version 3 gate (brief F7): until now a BNB claim had no sign-in, no one-slot rule,
// no value bound and no approver. Everything chain-specific is read here; the slot store, the approver key, the
// wallet proof and the relayer are handed in, because apps/web builds them (S12a) and this package builds no store.
// Only plain strings, numbers and bigints cross into @moi/escrow, which runs its own viem copy.

export type BnbEscrowAdapterDeps = Readonly<{
  /** A BNB Chain node for every live read. */
  client: PublicClient
  /** A BNB Chain node that keeps old state and logs, for the value at creation. The same node, when it does. */
  history: PublicClient
  /** The version 3 BNB vault's own approver key (V3-C81). */
  approverAccount: ApproverAccount
  slots: SlotStore
  walletProof: WalletProof
  relayer: ClaimRelayer
  /** Where the bStock watch keeps its reviews and holds. */
  watchStore: WatchStore
}>

function present(value: unknown, what: string): void {
  if (typeof value !== 'object' || value === null) throw new TypeError(`The BNB adapter needs ${what}.`)
}

/**
 * The ChainAdapter for BNB Chain's version 3 vault, BStockGiftVault, the one the registry names as taking new gifts
 * there. Reads go through S2's escrowVault, each pinned to the block it is given; the token rules and recipient
 * refusals are read as the vault reads them (rules.ts); the token watch keys carry the vault (tokenWatch.ts); the
 * value is what a purchase spent (value.ts); the places and the declaration are BNB Chain's own (region.ts). A
 * holders-only drop is refused 'gate_token_not_listed', because BNB Chain lists no gate token and the shared rule
 * trusts none on a chain without a list. There is no country stamp on this chain.
 * Throws at construction, before any request, unless both clients name chain 56, the registry still lists the
 * vault, and every injected piece is there. Every read throws on a failed request; a read naming any other vault
 * throws before any request.
 */
export function bnbEscrowAdapter(deps: BnbEscrowAdapterDeps): ChainAdapter {
  const record = currentVault(CHAIN_ID)
  if (record === null || record.generation !== 'v3') throw new Error('The registry lists no version 3 vault on BNB Chain.')
  const vault = record.address
  if (deps?.client?.chain?.id !== CHAIN_ID || deps.history?.chain?.id !== CHAIN_ID) {
    throw new Error('The BNB adapter needs clients for BNB Chain (56).')
  }
  if (typeof deps.approverAccount?.address !== 'string' || typeof deps.approverAccount.signTypedData !== 'function') {
    throw new TypeError('The BNB adapter needs the vault approver key.')
  }
  present(deps.slots, 'the slot store')
  present(deps.walletProof, 'the wallet proof')
  present(deps.relayer, 'the relayer')
  present(deps.watchStore, 'the token watch store')
  const { client } = deps

  const own = (value: unknown): Address => {
    if (parseAddress(value) !== vault) throw new TypeError(`This adapter serves only the version 3 BNB vault ${vault}.`)
    return vault
  }
  const vaultAt = (value: unknown, blockNumber?: bigint) => escrowVault(blockNumber === undefined ? client : atBlock(client, blockNumber), own(value))

  const reads: ChainReads = Object.freeze({
    chainId: () => client.getChainId(),
    latestBlock: async () => {
      const block = await client.getBlock({ blockTag: 'latest' })
      if (typeof block.number !== 'bigint' || typeof block.timestamp !== 'bigint') throw new Error('The node returned a latest block without a number.')
      return { number: block.number, timestamp: block.timestamp }
    },
    // viem keeps a block number for seconds by default; the gate waits on it to see a claim land, so never cached.
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
    readGift: async (at, giftId, blockNumber) => vaultAt(at, blockNumber).getGift(giftId),
    approverState: async (at, blockNumber) => {
      const reader = vaultAt(at, blockNumber)
      const [approver, epoch, stopped] = await Promise.all([reader.approver(), reader.approvalEpoch(), reader.approverStopped()])
      return { approver, epoch, stopped }
    },
    hasClaimed: async (at, giftId, recipient, blockNumber) => vaultAt(at, blockNumber).hasClaimed(giftId, recipient),
    refusesRecipient: async (at, recipient, blockNumber) => refusesRecipient(client, own(at), recipient, blockNumber),
    holderGate: async (gift): Promise<HolderGate> => {
      try {
        return isAddressEqual(gift.gateToken, zeroAddress) ? 'no_gate' : 'gate_token_not_listed'
      } catch {
        return 'upstream_error'
      }
    },
    tokenRulesAllow: async (q, blockNumber) => tokenRulesAllow(client, own(q.vault), q, blockNumber),
    reserve: async (token, at, blockNumber) => readReserve(client, own(at), token, blockNumber),
  })

  return Object.freeze({
    chainId: CHAIN_ID,
    vault,
    reads,
    rules: bnbChainRules,
    approverAccount: deps.approverAccount,
    tokenWatch: bnbTokenWatch({ client, vault, store: deps.watchStore }),
    valueAtCreation: bnbValueAtCreation({ history: deps.history, vault }),
    slots: deps.slots,
    walletProof: deps.walletProof,
    relayer: deps.relayer,
  })
}
