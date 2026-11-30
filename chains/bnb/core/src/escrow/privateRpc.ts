import { keccak256, type Hex } from 'viem'
import { CHAIN_ID } from '../chain.ts'

// Every BNB purchase Moi relays goes through a private, MEV-protected RPC and never through BSC's public mempool,
// because anyone watching the public pool can sandwich a pending purchase down to the minimum the payer signed
// (V3-C87). Claims, declines and refunds may use the normal node.
//
// The endpoint Moi uses is 48 Club's Privacy RPC, https://rpc.48.club. It is documented at
// https://docs.48.club/privacy-rpc and listed among the free privacy RPCs in BNB Chain's own MEV user guide,
// https://docs.bnbchain.org/bnb-smart-chain/validator/mev/user-guide/ (both read on 30 November 2026; the guide
// was last updated 29 May 2026). 48 Club runs the Puissant builder, which its page says produces most BSC blocks.
// What those pages document, and so what this module relies on:
// - eth_sendRawTransaction (also eth_sendPrivateTransaction) answers with the transaction hash, or with a
//   JSON-RPC error of code -32000, for example "[private transaction service] require GasPrice=%d, Provide=%d".
// - A transaction sent there stays inside 48 Club and its trusted partners, and it "will either be processed and
//   packaged by the 48 Club and its trusted partners or may not be processed at all". A hash back proves only that
//   the service took the bytes. Landing is read from a receipt on the normal node, and a transaction that never
//   lands is found when another transaction takes its nonce.
// - Every 48 Club RPC answers an eth_call to the virtual address 0x...48 carrying value 0x30 with "0x30", and other
//   RPCs answer with an error. verify() uses exactly that to prove the configured URL is a private endpoint.
// - Too many requests answer HTTP 429. A chain reorganisation can make a private transaction public (not defended).

/** The setting that names the private endpoint. It has no NEXT_PUBLIC_ prefix, so no page bundle ever carries it. */
export const PRIVATE_RPC_ENV = 'BNB_PRIVATE_RPC'

/** 48 Club's Privacy RPC, the endpoint the pages above document. Named here; the server reads the setting. */
export const FORTY_EIGHT_CLUB_PRIVACY_RPC = 'https://rpc.48.club'

/** The address and value of 48 Club's documented identity check, and the answer only its RPCs give. */
export const FORTY_EIGHT_CLUB_PROBE = Object.freeze({
  to: '0x0000000000000000000000000000000000000048',
  value: '0x30',
  answer: '0x30',
} as const)

const DEFAULT_TIMEOUT_MS = 10_000
// A send answers with one hash and a check with a few bytes; a longer reply is not one of these.
const MAX_REPLY_BYTES = 16_384
const MAX_DETAIL_CHARS = 160
const RAW_TX_TEXT = /^0x(?:[0-9a-f]{2})+$/
const HASH_TEXT = /^0x[0-9a-fA-F]{64}$/
// geth, which BSC nodes and 48 Club's service run, says one of these when its pool already holds the exact bytes or
// a transaction with that nonce is already mined. Any other refusal means the bytes were not taken.
const HELD_TEXT = /already known|known transaction|already imported/i
const NONCE_USED_TEXT = /nonce too low|nonce is too low/i

/** Thrown for a BNB_PRIVATE_RPC value that is set but is not a plain https URL. */
export class PrivateRpcError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PrivateRpcError'
  }
}

/**
 * What one offer of signed bytes to a node or the private endpoint came to. 'held': it already holds these exact
 * bytes. 'nonce_used': a transaction with their nonce is already mined. 'refused': it answered and did not take
 * them. 'unknown': no clear answer (a timeout, a broken reply), so they may have been taken.
 */
export type SendOutcome =
  | Readonly<{ kind: 'accepted'; hash: Hex }>
  | Readonly<{ kind: 'held' }>
  | Readonly<{ kind: 'nonce_used' }>
  | Readonly<{ kind: 'refused'; detail: string }>
  | Readonly<{ kind: 'unknown'; detail: string }>

/** verify()'s answer: the endpoint is on BNB Chain and passed 48 Club's check, or why not. */
export type PrivateRpcCheck = 'ok' | 'wrong_chain' | 'not_private' | 'unreachable'

export type PrivateRpc = Readonly<{
  /** The host only, for logs: a partnership URL can carry an access key in its path. */
  host: string
  /**
   * Asks the endpoint for its chain id, which must be 56, and runs 48 Club's identity check, which must answer
   * "0x30". A pass is kept for the life of this object; a failure is asked again next time. Covers 48 Club's own
   * endpoints and the ones it runs for partners; any other private provider fails it, so moving provider needs that
   * provider's own documented check here first.
   */
  verify: () => Promise<PrivateRpcCheck>
  /** Offers signed bytes once, with no retry, and never throws. 'accepted' only for the hash of exactly these bytes. */
  send: (raw: Hex) => Promise<SendOutcome>
}>

/** How a node's or the endpoint's refusal message reads: still held, nonce already mined, or not taken. */
export function classifyRefusal(message: string): 'held' | 'nonce_used' | 'refused' {
  if (HELD_TEXT.test(message)) return 'held'
  if (NONCE_USED_TEXT.test(message)) return 'nonce_used'
  return 'refused'
}

/** Printable ASCII only and capped, so an endpoint's text is safe to log and to hand back as a detail. */
export function loggable(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?').slice(0, MAX_DETAIL_CHARS)
}

/**
 * The private endpoint URL from BNB_PRIVATE_RPC, normalised, or null when the setting is missing or empty, which
 * makes every purchase fail closed. Throws PrivateRpcError for a value that is set but is not an https URL, or that
 * carries a user name, password or fragment, and throws Error when called in a browser, because only the server
 * reads this setting.
 */
export function privateRpcUrlFrom(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  if (typeof (globalThis as { window?: unknown }).window !== 'undefined') {
    throw new Error(`${PRIVATE_RPC_ENV} is read on the server only.`)
  }
  const value = env[PRIVATE_RPC_ENV]
  if (value === undefined || value === '') return null
  return parsePrivateRpcUrl(value).href
}

function parsePrivateRpcUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new PrivateRpcError(`${PRIVATE_RPC_ENV} is not a URL.`)
  }
  if (url.protocol !== 'https:') throw new PrivateRpcError(`${PRIVATE_RPC_ENV} must use https.`)
  if (url.username !== '' || url.password !== '') throw new PrivateRpcError(`${PRIVATE_RPC_ENV} must not carry a user name or password.`)
  if (url.hash !== '') throw new PrivateRpcError(`${PRIVATE_RPC_ENV} must not carry a fragment.`)
  return url
}

type Reply = Readonly<{ result: unknown }> | Readonly<{ error: Readonly<{ code: number; message: string }> }>

/** The endpoint answered over HTTP but not with a usable JSON-RPC reply, or did not answer in time. */
class NoAnswer extends Error {
  readonly status: number | null
  constructor(message: string, status: number | null = null) {
    super(message)
    this.name = 'NoAnswer'
    this.status = status
  }
}

// Read back like input: exactly one of result and error, and an error with a numeric code and a text message.
function readReply(json: unknown): Reply {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new NoAnswer('the reply is not a JSON-RPC object')
  const reply = json as Record<string, unknown>
  if (reply.jsonrpc !== '2.0') throw new NoAnswer('the reply is not JSON-RPC 2.0')
  const hasResult = Object.hasOwn(reply, 'result')
  if (hasResult === Object.hasOwn(reply, 'error')) throw new NoAnswer('the reply has neither or both of result and error')
  if (hasResult) return { result: reply.result }
  const error = reply.error as { code?: unknown; message?: unknown } | null
  if (typeof error !== 'object' || error === null || typeof error.code !== 'number' || typeof error.message !== 'string') {
    throw new NoAnswer('the error reply is malformed')
  }
  return { error: { code: error.code, message: loggable(error.message) } }
}

/**
 * The private endpoint at `url`. Each request is one POST with no retry (a retried send is a second broadcast the
 * relayer did not decide on), a timeout (10 seconds by default), redirects refused so the request reaches only the
 * configured host, and the reply capped in size and checked before it is used. Throws PrivateRpcError for a URL
 * parsePrivateRpcUrl refuses and Error for a timeout outside 1 to 60,000 ms. Sends nothing until called.
 */
export function createPrivateRpc(url: string, opts: Readonly<{ fetchImpl?: typeof fetch; timeoutMs?: number }> = {}): PrivateRpc {
  const target = parsePrivateRpcUrl(url)
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new Error('timeoutMs must be a whole number of milliseconds from 1 to 60000.')
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  let verified = false

  async function post(method: string, params: readonly unknown[]): Promise<Reply> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let status: number
    let text: string
    try {
      const res = await fetchImpl(target.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        redirect: 'error',
        signal: controller.signal,
      })
      status = res.status
      text = await res.text()
    } catch {
      throw new NoAnswer(controller.signal.aborted ? 'timed out' : 'the request failed')
    } finally {
      clearTimeout(timer)
    }
    if (status !== 200) throw new NoAnswer(`HTTP ${status}`, status)
    if (text.length > MAX_REPLY_BYTES) throw new NoAnswer('the reply is too large')
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new NoAnswer('the reply is not JSON')
    }
    return readReply(json)
  }

  async function verify(): Promise<PrivateRpcCheck> {
    if (verified) return 'ok'
    try {
      const chain = await post('eth_chainId', [])
      if (!('result' in chain) || typeof chain.result !== 'string' || chain.result.toLowerCase() !== `0x${CHAIN_ID.toString(16)}`) {
        return 'wrong_chain'
      }
      const probe = await post('eth_call', [{ to: FORTY_EIGHT_CLUB_PROBE.to, value: FORTY_EIGHT_CLUB_PROBE.value }])
      if (!('result' in probe) || probe.result !== FORTY_EIGHT_CLUB_PROBE.answer) return 'not_private'
    } catch {
      return 'unreachable'
    }
    verified = true
    return 'ok'
  }

  async function send(raw: Hex): Promise<SendOutcome> {
    if (typeof raw !== 'string' || !RAW_TX_TEXT.test(raw)) return { kind: 'refused', detail: 'not lowercase signed transaction bytes' }
    const expected = keccak256(raw)
    let reply: Reply
    try {
      reply = await post('eth_sendRawTransaction', [raw])
    } catch (err) {
      // 429 is the one status the endpoint documents as "not taken"; any other failure may have been taken.
      if (err instanceof NoAnswer && err.status === 429) return { kind: 'refused', detail: 'HTTP 429 too many requests' }
      return { kind: 'unknown', detail: err instanceof NoAnswer ? err.message : 'the request failed' }
    }
    if ('error' in reply) {
      const kind = classifyRefusal(reply.error.message)
      return kind === 'refused' ? { kind, detail: `${reply.error.code}: ${reply.error.message}` } : { kind }
    }
    if (typeof reply.result !== 'string' || !HASH_TEXT.test(reply.result)) return { kind: 'unknown', detail: 'the reply is not a hash' }
    if (reply.result.toLowerCase() !== expected) return { kind: 'unknown', detail: 'the endpoint named another hash' }
    return { kind: 'accepted', hash: expected }
  }

  return Object.freeze({ host: target.host, verify, send })
}
