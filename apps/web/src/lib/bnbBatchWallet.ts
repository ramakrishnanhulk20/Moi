import type { BatchWallet } from '@moi/bnb/client/batch'
import type { ConnectedWallet } from '@privy-io/react-auth'
import { getAddress } from 'viem'
import { BNB_CHAIN_ID } from './bnbChain.ts'

type RawProvider = Readonly<{ request: (call: { method: string; params: readonly unknown[] }) => Promise<unknown> }>

const CHAIN_HEX = '0x38'

/**
 * The sender's own wallet as the BNB core's one-confirmation path uses it: the wallet's own answers to the three
 * batch requests, handed back as they came, for the core to read. A wallet on another chain is asked to switch to
 * BNB Chain first, and its provider is fetched only after that, because a provider fetched before a switch keeps
 * talking to the old chain. The batch request names the chain, the sender and the calls and nothing else: no gas
 * figure, no capability and no paymaster, so the wallet works out its own. Throws what the wallet threw when it
 * will not switch.
 */
export async function bnbBatchWallet(wallet: ConnectedWallet): Promise<BatchWallet> {
  if (wallet.chainId !== `eip155:${BNB_CHAIN_ID}`) await wallet.switchChain(BNB_CHAIN_ID)
  const provider = (await wallet.getEthereumProvider()) as unknown as RawProvider
  const address = getAddress(wallet.address)
  return {
    capabilities: () => provider.request({ method: 'wallet_getCapabilities', params: [address, [CHAIN_HEX]] }),
    sendCalls: (calls) =>
      provider.request({
        method: 'wallet_sendCalls',
        params: [{ version: '2.0.0', chainId: CHAIN_HEX, from: address, atomicRequired: true, calls: calls.map(({ to, data }) => ({ to, data, value: '0x0' })) }],
      }),
    callsStatus: (id) => provider.request({ method: 'wallet_getCallsStatus', params: [id] }),
  }
}
