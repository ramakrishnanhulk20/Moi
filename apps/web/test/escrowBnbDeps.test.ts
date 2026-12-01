// Not covered here: a real BSC node, the real store and Next.js. The boot runs against fake clients and a fake
// store that answer only what the start-up checks ask, so this proves the order of the checks and what refuses a
// boot, not that the real settings pass; a separate live check, not part of this suite, builds the deps against
// BSC mainnet and the real store. The first vault's relayer getting the private RPC is proven in
// chains/bnb/core/test/server.test.ts.
import { getAddress, keccak256, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { baseSharedServices } from '@moi/base/escrow/shared'
import type { Limiters } from '@moi/base/ratelimit'
import type { Store, StoreRedis } from '@moi/base/store'
import { loadBnbEscrowRecord } from '@moi/escrow/records'
import { parseServerEnv } from '@moi/bnb/env'
import { handleBnbBuyChallenge, handleBnbBuyQuote, handleBnbBuyRelay } from '../src/server/escrow/bnbBuy.ts'
import {
  BNB_DEPLOY_RECEIPT_LOGS,
  BNB_NODE_PROOF_BLOCKS,
  buildBnbBuyDeps,
  buildBnbDeps,
  buildBnbExitDeps,
  DEFAULT_BNB_RELAYER_MAX_GAS_PRICE_WEI,
  type BnbBootParts,
  type BnbExitDeps,
} from '../src/server/escrow/bnbDeps.ts'
import { bnbBuyPrice, bnbPriceDeps } from '../src/server/escrow/bnbPrice.ts'
import { EscrowBootError, escrowReply, type Handled } from '../src/server/escrow/frame.ts'
import type { EscrowServices } from '../src/server/escrow/services.ts'

vi.mock('server-only', () => ({}))

afterEach(() => {
  vi.restoreAllMocks()
})

const RECORD = loadBnbEscrowRecord()
const OWNER = getAddress('0x96E854aBDdc5C618ca843956d1303017b586aB75')
const approverKey = generatePrivateKey()
const APPROVER = privateKeyToAccount(approverKey).address
const relayerKey = generatePrivateKey()
const identityKey = keccak256(toHex('bnb deps test identity key'))
// The deploy record with this test's approver, so the approver check passes and the node checks decide.
const AGREED = Object.freeze({ ...RECORD, approver: APPROVER })
const HISTORY_URL = 'https://bsc-history.example/v1/history-node-key-0001'
const LOGS_URL = 'https://bsc-logs.example/v1/logs-node-key-0002'

const ENV: Record<string, string> = {
  OC_API_KEY: 'test-api-key-123456',
  OC_SECRET_KEY: 'test-secret-abcdef',
  RELAYER_PRIVATE_KEY: relayerKey,
  MOI_VAULT_ADDRESS: '0x5fbdb2315678afecb367f032d93f642f64180aa3',
  UPSTASH_REDIS_REST_URL: 'https://eu1-fake-store.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'fake-upstash-token-0001',
  BASE_MAINNET_RPC: 'https://mainnet.base.org',
  BNB_PRIVATE_RPC: 'https://rpc.48.club',
  BNB_HISTORY_RPC: HISTORY_URL,
  BNB_LOGS_RPC: LOGS_URL,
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

type NodeAnswers = Partial<{ chainId: number; logs: readonly unknown[]; counter: bigint; down: boolean }>

const deployLog = (index: number, over: Record<string, unknown> = {}) => ({
  address: RECORD.address.toLowerCase(),
  transactionHash: RECORD.deployTx,
  blockNumber: toHex(RECORD.block),
  logIndex: toHex(index),
  removed: false,
  ...over,
})
const DEPLOY_LOGS = Array.from({ length: BNB_DEPLOY_RECEIPT_LOGS }, (_, index) => deployLog(index))

// A history or logs node that answers the start-up proof honestly unless told otherwise, recording each read.
function proofNode(asked: string[], name: string, over: NodeAnswers = {}) {
  return {
    chain: { id: 56 },
    getChainId: async () => {
      asked.push(`${name} getChainId`)
      if (over.down === true) throw new Error(`${name} down`)
      return over.chainId ?? 56
    },
    readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber: bigint }) => {
      asked.push(`${name} ${functionName} at ${blockNumber}`)
      return over.counter ?? 1n
    },
    request: async ({ method, params }: { method: string; params: [{ address: Address; fromBlock: Hex; toBlock: Hex }] }) => {
      const [filter] = params
      asked.push(`${name} ${method} ${BigInt(filter.fromBlock)} to ${BigInt(filter.toBlock)}`)
      return over.logs ?? DEPLOY_LOGS
    },
  }
}

// A BSC node that names `onChainApprover` as the vault's approver, and history and logs nodes, each recording every
// request made of it.
function fakeNodes(onChainApprover: Address, over: Partial<{ history: NodeAnswers; logs: NodeAnswers }> = {}) {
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
    sendRawTransaction: async () => {
      throw new Error('A boot never sends.')
    },
  }
  const history = proofNode(calls, 'history', over.history)
  const logs = proofNode(calls, 'logs', over.logs)
  const parts = { client, history, logs, feedClient: {} } as unknown as BnbBootParts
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

const leaks = (error: EscrowBootError, values: readonly string[]) => {
  const text = [...error.problems, error.message].join('\n').toLowerCase()
  return values.some((value) => text.includes(value.toLowerCase().replace(/^0x/, '').slice(0, 20)))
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
    for (const error of [vaultSaysOther, recordSaysOther]) expect(leaks(error, [approverKey, relayerKey, identityKey])).toBe(false)
  })

  it('boot refuses with no private RPC set', async () => {
    const { services, evals } = fakeServices()
    const { parts, calls } = fakeNodes(APPROVER)
    const exit = await buildBnbExitDeps(ENV, { ...parts, services, record: AGREED })
    calls.length = 0
    evals.length = 0
    const buyError = (env: Record<string, string>, on: BnbExitDeps = exit): EscrowBootError => {
      try {
        buildBnbBuyDeps(on, env, parts)
      } catch (error) {
        if (error instanceof EscrowBootError) return error
        throw error
      }
      throw new Error('The purchase part did not refuse.')
    }
    const { BNB_PRIVATE_RPC: _, ...withoutPrivate } = ENV
    for (const env of [withoutPrivate, { ...withoutPrivate, BNB_PRIVATE_RPC: '' }]) {
      expect(buyError(env).problems).toEqual(['BNB_PRIVATE_RPC is missing, and a BNB purchase is sent only through the private RPC.'])
    }
    expect(buyError({ ...ENV, BNB_PRIVATE_RPC: 'http://rpc.48.club' }).problems).toEqual(['BNB_PRIVATE_RPC must use https.'])
    // Refused on the settings alone: no node and no store was asked anything.
    expect(calls).toEqual([])
    expect(evals).toEqual([])
    // A relayer built without the private RPC never takes purchases, whatever the settings say now.
    const exitWithout = await buildBnbExitDeps(withoutPrivate, { ...parts, services, record: AGREED })
    expect(exitWithout.relaysPurchases).toBe(false)
    expect(buyError(ENV, exitWithout).problems).toEqual(['BNB_PRIVATE_RPC is not the setting the relayer was built with.'])
    expect(exit.relaysPurchases).toBe(true)
    expect(buildBnbBuyDeps(exit, ENV, parts).relayer).toBe(exit.relayer)
  })

  it('a BNB claim builds without purchase settings', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { services } = fakeServices()
    const { parts } = fakeNodes(APPROVER)
    // Nothing a purchase needs: no Binance keys, no private RPC, no Base feed node, and no first-vault address either.
    const { OC_API_KEY: _a, OC_SECRET_KEY: _b, BNB_PRIVATE_RPC: _c, BASE_MAINNET_RPC: _d, MOI_VAULT_ADDRESS: _e, ...exitsOnly } = ENV
    const { feedClient: _f, ...withoutFeed } = parts
    const deps = await buildBnbDeps(exitsOnly, { ...withoutFeed, services, record: AGREED })
    expect(deps.gate.adapters).toEqual([deps.adapter])
    expect(deps.decline.adapters).toEqual([deps.adapter])
    expect(deps.challenge.adapters).toEqual([deps.adapter])
    expect(deps.keeper).toMatchObject({ vault: RECORD.address, relayer: deps.relayer, history: parts.history, logs: parts.logs })
    expect(deps.relaysPurchases).toBe(false)
    expect(deps.buy).toBeNull()
    // The purchase part's problems are logged once, by setting name only.
    const lines = logged.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>)
    const failed = lines.filter((line) => line.event === 'escrow_deps_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ route: 'bnb-buy' })
    const problems = (failed[0]?.problems as string[]).join(' ')
    for (const name of ['OC_API_KEY', 'OC_SECRET_KEY', 'BNB_PRIVATE_RPC', 'BASE_MAINNET_RPC']) expect(problems).toContain(name)
    expect(JSON.stringify(lines)).not.toContain(relayerKey.slice(2, 22))

    // Every purchase route answers as for deps not built, and the price route too.
    const context = { request: new Request('https://moigift.site/api/bnb/buy-quote', { method: 'POST' }), meta: { headers: new Headers(), clientIp: '203.0.113.7' } }
    const replies: Handled[] = [
      await handleBnbBuyChallenge(deps.buy, {}, context),
      await handleBnbBuyQuote(deps.buy, {}, context),
      await handleBnbBuyRelay(deps.buy, {}, context),
      await bnbBuyPrice(bnbPriceDeps(deps), {}, context),
    ]
    for (const handled of replies) {
      const response = escrowReply(handled)
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ kind: 'refused', code: 'unavailable' })
    }

    // The exits' own gas ceiling default is the one the BNB server settings give.
    expect(parseServerEnv(ENV).MOI_RELAYER_MAX_GAS_PRICE_WEI).toBe(DEFAULT_BNB_RELAYER_MAX_GAS_PRICE_WEI)
    // A relayer key the exits cannot use still stops them, by name.
    const badKey = await bootError({ ...exitsOnly, RELAYER_PRIVATE_KEY: `0x${'0'.repeat(64)}` }, { ...withoutFeed, services, record: AGREED })
    expect(badKey.problems).toEqual(['RELAYER_PRIVATE_KEY is malformed.'])
  })

  it('BNB boot refuses without BNB_HISTORY_RPC', async () => {
    const { services, evals } = fakeServices()
    const { parts, calls } = fakeNodes(APPROVER)
    const { BNB_HISTORY_RPC: _, ...withoutHistory } = ENV
    for (const env of [withoutHistory, { ...withoutHistory, BNB_HISTORY_RPC: '' }]) {
      const missing = await bootError(env, { ...parts, services, record: AGREED })
      expect(missing.problems).toEqual(["BNB_HISTORY_RPC is missing, and each gift's value and the purchase alarm's gift counter are read from it."])
    }
    const { BNB_LOGS_RPC: __, ...withoutLogs } = ENV
    const noLogs = await bootError(withoutLogs, { ...parts, services, record: AGREED })
    expect(noLogs.problems).toEqual(["BNB_LOGS_RPC is missing, and the purchase alarm reads the vault's events from it."])
    // A node named over plain http is refused by name, and its address, key and all, is never repeated.
    const plain = await bootError({ ...ENV, BNB_HISTORY_RPC: 'http://bsc-history.example/v1/history-node-key-0001' }, { ...parts, services, record: AGREED })
    expect(plain.problems).toEqual(['BNB_HISTORY_RPC must be an https URL.'])
    expect(leaks(plain, ['history-node-key-0001', 'bsc-history.example'])).toBe(false)
    // There is no public node to fall back to: refused on the settings alone, before any node or the store is asked.
    expect(calls).toEqual([])
    expect(evals).toEqual([])
  })

  it('BNB boot refuses a history node whose getLogs drops the deploy logs', async () => {
    const { services } = fakeServices()
    const window = `${RECORD.block} to ${RECORD.block + BNB_NODE_PROOF_BLOCKS - 1n}`
    const historyLogs = `The BNB_HISTORY_RPC node did not answer eth_getLogs over the vault's first 5000 blocks with its deploy transaction's 11 logs.`
    const cases: Array<[string, NodeAnswers]> = [
      ['an empty list, as a node that no longer serves those blocks gives', { logs: [] }],
      ['one log short', { logs: DEPLOY_LOGS.slice(1) }],
      ['a log from another transaction', { logs: [...DEPLOY_LOGS.slice(1), deployLog(0, { transactionHash: keccak256(toHex('another tx')) })] }],
      ['a log from another contract', { logs: [...DEPLOY_LOGS.slice(1), deployLog(0, { address: OWNER.toLowerCase() })] }],
      ['a removed log', { logs: [...DEPLOY_LOGS.slice(1), deployLog(0, { removed: true })] }],
      ['an answer that is not a list', { logs: { result: [] } as unknown as readonly unknown[] }],
    ]
    for (const [what, history] of cases) {
      const refused = await bootError(ENV, { ...fakeNodes(APPROVER, { history }).parts, services, record: AGREED })
      expect(refused.problems, what).toEqual([historyLogs])
    }

    // The history node must keep old state too: the counter at the deploy block is 1, never an answer for today.
    const forgetful = await bootError(ENV, { ...fakeNodes(APPROVER, { history: { counter: 7n } }).parts, services, record: AGREED })
    expect(forgetful.problems).toEqual([`The BNB_HISTORY_RPC node did not answer nextGiftId 1 at the vault's deploy block, so it does not keep old state.`])
    // The logs node is held to the same deploy logs, and each node to BNB Chain.
    const thinLogs = await bootError(ENV, { ...fakeNodes(APPROVER, { logs: { logs: [] } }).parts, services, record: AGREED })
    expect(thinLogs.problems).toEqual([`The BNB_LOGS_RPC node did not answer eth_getLogs over the vault's first 5000 blocks with its deploy transaction's 11 logs.`])
    const elsewhere = await bootError(ENV, { ...fakeNodes(APPROVER, { history: { chainId: 1 }, logs: { down: true } }).parts, services, record: AGREED })
    expect(elsewhere.problems).toEqual(['The BNB_HISTORY_RPC node did not answer for BNB Chain (56).', 'The BNB_LOGS_RPC node did not answer for BNB Chain (56).'])

    // Honest nodes pass, and the proof asked exactly the deploy window and the counter at the deploy block.
    const { parts, calls } = fakeNodes(APPROVER)
    const deps = await buildBnbDeps(ENV, { ...parts, services, record: AGREED })
    expect(deps.vault).toBe(RECORD.address)
    expect(deps.buy?.relayer).toBe(deps.relayer)
    expect(calls).toEqual(
      expect.arrayContaining([`history eth_getLogs ${window}`, `history nextGiftId at ${RECORD.block}`, `logs eth_getLogs ${window}`]),
    )
    expect(calls).not.toContain(`logs nextGiftId at ${RECORD.block}`)
  })
})
