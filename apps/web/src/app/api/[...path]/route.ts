import { EnvError } from '@moi/bnb/env'
import { clientFromHeaders, json, MAX_BODY_BYTES, route, type MoiRequest, type MoiResponse, type ServerDeps } from '@moi/bnb/http'
import { BootError, createServerDeps } from '@moi/bnb/server-deps'
import type { NextRequest } from 'next/server'

// Moi's first server, the one for BNB Chain. Its paths name no chain (/api/claim, /api/gift/<id>, and so on),
// because they were written before Moi had a second one, and links and tools already out in the world still
// call them. So every path under /api that no other route file claims lands here, and the BNB core decides what
// it is. The Base routes live under /api/base and never reach this file.

export const runtime = 'nodejs'
// Kept for the claim route. A claim may wait 15 seconds for another request on the same gift and 15 more for the
// relayer's send lock, and each node read in between is allowed 5 seconds plus one retry, so a shorter platform
// limit could cut a claim off after its transaction was sent.
export const maxDuration = 150
export const dynamic = 'force-dynamic'

// A failed start is kept this long before a later request tries again: a node that is briefly down must not
// take the server offline for its whole life, and a burst of requests must not become a burst of starts.
const BOOT_RETRY_MS = 30_000
// Only Vercel's own headers say where a caller is. Anywhere else is a developer's machine.
const PLATFORM = process.env.VERCEL === '1' ? 'vercel' : 'local'
const LOCAL_SOCKET_IP = '127.0.0.1'

type Boot = { deps: Promise<ServerDeps>; failedAt: number | null }
let boot: Boot | null = null

function bootMessage(error: unknown): string {
  if (error instanceof EnvError || error instanceof BootError) return error.message
  // Anything else is unexpected, and its text could quote a setting, so only its kind is printed.
  return error instanceof Error ? `${error.name} while building the server.` : 'an unknown error while building the server.'
}

function startBoot(): Boot {
  const attempt: Boot = { deps: createServerDeps(), failedAt: null }
  attempt.deps.catch((error: unknown) => {
    attempt.failedAt = Date.now()
    console.error(`Moi's BNB Chain API did not start: ${bootMessage(error)}`)
  })
  return attempt
}

async function serverDeps(): Promise<ServerDeps | null> {
  if (boot === null || (boot.failedAt !== null && Date.now() - boot.failedAt >= BOOT_RETRY_MS)) boot = startBoot()
  try {
    return await boot.deps
  } catch {
    return null
  }
}

// A record with no prototype, so a header named __proto__ is only ever a header. Headers already yields
// lower-case names, with repeated headers joined by a comma.
function plainHeaders(headers: Headers): Record<string, string | undefined> {
  const out = Object.create(null) as Record<string, string | undefined>
  headers.forEach((value, name) => {
    out[name.toLowerCase()] = value
  })
  return out
}

// The same standard URL parser as the BNB core's own local server, so both hand route() the same path.
function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

// Stops reading one byte past the cap, which is all route() needs to answer 413; the rest of an oversized body
// is never read.
async function readCappedBody(request: NextRequest): Promise<string | null> {
  if (request.body === null) return null
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size <= MAX_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      const part = value.subarray(0, MAX_BODY_BYTES + 1 - size)
      chunks.push(part)
      size += part.byteLength
    }
  } finally {
    reader.cancel().catch(() => undefined)
  }
  return size === 0 ? null : Buffer.concat(chunks, size).toString('utf8')
}

async function handle(request: NextRequest): Promise<Response> {
  let answer: MoiResponse
  try {
    const deps = await serverDeps()
    if (deps === null) {
      answer = json(503, { ok: false, error: 'server_not_configured' })
    } else {
      const headers = plainHeaders(request.headers)
      const place = clientFromHeaders(headers, PLATFORM, { socketIp: LOCAL_SOCKET_IP, devCountry: process.env.MOI_DEV_COUNTRY ?? null })
      const moiRequest: MoiRequest = { method: request.method, path: pathOf(request.url), headers, body: await readCappedBody(request), ...place }
      answer = await route(deps, moiRequest)
    }
  } catch {
    answer = json(500, { ok: false, error: 'internal' })
  }
  return new Response(answer.body, { status: answer.status, headers: answer.headers })
}

export const GET = handle
export const POST = handle
