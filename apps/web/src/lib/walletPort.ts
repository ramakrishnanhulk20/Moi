import { DATA_SUFFIX } from '@moi/base/builderCode'
import type { ConnectedWallet } from '@privy-io/react-auth'
import {
  createWalletClient,
  custom,
  getAddress,
  type Address,
  type EIP1193Provider,
  type Hex,
  type Log,
  type TypedData,
  type TypedDataDefinition,
} from 'viem'
import { base, baseSepolia } from 'viem/chains'
import type { BatchLanding, SendWalletPort } from './sendRun.ts'

// The sender's own wallet, as the send flow uses it. Moi never holds the sender's money or keys: every call
// here is shown by the wallet to its owner, who says yes or no.

const CHAINS = { 8453: base, 84532: baseSepolia } as const

const BATCH_WAIT_MS = 120_000

/** A call to send. With `gas`, the wallet is given that fee limit; without it, the wallet works out its own. */
export type PortCall = Readonly<{ to: Address; data: Hex; gas?: bigint }>

export type WalletPort = Omit<SendWalletPort, 'sendOne'> &
  Readonly<{
    sendOne: (call: PortCall) => Promise<Hex>
    /**
     * Asks the wallet to sign typed data with eth_signTypedData_v4 and answers the signature. Bigints in the
     * message go to the wallet as decimal text. Throws what the wallet threw, and viem's error for typed data
     * whose values do not fit their types, before the wallet is asked.
     */
    signTypedData: <const typedData extends TypedData | Record<string, unknown>, primaryType extends keyof typedData | 'EIP712Domain'>(
      typedData: TypedDataDefinition<typedData, primaryType>,
    ) => Promise<Hex>
    /**
     * The wallet's own wallet_getCapabilities answer for this chain, unread, or null when the wallet does not
     * answer or names nothing for this chain. canBatch is the one reading of it the batch path relies on.
     */
    capabilities: () => Promise<Readonly<Record<string, unknown>> | null>
  }>

/** `paymasterUrl`, when set, is handed to the wallet with the batch so that Moi's paymaster can pay the network fee. */
export type OpenOptions = Readonly<{ paymasterUrl?: string }>

/**
 * Gets a connected wallet ready for one chain. A wallet on another chain is asked to switch first, and its
 * provider is fetched only after that, because a provider fetched before a switch keeps talking to the old
 * chain. Throws what the wallet threw when it will not switch, and RangeError for a chain this page does not send on.
 */
export async function openWallet(wallet: ConnectedWallet, chainId: number, options?: OpenOptions): Promise<WalletPort> {
  const chain = CHAINS[chainId as keyof typeof CHAINS]
  if (chain === undefined) throw new RangeError('This page does not send on that chain.')
  if (wallet.chainId !== `eip155:${chainId}`) await wallet.switchChain(chainId)
  const provider = (await wallet.getEthereumProvider()) as EIP1193Provider
  const address = getAddress(wallet.address)
  const client = createWalletClient({ account: address, chain, transport: custom(provider) })
  const paymasterUrl = options?.paymasterUrl

  return {
    address,
    async canBatch() {
      try {
        const able = (await client.getCapabilities({ account: address, chainId })) as {
          atomic?: { status?: unknown; supported?: unknown }
          atomicBatch?: { supported?: unknown }
        }
        // 'ready' is a wallet that can become a batching account when its owner agrees; it asks them itself.
        // Wallets answer in three spellings: the standard's atomic.status, the older atomicBatch.supported, and
        // atomic.supported, which Coinbase's own pages show for its passkey wallet.
        return (
          able.atomic?.status === 'supported' ||
          able.atomic?.status === 'ready' ||
          able.atomic?.supported === true ||
          able.atomicBatch?.supported === true
        )
      } catch {
        return false
      }
    },
    async sendBatch(calls, accepted): Promise<BatchLanding> {
      // All or nothing is required, not preferred: a wallet that cannot promise it must refuse.
      // Base credits a batch only by the Builder Code at the very end of the transaction input or the user
      // operation's call data, and only the wallet writes those bytes, so it is asked to. Optional, because a
      // wallet that does not know the capability must still send. Each call keeps its own suffix too: Moi's
      // checks and the paymaster read it there.
      const { id } = await client.sendCalls({
        account: address,
        chain,
        calls: calls.map(({ to, data }) => ({ to, data })),
        forceAtomic: true,
        capabilities: {
          dataSuffix: { value: DATA_SUFFIX, optional: true },
          ...(paymasterUrl === undefined || paymasterUrl === '' ? {} : { paymasterService: { url: paymasterUrl } }),
        },
      })
      accepted()
      try {
        const landed = await client.waitForCallsStatus({ id, timeout: BATCH_WAIT_MS, pollingInterval: 1_500, throwOnFailure: false })
        if (landed.status === 'success') return { kind: 'landed', logs: (landed.receipts ?? []).flatMap((receipt) => receipt.logs as unknown as Log[]) }
        return landed.status === 'failure' ? { kind: 'failed' } : { kind: 'unknown' }
      } catch {
        // The wallet took the batch and then could not be asked about it. That is not a failure to send.
        return { kind: 'unknown' }
      }
    },
    sendOne(call) {
      return client.sendTransaction({ account: address, chain, to: call.to, data: call.data, ...(call.gas === undefined ? {} : { gas: call.gas }) })
    },
    signTypedData(typedData) {
      return client.signTypedData({ ...typedData, account: address } as Parameters<typeof client.signTypedData>[0])
    },
    async capabilities() {
      try {
        const answer: unknown = await client.getCapabilities({ account: address, chainId })
        return typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? (answer as Readonly<Record<string, unknown>>) : null
      } catch {
        return null
      }
    },
  }
}
