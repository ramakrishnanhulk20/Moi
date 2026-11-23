import { refusal, toJson } from '@/server/http.ts'
import { STOCKS_FRESH_MS, cachedStocks } from '@/server/stocks.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// The stocks a gift can hold on Base, each with the name its token reports and its feed's latest price. Public
// and the same for everyone, so it may be cached for as long as this server itself keeps one read.
export async function GET(): Promise<Response> {
  try {
    const list = await cachedStocks()
    if (list.kind !== 'stocks') return refusal(list.code)
    return new Response(toJson(list), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': `public, max-age=${STOCKS_FRESH_MS / 1000}`,
      },
    })
  } catch (error) {
    console.log(JSON.stringify({ event: 'stocks_route_failed', name: error instanceof Error ? error.name : 'unknown' }))
    return refusal('server_error')
  }
}
