// Not covered here: a real store and a real bStock's history of changes. A fake EIP-1193 node plays one bStock
// proxy, its beacon, its rule contracts and the vault; a map plays the store. So this proves what the watch
// compares, when it holds and what lifts a hold; a separate live run, not part of this suite, reads the live state
// of all nine bStocks.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  keccak256,
  numberToHex,
  pad,
  parseAbi,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import {
  BEACON_SLOT,
  bnbTokenWatch,
  checkToken,
  holdKey,
  readHold,
  recordReview,
  reviewedKey,
  type WatchDeps,
  type WatchStore,
} from '../src/escrow/tokenWatch.ts'

const VAULT = currentVault(56)?.address as Address
const OLD_VAULT = vaultsOn(56).find((vault) => vault.generation === 'v1-bnb')?.address as Address
const TOKEN = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const COMPLIANCE = getAddress('0x53dba7aabde774787a1f57236b235567da8e14f4')
const PAUSE = getAddress('0x9fc74be63f3589485b2423984a7a0557e0cf700a')
const BEACON = getAddress('0x156d6dce9a4f6139a3406f1f021f1a4880de93a3')
const IMPLEMENTATION = getAddress('0xcfed6c4679297ea4889f8183bc057b4a86c64e46')
const OTHER = getAddress('0x4d2ce1a2b3c4d5e6f708192a3b4c5d6e7f809a1b')
const PROXY_CODE: Hex = '0x6080604052600a600c565b005b'
const RULE_CODE: Hex = '0x60806040'
const BLOCK = { number: 136_556_660n, timestamp: 1_796_015_760n }

const tokenAbi = parseAbi([
  'function compliance() view returns (address)',
  'function pauseManager() view returns (address)',
  'function uiMultiplier() view returns (uint256)',
  'function newUIMultiplier() view returns (uint256)',
  'function effectiveAt() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
])
const ruleAbi = parseAbi([
  'function checkIsCompliant(address token, address user) view',
  'function isTokenPaused(address token) view returns (bool)',
  'function implementation() view returns (address)',
])
const encodeResult = encodeFunctionResult as (p: { abi: Abi; functionName: string; result?: unknown }) => Hex

type Chain = {
  compliance: Address
  pause: Address
  proxyCode: Hex
  beaconWord: Hex
  implementation: Address
  paused: boolean
  vaultBlocked: boolean
  uiMultiplier: bigint
  newUIMultiplier: bigint
  effectiveAt: bigint
  balance: bigint
  owed: bigint
  chainId: number
  down: boolean
}

function bStockChain(more: Partial<Chain> = {}) {
  const chain: Chain = {
    compliance: COMPLIANCE,
    pause: PAUSE,
    proxyCode: PROXY_CODE,
    beaconWord: pad(BEACON),
    implementation: IMPLEMENTATION,
    paused: false,
    vaultBlocked: false,
    uiMultiplier: 1_000_778_223_752_807_865n,
    newUIMultiplier: 1_000_778_223_752_807_865n,
    effectiveAt: 0n,
    balance: 5_000n,
    owed: 5_000n,
    chainId: 56,
    down: false,
    ...more,
  }
  let requests = 0
  const answer = (to: Address, data: Hex, from: string | undefined): unknown => {
    if (to === TOKEN) {
      const { functionName } = decodeFunctionData({ abi: tokenAbi, data })
      if (functionName === 'compliance') return chain.compliance
      if (functionName === 'pauseManager') return chain.pause
      if (functionName === 'balanceOf') return chain.balance
      return chain[functionName]
    }
    if (to === VAULT) return chain.owed
    const { functionName } = decodeFunctionData({ abi: ruleAbi, data })
    if (functionName === 'implementation') return chain.implementation
    if (functionName === 'isTokenPaused') return chain.paused
    if (chain.vaultBlocked && from !== undefined && getAddress(from) === VAULT) throw { code: 3, message: 'execution reverted', data: '0x' }
    return undefined
  }
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        requests += 1
        if (chain.down) throw new Error('node is down')
        if (method === 'eth_chainId') return numberToHex(chain.chainId)
        if (method === 'eth_getCode') {
          const [address] = params as [string]
          const at = getAddress(address)
          if (at === TOKEN) return chain.proxyCode
          return [chain.compliance, chain.pause, BEACON, VAULT].includes(at) ? RULE_CODE : '0x'
        }
        if (method === 'eth_getStorageAt') {
          const [address, slot] = params as [string, Hex]
          return getAddress(address) === TOKEN && slot === BEACON_SLOT ? chain.beaconWord : pad('0x0')
        }
        if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
        const [tx] = params as [{ to: string; data: Hex; from?: string }]
        const to = getAddress(tx.to)
        const data = tx.data
        if (to === VAULT) {
          const { functionName } = decodeFunctionData({ abi: bStockGiftVaultAbi, data })
          return encodeResult({ abi: bStockGiftVaultAbi as Abi, functionName, result: answer(to, data, tx.from) })
        }
        const abi = (to === TOKEN ? tokenAbi : ruleAbi) as Abi
        const { functionName } = decodeFunctionData({ abi, data })
        if (functionName === 'balanceOf') return encodeResult({ abi: erc20Abi as Abi, functionName, result: answer(to, data, tx.from) })
        return encodeResult({ abi, functionName, result: answer(to, data, tx.from) })
      },
    },
    { retryCount: 0 },
  )
  return { client: createPublicClient({ chain: bsc, transport }) as PublicClient, chain, requests: () => requests }
}

function memoryStore(prefix = 'test:') {
  const data = new Map<string, string>()
  const state = { down: false }
  const guard = () => {
    if (state.down) throw new Error('store is down')
  }
  const store: WatchStore = {
    prefix,
    get: async (key) => (guard(), data.get(key) ?? null),
    setIfAbsent: async (key, value) => {
      guard()
      if (data.has(key)) return false
      data.set(key, value)
      return true
    },
    set: async (key, value) => {
      guard()
      data.set(key, value)
    },
    del: async (key) => {
      guard()
      data.delete(key)
    },
  }
  return { store, data, state }
}

function setup(more: Partial<Chain> = {}) {
  const node = bStockChain(more)
  const mem = memoryStore()
  const deps: WatchDeps = { client: node.client, vault: VAULT, store: mem.store }
  return { ...node, ...mem, deps }
}

async function reviewed(more: Partial<Chain> = {}) {
  const s = setup(more)
  const result = await recordReview(s.deps, TOKEN, BLOCK.number)
  if (result.kind !== 'recorded') throw new Error(`review not recorded: ${result.kind}`)
  return { ...s, snapshot: result.snapshot }
}

describe('checkToken (V3-C68): the bStock watch for one vault', () => {
  it('holds a token nobody has reviewed for this vault, without reading the chain', async () => {
    const s = setup()
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('under_review')
    expect(await readHold(s.store, VAULT, TOKEN)).toEqual({ reason: 'no_review', block: BLOCK.number, changed: [] })
    expect(s.requests()).toBe(0)
  })

  it('records a review holding the compliance and pause contracts, the code hash and the beacon implementation, then passes', async () => {
    const s = await reviewed()
    expect(s.snapshot.state).toEqual({
      vault: VAULT,
      compliance: COMPLIANCE,
      pauseManager: PAUSE,
      codeHash: keccak256(PROXY_CODE),
      beacon: BEACON,
      implementation: IMPLEMENTATION,
      paused: false,
      vaultCompliant: true,
      uiMultiplier: 1_000_778_223_752_807_865n,
      newUIMultiplier: 1_000_778_223_752_807_865n,
      effectiveAt: 0n,
    })
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('ok')
  })

  it('holds on every watched change and names it: policy, pause, code, beacon upgrade and multiplier', async () => {
    const changes: Array<[Partial<Chain>, string]> = [
      [{ compliance: OTHER }, 'compliance'],
      [{ pause: OTHER }, 'pauseManager'],
      [{ vaultBlocked: true }, 'vaultCompliant'],
      [{ paused: true }, 'paused'],
      [{ proxyCode: '0x6080604052600b' }, 'codeHash'],
      [{ beaconWord: pad(OTHER) }, 'beacon'],
      [{ implementation: OTHER }, 'implementation'],
      [{ uiMultiplier: 1_000_800_000_000_000_000n }, 'uiMultiplier'],
      [{ newUIMultiplier: 2n * 10n ** 18n }, 'newUIMultiplier'],
      [{ effectiveAt: 1_797_000_000n }, 'effectiveAt'],
    ]
    for (const [change, field] of changes) {
      const s = await reviewed()
      Object.assign(s.chain, change)
      expect([field, await checkToken(s.deps, TOKEN, BLOCK)]).toEqual([field, 'under_review'])
      const held = await readHold(s.store, VAULT, TOKEN)
      expect(held === 'store_unavailable' ? held : held?.changed).toContain(field)
    }
  })

  it('holds when the vault holds less than it owes, as after a seizure', async () => {
    const s = await reviewed()
    s.chain.balance = 4_999n
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('under_review')
    expect(await readHold(s.store, VAULT, TOKEN)).toMatchObject({ reason: 'reserve_short' })
  })

  it('keeps the hold after the chain goes back, until a person records a review, which reports the hold it lifted', async () => {
    const s = await reviewed()
    s.chain.paused = true
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('under_review')
    s.chain.paused = false
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('under_review')
    const result = await recordReview(s.deps, TOKEN, BLOCK.number)
    expect(result).toMatchObject({ kind: 'recorded', clearedHold: { reason: 'changed', changed: ['paused'] } })
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('ok')
  })

  it('keeps the first reason when another check set a hold between this one reading and writing', async () => {
    const s = await reviewed()
    s.chain.paused = true
    const key = holdKey(s.store, VAULT, TOKEN)
    s.data.set(key, JSON.stringify({ reason: 'reserve_short', block: '1', changed: [] }))
    const racing: WatchStore = { ...s.store, get: async (k) => (k === key ? null : s.store.get(k)) }
    expect(await checkToken({ ...s.deps, store: racing }, TOKEN, BLOCK)).toBe('under_review')
    expect(await readHold(s.store, VAULT, TOKEN)).toEqual({ reason: 'reserve_short', block: 1n, changed: [] })
  })

  it('keys carry the chain and the vault, so a review for one vault never passes for another', async () => {
    const s = await reviewed()
    expect(reviewedKey(s.store, VAULT, TOKEN)).toBe(`test:escrow:token:{t:56:${VAULT.toLowerCase()}:${TOKEN.toLowerCase()}}:reviewed`)
    expect(holdKey(s.store, OLD_VAULT, TOKEN)).not.toBe(holdKey(s.store, VAULT, TOKEN))
    s.data.set(reviewedKey(s.store, OLD_VAULT, TOKEN), s.data.get(reviewedKey(s.store, VAULT, TOKEN)) as string)
    const before = s.requests()
    expect(await checkToken({ ...s.deps, vault: OLD_VAULT }, TOKEN, BLOCK)).toBe('under_review')
    expect(await readHold(s.store, OLD_VAULT, TOKEN)).toMatchObject({ reason: 'unreadable_review' })
    expect(s.requests()).toBe(before)
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('ok')
  })

  it('holds a stored review that does not parse or names another token', async () => {
    const s = await reviewed()
    s.data.set(reviewedKey(s.store, VAULT, TOKEN), '{"v":1}')
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('under_review')
    const t = await reviewed()
    const other = (t.data.get(reviewedKey(t.store, VAULT, TOKEN)) as string).replace(`"token":"${TOKEN.toLowerCase()}"`, `"token":"${OTHER.toLowerCase()}"`)
    t.data.set(reviewedKey(t.store, VAULT, TOKEN), other)
    expect(await checkToken(t.deps, TOKEN, BLOCK)).toBe('under_review')
    expect(await readHold(t.store, VAULT, TOKEN)).toMatchObject({ reason: 'unreadable_review' })
  })

  it('answers store_unavailable and upstream_error rather than ok, and a broken beacon slot is no answer', async () => {
    const down = await reviewed()
    down.state.down = true
    expect(await checkToken(down.deps, TOKEN, BLOCK)).toBe('store_unavailable')
    const chain = await reviewed()
    chain.chain.down = true
    expect(await checkToken(chain.deps, TOKEN, BLOCK)).toBe('upstream_error')
    const wrong = await reviewed()
    wrong.chain.chainId = 97
    expect(await checkToken(wrong.deps, TOKEN, BLOCK)).toBe('upstream_error')
    const dirty = await reviewed()
    dirty.chain.beaconWord = `0x${'01'.repeat(12)}${BEACON.slice(2)}` as Hex
    expect(await checkToken(dirty.deps, TOKEN, BLOCK)).toBe('upstream_error')
  })

  it('refuses a malformed token before any request', async () => {
    const s = setup()
    await expect(checkToken(s.deps, '0x1234' as Address, BLOCK)).rejects.toThrow(TypeError)
    expect(s.requests()).toBe(0)
  })
})

describe('recordReview', () => {
  it('writes nothing when the chain cannot answer or names another chain', async () => {
    for (const change of [{ down: true }, { chainId: 1 }]) {
      const s = setup(change)
      expect(await recordReview(s.deps, TOKEN, BLOCK.number)).toEqual({ kind: 'upstream_error' })
      expect(s.data.size).toBe(0)
    }
  })

  it('leaves the token held when the store fails partway, never open', async () => {
    const s = await reviewed()
    s.chain.paused = true
    await checkToken(s.deps, TOKEN, BLOCK)
    s.chain.paused = false
    const failing: WatchStore = { ...s.store, del: async () => Promise.reject(new Error('store is down')) }
    expect(await recordReview({ ...s.deps, store: failing }, TOKEN, BLOCK.number)).toEqual({ kind: 'store_unavailable' })
    expect(await checkToken(s.deps, TOKEN, BLOCK)).toBe('under_review')
  })
})

describe('bnbTokenWatch', () => {
  it('is made only for the version 3 vault and answers through checkToken', async () => {
    const s = await reviewed()
    expect(() => bnbTokenWatch({ ...s.deps, vault: OLD_VAULT })).toThrow(/version 3 BNB vault/)
    expect(await bnbTokenWatch({ ...s.deps, vault: VAULT.toLowerCase() as Address }).checkToken(TOKEN, BLOCK)).toBe('ok')
  })
})
