// Not covered here: whether a browser enforces the policy, whether Next stamps the nonce on its scripts, or
// whether Privy's sign-in works under it. Those were checked in a headless browser against the dev server only,
// so the production policy (dev false) has no browser check yet. These tests prove the policy text, and which
// paths the proxy covers, with Next's own matcher code.
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server'
import { describe, expect, it } from 'vitest'
import { config } from '../src/proxy.ts'
import { GIFT_PAGE_MATCHER, giftPagePolicy } from '../src/lib/giftPagePolicy.ts'

const NONCE = 'q0f3XJ9t6m2sVb8kR1yZ4w=='

function directive(policy: string, name: string): string[] {
  const found = policy
    .split(';')
    .map((part) => part.trim().split(/\s+/))
    .find(([first]) => first === name)
  if (found === undefined) throw new Error(`No ${name} in the policy.`)
  return found.slice(1)
}

describe('giftPagePolicy', () => {
  it('lets scripts run only with the nonce, or when a nonced script loads them', () => {
    const scripts = directive(giftPagePolicy(NONCE, false), 'script-src')
    expect(scripts).toContain(`'nonce-${NONCE}'`)
    expect(scripts).toContain("'strict-dynamic'")
    expect(scripts).not.toContain("'unsafe-inline'")
  })

  it('allows eval in development only', () => {
    expect(directive(giftPagePolicy(NONCE, true), 'script-src')).toContain("'unsafe-eval'")
    expect(giftPagePolicy(NONCE, false)).not.toContain("'unsafe-eval'")
  })

  it('cannot be framed, loads no plugins and lets no base tag move the page', () => {
    for (const dev of [false, true]) {
      const policy = giftPagePolicy(NONCE, dev)
      expect(directive(policy, 'frame-ancestors')).toEqual(["'none'"])
      expect(directive(policy, 'object-src')).toEqual(["'none'"])
      expect(directive(policy, 'base-uri')).toEqual(["'none'"])
    }
  })

  it('refuses a nonce that could end the source list and add a directive', () => {
    expect(() => giftPagePolicy("abc'; script-src *", false)).toThrow(RangeError)
    expect(() => giftPagePolicy('', false)).toThrow(RangeError)
  })
})

describe('GIFT_PAGE_MATCHER', () => {
  const covers = (url: string) => unstable_doesMiddlewareMatch({ config: { matcher: [...GIFT_PAGE_MATCHER] }, url })

  it('covers every gift page and the paste-a-link page', () => {
    for (const url of ['/g/base/1', '/g/bnb/7', '/g/3', '/open']) expect(covers(url), url).toBe(true)
  })

  it('leaves the API, the other pages and the built files alone', () => {
    for (const url of ['/api/base/gift', '/send', '/docs', '/_next/static/x.js']) expect(covers(url), url).toBe(false)
  })

  it('is the list the proxy file names', () => {
    expect(config.matcher).toEqual(GIFT_PAGE_MATCHER)
  })
})
