import { ipAddress } from '@vercel/functions'

export type PlatformMeta = Readonly<{ headers: Headers; clientIp: string }>

const COUNTRY_HEADER = 'x-vercel-ip-country'
const REGION_HEADER = 'x-vercel-ip-country-region'

/**
 * What the hosting platform says about a request (C22, C29): its country and region headers, and the caller's
 * address.
 * - On Vercel (`VERCEL=1`) the request's own headers are passed on untouched and the address is Vercel's.
 * - Anywhere else a caller could have written those headers, so they are removed and the address is empty:
 *   every gated route then refuses, which is the safe answer for a deployment that cannot prove the region gate.
 * - In local development only (`NODE_ENV=development`, not on Vercel), `MOI_DEV_COUNTRY` (two capital letters)
 *   stands in for the platform's country, with the loopback address, so the app can be run on this machine.
 */
export function platformMeta(request: Request, env: Record<string, string | undefined> = process.env): PlatformMeta {
  if (env.VERCEL === '1') return { headers: request.headers, clientIp: ipAddress(request) ?? '' }

  const headers = new Headers(request.headers)
  headers.delete(COUNTRY_HEADER)
  headers.delete(REGION_HEADER)
  const devCountry = env.MOI_DEV_COUNTRY
  if (env.NODE_ENV === 'development' && typeof devCountry === 'string' && /^[A-Z]{2}$/.test(devCountry)) {
    headers.set(COUNTRY_HEADER, devCountry)
    return { headers, clientIp: '127.0.0.1' }
  }
  return { headers, clientIp: '' }
}
