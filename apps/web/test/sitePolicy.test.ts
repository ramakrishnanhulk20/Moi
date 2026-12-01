// Not covered here: whether a browser enforces the policy, whether Next stamps the nonce on every script of a
// production page, whether Privy and the wallets work under it, or whether a browser posts its reports to the
// report route. Those need a real browser against a production build. These tests prove the policy text, which
// paths the proxy covers (with Next's own matcher code), which pages only report, that the proxy hands Next the
// same nonce it puts in the header, and that the docs' in-page links load those pages in full (Fumadocs' own link
// is stood in for by a marked anchor).
import { modifyRouteRegex } from 'next/dist/lib/redirect-status'
import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match'
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server'
import { NextRequest } from 'next/server'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { getMDXComponents } from '../src/components/docs/mdx-components.tsx'
import { config, proxy } from '../src/proxy.ts'
import { OUTSIDE_PROXY_SOURCE, REPORTING_ENDPOINTS, SITE_MATCHER, policyHeaderName, sitePolicy } from '../src/lib/sitePolicy.ts'

// Fumadocs' link and a plain anchor print the same markup, so its link here marks its anchor to tell the two apart.
vi.mock('fumadocs-ui/mdx', async () => {
  const { createElement: element } = await import('react')
  return { default: { a: (props: Record<string, unknown>) => element('a', { ...props, 'data-fumadocs-link': 'true' }) } }
})
vi.mock('../src/components/docs/Mermaid.tsx', () => ({ Mermaid: () => null }))

const NONCE = 'q0f3XJ9t6m2sVb8kR1yZ4w=='
// What the proxy makes: 16 random bytes in base64.
const PROXY_NONCE = /^[A-Za-z0-9+/]{22}==$/

function directive(policy: string, name: string): string[] {
  const found = policy
    .split(';')
    .map((part) => part.trim().split(/\s+/))
    .find(([first]) => first === name)
  if (found === undefined) throw new Error(`No ${name} in the policy.`)
  return found.slice(1)
}

function nonceIn(policy: string | null): string {
  const match = /'nonce-([^']+)'/.exec(policy ?? '')
  if (match?.[1] === undefined) throw new Error('No nonce in the policy.')
  return match[1]
}

describe('sitePolicy', () => {
  it('is the gift policy text with the report route added, and names no other host', () => {
    expect(sitePolicy(NONCE, false)).toBe(
      [
        "default-src 'self'",
        `script-src 'self' 'nonce-${NONCE}' 'strict-dynamic'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://explorer-api.walletconnect.com",
        "font-src 'self' data:",
        "connect-src 'self' https://mainnet.base.org https://sepolia.base.org https://bsc-dataseed.bnbchain.org https://auth.privy.io wss://relay.walletconnect.com wss://relay.walletconnect.org wss://www.walletlink.org https://*.rpc.privy.systems https://explorer-api.walletconnect.com",
        'frame-src https://auth.privy.io https://verify.walletconnect.com https://verify.walletconnect.org https://challenges.cloudflare.com',
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        'report-uri /api/csp-report',
        'report-to csp',
      ].join('; '),
    )
  })

  it('lets scripts run only with the nonce, or when a nonced script loads them', () => {
    const scripts = directive(sitePolicy(NONCE, false), 'script-src')
    expect(scripts).toContain(`'nonce-${NONCE}'`)
    expect(scripts).toContain("'strict-dynamic'")
    expect(scripts).not.toContain("'unsafe-inline'")
  })

  it('allows eval in development only, and only for scripts', () => {
    const dev = sitePolicy(NONCE, true)
    expect(directive(dev, 'script-src')).toContain("'unsafe-eval'")
    expect(dev.match(/'unsafe-eval'/g)).toHaveLength(1)
    expect(sitePolicy(NONCE, false)).not.toContain("'unsafe-eval'")
  })

  it('cannot be framed, loads no plugins and lets no base tag move the page', () => {
    for (const dev of [false, true]) {
      const policy = sitePolicy(NONCE, dev)
      expect(directive(policy, 'frame-ancestors')).toEqual(["'none'"])
      expect(directive(policy, 'object-src')).toEqual(["'none'"])
      expect(directive(policy, 'base-uri')).toEqual(["'none'"])
    }
  })

  it("sends violations to Moi's own report route, by both reporting methods", () => {
    const policy = sitePolicy(NONCE, false)
    expect(directive(policy, 'report-uri')).toEqual(['/api/csp-report'])
    expect(directive(policy, 'report-to')).toEqual(['csp'])
    expect(REPORTING_ENDPOINTS).toBe('csp="/api/csp-report"')
  })

  it('refuses a nonce that could end the source list and add a directive', () => {
    expect(() => sitePolicy("abc'; script-src *", false)).toThrow(RangeError)
    expect(() => sitePolicy('', false)).toThrow(RangeError)
  })
})

describe('SITE_MATCHER', () => {
  const covers = (url: string, headers?: Record<string, string>) =>
    unstable_doesMiddlewareMatch({ config: { matcher: structuredClone(SITE_MATCHER) as never }, url, ...(headers === undefined ? {} : { headers }) })

  it('covers every page, the gift pages, the paste-a-link page and an unknown address', () => {
    for (const url of ['/', '/send', '/sent', '/proof', '/break', '/docs', '/docs/security', '/g/base/1', '/open', '/nope']) {
      expect(covers(url), url).toBe(true)
    }
  })

  it('leaves the API, the built files, the docs search index and the site images alone', () => {
    for (const url of ['/api', '/api/x', '/api/base/stocks', '/api/csp-report', '/_next/static/x.js', '/_next/image', '/docs-search', '/icon.svg', '/favicon.ico', '/opengraph-image.png', '/twitter-image.png']) {
      expect(covers(url), url).toBe(false)
    }
  })

  // Any address can come back as an HTML page, even a 404, so a skip that is only a prefix would serve that page
  // with no policy. Each skip is the API folder, a built-files folder or one whole file address.
  it('covers an address that only starts like a skipped one', () => {
    for (const url of ['/apifoo', '/api-docs', '/docs-searchx', '/docs-search/x', '/favicon.icox', '/faviconxico', '/icon.svgx', '/iconxsvg', '/opengraph-image.pngx', '/twitter-image.pngx', '/_next/imagex', '/_next/staticx']) {
      expect(covers(url), url).toBe(true)
    }
  })

  it("skips the router's prefetch requests, which are never a page load", () => {
    expect(covers('/send', { 'next-router-prefetch': '1' })).toBe(false)
    expect(covers('/', { purpose: 'prefetch' })).toBe(false)
  })

  it('is the list the proxy file names', () => {
    expect(config.matcher).toEqual(SITE_MATCHER)
  })

  it("leaves to next.config.ts's frame-ancestors header exactly the paths it does not cover, so no response has two", () => {
    // How Next's server matches a next.config.ts header source (server/lib/router-utils/filesystem.js).
    const configCovers = getPathMatch(OUTSIDE_PROXY_SOURCE, { strict: true, removeUnnamedParams: true, regexModifier: (regex) => modifyRouteRegex(regex) })
    const paths = ['/', '/send', '/sent', '/proof', '/break', '/docs', '/docs/security', '/docs/api', '/g/base/1', '/open', '/nope', '/api', '/api/x', '/api/base/stocks', '/api/csp-report', '/_next/static/x.js', '/_next/image', '/docs-search', '/icon.svg', '/favicon.ico', '/opengraph-image.png', '/twitter-image.png', '/apifoo', '/api-docs', '/docs-searchx', '/docs-search/x', '/favicon.icox', '/faviconxico', '/icon.svgx', '/iconxsvg', '/opengraph-image.pngx', '/twitter-image.pngx', '/_next/imagex', '/_next/staticx']
    for (const path of paths) {
      expect([covers(path), configCovers(path) !== false].filter(Boolean), path).toHaveLength(1)
    }
    expect(configCovers('/api/base/stocks')).not.toBe(false)
    expect(configCovers('/send')).toBe(false)
    expect(configCovers('/apifoo')).toBe(false)
  })
})

describe('Report-Only on the wallet pages', () => {
  it('only reports on /send and /sent, and enforces everywhere else', () => {
    expect(policyHeaderName('/send')).toBe('Content-Security-Policy-Report-Only')
    expect(policyHeaderName('/sent')).toBe('Content-Security-Policy-Report-Only')
    for (const path of ['/', '/proof', '/break', '/docs', '/docs/security', '/g/base/1', '/open', '/nope', '/send/x', '/sending', '/SEND']) {
      expect(policyHeaderName(path), path).toBe('Content-Security-Policy')
    }
  })

  it('the proxy sends one policy header per page, with a fresh nonce Next also reads from the request', () => {
    for (const [path, sent, absent] of [
      ['/send', 'Content-Security-Policy-Report-Only', 'Content-Security-Policy'],
      ['/sent', 'Content-Security-Policy-Report-Only', 'Content-Security-Policy'],
      ['/', 'Content-Security-Policy', 'Content-Security-Policy-Report-Only'],
      ['/g/base/1', 'Content-Security-Policy', 'Content-Security-Policy-Report-Only'],
    ] as const) {
      const first = proxy(new NextRequest(`https://moigift.site${path}`))
      const second = proxy(new NextRequest(`https://moigift.site${path}`))
      const policy = first.headers.get(sent)
      expect(first.headers.get(absent), path).toBeNull()
      expect(nonceIn(policy), path).toMatch(PROXY_NONCE)
      expect(nonceIn(second.headers.get(sent)), path).not.toBe(nonceIn(policy))
      expect(first.headers.get('x-middleware-request-content-security-policy'), path).toBe(policy)
      expect(first.headers.get('x-middleware-request-x-nonce'), path).toBe(nonceIn(policy))
      expect(first.headers.get('Reporting-Endpoints'), path).toBe(REPORTING_ENDPOINTS)
    }
  })

  it('never lets a caller choose the nonce Next reads', () => {
    const request = new NextRequest('https://moigift.site/send', {
      headers: { 'Content-Security-Policy': "script-src 'nonce-AAAAAAAAAAAAAAAAAAAAAA=='", 'Content-Security-Policy-Report-Only': "script-src 'nonce-BBBBBBBBBBBBBBBBBBBBBB=='", 'x-nonce': 'CCCC' },
    })
    const response = proxy(request)
    const policy = response.headers.get('Content-Security-Policy-Report-Only')
    expect(response.headers.get('x-middleware-request-content-security-policy')).toBe(policy)
    expect(response.headers.get('x-middleware-override-headers')?.split(',')).not.toContain('content-security-policy-report-only')
    expect(response.headers.get('x-middleware-request-x-nonce')).toBe(nonceIn(policy))
  })
})

describe("the docs' in-page links", () => {
  // A docs page enforces the policy, and a move inside the tab would carry it onto /send or /sent, so a link there
  // loads the page in full (V3-C98), as a link to /open or a gift page does for a nonce of its own.
  const DocsLink = getMDXComponents().a as ComponentType<{ href: string }>
  const draw = (href: string) => renderToStaticMarkup(createElement(DocsLink, { href }, 'x'))

  it('draws a link to /send, /sent, /open or a gift page as a plain anchor', () => {
    for (const href of ['/send', '/send?chain=base', '/sent', '/sent#top', '/open', '/g/base/1']) {
      expect(draw(href), href).toBe(`<a href="${href}">x</a>`)
    }
  })

  it("leaves every other link to Fumadocs' own, a page that only starts the same way included", () => {
    for (const href of ['/proof', '/docs/send-a-gift', '/sending', '/sentx', '/opened']) {
      expect(draw(href), href).toBe(`<a href="${href}" data-fumadocs-link="true">x</a>`)
    }
  })
})
