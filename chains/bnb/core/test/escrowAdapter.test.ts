// Not covered here: a real BNB Chain node, the real slot store, sign-in, limiters, wallet proof and relayer. The
// chain is a fake EIP-1193 node that decodes each call against the real ABIs; the shared services and the slot
// store are the shared package's fakes (chains/escrow/core/test/fakeAdapter.ts). So this proves the BNB adapter
// keeps the contract adapter.ts states and that the shared gate and approver run on it end to end; a separate live
// run, not part of this suite, reads the live chain.
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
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
import { bsc, mainnet } from 'viem/chains'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { countryDecision } from '@moi/base/country'
import { DECLARATION_V1_HASH as BASE_DECLARATION_HASH, declarationHash as baseDeclarationHash } from '@moi/base/declaration'
import { decideApproval } from '@moi/escrow/approver'
import { adapterFor, handleClaimRequest, regionDecision, type GateDeps, type GateLogLine } from '@moi/escrow/gate'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { approvalDigest, claimTypedData, moiDomain, recoverStrict } from '@moi/escrow/typedData'
import {
  adapterOf,
  approver,
  BNB_DECLARATION as S3_PLACEHOLDER_DECLARATION,
  bnbWorld,
  claimKey,
  CLIENT_IP,
  GIFT_ID,
  GIFT_SENDER,
  IN,
  ME,
  NOW,
  OTHER,
  OTHER_TOKEN,
  otherSmartWallet,
  sharedOf,
  smartWallet,
  TOKEN,
  UNKNOWN_TOKEN,
} from '../../../escrow/core/test/fakeAdapter.ts'
import { checkEligibility } from '../src/eligibility.ts'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import { bnbEscrowAdapter, type BnbEscrowAdapterDeps } from '../src/escrow/adapter.ts'
import { BNB_DECLARATION_V1, BNB_DECLARATION_V1_HASH, bnbChainRules, bnbRegionRules, declarationHash } from '../src/escrow/region.ts'
import { BEACON_SLOT, recordReview, type WatchStore } from '../src/escrow/tokenWatch.ts'

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const EVERY_CODE = Array.from(LETTERS).flatMap((a) => Array.from(LETTERS, (b) => a + b))
const EVERY_UA_REGION = Array.from({ length: 100 }, (_, n) => String(n).padStart(2, '0'))

const baseRefuses = (country: string, region: string) => !countryDecision(country, region).allowed
const binanceRefuses = (country: string, region: string) => !checkEligibility({ country, region }, true).ok

describe('BNB Chain region rules (V3-C26, V3-C49, Q8)', () => {
  it('refuses exactly the countries Base or the BNB eligibility check refuses, for every two-letter code', () => {
    for (const code of EVERY_CODE) {
      const either = baseRefuses(code, '01') || binanceRefuses(code, '01')
      expect([code, bnbRegionRules.blockedCountries.has(code)]).toEqual([code, either])
    }
    for (const added of ['NL', 'JP', 'AU', 'SG', 'SY', 'XX', 'XK', 'QM', 'ZZ']) expect(bnbRegionRules.blockedCountries.has(added)).toBe(true)
  })

  it('refuses exactly the Ukraine regions either source refuses', () => {
    const blocked = bnbRegionRules.blockedRegions.get('UA')
    for (const region of EVERY_UA_REGION) {
      expect([region, blocked?.has(region) === true]).toEqual([region, baseRefuses('UA', region) || binanceRefuses('UA', region)])
    }
    expect([...bnbRegionRules.blockedRegions.keys()]).toEqual(['UA'])
  })

  it('runs through the shared gate: a listed place, a blocked region and a missing region refuse, India passes', () => {
    for (const country of ['NL', 'JP', 'AU', 'SG', 'SY', 'US', 'XX']) {
      expect(regionDecision(bnbRegionRules, country, null)).toEqual({ allowed: false, reason: 'blocked_country' })
    }
    expect(regionDecision(bnbRegionRules, 'UA', '43')).toEqual({ allowed: false, reason: 'blocked_region' })
    expect(regionDecision(bnbRegionRules, 'UA', null)).toEqual({ allowed: false, reason: 'blocked_region' })
    expect(regionDecision(bnbRegionRules, null, null)).toEqual({ allowed: false, reason: 'no_country' })
    expect(regionDecision(bnbRegionRules, 'UA', '32')).toEqual({ allowed: true })
    expect(regionDecision(bnbRegionRules, 'IN', null)).toEqual({ allowed: true })
  })
})

describe('BNB Chain declaration', () => {
  it('pins the hash of the wording, computed the way Base computes its own', () => {
    expect(declarationHash(BNB_DECLARATION_V1)).toBe(BNB_DECLARATION_V1_HASH)
    expect(baseDeclarationHash(BNB_DECLARATION_V1)).toBe(BNB_DECLARATION_V1_HASH)
    expect(bnbChainRules).toEqual({ regions: bnbRegionRules, declarationHash: BNB_DECLARATION_V1_HASH })
  })

  it('is plain ASCII, names the places this chain adds, and is not Base wording', () => {
    expect(BNB_DECLARATION_V1).toMatch(/^[\x20-\x7e]+$/)
    for (const place of ['Australia', 'Singapore', 'the Netherlands', 'Japan', 'Syria', 'Crimea', 'Sevastopol']) {
      expect(BNB_DECLARATION_V1).toContain(place)
    }
    expect(BNB_DECLARATION_V1_HASH).not.toBe(BASE_DECLARATION_HASH)
  })

  it('refuses to hash an empty wording', () => {
    expect(() => declarationHash('')).toThrow(TypeError)
  })
})

const VAULT = currentVault(56)?.address as Address
const OLD_VAULT = vaultsOn(56).find((vault) => vault.generation === 'v1-bnb')?.address as Address
const NVDAB = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const BSC_USD = getAddress('0x55d398326f99059ff775485246999027b3197955')
const COMPLIANCE = getAddress('0x53dba7aabde774787a1f57236b235567da8e14f4')
const PAUSE = getAddress('0x9fc74be63f3589485b2423984a7a0557e0cf700a')
const BEACON = getAddress('0x156d6dce9a4f6139a3406f1f021f1a4880de93a3')
const IMPLEMENTATION = getAddress('0xcfed6c4679297ea4889f8183bc057b4a86c64e46')
const PROXY_CODE: Hex = '0x6080604052600a600c565b005b'
const RULE_CODE: Hex = '0x60806040'
const ZERO = '0x0000000000000000000000000000000000000000' as const
const HEAD = 136_556_660n
const CREATED = 136_500_000n
const VAULT_EPOCH = 4n
const DOLLAR = 10n ** 18n
const TX: Hex = `0x${'aa'.repeat(32)}`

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

type BnbState = {
  chainId: number
  timestamp: bigint
  gift: Record<string, unknown>
  approver: Address
  stopped: boolean
  claimed: Set<string>
  blocked: Set<string>
  tokenPaused: boolean
  balance: bigint
  owed: bigint
  /** BSC-USD the purchase spent, or null for a gift made with createGift. */
  amountIn: bigint | null
  down: boolean
}

type Request = { method: string; to?: Address; fn?: string; block?: string }

/** One BNB Chain: the v3 vault, NVDAB as a beacon proxy, its rule contracts and its beacon. */
function bnbChain(more: Partial<BnbState> = {}) {
  const state: BnbState = {
    chainId: 56,
    timestamp: NOW,
    gift: {
      sender: GIFT_SENDER,
      token: NVDAB,
      claimKey: claimKey.address,
      gateToken: ZERO,
      amountPerSlot: 1_000n,
      gateMin: 0n,
      opensAt: NOW - 10n,
      expiry: NOW + 7_200n,
      slots: 1,
      claimed: 0,
      state: 1,
      note: '0x',
    },
    approver: approver.address,
    stopped: false,
    claimed: new Set(),
    blocked: new Set(),
    tokenPaused: false,
    balance: 1_000n,
    owed: 1_000n,
    amountIn: 10n * DOLLAR,
    down: false,
    ...more,
  }
  const requests: Request[] = []
  const vaultAnswer = (fn: string, args: readonly unknown[], block: bigint): unknown => {
    switch (fn) {
      case 'getGift':
        return args[0] === GIFT_ID ? state.gift : { ...state.gift, sender: ZERO, slots: 0, state: 0 }
      case 'approver':
        return state.approver
      case 'approvalEpoch':
        return VAULT_EPOCH
      case 'approverStopped':
        return state.stopped
      case 'hasClaimed':
        return state.claimed.has(getAddress(args[1] as string))
      case 'liabilities':
        return getAddress(args[0] as string) === NVDAB ? state.owed : 0n
      case 'listedTokens':
        return [NVDAB]
      case 'stockCodehash':
        return keccak256(PROXY_CODE)
      case 'nextGiftId':
        return block >= CREATED ? GIFT_ID + 1n : GIFT_ID
      default:
        // The vault's pause and everything else stay off the claim path (V3-C7).
        throw new Error(`the claim path read the vault's ${fn}`)
    }
  }
  const call = (to: Address, data: Hex, from: string | undefined, block: bigint): Hex => {
    if (to === VAULT) {
      const { functionName, args = [] } = decodeFunctionData({ abi: bStockGiftVaultAbi, data })
      requests.at(-1)!.fn = functionName
      return encodeResult({ abi: bStockGiftVaultAbi as Abi, functionName, result: vaultAnswer(functionName, args, block) })
    }
    const abi = (to === NVDAB ? tokenAbi : ruleAbi) as Abi
    const { functionName, args = [] } = decodeFunctionData({ abi, data })
    requests.at(-1)!.fn = functionName
    const answers: Record<string, () => unknown> = {
      compliance: () => COMPLIANCE,
      pauseManager: () => PAUSE,
      uiMultiplier: () => 10n ** 18n,
      newUIMultiplier: () => 10n ** 18n,
      effectiveAt: () => 0n,
      balanceOf: () => state.balance,
      isTokenPaused: () => state.tokenPaused,
      implementation: () => IMPLEMENTATION,
      checkIsCompliant: () => {
        if (state.blocked.has(getAddress(args[1] as string))) throw { code: 3, message: 'execution reverted', data: '0x' }
        if (from === undefined || getAddress(from) !== VAULT) throw new Error('a rule read must come from the vault')
        return undefined
      },
    }
    return encodeResult({ abi, functionName, result: answers[functionName]?.() })
  }
  const logsIn = (from: bigint, to: bigint) => {
    if (CREATED < from || CREATED > to) return []
    const created = {
      topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftCreated', args: { giftId: GIFT_ID, token: NVDAB, sender: GIFT_SENDER } }),
      data: encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }],
        [claimKey.address, 1_000n, Number(state.gift.slots), NOW - 10n, NOW + 7_200n, ZERO, 0n],
      ),
    }
    const bought =
      state.amountIn === null
        ? []
        : [
            {
              topics: encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: 'GiftBought', args: { giftId: GIFT_ID, payer: GIFT_SENDER } }),
              data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }], [state.amountIn, 1_000n, 0n]),
            },
          ]
    return [created, ...bought].map((log, i) => ({
      ...log,
      address: VAULT.toLowerCase(),
      blockHash: `0x${'cc'.repeat(32)}`,
      blockNumber: numberToHex(CREATED),
      logIndex: numberToHex(i),
      transactionHash: TX,
      transactionIndex: '0x0',
      removed: false,
    }))
  }
  const transport = custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        const p = (params ?? []) as unknown[]
        requests.push({ method })
        if (state.down) throw new Error('node is down')
        switch (method) {
          case 'eth_chainId':
            return numberToHex(state.chainId)
          case 'eth_blockNumber':
            return numberToHex(HEAD)
          case 'eth_getBlockByNumber':
            return { number: numberToHex(HEAD), timestamp: numberToHex(state.timestamp), hash: `0x${'dd'.repeat(32)}`, transactions: [] }
          case 'eth_getCode': {
            const at = getAddress(p[0] as string)
            if (at === NVDAB) return PROXY_CODE
            return [VAULT, COMPLIANCE, PAUSE, BEACON].includes(at) ? RULE_CODE : '0x'
          }
          case 'eth_getStorageAt':
            return getAddress(p[0] as string) === NVDAB && p[1] === BEACON_SLOT ? pad(BEACON) : pad('0x0')
          case 'eth_getLogs': {
            const [filter] = p as [{ fromBlock: Hex; toBlock: Hex }]
            return logsIn(BigInt(filter.fromBlock), BigInt(filter.toBlock))
          }
          case 'eth_call': {
            const [tx, tag] = p as [{ to: string; data: Hex; from?: string }, string]
            const to = getAddress(tx.to)
            Object.assign(requests.at(-1)!, { to, block: tag })
            return call(to, tx.data, tx.from, tag === 'latest' ? HEAD : BigInt(tag))
          }
          default:
            throw new Error(`unexpected ${method}`)
        }
      },
    },
    { retryCount: 0 },
  )
  return { client: createPublicClient({ chain: bsc, transport }) as PublicClient, state, requests }
}

function watchStore(): WatchStore {
  const data = new Map<string, string>()
  return {
    prefix: 'test:',
    get: async (key) => data.get(key) ?? null,
    setIfAbsent: async (key, value) => (data.has(key) ? false : (data.set(key, value), true)),
    set: async (key, value) => void data.set(key, value),
    del: async (key) => void data.delete(key),
  }
}

/** The BNB adapter over a fake chain, with the fake slot store, wallet proof and relayer, and NVDAB reviewed for the vault. */
async function bnbSetup(more: Partial<BnbState> = {}, options: Readonly<{ review?: boolean }> = {}) {
  const w = bnbWorld()
  const fake = adapterOf(w)
  const node = bnbChain(more)
  const store = watchStore()
  const deps: BnbEscrowAdapterDeps = {
    client: node.client,
    history: node.client,
    approverAccount: approver,
    slots: w.store,
    walletProof: fake.walletProof,
    relayer: fake.relayer,
    watchStore: store,
  }
  const adapter = bnbEscrowAdapter(deps)
  if (options.review !== false) {
    const reviewed = await recordReview({ client: node.client, vault: VAULT, store }, NVDAB, HEAD)
    if (reviewed.kind !== 'recorded') throw new Error('the test review was not recorded')
  }
  node.requests.length = 0
  const logs: GateLogLine[] = []
  const gate: GateDeps = { ...sharedOf(w), adapters: [adapter], log: (line) => logs.push(line) }
  return { w, node, adapter, deps, gate, logs }
}

const signKey = (recipient: Address) => claimKey.signTypedData(claimTypedData(moiDomain(56, VAULT), GIFT_ID, recipient))

async function claimRequest(overrides: Record<string, unknown> = {}, recipient: Address = smartWallet) {
  return {
    chainId: 56,
    vault: VAULT,
    giftId: String(GIFT_ID),
    recipient,
    keySignature: await signKey(recipient),
    identityToken: TOKEN,
    declarationHash: BNB_DECLARATION_V1_HASH,
    path: 'relayer',
    ...overrides,
  }
}

const NL = new Headers({ 'x-vercel-ip-country': 'NL' })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Number(NOW) * 1_000)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('bnbEscrowAdapter: the chain reads keep the adapter.ts contract', () => {
  it('serves the version 3 BNB vault with BNB Chain rules and no country stamp, and the gate finds it', async () => {
    const { adapter } = await bnbSetup()
    expect(adapter.chainId).toBe(56)
    expect(adapter.vault).toBe('0x550B6Daa1559D044440dCb64403047698B7fDB37')
    expect(adapter.rules).toBe(bnbChainRules)
    expect(adapter.countryStamp).toBeUndefined()
    expect(adapterFor([adapter], 56, VAULT)).toEqual({ adapter, vault: VAULT })
    expect(adapterFor([adapter], 56, OLD_VAULT)).toBe('old_vault')
  })

  it('pins every read to the block it is given, and reads the latest block and its number uncached', async () => {
    const { adapter, node } = await bnbSetup()
    const at = numberToHex(HEAD - 5n)
    await adapter.reads.readGift(VAULT, GIFT_ID, HEAD - 5n)
    await adapter.reads.approverState(VAULT, HEAD - 5n)
    await adapter.reads.hasClaimed(VAULT, GIFT_ID, smartWallet, HEAD - 5n)
    await adapter.reads.reserve(NVDAB, VAULT, HEAD - 5n)
    expect(node.requests.filter((r) => r.method === 'eth_call').every((r) => r.block === at)).toBe(true)
    expect(await adapter.reads.approverState(VAULT, HEAD)).toEqual({ approver: approver.address, epoch: VAULT_EPOCH, stopped: false })
    expect(await adapter.reads.latestBlock()).toEqual({ number: HEAD, timestamp: NOW })
    node.requests.length = 0
    await adapter.reads.blockNumber()
    await adapter.reads.blockNumber()
    expect(node.requests.filter((r) => r.method === 'eth_blockNumber')).toHaveLength(2)
    await adapter.reads.readGift(VAULT, GIFT_ID)
    expect(node.requests.at(-1)).toMatchObject({ fn: 'getGift', block: 'latest' })
  })

  it('reads the v3 gift and the reserve the way the approver uses them', async () => {
    const { adapter } = await bnbSetup({ balance: 900n, owed: 1_000n })
    expect(await adapter.reads.readGift(VAULT, GIFT_ID, HEAD)).toMatchObject({ token: NVDAB, slots: 1, state: 'Open', claimKey: claimKey.address })
    expect(await adapter.reads.reserve(NVDAB, VAULT, HEAD)).toEqual({ balance: 900n, owed: 1_000n })
  })

  it('refuses a read that names any other vault before any request', async () => {
    const { adapter, node } = await bnbSetup()
    for (const other of [OLD_VAULT, GIFT_SENDER, VAULT.replace('550B6', '550b6')]) {
      await expect(adapter.reads.readGift(other as Address, GIFT_ID, HEAD)).rejects.toThrow(TypeError)
      await expect(adapter.reads.reserve(NVDAB, other as Address, HEAD)).rejects.toThrow(TypeError)
      await expect(adapter.reads.tokenRulesAllow({ token: NVDAB, vault: other as Address, recipient: smartWallet, sender: GIFT_SENDER }, HEAD)).rejects.toThrow(TypeError)
    }
    expect(node.requests).toEqual([])
  })

  it('answers the holder gate without calling a gate token: none is listed on BNB Chain', async () => {
    const { adapter, node } = await bnbSetup()
    const gift = await adapter.reads.readGift(VAULT, GIFT_ID, HEAD)
    node.requests.length = 0
    expect(await adapter.reads.holderGate(gift, smartWallet, HEAD)).toBe('no_gate')
    expect(await adapter.reads.holderGate({ ...gift, gateToken: NVDAB }, smartWallet, HEAD)).toBe('gate_token_not_listed')
    expect(await adapter.reads.holderGate({ ...gift, gateToken: 'junk' as Address }, smartWallet, HEAD)).toBe('upstream_error')
    expect(node.requests).toEqual([])
  })

  it('throws on a failed read instead of answering a default', async () => {
    const { adapter, node } = await bnbSetup()
    node.state.down = true
    const reads = adapter.reads
    for (const read of [
      () => reads.chainId(),
      () => reads.latestBlock(),
      () => reads.readGift(VAULT, GIFT_ID, HEAD),
      () => reads.approverState(VAULT, HEAD),
      () => reads.hasClaimed(VAULT, GIFT_ID, smartWallet, HEAD),
      () => reads.refusesRecipient(VAULT, smartWallet, HEAD),
      () => reads.tokenRulesAllow({ token: NVDAB, vault: VAULT, recipient: smartWallet, sender: GIFT_SENDER }, HEAD),
      () => reads.reserve(NVDAB, VAULT, HEAD),
    ]) {
      await expect(read()).rejects.toThrow()
    }
  })

  it('is not made without BNB Chain clients or any injected piece', async () => {
    const { deps } = await bnbSetup()
    const otherChain = createPublicClient({ chain: mainnet, transport: custom({ request: async () => null }) }) as PublicClient
    expect(() => bnbEscrowAdapter({ ...deps, client: otherChain })).toThrow(/BNB Chain/)
    expect(() => bnbEscrowAdapter({ ...deps, history: otherChain })).toThrow(/BNB Chain/)
    for (const missing of ['approverAccount', 'slots', 'walletProof', 'relayer', 'watchStore'] as const) {
      expect(() => bnbEscrowAdapter({ ...deps, [missing]: undefined } as unknown as BnbEscrowAdapterDeps)).toThrow(TypeError)
    }
  })
})

describe('decideApproval on the BNB adapter', () => {
  const ask = async (adapter: Awaited<ReturnType<typeof bnbSetup>>['adapter'], recipient: Address = smartWallet) =>
    decideApproval(adapter, { giftId: GIFT_ID, recipient, keySignature: await signKey(recipient) })

  it('signs Approval for the epoch read from the vault, good for 300 chain seconds, and never reads the vault pause', async () => {
    const { adapter } = await bnbSetup()
    const decision = await ask(adapter)
    expect(decision).toMatchObject({ kind: 'approve', deadline: NOW + 300n, epoch: VAULT_EPOCH, block: { number: HEAD, timestamp: NOW } })
    if (decision.kind !== 'approve') throw new Error('not approved')
    const digest = approvalDigest(moiDomain(56, VAULT), GIFT_ID, smartWallet, decision.deadline, decision.epoch)
    expect(await recoverStrict(digest, decision.approval)).toBe(approver.address)
  })

  it('refuses while the approver is stopped', async () => {
    expect(await ask((await bnbSetup({ stopped: true })).adapter)).toEqual({ kind: 'refuse', code: 'approver_stopped' })
  })

  it('refuses when the token rules block the recipient, the sender or the vault, or the token is paused', async () => {
    for (const blocked of [smartWallet, GIFT_SENDER, VAULT]) {
      expect(await ask((await bnbSetup({ blocked: new Set([blocked]) })).adapter)).toEqual({ kind: 'refuse', code: 'token_refuses' })
    }
    expect(await ask((await bnbSetup({ tokenPaused: true })).adapter)).toEqual({ kind: 'refuse', code: 'token_refuses' })
  })

  it('refuses a recipient the vault refuses: BSC-USD and the compliance and pause contracts', async () => {
    const { adapter } = await bnbSetup()
    for (const recipient of [BSC_USD, COMPLIANCE, PAUSE]) {
      expect(await ask(adapter, recipient)).toEqual({ kind: 'refuse', code: 'bad_recipient' })
    }
  })

  it('refuses a short reserve, a token nobody reviewed for this vault, and a node on another chain', async () => {
    expect(await ask((await bnbSetup({ balance: 999n })).adapter)).toEqual({ kind: 'refuse', code: 'reserve_short' })
    expect(await ask((await bnbSetup({}, { review: false })).adapter)).toEqual({ kind: 'refuse', code: 'token_under_review' })
    const wrong = await bnbSetup()
    wrong.node.state.chainId = 97
    expect(await ask(wrong.adapter)).toEqual({ kind: 'refuse', code: 'wrong_chain' })
  })
})

describe('handleClaimRequest on BNB Chain: the same sign-in, one-slot, value and approval rules as Base', () => {
  const run = async (setup: Awaited<ReturnType<typeof bnbSetup>>, input: unknown, headers: Headers = IN) =>
    handleClaimRequest(setup.gate, input, { headers, clientIp: CLIENT_IP })

  it('relays a bought gift, recording the approval with the BNB Chain declaration and the vault epoch before it is sent', async () => {
    const s = await bnbSetup()
    expect(await run(s, await claimRequest())).toMatchObject({ kind: 'relayed' })
    expect(s.w.approvalsSeenAtSend).toEqual([1])
    expect(s.w.store.approvalList(ME)).toMatchObject([
      { path: 'relayer', country: 'IN', declarationHash: BNB_DECLARATION_V1_HASH, epoch: VAULT_EPOCH, deadline: NOW + 300n },
    ])
    const [sent] = s.w.sent
    expect(sent).toMatchObject({ giftId: GIFT_ID, recipient: smartWallet, deadline: NOW + 300n })
  })

  it('gives a createGift gift no approval and no sponsored gas', async () => {
    const s = await bnbSetup({ amountIn: null })
    for (const path of ['relayer', 'wallet']) {
      expect(await run(s, await claimRequest({ path }))).toEqual({ kind: 'refused', code: 'price_unavailable' })
    }
    expect([s.w.sent, s.w.store.approvalList(ME)]).toEqual([[], []])
  })

  it('applies the value bounds: over $105 refuses, under $0.50 a slot gets no relay but may claim from its own wallet', async () => {
    const over = await bnbSetup({ amountIn: 106n * DOLLAR })
    expect(await run(over, await claimRequest())).toEqual({ kind: 'refused', code: 'over_cap' })
    const small = await bnbSetup({ amountIn: 4n * 10n ** 17n })
    expect(await run(small, await claimRequest())).toEqual({ kind: 'refused', code: 'gas_not_sponsored' })
    expect(await run(small, await claimRequest({ path: 'wallet' }))).toMatchObject({ kind: 'approved', epoch: VAULT_EPOCH })
  })

  it('refuses a blocked place and the S3 placeholder declaration before any chain read', async () => {
    const s = await bnbSetup()
    expect(await run(s, await claimRequest(), NL)).toEqual({ kind: 'refused', code: 'blocked_place' })
    expect(await run(s, await claimRequest({ declarationHash: S3_PLACEHOLDER_DECLARATION }))).toEqual({ kind: 'refused', code: 'declaration_required' })
    expect(s.node.requests).toEqual([])
  })

  it('needs a verified sign-in', async () => {
    const s = await bnbSetup()
    expect(await run(s, await claimRequest({ identityToken: UNKNOWN_TOKEN }))).toEqual({ kind: 'refused', code: 'sign_in_required' })
  })

  it('holds one gift slot for one person: a second person finds the gift full, the first finds the approval pending', async () => {
    const s = await bnbSetup()
    expect(await run(s, await claimRequest({ path: 'wallet' }))).toMatchObject({ kind: 'approved' })
    const other = await claimRequest({ path: 'wallet', identityToken: OTHER_TOKEN }, otherSmartWallet)
    expect(await run(s, other, IN)).toEqual({ kind: 'refused', code: 'gift_full' })
    expect(s.w.store.approvalList(OTHER)).toEqual([])
    expect(await run(s, await claimRequest({ path: 'wallet' }))).toEqual({ kind: 'refused', code: 'approval_pending' })
  })

  it('refuses through the chain rules when compliance blocks the recipient or the approver is stopped', async () => {
    expect(await run(await bnbSetup({ blocked: new Set([smartWallet]) }), await claimRequest())).toEqual({
      kind: 'refused',
      code: 'chain_refused:token_refuses',
    })
    expect(await run(await bnbSetup({ stopped: true }), await claimRequest())).toEqual({ kind: 'refused', code: 'chain_refused:approver_stopped' })
  })
})
