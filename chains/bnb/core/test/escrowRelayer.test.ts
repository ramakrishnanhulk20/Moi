// Not covered here: a real node, the real private RPC or the deployed vault. The public client, the node and the
// private endpoint are fakes that answer the calls the relayer makes and mine what they are sent, so this proves
// the relayer's order of operations, its caps, its routes and the transactions it signs, not how BSC or 48 Club's
// pool behaves. A separate dry run, not part of this suite, plans a claim and a purchase against the live vault
// without sending. The stores are the in-process memory store; cross-process locking needs the shared Upstash store.
import { readFileSync } from 'node:fs'
import {
  CallExecutionError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  ExecutionRevertedError,
  getAddress,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  RpcRequestError,
  slice,
  toFunctionSelector,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  zeroAddress,
  type AbiParameter,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionSerialized,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import type { GiftValueReading } from '@moi/escrow/adapter'
import { SPONSOR_GAS_FLOOR_USD8 } from '@moi/escrow/gate'
import { currentVault, vaultsOn } from '@moi/escrow/registry'
import { termsHash } from '@moi/escrow/typedData'
import { bStockGiftVaultAbi } from '../src/escrow/abi.ts'
import { createPrivateRpc, PrivateRpcError, privateRpcUrlFrom, type PrivateRpc, type PrivateRpcCheck } from '../src/escrow/privateRpc.ts'
import {
  buyAndGiftCallData,
  createEscrowRelayer,
  DEFAULT_GAS_CAPS,
  ESCROW_SELECTORS,
  paddedGasLimit,
  permit2Payment,
  PURCHASE_SHARE_PERCENT,
  refusedBeforeSend,
  SENDER_SHARE_DIVISOR,
  SPONSOR_FLOOR_USD8,
  type BuyToRelay,
  type EscrowRelayer,
} from '../src/escrow/relayer.ts'
import { createMemoryStore, keys, type KvStore } from '../src/store.ts'

const vector = JSON.parse(readFileSync(new URL('../../contracts/test/vectors/v3-bnb.json', import.meta.url), 'utf8'))

const VAULT = currentVault(56)?.address as Address
const FIRST_VAULT = vaultsOn(56).find((v) => v.generation === 'v1-bnb')?.address as Address
const relayerAccount = privateKeyToAccount(generatePrivateKey())
const RELAYER = relayerAccount.address
const SENDER = getAddress('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266')
const RECIPIENT = getAddress('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc')
const NOW = 1_794_700_000n
const DAY = new Date(Number(NOW) * 1000).toISOString().slice(0, 10)
const GAS_PRICE = 50_000_000n
const GAS_USED = 100_000n
const AMOUNT = 2_964_217_000_000_000n
const SIG = vector.claim.signature as Hex
const PRICED: GiftValueReading = { kind: 'priced', perSlotUsd8: 10_000_000_000n, totalUsd8: 10_000_000_000n }

const VECTOR_BUY: BuyToRelay = {
  terms: {
    token: vector.terms.token,
    slots: Number(vector.terms.slots),
    opensAt: BigInt(vector.terms.opensAt),
    expiry: BigInt(vector.terms.expiry),
    gateToken: vector.terms.gateToken,
    gateMin: BigInt(vector.terms.gateMin),
    claimKey: vector.terms.claimKey,
  },
  note: vector.note,
  keyProof: vector.keyProof.signature,
  buy: { payer: vector.buy.payer, amountIn: BigInt(vector.buy.amountIn), minStockOut: BigInt(vector.buy.minStockOut), deadline: BigInt(vector.buy.deadline) },
  routerCallData: vector.routerCallData,
  permitNonce: BigInt(vector.permit2.nonce),
  permitSignature: vector.permit2.signature,
  serverOk: vector.serverOk.signature,
}

const fresh = () => privateKeyToAccount(generatePrivateKey()).address
const buyFor = (payer: Address, claimKey: Address = fresh()): BuyToRelay => ({
  ...VECTOR_BUY,
  terms: { ...VECTOR_BUY.terms, claimKey },
  buy: { ...VECTOR_BUY.buy, payer },
})

function revertError(name: string): Error {
  const data = encodeErrorResult({ abi: bStockGiftVaultAbi, errorName: name as 'BadServerOk' })
  const rpc = new RpcRequestError({ body: {}, error: { code: 3, message: 'execution reverted', data }, url: 'http://fake-node' })
  return new CallExecutionError(new ExecutionRevertedError({ cause: rpc, message: 'execution reverted' }), { to: VAULT })
}

function vaultLog(eventName: string, args: Record<string, unknown>) {
  const item = bStockGiftVaultAbi.find((e) => e.type === 'event' && e.name === eventName)
  if (item === undefined || item.type !== 'event') throw new Error(`no event ${eventName}`)
  const topics = encodeEventTopics({ abi: bStockGiftVaultAbi, eventName: eventName as 'GiftClaimed', args: args as never })
  const plain: AbiParameter[] = item.inputs.filter((input) => !input.indexed)
  return { address: VAULT, topics, data: encodeAbiParameters(plain, plain.map((input) => args[input.name ?? ''])), removed: false }
}

type Mining = 'now' | 'never' | 'revert'

// A node, a vault and a private endpoint in one fake. A send is mined at once unless its route's mining is 'never';
// a mined call gets the vault event its function emits. The public pending count moves for public sends only, as a
// private send is invisible to the public node until it lands. `order` records each step the relayer takes.
function fakeChain(o: { estimate?: bigint; revert?: string; publicMining?: Mining; privateMining?: Mining; verify?: PrivateRpcCheck; privateAnswer?: 'accept' | 'unknown' } = {}) {
  const order: string[] = []
  const publicSent: Hex[] = []
  const privateSent: Hex[] = []
  const receipts = new Map<Hex, unknown>()
  const state = { pending: 7, mined: 7, timestamp: NOW, estimate: o.estimate ?? 200_000n }
  const gift = { sender: SENDER, token: getAddress(vector.terms.token), claimKey: getAddress(vector.terms.claimKey), gateToken: zeroAddress, amountPerSlot: AMOUNT, gateMin: 0n, opensAt: 0n, expiry: NOW + 86_400n, slots: 1, claimed: 0, state: 1, note: '0x' as Hex }

  function logsFor(raw: Hex) {
    const call = decodeFunctionData({ abi: bStockGiftVaultAbi, data: parseTransaction(raw).data as Hex })
    if (call.functionName === 'claim') return [vaultLog('GiftClaimed', { giftId: call.args[0], recipient: call.args[1], submitter: RELAYER, amount: AMOUNT, claimedSoFar: 1 })]
    if (call.functionName === 'decline') return [vaultLog('GiftDeclined', { giftId: call.args[0], sender: gift.sender, amount: AMOUNT })]
    if (call.functionName === 'refund') return [vaultLog('GiftRefunded', { giftId: call.args[0], sender: gift.sender, amount: AMOUNT, unclaimedSlots: 1 })]
    if (call.functionName === 'buyAndGift') {
      const [t, , , b] = call.args
      return [
        vaultLog('GiftCreated', { giftId: 9n, token: t.token, sender: b.payer, claimKey: t.claimKey, amountPerSlot: AMOUNT, slots: t.slots, opensAt: t.opensAt, expiry: t.expiry, gateToken: t.gateToken, gateMin: t.gateMin }),
        vaultLog('GiftBought', { giftId: 9n, payer: b.payer, amountIn: b.amountIn, received: AMOUNT * BigInt(t.slots), remainder: 0n }),
      ]
    }
    return []
  }
  function mine(raw: Hex, mining: Mining = 'now') {
    const hash = keccak256(raw)
    if (mining === 'never') return hash
    const tx = parseTransaction(raw)
    state.mined = Math.max(state.mined, (tx.nonce ?? 0) + 1)
    state.pending = Math.max(state.pending, state.mined)
    receipts.set(hash, { status: mining === 'revert' ? 'reverted' : 'success', transactionHash: hash, blockNumber: 101n, gasUsed: GAS_USED, effectiveGasPrice: tx.gasPrice, logs: mining === 'revert' ? [] : logsFor(raw) })
    return hash
  }

  const client = {
    chain: bsc,
    getChainId: async () => 56,
    getBlock: async () => ({ number: 100n, timestamp: state.timestamp }),
    call: async () => {
      order.push('simulate')
      if (o.revert !== undefined) throw revertError(o.revert)
      return { data: undefined }
    },
    estimateGas: async () => {
      order.push('estimate')
      return state.estimate
    },
    getGasPrice: async () => GAS_PRICE,
    getTransactionCount: async ({ blockTag }: { blockTag?: string }) => (blockTag === 'latest' ? state.mined : state.pending),
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const receipt = receipts.get(hash)
      if (receipt === undefined) throw new TransactionReceiptNotFoundError({ hash })
      return receipt
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (!publicSent.some((raw) => keccak256(raw) === hash)) throw new TransactionNotFoundError({ hash })
      return { hash }
    },
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName !== 'getGift') throw new Error(`unexpected read ${functionName}`)
      return { ...gift }
    },
  } as unknown as PublicClient
  const walletClient = {
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
      order.push('send:public')
      publicSent.push(serializedTransaction)
      state.pending = Math.max(state.pending, (parseTransaction(serializedTransaction).nonce ?? 0) + 1)
      return mine(serializedTransaction, o.publicMining)
    },
  }
  const privateRpc: PrivateRpc = {
    host: 'rpc.48.club',
    verify: async () => {
      order.push('verify')
      return o.verify ?? 'ok'
    },
    send: async (raw) => {
      order.push('send:private')
      const again = privateSent.includes(raw)
      privateSent.push(raw)
      if (o.privateAnswer === 'unknown') return { kind: 'unknown', detail: 'timed out' }
      if (again) return { kind: 'held' }
      return { kind: 'accepted', hash: mine(raw, o.privateMining) }
    },
  }
  return { client, walletClient, privateRpc, order, publicSent, privateSent, receipts, state, gift, mine }
}

type Chain = ReturnType<typeof fakeChain>

function relayerFor(chain: Chain, over: Partial<Parameters<typeof createEscrowRelayer>[0]> & { value?: GiftValueReading } = {}) {
  const store = over.store ?? createMemoryStore()
  const relayer = createEscrowRelayer({
    account: relayerAccount,
    client: chain.client,
    walletClient: chain.walletClient,
    privateRpc: chain.privateRpc,
    vault: VAULT,
    store,
    maxGasPriceWei: 3_000_000_000n,
    dailyCapWei: 10n ** 18n,
    slotValue: async () => over.value ?? PRICED,
    allowMemoryStore: true,
    receiptTimeoutMs: 50,
    receiptPollMs: 1,
    ...over,
  })
  return { relayer, store }
}

async function locked<T>(relayer: EscrowRelayer, fn: Parameters<EscrowRelayer['withRelayerLock']>[0]): Promise<T> {
  const result = await relayer.withRelayerLock(fn)
  if (!result.ran) throw new Error(`lock not taken: ${result.reason}`)
  return result.value as T
}

const claimOf = (giftId = 7n) => ({ giftId, recipient: RECIPIENT, keySignature: SIG, deadline: NOW + 300n, approval: vector.approval.signature as Hex })

async function signerOf(raw: Hex): Promise<Address> {
  return getAddress(await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized }))
}

describe('payment and call data against v3-bnb.json', () => {
  it('encodes payment as abi.encode(nonce, signature), byte for byte as the vector', () => {
    expect(permit2Payment(BigInt(vector.permit2.nonce), vector.permit2.signature)).toBe(vector.permit2.payment)
    expect(() => permit2Payment(1n << 256n, vector.permit2.signature)).toThrow(RangeError)
    expect(() => permit2Payment(1n, '0x1234')).toThrow(RangeError)
  })

  it('builds buyAndGift under its pinned selector, and it decodes back to the vector terms, route and payment', () => {
    const data = buyAndGiftCallData(VECTOR_BUY)
    expect(slice(data, 0, 4)).toBe(ESCROW_SELECTORS.buyAndGift)
    const call = decodeFunctionData({ abi: bStockGiftVaultAbi, data })
    if (call.functionName !== 'buyAndGift') throw new Error('not buyAndGift')
    const [t, note, keyProof, b, routerCallData, payment, serverOk] = call.args
    expect(termsHash(t, note)).toBe(vector.termsHash)
    expect(keccak256(routerCallData)).toBe(vector.route)
    expect(payment).toBe(vector.permit2.payment)
    expect(b).toEqual(VECTOR_BUY.buy)
    expect([keyProof, serverOk]).toEqual([vector.keyProof.signature, vector.serverOk.signature])
  })

  it('refuses router bytes for any other function, an empty payment signature and a high-s ServerOk', () => {
    expect(() => buyAndGiftCallData({ ...VECTOR_BUY, routerCallData: `0x12345678${'00'.repeat(32)}` })).toThrow(TypeError)
    expect(() => buyAndGiftCallData({ ...VECTOR_BUY, permitSignature: '0x' })).toThrow(RangeError)
    const r = slice(vector.serverOk.signature, 0, 32)
    const highS = `0x${(0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n - 1n).toString(16)}`
    expect(() => buyAndGiftCallData({ ...VECTOR_BUY, serverOk: `${r}${highS.slice(2)}1b` as Hex })).toThrow(TypeError)
  })

  it('pins the four selectors to the generated ABI, with claim in the version 3 argument order', () => {
    for (const [name, selector] of Object.entries(ESCROW_SELECTORS)) {
      const item = bStockGiftVaultAbi.find((i) => i.type === 'function' && i.name === name)
      expect(item?.type === 'function' ? toFunctionSelector(item) : null).toBe(selector)
    }
    const claim = bStockGiftVaultAbi.find((i) => i.type === 'function' && i.name === 'claim')
    expect(claim?.type === 'function' && claim.inputs.map((i) => i.name)).toEqual(['giftId', 'recipient', 'keySignature', 'approverSignature', 'deadline'])
  })
})

describe('the private RPC', () => {
  function fakeFetch(answer: (method: string) => { status?: number; body?: unknown; fails?: boolean }) {
    const seen: { url: string; init: RequestInit; method: string }[] = []
    const impl = (async (url: string, init: RequestInit) => {
      const method = JSON.parse(String(init.body)).method as string
      seen.push({ url, init, method })
      const a = answer(method)
      if (a.fails) throw new TypeError('fetch failed')
      return new Response(JSON.stringify(a.body), { status: a.status ?? 200 })
    }) as unknown as typeof fetch
    return { impl, seen }
  }
  const ok = (result: unknown) => ({ body: { jsonrpc: '2.0', id: 1, result } })
  const err = (message: string) => ({ body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message } } })

  it('reads BNB_PRIVATE_RPC only: missing or empty is null, and anything but a plain https URL throws', () => {
    expect(privateRpcUrlFrom({})).toBeNull()
    expect(privateRpcUrlFrom({ BNB_PRIVATE_RPC: '' })).toBeNull()
    expect(privateRpcUrlFrom({ BNB_PRIVATE_RPC_URL: 'https://rpc.48.club' })).toBeNull()
    expect(privateRpcUrlFrom({ BNB_PRIVATE_RPC: 'https://rpc.48.club' })).toBe('https://rpc.48.club/')
    for (const bad of ['http://rpc.48.club', 'https://user:pw@rpc.48.club', 'https://rpc.48.club/#x', 'rpc.48.club']) {
      expect(() => privateRpcUrlFrom({ BNB_PRIVATE_RPC: bad })).toThrow(PrivateRpcError)
    }
  })

  it('passes verify only for chain 56 and the 48 Club answer to its 0x48 check, and keeps a pass', async () => {
    const good = fakeFetch((m) => (m === 'eth_chainId' ? ok('0x38') : ok('0x30')))
    const rpc = createPrivateRpc('https://rpc.48.club', { fetchImpl: good.impl })
    expect(await rpc.verify()).toBe('ok')
    expect(await rpc.verify()).toBe('ok')
    expect(good.seen.map((s) => s.method)).toEqual(['eth_chainId', 'eth_call'])
    expect(good.seen.every((s) => s.init.redirect === 'error')).toBe(true)
    const publicNode = fakeFetch((m) => (m === 'eth_chainId' ? ok('0x38') : ok('0x')))
    expect(await createPrivateRpc('https://bsc-dataseed.bnbchain.org', { fetchImpl: publicNode.impl }).verify()).toBe('not_private')
    const otherChain = fakeFetch(() => ok('0x1'))
    expect(await createPrivateRpc('https://rpc.48.club', { fetchImpl: otherChain.impl }).verify()).toBe('wrong_chain')
    const down = fakeFetch(() => ({ fails: true }))
    expect(await createPrivateRpc('https://rpc.48.club', { fetchImpl: down.impl }).verify()).toBe('unreachable')
  })

  it('answers each send for what the endpoint said, and accepts only the hash of the bytes sent', async () => {
    const raw = (await relayerAccount.signTransaction({ type: 'legacy', chainId: 56, to: VAULT, value: 0n, data: '0x', gas: 21_000n, gasPrice: 1n, nonce: 0 })).toLowerCase() as Hex
    const send = (answer: Parameters<typeof fakeFetch>[0]) => createPrivateRpc('https://rpc.48.club', { fetchImpl: fakeFetch(answer).impl }).send(raw)
    expect(await send(() => ok(keccak256(raw)))).toEqual({ kind: 'accepted', hash: keccak256(raw) })
    expect(await send(() => err('already known'))).toEqual({ kind: 'held' })
    expect(await send(() => err('nonce too low'))).toEqual({ kind: 'nonce_used' })
    expect((await send(() => err('[private transaction service] require GasPrice=100, Provide=1'))).kind).toBe('refused')
    expect((await send(() => ({ status: 429, body: {} }))).kind).toBe('refused')
    expect((await send(() => ({ status: 502, body: {} }))).kind).toBe('unknown')
    expect((await send(() => ok(`0x${'ab'.repeat(32)}`))).kind).toBe('unknown')
    expect((await send(() => ({ fails: true }))).kind).toBe('unknown')
  })
})

describe('relayed purchases', () => {
  it('refuses when no private RPC is configured, before it simulates, verifies, reserves or stores anything', async () => {
    const chain = fakeChain()
    const { relayer, store } = relayerFor(chain, { privateRpc: null })
    const result = await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    expect(result).toMatchObject({ kind: 'refused', code: 'no_private_rpc' })
    expect(relayer.refusedBeforeSend('no_private_rpc')).toBe(true)
    expect(chain.order).toEqual([])
    expect(await store.get(keys.escrowPurchase(VAULT, VECTOR_BUY.terms.claimKey))).toBeNull()
    expect(await store.get(keys.relayerNonce(RELAYER))).toBeNull()
  })

  it('refuses an endpoint that fails the 48 Club check, before it simulates', async () => {
    const chain = fakeChain({ verify: 'not_private' })
    const { relayer } = relayerFor(chain)
    expect(await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))).toMatchObject({ code: 'no_private_rpc' })
    expect(chain.order).toEqual(['verify'])
  })

  it('simulates at the latest block, then sends only through the private RPC, and proves it by GiftCreated and GiftBought', async () => {
    const chain = fakeChain()
    const { relayer } = relayerFor(chain)
    const result = await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    expect(result).toMatchObject({ kind: 'sent', reused: false, bought: { giftId: 9n, amountIn: VECTOR_BUY.buy.amountIn, received: AMOUNT * 3n } })
    expect(chain.order).toEqual(['verify', 'simulate', 'estimate', 'send:private'])
    expect(chain.publicSent).toEqual([])
    const tx = parseTransaction(chain.privateSent[0] as Hex)
    expect(tx.data).toBe(buyAndGiftCallData(VECTOR_BUY))
    expect(tx.gas).toBe(paddedGasLimit(200_000n))
  })

  it('sends nothing when the simulation reverts, and names the vault error', async () => {
    const chain = fakeChain({ revert: 'ServerOkExpired' })
    const { relayer, store } = relayerFor(chain)
    expect(await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))).toEqual({ kind: 'refused', code: 'simulation_failed', detail: 'ServerOkExpired' })
    expect(chain.privateSent).toEqual([])
    expect(await store.get(keys.escrowSpent(VAULT, DAY))).toBeNull()
  })

  it('relays one purchase per claim key: a second request finds the first while it is out and after it lands', async () => {
    const chain = fakeChain({ privateMining: 'never' })
    const { relayer } = relayerFor(chain)
    const first = await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    expect(first).toMatchObject({ kind: 'refused', code: 'timeout' })
    const hash = keccak256(chain.privateSent[0] as Hex)
    const steps = chain.order.length
    expect(await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))).toEqual({ kind: 'refused', code: 'in_flight', detail: hash })
    expect(chain.order.slice(steps)).toEqual(['verify'])
    chain.mine(chain.privateSent[0] as Hex)
    expect(await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))).toMatchObject({ kind: 'sent', hash, reused: true })
    expect(chain.privateSent).toHaveLength(1)
  })
})

describe('gas limits and the claim cap', () => {
  it('sets the claim cap above a 317,349 gas claim to a recipient with code, once the base, the payout reads and the pad are added', async () => {
    const worstEstimate = 317_349n + 21_000n + 106_600n
    expect(DEFAULT_GAS_CAPS.claim).toBeGreaterThan(paddedGasLimit(worstEstimate))
    const chain = fakeChain({ estimate: worstEstimate })
    const { relayer } = relayerFor(chain)
    expect(await locked(relayer, (lock) => relayer.relayClaim(lock, claimOf()))).toMatchObject({ kind: 'sent', claimed: { amount: AMOUNT } })
    expect(parseTransaction(chain.publicSent[0] as Hex).gas).toBe(paddedGasLimit(worstEstimate))
  })

  it('refuses a call whose padded estimate is above its kind cap, before anything is sent', async () => {
    const chain = fakeChain({ estimate: DEFAULT_GAS_CAPS.claim })
    const { relayer } = relayerFor(chain)
    const result = await locked(relayer, (lock) => relayer.relayClaim(lock, claimOf()))
    expect(result).toMatchObject({ kind: 'refused', code: 'simulation_failed' })
    expect(chain.publicSent).toEqual([])
  })
})

describe('day caps for this vault', () => {
  const cost = (estimate: bigint) => paddedGasLimit(estimate) * GAS_PRICE

  it('stops purchases at their share of the day while claims still go through', async () => {
    const chain = fakeChain({ estimate: 1_000_000n })
    const dailyCapWei = cost(1_000_000n) * 20n
    const { relayer, store } = relayerFor(chain, { dailyCapWei })
    const ceiling = (dailyCapWei * PURCHASE_SHARE_PERCENT) / 100n
    await store.incrBy(keys.escrowPurchaseSpent(VAULT, DAY), ceiling - cost(1_000_000n) + 1n, 60)
    expect(await locked(relayer, (lock) => relayer.relayBuy(lock, buyFor(fresh())))).toMatchObject({ kind: 'refused', code: 'daily_cap' })
    expect(chain.privateSent).toEqual([])
    chain.state.estimate = 200_000n
    expect(await locked(relayer, (lock) => relayer.relayClaim(lock, claimOf()))).toMatchObject({ kind: 'sent' })
  })

  it("stops one payer's purchases at a tenth of the day, and another payer still buys", async () => {
    const chain = fakeChain({ estimate: 1_000_000n })
    const dailyCapWei = cost(1_000_000n) * SENDER_SHARE_DIVISOR
    const { relayer, store } = relayerFor(chain, { dailyCapWei })
    const payer = fresh()
    expect(await locked(relayer, (lock) => relayer.relayBuy(lock, buyFor(payer)))).toMatchObject({ kind: 'sent' })
    expect(await store.get(keys.escrowSenderSpent(VAULT, payer, DAY))).toBe(String(GAS_USED * GAS_PRICE))
    const again = await locked<{ code?: string; detail?: string }>(relayer, (lock) => relayer.relayBuy(lock, buyFor(payer)))
    expect(again).toMatchObject({ code: 'daily_cap' })
    expect(again.detail).toContain('payer share')
    expect(await locked(relayer, (lock) => relayer.relayBuy(lock, buyFor(fresh())))).toMatchObject({ kind: 'sent' })
    expect(chain.privateSent).toHaveLength(2)
  })

  it('keeps the last fifth of the day for refunds', async () => {
    const chain = fakeChain()
    const dailyCapWei = cost(200_000n) * 100n
    const { relayer, store } = relayerFor(chain, { dailyCapWei })
    await store.incrBy(keys.escrowSpent(VAULT, DAY), (dailyCapWei * 80n) / 100n, 60)
    expect(await locked(relayer, (lock) => relayer.relayClaim(lock, claimOf()))).toMatchObject({ code: 'daily_cap' })
    expect(await locked(relayer, (lock) => relayer.relayRefund(lock, { giftId: 7n, sender: SENDER }))).toMatchObject({ kind: 'sent', refunded: { amount: AMOUNT } })
  })

  it("holds its $0.50 floor equal to @moi/escrow's gate, which it does not import", () => {
    expect(SPONSOR_FLOOR_USD8).toBe(SPONSOR_GAS_FLOOR_USD8)
  })

  it('pays for a decline or a refund only when a slot was worth at least $0.50 at creation', async () => {
    const below: GiftValueReading = { kind: 'priced', perSlotUsd8: 49_999_999n, totalUsd8: 49_999_999n }
    const chain = fakeChain()
    const low = relayerFor(chain, { value: below }).relayer
    expect(await locked(low, (lock) => low.relayRefund(lock, { giftId: 7n, sender: SENDER }))).toMatchObject({ code: 'not_sponsored' })
    expect(await locked(low, (lock) => low.relayDecline(lock, { giftId: 7n, keySignature: SIG, sender: SENDER }))).toMatchObject({ code: 'daily_cap' })
    expect(chain.publicSent).toEqual([])
    const floor = relayerFor(chain, { value: { kind: 'priced', perSlotUsd8: 50_000_000n, totalUsd8: 50_000_000n } }).relayer
    expect(await locked(floor, (lock) => floor.relayDecline(lock, { giftId: 7n, keySignature: SIG, sender: SENDER }))).toMatchObject({ kind: 'sent' })
  })
})

describe('only the version 3 vault, only the pinned calls', () => {
  it('refuses to be made for the first BNB vault or any address that is not the version 3 vault', () => {
    const chain = fakeChain()
    expect(() => relayerFor(chain, { vault: FIRST_VAULT })).toThrow(/not Moi's version 3 vault/)
    expect(() => relayerFor(chain, { vault: SENDER })).toThrow(/not Moi's version 3 vault/)
  })

  it('signs every call as a zero-value legacy transaction to the vault on chain 56 under its pinned selector, purchases private and the rest public', async () => {
    const chain = fakeChain()
    const { relayer } = relayerFor(chain)
    await locked(relayer, (lock) => relayer.relayClaim(lock, claimOf()))
    await locked(relayer, (lock) => relayer.relayDecline(lock, { giftId: 7n, keySignature: SIG, sender: SENDER }))
    await locked(relayer, (lock) => relayer.relayRefund(lock, { giftId: 7n, sender: SENDER }))
    await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    const selectors = async (sent: Hex[]) =>
      Promise.all(
        sent.map(async (raw) => {
          const tx = parseTransaction(raw)
          expect([tx.type, tx.chainId, tx.to && getAddress(tx.to), tx.value ?? 0n]).toEqual(['legacy', 56, VAULT, 0n])
          expect(await signerOf(raw)).toBe(RELAYER)
          return slice(tx.data as Hex, 0, 4)
        }),
      )
    expect(await selectors(chain.publicSent)).toEqual([ESCROW_SELECTORS.claim, ESCROW_SELECTORS.decline, ESCROW_SELECTORS.refund])
    expect(await selectors(chain.privateSent)).toEqual([ESCROW_SELECTORS.buyAndGift])
    expect(chain.publicSent.map((raw) => parseTransaction(raw).nonce)).toEqual([7, 8, 9])
    expect(parseTransaction(chain.privateSent[0] as Hex).nonce).toBe(10)
  })
})

describe('one nonce sequence across the private and public routes', () => {
  it('offers a pending purchase again only to the private RPC, and the next claim takes the nonce after it', async () => {
    const chain = fakeChain({ privateMining: 'never' })
    const { relayer, store } = relayerFor(chain)
    await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    expect(await store.get(keys.relayerNonce(RELAYER))).toBe('8')
    expect(chain.state.pending).toBe(7)
    expect(await locked(relayer, (lock) => relayer.relayClaim(lock, claimOf()))).toMatchObject({ kind: 'sent' })
    expect(chain.privateSent).toHaveLength(2)
    expect(chain.privateSent[1]).toBe(chain.privateSent[0])
    expect(chain.publicSent.map((raw) => parseTransaction(raw).nonce)).toEqual([8])
    expect(chain.publicSent.map((raw) => slice(parseTransaction(raw).data as Hex, 0, 4))).not.toContain(ESCROW_SELECTORS.buyAndGift)
  })

  it('never offers a purchase past its deadline again; the next send takes its nonce at a replacement price', async () => {
    const chain = fakeChain({ privateMining: 'never' })
    const { relayer } = relayerFor(chain)
    await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    chain.state.timestamp = VECTOR_BUY.buy.deadline + 1n
    expect(await locked(relayer, (lock) => relayer.relayClaim(lock, claimOf()))).toMatchObject({ kind: 'sent' })
    expect(chain.privateSent).toHaveLength(1)
    const claim = parseTransaction(chain.publicSent[0] as Hex)
    expect(claim.nonce).toBe(7)
    expect(claim.gasPrice).toBe((GAS_PRICE * 115n + 99n) / 100n)
  })

  it('with no private RPC set, treats a purchase still inside its deadline as unsure, never as lost', async () => {
    const chain = fakeChain({ privateMining: 'never' })
    const { relayer, store } = relayerFor(chain)
    await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    const blind = relayerFor(chain, { store, privateRpc: null }).relayer
    expect(await locked(blind, (lock) => blind.relayClaim(lock, claimOf()))).toMatchObject({ code: 'relayer_unsettled' })
    expect(chain.publicSent).toEqual([])
    expect(await store.get(keys.relayerNonce(RELAYER))).toBe('8')
  })

  it('waits rather than race a purchase the private RPC gives no clear answer about', async () => {
    const chain = fakeChain({ privateMining: 'never' })
    const { relayer, store } = relayerFor(chain)
    await locked(relayer, (lock) => relayer.relayBuy(lock, VECTOR_BUY))
    const unsure = fakeChain({ privateAnswer: 'unknown' })
    const second = relayerFor({ ...chain, privateRpc: unsure.privateRpc }, { store }).relayer
    expect(await locked(second, (lock) => second.relayClaim(lock, claimOf()))).toMatchObject({ code: 'relayer_unsettled' })
    expect(chain.publicSent).toEqual([])
  })
})

describe('the relayer lock', () => {
  it('is the send lock the first BNB relayer takes, answers busy while held, and is released after the send', async () => {
    const chain = fakeChain()
    const { relayer, store } = relayerFor(chain)
    const outer = await relayer.withRelayerLock(async () => {
      expect(await store.get(keys.relayerSendLock(RELAYER))).not.toBeNull()
      return relayer.withRelayerLock(async () => 'inner')
    })
    expect(outer).toEqual({ ran: true, value: { ran: false, reason: 'busy' }, lost: false })
    expect(await relayer.withRelayerLock((lock) => relayer.relayClaim(lock, claimOf()))).toMatchObject({ ran: true, lost: false, value: { kind: 'sent' } })
    expect(await store.get(keys.relayerSendLock(RELAYER))).toBeNull()
    await expect(relayer.withRelayerLock(async () => 1, { waitMs: 15_001 })).rejects.toThrow(TypeError)
  })

  it('refuses a lock it did not issue, and answers store_unavailable when the store is down', async () => {
    const chain = fakeChain()
    const { relayer } = relayerFor(chain)
    const forged = { stillHeld: async () => true, release: async () => true }
    expect(await relayer.relayClaim(forged, claimOf())).toMatchObject({ kind: 'refused', code: 'lock_lost' })
    const down: KvStore = { ...createMemoryStore(), setNx: async () => Promise.reject(new Error('down')) }
    const broken = relayerFor(chain, { store: down }).relayer
    expect(await broken.withRelayerLock(async () => 1)).toEqual({ ran: false, reason: 'store_unavailable' })
    expect(chain.publicSent).toEqual([])
    expect(refusedBeforeSend('timeout')).toBe(false)
    expect(refusedBeforeSend('in_flight')).toBe(false)
  })
})
