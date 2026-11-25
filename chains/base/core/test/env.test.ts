// Not covered here: reading the project .env file from disk, which the scripts do before calling loadEnv,
// and whether the keys belong to the live approver and relayer (prove-core-sepolia checks that on chain).
import { describe, expect, it } from 'vitest'
import { DEFAULT_RELAYER_DAILY_CAP_WEI, DEFAULT_RELAYER_MAX_FEE_PER_GAS_WEI, loadEnv, loadMainnetReadEnv } from '../src/env.ts'

const approverKey = `0x${'1a'.repeat(32)}`
const relayerKey = `0x${'2b'.repeat(32)}`
const good = {
  BASE_SEPOLIA_RPC: 'https://sepolia.base.org',
  SEPOLIA_APPROVER_KEY: approverKey,
  SEPOLIA_RELAYER_KEY: relayerKey,
}

function messageOf(source: Record<string, string | undefined>): string {
  try {
    loadEnv(source)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('loadEnv accepted a bad environment')
}

describe('loadEnv', () => {
  it('returns the three values and the default relayer limits, frozen', () => {
    const env = loadEnv({ ...good, UNRELATED: 'x' })
    expect(env).toEqual({
      ...good,
      RELAYER_MAX_FEE_PER_GAS_WEI: 500_000_000n,
      RELAYER_DAILY_CAP_WEI: 10_000_000_000_000_000n,
    })
    expect(Object.isFrozen(env)).toBe(true)
  })

  it('names every missing variable in one error, empty counting as missing', () => {
    const message = messageOf({ SEPOLIA_RELAYER_KEY: '' })
    expect(message).toBe(
      'Environment variables missing BASE_SEPOLIA_RPC, SEPOLIA_APPROVER_KEY, SEPOLIA_RELAYER_KEY.',
    )
  })

  it('names malformed variables by name and never prints their values', () => {
    const shortKey = `0x${'3c'.repeat(31)}`
    const plainHttp = 'http://sepolia.base.org'
    const message = messageOf({ ...good, BASE_SEPOLIA_RPC: plainHttp, SEPOLIA_RELAYER_KEY: shortKey })
    expect(message).toBe('Environment variables malformed BASE_SEPOLIA_RPC, SEPOLIA_RELAYER_KEY.')
    expect(message).not.toContain(shortKey)
    expect(message).not.toContain(plainHttp)
    expect(message).not.toContain(approverKey)
  })

  it('reports missing and malformed together', () => {
    const message = messageOf({ BASE_SEPOLIA_RPC: 'not a url', SEPOLIA_APPROVER_KEY: `${approverKey}00` })
    expect(message).toBe(
      'Environment variables missing SEPOLIA_RELAYER_KEY; malformed BASE_SEPOLIA_RPC, SEPOLIA_APPROVER_KEY.',
    )
  })

  it('refuses a key without its 0x prefix', () => {
    expect(messageOf({ ...good, SEPOLIA_APPROVER_KEY: '1a'.repeat(32) })).toBe(
      'Environment variables malformed SEPOLIA_APPROVER_KEY.',
    )
  })

  it('reads both relayer limits in whole wei, an empty value meaning the default', () => {
    const env = loadEnv({ ...good, RELAYER_MAX_FEE_PER_GAS_WEI: '7000000', RELAYER_DAILY_CAP_WEI: '' })
    expect(env.RELAYER_MAX_FEE_PER_GAS_WEI).toBe(7_000_000n)
    expect(env.RELAYER_DAILY_CAP_WEI).toBe(DEFAULT_RELAYER_DAILY_CAP_WEI)
    expect(DEFAULT_RELAYER_MAX_FEE_PER_GAS_WEI).toBe(500_000_000n)
  })

  it.each(['0', '0.5', '5e8', ' 1', '-1', '0x10', '01', (2n ** 63n).toString()])(
    'refuses %j as a relayer limit, by name only',
    (value) => {
      expect(messageOf({ ...good, RELAYER_MAX_FEE_PER_GAS_WEI: value, RELAYER_DAILY_CAP_WEI: value })).toBe(
        'Environment variables malformed RELAYER_MAX_FEE_PER_GAS_WEI, RELAYER_DAILY_CAP_WEI.',
      )
    },
  )
})

describe('loadMainnetReadEnv and its fallback endpoint', () => {
  const RPC = 'https://mainnet.example-rpc.test/key-in-path'

  it('loads the endpoint alone, and treats a blank fallback as none', () => {
    expect(loadMainnetReadEnv({ BASE_MAINNET_RPC: RPC })).toEqual({ BASE_MAINNET_RPC: RPC })
    expect(loadMainnetReadEnv({ BASE_MAINNET_RPC: RPC, BASE_MAINNET_RPC_FALLBACK: '' })).toEqual({ BASE_MAINNET_RPC: RPC })
  })

  it('loads a fallback endpoint beside it', () => {
    const second = 'https://second.example-rpc.test/'
    expect(loadMainnetReadEnv({ BASE_MAINNET_RPC: RPC, BASE_MAINNET_RPC_FALLBACK: second })).toEqual({ BASE_MAINNET_RPC: RPC, BASE_MAINNET_RPC_FALLBACK: second })
  })

  it('names a fallback that is not an https address, and never prints either address', () => {
    let message = ''
    try {
      loadMainnetReadEnv({ BASE_MAINNET_RPC: RPC, BASE_MAINNET_RPC_FALLBACK: 'http://plain.example/secret' })
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toBe('Environment variables malformed BASE_MAINNET_RPC_FALLBACK.')
    expect(() => loadMainnetReadEnv({ BASE_MAINNET_RPC_FALLBACK: RPC })).toThrow('Environment variables missing BASE_MAINNET_RPC.')
  })
})
