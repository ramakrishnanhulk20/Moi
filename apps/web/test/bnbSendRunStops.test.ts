// Not covered here: the BNB core's own send code (bnbSendRun.test.ts runs that for real), a real wallet or a real
// browser's storage. The core's sendGift is replaced by a stand-in that would go on to its wrap steps after the
// link, so these tests prove one thing: that a run ends at link-ready, tells the core to stop there, and reports
// a finished gift.
import type { SendStep } from '@moi/bnb/client/send'
import type { WalletSigner } from '@moi/bnb/client/x402'
import { buildLink } from '@moi/bnb/gift'
import type { PublicClient } from 'viem'
import { getAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bnbStore, runBnbSend, type BnbPorts, type BnbSendInput } from '../src/lib/bnbSendRun.ts'
import { listMaking, listSent } from '../src/lib/sentGifts.ts'

const flows = vi.hoisted(() => ({ make: null as null | (() => AsyncGenerator<SendStep, void, void>) }))

vi.mock('@moi/bnb/client/send', async (importOriginal) => {
  const real = await importOriginal<typeof import('@moi/bnb/client/send')>()
  return { ...real, sendGift: () => flows.make?.() }
})

const ORIGIN = 'https://moi.example'
const STOCK = getAddress('0x02fca66c1d1afb4e2a7884261eb00f63598a7436')
const E18 = 10n ** 18n
const account = privateKeyToAccount(generatePrivateKey())
const claim = generatePrivateKey()
const tx = { to: STOCK, data: '0x', value: 0n } as const
const GIFT: BnbSendInput = { stock: STOCK, ticker: 'NVDAB', name: 'NVIDIA', dollars: 5_000_000n, note: '', days: 30 }
const bnbLink = /^https:\/\/moi\.example\/g\/bnb\/7#[A-Za-z0-9_-]{43}$/

function fakeStorage() {
  const held = new Map<string, string>()
  return {
    getItem: (name: string) => held.get(name) ?? null,
    setItem: (name: string, value: string) => void held.set(name, value),
    removeItem: (name: string) => void held.delete(name),
  }
}

// The stand-in for the core: it makes the gift, shows the link, and would then pay a wrap if anyone asked for more.
function standIn(log: string[], endsBadly = false) {
  async function* flow(): AsyncGenerator<SendStep, void, void> {
    try {
      yield { kind: 'key-pending', pending: { senderAddress: account.address, claimKey: claim, sealedNote: '0x', createdAt: 1_800_000_000, landsBefore: 1_802_000_000 } }
      yield { kind: 'create', tx }
      yield { kind: 'link-ready', giftId: 7n, link: buildLink(ORIGIN, 7n, claim) }
      log.push('pulled past link-ready')
      yield { kind: 'wrap', stage: 'pay', fee: { symbol: 'USDT', amount: '0.05' } }
      yield { kind: 'done', giftId: 7n, link: 'unused', wrapTxHash: '0x01' }
    } finally {
      log.push('returned')
      if (endsBadly) throw new Error('the core would not stop cleanly')
    }
  }
  return flow
}

function world() {
  const signer: WalletSigner = {
    address: account.address,
    signTypedData: async () => {
      throw new Error('a run that ends at its link signs nothing')
    },
    signMessage: async () => {
      throw new Error('no signature is asked for here')
    },
    sendTransaction: async () => {
      throw new Error('no transaction is sent here')
    },
  }
  const reader = {
    getChainId: async () => 56,
    readContract: async () => 10n * E18,
    getBalance: async () => 10n ** 16n,
  } as unknown as PublicClient
  const asked: string[] = []
  const ports: BnbPorts = {
    signer,
    reader,
    fetch: async (input) => {
      asked.push(String(input))
      throw new Error('no network in this test')
    },
    origin: ORIGIN,
    now: () => 1_800_000_000_000,
    store: bnbStore,
  }
  return { ports, asked }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', fakeStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
  flows.make = null
})

describe('runBnbSend ends at the link', () => {
  it('never pulls the core past link-ready, tells it to return, and reports a finished gift', async () => {
    const log: string[] = []
    const generator = standIn(log)()
    const returned = vi.spyOn(generator, 'return')
    flows.make = () => generator
    const w = world()
    const heard: string[] = []
    const outcome = await runBnbSend(GIFT, w.ports, (step) => heard.push(step.kind))

    expect(outcome).toEqual({ kind: 'sent', giftId: 7n, link: expect.stringMatching(bnbLink), kept: true })
    expect(outcome).not.toHaveProperty('wrap')
    expect(heard).toEqual(['key-pending', 'create', 'link-ready'])
    expect(log).toEqual(['returned'])
    expect(returned).toHaveBeenCalledTimes(1)
    expect(w.asked).toEqual([])
  })

  it('has put the gift on the sent list, with its key, and let the saved key go, before it reports', async () => {
    flows.make = standIn([])
    const w = world()
    await runBnbSend(GIFT, w.ports, () => undefined)
    expect(listMaking()).toEqual([])
    const [gift] = listSent()
    expect(gift).toMatchObject({ chainId: 56, giftId: '7', sender: account.address, claimKey: claim, final: null })
    expect(gift).not.toHaveProperty('wrapped')
  })

  it('still reports the gift as sent when the core will not stop cleanly after the link', async () => {
    const log: string[] = []
    flows.make = standIn(log, true)
    const w = world()
    const outcome = await runBnbSend(GIFT, w.ports, () => undefined)
    expect(outcome).toMatchObject({ kind: 'sent', giftId: 7n, kept: true })
    expect(log).toEqual(['returned'])
    expect(listSent()).toHaveLength(1)
  })
})
