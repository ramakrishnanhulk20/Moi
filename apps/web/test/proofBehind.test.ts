// Not covered here: the proof page itself or what its "Still counting" line looks like. These tests hold the one
// rule that decides whether a vault's line is shown: how far the scan trails the newest block, per chain.
import { describe, expect, it } from 'vitest'
import { stillCounting } from '../src/lib/proofBehind.ts'

const LATEST = 50_000_000n

const line = (chainId: number, gap: bigint, complete = false) => ({ chainId, complete, scannedTo: (LATEST - gap).toString(), latest: LATEST.toString() })

describe('when a vault line counts as behind', () => {
  it('never counts a complete scan, however far back it reads', () => {
    expect(stillCounting(line(8453, 5_000n, true))).toBe(false)
    expect(stillCounting(line(56, 5_000n, true))).toBe(false)
  })

  it('does not count a 15 block gap on Base', () => {
    expect(stillCounting(line(8453, 15n))).toBe(false)
  })

  it('counts a gap of 150 blocks on Base as caught up and 151 as behind', () => {
    expect(stillCounting(line(8453, 150n))).toBe(false)
    expect(stillCounting(line(8453, 151n))).toBe(true)
  })

  it('counts 400 blocks on BNB Chain as caught up and 401 as behind', () => {
    expect(stillCounting(line(56, 400n))).toBe(false)
    expect(stillCounting(line(56, 401n))).toBe(true)
  })

  it('holds any other chain to the 150 block allowance', () => {
    expect(stillCounting(line(1, 150n))).toBe(false)
    expect(stillCounting(line(1, 151n))).toBe(true)
  })

  it('is not behind when the scan is at the newest block or one ahead of the reading', () => {
    expect(stillCounting(line(8453, 0n))).toBe(false)
    expect(stillCounting(line(8453, -3n))).toBe(false)
  })

  it('compares block numbers that are past what a number holds exactly', () => {
    const big = 2n ** 70n
    expect(stillCounting({ chainId: 8453, complete: false, scannedTo: (big - 151n).toString(), latest: big.toString() })).toBe(true)
    expect(stillCounting({ chainId: 8453, complete: false, scannedTo: big - 150n, latest: big })).toBe(false)
  })
})
