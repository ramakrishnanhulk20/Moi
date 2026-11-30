// Not covered here: a real BSC node, the real store and Next.js. The boot runs against fake clients and a fake
// store that answer only what the start-up checks ask, so this proves the order of the checks and what refuses a
// boot, not that the real settings pass; scratchpad/s12a/bnb/boot-live.mjs builds the deps against BSC mainnet and
// the real store. The first vault's relayer getting the private RPC is proven in chains/bnb/core/test/server.test.ts.
import { getAddress, keccak256, toHex, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it, vi } from 'vitest'
import { baseSharedServices } from '@moi/base/escrow/shared'
import type { Limiters } from '@moi/base/ratelimit'
import type { Store, StoreRedis } from '@moi/base/store'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { buildBnbDeps, type BnbBootParts } from '../src/server/escrow/bnbDeps.ts'
import { EscrowBootError } from '../src/server/escrow/frame.ts'
import type { EscrowServices } from '../src/server/escrow/services.ts'

vi.mock('server-only', () => ({}))

const RECORD = loadBnbEscrowRecord()
const OWNER = getAddress('0x96E854aBDdc5C618ca843956d1303017b586aB75')
const approverKey = generatePrivateKey()
const APPROVER = privateKeyToAccount(approverKey).address
const relayerKey = generatePrivateKey()
const identityKey = keccak256(toHex('bnb deps test identity key'))

const ENV: Record<string, string> = {
  OC_API_KEY: 'test-api-key-123456',
  OC_SECRET_KEY: 'test-secret-abcdef',
  RELAYER_PRIVATE_KEY: relayerKey,
  MOI_VAULT_ADDRESS: '0x5fbdb2315678afecb367f032d93f642f64180aa3',
  UPSTASH_REDIS_REST_URL: 'https://eu1-fake-store.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'fake-upstash-token-0001',
  BASE_MAINNET_RPC: 'https://mainnet.base.org',
  BNB_PRIVATE_RPC: 'https://rpc.48.club',
  BNB_VAULT_APPROVER_KEY: approverKey,
  BNB_VAULT_APPROVER: APPROVER,
}

function fakeServices(): { services: EscrowServices; evals: string[] } {
  const evals: string[] = []
  const redis = {
    get: async () => null,
    set: async () => 'OK',
    eval: async (script: string) => {
      evals.push(script)
      if (script.includes("redis.call('PING')")) return 'PONG'
      throw new Error('This fake store answers only a ping.')
    },
  }
  const store: Store = { redis: redis as unknown as StoreRedis, prefix: 'moi:test:' }
  const pass = { limit: async () => ({ success: true, limit: 1, remaining: 1, reset: 0, pending: Promise.resolve() }) }
  const limiters = { client: pass, clientAggregate: pass, clientIpv4Aggregate: pass, identity: pass, gift: pass, send: pass } as unknown as Limiters
  const shared = baseSharedServices({ privy: { verifyIdentityToken: () => Promise.reject(new Error('no sign-in here')) }, limiters, identityHashKey: identityKey })
  return { services: { store, limiters, shared, identityHashKey: identityKey, serverClock: () => 1_796_019_600n }, evals }
}

// A BSC node that names `onChainApprover` as the vault's approver and records every request made of it.
function fakeNodes(onChainApprover: Address) {
  const calls: string[] = []
  const client = {
    chain: { id: 56 },
    getChainId: async () => {
      calls.push('getChainId')
      return 56
    },
    readContract: async ({ functionName }: { functionName: string }) => {
      calls.push(functionName)
      if (functionName === 'approver') return onChainApprover
      if (functionName === 'owner') return OWNER
      throw new Error(`unexpected ${functionName}`)
    },
  }
  const history = { chain: { id: 56 }, getChainId: async () => 56 }
  const parts = { client, history, logs: history, feedClient: {} } as unknown as BnbBootParts
  return { parts, calls }
}

async function bootError(env: Record<string, string>, parts: BnbBootParts): Promise<EscrowBootError> {
  try {
    await buildBnbDeps(env, parts)
  } catch (error) {
    if (error instanceof EscrowBootError) return error
    throw error
  }
  throw new Error('The boot did not refuse.')
}

describe('the BNB version 3 deps', () => {
  it('boot refuses when the approver key does not match the vault', async () => {
    const { services } = fakeServices()
    const vaultSaysOther = await bootError(ENV, { ...fakeNodes(RECORD.approver).parts, services })
    expect(vaultSaysOther.problems).toContain("The BNB Chain vault's approver() is not the key in BNB_VAULT_APPROVER_KEY.")
    expect(vaultSaysOther.problems).toContain(`BNB_VAULT_APPROVER is not the approver ${RECORD.file} names.`)
    // Even with the vault naming this very key, the deploy record names another approver, so it still refuses.
    const recordSaysOther = await bootError(ENV, { ...fakeNodes(APPROVER).parts, services })
    expect(recordSaysOther.problems).toContain(`BNB_VAULT_APPROVER is not the approver ${RECORD.file} names.`)
    const text = [...vaultSaysOther.problems, ...recordSaysOther.problems, vaultSaysOther.message].join('\n').toLowerCase()
    for (const secret of [approverKey, relayerKey, identityKey]) expect(text).not.toContain(secret.slice(2, 22).toLowerCase())
  })

  it('boot refuses with no private RPC set', async () => {
    const { services, evals } = fakeServices()
    const { parts, calls } = fakeNodes(APPROVER)
    const { BNB_PRIVATE_RPC: _, ...withoutPrivate } = ENV
    for (const env of [withoutPrivate, { ...withoutPrivate, BNB_PRIVATE_RPC: '' }]) {
      const missing = await bootError(env, { ...parts, services })
      expect(missing.problems).toEqual(['BNB_PRIVATE_RPC is missing, and a BNB purchase is sent only through the private RPC.'])
    }
    const plain = await bootError({ ...ENV, BNB_PRIVATE_RPC: 'http://rpc.48.club' }, { ...parts, services })
    expect(plain.problems).toEqual(['BNB_PRIVATE_RPC must use https.'])
    // Refused on the settings alone: no node and no store was asked anything.
    expect(calls).toEqual([])
    expect(evals).toEqual([])
  })
})
