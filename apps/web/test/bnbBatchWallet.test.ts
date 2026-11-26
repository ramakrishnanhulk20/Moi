// Not covered here: a real wallet, Privy's own wallet object, or what a wallet does with these requests. A fake
// wallet records the order it is used in and the exact request each batch call becomes, so these tests prove the
// shapes Moi sends and that the chain is switched before the provider is fetched.
import type { BatchCall } from '@moi/bnb/client/batch'
import type { ConnectedWallet } from '@privy-io/react-auth'
import { describe, expect, it } from 'vitest'
import { bnbBatchWallet } from '../src/lib/bnbBatchWallet.ts'

const LOWER = '0x96e854abddc5c618ca843956d1303017b586ab75'
const CHECKSUMMED = '0x96E854aBDdc5C618ca843956d1303017b586aB75'
const ROUTER = '0x1111111111111111111111111111111111111111'
const VAULT = '0x2222222222222222222222222222222222222222'

type Request = { method: string; params: readonly unknown[] }

function fakeWallet(chainId: string, options: { refuseSwitch?: boolean } = {}) {
  const log: string[] = []
  const requests: Request[] = []
  const replies = new Map<string, unknown>()
  const wallet = {
    chainId,
    address: LOWER,
    switchChain: async (id: number) => {
      log.push(`switch ${id}`)
      if (options.refuseSwitch === true) throw Object.assign(new Error('User rejected the request.'), { code: 4001 })
    },
    getEthereumProvider: async () => {
      log.push('provider')
      return {
        request: async (call: Request) => {
          requests.push(call)
          return replies.get(call.method)
        },
      }
    },
  } as unknown as ConnectedWallet
  return { wallet, log, requests, replies }
}

const calls: readonly BatchCall[] = [
  { to: ROUTER, data: '0xabcdef', value: 0n },
  { to: VAULT, data: '0x01', value: 0n },
]

describe('bnbBatchWallet', () => {
  it('switches to BNB Chain before it fetches the provider, so the provider talks to the right chain', async () => {
    const w = fakeWallet('eip155:8453')
    await bnbBatchWallet(w.wallet)
    expect(w.log).toEqual(['switch 56', 'provider'])
  })

  it('does not ask a wallet that is already on BNB Chain to switch', async () => {
    const w = fakeWallet('eip155:56')
    await bnbBatchWallet(w.wallet)
    expect(w.log).toEqual(['provider'])
  })

  it('fails with what the wallet threw when it will not switch, and never fetches the provider', async () => {
    const w = fakeWallet('eip155:1', { refuseSwitch: true })
    await expect(bnbBatchWallet(w.wallet)).rejects.toMatchObject({ code: 4001 })
    expect(w.log).toEqual(['switch 56'])
  })

  it('asks for the capabilities of this account on chain 56 only, and hands back the wallet\'s own reply untouched', async () => {
    const w = fakeWallet('eip155:56')
    const reply = { '0x38': { atomic: { status: 'supported' } } }
    w.replies.set('wallet_getCapabilities', reply)
    const batch = await bnbBatchWallet(w.wallet)
    expect(await batch.capabilities()).toBe(reply)
    expect(w.requests).toEqual([{ method: 'wallet_getCapabilities', params: [CHECKSUMMED, ['0x38']] }])
  })

  it('sends exactly the calls it is given, atomic, from the checked address, on chain 56, with no gas, capability or paymaster', async () => {
    const w = fakeWallet('eip155:56')
    const reply = { id: '0xbatch' }
    w.replies.set('wallet_sendCalls', reply)
    const batch = await bnbBatchWallet(w.wallet)
    expect(await batch.sendCalls(calls)).toBe(reply)
    expect(w.requests).toEqual([
      {
        method: 'wallet_sendCalls',
        params: [
          {
            version: '2.0.0',
            chainId: '0x38',
            from: CHECKSUMMED,
            atomicRequired: true,
            calls: [
              { to: ROUTER, data: '0xabcdef', value: '0x0' },
              { to: VAULT, data: '0x01', value: '0x0' },
            ],
          },
        ],
      },
    ])
    const [request] = w.requests[0]!.params as [Record<string, unknown>]
    expect(Object.keys(request).sort()).toEqual(['atomicRequired', 'calls', 'chainId', 'from', 'version'])
    for (const call of request.calls as Record<string, unknown>[]) expect(Object.keys(call).sort()).toEqual(['data', 'to', 'value'])
    // A wallet gets this as JSON, which cannot carry a bigint.
    expect(() => JSON.stringify(w.requests[0])).not.toThrow()
  })

  it('reads a batch by its id, and hands back the wallet\'s own reply untouched', async () => {
    const w = fakeWallet('eip155:56')
    const reply = { status: 200, atomic: true }
    w.replies.set('wallet_getCallsStatus', reply)
    const batch = await bnbBatchWallet(w.wallet)
    expect(await batch.callsStatus('0xbatch')).toBe(reply)
    expect(w.requests).toEqual([{ method: 'wallet_getCallsStatus', params: ['0xbatch'] }])
  })

  it('lets a wallet\'s refusal through as it came, for the core to read its code', async () => {
    const w = fakeWallet('eip155:56')
    const refusal = Object.assign(new Error('User rejected the request.'), { code: 4001 })
    const wallet = {
      ...w.wallet,
      getEthereumProvider: async () => ({
        request: async () => {
          throw refusal
        },
      }),
    } as unknown as ConnectedWallet
    const batch = await bnbBatchWallet(wallet)
    await expect(batch.sendCalls(calls)).rejects.toBe(refusal)
  })
})
