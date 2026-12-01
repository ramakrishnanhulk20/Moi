import { loadStoreEnv } from '@moi/base/env'
import { makeStore } from '@moi/base/store'
import { readKeeperHealth, STORE_UNAVAILABLE_HEALTH, type KeeperHealthAnswer } from '@/server/keeperHealth.ts'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** How long one warm instance reuses an answer: the same minute browsers are told to keep it. */
const REUSE_MS = 60_000

let held: Readonly<{ at: number; answer: Promise<KeeperHealthAnswer> }> | null = null

async function freshAnswer(): Promise<KeeperHealthAnswer> {
  try {
    const answer = await readKeeperHealth(makeStore(loadStoreEnv(process.env)), Math.floor(Date.now() / 1000))
    if (answer.code === 'store_unavailable') console.log(JSON.stringify({ event: 'keeper_health_store_unavailable' }))
    return answer
  } catch (error) {
    // Only the store settings can throw here, and a setting's value must never reach the log or the answer.
    console.log(JSON.stringify({ event: 'keeper_health_store_unavailable', name: error instanceof Error ? error.name : 'unknown' }))
    return STORE_UNAVAILABLE_HEALTH
  }
}

// Public on purpose and the same for everyone: every page reads it to decide whether to promise that a gift comes back
// by itself, and an outside uptime monitor reads it to warn the founder when a keeper stops. It says only each chain's
// last clean keeper run and whether that is under 48 hours old. A store that fails still answers 200 with every chain
// not healthy, so the pages fall back to the sender's own way and the monitor sees the problem. Each warm instance
// reads the store at most once a minute, so a flood of requests cannot use up the store's request allowance.
export async function GET(): Promise<Response> {
  const now = Date.now()
  if (held === null || now - held.at >= REUSE_MS) held = { at: now, answer: freshAnswer() }
  return new Response(JSON.stringify(await held.answer), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60' },
  })
}
