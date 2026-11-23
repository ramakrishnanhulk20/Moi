import { maxUint64, type Address, type Hex } from 'viem'
import { b20TokenAbi, policyRegistryAbi } from './abi/b20.ts'
import type { ChainReader } from './chain.ts'

export const POLICY_REGISTRY_ADDRESS: Address = '0x8453000000000000000000000000000000000002'
export const B20_FACTORY_ADDRESS: Address = '0xB20f000000000000000000000000000000000000'

// keccak256 of each scope's name, as Base's B20 documentation lists them. A wrong hash would read an
// unset scope, which is policy 0 (always allow), so test/approver.test.ts recomputes them from the names.
export const POLICY_SCOPES = {
  sender: '0xb81736c875ab819dd97f59f2a6542cfb731ad52b4ae15a6f24df2fb02b0327f5',
  receiver: '0x8a4b3fa2d8b921852bc0089c6ef0958aa6961897be36fd731330fe2cd23f8363',
  executor: '0x10be5173aff2a44e748bd9acd8b19fe34689581398a9db7ba2fb671e786ff7d8',
} as const satisfies Record<string, Hex>

/** PausableFeature.TRANSFER in IB20.sol. */
export const TRANSFER_FEATURE = 0

export type TokenScope = keyof typeof POLICY_SCOPES
export type TokenRefusal = TokenScope | 'paused'

/**
 * Asks the token the questions it will ask itself on the payout (C21): for each scope given, the policy id
 * read live from the token and the Policy Registry's answer for that account, plus whether transfers are
 * paused. Every read is at the latest block and nothing is cached. `failed` names each scope that refuses.
 * A read that fails throws, so the caller can refuse instead of guessing.
 */
export async function tokenAllows(
  client: ChainReader,
  token: Address,
  checks: { sender?: Address; receiver?: Address; executor?: Address },
): Promise<{ ok: boolean; failed: TokenRefusal[] }> {
  const asked = (Object.keys(POLICY_SCOPES) as TokenScope[]).flatMap((scope) => {
    const account = checks[scope]
    return account === undefined ? [] : [{ scope, account }]
  })
  const [paused, ...answers] = await Promise.all([
    client.readContract({ address: token, abi: b20TokenAbi, functionName: 'isPaused', args: [TRANSFER_FEATURE] }),
    ...asked.map(({ scope, account }) => scopeAllows(client, token, POLICY_SCOPES[scope], account)),
  ])
  const failed: TokenRefusal[] = asked.filter((_, index) => answers[index] !== true).map(({ scope }) => scope)
  if (paused !== false) failed.push('paused')
  return { ok: failed.length === 0, failed }
}

async function scopeAllows(client: ChainReader, token: Address, scope: Hex, account: Address): Promise<boolean> {
  const policyId = await client.readContract({
    address: token,
    abi: b20TokenAbi,
    functionName: 'policyId',
    args: [scope],
  })
  // The vault treats an id that does not fit 64 bits as "not allowed"; match it rather than fail to encode.
  if (policyId > maxUint64) return false
  return client.readContract({
    address: POLICY_REGISTRY_ADDRESS,
    abi: policyRegistryAbi,
    functionName: 'isAuthorized',
    args: [policyId, account],
  })
}
