// Not covered here: a real node, Upstash and the rate limiter's own windows. Fakes stand in for the gift's
// chain, the relayer's client and wallet, the store's Redis and the limiters, while the real decline.ts,
// relayer.ts, store.ts and eip712.ts code runs over them. So this file proves the order of the checks, every
// refusal code and that nothing is sent on a refusal; prove-keeper declines a real gift on Base Sepolia.
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  HttpRequestError,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { giftVaultAbi } from '../src/abi/giftVault.ts'
import type { MainnetReader } from '../src/aero.ts'
import { handleDeclineRequest, type DeclineDeps, type DeclineLogLine, type DeclineNetwork } from '../src/decline.ts'
import { moiDomain, moiTypes } from '../src/eip712.ts'
import { BASE_SEQUENCER_UPTIME_FEED } from '../src/price.ts'
import type { Limiters } from '../src/ratelimit.ts'
import { SCRIPTS, type StoreRedis } from '../src/store.ts'
import { GiftState, type Gift } from '../src/vault.ts'

const SEPOLIA = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const domain = moiDomain(SEPOLIA, vault)
const GIFT_ID = 31n
const TX_HASH: Hash = `0x${'cd'.repeat(32)}`
const CLIENT_IP = '203.0.113.9'
const NOW = 1_795_012_265n
const claimKey = privateKeyToAccount(`0x${'44'.repeat(32)}`)
const wrongKey = privateKeyToAccount(`0x${'55'.repeat(32)}`)
const relayerAccount = privateKeyToAccount(`0x${'66'.repeat(32)}`)
const sender: Address = getAddress('0x874068141B2EC5b49215ec532689fe10091DBdf2')
const LOCK_KEY = `moi:t:lock:relayer:${SEPOLIA}`
const DEPLOY = 1_000n
const CREATED = 1_500n
const LATEST = 2_000n
const MAINNET_TIME = 1_795_012_000n
// The stand-in prices MOISTc as NVDA at $160: 312,500 raw units are exactly $0.50, the floor.
const NVDA_USD8 = 16_000_000_000n
const AT_FLOOR = 312_500n
const CB_KEY = `moi:t:{g:${SEPOLIA}:${vault.toLowerCase()}:${GIFT_ID}}:cb`

class FakeRedis {
  readonly strings = new Map<string, string>()
  requests = 0

  eval = async (script: string, keys: string[], args: unknown[]) => {
    this.requests += 1
    const name = Object.entries(SCRIPTS).find(([, body]) => body === script)?.[0]
    const [key = ''] = keys
    const [arg = ''] = args.map(String)
    if (name === 'unlock') {
      if (this.strings.get(key) !== arg) return 0
      this.strings.delete(key)
      return 1
    }
    if (name === 'spend') {
      this.strings.set(key, (BigInt(this.strings.get(key) ?? '0') + BigInt(arg)).toString())
      return this.strings.get(key)
    }
    throw new Error('ERR unknown script')
  }

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => {
    this.requests += 1
    return this.strings.get(key) ?? null
  }

  set = async (key: string, value: string, opts?: { nx?: boolean }) => {
    this.requests += 1
    if (opts?.nx === true && this.strings.has(key)) return null
    this.strings.set(key, value)
    return 'OK'
  }
}

type World = {
  redis: FakeRedis
  gift: Gift
  limited?: 'blocked' | 'failing'
  simulateFails?: boolean
  simulateError?: Error
  rpcChainId?: number
  feedUpdatedAt: bigint
  chainReads: number
  limits: string[]
  sent: Array<{ functionName: string; args: readonly unknown[] }>
  logs: DeclineLogLine[]
}

function world(gift: Partial<Gift> = {}, more: Partial<World> = {}): World {
  return {
    redis: new FakeRedis(),
    gift: {
      token: '0xb2000000000000000000003885BfE5E8e724848a',
      sender,
      claimKey: claimKey.address,
      gateToken: zeroAddress,
      amountPerSlot: 1_000_000n,
      gateMin: 0n,
      opensAt: NOW - 100n,
      expiry: NOW + 7_200n,
      slots: 1,
      claimed: 0,
      state: GiftState.Open,
      sealedNote: '0x',
      ...gift,
    },
    feedUpdatedAt: MAINNET_TIME - 600n,
    chainReads: 0,
    limits: [],
    sent: [],
    logs: [],
    ...more,
  }
}

function depsOf(w: World): DeclineDeps {
  let nonce = 3
  const client = {
    chain: { id: SEPOLIA },
    getChainId: async () => w.rpcChainId ?? SEPOLIA,
    getBlockNumber: async () => LATEST,
    readContract: async ({ functionName, args = [], blockNumber }: { functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
      w.chainReads += 1
      if (functionName === 'nextGiftId') return (blockNumber ?? LATEST) >= CREATED ? GIFT_ID + 1n : GIFT_ID
      if (functionName !== 'getGift') throw new Error(`unexpected read ${functionName}`)
      return args[0] === GIFT_ID ? w.gift : { ...w.gift, state: GiftState.None, slots: 0 }
    },
    getContractEvents: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      CREATED >= fromBlock && CREATED <= toBlock ? [{ address: vault, args: { giftId: GIFT_ID }, blockNumber: CREATED, removed: false }] : [],
  }
  const mainnet = {
    getChainId: async () => 8453,
    getBlockNumber: async () => 40_000_000n,
    getBlock: async (args?: { blockNumber?: bigint }) => ({ number: args?.blockNumber ?? 40_000_000n, timestamp: MAINNET_TIME }),
    multicall: async ({ contracts }: { contracts: Array<{ address: string; functionName: string }> }) =>
      contracts.map((c) => {
        if (c.functionName === 'slot0') return [2n ** 96n, 0, 0, 1, 1, true]
        if (c.functionName === 'uiMultiplier' || c.functionName === 'newUIMultiplier') return 10n ** 18n
        if (c.functionName === 'effectiveAt') return 0n
        if (c.address === BASE_SEQUENCER_UPTIME_FEED) return [1n, 0n, MAINNET_TIME - 1_000_000n, MAINNET_TIME, 1n]
        return [7n, NVDA_USD8, w.feedUpdatedAt, w.feedUpdatedAt, 7n]
      }),
  } as unknown as MainnetReader
  const relayerClient = {
    chain: baseSepolia,
    getBlock: async () => ({ number: 10n, timestamp: NOW }),
    getTransactionCount: async () => nonce,
    simulateContract: async () => {
      if (w.simulateError !== undefined) throw w.simulateError
      if (w.simulateFails === true) throw new Error('execution reverted')
      return {}
    },
    estimateContractGas: async () => 60_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    call: async () => ({ data: encodeAbiParameters([{ type: 'uint256' }], [1_000n]) }),
    waitForTransactionReceipt: async () => {
      w.gift = { ...w.gift, state: GiftState.Declined }
      return {
        status: 'success',
        blockNumber: 11n,
        gasUsed: 50_000n,
        effectiveGasPrice: 6_000_000n,
        l1Fee: 1_000n,
        logs: [
          {
            address: vault,
            topics: encodeEventTopics({ abi: giftVaultAbi, eventName: 'GiftDeclined', args: { giftId: GIFT_ID, sender } }),
            data: encodeAbiParameters([{ type: 'uint256' }], [w.gift.amountPerSlot]),
            logIndex: 0,
          },
        ],
      }
    },
  }
  const walletClient = {
    account: relayerAccount,
    chain: baseSepolia,
    writeContract: async (p: { functionName: string; args: readonly unknown[] }) => {
      w.sent.push({ functionName: p.functionName, args: p.args })
      nonce += 1
      return TX_HASH
    },
  }
  const limit = {
    limit: async (identifier: string) => {
      w.limits.push(identifier)
      if (w.limited === 'failing') throw new Error('fetch failed')
      return { success: w.limited !== 'blocked', limit: 30, remaining: 0, reset: 0, pending: Promise.resolve() }
    },
  }
  const network = {
    vault,
    deployBlock: DEPLOY,
    client,
    relayer: {
      client: relayerClient,
      walletClient,
      store: { redis: w.redis as unknown as StoreRedis, prefix: 'moi:t:' },
      limits: { maxFeePerGasWei: 500_000_000n, dailyCapWei: 10_000_000_000_000_000n },
      log: () => undefined,
    },
  } as unknown as DeclineNetwork
  return {
    networks: { [SEPOLIA]: network },
    mainnetClient: mainnet,
    store: { redis: w.redis as unknown as StoreRedis, prefix: 'moi:t:' },
    limiters: { client: limit, clientAggregate: limit, identity: limit, gift: limit } as unknown as Limiters,
    log: (line) => w.logs.push(line),
  }
}

const signDecline = (key = claimKey, giftId = GIFT_ID) =>
  key.signTypedData({ domain, types: moiTypes, primaryType: 'Decline', message: { giftId } })

async function declineRequest(overrides: Record<string, unknown> = {}) {
  return { chainId: SEPOLIA, giftId: String(GIFT_ID), keySignature: await signDecline(), ...overrides }
}

const run = (w: World, input: unknown, clientIp = CLIENT_IP) => handleDeclineRequest(depsOf(w), input, { clientIp })
const refused = (code: string) => ({ kind: 'refused', code })

describe('handleDeclineRequest', () => {
  it('relayed: a decline signed by the claim key, open to anyone, with no country, declaration or sign-in', async () => {
    const w = world()
    const input = await declineRequest()
    expect(await run(w, input)).toEqual({ kind: 'relayed', hash: TX_HASH })
    expect(w.sent).toEqual([{ functionName: 'decline', args: [GIFT_ID, input.keySignature.toLowerCase()] }])
    expect(w.limits).toEqual([`ip:${CLIENT_IP}`])
    expect(w.logs).toEqual([{ event: 'decline_relayed', chainId: SEPOLIA, giftId: '31', txHash: TX_HASH }])
    expect(w.redis.strings.has(LOCK_KEY)).toBe(false)
  })

  it('the same request again is refused: the gift is no longer open, and nothing more is sent', async () => {
    const w = world()
    const input = await declineRequest()
    await run(w, input)
    expect(await run(w, input)).toEqual(refused('gift_not_open'))
    expect(w.sent).toHaveLength(1)
  })

  it.each([
    ['null', null],
    ['an extra field', { extra: 1 }],
    ['an unserved chain', { chainId: 8453 }],
    ['the chain id as text', { chainId: '84532' }],
    ['gift id 0', { giftId: '0' }],
    ['a gift id with a leading zero', { giftId: '031' }],
    ['a gift id past uint256', { giftId: (2n ** 256n).toString() }],
    ['a short signature', { keySignature: '0x1234' }],
  ])('bad_request: %s, before any limit, chain or store call', async (_, change) => {
    const w = world()
    const input = change === null ? null : await declineRequest(change)
    expect(await run(w, input)).toEqual(refused('bad_request'))
    expect([w.limits.length, w.chainReads, w.redis.requests, w.sent.length]).toEqual([0, 0, 0, 0])
  })

  it('rate_limited: the client address is over its limit, or the platform gave no single address', async () => {
    const blocked = world({}, { limited: 'blocked' })
    expect(await run(blocked, await declineRequest())).toEqual(refused('rate_limited'))
    expect(blocked.chainReads).toBe(0)
    const none = world()
    expect(await run(none, await declineRequest(), '203.0.113.9, 10.0.0.1')).toEqual(refused('rate_limited'))
    expect(none.limits).toEqual([])
  })

  it('an IPv6 caller is counted on its /64 and on the /48 around it', async () => {
    const w = world()
    expect((await run(w, await declineRequest(), '2001:db8:abcd:12::9')).kind).toBe('relayed')
    expect(w.limits).toEqual(['ip:2001:db8:abcd:12::/64', 'net:2001:db8:abcd::/48'])
  })

  it('store_unavailable: the rate limit cannot be read', async () => {
    const w = world({}, { limited: 'failing' })
    expect(await run(w, await declineRequest())).toEqual(refused('store_unavailable'))
    expect(w.chainReads).toBe(0)
  })

  it('chain_unavailable: the RPC reports another chain id, so the gift is never read and nothing is sent', async () => {
    const w = world({}, { rpcChainId: 8453 })
    expect(await run(w, await declineRequest())).toEqual(refused('chain_unavailable'))
    expect([w.chainReads, w.sent.length]).toEqual([0, 0])
    expect(w.logs[0]).toMatchObject({ code: 'chain_unavailable', detail: 'chain_id' })
  })

  it.each([GiftState.Claimed, GiftState.Declined, GiftState.Refunded, GiftState.None])(
    'gift_not_open: a gift in state %i, with nothing sent',
    async (state) => {
      const w = world({ state })
      expect(await run(w, await declineRequest())).toEqual(refused('gift_not_open'))
      expect(w.sent).toEqual([])
    },
  )

  it('not_a_personal_gift: a drop cannot be declined', async () => {
    const w = world({ slots: 3 })
    expect(await run(w, await declineRequest())).toEqual(refused('not_a_personal_gift'))
    expect(w.sent).toEqual([])
  })

  it('bad_key_signature: a wrong key, another gift id, a claim signed instead of a decline, or a high-s copy', async () => {
    const claimTyped = await claimKey.signTypedData({
      domain,
      types: moiTypes,
      primaryType: 'Claim',
      message: { giftId: GIFT_ID, recipient: sender },
    })
    const good = await signDecline()
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
    const s = BigInt(`0x${good.slice(66, 130)}`)
    const v = Number.parseInt(good.slice(130, 132), 16)
    const highS = `${good.slice(0, 66)}${(n - s).toString(16).padStart(64, '0')}${(v === 27 ? 28 : 27).toString(16)}` as Hex
    for (const keySignature of [await signDecline(wrongKey), await signDecline(claimKey, GIFT_ID + 1n), claimTyped, highS]) {
      const w = world()
      expect(await run(w, await declineRequest({ keySignature }))).toEqual(refused('bad_key_signature'))
      expect(w.sent).toEqual([])
      expect(w.redis.requests).toBe(0)
    }
  })

  it('gas_not_sponsored: a slot below $0.50 at creation is refused with nothing sent; exactly $0.50 is relayed', async () => {
    const below = world({ amountPerSlot: AT_FLOOR - 1n })
    expect(await run(below, await declineRequest())).toEqual(refused('gas_not_sponsored'))
    expect(below.sent).toEqual([])
    expect(below.redis.strings.has(LOCK_KEY)).toBe(false)
    expect(below.logs[0]).toMatchObject({ code: 'gas_not_sponsored', detail: 'below_floor' })
    const at = world({ amountPerSlot: AT_FLOOR })
    expect((await run(at, await declineRequest())).kind).toBe('relayed')
    expect(at.redis.strings.get(CB_KEY)).toBe(String(CREATED))
  })

  it('gas_not_sponsored: a gift that cannot be priced, a stale feed or a token we do not price', async () => {
    const stale = world({}, { feedUpdatedAt: MAINNET_TIME - 400_000n })
    expect(await run(stale, await declineRequest())).toEqual(refused('gas_not_sponsored'))
    const unknownToken = world({ token: getAddress('0x00000000000000000000000000000000000a11ce') })
    expect(await run(unknownToken, await declineRequest())).toEqual(refused('gas_not_sponsored'))
    expect([...stale.sent, ...unknownToken.sent]).toEqual([])
  })

  it('relayer_busy: another send holds the relayer lock', async () => {
    const w = world()
    w.redis.strings.set(LOCK_KEY, 'another-holder')
    expect(await run(w, await declineRequest())).toEqual(refused('relayer_busy'))
    expect(w.sent).toEqual([])
  })

  it('relay_failed: the simulation reverts, and nothing is sent', async () => {
    const w = world({}, { simulateFails: true })
    expect(await run(w, await declineRequest())).toEqual(refused('relay_failed:simulation_failed'))
    expect(w.sent).toEqual([])
  })

  it('an RPC failure whose message holds a URL and a key reaches neither the reply nor the log', async () => {
    const secret = 'K3Y-1b2c3d4e5f60718293a4'
    const w = world({}, { simulateError: new HttpRequestError({ url: `https://base-sepolia.example/v2/${secret}`, details: `bad gateway ${secret}` }) })
    expect(await run(w, await declineRequest())).toStrictEqual({ kind: 'refused', code: 'relay_failed:simulation_failed' })
    expect(JSON.stringify(w.logs)).not.toContain(secret)
  })

  it('a relayed decline comes back with only its own fields', async () => {
    const w = world()
    expect(Object.keys(await run(w, await declineRequest())).sort()).toEqual(['hash', 'kind'])
  })

  it('never logs the client address, IPv4 or IPv6, while the rate limiter still counts on it', async () => {
    for (const [ip, counted] of [
      ['203.0.113.7', 'ip:203.0.113.7'],
      ['2001:db8::1', 'ip:2001:db8::/64'],
    ] as const) {
      const w = world()
      const input = await declineRequest()
      for (let i = 0; i < 2; i += 1) await run(w, input, ip)
      expect(w.logs.map((l) => l.code ?? l.event)).toEqual(['decline_relayed', 'gift_not_open'])
      const written = JSON.stringify(w.logs)
      for (const leak of ['203.0.113', '2001:db8', 'clientKey']) expect(written, ip).not.toContain(leak)
      expect(w.limits, ip).toContain(counted)
    }
  })

  it('logs every request once and never the key signature', async () => {
    const w = world()
    const good = await declineRequest()
    const wrong = await declineRequest({ keySignature: await signDecline(wrongKey) })
    for (const input of [wrong, good, good, { ...good, extra: 1 }]) await run(w, input)
    expect(w.logs.map((l) => l.code ?? l.event)).toEqual(['bad_key_signature', 'decline_relayed', 'gift_not_open', 'bad_request'])
    const written = JSON.stringify(w.logs).toLowerCase()
    expect(written).not.toContain(good.keySignature.slice(2).toLowerCase())
    expect(written).not.toContain(wrong.keySignature.slice(2).toLowerCase())
  })
})
