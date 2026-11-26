import { createPublicClient, defineChain, getAddress, http, type Address, type PublicClient } from 'viem'
import { bsc as viemBsc } from 'viem/chains'
import { VAULTS } from './vaults.ts'

// BNB Chain as the send page talks to it: the chain, the node and the vault.

/** BNB Smart Chain's chain id. */
export const BNB_CHAIN_ID = 56

// The BNB Chain team's own RPC. viem's bsc defaults to a third-party RPC, and Privy hands rpcUrls.default to
// wallets that need to add the chain, so a wallet that adds BNB Chain from this page is given the team's node.
export const BSC_RPC = 'https://bsc-dataseed.bnbchain.org'

export const bsc = defineChain({ ...viemBsc, rpcUrls: { default: { http: [BSC_RPC] } } })

const record = VAULTS.find((vault) => vault.chainId === BNB_CHAIN_ID)
if (record === undefined) throw new Error('The vault list has no BNB Chain vault.')

/** The BNB Chain gift vault, from the one vault list the pages share. */
export const BNB_VAULT: Address = getAddress(record.address)

// The BNB core's sendGift still requires a payee until its wrap is removed. Nothing is ever paid to it: a send
// stops at link-ready. The core order that drops the requirement also removes this line.
export const WRAP_PAY_TO: Address = getAddress('0x96E854aBDdc5C618ca843956d1303017b586aB75')

/** A reader for BNB Chain on the team's own node. Building one opens no connection. */
export function bnbReader(): PublicClient {
  return createPublicClient({ chain: bsc, transport: http(BSC_RPC) })
}
