export type FetchLimits = Readonly<{ timeoutMs: number; maxBytes: number }>

export const DEFAULT_FETCH_LIMITS: FetchLimits = Object.freeze({ timeoutMs: 10_000, maxBytes: 1_048_576 })

export type BoundedFetchReason = 'too_large' | 'timeout'

/** Why boundedFetch gave up. Carries no URL or body, because RPC URLs can hold a provider key. */
export class BoundedFetchError extends Error {
  readonly reason: BoundedFetchReason

  constructor(reason: BoundedFetchReason) {
    super(reason === 'too_large' ? 'The reply was larger than the size cap.' : 'The request ran past its time limit.')
    this.name = 'BoundedFetchError'
    this.reason = reason
  }
}

// A Response with one of these statuses must be built with a null body.
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304])

/**
 * Same as fetch, but every upstream reply is bounded (C32). The whole exchange, headers and body, must finish
 * within `limits.timeoutMs`, or it fails with BoundedFetchError('timeout'). The body is read as a stream and
 * counted after decompression, so it fails with BoundedFetchError('too_large') as soon as it passes
 * `limits.maxBytes`, whatever Content-Length said; a Content-Length above the cap fails before any body is read.
 * A signal in `init` still works and its own abort reason is passed through untouched. The returned Response
 * holds the fully read body, so reading it again cannot stall.
 */
export async function boundedFetch(
  input: string | URL | Request,
  init?: RequestInit,
  limits: FetchLimits = DEFAULT_FETCH_LIMITS,
): Promise<Response> {
  if (!isPositiveInteger(limits.timeoutMs) || !isPositiveInteger(limits.maxBytes)) {
    throw new TypeError('boundedFetch limits must be positive integers.')
  }
  const timeout = new BoundedFetchError('timeout')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(timeout), limits.timeoutMs)
  const signal = init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal

  try {
    const response = await fetch(input, { ...init, signal })
    if (response.body === null) return response

    const declared = Number(response.headers.get('content-length') ?? Number.NaN)
    if (Number.isFinite(declared) && declared > limits.maxBytes) {
      const tooLarge = new BoundedFetchError('too_large')
      controller.abort(tooLarge)
      throw tooLarge
    }

    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limits.maxBytes) {
        const tooLarge = new BoundedFetchError('too_large')
        controller.abort(tooLarge)
        await reader.cancel(tooLarge).catch(() => undefined)
        throw tooLarge
      }
      chunks.push(value)
    }

    const body = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    // The body is now decoded, so the original length and encoding headers no longer describe it.
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof BoundedFetchError) {
      throw controller.signal.reason
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}
