import type { WalletSigner } from '@moi/bnb/client/x402'
import type { ConnectedWallet } from '@privy-io/react-auth'
import { createWalletClient, custom, getAddress, type EIP1193Provider } from 'viem'
import { BNB_CHAIN_ID, bsc } from './bnbChain.ts'

/**
 * The sender's own wallet as the BNB core's send flow uses it. A wallet on another chain is asked to switch to
 * BNB Chain first, and its provider is fetched only after that, because a provider fetched before a switch keeps
 * talking to the old chain. Calls carry no gas figure: the wallet works out its own. Throws what the wallet threw
 * when it will not switch.
 */
export async function bnbSigner(wallet: ConnectedWallet): Promise<WalletSigner> {
  if (wallet.chainId !== `eip155:${BNB_CHAIN_ID}`) await wallet.switchChain(BNB_CHAIN_ID)
  const provider = (await wallet.getEthereumProvider()) as EIP1193Provider
  const address = getAddress(wallet.address)
  const client = createWalletClient({ account: address, chain: bsc, transport: custom(provider) })
  return {
    address,
    sendTransaction: (tx) => client.sendTransaction({ account: address, chain: bsc, to: tx.to, data: tx.data, value: tx.value }),
    // The BNB package carries its own copy of viem's types, which do not match this app's copy even though the
    // typed data is the same object at run time.
    signTypedData: (typedData) => client.signTypedData(typedData as Parameters<typeof client.signTypedData>[0]),
    signMessage: (message) => client.signMessage({ account: address, message }),
  }
}
