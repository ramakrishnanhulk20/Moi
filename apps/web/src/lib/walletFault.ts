// What went wrong when a wallet was asked to do something, as one of four plain kinds. A wallet's own message is
// never shown: wallets word the same thing a hundred ways, some of them alarming and some of them wrong.

/**
 * 'refused': the person said no. 'no_batch': the wallet cannot send several calls as one, or would not switch to
 * an account that can; nothing was sent. 'no_fee': the wallet lacks the chain's coin for the network fee.
 * 'failed': anything else.
 */
export type WalletFault = 'refused' | 'no_batch' | 'no_fee' | 'failed'

// EIP-1193's "user rejected", and the names viem gives it.
const REFUSED_CODES = new Set([4001])
const REFUSED_NAMES = new Set(['UserRejectedRequestError'])
// EIP-5792's "cannot do this batch" family, the JSON-RPC "no such method" pair, and EIP-1193's "unsupported method".
const NO_BATCH_CODES = new Set([5700, 5710, 5740, 5750, 5760, 4200, -32601, -32004])
const NO_BATCH_NAMES = new Set([
  'MethodNotFoundRpcError',
  'MethodNotSupportedRpcError',
  'UnsupportedProviderMethodError',
  'UnsupportedNonOptionalCapabilityError',
  'UnsupportedChainIdError',
  'BundleTooLargeError',
  'AtomicReadyWalletRejectedUpgradeError',
  'AtomicityNotSupportedError',
])
const NO_FEE_NAMES = new Set(['InsufficientFundsError'])

/**
 * Reads the kind of failure out of whatever a wallet threw, looking down its chain of causes. A refusal anywhere
 * in the chain wins, because libraries wrap a "no" in errors of their own.
 */
export function walletFault(error: unknown): WalletFault {
  let found: WalletFault = 'failed'
  let node: unknown = error
  for (let depth = 0; depth < 8 && typeof node === 'object' && node !== null; depth += 1) {
    const { code, name } = node as { code?: unknown; name?: unknown }
    if ((typeof code === 'number' && REFUSED_CODES.has(code)) || (typeof name === 'string' && REFUSED_NAMES.has(name))) return 'refused'
    if (found === 'failed') {
      if ((typeof code === 'number' && NO_BATCH_CODES.has(code)) || (typeof name === 'string' && NO_BATCH_NAMES.has(name))) found = 'no_batch'
      else if (typeof name === 'string' && NO_FEE_NAMES.has(name)) found = 'no_fee'
    }
    node = (node as { cause?: unknown }).cause
  }
  return found
}
