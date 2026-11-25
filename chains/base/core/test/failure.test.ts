// Not covered here: what the handlers do with the answer. They put it in their one log line and nowhere else;
// their own tests hold the line's shape. This file proves the answer never carries a message.
import { describe, expect, it } from 'vitest'
import { failureKind } from '../src/failure.ts'

class HttpRequestError extends Error {
  override name = 'HttpRequestError'
  status = 429
}

describe('failureKind', () => {
  it('names each error down the chain of causes, with the status of a failed HTTP request', () => {
    const inner = new HttpRequestError('RPC Request failed. URL: https://rpc.example.test/v1/secret-key-in-path')
    const outer = new Error('The contract function "nextGiftId" reverted.', { cause: inner })
    outer.name = 'ContractFunctionExecutionError'
    expect(failureKind(outer)).toBe('ContractFunctionExecutionError < HttpRequestError 429')
  })

  it('never carries a message, an address or a key', () => {
    const secret = 'https://rpc.example.test/v1/secret-key-in-path'
    const error = new HttpRequestError(`request to ${secret} failed`)
    expect(failureKind(error)).not.toContain('secret')
    expect(failureKind(error)).not.toContain('http')
  })

  it('leaves out a name that is not plain letters, and a status that is not an HTTP status', () => {
    const odd = Object.assign(new Error('x'), { name: 'https://rpc.example.test/key', status: 200 })
    expect(failureKind(odd)).toBe('unknown')
    expect(failureKind(Object.assign(new Error('x'), { name: 'TimeoutError', status: 'slow' }))).toBe('TimeoutError')
    expect(failureKind(Object.assign(new Error('x'), { name: 'TimeoutError', status: 99_999 }))).toBe('TimeoutError')
  })

  it('answers unknown for a thrown value that is not an error, and stops on an endless chain', () => {
    expect(failureKind('boom')).toBe('unknown')
    expect(failureKind(undefined)).toBe('unknown')
    const loop: { name: string; cause?: unknown } = { name: 'Loop' }
    loop.cause = loop
    expect(failureKind(loop).split(' < ')).toHaveLength(6)
  })
})
