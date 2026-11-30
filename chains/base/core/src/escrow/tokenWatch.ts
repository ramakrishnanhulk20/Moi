import type { Address } from 'viem'
import type { ChainBlock, TokenCheck, TokenWatch } from '@moi/escrow/adapter'
import { vaultByAddress } from '@moi/escrow/registry'
import type { ChainReader } from '../chain.ts'
import type { Store } from '../store.ts'
import {
  checkToken,
  holdKey,
  pricingKey,
  recordReview,
  reviewedKey,
  type ReviewResult,
  type TokenWatchDeps,
} from '../tokenWatch.ts'

// Today's token watch for a version 3 vault (V3-C68, ruling Q4). tokenWatch.ts keys a token by chain alone, so a
// hold set for one vault would stop the other vault on the same chain. Here every key it reads and writes sits
// under `<prefix>vault:<vault>:`, the store prefix extended with the vault, while every check and the review itself
// stay tokenWatch.ts's own code. The old vault keeps the plain prefix, so nothing here ever reads or writes its keys.

export type EscrowWatchDeps = Readonly<{ client: ChainReader; chainId: number; vault: Address; store: Store }>

/**
 * tokenWatch.ts's deps for the version 3 vault `vault` on `chainId`: the same client and Redis, and a store whose
 * prefix carries the vault in lowercase, so every reviewed snapshot, hold and pricing hold is this vault's own.
 * Throws unless `vault` is a version 3 vault on `chainId` in the registry.
 */
export function escrowWatchDeps(deps: EscrowWatchDeps): TokenWatchDeps {
  const record = vaultByAddress(deps.chainId, deps.vault)
  if (record === null || record.generation !== 'v3') {
    throw new TypeError(`${String(deps.vault)} is not a version 3 Moi vault on chain ${deps.chainId}.`)
  }
  const store: Store = Object.freeze({ redis: deps.store.redis, prefix: `${deps.store.prefix}vault:${record.address.toLowerCase()}:` })
  return Object.freeze({ client: deps.client, chainId: deps.chainId, vault: record.address, store })
}

/** The three keys the version 3 vault's watch keeps for `token`. Throws as escrowWatchDeps does. */
export function escrowWatchKeys(deps: EscrowWatchDeps, token: Address): Readonly<{ reviewed: string; hold: string; pricing: string }> {
  const { store, chainId } = escrowWatchDeps(deps)
  return { reviewed: reviewedKey(store, chainId, token), hold: holdKey(store, chainId, token), pricing: pricingKey(store, chainId, token) }
}

/**
 * The TokenWatch for one version 3 vault: tokenWatch.ts's checkToken, unchanged, over that vault's own keys. So a
 * policy, pause, vault authorization or reserve change holds the token for this vault only, until a person records a
 * review with review-escrow-token.ts, and no hold on the old vault ever stops it. Throws as escrowWatchDeps does.
 */
export function escrowTokenWatch(deps: EscrowWatchDeps): TokenWatch {
  const watch = escrowWatchDeps(deps)
  return Object.freeze({ checkToken: (token: Address, block: ChainBlock): Promise<TokenCheck> => checkToken(watch, token, block) })
}

/**
 * Records a person's review of `token` at `block` against the version 3 vault: tokenWatch.ts's recordReview over
 * that vault's keys, lifting this vault's holds only. Throws as escrowWatchDeps does.
 */
export function recordEscrowReview(deps: EscrowWatchDeps, token: Address, block: bigint): Promise<ReviewResult> {
  return recordReview(escrowWatchDeps(deps), token, block)
}
