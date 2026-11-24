import 'server-only'
import { bootCheck } from '@moi/base/boot'
import { makePublicClient } from '@moi/base/chain'
import type { DeclineDeps } from '@moi/base/decline'
import { loadMainnetDeployment, loadSepoliaDeployment, type MainnetDeployment } from '@moi/base/deployment'
import { loadEnv, loadIdentityEnv, loadMainnetChainEnv, loadMainnetReadEnv, loadStoreEnv } from '@moi/base/env'
import type { GateChainId, GateDeps, GateNetwork } from '@moi/base/gate'
import { makePrivyVerifier } from '@moi/base/identity'
import type { KeeperDeps } from '@moi/base/keeper'
import { makeLimiters } from '@moi/base/ratelimit'
import { makeRelayerWalletClient, relayerLimits } from '@moi/base/relayer'
import type { SendDeps } from '@moi/base/send'
import { makeStore } from '@moi/base/store'
import type { WalletChallengeDeps } from '@moi/base/walletChallenge'
import { privateKeyToAccount } from 'viem/accounts'

export type ServerDeps = Readonly<{
  gate: GateDeps
  decline: DeclineDeps
  challenge: WalletChallengeDeps
  send: SendDeps
  keeper: KeeperDeps
  /** The networks this server acts on, in the order the keeper visits them. */
  chains: readonly GateChainId[]
}>

// Callers the rate limiter has already blocked. It lives outside every request so a warm instance remembers
// them and answers without asking the store again.
const blockedCallers = new Map<string, number>()

// One line of JSON per event to the platform's log. The handlers build these lines from parsed values and our
// own codes only: never a token, an email, a key or a signature.
function log(line: object): void {
  console.log(JSON.stringify(line))
}

let building: Promise<ServerDeps> | undefined

/**
 * Everything the routes need, built once per server instance: the settings are validated and the start-up
 * check (C42) runs before the first request is served, and a failure refuses that request loudly instead of
 * serving with a half-working server. A failed build is not remembered, so the next request tries again.
 */
export function serverDeps(): Promise<ServerDeps> {
  building ??= build().catch((error: unknown) => {
    building = undefined
    throw error
  })
  return building
}

async function build(): Promise<ServerDeps> {
  const source = process.env
  const boot = await bootCheck(source)
  if (!boot.ok) {
    log({ event: 'boot_check_failed', problems: boot.problems })
    throw new Error('The start-up check failed.')
  }
  const env = loadEnv(source)
  const identityEnv = loadIdentityEnv(source)
  const { vault, deployBlock } = loadSepoliaDeployment()
  const sepolia = makePublicClient('base-sepolia', env.BASE_SEPOLIA_RPC)
  const mainnetClient = makePublicClient('base', loadMainnetReadEnv(source).BASE_MAINNET_RPC)
  const store = makeStore(loadStoreEnv(source))
  const limiters = makeLimiters(store, blockedCallers)
  const privy = makePrivyVerifier(identityEnv)

  // Checked against the gate's shape but kept at its full type: the keeper asks the same client for more reads.
  const sepoliaNetwork = {
    vault,
    deployBlock,
    client: sepolia,
    approverAccount: privateKeyToAccount(env.SEPOLIA_APPROVER_KEY),
    relayer: {
      client: sepolia,
      walletClient: makeRelayerWalletClient('base-sepolia', env.BASE_SEPOLIA_RPC, env.SEPOLIA_RELAYER_KEY),
      store,
      limits: relayerLimits(env),
      log,
    },
  } satisfies GateNetwork

  // Base mainnet is served from the moment its deploy record names a vault. The record decides, not a
  // setting, so a server can never act on a mainnet vault the deploy script did not make.
  const mainnet = loadMainnetDeployment()
  const mainnetNetwork = mainnet === null ? undefined : mainnetNetworkFor(mainnet, source, mainnetClient, store)
  const networks = mainnetNetwork === undefined ? ({ 84532: sepoliaNetwork } as const) : ({ 84532: sepoliaNetwork, 8453: mainnetNetwork } as const)

  return {
    gate: {
      networks,
      mainnetClient,
      store,
      limiters,
      privy,
      identityHashKey: identityEnv.IDENTITY_HASH_KEY,
      log,
    },
    decline: { networks, mainnetClient, store, limiters, log },
    challenge: {
      networks,
      store,
      limiters,
      privy,
      identityHashKey: identityEnv.IDENTITY_HASH_KEY,
      log,
    },
    send: { mainnetClient, vault: mainnet?.vault ?? null, store, limiters, log },
    keeper: { networks, mainnetClient, store, log },
    chains: mainnetNetwork === undefined ? [84532] : [84532, 8453],
  }
}

// The start-up check has already held these keys against the vault: its approver is this approver key, and
// this relayer key is the relayer the deploy named.
function mainnetNetworkFor(
  mainnet: MainnetDeployment,
  source: Record<string, string | undefined>,
  client: ReturnType<typeof makePublicClient>,
  store: ReturnType<typeof makeStore>,
) {
  const keys = loadMainnetChainEnv(source)
  return {
    vault: mainnet.vault,
    deployBlock: mainnet.deployBlock,
    client,
    approverAccount: privateKeyToAccount(keys.BASE_MAINNET_APPROVER_KEY),
    relayer: {
      client,
      walletClient: makeRelayerWalletClient('base', loadMainnetReadEnv(source).BASE_MAINNET_RPC, keys.BASE_MAINNET_RELAYER_KEY),
      store,
      limits: relayerLimits({
        RELAYER_MAX_FEE_PER_GAS_WEI: keys.BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI,
        RELAYER_DAILY_CAP_WEI: keys.BASE_MAINNET_RELAYER_DAILY_CAP_WEI,
      }),
      log,
    },
  } satisfies GateNetwork
}
