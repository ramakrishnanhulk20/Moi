import { isIPv4, isIPv6 } from 'node:net'

/**
 * The rate-limit key for one caller (C29), from the address the hosting platform itself saw (Vercel's
 * ipAddress()), never a client-set header such as the leftmost X-Forwarded-For value.
 * - An IPv4 address comes back unchanged. Node's own parser accepts only plain dotted decimal, so "01.2.3.4",
 *   "127.1" and padded values are refused rather than read as another address.
 * - An IPv6 address is cut to its /64 prefix, because one home or phone line is handed a whole /64 and could
 *   otherwise rotate through billions of addresses. The prefix is written in the one canonical form the WHATWG
 *   URL parser produces, so every spelling of an address gives the same key, as in "2001:db8:abcd:12::/64".
 * - An IPv4-mapped IPv6 address (::ffff:a.b.c.d, in any spelling) is that IPv4 address, so it shares the
 *   IPv4 bucket instead of opening a second one.
 * Throws on anything that is not a single IP address, including zone ids, ports, brackets and lists.
 * Not covered: other IPv4-in-IPv6 forms (NAT64, 6to4, the old ::a.b.c.d) are treated as plain IPv6, and a
 * caller with many /64s or many IPv4 addresses still gets one bucket each; clientAddressKeys adds the /48, and
 * the /24 when asked.
 */
export function clientAddressKey(ip: string): string {
  return clientAddressKeys(ip).address
}

export type ClientAddressKeys = Readonly<{ address: string; aggregate?: string }>

/**
 * Both rate-limit keys for one caller (C29): `address` is clientAddressKey's, and for plain IPv6 `aggregate` is
 * the /48 prefix around it in the same canonical form, as in "2001:db8:abcd::/48". One site is often handed a
 * whole /48, which holds 65,536 /64s, so every /64 from it also counts against one shared ceiling.
 * With `options.ipv4Aggregate`, an IPv4 address, mapped IPv6 included, gets the /24 around it as its aggregate,
 * as in "203.0.113.0/24", so a host renting addresses one by one from one block shares one ceiling too; the
 * claim gate asks for it. Without it IPv4 has no aggregate key. Throws as clientAddressKey does.
 */
export function clientAddressKeys(ip: string, options: Readonly<{ ipv4Aggregate?: boolean }> = {}): ClientAddressKeys {
  if (typeof ip !== 'string') throw new TypeError('clientAddressKey needs a string.')
  const ipv4 = (address: string): ClientAddressKeys =>
    options.ipv4Aggregate === true ? { address, aggregate: `${address.split('.').slice(0, 3).join('.')}.0/24` } : { address }
  if (isIPv4(ip)) return ipv4(ip)
  if (!isIPv6(ip)) throw new TypeError('Not an IP address.')

  const groups = expand(canonicalIPv6(ip))
  const isMapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff
  if (isMapped) {
    const [high = 0, low = 0] = groups.slice(6)
    const mapped = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`
    if (!isIPv4(mapped)) throw new TypeError('Not an IP address.')
    return ipv4(mapped)
  }
  return { address: prefixKey(groups, 4, 64), aggregate: prefixKey(groups, 3, 48) }
}

function prefixKey(groups: number[], count: number, bits: number): string {
  const prefix = groups.slice(0, count).map((g) => g.toString(16)).join(':')
  return `${canonicalIPv6(`${prefix}::`)}/${bits}`
}

// The URL parser refuses zone ids and anything else that is not a bare IPv6 address, and serialises the rest
// in RFC 5952 form: lowercase, no leading zeros, the longest zero run compressed, embedded IPv4 as hex.
function canonicalIPv6(ip: string): string {
  let host: string
  try {
    host = new URL(`http://[${ip}]/`).hostname
  } catch {
    throw new TypeError('Not an IP address.')
  }
  return host.slice(1, -1)
}

function expand(canonical: string): number[] {
  const [head = '', tail] = canonical.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const zeros = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0')
  const groups = [...left, ...zeros, ...right].map((g) => Number.parseInt(g, 16))
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) {
    throw new TypeError('Not an IP address.')
  }
  return groups
}
