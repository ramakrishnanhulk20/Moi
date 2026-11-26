// Not covered here: a real wallet, node, Binance router or b402, or a real browser's storage. The chain is an
// in-memory fake that applies approvals, the purchase and createGift (key proof included); /api/quote answers are
// scripted; /api/wrap is the BNB core's own wrap handler over a fake b402. The BNB core's send code runs for real,
// so these tests prove this site's part around it: the order of the browser's records against the core's steps,
// what is left to find after a stop, the wrap's record, and that only the /g/bnb link ever reaches the page.
import { USDT as USDT_TEXT } from '@moi/bnb/chain'
import { EXPECTED_ROUTER } from '@moi/bnb/checks'
import type { SendStep } from '@moi/bnb/client/send'
import type { WalletSigner } from '@moi/bnb/client/x402'
import { giftVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import { registerDigest } from '@moi/bnb/gift'
import { createMemoryStore } from '@moi/bnb/store'
import type { Web3Api } from '@moi/bnb/web3api'
import { handleWrap, PAYMENT_SIGNATURE_HEADER, WRAP_ASSETS, type WrapDeps } from '@moi/bnb/wrap'
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  parseAbi,
  recoverAddress,
  toHex,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BNB_VAULT, WRAP_PAY_TO } from '../src/lib/bnbChain.ts'
import { bnbStore, finishBnbWrap, recoverBnbGift, runBnbSend, type BnbPorts, type BnbSendInput } from '../src/lib/bnbSendRun.ts'
import { dollarsText } from '../src/lib/sendTerms.ts'
import { listMaking, listSent } from '../src/lib/sentGifts.ts'

const ORIGIN = 'https://moi.example'
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const USDT = getAddress(USDT_TEXT)
const U = WRAP_ASSETS.find((coin) => coin.symbol === 'U')!.address
const SIGNER = '0x34F7a661160780Ce1346e6D7B96D2bE244590899'
const E18 = 10n ** 18n
const GIFT_USDT = 5n * E18
const EXPECTED_OUT = 26_000_000_000_000_000n
const MIN_OUT = (EXPECTED_OUT * 9_900n) / 10_000n
const FEE = 5n * 10n ** 16n
const START_MS = 1_800_000_000_000
const SWAP_DATA = `0x7ff36ab5${GIFT_USDT.toString(16).padStart(64, '0')}` as Hex

const approveAbi = parseAbi(['function approve(address spender, uint256 amount) returns (bool)'])
const approveData = (spender: Address, amount: bigint) => encodeFunctionData({ abi: approveAbi, functionName: 'approve', args: [spender, amount] })

type Log = { address: Address; topics: Hex[]; data: Hex }
type MinedTx = { from: Address; to: Address; input: Hex; status: 'success' | 'reverted'; blockNumber: bigint; logs: Log[] }
type Gift = { token: Address; sender: Address; claimKey: Address; expiry: bigint; state: number; amount: bigint; sealedNote: Hex }

// An in-memory BNB Smart Chain holding balances, allowances, gifts and mined transactions.
function createChain(clock: { now: () => number }) {
  let block = 100n
  let txCount = 0
  let nextGiftId = 1n
  const balances = new Map<string, bigint>()
  const allowances = new Map<string, bigint>()
  const gifts = new Map<bigint, Gift>()
  const txs = new Map<Hex, MinedTx>()
  const key = (...parts: string[]) => parts.map((part) => part.toLowerCase()).join(':')
  const balance = (token: Address, owner: Address) => balances.get(key(token, owner)) ?? 0n
  const setBalance = (token: Address, owner: Address, value: bigint) => void balances.set(key(token, owner), value)
  const allowance = (token: Address, owner: Address, spender: Address) => allowances.get(key(token, owner, spender)) ?? 0n
  const record = (tx: MinedTx): Hex => {
    txCount += 1
    const hash = keccak256(toHex(`tx-${txCount}`))
    txs.set(hash, tx)
    return hash
  }
  const transfer = (token: Address, from: Address, to: Address, amount: bigint): Log => {
    setBalance(token, from, balance(token, from) - amount)
    setBalance(token, to, balance(token, to) + amount)
    return {
      address: getAddress(token).toLowerCase() as Address,
      topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }) as Hex[],
      data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
    }
  }

  async function mine(from: Address, tx: { to: Address; data: Hex }): Promise<Hex> {
    block += 1n
    const logs: Log[] = []
    let status: MinedTx['status'] = 'success'
    const to = getAddress(tx.to)
    if (tx.data.startsWith('0x095ea7b3')) {
      const { args } = decodeFunctionData({ abi: approveAbi, data: tx.data })
      allowances.set(key(to, from, args[0]), args[1])
    } else if (to === EXPECTED_ROUTER) {
      if (allowance(USDT, from, EXPECTED_ROUTER) < GIFT_USDT || balance(USDT, from) < GIFT_USDT) status = 'reverted'
      else {
        setBalance(USDT, from, balance(USDT, from) - GIFT_USDT)
        setBalance(STOCK, from, balance(STOCK, from) + EXPECTED_OUT)
      }
    } else if (to === BNB_VAULT) {
      const decoded = decodeFunctionData({ abi: giftVaultAbi, data: tx.data })
      const [token, amount, claimKey, expiry, sealedNote, keyProof] = decoded.args as unknown as [Address, bigint, Address, bigint, Hex, Hex]
      const prover = await recoverAddress({ hash: registerDigest(BNB_VAULT, 56, from), signature: keyProof })
      if (prover !== getAddress(claimKey) || allowance(token, from, BNB_VAULT) < amount || balance(token, from) < amount) status = 'reverted'
      else {
        allowances.set(key(token, from, BNB_VAULT), allowance(token, from, BNB_VAULT) - amount)
        transfer(token, from, BNB_VAULT, amount)
        const giftId = nextGiftId++
        gifts.set(giftId, { token: getAddress(token), sender: from, claimKey: getAddress(claimKey), expiry, state: 1, amount, sealedNote })
        logs.push({
          address: BNB_VAULT.toLowerCase() as Address,
          topics: encodeEventTopics({ abi: giftVaultAbi, eventName: 'GiftCreated', args: { giftId, token, sender: from } }) as Hex[],
          data: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint64' }], [claimKey, amount, expiry]),
        })
      }
    }
    return record({ from, to, input: tx.data, status, blockNumber: block, logs })
  }

  const faults = { receiptOf: null as null | ((tx: MinedTx) => boolean) }
  const client = {
    getChainId: async () => 56,
    getBlock: async () => ({ timestamp: BigInt(Math.floor(clock.now() / 1000)), number: block }),
    getBalance: async ({ address }: { address: Address }) => balance('0x0000000000000000000000000000000000000000', address),
    multicall: async ({ contracts }: { contracts: { address: Address; functionName: string; args?: readonly unknown[] }[] }) => Promise.all(contracts.map((c) => client.readContract(c))),
    readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      const at = getAddress(address)
      switch (functionName) {
        case 'claimKeyUsed':
          return [...gifts.values()].some((gift) => gift.claimKey === getAddress(args![0] as Address))
        case 'nextGiftId':
          return nextGiftId
        case 'listedTokens':
          return [STOCK]
        case 'decimals':
          return 18
        case 'symbol':
          return at === STOCK ? 'NVDAB' : 'USDT'
        case 'uiMultiplier':
          if (at === STOCK) return E18
          throw new Error('no uiMultiplier')
        case 'balanceOf':
          return balance(at, args![0] as Address)
        case 'allowance':
          return allowance(at, args![0] as Address, args![1] as Address)
        case 'getGift':
          return gifts.get(args![0] as bigint) ?? { token: BNB_VAULT, sender: BNB_VAULT, claimKey: BNB_VAULT, expiry: 0n, state: 0, amount: 0n, sealedNote: '0x' }
        default:
          throw new Error(`unexpected read ${functionName}`)
      }
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const tx = txs.get(hash)
      if (tx === undefined) throw new TransactionReceiptNotFoundError({ hash })
      return { status: tx.status, transactionHash: hash, blockNumber: tx.blockNumber, logs: tx.logs, from: tx.from, to: tx.to }
    },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const tx = txs.get(hash)
      if (tx !== undefined && faults.receiptOf?.(tx) === true) throw new Error('timed out')
      return client.getTransactionReceipt({ hash })
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const tx = txs.get(hash)!
      return { hash, input: tx.input, from: tx.from, to: tx.to, value: 0n, chainId: 56 }
    },
  }
  return { gifts, faults, balance, setBalance, transfer, record, allowance, mine, client }
}

const kind = (name: string, method: string) => ({
  x402Version: 2,
  scheme: 'exact',
  network: 'eip155:56',
  extra: { name, version: '1', assetTransferMethod: method, signerAddress: SIGNER, ...(method === 'eip3009' ? {} : { spenderAddress: '0x3038f7ac3b4D1a3fe886BdCB5cD01e9f6BDd8633' }) },
})

// One test's world: a clock, the chain, a wallet on it holding 10 USDT, 5 cents of U and a little BNB, Moi's
// server, and the browser's storage. Every record write and every wallet call lands on one timeline.
function createWorld(funds: { bnb?: bigint } = {}) {
  let now = START_MS
  const clock = { now: () => now, sleep: async (ms: number) => void (now += ms), pass: (seconds: number) => void (now += seconds * 1000) }
  const chain = createChain(clock)
  const account = privateKeyToAccount(generatePrivateKey())
  chain.setBalance(USDT, account.address, 10n * E18)
  chain.setBalance(U, account.address, FEE)
  chain.setBalance('0x0000000000000000000000000000000000000000', account.address, funds.bnb ?? 10n ** 16n)
  const timeline: string[] = []
  const wallet = { refuse: null as null | ((what: 'send' | 'sign', to?: Address) => boolean) }
  const refusal = () => Object.assign(new Error('User rejected the request.'), { code: 4001 })

  const signer: WalletSigner = {
    address: account.address,
    signTypedData: async (typedData) => {
      timeline.push('sign')
      if (wallet.refuse?.('sign') === true) throw refusal()
      return account.signTypedData(typedData)
    },
    signMessage: (message) => account.signMessage({ message }),
    sendTransaction: async (tx) => {
      timeline.push(getAddress(tx.to) === BNB_VAULT ? 'send createGift' : `send ${tx.data.slice(0, 10)}`)
      if (wallet.refuse?.('send', getAddress(tx.to)) === true) throw refusal()
      return chain.mine(account.address, tx)
    },
  }

  const api: Web3Api = {
    get: async () => {
      throw new Error('no GET')
    },
    post: async (path, body) => {
      if (path === '/api/v2/b402/supported') return { kinds: [kind('United Stables', 'eip3009'), kind('Tether USD', 'permit2-exact')] }
      type Settle = { paymentPayload: { payload: { authorization: { from: string } } }; paymentRequirements: { amount: string; asset: string } }
      const { paymentPayload, paymentRequirements } = (body as { body: Settle }).body
      const payer = getAddress(paymentPayload.payload.authorization.from)
      if (path === '/api/v2/b402/verify') return { isValid: true, payer }
      const amount = BigInt(paymentRequirements.amount)
      const log = chain.transfer(getAddress(paymentRequirements.asset), payer, WRAP_PAY_TO, amount)
      const hash = chain.record({ from: payer, to: getAddress(paymentRequirements.asset), input: '0x', status: 'success', blockNumber: 1n, logs: [log] })
      return { success: true, transaction: hash, network: 'eip155:56', amount: amount.toString() }
    },
  }
  const server: WrapDeps = {
    api,
    client: chain.client as unknown as WrapDeps['client'],
    vault: BNB_VAULT,
    store: createMemoryStore(clock.now),
    origin: ORIGIN,
    payTo: WRAP_PAY_TO,
    priceUsd: '0.05',
    settleBudgetMs: 1,
    now: clock.now,
    sleep: clock.sleep,
  }
  const requests: string[] = []
  const fetchFake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    requests.push(url.pathname)
    if (url.pathname === '/api/quote') {
      const wallet = getAddress(JSON.parse(String(init?.body)).wallet)
      const body =
        chain.allowance(USDT, wallet, EXPECTED_ROUTER) < GIFT_USDT
          ? { ok: true, step: 'approve', approveTx: { to: USDT, data: approveData(EXPECTED_ROUTER, GIFT_USDT), value: '0' } }
          : {
              ok: true,
              step: 'swap',
              stock: STOCK,
              usdAmount: '5',
              swapTx: { to: EXPECTED_ROUTER, data: SWAP_DATA, value: '0' },
              vaultApproveTx: { to: STOCK, data: approveData(BNB_VAULT, MIN_OUT), value: '0' },
              expectedOut: EXPECTED_OUT.toString(),
              minOut: MIN_OUT.toString(),
              priceUsd: '190.5',
            }
      return new Response(JSON.stringify(body), { status: 200 })
    }
    const wrap = /^\/api\/wrap\/([0-9]+)$/.exec(url.pathname)
    if (wrap !== null) {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const res = await handleWrap(server, wrap[1]!, headers[PAYMENT_SIGNATURE_HEADER] ?? null)
      return new Response(JSON.stringify(res.body), { status: res.status, headers: res.headers })
    }
    return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 })
  }

  const store = {
    ...bnbStore,
    keep: (making: Parameters<typeof bnbStore.keep>[0]) => {
      timeline.push('keep')
      return bnbStore.keep(making)
    },
  }
  const ports: BnbPorts = { signer, reader: chain.client as unknown as PublicClient, fetch: fetchFake, origin: ORIGIN, now: clock.now, sleep: clock.sleep, store }
  const steps: SendStep[] = []
  const onStep = (step: SendStep) => {
    steps.push(step)
    timeline.push(`step ${step.kind}`)
  }
  return { chain, account, clock, timeline, wallet, ports, steps, onStep, requests }
}

const GIFT: BnbSendInput = { stock: STOCK, ticker: 'NVDAB', name: 'NVIDIA', dollars: 5_000_000n, note: 'Happy birthday', days: 30 }
const bnbLink = /^https:\/\/moi\.example\/g\/bnb\/[0-9]+#[A-Za-z0-9_-]{43}$/

function fakeStorage() {
  const held = new Map<string, string>()
  return {
    held,
    getItem: (name: string) => held.get(name) ?? null,
    setItem: (name: string, value: string) => void held.set(name, value),
    removeItem: (name: string) => void held.delete(name),
  }
}

let storage: ReturnType<typeof fakeStorage>

beforeEach(() => {
  storage = fakeStorage()
  vi.stubGlobal('localStorage', storage)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('runBnbSend', () => {
  it('saves the key before the gift is asked for, lists the gift before its link is shown, and marks the wrap', async () => {
    const w = createWorld()
    const outcome = await runBnbSend(GIFT, w.ports, w.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n, kept: true, wrap: { kind: 'wrapped', marked: true } })
    expect(w.steps.map((step) => (step.kind === 'wrap' ? `wrap:${step.stage}` : step.kind))).toEqual(['quote', 'approve-usdt', 'swap', 'approve-vault', 'key-pending', 'create', 'link-ready', 'wrap:pay', 'done'])
    expect(w.timeline.indexOf('keep')).toBeLessThan(w.timeline.indexOf('step key-pending'))
    expect(w.timeline.indexOf('step key-pending')).toBeLessThan(w.timeline.indexOf('step create'))
    expect(w.timeline.indexOf('step create')).toBeLessThan(w.timeline.indexOf('send createGift'))

    // Only the /g/bnb link reaches the page, and it holds the key the vault knows.
    const link = outcome.kind === 'sent' ? outcome.link : ''
    expect(link).toMatch(bnbLink)
    const linked = w.steps.filter((step): step is Extract<SendStep, { link: string }> => 'link' in step)
    expect(linked.map((step) => step.link)).toEqual([link, link])
    const sent = listSent()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ chainId: 56, giftId: '1', sender: w.account.address, ticker: 'NVDAB', people: 1, final: null, wrapped: true })
    expect(privateKeyToAccount(sent[0]!.claimKey!).address).toBe(w.chain.gifts.get(1n)?.claimKey)
    expect(dollarsText(BigInt(sent[0]!.usdcIn))).toBe('$5')
    expect(listMaking()).toEqual([])
  })

  it('leaves a record the core can finish when it stops after createGift is sent', async () => {
    const w = createWorld()
    w.chain.faults.receiptOf = (tx) => getAddress(tx.to) === BNB_VAULT
    const outcome = await runBnbSend(GIFT, w.ports, w.onStep)
    expect(outcome).toMatchObject({ kind: 'stopped', keySaved: true, stop: { code: 'tx_unconfirmed' } })
    expect(w.chain.gifts.size).toBe(1)
    const [making] = listMaking()
    expect(making).toMatchObject({ chainId: 56, sender: w.account.address, usdcIn: '5000000', stoppedAt: null, madeAt: START_MS / 1000 })
    expect(making?.landsBefore).toBe(Number(w.chain.gifts.get(1n)?.expiry) - 3_600)
    expect(listSent()).toEqual([])

    const found = await recoverBnbGift(making!, w.ports)
    expect(found).toMatchObject({ kind: 'found', giftId: 1n, kept: true })
    expect(found.kind === 'found' ? found.link : '').toMatch(bnbLink)
    expect(listMaking()).toEqual([])
    expect(listSent()[0]).toMatchObject({ giftId: '1', claimKey: making!.claimKey, wrapped: false })
  })

  it('lets a refused gift\'s key go only once the chain has said for ten minutes that it was never used', async () => {
    const w = createWorld()
    w.wallet.refuse = (what, to) => what === 'send' && to === BNB_VAULT
    const outcome = await runBnbSend(GIFT, w.ports, w.onStep)
    expect(outcome).toMatchObject({ kind: 'stopped', keySaved: true, stop: { code: 'declined' } })
    const [making] = listMaking()
    expect(making?.stoppedAt).toBe(START_MS / 1000)
    expect(await recoverBnbGift(making!, w.ports)).toEqual({ kind: 'quiet' })
    expect(listMaking()).toHaveLength(1)
    w.clock.pass(600)
    expect(await recoverBnbGift(making!, w.ports)).toEqual({ kind: 'gone' })
    expect(listMaking()).toEqual([])
  })

  it('keeps the link and marks the gift unwrapped when the wrap fails, and finishBnbWrap marks it wrapped', async () => {
    const w = createWorld()
    w.wallet.refuse = (what) => what === 'sign'
    const outcome = await runBnbSend(GIFT, w.ports, w.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n, kept: true, wrap: { kind: 'unwrapped', stop: { code: 'declined' } } })
    expect(listSent()[0]).toMatchObject({ giftId: '1', wrapped: false })
    expect(listSent()[0]?.claimKey).toMatch(/^0x[0-9a-f]{64}$/)
    expect(w.chain.balance(U, WRAP_PAY_TO)).toBe(0n)

    w.wallet.refuse = null
    const stages: string[] = []
    const wrapped = await finishBnbWrap(listSent()[0]!, w.ports, (step) => stages.push(step.kind === 'wrap' ? `wrap:${step.stage}` : step.kind))
    expect(wrapped).toMatchObject({ kind: 'wrapped', marked: true })
    expect(stages).toEqual(['wrap:pay'])
    expect(listSent()[0]?.wrapped).toBe(true)
    expect(w.chain.balance(U, WRAP_PAY_TO)).toBe(FEE)
  })

  it('asks nothing of the wallet or the server when the wallet cannot pay for the whole gift', async () => {
    const w = createWorld({ bnb: 0n })
    expect(await runBnbSend(GIFT, w.ports, w.onStep)).toEqual({ kind: 'short', answer: 'short_gas' })
    expect(w.requests).toEqual([])
    expect(w.steps).toEqual([])
    expect(w.timeline).toEqual([])
  })

  it('stops before createGift when the browser will not keep the key', async () => {
    const w = createWorld()
    const ports: BnbPorts = { ...w.ports, store: { ...w.ports.store, keep: () => false } }
    const outcome = await runBnbSend(GIFT, ports, w.onStep)
    expect(outcome).toMatchObject({ kind: 'stopped', keySaved: false, stop: { code: 'no_storage' } })
    expect(w.timeline).not.toContain('send createGift')
    expect(w.steps.map((step) => step.kind)).not.toContain('create')
    expect(w.chain.gifts.size).toBe(0)
  })
})
