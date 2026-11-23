import { createPublicClient, http, type PublicClient } from 'viem'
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
 */
export function makePublicClient(network: Network, rpcUrl: string) {
  return createPublicClient({
    chain: chainFor[network],
    transport: http(rpcUrl, { timeout: 10_000, fetchFn: boundedFetch }),
    batch: { multicall: true },
  })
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
