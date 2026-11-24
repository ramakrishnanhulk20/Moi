// Not covered here: whether a vault is really at the address a record names, or deployed the way the record
// says. The deploy script's own checks and the start-up check read that from the chain. These tests prove how
// the Base mainnet record is read (a half-written record must never pass for "not deployed") and how the
// mainnet keys and limits are loaded.
import { readFileSync } from 'node:fs'
import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import { loadMainnetDeployment, mainnetRecordPath, parseMainnetDeployment } from '../src/deployment.ts'
import { DEFAULT_MAINNET_RELAYER_DAILY_CAP_WEI, DEFAULT_RELAYER_MAX_FEE_PER_GAS_WEI, loadMainnetChainEnv } from '../src/env.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'

const VAULT = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const APPROVER = '0x002b40Dc8fea3A2B0c70fc5F630F86a4485A3BF7'
const RELAYER = '0x4D7AF0d9cf25145b6176E3FB00CBd838aC09D14B'
const tokens = LAUNCH_STOCKS.map((stock) => stock.token)
const deployed = { network: 'base', chainId: 8453, deployed: true, vault: VAULT, approver: APPROVER, relayer: RELAYER, deployBlock: 40_000_000, tokens }

describe('parseMainnetDeployment', () => {
  it('reads a record that says the vault is not deployed as no deployment', () => {
    expect(parseMainnetDeployment({ network: 'base', chainId: 8453, deployed: false })).toBeNull()
  })

  it('reads a whole record: checksummed addresses, the block as a bigint, the tokens in order', () => {
    const lower = { ...deployed, vault: VAULT.toLowerCase(), tokens: tokens.map((token) => token.toLowerCase()) }
    expect(parseMainnetDeployment(lower)).toEqual({ chainId: 8453, vault: VAULT, approver: APPROVER, relayer: RELAYER, deployBlock: 40_000_000n, tokens })
  })

  it.each([
    ['a record for another chain', { ...deployed, chainId: 84532 }],
    ['a deployed record with no vault', { ...deployed, vault: undefined }],
    ['a deployed record with no relayer', { ...deployed, relayer: undefined }],
    ['a vault address with a bad checksum', { ...deployed, vault: `${VAULT.slice(0, -1)}A` }],
    ['a deploy block of zero', { ...deployed, deployBlock: 0 }],
    ['a deploy block that is not a whole number', { ...deployed, deployBlock: 1.5 }],
    ['an empty token list', { ...deployed, tokens: [] }],
    ['a token that is not an address', { ...deployed, tokens: [...tokens.slice(1), 'NVDA'] }],
    ['a record that does not say whether it is deployed', { network: 'base', chainId: 8453 }],
    ['deployed written as a word', { ...deployed, deployed: 'true' }],
    ['nothing', null],
  ])('throws for %s, and never reads it as "not deployed"', (_, record) => {
    expect(() => parseMainnetDeployment(record)).toThrow('is not a Base mainnet (8453) vault record')
  })

  it('reads the record in the repository, whichever state it is in', () => {
    const onDisk = JSON.parse(readFileSync(mainnetRecordPath, 'utf8')) as { deployed: boolean }
    const loaded = loadMainnetDeployment()
    if (!onDisk.deployed) {
      expect(loaded).toBeNull()
      return
    }
    // The vault was deployed listing the launch stocks, the same ones the server prices and buys.
    expect(loaded?.tokens).toEqual(tokens.map((token) => getAddress(token)))
    expect(loaded?.deployBlock).toBeGreaterThan(0n)
  })
})

describe('loadMainnetChainEnv', () => {
  const approverKey = `0x${'a3'.repeat(32)}`
  const relayerKey = `0x${'a6'.repeat(32)}`

  it('loads the two keys and gives both limits their defaults', () => {
    expect(loadMainnetChainEnv({ BASE_MAINNET_APPROVER_KEY: approverKey, BASE_MAINNET_RELAYER_KEY: relayerKey })).toEqual({
      BASE_MAINNET_APPROVER_KEY: approverKey,
      BASE_MAINNET_RELAYER_KEY: relayerKey,
      BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI: DEFAULT_RELAYER_MAX_FEE_PER_GAS_WEI,
      BASE_MAINNET_RELAYER_DAILY_CAP_WEI: DEFAULT_MAINNET_RELAYER_DAILY_CAP_WEI,
    })
  })

  it('takes limits set in whole wei', () => {
    const env = loadMainnetChainEnv({
      BASE_MAINNET_APPROVER_KEY: approverKey,
      BASE_MAINNET_RELAYER_KEY: relayerKey,
      BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI: '100000000',
      BASE_MAINNET_RELAYER_DAILY_CAP_WEI: '1000000000000000',
    })
    expect(env.BASE_MAINNET_RELAYER_MAX_FEE_PER_GAS_WEI).toBe(100_000_000n)
    expect(env.BASE_MAINNET_RELAYER_DAILY_CAP_WEI).toBe(1_000_000_000_000_000n)
  })

  it('names what is missing and what is malformed, and never a value', () => {
    expect(() => loadMainnetChainEnv({})).toThrow('Environment variables missing BASE_MAINNET_APPROVER_KEY, BASE_MAINNET_RELAYER_KEY.')
    const bad = { BASE_MAINNET_APPROVER_KEY: approverKey.slice(0, 40), BASE_MAINNET_RELAYER_KEY: relayerKey, BASE_MAINNET_RELAYER_DAILY_CAP_WEI: '0.005' }
    let message = ''
    try {
      loadMainnetChainEnv(bad)
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toBe('Environment variables malformed BASE_MAINNET_APPROVER_KEY, BASE_MAINNET_RELAYER_DAILY_CAP_WEI.')
    expect(message).not.toContain(approverKey.slice(2, 40))
  })

  it('does not read the test network keys as mainnet keys', () => {
    expect(() => loadMainnetChainEnv({ SEPOLIA_APPROVER_KEY: approverKey, SEPOLIA_RELAYER_KEY: relayerKey })).toThrow('missing BASE_MAINNET_APPROVER_KEY')
  })
})
