// Not covered here: the live services. Fakes stand in for Privy, the store and both RPCs, so this file proves
// which settings and answers stop the server and that every problem is named without a secret, not that the
// real services answer; prove-gate runs bootCheck against all of them.
import { getAddress, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BOOT_CHECK_TIMEOUT_MS, bootCheck, type BootConnectors } from '../src/boot.ts'
import { loadSepoliaDeployment, type MainnetDeployment } from '../src/deployment.ts'

const approverKey = `0x${'33'.repeat(32)}` as const
const relayerKey = `0x${'66'.repeat(32)}` as const
const hashKey = `0x${'5e'.repeat(32)}` as const
const approver = privateKeyToAccount(approverKey).address
const relayer = privateKeyToAccount(relayerKey).address
const owner = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')
const { vault } = loadSepoliaDeployment()

const mainnetApproverKey = `0x${'a3'.repeat(32)}` as const
const mainnetRelayerKey = `0x${'a6'.repeat(32)}` as const
const mainnetApprover = privateKeyToAccount(mainnetApproverKey).address
const mainnetRelayer = privateKeyToAccount(mainnetRelayerKey).address
// A stand-in record. No vault is at this address: the fakes below answer for it.
const mainnetVault: MainnetDeployment = {
  chainId: 8453,
  vault: getAddress('0x00000000000000000000000000000000000Ba5e1'),
  approver: mainnetApprover,
  relayer: mainnetRelayer,
  deployBlock: 1n,
  tokens: [getAddress('0xb200000000000000000000C2e324d24d7eEcd1fb')],
}
const FALLBACK_URL = 'https://fallback.example-rpc.test/key-in-path'
const mainnetEnv: Record<string, string | undefined> = { BASE_MAINNET_APPROVER_KEY: mainnetApproverKey, BASE_MAINNET_RELAYER_KEY: mainnetRelayerKey }

const goodEnv: Record<string, string | undefined> = {
  BASE_SEPOLIA_RPC: 'https://sepolia.example-rpc.test/key-in-path',
  BASE_MAINNET_RPC: 'https://mainnet.example-rpc.test/key-in-path',
  SEPOLIA_APPROVER_KEY: approverKey,
  SEPOLIA_RELAYER_KEY: relayerKey,
  UPSTASH_REDIS_REST_URL: 'https://example-store.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'AX-test-token-not-real',
  NEXT_PUBLIC_PRIVY_APP_ID: 'a1a1a1a1a1a1a1a1a1a1a1a1b',
  IDENTITY_HASH_KEY: hashKey,
}

type Services = {
  privyKeys: () => Promise<unknown>
  ping: () => Promise<unknown>
  sepoliaChainId: number
  mainnetChainId: number
  approver: unknown
  owner: unknown
  mainnetApprover: unknown
  mainnetOwner: unknown
  mainnetVaultReads: 'answer' | 'throw' | 'absent'
  mainnetEventLookup: 'answer' | 'throw' | 'absent'
  mainnetSimulation: 'answer' | 'throw' | 'absent'
  fallbackChainId: number
  calls: string[]
}

function services(overrides: Partial<Services> = {}): Services {
  return {
    privyKeys: async () => undefined,
    ping: async () => 'PONG',
    sepoliaChainId: 84532,
    mainnetChainId: 8453,
    approver,
    owner,
    mainnetApprover,
    mainnetOwner: owner,
    mainnetVaultReads: 'answer',
    mainnetEventLookup: 'answer',
    mainnetSimulation: 'answer',
    fallbackChainId: 8453,
    calls: [],
    ...overrides,
  }
}

function connectors(s: Services): BootConnectors {
  return {
    privy: (env) => ({
      loadKeys: async () => {
        s.calls.push(`privy keys ${env.NEXT_PUBLIC_PRIVY_APP_ID}`)
        return s.privyKeys()
      },
    }),
    store: () => ({
      ping: async () => {
        s.calls.push('ping')
        return s.ping()
      },
    }),
    sepolia: () => ({
      getChainId: async () => s.sepoliaChainId,
      readContract: async ({ address, functionName }) => {
        s.calls.push(`sepolia ${functionName} ${address}`)
        return functionName === 'approver' ? s.approver : s.owner
      },
    }),
    mainnet: (rpcUrl, fallbackUrl) => ({
      getChainId: async () => {
        s.calls.push(`mainnet chain id ${rpcUrl === FALLBACK_URL ? 'fallback' : 'first'}${fallbackUrl === undefined ? '' : ' with fallback'}`)
        return rpcUrl === FALLBACK_URL ? s.fallbackChainId : s.mainnetChainId
      },
      ...(s.mainnetSimulation === 'absent'
        ? {}
        : {
            simulateCalls: async ({ calls }: { calls: readonly [{ to: Address; functionName: string }] }) => {
              s.calls.push(`mainnet simulate ${calls[0].functionName} ${calls[0].to}${fallbackUrl === undefined ? '' : ' with fallback'}`)
              if (s.mainnetSimulation === 'throw') throw new Error('405 https://mainnet.example-rpc.test/key-in-path')
              return { results: [] }
            },
          }),
      ...(s.mainnetEventLookup === 'absent'
        ? {}
        : {
            getLogs: async ({ address, fromBlock, toBlock }: { address: Address; fromBlock: bigint; toBlock: bigint }) => {
              s.calls.push(`mainnet logs ${address} ${fromBlock} ${toBlock}`)
              if (s.mainnetEventLookup === 'throw') throw new Error('429 https://mainnet.example-rpc.test/key-in-path')
              return []
            },
          }),
      ...(s.mainnetVaultReads === 'absent'
        ? {}
        : {
            readContract: async ({ address, functionName }: { address: Address; functionName: string }) => {
              s.calls.push(`mainnet ${functionName} ${address}`)
              if (s.mainnetVaultReads === 'throw') throw new Error('rpc down https://mainnet.example-rpc.test/key-in-path')
              return functionName === 'approver' ? s.mainnetApprover : s.mainnetOwner
            },
          }),
    }),
  }
}

// These cases are about a server with no mainnet vault, whatever the deploy record says today.
const check = (env: Record<string, string | undefined>, s = services()) => bootCheck(env, connectors(s), null)

async function problemsOf(env: Record<string, string | undefined>, s = services()): Promise<string[]> {
  const result = await check(env, s)
  if (result.ok) throw new Error('bootCheck passed a bad start')
  return result.problems
}

afterEach(() => {
  vi.useRealTimers()
})

describe('bootCheck', () => {
  it("ok: every setting loads, Privy's keys for our app load, the store answers PING, the chains and the vault match", async () => {
    const s = services()
    expect(await check(goodEnv, s)).toEqual({ ok: true })
    expect(s.calls.sort()).toEqual(
      ['privy keys a1a1a1a1a1a1a1a1a1a1a1a1b', 'ping', `sepolia approver ${vault}`, `sepolia owner ${vault}`, 'mainnet chain id first'].sort(),
    )
  })

  it('never asks Privy for keys when the sign-in settings do not load', async () => {
    for (const bad of [{ NEXT_PUBLIC_PRIVY_APP_ID: undefined }, { NEXT_PUBLIC_PRIVY_APP_ID: 'too-short' }, { IDENTITY_HASH_KEY: '0x1234' }]) {
      const s = services()
      expect((await check({ ...goodEnv, ...bad }, s)).ok).toBe(false)
      expect(s.calls.some((c) => c.startsWith('privy'))).toBe(false)
    }
  })

  it('names every missing or malformed setting at once, and never prints a value', async () => {
    const env = { ...goodEnv, SEPOLIA_RELAYER_KEY: undefined, UPSTASH_REDIS_REST_URL: 'http://plain.example', IDENTITY_HASH_KEY: '' }
    const problems = await problemsOf(env)
    expect(problems).toEqual([
      'Environment variables missing SEPOLIA_RELAYER_KEY.',
      'Environment variables malformed UPSTASH_REDIS_REST_URL.',
      'Environment variables missing IDENTITY_HASH_KEY.',
    ])
    const text = problems.join('\n')
    for (const value of Object.values(goodEnv)) expect(text).not.toContain(value)
  })

  it('not ok when two of the approver, relayer and identity hashing keys are the same secret', async () => {
    expect(await problemsOf({ ...goodEnv, SEPOLIA_RELAYER_KEY: approverKey }, services({ owner }))).toContain(
      'SEPOLIA_APPROVER_KEY and SEPOLIA_RELAYER_KEY must be different keys.',
    )
    expect(await problemsOf({ ...goodEnv, IDENTITY_HASH_KEY: relayerKey.toUpperCase().replace('0X', '0x') })).toEqual([
      'SEPOLIA_RELAYER_KEY and IDENTITY_HASH_KEY must be different keys.',
    ])
  })

  it("not ok when Privy's keys do not load or Privy never answers, and the message carries nothing from the failure", async () => {
    const problem = "Privy's signing keys for NEXT_PUBLIC_PRIVY_APP_ID could not be loaded."
    expect(await problemsOf(goodEnv, services({ privyKeys: async () => Promise.reject(new Error('socket hang up at https://secret.example')) }))).toEqual([problem])
    expect(await problemsOf(goodEnv, services({ privyKeys: async () => Promise.reject('a string') }))).toEqual([problem])
    vi.useFakeTimers()
    const pending = check(goodEnv, services({ privyKeys: () => new Promise(() => undefined) }))
    await vi.advanceTimersByTimeAsync(BOOT_CHECK_TIMEOUT_MS)
    expect(await pending).toEqual({ ok: false, problems: [problem] })
  })

  it('not ok when the store fails PING or answers anything but PONG', async () => {
    expect(await problemsOf(goodEnv, services({ ping: async () => Promise.reject(new Error('fetch failed')) }))).toEqual([
      'The store did not answer PING.',
    ])
    expect(await problemsOf(goodEnv, services({ ping: async () => 'OK' }))).toEqual([
      'The store answered PING with something other than PONG.',
    ])
  })

  it('not ok when either RPC reports another chain, and the vault is not read on the wrong one', async () => {
    const s = services({ sepoliaChainId: 8453, mainnetChainId: 84532 })
    expect(await problemsOf(goodEnv, s)).toEqual([
      'BASE_SEPOLIA_RPC reports chain id 8453, expected 84532.',
      'BASE_MAINNET_RPC reports chain id 84532, expected 8453.',
    ])
    expect(s.calls.some((c) => c.startsWith('sepolia'))).toBe(false)
  })

  it("not ok when the vault's approver is not our approver key", async () => {
    const other: Address = getAddress('0x36Fb2943822F56f13Fe0B08c37a04dd980F14CEe')
    expect(await problemsOf(goodEnv, services({ approver: other }))).toEqual([
      `The vault's approver ${other} is not SEPOLIA_APPROVER_KEY (${approver}).`,
    ])
  })

  it.each([
    ['the approver key', approver],
    ['the relayer key', relayer],
  ])("not ok when the vault's owner is %s", async (_, held) => {
    expect(await problemsOf(goodEnv, services({ owner: held.toLowerCase() }))).toEqual([
      `The vault's owner ${held.toLowerCase()} is a key this server holds.`,
    ])
  })

  it('not ok when the vault answers with something that is not an address', async () => {
    expect(await problemsOf(goodEnv, services({ owner: '0x1234' }))).toEqual([
      'The vault did not answer approver and owner with addresses.',
    ])
  })
})

describe('bootCheck once a Base mainnet vault is deployed', () => {
  const withVault = (env: Record<string, string | undefined>, s = services()) => bootCheck(env, connectors(s), mainnetVault)
  const problemsWithVault = async (env: Record<string, string | undefined>, s = services()): Promise<string[]> => {
    const result = await withVault(env, s)
    if (result.ok) throw new Error('bootCheck passed a bad start')
    return result.problems
  }
  const fullEnv = { ...goodEnv, ...mainnetEnv }

  it('ok: the mainnet keys load, the vault names our approver, its owner is nobody the server holds, and the relayer is the one the deploy named', async () => {
    const s = services()
    expect(await withVault(fullEnv, s)).toEqual({ ok: true })
    expect(s.calls).toContain(`mainnet approver ${mainnetVault.vault}`)
    expect(s.calls).toContain(`mainnet owner ${mainnetVault.vault}`)
  })

  it('stops when the mainnet RPC will not look events up, and says what that breaks', async () => {
    const said =
      'BASE_MAINNET_RPC did not answer an event lookup (eth_getLogs), which valuing a gift at its claim needs. Use an RPC endpoint that serves it, or set BASE_MAINNET_RPC_FALLBACK to one that does.'
    const refused = services({ mainnetEventLookup: 'throw' })
    expect(await problemsWithVault(fullEnv, refused)).toEqual([said])
    expect(refused.calls).toContain(`mainnet logs ${mainnetVault.vault} 1 1`)
    expect(await problemsWithVault(fullEnv, services({ mainnetEventLookup: 'absent' }))).toEqual([said])
    // It is asked of the vault's own deploy block, and never before there is a vault.
    const none = services({ mainnetEventLookup: 'throw' })
    expect(await check(goodEnv, none)).toEqual({ ok: true })
    expect(none.calls.some((call) => call.startsWith('mainnet logs'))).toBe(false)
  })

  it('stops when the mainnet RPC will not simulate, and says what that breaks', async () => {
    const said =
      'BASE_MAINNET_RPC did not answer a simulation (eth_simulateV1), which pricing a gift before it is sent needs. Use an RPC endpoint that serves it, or set BASE_MAINNET_RPC_FALLBACK to one that does.'
    const refused = services({ mainnetSimulation: 'throw' })
    expect(await problemsWithVault(fullEnv, refused)).toEqual([said])
    expect(refused.calls).toContain(`mainnet simulate nextGiftId ${mainnetVault.vault}`)
    expect(await problemsWithVault(fullEnv, services({ mainnetSimulation: 'absent' }))).toEqual([said])
    const none = services({ mainnetSimulation: 'throw' })
    expect(await check(goodEnv, none)).toEqual({ ok: true })
    expect(none.calls.some((call) => call.startsWith('mainnet simulate'))).toBe(false)
  })

  it('with a fallback endpoint set, asks each endpoint for its chain id on its own and probes through the pair', async () => {
    const s = services()
    expect(await withVault({ ...fullEnv, BASE_MAINNET_RPC_FALLBACK: FALLBACK_URL }, s)).toEqual({ ok: true })
    expect(s.calls).toContain('mainnet chain id first')
    expect(s.calls).toContain('mainnet chain id fallback')
    expect(s.calls).toContain(`mainnet simulate nextGiftId ${mainnetVault.vault} with fallback`)
    // Without one, nothing is asked of a second endpoint.
    const alone = services()
    await withVault(fullEnv, alone)
    expect(alone.calls).not.toContain('mainnet chain id fallback')
  })

  it('stops on a fallback endpoint that is another chain, or that is not an https address', async () => {
    const wrong = services({ fallbackChainId: 84532 })
    expect(await problemsWithVault({ ...fullEnv, BASE_MAINNET_RPC_FALLBACK: FALLBACK_URL }, wrong)).toEqual(['BASE_MAINNET_RPC_FALLBACK reports chain id 84532, expected 8453.'])
    expect(await problemsWithVault({ ...fullEnv, BASE_MAINNET_RPC_FALLBACK: 'http://plain.example' })).toContain('Environment variables malformed BASE_MAINNET_RPC_FALLBACK.')
  })

  it('asks for the mainnet keys only once there is a vault', async () => {
    expect(await check(goodEnv)).toEqual({ ok: true })
    const problems = await problemsWithVault(goodEnv)
    expect(problems).toEqual(['Environment variables missing BASE_MAINNET_APPROVER_KEY, BASE_MAINNET_RELAYER_KEY.'])
  })

  it('does not read the vault with keys that did not load', async () => {
    const s = services()
    await problemsWithVault({ ...fullEnv, BASE_MAINNET_RELAYER_KEY: '0x1234' }, s)
    expect(s.calls.some((call) => call.startsWith('mainnet approver') || call.startsWith('mainnet owner'))).toBe(false)
  })

  it('refuses one key doing two jobs, on mainnet or across the two networks', async () => {
    expect(await problemsWithVault({ ...fullEnv, BASE_MAINNET_RELAYER_KEY: mainnetApproverKey })).toContain(
      'BASE_MAINNET_APPROVER_KEY and BASE_MAINNET_RELAYER_KEY must be different keys.',
    )
    expect(await problemsWithVault({ ...fullEnv, BASE_MAINNET_APPROVER_KEY: approverKey })).toContain(
      'SEPOLIA_APPROVER_KEY and BASE_MAINNET_APPROVER_KEY must be different keys.',
    )
    expect(await problemsWithVault({ ...fullEnv, BASE_MAINNET_RELAYER_KEY: hashKey })).toContain(
      'IDENTITY_HASH_KEY and BASE_MAINNET_RELAYER_KEY must be different keys.',
    )
  })

  it('stops when the vault names another approver, or is owned by a key the server holds', async () => {
    const stranger = getAddress('0x000000000000000000000000000000000000dEaD')
    expect(await problemsWithVault(fullEnv, services({ mainnetApprover: stranger }))).toEqual([
      `The Base mainnet vault's approver ${stranger} is not BASE_MAINNET_APPROVER_KEY (${mainnetApprover}).`,
    ])
    for (const held of [mainnetApprover, mainnetRelayer]) {
      expect(await problemsWithVault(fullEnv, services({ mainnetOwner: held }))).toEqual([`The Base mainnet vault's owner ${held} is a key this server holds.`])
    }
  })

  it('stops when the relayer key is not the relayer the deploy named', async () => {
    const otherKey = `0x${'b7'.repeat(32)}` as const
    const problems = await problemsWithVault({ ...fullEnv, BASE_MAINNET_RELAYER_KEY: otherKey })
    expect(problems).toEqual([
      `BASE_MAINNET_RELAYER_KEY (${privateKeyToAccount(otherKey).address}) is not the relayer the mainnet deploy named (${mainnetRelayer}).`,
    ])
  })

  it('stops, without printing the RPC address, when the vault cannot be read or answers with something else', async () => {
    expect(await problemsWithVault(fullEnv, services({ mainnetVaultReads: 'throw' }))).toEqual(['BASE_MAINNET_RPC did not answer for the vault.'])
    expect(await problemsWithVault(fullEnv, services({ mainnetVaultReads: 'absent' }))).toEqual(['The Base mainnet vault could not be read.'])
    expect(await problemsWithVault(fullEnv, services({ mainnetApprover: 'not an address' }))).toEqual([
      'The Base mainnet vault did not answer approver and owner with addresses.',
    ])
  })

  it('never puts a key in a problem', async () => {
    const problems = await problemsWithVault({ ...fullEnv, BASE_MAINNET_RELAYER_KEY: mainnetApproverKey }, services({ mainnetOwner: mainnetApprover }))
    const text = problems.join(' ')
    for (const secret of [mainnetApproverKey, mainnetRelayerKey, approverKey, relayerKey, hashKey]) expect(text).not.toContain(secret.slice(2))
  })
})
