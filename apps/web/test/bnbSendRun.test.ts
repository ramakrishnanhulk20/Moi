// Not covered here: a real wallet, node or Binance router, or a real browser's storage. The chain is an in-memory
// fake that applies approvals, the purchase and createGift (key proof included); /api/quote answers are scripted.
// The BNB core's send code runs for real, so these tests prove this site's part around it: the order of the
// browser's records against the core's steps, what is left to find after a stop, that a run ends at its link with
// nothing paid to anyone, and that only the /g/bnb link ever reaches the page.
import { USDT as USDT_TEXT } from '@moi/bnb/chain'
import { EXPECTED_ROUTER } from '@moi/bnb/checks'
import type { BatchOutcome, BatchStep, BatchWallet } from '@moi/bnb/client/batch'
import { SendGiftError, type PendingGift } from '@moi/bnb/client/send'
import type { WalletSigner } from '@moi/bnb/client/x402'
import { giftVaultAbi } from '@moi/bnb/generated/giftVaultAbi'
import { buildLink, registerDigest } from '@moi/bnb/gift'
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
import { BNB_VAULT } from '../src/lib/bnbChain.ts'
import { bnbStore, recoverBnbGift, runBnbSend, type BnbPorts, type BnbSendInput, type BnbStep } from '../src/lib/bnbSendRun.ts'
import { dollarsText } from '../src/lib/sendTerms.ts'
import { listMaking, listSent, type MakingGift } from '../src/lib/sentGifts.ts'

const batchFlows = vi.hoisted(() => ({
  make: null as null | ((deps: { wallet: unknown }, input: unknown) => AsyncGenerator<BatchStep, BatchOutcome, void>),
}))

// The core's sendGiftBatch needs a node that can run eth_simulateV1, which an in-memory chain cannot. A script
// stands in for it, so these tests prove this site's part around the batch path. The plain path stays real.
vi.mock('@moi/bnb/client/batch', async (importOriginal) => {
  const real = await importOriginal<typeof import('@moi/bnb/client/batch')>()
  return { ...real, sendGiftBatch: (deps: { wallet: unknown }, input: unknown) => batchFlows.make?.(deps, input) }
})

const ORIGIN = 'https://moi.example'
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const USDT = getAddress(USDT_TEXT)
const E18 = 10n ** 18n
const GIFT_USDT = 5n * E18
const EXPECTED_OUT = 26_000_000_000_000_000n
const MIN_OUT = (EXPECTED_OUT * 9_900n) / 10_000n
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

  const addGift = (gift: Omit<Gift, 'state'>): bigint => {
    const giftId = nextGiftId++
    gifts.set(giftId, { ...gift, state: 1 })
    return giftId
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
  return { gifts, faults, balance, setBalance, transfer, record, allowance, mine, addGift, client }
}

// One test's world: a clock, the chain, a wallet on it holding 10 USDT and a little BNB, Moi's server, and the
// browser's storage. Every record write and every wallet call lands on one timeline.
function createWorld(funds: { bnb?: bigint } = {}) {
  let now = START_MS
  const clock = { now: () => now, sleep: async (ms: number) => void (now += ms), pass: (seconds: number) => void (now += seconds * 1000) }
  const chain = createChain(clock)
  const account = privateKeyToAccount(generatePrivateKey())
  chain.setBalance(USDT, account.address, 10n * E18)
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
    return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 })
  }

  const store = {
    ...bnbStore,
    keep: (making: Parameters<typeof bnbStore.keep>[0]) => {
      timeline.push('keep')
      return bnbStore.keep(making)
    },
    drop: (claimKey: Parameters<typeof bnbStore.drop>[0]) => {
      timeline.push('drop')
      return bnbStore.drop(claimKey)
    },
    stopped: (claimKey: Parameters<typeof bnbStore.stopped>[0], at: number) => {
      timeline.push('stopped')
      return bnbStore.stopped(claimKey, at)
    },
  }
  const ports: BnbPorts = { signer, reader: chain.client as unknown as PublicClient, fetch: fetchFake, origin: ORIGIN, now: clock.now, sleep: clock.sleep, store }
  const steps: BnbStep[] = []
  const onStep = (step: BnbStep) => {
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
  batchFlows.make = null
})

describe('runBnbSend', () => {
  it('saves the key before the gift is asked for, lists the gift before its link is shown, and ends at the link', async () => {
    const w = createWorld()
    const outcome = await runBnbSend(GIFT, w.ports, w.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n, kept: true })
    expect(outcome).not.toHaveProperty('wrap')
    expect(w.steps.map((step) => step.kind)).toEqual(['quote', 'approve-usdt', 'swap', 'approve-vault', 'key-pending', 'create', 'link-ready'])
    expect(w.timeline.indexOf('keep')).toBeLessThan(w.timeline.indexOf('step key-pending'))
    expect(w.timeline.indexOf('step key-pending')).toBeLessThan(w.timeline.indexOf('step create'))
    expect(w.timeline.indexOf('step create')).toBeLessThan(w.timeline.indexOf('send createGift'))

    // Only the /g/bnb link reaches the page, and it holds the key the vault knows.
    const link = outcome.kind === 'sent' ? outcome.link : ''
    expect(link).toMatch(bnbLink)
    const linked = w.steps.filter((step): step is Extract<BnbStep, { link: string }> => 'link' in step)
    expect(linked.map((step) => step.link)).toEqual([link])
    const sent = listSent()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ chainId: 56, giftId: '1', sender: w.account.address, ticker: 'NVDAB', people: 1, final: null })
    expect(sent[0]).not.toHaveProperty('wrapped')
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
    expect(listSent()[0]).toMatchObject({ giftId: '1', claimKey: making!.claimKey })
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

  it('makes a finished gift from a wallet that refuses every signature, and never asks Moi for a payment', async () => {
    const w = createWorld()
    w.wallet.refuse = (what) => what === 'sign'
    const outcome = await runBnbSend(GIFT, w.ports, w.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n, kept: true })
    expect(w.timeline).not.toContain('sign')
    expect(w.requests.filter((path) => path.startsWith('/api/wrap'))).toEqual([])
    expect(w.requests.every((path) => path === '/api/quote')).toBe(true)
    expect(listSent()[0]?.claimKey).toMatch(/^0x[0-9a-f]{64}$/)
    expect(w.chain.balance(USDT, w.account.address)).toBe(5n * E18)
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

// The batch path. The core's sendGiftBatch is a script (see the mock above); the plain path behind it is the real one.
const LANDS_BEFORE = START_MS / 1000 + 30 * 86_400 - 3_600
const batchCalls = [{ to: STOCK, data: '0x', value: 0n }] as const

function fakeBatchWallet() {
  const asked: string[] = []
  const wallet: BatchWallet = {
    capabilities: async () => void asked.push('capabilities'),
    sendCalls: async () => void asked.push('sendCalls'),
    callsStatus: async () => void asked.push('callsStatus'),
  }
  return { wallet, asked }
}

type Script = { parts: (pending: PendingGift) => BatchStep[]; ends: { returns: BatchOutcome } | { throws: Error } }

// One scripted batch world: the key the batch path would mint, what the page asked of the script, and what it did next.
function batchWorld(script: Script) {
  const w = createWorld()
  const key = generatePrivateKey()
  const pending: PendingGift = { senderAddress: w.account.address, claimKey: key, sealedNote: '0x', createdAt: START_MS / 1000, landsBefore: LANDS_BEFORE }
  const log: string[] = []
  const given: { wallet: unknown; input: unknown }[] = []
  const batch = fakeBatchWallet()
  const sleeps: number[] = []
  const afterSleep: ((count: number) => void)[] = []
  batchFlows.make = (deps, input) => {
    given.push({ wallet: deps.wallet, input })
    async function* flow(): AsyncGenerator<BatchStep, BatchOutcome, void> {
      try {
        for (const part of script.parts(pending)) {
          yield part
          log.push(`after ${part.kind}`)
        }
        if ('throws' in script.ends) throw script.ends.throws
        return script.ends.returns
      } finally {
        log.push('returned')
      }
    }
    return flow()
  }
  const ports: BnbPorts = {
    ...w.ports,
    batch: async () => batch.wallet,
    sleep: async (ms) => {
      sleeps.push(ms)
      await w.clock.sleep(ms)
      for (const hook of afterSleep) hook(sleeps.length)
    },
  }
  // What the batch record looked like at each step the page heard.
  const seenRecords: [string, MakingGift[]][] = []
  const onStep = (step: BnbStep) => {
    w.onStep(step)
    seenRecords.push([step.kind, listMaking()])
  }
  const giftMadeWithKey = () => w.chain.addGift({ token: STOCK, sender: w.account.address, claimKey: privateKeyToAccount(key).address, expiry: BigInt(LANDS_BEFORE + 3_600), sealedNote: '0x', amount: MIN_OUT })
  return { w, key, pending, log, given, batch, sleeps, afterSleep, ports, onStep, seenRecords, giftMadeWithKey }
}

const quote: BatchStep = { kind: 'quote' }
const keyPending = (pending: PendingGift): BatchStep => ({ kind: 'key-pending', pending })
const batchStep: BatchStep = { kind: 'batch', calls: batchCalls, allow: [{ amount: '5', symbol: 'USDT' }] }
const batchSent: BatchStep = { kind: 'batch-sent', id: '0xbatch1' }
const plainBecause = (reason: Extract<BatchOutcome, { kind: 'plain' }>['reason']): { returns: BatchOutcome } => ({ returns: { kind: 'plain', reason } })
const declined = new SendGiftError('declined', 'You declined in your wallet, so Moi stopped here.', 'Your 5 USDT is still in your wallet. The saved gift key stays until the chain shows it made no gift.', null)
const unproven = new SendGiftError('batch_unproven', 'Your wallet did not say whether it sent the gift, so Moi made no link.', 'Your wallet was asked to buy NVDAB with 5 USDT and lock it as a gift in one step. Keep the saved gift key.', null)

describe('runBnbSend with a wallet that can batch', () => {
  it('saves the batch record before it is heard, ends at the link, and lists the gift with the key it was made with', async () => {
    const b = batchWorld({
      parts: (pending) => [quote, keyPending(pending), batchStep, batchSent, { kind: 'link-ready', giftId: 7n, link: buildLink(ORIGIN, 7n, pending.claimKey) }, { kind: 'done', giftId: 7n, link: 'unused' }],
      ends: { returns: { kind: 'made', giftId: 7n, link: 'unused' } },
    })
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n, kept: true })
    expect(outcome.kind === 'sent' ? outcome.link : '').toMatch(/^https:\/\/moi\.example\/g\/bnb\/7#[A-Za-z0-9_-]{43}$/)
    expect(b.w.steps.map((step) => step.kind)).toEqual(['batch-quote', 'key-pending', 'batch', 'batch-sent', 'link-ready'])
    expect(b.w.timeline.indexOf('keep')).toBeLessThan(b.w.timeline.indexOf('step key-pending'))
    // The record is there with its batch flag from the moment the page hears the key, and is gone once the gift is listed.
    const atBatch = b.seenRecords.find(([kind]) => kind === 'batch')?.[1] ?? []
    expect(atBatch).toHaveLength(1)
    expect(atBatch[0]).toMatchObject({ claimKey: b.key, batch: true, stoppedAt: null, landsBefore: LANDS_BEFORE, chainId: 56, usdcIn: '5000000' })
    expect(listMaking()).toEqual([])
    expect(listSent()[0]).toMatchObject({ chainId: 56, giftId: '7', sender: b.w.account.address, claimKey: b.key, final: null })
    // The page never pulled the script past the link, and told it to stop.
    expect(b.log).toEqual(['after quote', 'after key-pending', 'after batch', 'after batch-sent', 'returned'])
    // Nothing went through the separate steps: no server price, no wallet transaction.
    expect(b.w.requests).toEqual([])
    expect(b.w.timeline.filter((entry) => entry.startsWith('send'))).toEqual([])
    expect(b.w.steps.map((step) => step.kind)).not.toContain('separate-steps')
  })

  it('hands the core the wallet the page offered and the same gift the separate steps would make', async () => {
    const b = batchWorld({ parts: () => [], ends: plainBecause('no_batch') })
    await runBnbSend(GIFT, b.ports, b.onStep)
    expect(b.given).toHaveLength(1)
    expect(b.given[0]?.wallet).toBe(b.batch.wallet)
    expect(b.given[0]?.input).toEqual({ stock: STOCK, usdAmount: '5', note: 'Happy birthday', expiryDays: 30 })
    expect(b.batch.asked).toEqual([])
  })

  it.each([
    ['no_batch', false],
    ['holds_stock', true],
    ['simulation_unavailable', true],
    ['simulation_failed', true],
  ] as const)('goes on in separate steps after %s, with a fresh quote and a fresh key, and lets the batch key go first', async (reason, keySaved) => {
    const b = batchWorld({ parts: (pending) => (keySaved ? [quote, keyPending(pending)] : [quote]), ends: plainBecause(reason) })
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n, kept: true })
    expect(b.w.steps.map((step) => step.kind)).toEqual([
      ...(keySaved ? ['batch-quote', 'key-pending'] : ['batch-quote']),
      'separate-steps',
      'quote',
      'approve-usdt',
      'swap',
      'approve-vault',
      'key-pending',
      'create',
      'link-ready',
    ])
    // The wallet was never asked for the batch, and the separate steps ran against the server and the wallet as ever.
    expect(b.batch.asked).toEqual([])
    expect(b.w.requests).toEqual(['/api/quote', '/api/quote'])
    // The batch key is let go before the plain path starts, and the gift is made with a different key.
    if (keySaved) {
      expect(b.w.timeline.indexOf('drop')).toBeGreaterThan(b.w.timeline.indexOf('step key-pending'))
      expect(b.w.timeline.indexOf('drop')).toBeLessThan(b.w.timeline.indexOf('step separate-steps'))
      expect(b.seenRecords.find(([kind]) => kind === 'key-pending')?.[1][0]).toMatchObject({ claimKey: b.key, batch: true })
    } else {
      expect(b.w.timeline).not.toContain('drop')
    }
    expect(b.w.timeline.filter((entry) => entry === 'keep')).toHaveLength(keySaved ? 2 : 1)
    expect(listMaking()).toEqual([])
    const [sent] = listSent()
    expect(sent?.claimKey).not.toBe(b.key)
    expect(privateKeyToAccount(sent!.claimKey!).address).toBe(b.w.chain.gifts.get(1n)?.claimKey)
    expect(privateKeyToAccount(b.key).address).not.toBe(b.w.chain.gifts.get(1n)?.claimKey)
    expect(b.w.chain.gifts.size).toBe(1)
  })

  it('goes on in separate steps after a wallet answers with a code that means it sent nothing, and drops the batch key', async () => {
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending), batchStep], ends: plainBecause('nothing_sent') })
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n })
    expect(b.w.steps.map((step) => step.kind).slice(0, 5)).toEqual(['batch-quote', 'key-pending', 'batch', 'separate-steps', 'quote'])
    expect(b.w.timeline.indexOf('drop')).toBeLessThan(b.w.timeline.indexOf('step separate-steps'))
    expect(listMaking()).toEqual([])
    expect(listSent()[0]?.claimKey).not.toBe(b.key)
    expect(b.w.chain.gifts.size).toBe(1)
  })

  it('goes on in separate steps when the wallet cannot say whether it batches, as it does for a wallet that never offered', async () => {
    for (const batch of [async () => null, async (): Promise<BatchWallet | null> => Promise.reject(new Error('the wallet would not switch'))]) {
      const w = createWorld()
      const asked: string[] = []
      batchFlows.make = () => {
        asked.push('the core was asked')
        throw new Error('the core must not run without a wallet')
      }
      const outcome = await runBnbSend(GIFT, { ...w.ports, batch }, w.onStep)
      expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n })
      expect(asked).toEqual([])
      expect(w.steps.map((step) => step.kind)).toEqual(['quote', 'approve-usdt', 'swap', 'approve-vault', 'key-pending', 'create', 'link-ready'])
      expect(w.timeline.filter((entry) => entry === 'drop')).toEqual([])
    }
  })

  it('asks nothing of the batch wallet when the wallet cannot pay for the whole gift', async () => {
    const w = createWorld({ bnb: 0n })
    const batch = fakeBatchWallet()
    let asked = 0
    expect(await runBnbSend(GIFT, { ...w.ports, batch: async () => ((asked += 1), batch.wallet) }, w.onStep)).toEqual({ kind: 'short', answer: 'short_gas' })
    expect(asked).toBe(0)
    expect(batch.asked).toEqual([])
  })

  it('stops with no_storage and never lets the core go on to ask the wallet when the browser will not keep the batch key', async () => {
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending), batchStep, batchSent], ends: { returns: { kind: 'made', giftId: 1n, link: 'unused' } } })
    const ports: BnbPorts = { ...b.ports, store: { ...b.ports.store, keep: () => false } }
    const outcome = await runBnbSend(GIFT, ports, b.onStep)
    expect(outcome).toEqual({
      kind: 'stopped',
      keySaved: false,
      stop: { code: 'no_storage', message: 'This browser would not save the gift key, so Moi stopped before locking anything.', stillHeld: 'Nothing was spent.' },
    })
    // The script was pulled as far as the key and no further, so the core never reached its batch step.
    expect(b.log).toEqual(['after quote', 'returned'])
    expect(b.w.steps.map((step) => step.kind)).toEqual(['batch-quote'])
    expect(b.batch.asked).toEqual([])
    expect(listMaking()).toEqual([])
    expect(b.w.requests).toEqual([])
  })

  it('lets the batch key go at once when the run stops after the key is saved but before the wallet is asked', async () => {
    const refused = new SendGiftError('quote_refused', "Moi's price quote came back in a shape this page does not expect, so nothing was bought.", 'Nothing was spent.', null)
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending)], ends: { throws: refused } })
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toMatchObject({ kind: 'stopped', keySaved: false, stop: { code: 'quote_refused' } })
    expect(listMaking()).toEqual([])
    expect(b.w.steps.map((step) => step.kind)).not.toContain('batch')
  })

  it('stops as declined when the wallet is refused, and does not mark the batch record stopped', async () => {
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending), batchStep], ends: { throws: declined } })
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toEqual({ kind: 'stopped', keySaved: true, stop: { code: 'declined', message: declined.message, stillHeld: declined.stillHeld } })
    expect(b.w.timeline).not.toContain('stopped')
    const [record] = listMaking()
    expect(record).toMatchObject({ claimKey: b.key, batch: true, stoppedAt: null })
    expect(b.w.steps.map((step) => step.kind)).not.toContain('separate-steps')
    expect(b.w.chain.gifts.size).toBe(0)
    // The record stays for the look-up, and no wait of any length lets it go before its time is up.
    expect(await recoverBnbGift(record!, b.w.ports)).toEqual({ kind: 'in_flight' })
    b.w.clock.pass(3_600)
    expect(await recoverBnbGift(record!, b.w.ports)).toEqual({ kind: 'in_flight' })
    expect(listMaking()).toHaveLength(1)
  })

  it('turns an unproven batch into the gift when the key shows one at once, and does not wait', async () => {
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending), batchStep, batchSent], ends: { throws: unproven } })
    b.giftMadeWithKey()
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n, kept: true })
    expect(outcome.kind === 'sent' ? outcome.link : '').toMatch(/^https:\/\/moi\.example\/g\/bnb\/1#[A-Za-z0-9_-]{43}$/)
    expect(b.sleeps).toEqual([])
    expect(listMaking()).toEqual([])
    expect(listSent()[0]).toMatchObject({ giftId: '1', claimKey: b.key })
  })

  it('looks for the key up to three times, five seconds apart, and finds a gift that shows up in between', async () => {
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending), batchStep, batchSent], ends: { throws: unproven } })
    b.afterSleep.push((count) => {
      if (count === 1) b.giftMadeWithKey()
    })
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 1n })
    expect(b.sleeps).toEqual([5_000])
    expect(listMaking()).toEqual([])
  })

  it('stops with the core\'s own words and keeps the record when three looks find nothing', async () => {
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending), batchStep, batchSent], ends: { throws: unproven } })
    const outcome = await runBnbSend(GIFT, b.ports, b.onStep)
    expect(outcome).toEqual({ kind: 'stopped', keySaved: true, stop: { code: 'batch_unproven', message: unproven.message, stillHeld: unproven.stillHeld } })
    expect(b.sleeps).toEqual([5_000, 5_000])
    expect(b.w.timeline).not.toContain('stopped')
    expect(b.w.timeline).not.toContain('drop')
    const [record] = listMaking()
    expect(record).toMatchObject({ claimKey: b.key, batch: true, stoppedAt: null })
    expect(listSent()).toEqual([])
  })

  it('keeps the record, and still stops with the core words, when the chain cannot be read on any of the three looks', async () => {
    const b = batchWorld({ parts: (pending) => [quote, keyPending(pending), batchStep, batchSent], ends: { throws: unproven } })
    const down = {
      ...b.w.chain.client,
      readContract: async (call: { functionName: string }) => {
        if (call.functionName === 'claimKeyUsed' || call.functionName === 'nextGiftId') throw new Error('node down')
        return b.w.chain.client.readContract(call as never)
      },
    } as unknown as PublicClient
    const outcome = await runBnbSend(GIFT, { ...b.ports, reader: down }, b.onStep)
    expect(outcome).toMatchObject({ kind: 'stopped', keySaved: true, stop: { code: 'batch_unproven' } })
    expect(b.sleeps).toEqual([5_000, 5_000])
    expect(listMaking()).toHaveLength(1)
  })
})

describe('recoverBnbGift for a batch record', () => {
  const plainRecord = (w: ReturnType<typeof createWorld>, patch: Partial<MakingGift> = {}): MakingGift => ({
    chainId: 56,
    sender: w.account.address,
    claimKey: generatePrivateKey(),
    firstId: '1',
    stock: STOCK,
    ticker: 'NVDAB',
    name: 'NVIDIA',
    usdcIn: '5000000',
    people: 1,
    expiry: String(START_MS / 1000 + 30 * 86_400),
    note: '0x',
    madeAt: START_MS / 1000,
    stage: 'started',
    stoppedAt: null,
    landsBefore: LANDS_BEFORE,
    ...patch,
  })
  const record = (w: ReturnType<typeof createWorld>, patch: Partial<MakingGift> = {}): MakingGift => ({ ...plainRecord(w, patch), batch: true })

  it('never lets the key go before the chain is past the last moment the gift could land, whatever stop time it carries', async () => {
    const w = createWorld()
    // A stop time from long before, which lets a plain record go at once.
    const stoppedAt = START_MS / 1000 - 100_000
    const batch = record(w, { stoppedAt })
    expect(bnbStore.keep(batch)).toBe(true)
    expect(await recoverBnbGift(batch, w.ports)).toEqual({ kind: 'in_flight' })
    expect(listMaking()).toHaveLength(1)
    // The same record without the batch flag is let go at once: the difference is exactly the flag.
    expect(await recoverBnbGift(plainRecord(w, { stoppedAt }), w.ports)).toEqual({ kind: 'gone' })
  })

  it('lets the key go only once the vault says it was never used and chain time is past landsBefore', async () => {
    const w = createWorld()
    const mine = record(w)
    bnbStore.keep(mine)
    w.clock.pass(LANDS_BEFORE - START_MS / 1000)
    expect(await recoverBnbGift(mine, w.ports)).toEqual({ kind: 'in_flight' })
    w.clock.pass(1)
    expect(await recoverBnbGift(mine, w.ports)).toEqual({ kind: 'gone' })
    expect(listMaking()).toEqual([])
  })

  it('finds the gift, rather than letting the key go, when the vault says the key was used, even past landsBefore', async () => {
    const w = createWorld()
    const mine = record(w)
    bnbStore.keep(mine)
    w.chain.addGift({ token: STOCK, sender: w.account.address, claimKey: privateKeyToAccount(mine.claimKey).address, expiry: BigInt(LANDS_BEFORE + 3_600), sealedNote: '0x', amount: MIN_OUT })
    w.clock.pass(40 * 86_400)
    expect(await recoverBnbGift(mine, w.ports)).toMatchObject({ kind: 'found', giftId: 1n, kept: true })
    expect(listMaking()).toEqual([])
    expect(listSent()).toHaveLength(1)
  })
})
