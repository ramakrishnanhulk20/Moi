// Not covered here: the live chain. A fake client answers the balance read, so this file proves which gate
// tokens are trusted on which chain, the raw-unit comparison at its boundary and the block the read uses, not
// what any wallet holds. prove-gate-reads runs a holders-only drop on Base Sepolia. The deployment record's
// tests live here because the gate list is its first user inside the server.
import { readFileSync } from 'node:fs'
import { getAddress, zeroAddress, type Address } from 'viem'
import { describe, expect, it } from 'vitest'
import type { ChainReader } from '../src/chain.ts'
import { loadSepoliaDeployment, parseSepoliaDeployment, sepoliaRecordPath } from '../src/deployment.ts'
import { GATE_TOKENS, gateDecision, isGateToken, SEPOLIA_TEST_TOKENS } from '../src/gateTokens.ts'
import { LAUNCH_STOCKS } from '../src/stocks.ts'

const MAINNET = 8453
const SEPOLIA = 84532
const BLOCK = 4_242n
const recipient = getAddress('0x000000000000000000000000000000000000beef')
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const SHA256_PRECOMPILE: Address = '0x0000000000000000000000000000000000000002'
const record = JSON.parse(readFileSync(sepoliaRecordPath, 'utf8')) as {
  vault: string
  tokenMOISTc: string
  tokenMOISTBc: string
  deployBlock: number
}
const moistbc = getAddress(record.tokenMOISTBc)
const nvda = LAUNCH_STOCKS.find((s) => s.ticker === 'NVDA')?.token as Address

type GateWorld = {
  chainId: number
  balance: bigint
  fail?: boolean
  reads: Array<{ address: string; functionName: string; args: readonly unknown[]; blockNumber?: bigint }>
}

function gateClient(w: GateWorld): ChainReader {
  return {
    chain: { id: w.chainId },
    getChainId: async () => w.chainId,
    readContract: (async (args: GateWorld['reads'][number]) => {
      w.reads.push(args)
      if (w.fail === true) throw new Error('HTTP request failed. Status: 429')
      return w.balance
    }) as unknown as ChainReader['readContract'],
  }
}

const world = (overrides: Partial<GateWorld> = {}): GateWorld => ({ chainId: SEPOLIA, balance: 1n, reads: [], ...overrides })
const gate = (w: GateWorld, gateToken: Address, gateMin = 1n, chainId = SEPOLIA) =>
  gateDecision(gateClient(w), chainId, { gateToken, gateMin }, recipient, BLOCK)

describe('loadSepoliaDeployment', () => {
  it('reads the vault, both test tokens and the deploy block from the record on disk, frozen', () => {
    const deployment = loadSepoliaDeployment()
    expect(deployment).toEqual({
      chainId: SEPOLIA,
      vault: getAddress(record.vault),
      moistc: getAddress(record.tokenMOISTc),
      moistbc,
      deployBlock: BigInt(record.deployBlock),
    })
    expect(Object.isFrozen(deployment)).toBe(true)
  })

  it.each([
    ['another chain', { chainId: 8453 }],
    ['a vault with a bad checksum', { vault: record.vault.replace('B4Ef', 'b4Ef') }],
    ['no MOISTBc address', { tokenMOISTBc: undefined }],
    ['a deploy block of zero', { deployBlock: 0 }],
    ['a fractional deploy block', { deployBlock: 1.5 }],
    ['a deploy block written as text', { deployBlock: String(record.deployBlock) }],
  ])('refuses a record with %s', (_, change) => {
    expect(() => parseSepoliaDeployment({ ...record, chainId: SEPOLIA, ...change })).toThrow('is not a Base Sepolia')
  })
})

describe('GATE_TOKENS', () => {
  it('lists the ten launch stocks on Base mainnet', () => {
    expect(GATE_TOKENS[MAINNET]).toEqual(LAUNCH_STOCKS.map((s) => s.token))
    expect(GATE_TOKENS[MAINNET]).toHaveLength(10)
  })

  it('lists MOISTc and MOISTBc on Base Sepolia, as the deployment record names them', () => {
    expect(GATE_TOKENS[SEPOLIA]).toEqual([getAddress(record.tokenMOISTc), moistbc])
    expect(SEPOLIA_TEST_TOKENS).toEqual({ moistc: getAddress(record.tokenMOISTc), moistbc })
  })

  it('lists no other chain', () => {
    expect(Object.keys(GATE_TOKENS)).toEqual([String(MAINNET), String(SEPOLIA)])
  })
})

describe('isGateToken', () => {
  it('matches by address in any letter case, only on its own chain', () => {
    expect(isGateToken(SEPOLIA, moistbc.toLowerCase())).toBe(true)
    expect(isGateToken(MAINNET, nvda)).toBe(true)
    expect(isGateToken(MAINNET, moistbc)).toBe(false)
    expect(isGateToken(SEPOLIA, nvda)).toBe(false)
  })

  it('trusts nothing on a chain with no list', () => {
    expect(isGateToken(1, nvda)).toBe(false)
    expect(isGateToken(Number.NaN, nvda)).toBe(false)
  })

  it('refuses text that is not an address, including a mixed-case address with a bad checksum', () => {
    expect(isGateToken(SEPOLIA, 'MOISTBc')).toBe(false)
    expect(isGateToken(SEPOLIA, moistbc.replace('Bc', 'bC'))).toBe(false)
  })
})

describe('gateDecision', () => {
  it('no_gate: a gift with no gate reads nothing', async () => {
    const w = world()
    expect(await gate(w, zeroAddress, 0n)).toBe('no_gate')
    expect(w.reads).toEqual([])
  })

  it("holder: balanceOf(recipient) on the gate token at the given block equals gateMin", async () => {
    const w = world({ balance: 100_000_000n })
    expect(await gate(w, moistbc, 100_000_000n)).toBe('holder')
    expect(w.reads).toHaveLength(1)
    expect(w.reads[0]).toMatchObject({ address: moistbc, functionName: 'balanceOf', args: [recipient], blockNumber: BLOCK })
  })

  it('not_a_holder: one raw unit below gateMin, or nothing held', async () => {
    expect(await gate(world({ balance: 99_999_999n }), moistbc, 100_000_000n)).toBe('not_a_holder')
    expect(await gate(world({ balance: 0n }), moistbc, 1n)).toBe('not_a_holder')
  })

  it.each([
    ['the vault itself', vault],
    ['the SHA-256 precompile, which answers every account with a non-zero word', SHA256_PRECOMPILE],
    ['a mainnet stock token named on Base Sepolia', nvda],
  ])('gate_token_not_listed: %s, and the gate is never called', async (_, gateToken) => {
    const w = world({ balance: 10n ** 30n })
    expect(await gate(w, gateToken)).toBe('gate_token_not_listed')
    expect(w.reads).toEqual([])
  })

  it('gate_token_not_listed: a listed Sepolia token on a chain with no list', async () => {
    expect(await gate(world({ chainId: 1 }), moistbc, 1n, 1)).toBe('gate_token_not_listed')
  })

  it('upstream_error: the balance read fails', async () => {
    expect(await gate(world({ fail: true }), moistbc)).toBe('upstream_error')
  })

  it("upstream_error: the RPC is on another chain than the list asked for", async () => {
    expect(await gate(world({ chainId: MAINNET }), moistbc, 1n, SEPOLIA)).toBe('upstream_error')
  })
})
