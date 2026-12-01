// Every page of the site runs under this Content Security Policy (V3-C63, V3-C98). Claim keys sit in the browser's
// local storage, which every page of the site shares, so a script Moi did not serve must not run on any of them.
// The proxy makes a fresh nonce per request and Next stamps it on its own scripts. One text for every page, so a
// move between pages inside one tab never carries a policy that lacks what the next page needs.

/**
 * The paths the proxy covers: every page, and nothing it never serves as a page: the API, built files, the site's
 * images and the docs search index. Each skip is whole: the api folder (api, then a slash or the end), the built
 * files folder, or one exact file address, because any other address can come back as an HTML page, a 404
 * included, and a skip that only matched the start would serve that page with no policy (V3-C98). The router's
 * prefetch requests are skipped too, as Next's CSP guide does: they fetch data for a later move, never a page a
 * browser runs. proxy.ts repeats this as a literal, because Next reads the matcher from the file's text, and a test
 * holds the two equal.
 */
export const SITE_MATCHER = [
  {
    source: '/((?!api(?:/|$)|_next/static/|_next/image$|(?:favicon\\.ico|icon\\.svg|opengraph-image\\.png|twitter-image\\.png|docs-search)$).*)',
    missing: [
      { type: 'header', key: 'next-router-prefetch' },
      { type: 'header', key: 'purpose', value: 'prefetch' },
    ],
  },
] as const

/**
 * The paths SITE_MATCHER leaves out, as a next.config.ts header source: the same skips, made from its text, so
 * the two can never drift. Only these get next.config.ts's own frame-ancestors policy, so no response carries two.
 */
export const OUTSIDE_PROXY_SOURCE = SITE_MATCHER[0].source.replace('/((?!', '/((?:')

// The pages where Privy opens outside wallets. Their policy starts as report only, so the first real wallet
// connections show in the report log what a wallet needs before anything is refused. Every other page enforces.
const REPORT_ONLY_PATHS: ReadonlySet<string> = new Set(['/send', '/sent'])

export type PolicyHeaderName = 'Content-Security-Policy' | 'Content-Security-Policy-Report-Only'

/** The response header the policy goes out under for a page: report only on /send and /sent, enforced elsewhere. */
export function policyHeaderName(pathname: string): PolicyHeaderName {
  return REPORT_ONLY_PATHS.has(pathname) ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy'
}

/** Where browsers send violation reports, and the Reporting-Endpoints value that names it for report-to. */
export const CSP_REPORT_PATH = '/api/csp-report'
const REPORT_GROUP = 'csp'
export const REPORTING_ENDPOINTS = `${REPORT_GROUP}="${CSP_REPORT_PATH}"`

// The browser reads the chain itself on the gift pages, /send, /sent and /break: viem's default public nodes for
// Base and Base Sepolia, and the BNB node the BNB pages name.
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
 * The Content-Security-Policy header value for every page.
 *
 * Scripts run only with this response's nonce, or when such a script loads them ('strict-dynamic'), which is how
 * Next's own chunks and Privy's sign-in arrive. Inline script without the nonce never runs. Styles keep
 * 'unsafe-inline' without a nonce: a nonce in style-src turns 'unsafe-inline' off, and Privy's window and the
 * landing page style themselves inline. 'unsafe-eval' is there only in development, where React rebuilds server
 * error stacks with eval. Violations go to Moi's own report route, by report-uri for every browser and by
 * report-to where the Reporting API is supported.
 *
 * Throws RangeError when the nonce is not base64 of at least 12 bytes.
 */
export function sitePolicy(nonce: string, dev: boolean): string {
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
    `report-uri ${CSP_REPORT_PATH}`,
    `report-to ${REPORT_GROUP}`,
  ].join('; ')
}
