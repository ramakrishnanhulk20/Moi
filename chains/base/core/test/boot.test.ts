// Not covered here: the live services. Fakes stand in for Privy, the store and both RPCs, so this file proves
// which settings and answers stop the server and that every problem is named without a secret, not that the
// real services answer; prove-gate runs bootCheck against all of them.
import { getAddress, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BOOT_CHECK_TIMEOUT_MS, bootCheck, type BootConnectors } from '../src/boot.ts'
import { loadSepoliaDeployment } from '../src/deployment.ts'

const approverKey = `0x${'33'.repeat(32)}` as const
const relayerKey = `0x${'66'.repeat(32)}` as const
const hashKey = `0x${'5e'.repeat(32)}` as const
const approver = privateKeyToAccount(approverKey).address
const relayer = privateKeyToAccount(relayerKey).address
const owner = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')
const { vault } = loadSepoliaDeployment()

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
    mainnet: () => ({ getChainId: async () => s.mainnetChainId }),
  }
}

const check = (env: Record<string, string | undefined>, s = services()) => bootCheck(env, connectors(s))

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
      ['privy keys a1a1a1a1a1a1a1a1a1a1a1a1b', 'ping', `sepolia approver ${vault}`, `sepolia owner ${vault}`].sort(),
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
