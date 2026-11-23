// Not covered here: Vercel's own proxy. These tests prove what our code does with a request's headers on and
// off Vercel; whether a visitor can set x-vercel-ip-country on a real Vercel deployment is a launch check made
// with curl against the deployed site.
import { describe, expect, it } from 'vitest'
import { platformMeta } from '../src/server/platform.ts'

const request = (headers: Record<string, string>) => new Request('https://moi.example/api/claim', { method: 'POST', headers })

describe('platformMeta on Vercel', () => {
  const env = { VERCEL: '1', NODE_ENV: 'production' }

  it('passes the platform headers on untouched and takes the address Vercel reports', () => {
    const meta = platformMeta(request({ 'x-vercel-ip-country': 'IN', 'x-vercel-ip-country-region': 'TN', 'x-real-ip': '203.0.113.7' }), env)
    expect(meta.headers.get('x-vercel-ip-country')).toBe('IN')
    expect(meta.headers.get('x-vercel-ip-country-region')).toBe('TN')
    expect(meta.clientIp).toBe('203.0.113.7')
  })

  it('gives an empty address when Vercel reports none, and ignores MOI_DEV_COUNTRY', () => {
    const meta = platformMeta(request({}), { ...env, MOI_DEV_COUNTRY: 'IN' })
    expect(meta.clientIp).toBe('')
    expect(meta.headers.get('x-vercel-ip-country')).toBeNull()
  })
})

describe('platformMeta off Vercel', () => {
  it('removes country headers a caller sent, so nobody can hand the gate a country', () => {
    for (const NODE_ENV of ['production', 'development', 'test']) {
      const meta = platformMeta(request({ 'x-vercel-ip-country': 'IN', 'x-vercel-ip-country-region': 'TN', 'x-real-ip': '203.0.113.7' }), { NODE_ENV })
      expect(meta.headers.get('x-vercel-ip-country')).toBeNull()
      expect(meta.headers.get('x-vercel-ip-country-region')).toBeNull()
      expect(meta.clientIp).toBe('')
    }
  })

  it('in development, MOI_DEV_COUNTRY stands in for the platform, with the loopback address', () => {
    const meta = platformMeta(request({ 'x-vercel-ip-country': 'US' }), { NODE_ENV: 'development', MOI_DEV_COUNTRY: 'IN' })
    expect(meta.headers.get('x-vercel-ip-country')).toBe('IN')
    expect(meta.clientIp).toBe('127.0.0.1')
  })

  it('MOI_DEV_COUNTRY does nothing outside development', () => {
    for (const NODE_ENV of ['production', 'test', undefined]) {
      const meta = platformMeta(request({}), { NODE_ENV, MOI_DEV_COUNTRY: 'IN' })
      expect(meta.headers.get('x-vercel-ip-country')).toBeNull()
      expect(meta.clientIp).toBe('')
    }
  })

  it.each(['in', 'IND', 'I', '', 'IN '])('ignores a MOI_DEV_COUNTRY that is not two capital letters: %j', (value) => {
    const meta = platformMeta(request({}), { NODE_ENV: 'development', MOI_DEV_COUNTRY: value })
    expect(meta.headers.get('x-vercel-ip-country')).toBeNull()
    expect(meta.clientIp).toBe('')
  })

  it('never changes the request it was given', () => {
    const original = request({ 'x-vercel-ip-country': 'US' })
    platformMeta(original, { NODE_ENV: 'development', MOI_DEV_COUNTRY: 'IN' })
    expect(original.headers.get('x-vercel-ip-country')).toBe('US')
  })
})
