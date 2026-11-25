import { Redis } from '@upstash/redis'
import { isAddress, isAddressEqual, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { giftVaultAbi } from './abi/giftVault.ts'
import { BASE_MAINNET_CHAIN_ID } from './aero.ts'
import { makeMainnetClient, makePublicClient } from './chain.ts'
import { loadMainnetDeployment, loadSepoliaDeployment, type MainnetDeployment } from './deployment.ts'
import {
  loadEnv,
  loadIdentityEnv,
  loadMainnetChainEnv,
  loadMainnetReadEnv,
  loadStoreEnv,
  type Env,
  type IdentityEnv,
  type MainnetChainEnv,
  type MainnetReadEnv,
  type StoreEnv,
} from './env.ts'
import { BASE_SEPOLIA_CHAIN_ID } from './gateTokens.ts'
import { loadPrivyKeys } from './privy.ts'
import { makeStore } from './store.ts'

export type BootResult = { ok: true } | { ok: false; problems: string[] }

/** Each outside check gives up after this long and counts as failed. */
export const BOOT_CHECK_TIMEOUT_MS = 10_000

type EventReader = Readonly<{
  getLogs: (args: { address: Address; fromBlock: bigint; toBlock: bigint }) => Promise<unknown>
}>

type Simulator = Readonly<{
  simulateCalls: (args: { calls: readonly [{ to: Address; abi: typeof giftVaultAbi; functionName: 'nextGiftId' }] }) => Promise<unknown>
}>

type VaultReader = Readonly<{
  getChainId: () => Promise<number>
  readContract: (args: {
    address: Address
    abi: typeof giftVaultAbi
    functionName: 'approver' | 'owner'
  }) => Promise<unknown>
}>

/** How bootCheck reaches each outside service. Tests stand in fakes; the server uses the defaults. */
export type BootConnectors = Readonly<{
  privy: (env: IdentityEnv) => { loadKeys: () => Promise<unknown> }
  store: (env: StoreEnv) => { ping: () => Promise<unknown> }
  sepolia: (rpcUrl: string) => VaultReader
  /**
   * One Base mainnet endpoint, or with `fallbackUrl` the pair the server reads through. The vault reads, the
   * event lookup and the simulation are asked for only once a mainnet vault is deployed.
   */
  mainnet: (rpcUrl: string, fallbackUrl?: string) => Pick<VaultReader, 'getChainId'> & Partial<Pick<VaultReader, 'readContract'> & EventReader & Simulator>
}>

export const defaultConnectors: BootConnectors = Object.freeze({
  privy: (env: IdentityEnv) => ({ loadKeys: () => loadPrivyKeys({ appId: env.NEXT_PUBLIC_PRIVY_APP_ID }) }),
  store: (env: StoreEnv) => {
    const redis = makeStore(env).redis
    // The store's own type leaves PING out on purpose; the client underneath is a full Upstash client.
    if (!(redis instanceof Redis)) throw new Error('The store client is not an Upstash client.')
    return redis
  },
  sepolia: (rpcUrl: string) => makePublicClient('base-sepolia', rpcUrl) as unknown as VaultReader,
  mainnet: (rpcUrl: string, fallbackUrl?: string) =>
    makeMainnetClient({ BASE_MAINNET_RPC: rpcUrl, ...(fallbackUrl === undefined ? {} : { BASE_MAINNET_RPC_FALLBACK: fallbackUrl }) }) as unknown as VaultReader &
      EventReader &
      Simulator,
})

/**
 * The checks the server runs before it takes its first request (C42). `env` is the server's environment
 * (process.env on the server). Every problem is collected, so one run names them all; messages carry variable
 * names and addresses only, never a key, token or URL, because they end up in logs.
 * - every settings loader passes (chain keys and RPCs, mainnet reads, the store, the sign-in check, and the
 *   mainnet keys once a mainnet vault is deployed);
 * - the approver key, the relayer key and the identity hashing key are different secrets, and so are the
 *   mainnet approver and relayer keys: no key does two jobs, on one network or across the two;
 * - Privy's signing keys for our app id load, which shows the id names a real Privy app and Privy can be
 *   reached;
 * - the store answers PING;
 * - each RPC reports its expected chain id: 84532 for Base Sepolia, 8453 for Base mainnet, and the mainnet
 *   fallback endpoint, when one is set, is asked on its own;
 * - the Base Sepolia vault's approver is our approver key, and its owner is neither key the server holds;
 * - once `mainnet` names a deployed Base mainnet vault: the mainnet RPC, with its fallback, answers an event
 *   lookup (eth_getLogs), which valuing a gift at its claim needs, and a simulation (eth_simulateV1), which
 *   pricing a gift before it is sent needs; each is refused by some free endpoint; that vault's approver is our mainnet
 *   approver key, its owner is neither mainnet key the server holds, and our mainnet relayer key is the relayer
 *   the deploy named.
 * Each outside check fails after BOOT_CHECK_TIMEOUT_MS.
 * Not covered: that the Privy app has identity tokens switched on, which only a real sign-in shows; that the
 * vault's owner is the wallet meant to own it, which the server cannot know; and the relayer's balance.
 */
export async function bootCheck(
  env: Record<string, string | undefined>,
  connectors: BootConnectors = defaultConnectors,
  mainnet: MainnetDeployment | null = loadMainnetDeployment(),
): Promise<BootResult> {
  const problems: string[] = []
  const load = <T>(loader: (source: Record<string, string | undefined>) => T): T | undefined => {
    try {
      return loader(env)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : 'A settings loader failed.')
      return undefined
    }
  }
  const chainEnv = load<Env>(loadEnv)
  const mainnetEnv = load<MainnetReadEnv>(loadMainnetReadEnv)
  const storeEnv = load<StoreEnv>(loadStoreEnv)
  const identityEnv = load<IdentityEnv>(loadIdentityEnv)
  const mainnetChainEnv = mainnet === null ? undefined : load<MainnetChainEnv>(loadMainnetChainEnv)

  if (chainEnv !== undefined) {
    const secrets = [
      ['SEPOLIA_APPROVER_KEY', chainEnv.SEPOLIA_APPROVER_KEY],
      ['SEPOLIA_RELAYER_KEY', chainEnv.SEPOLIA_RELAYER_KEY],
      ['IDENTITY_HASH_KEY', identityEnv?.IDENTITY_HASH_KEY],
      ['BASE_MAINNET_APPROVER_KEY', mainnetChainEnv?.BASE_MAINNET_APPROVER_KEY],
      ['BASE_MAINNET_RELAYER_KEY', mainnetChainEnv?.BASE_MAINNET_RELAYER_KEY],
    ] as const
    for (let i = 0; i < secrets.length; i += 1) {
      for (let j = i + 1; j < secrets.length; j += 1) {
        const [nameA, a] = secrets[i] ?? []
        const [nameB, b] = secrets[j] ?? []
        if (a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()) {
          problems.push(`${nameA} and ${nameB} must be different keys.`)
        }
      }
    }
  }

  const checks: Array<Promise<string[]>> = []
  if (identityEnv !== undefined) checks.push(checkPrivy(connectors, identityEnv))
  if (storeEnv !== undefined) checks.push(checkStore(connectors, storeEnv))
  if (chainEnv !== undefined) checks.push(checkSepolia(connectors, chainEnv))
  if (mainnetEnv !== undefined) checks.push(checkMainnet(connectors, mainnetEnv, mainnet, mainnetChainEnv))
  for (const found of await Promise.all(checks)) problems.push(...found)

  return problems.length === 0 ? { ok: true } : { ok: false, problems }
}

async function checkPrivy(connectors: BootConnectors, env: IdentityEnv): Promise<string[]> {
  try {
    await withTimeout(Promise.resolve().then(() => connectors.privy(env).loadKeys()))
    return []
  } catch {
    return ["Privy's signing keys for NEXT_PUBLIC_PRIVY_APP_ID could not be loaded."]
  }
}

async function checkStore(connectors: BootConnectors, env: StoreEnv): Promise<string[]> {
  try {
    const reply = await withTimeout(Promise.resolve().then(() => connectors.store(env).ping()))
    return reply === 'PONG' ? [] : ['The store answered PING with something other than PONG.']
  } catch {
    return ['The store did not answer PING.']
  }
}

async function checkSepolia(connectors: BootConnectors, env: Env): Promise<string[]> {
  const ours = {
    approver: privateKeyToAccount(env.SEPOLIA_APPROVER_KEY).address,
    relayer: privateKeyToAccount(env.SEPOLIA_RELAYER_KEY).address,
  }
  try {
    const { vault } = loadSepoliaDeployment()
    const client = connectors.sepolia(env.BASE_SEPOLIA_RPC)
    const chainId = await withTimeout(client.getChainId())
    if (chainId !== BASE_SEPOLIA_CHAIN_ID) {
      return [`BASE_SEPOLIA_RPC reports chain id ${chainId}, expected ${BASE_SEPOLIA_CHAIN_ID}.`]
    }
    const [approver, owner] = await withTimeout(
      Promise.all([
        client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'approver' }),
        client.readContract({ address: vault, abi: giftVaultAbi, functionName: 'owner' }),
      ]),
    )
    if (typeof approver !== 'string' || !isAddress(approver) || typeof owner !== 'string' || !isAddress(owner)) {
      return ['The vault did not answer approver and owner with addresses.']
    }
    const problems: string[] = []
    if (!isAddressEqual(approver, ours.approver)) {
      problems.push(`The vault's approver ${approver} is not SEPOLIA_APPROVER_KEY (${ours.approver}).`)
    }
    if (isAddressEqual(owner, ours.approver) || isAddressEqual(owner, ours.relayer)) {
      problems.push(`The vault's owner ${owner} is a key this server holds.`)
    }
    return problems
  } catch {
    return ['BASE_SEPOLIA_RPC did not answer for its chain id and the vault.']
  }
}

async function checkMainnet(
  connectors: BootConnectors,
  env: MainnetReadEnv,
  deployment: MainnetDeployment | null,
  keys: MainnetChainEnv | undefined,
): Promise<string[]> {
  // Each endpoint is asked on its own: through the pair, a fallback on another chain would hide behind the first.
  const endpoints: Array<readonly [string, string]> = [['BASE_MAINNET_RPC', env.BASE_MAINNET_RPC]]
  if (env.BASE_MAINNET_RPC_FALLBACK !== undefined) endpoints.push(['BASE_MAINNET_RPC_FALLBACK', env.BASE_MAINNET_RPC_FALLBACK])
  for (const [name, url] of endpoints) {
    try {
      const chainId = await withTimeout(connectors.mainnet(url).getChainId())
      if (chainId !== BASE_MAINNET_CHAIN_ID) return [`${name} reports chain id ${chainId}, expected ${BASE_MAINNET_CHAIN_ID}.`]
    } catch {
      return [`${name} did not answer for its chain id.`]
    }
  }
  if (deployment === null) return []
  const client = connectors.mainnet(env.BASE_MAINNET_RPC, env.BASE_MAINNET_RPC_FALLBACK)
  const problems: string[] = []
  const remedy = 'Use an RPC endpoint that serves it, or set BASE_MAINNET_RPC_FALLBACK to one that does.'
  // A claim is valued at the block its gift was created in, and that block is confirmed by the vault's own
  // event there. A node that will not look events up fails every mainnet claim, so the server says so now.
  try {
    if (client.getLogs === undefined) throw new Error('no event lookup')
    await withTimeout(client.getLogs({ address: deployment.vault, fromBlock: deployment.deployBlock, toBlock: deployment.deployBlock }))
  } catch {
    problems.push(`BASE_MAINNET_RPC did not answer an event lookup (eth_getLogs), which valuing a gift at its claim needs. ${remedy}`)
  }
  // A gift is tried out whole, purchase and all, before a sender is handed anything to sign. A node that will
  // not simulate fails every send.
  try {
    if (client.simulateCalls === undefined) throw new Error('no simulation')
    await withTimeout(client.simulateCalls({ calls: [{ to: deployment.vault, abi: giftVaultAbi, functionName: 'nextGiftId' }] }))
  } catch {
    problems.push(`BASE_MAINNET_RPC did not answer a simulation (eth_simulateV1), which pricing a gift before it is sent needs. ${remedy}`)
  }
  // Its keys failed to load and are already named among the problems.
  if (keys === undefined) return problems
  const ours = {
    approver: privateKeyToAccount(keys.BASE_MAINNET_APPROVER_KEY).address,
    relayer: privateKeyToAccount(keys.BASE_MAINNET_RELAYER_KEY).address,
  }
  if (!isAddressEqual(ours.relayer, deployment.relayer)) {
    problems.push(`BASE_MAINNET_RELAYER_KEY (${ours.relayer}) is not the relayer the mainnet deploy named (${deployment.relayer}).`)
  }
  try {
    const read = client.readContract
    if (read === undefined) return [...problems, 'The Base mainnet vault could not be read.']
    const [approver, owner] = await withTimeout(
      Promise.all([
        read({ address: deployment.vault, abi: giftVaultAbi, functionName: 'approver' }),
        read({ address: deployment.vault, abi: giftVaultAbi, functionName: 'owner' }),
      ]),
    )
    if (typeof approver !== 'string' || typeof owner !== 'string' || !isAddress(approver) || !isAddress(owner)) {
      return [...problems, 'The Base mainnet vault did not answer approver and owner with addresses.']
    }
    if (!isAddressEqual(approver, ours.approver)) {
      problems.push(`The Base mainnet vault's approver ${approver} is not BASE_MAINNET_APPROVER_KEY (${ours.approver}).`)
    }
    if (isAddressEqual(owner, ours.approver) || isAddressEqual(owner, ours.relayer)) {
      problems.push(`The Base mainnet vault's owner ${owner} is a key this server holds.`)
    }
    return problems
  } catch {
    return [...problems, 'BASE_MAINNET_RPC did not answer for the vault.']
  }
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The check ran past its time limit.')), BOOT_CHECK_TIMEOUT_MS)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}
