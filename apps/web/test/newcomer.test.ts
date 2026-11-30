// Not covered here: a real passkey wallet, Privy's connect list, the live paymaster route, the page itself, or
// whether a real wallet honours the Builder Code capability. These tests prove the parts that decide what the
// newcomer sees and what the wallet is asked: the three-step checklist, the reading of the server's sponsor
// answer, the rule for when Moi's paymaster is handed to a wallet, and that the wallet port asks for Moi's
// Builder Code on every batch and adds the paymaster capability only when it is given one.
import { DATA_SUFFIX, withBuilderCode } from '@moi/base/builderCode'
import type { ConnectedWallet } from '@privy-io/react-auth'
import type { Address, Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { newcomerSteps } from '../src/lib/newcomerSteps.ts'
import { PASSKEY_WALLET, paymasterUrlFor, readSponsorReply, sponsorPays } from '../src/lib/sponsor.ts'
import { openWallet } from '../src/lib/walletPort.ts'

const GIFT = 25_000_000n

describe('newcomerSteps', () => {
  it('starts at the wallet when nothing has happened', () => {
    expect(newcomerSteps({ walletConnected: false, usdcHeld: null, giftTotal: GIFT, sent: false })).toEqual(['current', 'waiting', 'waiting'])
  })

  it('moves to the USDC step once a wallet is connected, whether or not its balance is known', () => {
    expect(newcomerSteps({ walletConnected: true, usdcHeld: null, giftTotal: GIFT, sent: false })).toEqual(['done', 'current', 'waiting'])
  })

  it('stays on the USDC step while the wallet holds less than the gift costs, including nothing at all', () => {
    expect(newcomerSteps({ walletConnected: true, usdcHeld: 24_999_999n, giftTotal: GIFT, sent: false })).toEqual(['done', 'current', 'waiting'])
    expect(newcomerSteps({ walletConnected: true, usdcHeld: 0n, giftTotal: GIFT, sent: false })).toEqual(['done', 'current', 'waiting'])
  })

  it('moves to the send step when the wallet holds exactly the gift, or more', () => {
    expect(newcomerSteps({ walletConnected: true, usdcHeld: GIFT, giftTotal: GIFT, sent: false })).toEqual(['done', 'done', 'current'])
    expect(newcomerSteps({ walletConnected: true, usdcHeld: GIFT * 4n, giftTotal: GIFT, sent: false })).toEqual(['done', 'done', 'current'])
  })

  it('does not call the USDC step done while the gift has no total yet', () => {
    expect(newcomerSteps({ walletConnected: true, usdcHeld: GIFT, giftTotal: undefined, sent: false })).toEqual(['done', 'current', 'waiting'])
  })

  it('has every step done once the gift is sent', () => {
    expect(newcomerSteps({ walletConnected: true, usdcHeld: GIFT, giftTotal: GIFT, sent: true })).toEqual(['done', 'done', 'done'])
  })

  it('never shows a later step as done while an earlier one is not', () => {
    expect(newcomerSteps({ walletConnected: false, usdcHeld: GIFT, giftTotal: GIFT, sent: true })).toEqual(['current', 'waiting', 'waiting'])
    expect(newcomerSteps({ walletConnected: true, usdcHeld: 0n, giftTotal: GIFT, sent: true })).toEqual(['done', 'current', 'waiting'])
  })
})

describe('readSponsorReply', () => {
  it('reads a yes with no per-wallet count', () => {
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: null })).toEqual({ state: 'available', left: null })
  })

  it('reads a yes with gifts left, and with none left', () => {
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: 3 })).toEqual({ state: 'available', left: 3 })
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: 0 })).toEqual({ state: 'available', left: 0 })
  })

  it('reads available false as unavailable', () => {
    expect(readSponsorReply({ kind: 'sponsor', available: false, perSenderLeft: null })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: false, perSenderLeft: 4 })).toEqual({ state: 'unavailable' })
  })

  it('reads a refusal, and anything that is not an object, as unavailable', () => {
    expect(readSponsorReply({ kind: 'refused', code: 'rate_limited' })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ error: 'nope' })).toEqual({ state: 'unavailable' })
    for (const odd of [null, undefined, 'sponsor', 7, true, []]) expect(readSponsorReply(odd)).toEqual({ state: 'unavailable' })
  })

  it('reads a reply missing one of the three fields as unavailable', () => {
    expect(readSponsorReply({ available: true, perSenderLeft: null })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', perSenderLeft: null })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: true })).toEqual({ state: 'unavailable' })
  })

  it('reads a wrong kind, a non-boolean yes, or a count that is not a whole number of zero or more as unavailable', () => {
    expect(readSponsorReply({ kind: 'stocks', available: true, perSenderLeft: null })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: 'true', perSenderLeft: null })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: 1, perSenderLeft: null })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: -1 })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: 1.5 })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: '3' })).toEqual({ state: 'unavailable' })
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: Number.NaN })).toEqual({ state: 'unavailable' })
  })

  it('ignores fields it does not know, when the three it needs are right', () => {
    expect(readSponsorReply({ kind: 'sponsor', available: true, perSenderLeft: 2, resetsAt: 1_800_000_000 })).toEqual({ state: 'available', left: 2 })
    expect(readSponsorReply({ kind: 'sponsor', available: false, perSenderLeft: 2, extra: true })).toEqual({ state: 'unavailable' })
  })
})

describe('when Moi pays the fee', () => {
  const YES = { state: 'available', left: null } as const
  const origin = 'https://moi.example'

  it('pays when the server said yes, and a wallet with gifts left still has some', () => {
    expect(sponsorPays(YES)).toBe(true)
    expect(sponsorPays({ state: 'available', left: 2 })).toBe(true)
  })

  it('does not pay when the answer is unknown, no, or the wallet has used its gifts for the day', () => {
    expect(sponsorPays({ state: 'unknown' })).toBe(false)
    expect(sponsorPays({ state: 'unavailable' })).toBe(false)
    expect(sponsorPays({ state: 'available', left: 0 })).toBe(false)
  })

  it('hands the passkey wallet the paymaster on Base only when all three hold', () => {
    expect(paymasterUrlFor({ chainId: 8453, walletClientType: PASSKEY_WALLET, sponsor: YES, origin })).toBe('https://moi.example/api/base/paymaster')
    expect(paymasterUrlFor({ chainId: 8453, walletClientType: PASSKEY_WALLET, sponsor: { state: 'available', left: 1 }, origin })).toBe('https://moi.example/api/base/paymaster')
  })

  it('hands nothing to another wallet, another chain, or a wallet Moi will not pay for', () => {
    expect(paymasterUrlFor({ chainId: 8453, walletClientType: 'metamask', sponsor: YES, origin })).toBeUndefined()
    expect(paymasterUrlFor({ chainId: 8453, walletClientType: 'coinbase_wallet', sponsor: YES, origin })).toBeUndefined()
    expect(paymasterUrlFor({ chainId: 84532, walletClientType: PASSKEY_WALLET, sponsor: YES, origin })).toBeUndefined()
    expect(paymasterUrlFor({ chainId: 56, walletClientType: PASSKEY_WALLET, sponsor: YES, origin })).toBeUndefined()
    expect(paymasterUrlFor({ chainId: 8453, walletClientType: PASSKEY_WALLET, sponsor: { state: 'unknown' }, origin })).toBeUndefined()
    expect(paymasterUrlFor({ chainId: 8453, walletClientType: PASSKEY_WALLET, sponsor: { state: 'unavailable' }, origin })).toBeUndefined()
    expect(paymasterUrlFor({ chainId: 8453, walletClientType: PASSKEY_WALLET, sponsor: { state: 'available', left: 0 }, origin })).toBeUndefined()
  })
})

describe('the wallet port, the paymaster and the Builder Code', () => {
  const ADDRESS: Address = '0x1111111111111111111111111111111111111111'
  // Two calls as the send flow hands them over, each already ending with Moi's Builder Code.
  const CALLS = [
    { to: '0x2222222222222222222222222222222222222222' as Address, data: withBuilderCode('0xdeadbeef'), gas: 100_000n },
    { to: '0x3333333333333333333333333333333333333333' as Address, data: withBuilderCode('0x095ea7b3'), gas: 60_000n },
  ]
  // The 29 bytes Base's dashboard shows as Moi's encoded Builder Code, written out so any change to them shows.
  const SUFFIX: Hex = '0x62635f703231616d6d317a0b0080218021802180218021802180218021'
  const PAYMASTER = 'https://moi.example/api/base/paymaster'
  const HASH: Hex = '0x00000000000000000000000000000000000000000000000000000000000000c3'

  type Request = Readonly<{ method: string; params: unknown }>

  const SIGNATURE: Hex = `0x${'11'.repeat(64)}1b`

  // A wallet that records what it is asked and says the batch landed. It stands in for the whole wallet client.
  // With `capabilities`, it answers wallet_getCapabilities with them; without, it does not know the method.
  function fakeWallet(requests: Request[], capabilities?: unknown): ConnectedWallet {
    const provider = {
      async request({ method, params }: { method: string; params?: unknown }) {
        requests.push({ method, params })
        if (method === 'wallet_sendCalls') return { id: '0xabc123' }
        if (method === 'eth_signTypedData_v4') return SIGNATURE
        if (method === 'wallet_getCapabilities' && capabilities !== undefined) return capabilities
        if (method === 'wallet_getCallsStatus') {
          return {
            version: '2.0.0',
            id: '0xabc123',
            chainId: '0x2105',
            status: 200,
            atomic: true,
            receipts: [{ logs: [], status: '0x1', blockHash: HASH, blockNumber: '0x1', gasUsed: '0x1', transactionHash: HASH }],
          }
        }
        throw new Error(`The test wallet was not expecting ${method}.`)
      },
    }
    return { address: ADDRESS, chainId: 'eip155:8453', switchChain: async () => undefined, getEthereumProvider: async () => provider } as unknown as ConnectedWallet
  }

  async function sentWith(options?: { paymasterUrl?: string }): Promise<Record<string, unknown>> {
    const requests: Request[] = []
    const port = await openWallet(fakeWallet(requests), 8453, options)
    let accepted = 0
    const landing = await port.sendBatch(CALLS, () => {
      accepted += 1
    })
    expect(landing.kind).toBe('landed')
    expect(accepted).toBe(1)
    const sends = requests.filter((request) => request.method === 'wallet_sendCalls')
    expect(sends).toHaveLength(1)
    return (sends[0]?.params as Record<string, unknown>[])[0] as Record<string, unknown>
  }

  it('asks the wallet to end the batch with the Builder Code, optionally, beside the paymaster it is given', async () => {
    expect(DATA_SUFFIX).toBe(SUFFIX)
    const sent = await sentWith({ paymasterUrl: PAYMASTER })
    expect(sent.capabilities).toEqual({ dataSuffix: { value: SUFFIX, optional: true }, paymasterService: { url: PAYMASTER } })
    expect(sent.atomicRequired).toBe(true)
    expect(sent.from).toBe(ADDRESS)
  })

  it('asks for the Builder Code alone when it is given no paymaster, or an empty address', async () => {
    for (const options of [undefined, {}, { paymasterUrl: undefined }, { paymasterUrl: '' }]) {
      expect((await sentWith(options)).capabilities).toEqual({ dataSuffix: { value: SUFFIX, optional: true } })
    }
  })

  it('hands over every call exactly as built, with its own Builder Code once and nothing added', async () => {
    for (const options of [undefined, { paymasterUrl: PAYMASTER }]) {
      const calls = (await sentWith(options)).calls as ReadonlyArray<{ to: Address; data: Hex }>
      expect(calls).toEqual(CALLS.map(({ to, data }) => ({ to, data })))
      for (const call of calls) expect(call.data.split(SUFFIX.slice(2))).toHaveLength(2)
    }
  })

  it('signTypedData passes bigints through', async () => {
    const requests: Request[] = []
    const port = await openWallet(fakeWallet(requests), 8453)
    // Past Number's safe range, so a trip through a plain number would change it.
    const expires = 2n ** 63n + 1n
    const signature = await port.signTypedData({
      domain: { name: 'Moi', version: '3', chainId: 8453, verifyingContract: '0x2222222222222222222222222222222222222222' },
      types: { PayerProof: [{ name: 'payer', type: 'address' }, { name: 'nonce', type: 'bytes32' }, { name: 'expires', type: 'uint64' }] },
      primaryType: 'PayerProof',
      message: { payer: ADDRESS, nonce: `0x${'ab'.repeat(32)}`, expires },
    })
    expect(signature).toBe(SIGNATURE)
    const asked = requests.filter((request) => request.method === 'eth_signTypedData_v4')
    expect(asked).toHaveLength(1)
    const [from, text] = asked[0]?.params as [string, string]
    expect(from.toLowerCase()).toBe(ADDRESS)
    const sent = JSON.parse(text) as { message: { expires: unknown }; primaryType: string; domain: { chainId: unknown } }
    expect(sent.message.expires).toBe('9223372036854775809')
    expect(sent.primaryType).toBe('PayerProof')
    expect(sent.domain.chainId).toBe(8453)
  })

  it('answers the wallet capabilities for this chain as given, or null when it does not answer', async () => {
    const forBase = { atomic: { status: 'supported' }, paymasterService: { supported: true } }
    const port = await openWallet(fakeWallet([], { '0x2105': forBase }), 8453)
    expect(await port.capabilities()).toEqual(forBase)
    expect(await (await openWallet(fakeWallet([], { '0x1': forBase }), 8453)).capabilities()).toBeNull()
    expect(await (await openWallet(fakeWallet([]), 8453)).capabilities()).toBeNull()
  })
})
