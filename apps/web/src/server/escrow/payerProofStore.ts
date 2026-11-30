import { randomBytes } from 'node:crypto'
import type { Store } from '@moi/base/store'
import { MAX_PAYER_PROOF_LIFETIME_SECONDS, PAYER_PROOF_KEY_PREFIX, type PayerProofStore } from '@moi/escrow/payerProof'

// The payer-proof challenges on the @moi/base store. The Upstash client replays a command whose reply was lost (up to
// five times, store.ts makeStore), so a plain GETDEL whose reply is lost has already deleted the challenge and its
// replay answers nothing. Each take therefore names a receipt key of its own, random per call: the script copies what
// it took there, a replay of the same call reads its own receipt back, and when every reply is lost the receipt is
// read once more. No take is ever sent twice by this module, and a challenge goes to at most one receipt.

/** How long a take's receipt is kept: far longer than one call's retries, far shorter than a challenge's life. */
export const TAKE_RECEIPT_TTL_SECONDS = 120

/** The script this module runs, exported so a test fake can run the same logic under the same name. */
export const PAYER_PROOF_SCRIPTS = {
  take: `#!lua flags=allow-key-locking
local value = redis.call('GETDEL', KEYS[1])
if value then
  redis.call('SET', KEYS[2], value, 'EX', ARGV[1])
  return value
end
return redis.call('GET', KEYS[2])`,
} as const

const KEY = new RegExp(`^${PAYER_PROOF_KEY_PREFIX}0x[0-9a-f]{64}$`)
// payerProof.ts writes a short JSON record; nothing it writes comes near this.
const MAX_VALUE_LENGTH = 1_024

// Both keys of one challenge share its hash tag, so the take script touches a single slot.
function recordKey(store: Store, key: string): string {
  if (typeof key !== 'string' || !KEY.test(key)) throw new TypeError('A payer proof key is payer_proof: and a lowercase 32-byte nonce.')
  return `${store.prefix}{${key}}`
}

/**
 * The PayerProofStore of payerProof.ts on `store`, under `<prefix>{payer_proof:<nonce>}`.
 * - putNew is SET NX EX. 'stored' when the store now holds this value, whether this call wrote it or a replay of it
 *   did; 'exists' when it holds another; 'store_unavailable' when a missing or odd reply cannot be settled by reading
 *   the key back.
 * - take is GETDEL in one script, with the receipt above: the value taken, null when there was none, and
 *   'store_unavailable' when no reply arrives and the receipt does not show the take.
 * Each throws, before any request, for a key outside the payer_proof:<nonce> shape, a value that is not a string of
 * 1 to 1,024 characters, or a lifetime outside 1 to MAX_PAYER_PROOF_LIFETIME_SECONDS.
 */
export function payerProofStore(store: Store): PayerProofStore {
  return Object.freeze({
    putNew: async (key: string, value: string, ttlSeconds: number) => {
      const at = recordKey(store, key)
      if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VALUE_LENGTH) throw new TypeError('A payer proof record is 1 to 1,024 characters.')
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > Number(MAX_PAYER_PROOF_LIFETIME_SECONDS)) {
        throw new TypeError('A payer proof lifetime is 1 to 600 seconds.')
      }
      let reply: unknown
      try {
        reply = await store.redis.set(at, value, { nx: true, ex: ttlSeconds })
      } catch {
        reply = undefined
      }
      if (reply === 'OK') return 'stored'
      // A replay of a SET NX that landed answers null too, so only the value read back says whose write it was.
      let current: unknown
      try {
        current = await store.redis.get(at)
      } catch {
        return 'store_unavailable'
      }
      if (current === value) return 'stored'
      return typeof current === 'string' ? 'exists' : 'store_unavailable'
    },

    take: async (key: string) => {
      const at = recordKey(store, key)
      const receipt = `${at}:taken:${randomBytes(16).toString('hex')}`
      let reply: unknown
      try {
        reply = await store.redis.eval(PAYER_PROOF_SCRIPTS.take, [at, receipt], [String(TAKE_RECEIPT_TTL_SECONDS)])
      } catch {
        reply = undefined
      }
      if (reply === null || typeof reply === 'string') return reply
      let held: unknown
      try {
        held = await store.redis.get(receipt)
      } catch {
        return 'store_unavailable'
      }
      // Nothing under the receipt means this call took nothing; the challenge, if any, is still there for a retry.
      return typeof held === 'string' ? held : 'store_unavailable'
    },
  })
}
