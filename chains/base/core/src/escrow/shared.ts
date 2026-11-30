import type { LimitKeys, LimitResult, SharedServices } from '@moi/escrow/adapter'
import { vaultsOn } from '@moi/escrow/registry'
import { clientAddressKeys } from '../clientAddress.ts'
import { readPlatformCountry } from '../country.ts'
import { failureKind } from '../failure.ts'
import { ALREADY_COUNTED } from '../gate.ts'
import { checkSignIn, tokenLooksValid, type SignInVerifier } from '../identity.ts'
import { checkLimits, type Limiter, type Limiters } from '../ratelimit.ts'

/** What the shared services are built from: the Privy verifier, today's limiters and the identity hashing key. */
export type SharedServiceDeps = Readonly<{ privy: SignInVerifier; limiters: Limiters; identityHashKey: `0x${string}` }>

const HASH_KEY = /^0x[0-9a-fA-F]{64}$/
// ratelimit.ts's own pattern for `<chainId>:<giftId>`, so this reads exactly the keys checkLimits accepts.
const GIFT_KEY = /^([1-9][0-9]{0,15}):(?:0|[1-9][0-9]{0,77})$/

// The gate names a gift to the limiter by chain and id alone, and the old vault on the same chain has its own gift
// with the same id. So the gift ceiling is counted under the identifier prefixed with the chain's one version 3
// vault, and a drop on the new vault never spends, or is held back by, the old vault's ceiling for that id.
function vaultGiftLimiter(gift: Limiter, giftKey: string): Limiter | undefined {
  const chainId = GIFT_KEY.exec(giftKey)?.[1]
  if (chainId === undefined) return undefined
  const served = vaultsOn(Number(chainId)).filter((vault) => vault.generation === 'v3')
  const [vault] = served
  if (served.length !== 1 || vault === undefined) return undefined
  const scope = `vault:${vault.address.toLowerCase()}:`
  return { limit: (identifier: string, req?: Parameters<Limiter['limit']>[1]) => gift.limit(`${scope}${identifier}`, req) }
}

/**
 * The services the version 3 gate shares across chains, from @moi/base's own modules: identity.ts checks the
 * sign-in (V3-C45), ratelimit.ts counts the limits (V3-C53), clientAddress.ts turns the platform-set address into
 * keys, country.ts reads the platform's country fields, and failure.ts names a failure for the log.
 * checkLimits counts as ratelimit.ts does, with two differences the gate's contract asks for: `clientCounted` skips
 * the client address, already counted once in the request, and a gift key is counted under the chain's version 3
 * vault ('store_unavailable' when the chain has none, or more than one). Throws on a malformed identity hashing key.
 */
export function baseSharedServices(deps: SharedServiceDeps): SharedServices {
  const { privy, limiters, identityHashKey } = deps
  if (typeof identityHashKey !== 'string' || !HASH_KEY.test(identityHashKey)) throw new TypeError('The identity hashing key is malformed.')
  const checkSignInWith = { privy, identityHashKey }

  const limitsFor = async (k: LimitKeys, options?: Readonly<{ clientCounted?: boolean }>): Promise<LimitResult> => {
    let gift = limiters.gift
    if (k.giftKey !== undefined) {
      const scoped = vaultGiftLimiter(limiters.gift, k.giftKey)
      if (scoped === undefined) return 'store_unavailable'
      gift = scoped
    }
    const client = options?.clientCounted === true ? ALREADY_COUNTED : limiters.client
    return checkLimits({ ...limiters, client, gift }, k)
  }

  return Object.freeze({
    signIn: Object.freeze({ tokenLooksValid, checkSignIn: (identityToken: string) => checkSignIn(checkSignInWith, identityToken) }),
    limits: Object.freeze({ checkLimits: limitsFor }),
    clientAddress: clientAddressKeys,
    platformCountry: readPlatformCountry,
    failureKind,
    identityHashKey,
  })
}
