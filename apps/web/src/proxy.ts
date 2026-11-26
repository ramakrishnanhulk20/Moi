import { NextResponse, type NextRequest } from 'next/server'
import { giftPagePolicy } from './lib/giftPagePolicy.ts'

function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes))
}

/**
 * Gives every gift page request a fresh 16-byte nonce and the gift page policy (C35). Next reads the nonce from
 * the request's Content-Security-Policy header and puts it on the scripts it renders; x-nonce carries it to any
 * server component that loads a script itself. Both request headers are overwritten, so a caller can never choose
 * the nonce.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = newNonce()
  const policy = giftPagePolicy(nonce, process.env.NODE_ENV === 'development')
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-nonce', nonce)
  requestHeaders.set('Content-Security-Policy', policy)
  const response = NextResponse.next({ request: { headers: requestHeaders } })
  response.headers.set('Content-Security-Policy', policy)
  return response
}

// Next reads this list from the file's text, so it stays a literal here. It must equal GIFT_PAGE_MATCHER, and a
// test holds the two together. Every other page keeps only next.config.ts's frame-ancestors policy.
export const config = {
  matcher: ['/g/:path*', '/open'],
}
