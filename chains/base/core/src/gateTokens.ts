import { isAddress, isAddressEqual, zeroAddress, type Address } from 'viem'
import { erc20Abi } from './abi/erc20.ts'
import { BASE_MAINNET_CHAIN_ID } from './aero.ts'
import type { ChainReader } from './chain.ts'
import { loadSepoliaDeployment } from './deployment.ts'
import { LAUNCH_STOCKS } from './stocks.ts'
import type { Gift } from './vault.ts'

export const BASE_SEPOLIA_CHAIN_ID = 84532

export type GateDecision = 'no_gate' | 'holder' | 'gate_token_not_listed' | 'not_a_holder' | 'upstream_error'

// Read when this module loads, so a record from another chain or with an address that does not parse stops
// the server at start, before any approval.
const sepolia = loadSepoliaDeployment()

/** The two test tokens the Base Sepolia deploy created, read from its record so no address is typed by hand. */
export const SEPOLIA_TEST_TOKENS: Readonly<{ moistc: Address; moistbc: Address }> = Object.freeze({
  moistc: sepolia.moistc,
  moistbc: sepolia.moistbc,
})

/**
 * The tokens a holders-only drop may be gated on, per chain id (C12, the 16 November server rule). The vault
 * accepts any address that answers balanceOf with 32 bytes, and a precompile such as SHA-256 at 0x02 answers
 * every account with a non-zero word, so the server trusts a gate only when it is a token we chose: the ten
 * launch stocks on Base mainnet, MOISTc and MOISTBc on Base Sepolia. A chain missing here trusts nothing.
 */
export const GATE_TOKENS: Readonly<Record<number, readonly Address[]>> = Object.freeze({
  [BASE_MAINNET_CHAIN_ID]: Object.freeze(LAUNCH_STOCKS.map((stock) => stock.token)),
  [BASE_SEPOLIA_CHAIN_ID]: Object.freeze([SEPOLIA_TEST_TOKENS.moistc, SEPOLIA_TEST_TOKENS.moistbc]),
})

/** True when `token` is on GATE_TOKENS for `chainId`, compared as addresses rather than as text (C32). */
export function isGateToken(chainId: number, token: string): boolean {
  if (typeof token !== 'string' || !isAddress(token)) return false
  const listed = Object.hasOwn(GATE_TOKENS, chainId) ? GATE_TOKENS[chainId] : undefined
  return listed !== undefined && listed.some((candidate) => isAddressEqual(candidate, token))
}

/**
 * Whether `recipient` passes the gift's holder gate at `blockNumber` (C12). A gift with no gate is 'no_gate'
 * and nothing is read. A gate token missing from GATE_TOKENS for `chainId` is 'gate_token_not_listed' and is
 * never called, so a hostile gate cannot answer for itself. Otherwise the recipient holds when balanceOf on the
 * gate token at that block is at least gateMin, both in raw units, as the vault compares them. The RPC's chain
 * id is read alongside and must be `chainId`, so one network's list is never applied to another's tokens. A
 * failed read, a wrong chain or an answer that does not decode is 'upstream_error'.
 * Not covered: the vault reads the balance under a 50,000 gas cap and this read has none. Every listed token is
 * a B20 token whose balanceOf costs far less, so the two agree for every gate this can return 'holder' for.
 */
export async function gateDecision(
  client: ChainReader,
  chainId: number,
  gift: Pick<Gift, 'gateToken' | 'gateMin'>,
  recipient: Address,
  blockNumber: bigint,
): Promise<GateDecision> {
  try {
    if (isAddressEqual(gift.gateToken, zeroAddress)) return 'no_gate'
    if (!isGateToken(chainId, gift.gateToken)) return 'gate_token_not_listed'
    const [actualChainId, balance] = await Promise.all([
      client.getChainId(),
      client.readContract({
        address: gift.gateToken,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [recipient],
        blockNumber,
      }),
    ])
    if (actualChainId !== chainId) return 'upstream_error'
    return balance >= gift.gateMin ? 'holder' : 'not_a_holder'
  } catch {
    return 'upstream_error'
  }
}
