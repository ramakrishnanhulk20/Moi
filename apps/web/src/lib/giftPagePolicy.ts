// The pages that hold a gift's claim key in the tab (C35) run under this Content Security Policy, so a script Moi
// did not serve cannot read the key. The proxy makes a fresh nonce per request and Next stamps it on its own
// scripts. Everything else on these pages runs Moi's own code, Privy's sign-in and a read of the chain.

/**
 * The paths the proxy covers: every gift page under /g/, and /open, which takes a pasted link and moves to its
 * gift page inside the same tab. proxy.ts repeats this list as a literal, because Next reads the matcher from the
 * file's text, and a test holds the two equal.
 */
export const GIFT_PAGE_MATCHER = ['/g/:path*', '/open'] as const

// The browser reads the chain itself on these pages (lib/giftRead.ts and the BNB gift page). viem's default
// public nodes for Base and Base Sepolia, and the BNB node the BNB gift page names.
const CHAIN_NODES = ['https://mainnet.base.org', 'https://sepolia.base.org', 'https://bsc-dataseed.bnbchain.org']

// From Privy's CSP guide (docs.privy.io/security/implementation-guide/content-security-policy), as the old BNB site
// shipped it: Privy's own frame and API, the RPC behind its embedded wallets, WalletConnect's verify frames and
// relays, and Cloudflare Turnstile, which Privy shows as a captcha when an email code is asked for.
const PRIVY_FRAMES = ['https://auth.privy.io', 'https://verify.walletconnect.com', 'https://verify.walletconnect.org']
const PRIVY_CONNECT = [
  'https://auth.privy.io',
  'wss://relay.walletconnect.com',
  'wss://relay.walletconnect.org',
  'wss://www.walletlink.org',
  'https://*.rpc.privy.systems',
  'https://explorer-api.walletconnect.com',
]
const PRIVY_IMAGES = ['https://explorer-api.walletconnect.com']
const TURNSTILE = 'https://challenges.cloudflare.com'

// A nonce is base64 from the proxy. Anything else could close the source list and add a directive of its own.
const NONCE = /^[A-Za-z0-9+/]{16,}={0,2}$/

/**
 * The Content-Security-Policy header value for a gift page.
 *
 * Scripts run only with this response's nonce, or when such a script loads them ('strict-dynamic'), which is how
 * Next's own chunks and Privy's sign-in arrive. Inline script without the nonce never runs. Styles keep
 * 'unsafe-inline' without a nonce: a nonce in style-src turns 'unsafe-inline' off, and Privy's window styles
 * itself inline. 'unsafe-eval' is there only in development, where React rebuilds server error stacks with eval.
 *
 * Throws RangeError when the nonce is not base64 of at least 12 bytes.
 */
export function giftPagePolicy(nonce: string, dev: boolean): string {
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw new RangeError('A nonce is base64 of at least 12 random bytes.')
  return [
    "default-src 'self'",
    ["script-src 'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(dev ? ["'unsafe-eval'"] : [])].join(' '),
    "style-src 'self' 'unsafe-inline'",
    ["img-src 'self' data: blob:", ...PRIVY_IMAGES].join(' '),
    "font-src 'self' data:",
    ["connect-src 'self'", ...CHAIN_NODES, ...PRIVY_CONNECT].join(' '),
    ['frame-src', ...PRIVY_FRAMES, TURNSTILE].join(' '),
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}
