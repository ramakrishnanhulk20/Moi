// Not covered here: real upstream servers. A local in-process server plays each upstream, so this file proves
// the size and time caps and that both viem transports go through them, not how a given RPC provider behaves.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { BaseError } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makePublicClient } from '../src/chain.ts'
import { BoundedFetchError, boundedFetch } from '../src/http.ts'
import { makeRelayerWalletClient } from '../src/relayer.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void
const routes = new Map<string, Handler>()
let server: Server
let base = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    const handler = routes.get(req.url ?? '')
    if (handler === undefined) {
      res.statusCode = 404
      res.end()
      return
    }
    handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const small = { timeoutMs: 500, maxBytes: 1_000 }

routes.set('/ok', (_, res) => {
  res.setHeader('content-type', 'application/json')
  res.setHeader('x-upstream', 'yes')
  res.end(JSON.stringify({ hello: 'world' }))
})
routes.set('/exact', (_, res) => res.end('a'.repeat(1_000)))
// Chunked, so no Content-Length is sent at all.
routes.set('/chunked-big', (_, res) => {
  res.write('a'.repeat(600))
  res.end('b'.repeat(600))
})
routes.set('/declared-big', (_, res) => {
  res.setHeader('content-length', '5000')
  res.end('a'.repeat(5_000))
})
// 2 MB of zeros compress to a couple of kilobytes, so Content-Length is small and honest about the wire size.
const bomb = gzipSync(Buffer.alloc(2_000_000))
routes.set('/gzip-bomb', (_, res) => {
  res.setHeader('content-encoding', 'gzip')
  res.setHeader('content-length', String(bomb.byteLength))
  res.end(bomb)
})
routes.set('/no-reply', () => undefined)
routes.set('/stall-body', (_, res) => {
  res.setHeader('content-type', 'text/plain')
  res.write('first part')
})
routes.set('/no-content', (_, res) => {
  res.statusCode = 204
  res.end()
})
// A JSON-RPC answer of about 2 MB: under viem's own 10 MB cap, over ours.
routes.set('/rpc-big', (req, res) => {
  req.resume()
  req.on('end', () => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(2_000_000)}` }))
  })
})

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected a failure')
}

describe('boundedFetch', () => {
  it('returns a small reply intact: status, headers and body', async () => {
    const response = await boundedFetch(`${base}/ok`, undefined, small)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-upstream')).toBe('yes')
    expect(await response.json()).toEqual({ hello: 'world' })
  })

  it('accepts a body of exactly maxBytes', async () => {
    const response = await boundedFetch(`${base}/exact`, undefined, small)
    expect((await response.text()).length).toBe(1_000)
  })

  it('too_large: a chunked body with no Content-Length that passes the cap mid-stream', async () => {
    const error = await failure(boundedFetch(`${base}/chunked-big`, undefined, small))
    expect(error).toBeInstanceOf(BoundedFetchError)
    expect((error as BoundedFetchError).reason).toBe('too_large')
  })

  it('too_large: a declared Content-Length above the cap', async () => {
    const error = await failure(boundedFetch(`${base}/declared-big`, undefined, small))
    expect((error as BoundedFetchError).reason).toBe('too_large')
  })

  it('too_large: a small gzip reply that inflates past the cap, so Content-Length alone is never trusted', async () => {
    expect(bomb.byteLength).toBeLessThan(small.maxBytes * 10)
    const error = await failure(boundedFetch(`${base}/gzip-bomb`, undefined, { timeoutMs: 2_000, maxBytes: 100_000 }))
    expect((error as BoundedFetchError).reason).toBe('too_large')
  })

  it('timeout: no reply at all', async () => {
    const started = Date.now()
    const error = await failure(boundedFetch(`${base}/no-reply`, undefined, small))
    expect((error as BoundedFetchError).reason).toBe('timeout')
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('timeout: headers arrive, then the body stalls', async () => {
    const error = await failure(boundedFetch(`${base}/stall-body`, undefined, small))
    expect((error as BoundedFetchError).reason).toBe('timeout')
  })

  it("passes the caller's own abort through unchanged", async () => {
    const mine = new AbortController()
    const reason = new Error('caller gave up')
    setTimeout(() => mine.abort(reason), 50)
    const error = await failure(boundedFetch(`${base}/no-reply`, { signal: mine.signal }, small))
    expect(error).toBe(reason)
  })

  it('handles a reply with no body', async () => {
    const response = await boundedFetch(`${base}/no-content`, undefined, small)
    expect(response.status).toBe(204)
  })

  it('refuses limits that are not positive integers', async () => {
    await expect(boundedFetch(`${base}/ok`, undefined, { timeoutMs: 0, maxBytes: 10 })).rejects.toThrow(TypeError)
    await expect(boundedFetch(`${base}/ok`, undefined, { timeoutMs: 10, maxBytes: 1.5 })).rejects.toThrow(TypeError)
  })
})

describe('the viem transports use boundedFetch', () => {
  const isTooLarge = (error: unknown) =>
    error instanceof BaseError &&
    error.walk((e) => e instanceof BoundedFetchError && e.reason === 'too_large') instanceof BoundedFetchError

  it('makePublicClient refuses a 2 MB RPC reply that viem alone would accept', async () => {
    const client = makePublicClient('base-sepolia', `${base}/rpc-big`)
    expect(isTooLarge(await failure(client.getChainId()))).toBe(true)
  })

  it('makeRelayerWalletClient refuses the same reply', async () => {
    const wallet = makeRelayerWalletClient('base-sepolia', `${base}/rpc-big`, `0x${'11'.repeat(32)}`)
    expect(isTooLarge(await failure(wallet.getChainId()))).toBe(true)
  })
})
