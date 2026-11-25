import { createPublicClient, fallback, http, type PublicClient } from 'viem'
import { base, baseSepolia } from 'viem/chains'
import { boundedFetch } from './http.ts'

export type Network = 'base' | 'base-sepolia'

/** The reads the approval checks need. Narrow on purpose, so tests can stand in a fake client. */
export type ChainReader = Pick<PublicClient, 'readContract' | 'getChainId'> & {
  readonly chain?: { readonly id: number } | undefined
}

export const chainFor = { base, 'base-sepolia': baseSepolia } as const

/**
 * A reader for one Base network. Reads made in the same tick go out as one Multicall3 call, because the
 * public RPC counts every batch entry against its limit of about 25 calls a second.
 * With `fallbackUrl`, a request the first endpoint refuses or fails is asked of the second: free endpoints
 * each leave out some method (event lookups on one, simulations on another), and two cover what one does not.
 * A call the chain itself turned down is never asked twice. Both endpoints must be the same network; the
 * start-up check reads each one's chain id.
 */
export function makePublicClient(network: Network, rpcUrl: string, fallbackUrl?: string) {
  const endpoint = (url: string) => http(url, { timeout: 10_000, fetchFn: boundedFetch })
  return createPublicClient({
    chain: chainFor[network],
    transport: fallbackUrl === undefined ? endpoint(rpcUrl) : fallback([endpoint(rpcUrl), endpoint(fallbackUrl)]),
    batch: { multicall: true },
  })
}

/** The Base mainnet reader for a set of settings: the endpoint, with its fallback when one is set. */
export function makeMainnetClient(env: Readonly<{ BASE_MAINNET_RPC: string; BASE_MAINNET_RPC_FALLBACK?: string }>) {
  return makePublicClient('base', env.BASE_MAINNET_RPC, env.BASE_MAINNET_RPC_FALLBACK)
}

/** Throws unless the RPC behind `client` reports chain id `expected`. Every reader checks this (C32). */
export async function assertChainId(
  client: { getChainId: () => Promise<number> },
  expected: number,
): Promise<void> {
  const actual = await client.getChainId()
  if (actual !== expected) {
    throw new Error(`The RPC reports chain id ${actual}, expected ${expected}.`)
  }
}
