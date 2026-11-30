import { encodeAbiParameters, keccak256, parseAbi, zeroAddress, zeroHash, type Address, type Hex } from 'viem'
import { clPoolAbi } from '@moi/base/abi/aero'
import { BASE_MAINNET_CHAIN_ID } from '@moi/base/aero'
import type { makeMainnetClient } from '@moi/base/chain'
import { b20GiftVaultAbi } from '@moi/base/escrow/abi'
import { BASE_ESCROW_VAULT } from '@moi/base/escrow/adapter'
import { stockByToken } from '@moi/base/stocks'
import { parseAddress } from '@moi/escrow/registry'
import type { VenueFingerprint } from '@moi/escrow/serverOk'

// The Base half of V3-C83 (ruling 4). A version 3 purchase swaps in the Aero pool the vault lists for the stock, and
// that pool takes its fee from the swap hook its factory names for it. The owner of Aero's factory can point the pool
// at another hook, and the vault's owner can re-list the stock on another pool, and either would change what a
// purchase trades on without any code of ours changing. So the code of the pool and of its hook, which hook it is,
// and the route the vault signs for are read at one block and compared with what a person last reviewed. The pool's
// fee itself moves block by block and is never part of it.

// Aero's CLFactory answers this for every pool it made; the pool asks it on every swap (CLPoolNonSwapPath.sol).
const factoryHookAbi = parseAbi(['function getPoolSwapHook(address pool) view returns (address)'])
const ROUTE = /^0x[0-9a-fA-F]{64}$/

/** The reads the fingerprint makes, typed from the Base mainnet client itself, which answers all of them. */
export type BaseVenueReader = Pick<ReturnType<typeof makeMainnetClient>, 'getChainId' | 'readContract' | 'getCode'>

/** Everything one fingerprint was made from, for the review script to print beside it. */
export type BaseVenue = Readonly<{
  token: Address
  blockNumber: bigint
  pool: Address
  /** The factory the pool names, which names the hook. */
  factory: Address
  /** The swap hook the factory names for the pool; the zero address when it names none. */
  hook: Address
  /** poolRoute(token) as the vault answered it, lowercased. */
  route: Hex
  poolCodeHash: Hex
  /** The hook's code hash; the zero hash when there is no hook. */
  hookCodeHash: Hex
  fingerprint: VenueFingerprint
}>

/** The id a venue's review is stored under: the stock's Aero pool. Undefined for a token that is not a launch stock. */
export function baseVenueId(token: string): Address | undefined {
  return stockByToken(token)?.pool
}

function codeHashOf(code: unknown, what: string): Hex {
  if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code)) throw new Error(`The ${what} has no code at this block.`)
  return keccak256(code as Hex)
}

/**
 * The venue fingerprint of `token` on Moi's version 3 Base vault at `blockNumber`, every read pinned to that block:
 * the stock's pinned Aero pool, the factory the pool names, the swap hook that factory names for the pool, the code of
 * the pool and of the hook, and the vault's poolRoute(token). `codeHash` is keccak256 over the pool's and the hook's
 * code hashes (the zero hash for no hook), `settingsHash` keccak256 over the factory, the hook and the route; both are
 * ABI-encoded words, so no two different readings can hash alike. `venue` is the pool.
 * Throws for a token that is not a launch stock, a block that is not a positive bigint, an RPC that is not Base
 * mainnet, a pool or named hook with no code, an answer that is not an address or a 32-byte route, and any failed
 * read, so a venue that cannot be read is never taken for an unchanged one. Nothing here signs or sends anything.
 */
export async function readBaseVenue(client: BaseVenueReader, token: Address, blockNumber: bigint): Promise<BaseVenue> {
  const stock = stockByToken(token)
  if (stock === undefined) throw new TypeError('The token is not one of Moi\'s Base launch stocks.')
  if (typeof blockNumber !== 'bigint' || blockNumber <= 0n) throw new RangeError('The block number must be a positive bigint.')
  if ((await client.getChainId()) !== BASE_MAINNET_CHAIN_ID) throw new Error('The RPC is not Base mainnet.')

  const [factoryRead, routeRead, poolCode] = await Promise.all([
    client.readContract({ address: stock.pool, abi: clPoolAbi, functionName: 'factory', blockNumber }),
    client.readContract({ address: BASE_ESCROW_VAULT, abi: b20GiftVaultAbi, functionName: 'poolRoute', args: [stock.token], blockNumber }),
    client.getCode({ address: stock.pool, blockNumber }),
  ])
  const factory = parseAddress(factoryRead)
  if (factory === null || factory === zeroAddress) throw new Error('The pool did not name its factory.')
  if (typeof routeRead !== 'string' || !ROUTE.test(routeRead)) throw new Error('The vault did not answer poolRoute with 32 bytes.')
  const route = routeRead.toLowerCase() as Hex
  const poolCodeHash = codeHashOf(poolCode, 'pool')

  const hook = parseAddress(
    await client.readContract({ address: factory, abi: factoryHookAbi, functionName: 'getPoolSwapHook', args: [stock.pool], blockNumber }),
  )
  if (hook === null) throw new Error('The factory did not answer the pool\'s hook with an address.')
  const hookCodeHash = hook === zeroAddress ? zeroHash : codeHashOf(await client.getCode({ address: hook, blockNumber }), 'hook')

  const codeHash = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [poolCodeHash, hookCodeHash]))
  const settingsHash = keccak256(
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'bytes32' }], [factory, hook, route]),
  )
  return Object.freeze({
    token: stock.token,
    blockNumber,
    pool: stock.pool,
    factory,
    hook,
    route,
    poolCodeHash,
    hookCodeHash,
    fingerprint: Object.freeze({ venue: stock.pool, codeHash, settingsHash }),
  })
}
