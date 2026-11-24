// Not covered here: whether each token is a real stock token on Base, which the vault's constructor checks
// against Base's own factory and the deploy rehearsal proves on a copy of the chain. This test only holds the
// file the deploy script reads to the list the server prices and buys from.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { launchListPath, renderLaunchList } from '../scripts/gen-launch-list.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'

describe('the launch list the deploy script reads', () => {
  it('is exactly what gen-launch-list writes from LAUNCH_STOCKS', () => {
    // A checkout with Windows line endings is the same file; any other difference is drift.
    expect(readFileSync(launchListPath, 'utf8').replace(/\r\n/g, '\n')).toBe(renderLaunchList())
  })

  it('names every launch stock once, in order, with its token and pool', () => {
    const list = JSON.parse(renderLaunchList()) as { chainId: number; tickers: string[]; tokens: string[]; pools: string[] }
    expect(list.chainId).toBe(8453)
    expect(list.tokens).toEqual(LAUNCH_STOCKS.map((stock) => stock.token))
    expect(list.pools).toEqual(LAUNCH_STOCKS.map((stock) => stock.pool))
    expect(new Set(list.tokens.map((token) => token.toLowerCase())).size).toBe(LAUNCH_STOCKS.length)
    expect(list.tickers).toHaveLength(LAUNCH_STOCKS.length)
  })
})
