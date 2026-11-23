// Not covered here: the real Upstash database and a real smart wallet on chain. A fake Redis runs GETDEL, and
// a stand-in RPC answers viem's ERC-6492 validator call the way the validator contract would, so this file
// proves the challenge's single use, every result code, and that viem's own verifyTypedData accepts a smart
// wallet's answer to exactly the message we issued; not how Coinbase's smart wallet contract encodes its
// signatures. prove-identity runs the plain-key path end to end.
import {
  createPublicClient,
  custom,
  decodeDeployData,
  erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode,
  getAddress,
  hashTypedData,
  isAddressEqual,
  isErc6492Signature,
  parseErc6492Signature,
  recoverAddress,
  serializeErc6492Signature,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import type { SignInResult } from '../src/identity.ts'
import type { Store, StoreRedis } from '../src/store.ts'
import {
  WALLET_PROOF_LIFETIME_SECONDS,
  checkWalletProof,
  issueWalletChallenge,
  recipientIsOwn,
  walletProofTypes,
  type WalletProofReader,
  type WalletProofTypedData,
} from '../src/walletProof.ts'

const CHAIN_ID = 84532
const vault: Address = '0x955859177B4Ef1229EB53Ad3D0398d3773eEA0fa'
const otherVault = getAddress('0x00000000000000000000000000000000000fa017')
const giftId = 9n
const now = 1_800_000_000n
const outside = privateKeyToAccount(`0x${'71'.repeat(32)}`)
const stranger = privateKeyToAccount(`0x${'72'.repeat(32)}`)
const walletOwner = privateKeyToAccount(`0x${'73'.repeat(32)}`)
const deployedSmartWallet = getAddress('0x00000000000000000000000000000000005afe01')
const undeployedSmartWallet = getAddress('0x00000000000000000000000000000000005afe02')
const factory = getAddress('0x0ba5ed0c6aa8c49038f819e587e2633c4a9f428a')
const factoryData: Hex = '0xdeadbeef'
const alice = `0x${'a1'.repeat(32)}`
const bob = `0x${'b0'.repeat(32)}`

type Fault = 'timeout' | 'drop' | 'replay' | 'null'
type Op = 'eval' | 'get' | 'set'

// Holds strings with a TTL, and runs GETDEL for the one script walletProof.ts sends.
class FakeRedis {
  readonly strings = new Map<string, { value: string; expiresAt: number | undefined }>()
  readonly ttls = new Map<string, number>()
  clock = 0
  requests = 0
  private faults: Array<{ fault: Fault; op: Op }> = []

  fail(fault: Fault, op: Op): this {
    this.faults.push({ fault, op })
    return this
  }

  eval = async (script: string, keys: string[]) =>
    this.apply('eval', () => {
      if (script !== "#!lua flags=allow-key-locking\nreturn redis.call('GETDEL', KEYS[1])") {
        throw new Error('unexpected script')
      }
      const key = keys[0] ?? ''
      const value = this.read(key)
      this.strings.delete(key)
      return value
    })

  evalsha = async () => {
    throw new Error('NOSCRIPT')
  }

  get = async (key: string) => this.apply('get', () => this.read(key))

  set = async (key: string, value: string, opts?: { nx?: boolean; ex?: number }) =>
    this.apply('set', () => {
      if (opts?.nx === true && this.read(key) !== null) return null
      this.strings.set(key, { value, expiresAt: opts?.ex === undefined ? undefined : this.clock + opts.ex * 1_000 })
      if (opts?.ex !== undefined) this.ttls.set(key, opts.ex)
      return 'OK'
    })

  private async apply(op: Op, run: () => unknown): Promise<unknown> {
    this.requests += 1
    const index = this.faults.findIndex((f) => f.op === op)
    const fault = index >= 0 ? this.faults.splice(index, 1)[0]?.fault : undefined
    await Promise.resolve()
    switch (fault) {
      case 'timeout':
        throw new Error('The operation was aborted due to timeout')
      case 'drop':
        run()
        throw new Error('fetch failed')
      case 'replay':
        run()
        return run()
      case 'null':
        run()
        return null
      default:
        return run()
    }
  }

  read(key: string): string | null {
    const entry = this.strings.get(key)
    if (entry === undefined) return null
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.clock) {
      this.strings.delete(key)
      return null
    }
    return entry.value
  }
}

function fakeStore(): { fake: FakeRedis; store: Store } {
  const fake = new FakeRedis()
  return { fake, store: { redis: fake as unknown as StoreRedis, prefix: 'moi:t:' } }
}

type SmartWallet = { owner: PrivateKeyAccount; deployed: boolean }
const smartWallets = new Map<Address, SmartWallet>([
  [deployedSmartWallet, { owner: walletOwner, deployed: true }],
  [undeployedSmartWallet, { owner: walletOwner, deployed: false }],
])

// The validator contract's rule, for the addresses this file knows: a smart wallet (deployed, or deployed
// for the call by its 6492 wrapper) is valid when its owner signed the hash; any other address must be the
// signer itself.
async function validatorSays(signer: Address, hash: Hex, signature: Hex): Promise<boolean> {
  let inner = signature
  let deployedByWrapper = false
  if (isErc6492Signature(signature)) {
    const unwrapped = parseErc6492Signature(signature)
    inner = unwrapped.signature
    deployedByWrapper =
      unwrapped.address !== undefined && isAddressEqual(unwrapped.address, factory) && unwrapped.data === factoryData
  }
  try {
    const recovered = await recoverAddress({ hash, signature: inner })
    const wallet = smartWallets.get(getAddress(signer))
    if (wallet === undefined) return isAddressEqual(recovered, signer)
    return (wallet.deployed || deployedByWrapper) && isAddressEqual(recovered, wallet.owner.address)
  } catch {
    return false
  }
}

function fakeChain(chainId = CHAIN_ID): { client: WalletProofReader; methods: string[] } {
  const methods: string[] = []
  const client = createPublicClient({
    chain: baseSepolia,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        methods.push(method)
        if (method === 'eth_chainId') return toHex(chainId)
        if (method === 'eth_call') {
          const [call] = params as [{ data: Hex }]
          const { args } = decodeDeployData({
            abi: erc6492SignatureValidatorAbi,
            bytecode: erc6492SignatureValidatorByteCode,
            data: call.data,
          })
          const [signer, hash, signature] = args as readonly [Address, Hex, Hex]
          return (await validatorSays(signer, hash, signature)) ? '0x01' : '0x00'
        }
        throw new Error(`unexpected ${method}`)
      },
    }),
  })
  return { client, methods }
}

const challenge = (wallet: Address, identityHash = alice) => ({ chainId: CHAIN_ID, vault, giftId, wallet, identityHash })

async function issue(store: Store, wallet: Address, identityHash = alice): Promise<WalletProofTypedData> {
  const typed = await issueWalletChallenge(store, challenge(wallet, identityHash), now)
  if (typed === 'store_unavailable') throw new Error('the fake store refused a challenge')
  return typed
}

function answer(typed: WalletProofTypedData, signature: Hex, identityHash = alice) {
  return { ...challenge(typed.message.wallet, identityHash), nonce: typed.message.nonce, expiresAt: typed.message.expiresAt, signature }
}

const signedBy = (account: PrivateKeyAccount, typed: WalletProofTypedData) => account.signTypedData(typed)
// A smart wallet's owner signs the EIP-712 digest itself; the wallet contract checks that owner.
const ownerSigns = (typed: WalletProofTypedData) => walletOwner.sign({ hash: hashTypedData(typed) })

describe('issueWalletChallenge', () => {
  it('stores a fresh nonce under the per-gift tag for 300 seconds and returns the message to sign', async () => {
    const { fake, store } = fakeStore()
    const typed = await issue(store, outside.address)
    expect(typed.message.nonce).toMatch(/^0x[0-9a-f]{64}$/)
    expect(typed).toEqual({
      domain: { name: 'Moi wallet proof', version: '1', chainId: CHAIN_ID, verifyingContract: vault },
      types: walletProofTypes,
      primaryType: 'WalletProof',
      message: { giftId, wallet: outside.address, nonce: typed.message.nonce, expiresAt: now + 300n },
    })
    const key = `moi:t:{g:${CHAIN_ID}:${vault.toLowerCase()}:${giftId}}:wp:${typed.message.nonce}`
    expect(JSON.parse(fake.read(key) ?? 'null')).toEqual({
      wallet: outside.address,
      identityHash: alice,
      expiresAt: String(now + WALLET_PROOF_LIFETIME_SECONDS),
    })
    expect(fake.ttls.get(key)).toBe(300)
  })

  it('draws a new random nonce every time', async () => {
    const { store } = fakeStore()
    const nonces = new Set<string>()
    for (let i = 0; i < 20; i += 1) nonces.add((await issue(store, outside.address)).message.nonce)
    expect(nonces.size).toBe(20)
  })

  it('settles a lost or replayed write by reading the challenge back', async () => {
    for (const fault of ['drop', 'replay', 'null'] as const) {
      const { fake, store } = fakeStore()
      fake.fail(fault, 'set')
      expect(await issueWalletChallenge(store, challenge(outside.address), now)).not.toBe('store_unavailable')
    }
  })

  it("is 'store_unavailable' when the write never landed or the store cannot be read", async () => {
    const { fake, store } = fakeStore()
    fake.fail('timeout', 'set')
    expect(await issueWalletChallenge(store, challenge(outside.address), now)).toBe('store_unavailable')
    fake.fail('timeout', 'set').fail('timeout', 'get')
    expect(await issueWalletChallenge(store, challenge(outside.address), now)).toBe('store_unavailable')
  })

  it('throws on malformed input before any request', async () => {
    const { fake, store } = fakeStore()
    const bad = [
      { ...challenge(outside.address), chainId: 0 },
      { ...challenge(outside.address), vault: '0x1234' as Address },
      { ...challenge(outside.address), giftId: -1n },
      { ...challenge(outside.address), giftId: 9 as unknown as bigint },
      challenge('0x0000000000000000000000000000000000000000'),
      challenge(outside.address, '0x1234'),
    ]
    for (const c of bad) await expect(issueWalletChallenge(store, c, now)).rejects.toThrow(TypeError)
    await expect(issueWalletChallenge(store, challenge(outside.address), -1n)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(0)
  })
})

describe('checkWalletProof', () => {
  it("accepts a plain key's answer once, then 'unknown_or_used', because GETDEL takes it", async () => {
    const { fake, store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address)
    const proof = answer(typed, await signedBy(outside, typed))
    expect(await checkWalletProof({ store, client }, proof, now + 10n)).toBe('ok')
    expect(fake.strings.size).toBe(0)
    expect(await checkWalletProof({ store, client }, proof, now + 10n)).toBe('unknown_or_used')
  })

  it("refuses a signature by another key as 'bad_signature', and the challenge is spent", async () => {
    const { store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address)
    expect(await checkWalletProof({ store, client }, answer(typed, await signedBy(stranger, typed)), now)).toBe(
      'bad_signature',
    )
    expect(await checkWalletProof({ store, client }, answer(typed, await signedBy(outside, typed)), now)).toBe(
      'unknown_or_used',
    )
  })

  it("refuses an answer from another signed-in person as 'wrong_identity'", async () => {
    const { store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address, alice)
    const proof = answer(typed, await signedBy(outside, typed), bob)
    expect(await checkWalletProof({ store, client }, proof, now)).toBe('wrong_identity')
  })

  it("is 'expired' one second past expiresAt in chain time, and good at expiresAt itself", async () => {
    const { store } = fakeStore()
    const { client } = fakeChain()
    const late = await issue(store, outside.address)
    const lastSecond = await issue(store, outside.address)
    const expiresAt = now + WALLET_PROOF_LIFETIME_SECONDS
    expect(await checkWalletProof({ store, client }, answer(late, await signedBy(outside, late)), expiresAt + 1n)).toBe(
      'expired',
    )
    expect(
      await checkWalletProof({ store, client }, answer(lastSecond, await signedBy(outside, lastSecond)), expiresAt),
    ).toBe('ok')
  })

  it("is 'unknown_or_used' for a nonce never issued, another gift or vault, or a changed wallet or expiry", async () => {
    const { fake, store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address)
    const proof = answer(typed, await signedBy(outside, typed))
    const misses = [
      { ...proof, nonce: `0x${'0f'.repeat(32)}` as Hex },
      { ...proof, giftId: giftId + 1n },
      { ...proof, vault: otherVault },
      { ...proof, chainId: 8453 },
    ]
    const { client: mainnet } = fakeChain(8453)
    for (const miss of misses) {
      expect(await checkWalletProof({ store, client: miss.chainId === 8453 ? mainnet : client }, miss, now)).toBe(
        'unknown_or_used',
      )
    }
    expect(fake.strings.size).toBe(1)
    const changedWallet = await issue(store, outside.address)
    expect(
      await checkWalletProof({ store, client }, { ...answer(changedWallet, '0x01'), wallet: stranger.address }, now),
    ).toBe('unknown_or_used')
    const changedExpiry = await issue(store, outside.address)
    const later = { ...answer(changedExpiry, await signedBy(outside, changedExpiry)), expiresAt: now + 3_600n }
    expect(await checkWalletProof({ store, client }, later, now)).toBe('unknown_or_used')
  })

  it("refuses a signature made under another vault's domain as 'bad_signature'", async () => {
    const { store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address)
    const elsewhere = await outside.signTypedData({ ...typed, domain: { ...typed.domain, verifyingContract: otherVault } })
    expect(await checkWalletProof({ store, client }, answer(typed, elsewhere), now)).toBe('bad_signature')
  })

  it('accepts a deployed smart wallet through ERC-1271 when its owner signed, and refuses a stranger', async () => {
    const { store } = fakeStore()
    const { client, methods } = fakeChain()
    const typed = await issue(store, deployedSmartWallet)
    expect(await checkWalletProof({ store, client }, answer(typed, await ownerSigns(typed)), now)).toBe('ok')
    expect(methods).toContain('eth_call')
    const again = await issue(store, deployedSmartWallet)
    const byStranger = await stranger.sign({ hash: hashTypedData(again) })
    expect(await checkWalletProof({ store, client }, answer(again, byStranger), now)).toBe('bad_signature')
  })

  it('accepts a smart wallet not yet deployed when its ERC-6492 signature carries the deploy call', async () => {
    const { store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, undeployedSmartWallet)
    const wrapped = serializeErc6492Signature({ address: factory, data: factoryData, signature: await ownerSigns(typed) })
    expect(await checkWalletProof({ store, client }, answer(typed, wrapped), now)).toBe('ok')
    const bare = await issue(store, undeployedSmartWallet)
    expect(await checkWalletProof({ store, client }, answer(bare, await ownerSigns(bare)), now)).toBe('bad_signature')
  })

  it("is 'store_unavailable' when the take fails or the stored value does not parse", async () => {
    const { fake, store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address)
    const proof = answer(typed, await signedBy(outside, typed))
    fake.fail('timeout', 'eval')
    expect(await checkWalletProof({ store, client }, proof, now)).toBe('store_unavailable')

    const corrupt = await issue(store, outside.address)
    const key = [...fake.strings.keys()].find((k) => k.endsWith(corrupt.message.nonce)) ?? ''
    fake.strings.set(key, { value: JSON.stringify({ wallet: outside.address, identityHash: alice }), expiresAt: undefined })
    expect(await checkWalletProof({ store, client }, answer(corrupt, await signedBy(outside, corrupt)), now)).toBe(
      'store_unavailable',
    )
  })

  it('never accepts twice when a take whose reply was lost is replayed', async () => {
    const { fake, store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address)
    fake.fail('replay', 'eval')
    expect(await checkWalletProof({ store, client }, answer(typed, await signedBy(outside, typed)), now)).toBe(
      'unknown_or_used',
    )
  })

  it("refuses with 'bad_signature' on an RPC for another chain, keeping the challenge for a retry", async () => {
    const { store } = fakeStore()
    const typed = await issue(store, outside.address)
    const proof = answer(typed, await signedBy(outside, typed))
    expect(await checkWalletProof({ store, client: fakeChain(8453).client }, proof, now)).toBe('bad_signature')
    expect(await checkWalletProof({ store, client: fakeChain().client }, proof, now)).toBe('ok')
  })

  it("refuses a malformed or oversized signature as 'bad_signature' with no request at all", async () => {
    const { fake, store } = fakeStore()
    const { client, methods } = fakeChain()
    const typed = await issue(store, outside.address)
    const before = fake.requests
    for (const signature of ['0x', '0x123', 'deadbeef', '0xzz', `0x${'ab'.repeat(8_193)}`]) {
      expect(await checkWalletProof({ store, client }, answer(typed, signature as Hex), now)).toBe('bad_signature')
    }
    expect(fake.requests).toBe(before)
    expect(methods).toEqual([])
  })

  it('throws on a malformed nonce, expiry or chain time before any request', async () => {
    const { fake, store } = fakeStore()
    const { client } = fakeChain()
    const typed = await issue(store, outside.address)
    const proof = answer(typed, await signedBy(outside, typed))
    const before = fake.requests
    await expect(checkWalletProof({ store, client }, { ...proof, nonce: '0x12' }, now)).rejects.toThrow(TypeError)
    await expect(checkWalletProof({ store, client }, { ...proof, expiresAt: -1n }, now)).rejects.toThrow(TypeError)
    await expect(checkWalletProof({ store, client }, proof, 2n ** 64n)).rejects.toThrow(TypeError)
    expect(fake.requests).toBe(before)
  })
})

describe('recipientIsOwn', () => {
  const signIn: SignInResult = {
    kind: 'ok',
    identityHash: alice as Hex,
    provider: 'email',
    wallets: [deployedSmartWallet],
  }

  it('is true for one of the sign-in wallets, in any letter case', () => {
    expect(recipientIsOwn(signIn, deployedSmartWallet)).toBe(true)
    expect(recipientIsOwn(signIn, deployedSmartWallet.toLowerCase() as Address)).toBe(true)
  })

  it("is true for an outside wallet only with an 'ok' proof for exactly that wallet and this person", () => {
    const ok = { wallet: outside.address, identityHash: alice, result: 'ok' as const }
    expect(recipientIsOwn(signIn, outside.address, ok)).toBe(true)
    expect(recipientIsOwn(signIn, outside.address, { ...ok, identityHash: alice.toUpperCase().replace('0X', '0x') })).toBe(
      true,
    )
    expect(recipientIsOwn(signIn, outside.address, { ...ok, wallet: stranger.address })).toBe(false)
    expect(recipientIsOwn(signIn, outside.address, { ...ok, identityHash: bob })).toBe(false)
    for (const result of ['expired', 'unknown_or_used', 'wrong_identity', 'bad_signature', 'store_unavailable'] as const) {
      expect(recipientIsOwn(signIn, outside.address, { ...ok, result })).toBe(false)
    }
  })

  it('is false without a proof, for a refused sign-in, and for a recipient that is not a valid address', () => {
    expect(recipientIsOwn(signIn, outside.address)).toBe(false)
    const ok = { wallet: deployedSmartWallet, identityHash: alice, result: 'ok' as const }
    expect(recipientIsOwn({ kind: 'refuse', reason: 'invalid_token' }, deployedSmartWallet, ok)).toBe(false)
    expect(recipientIsOwn(signIn, '0x00000000000000000000000000000000005AFE01' as Address)).toBe(false)
    expect(recipientIsOwn(signIn, 'not an address' as Address, ok)).toBe(false)
  })
})
