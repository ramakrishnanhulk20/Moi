import { parseAddress } from '@moi/escrow/registry'
import { keyProofTypedData, moiDomain, normaliseSignature, type MoiDomain } from '@moi/escrow/typedData'
import { maxUint64, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

// What the Base and BNB Chain send flows share before and around a purchase: the check on the payer-proof message
// before the wallet is asked to sign it, the claim key's own proof, strict readers for what Moi's server answers,
// and the one way the page posts to it. Nothing here holds or logs a key, a signature or a session.

/** How long a payer-proof challenge is good for, by Moi's clock (PAYER_PROOF_LIFETIME_SECONDS on the server). */
export const PAYER_PROOF_SECONDS = 300
/**
 * Room for the server's clock to run ahead of the chain time the page reads: a block's time trails the wall clock
 * by a block or two, so an honest challenge can name an expiry a little over PAYER_PROOF_SECONDS ahead.
 */
export const PAYER_PROOF_SKEW_SECONDS = 60
/** The longest an order may run, from chain time to its deadline. A quote asking for longer is not one Moi signs. */
export const ORDER_WINDOW_SECONDS = 600
/** The least stock, as a percent of the quoted amount, an order may settle for: one percent of price room at most. */
export const FLOOR_PERCENT = 99n
/**
 * How long a saved key waits before the quote names a deadline. Longer than any order window, so a purchase sent
 * in that time can still land before its key is let go.
 */
export const LANDS_BEFORE_START_SECONDS = 900
/**
 * The least time left on a deadline for a failed batch to reuse its ServerOk on the signed or Permit2 path. Less
 * than this and the wallet's signature and the relay could run past the deadline, so a fresh quote is taken.
 */
export const FALLBACK_ROOM_SECONDS = 120

const DECIMAL = /^(0|[1-9][0-9]*)$/
const WHOLE_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/

/**
 * A whole number Moi's server wrote as decimal text, from 0 to `max`. Throws RangeError for anything else: a
 * number, a sign, a leading zero, spaces, hex, or a value over `max`.
 */
export function decimalBig(text: unknown, max: bigint): bigint {
  if (typeof text !== 'string' || text.length > max.toString().length || !DECIMAL.test(text)) {
    throw new RangeError('Not a whole number written in decimal.')
  }
  const value = BigInt(text)
  if (value > max) throw new RangeError('The number is over its limit.')
  return value
}

/**
 * Whole bytes of hex, lowercased so that two readings of one value always compare equal, and exactly `size` bytes
 * when a size is given. Throws RangeError for anything else.
 */
export function hexBytes(text: unknown, size?: number): Hex {
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) throw new RangeError('The byte count must be a whole number.')
  if (typeof text !== 'string' || !WHOLE_BYTES.test(text)) throw new RangeError('Not whole bytes of hex.')
  if (size !== undefined && text.length !== 2 + size * 2) throw new RangeError(`Not exactly ${size} bytes.`)
  return text.toLowerCase() as Hex
}

/**
 * An address, checksummed, read by the registry's one address parser so the page and the server agree on what
 * an address is: a mixed-case address with a wrong checksum is none. The zero address is an address here, since
 * a gift with no gate names it. Throws RangeError for anything else.
 */
export function addressOf(text: unknown): Address {
  const address = parseAddress(text)
  if (address === null) throw new RangeError('Not an address.')
  return address
}

// Copied from @moi/escrow/payerProof, which cannot load in the browser (it needs node:crypto). The server signs
// against its own copy, so a drift between the two refuses every proof rather than passing a wrong one.
export const payerProofTypes = {
  PayerProof: [
    { name: 'payer', type: 'address' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expires', type: 'uint64' },
  ],
} as const

/** The payer proof as the page hands it to the wallet: its own copy, rebuilt from what passed the check. */
export type PayerProofTypedData = Readonly<{
  domain: MoiDomain
  types: typeof payerProofTypes
  primaryType: 'PayerProof'
  message: Readonly<{ payer: Address; nonce: Hex; expires: bigint }>
}>

/**
 * Why a payer proof was refused before the wallet saw it. 'bad_shape': not the shape Moi sends. 'wrong_domain':
 * another name, version, chain or vault. 'wrong_types': another type than PayerProof(address payer, bytes32 nonce,
 * uint64 expires). 'wrong_payer': it names another wallet. 'expired': it ends at or before now. 'too_far': it
 * ends more than PAYER_PROOF_SECONDS + PAYER_PROOF_SKEW_SECONDS after now.
 */
export type PayerProofRefusal = 'bad_shape' | 'wrong_domain' | 'wrong_types' | 'wrong_payer' | 'expired' | 'too_far'

export type PayerProofExpect = Readonly<{ chainId: number; vault: Address; payer: Address; nowSeconds: bigint }>

const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// Exactly these keys and no others, so nothing the page did not check can ride along to the wallet.
function hasKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!plain(value)) return false
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function sameAddress(given: unknown, expected: unknown): boolean {
  const a = parseAddress(given)
  return a !== null && a === parseAddress(expected)
}

function typesMatch(types: unknown): boolean {
  if (!hasKeys(types, ['PayerProof'])) return false
  const fields = types.PayerProof
  const want = payerProofTypes.PayerProof
  if (!Array.isArray(fields) || fields.length !== want.length) return false
  return want.every((field, index) => {
    const given: unknown = fields[index]
    return hasKeys(given, ['name', 'type']) && given.name === field.name && given.type === field.type
  })
}

/**
 * Checks the PayerProof a buy-challenge answered before the payer's wallet is asked to sign it, so a server that
 * is not Moi's cannot get a signature over anything else. The domain must be name "Moi", version "3", `chainId`
 * and `vault`; the types exactly PayerProof(address payer, bytes32 nonce, uint64 expires); the payer this wallet;
 * the nonce 32 bytes; and `expires`, decimal text, after `nowSeconds` and at most PAYER_PROOF_SECONDS +
 * PAYER_PROOF_SKEW_SECONDS after it. `nowSeconds` is chain time read right after the challenge reply, not an
 * earlier reading. Answers the page's own copy, with `expires` as a bigint, or the first refusal that applies.
 */
export function payerProofLooksRight(typedData: unknown, expect: PayerProofExpect): PayerProofTypedData | PayerProofRefusal {
  if (!hasKeys(typedData, ['domain', 'types', 'primaryType', 'message'])) return 'bad_shape'
  const { domain, types, primaryType, message } = typedData
  if (!hasKeys(domain, ['name', 'version', 'chainId', 'verifyingContract'])) return 'bad_shape'
  if (!hasKeys(message, ['payer', 'nonce', 'expires'])) return 'bad_shape'

  if (domain.name !== 'Moi' || domain.version !== '3' || domain.chainId !== expect.chainId) return 'wrong_domain'
  if (!sameAddress(domain.verifyingContract, expect.vault)) return 'wrong_domain'
  if (primaryType !== 'PayerProof' || !typesMatch(types)) return 'wrong_types'
  if (!sameAddress(message.payer, expect.payer)) return 'wrong_payer'

  let nonce: Hex
  let expires: bigint
  try {
    nonce = hexBytes(message.nonce, 32)
    expires = decimalBig(message.expires, maxUint64)
  } catch {
    return 'bad_shape'
  }
  if (expires <= expect.nowSeconds) return 'expired'
  if (expires - expect.nowSeconds > BigInt(PAYER_PROOF_SECONDS + PAYER_PROOF_SKEW_SECONDS)) return 'too_far'

  let domainCopy: MoiDomain
  try {
    domainCopy = moiDomain(expect.chainId, addressOf(expect.vault))
  } catch {
    return 'wrong_domain'
  }
  return { domain: domainCopy, types: payerProofTypes, primaryType: 'PayerProof', message: { payer: addressOf(expect.payer), nonce, expires } }
}

/**
 * The claim key's KeyProof for `payer` on one version 3 vault: keyProofTypedData(moiDomain(chainId, vault), payer)
 * signed by the key itself, on this device, in the one form the vault accepts. Throws for a key that is not a
 * private key, a chain id or vault moiDomain refuses, or a payer that is not an address.
 */
export async function signKeyProof(key: Hex, chainId: number, vault: Address, payer: Address): Promise<Hex> {
  const account = privateKeyToAccount(key)
  const signature = await account.signTypedData(keyProofTypedData(moiDomain(chainId, vault), addressOf(payer)))
  const normal = normaliseSignature(signature)
  if (normal === null) throw new RangeError('The key made a signature the vault would refuse.')
  return normal
}

/** The most of a reply postJson reads. Moi's largest answer, a quote with its calls, is a few kilobytes. */
export const MAX_REPLY_BYTES = 65_536

// One leading slash and not two: "//host/x" and "/\host/x" are read by browsers as another site.
const SAME_ORIGIN_PATH = /^\/(?![/\\])/

export type PostReply = Readonly<{ status: number; body: unknown }>

// Reads at most MAX_REPLY_BYTES. The read count is capped too, so a stream of empty pieces cannot keep it going.
async function readCapped(response: Response): Promise<Uint8Array> {
  const stream = response.body
  if (stream === null) return new Uint8Array(0)
  const reader = stream.getReader()
  const pieces: Uint8Array[] = []
  let size = 0
  for (let reads = 0; ; reads += 1) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_REPLY_BYTES || reads > MAX_REPLY_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new RangeError('The reply is larger than any Moi sends.')
    }
    pieces.push(value)
  }
  const whole = new Uint8Array(size)
  let at = 0
  for (const piece of pieces) {
    whole.set(piece, at)
    at += piece.byteLength
  }
  return whole
}

function parsed(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return null
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return null
  }
}

/**
 * Posts `body` as JSON to `path` on this site, with this site's cookies only, and reads the reply. Answers the
 * status and the reply parsed as JSON, or a body of null when the reply is empty or not JSON. Throws TypeError for
 * a path that is not on this site and for a body JSON cannot write (a bigint included: amounts go as decimal
 * text), RangeError for a reply over MAX_REPLY_BYTES, and what fetch throws, an abort through `signal` included.
 * A redirect is an error: Moi's routes never send one, and following it could read a reply from somewhere else.
 */
export async function postJson(path: string, body: unknown, options?: Readonly<{ signal?: AbortSignal }>): Promise<PostReply> {
  if (typeof path !== 'string' || !SAME_ORIGIN_PATH.test(path)) throw new TypeError('Only a path on this site can be posted to.')
  const text = JSON.stringify(body)
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: text,
    cache: 'no-store',
    redirect: 'error',
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  })
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_REPLY_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new RangeError('The reply is larger than any Moi sends.')
  }
  return { status: response.status, body: parsed(await readCapped(response)) }
}
