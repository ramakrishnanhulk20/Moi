// Not covered here: where the address comes from. The route must pass the platform's own value (Vercel's
// ipAddress()); this file proves only how a given string becomes a rate-limit key.
import { describe, expect, it } from 'vitest'
import { clientAddressKey, clientAddressKeys } from '../src/clientAddress.ts'

describe('clientAddressKey', () => {
  it('returns an IPv4 address unchanged', () => {
    expect(clientAddressKey('203.0.113.7')).toBe('203.0.113.7')
    expect(clientAddressKey('0.0.0.0')).toBe('0.0.0.0')
  })

  it('cuts IPv6 to its /64 in one canonical form, whatever the spelling', () => {
    const spellings = [
      '2001:db8:abcd:12:1:2:3:4',
      '2001:DB8:ABCD:0012:0000:0000:0000:0001',
      '2001:db8:abcd:12::1',
      '2001:db8:abcd:12:ffff:ffff:ffff:ffff',
    ]
    for (const ip of spellings) expect(clientAddressKey(ip)).toBe('2001:db8:abcd:12::/64')
  })

  it('gives neighbouring /64s different keys', () => {
    expect(clientAddressKey('2001:db8:abcd:13::1')).toBe('2001:db8:abcd:13::/64')
    expect(clientAddressKey('2001:db8:abcd:13::1')).not.toBe(clientAddressKey('2001:db8:abcd:12::1'))
  })

  it('compresses zero groups inside the prefix the canonical way', () => {
    expect(clientAddressKey('2001:db8:0:0:1::1')).toBe('2001:db8::/64')
    expect(clientAddressKey('2001:0:0:1::')).toBe('2001:0:0:1::/64')
    expect(clientAddressKey('::1')).toBe('::/64')
  })

  it('reads an IPv4-mapped IPv6 address as its IPv4 address, in every spelling', () => {
    for (const ip of ['::ffff:203.0.113.7', '::FFFF:203.0.113.7', '::ffff:cb00:7107', '0:0:0:0:0:ffff:cb00:7107']) {
      expect(clientAddressKey(ip)).toBe('203.0.113.7')
    }
  })

  it('does not read other IPv4-in-IPv6 forms as IPv4', () => {
    expect(clientAddressKey('::ffff:0:203.0.113.7')).toBe('::/64')
    expect(clientAddressKey('64:ff9b::203.0.113.7')).toBe('64:ff9b::/64')
  })

  it.each([
    '',
    'localhost',
    '1.2.3',
    '256.1.1.1',
    '01.2.3.4',
    '127.1',
    ' 1.2.3.4',
    '1.2.3.4 ',
    '1.2.3.4:80',
    '1.2.3.4, 5.6.7.8',
    '1.2.3.4/32',
    '[2001:db8::1]',
    'fe80::1%eth0',
    '1::2::3',
    '2001:db8::/64',
  ])('throws on %j, which is not one IP address', (value) => {
    expect(() => clientAddressKey(value)).toThrow(TypeError)
  })

  it('throws on a value that is not a string', () => {
    expect(() => clientAddressKey(undefined as unknown as string)).toThrow(TypeError)
  })
})

describe('clientAddressKeys', () => {
  it('gives IPv6 its /64 and the /48 around it, both canonical, whatever the spelling', () => {
    for (const ip of ['2001:db8:abcd:12::1', '2001:DB8:ABCD:0012:ffff::9']) {
      expect(clientAddressKeys(ip)).toEqual({ address: '2001:db8:abcd:12::/64', aggregate: '2001:db8:abcd::/48' })
    }
    expect(clientAddressKeys('2001:db8:0:5::1')).toEqual({ address: '2001:db8:0:5::/64', aggregate: '2001:db8::/48' })
  })

  it('puts every /64 of one /48 under the same aggregate key, and a neighbouring /48 under another', () => {
    const one = clientAddressKeys('2001:db8:abcd:1::1')
    const other = clientAddressKeys('2001:db8:abcd:ffff::1')
    expect(one.address).not.toBe(other.address)
    expect(one.aggregate).toBe(other.aggregate)
    expect(clientAddressKeys('2001:db8:abce:1::1').aggregate).not.toBe(one.aggregate)
  })

  it('gives IPv4, and IPv4-mapped IPv6, the address key only, unless the /24 is asked for', () => {
    expect(clientAddressKeys('203.0.113.7')).toEqual({ address: '203.0.113.7' })
    expect(clientAddressKeys('::ffff:203.0.113.7')).toEqual({ address: '203.0.113.7' })
  })

  it('with ipv4Aggregate, an IPv4 address and its mapped IPv6 spellings share the /24 around it', () => {
    const grouped = { ipv4Aggregate: true }
    for (const ip of ['203.0.113.7', '::ffff:203.0.113.7', '::ffff:cb00:7107']) {
      expect(clientAddressKeys(ip, grouped)).toEqual({ address: '203.0.113.7', aggregate: '203.0.113.0/24' })
    }
    expect(clientAddressKeys('203.0.113.255', grouped).aggregate).toBe('203.0.113.0/24')
    expect(clientAddressKeys('203.0.114.1', grouped).aggregate).toBe('203.0.114.0/24')
    expect(clientAddressKeys('0.0.0.0', grouped).aggregate).toBe('0.0.0.0/24')
    expect(clientAddressKeys('2001:db8:abcd:12::1', grouped)).toEqual({ address: '2001:db8:abcd:12::/64', aggregate: '2001:db8:abcd::/48' })
    expect(() => clientAddressKeys('203.0.113.7/24', grouped)).toThrow(TypeError)
  })

  it.each(['', '1.2.3.4, 5.6.7.8', 'fe80::1%eth0', '2001:db8::/48'])('throws on %j, as clientAddressKey does', (value) => {
    expect(() => clientAddressKeys(value)).toThrow(TypeError)
  })
})
