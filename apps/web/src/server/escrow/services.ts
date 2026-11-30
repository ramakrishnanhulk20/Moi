import 'server-only'
import type { SharedServices } from '@moi/escrow/adapter'
import { loadIdentityEnv, loadStoreEnv, type IdentityEnv, type StoreEnv } from '@moi/base/env'
import { baseSharedServices } from '@moi/base/escrow/shared'
import { makePrivyVerifier } from '@moi/base/identity'
import { makeLimiters, type Limiters } from '@moi/base/ratelimit'
import { makeStore, type Store } from '@moi/base/store'
import { EscrowBootError } from './frame.ts'

/** What every version 3 route on both chains shares, built once per server instance. */
export type EscrowServices = Readonly<{
  store: Store
  limiters: Limiters
  shared: SharedServices
  identityHashKey: `0x${string}`
  serverClock: () => bigint
}>

/** The server's clock in whole unix seconds. Never used as chain time. */
export function serverClock(): bigint {
  return BigInt(Math.floor(Date.now() / 1_000))
}

// Callers the rate limiter already blocked. Outside every request, so a warm instance answers them from memory.
const blockedCallers = new Map<string, number>()

let built: EscrowServices | undefined

/**
 * Builds the shared services from `env`: the @moi/base store on Upstash (production prefix), the six limiters over
 * it, the version 3 SharedServices from baseSharedServices with the Privy verifier for NEXT_PUBLIC_PRIVY_APP_ID, the
 * identity hashing key and the server clock. Makes no request. Throws an EscrowBootError naming every missing or
 * malformed setting, never a value.
 */
export function buildEscrowServices(env: Record<string, string | undefined>, cache: Map<string, number> = blockedCallers): EscrowServices {
  const problems: string[] = []
  const load = <T>(loader: (source: Record<string, string | undefined>) => T): T | undefined => {
    try {
      return loader(env)
    } catch (error) {
      // env.ts writes its messages from setting names only.
      problems.push(error instanceof Error ? error.message : 'A settings loader failed.')
      return undefined
    }
  }
  const storeEnv = load<StoreEnv>(loadStoreEnv)
  const identityEnv = load<IdentityEnv>(loadIdentityEnv)
  if (storeEnv === undefined || identityEnv === undefined) throw new EscrowBootError(problems)
  const store = makeStore(storeEnv)
  const limiters = makeLimiters(store, cache)
  const identityHashKey = identityEnv.IDENTITY_HASH_KEY
  const shared = baseSharedServices({ privy: makePrivyVerifier(identityEnv), limiters, identityHashKey })
  return Object.freeze({ store, limiters, shared, identityHashKey, serverClock })
}

/** The instance's shared services, built on first use from process.env. A failed build is not kept. */
export function escrowServices(env: Record<string, string | undefined> = process.env): EscrowServices {
  built ??= buildEscrowServices(env)
  return built
}
