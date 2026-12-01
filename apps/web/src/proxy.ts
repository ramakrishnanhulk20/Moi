import { NextResponse, type NextRequest } from 'next/server'
import { REPORTING_ENDPOINTS, policyHeaderName, sitePolicy } from './lib/sitePolicy.ts'

function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes))
}

/**
 * Gives every page request a fresh 16-byte nonce and the site policy (V3-C98), enforced, or report only on the
 * pages policyHeaderName names. Next reads the nonce from the request's Content-Security-Policy header first and
 * puts it on the scripts it renders, whichever way the browser is told to apply it; x-nonce carries it to any
 * server component that loads a script itself. Those request headers are overwritten and a sent report-only one
 * is removed, so a caller can never choose the nonce.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = newNonce()
  const policy = sitePolicy(nonce, process.env.NODE_ENV === 'development')
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-nonce', nonce)
  requestHeaders.set('Content-Security-Policy', policy)
  requestHeaders.delete('Content-Security-Policy-Report-Only')
  const response = NextResponse.next({ request: { headers: requestHeaders } })
  response.headers.set(policyHeaderName(request.nextUrl.pathname), policy)
  response.headers.set('Reporting-Endpoints', REPORTING_ENDPOINTS)
  return response
}

// Next reads this list from the file's text, so it stays a literal here. It must equal SITE_MATCHER, and a test
// holds the two together.
export const config = {
  matcher: [
    {
      source: '/((?!api(?:/|$)|_next/static/|_next/image$|(?:favicon\\.ico|icon\\.svg|opengraph-image\\.png|twitter-image\\.png|docs-search)$).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
}
