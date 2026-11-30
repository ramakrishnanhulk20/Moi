'use client'

import { usePrivy } from '@privy-io/react-auth'
import { useState } from 'react'
import { getAddress, type Address, type Hex } from 'viem'
import { OwnWallet } from '@/components/wallet/OwnWallet.tsx'
import { usePayingWallet } from '@/components/wallet/usePayingWallet.ts'
import { BNB_CHAIN_ID } from '@/lib/bnbChain.ts'
import { bnbRevertName, waitBnbMined } from '@/lib/bnbSentRead.ts'
import { bnbSigner } from '@/lib/bnbSigner.ts'
import { revertName, waitMined } from '@/lib/sendChain.ts'
import { backFaultWords, backRevertWords, VAULT_SENT_WORDS, vaultBackRevertWords } from '@/lib/sentWords.ts'
import type { WalletCall } from '@/lib/takeBack.ts'
import { shortAddress } from '@/lib/vaults.ts'
import { walletFault } from '@/lib/walletFault.ts'
import { openWallet } from '@/lib/walletPort.ts'

/** Names the vault's own error for a call it undid, from the wallet that sent it and the block it failed in. */
export type RevertNamer = (from: Address, call: WalletCall, blockNumber: bigint) => Promise<string | undefined>

type Props = Readonly<{
  chainId: number
  chain: string
  call: WalletCall
  /** The one wallet the vault will take this call from, or null when any wallet will do. */
  must: Address | null
  coin: string
  yes: string
  /** Called with the transaction's hash once the chain says it was mined without being undone. */
  onDone: (hash: Hex) => void
  onCancel: () => void
  /** For a call to a version 3 vault: names a revert, and words it, with that vault's own errors. Without it the first vaults' errors are used. */
  revertNamer?: RevertNamer
  /** True when the call takes back a gift for one person, so a wrong wallet is told which wallet sent it. */
  personal?: boolean
}>

function Sender({ chainId, chain, call, must, coin, yes, onDone, onCancel, revertNamer, personal }: Props) {
  const { ready } = usePrivy()
  const { wallet, ready: walletsReady, connect } = usePayingWallet({ must })
  const [busy, setBusy] = useState<'no' | 'wallet' | 'chain'>('no')
  const [said, setSaid] = useState<string | null>(null)

  if (!ready || !walletsReady) {
    return (
      <p className="sent-said" role="status">
        Getting wallets ready.
      </p>
    )
  }

  const leave = (
    <button type="button" className="sent-link" disabled={busy !== 'no'} onClick={onCancel}>
      Leave it
    </button>
  )

  if (wallet === null) {
    return (
      <div className="sent-ask">
        <button type="button" className="btn btn-small btn-dark" onClick={() => connect({ walletChainType: 'ethereum-only' })}>
          Connect a wallet
        </button>
        {leave}
      </div>
    )
  }

  if (must !== null && wallet.address.toLowerCase() !== must.toLowerCase()) {
    return (
      <div className="sent-ask">
        <p>
          {personal === true
            ? VAULT_SENT_WORDS.wrongWallet(must)
            : `This drop was sent from ${shortAddress(must)}, and only that wallet can close it. The one connected is ${shortAddress(wallet.address)}.`}
        </p>
        <button type="button" className="btn btn-small btn-dark-line" onClick={() => connect({ walletChainType: 'ethereum-only' })}>
          Use another wallet
        </button>
        {leave}
      </div>
    )
  }

  const send = async () => {
    setSaid(null)
    setBusy('wallet')
    let hash: Hex
    try {
      if (chainId === BNB_CHAIN_ID) {
        const signer = await bnbSigner(wallet)
        hash = await signer.sendTransaction({ to: call.to, data: call.data, value: 0n, chainId: BNB_CHAIN_ID })
      } else {
        const port = await openWallet(wallet, chainId)
        hash = await port.sendOne(call)
      }
    } catch (error) {
      setSaid(backFaultWords(walletFault(error), coin))
      setBusy('no')
      return
    }
    setBusy('chain')
    const mined = chainId === BNB_CHAIN_ID ? await waitBnbMined(hash) : await waitMined(chainId, hash)
    if (mined.status === 'success') {
      onDone(hash)
      return
    }
    if (mined.status === 'reverted') {
      const from = getAddress(wallet.address)
      if (revertNamer !== undefined) {
        setSaid(vaultBackRevertWords(await revertNamer(from, call, mined.blockNumber)))
      } else {
        const name = chainId === BNB_CHAIN_ID ? await bnbRevertName(from, call, mined.blockNumber) : await revertName(chainId, from, call, mined.blockNumber)
        setSaid(backRevertWords(name))
      }
    } else {
      setSaid('Your wallet sent it, but the chain has not confirmed it after two minutes. Look again in a little while.')
    }
    setBusy('no')
  }

  return (
    <div className="sent-ask">
      <button type="button" className="btn btn-small btn-dark" disabled={busy !== 'no'} onClick={() => void send()}>
        {busy === 'wallet' ? 'Confirm in your wallet' : busy === 'chain' ? `Confirming on ${chain}` : yes}
      </button>
      {leave}
      <div role="status">{said === null ? null : <p className="sent-alert">{said}</p>}</div>
    </div>
  )
}

/** One call to the vault from the visitor's own wallet: connect it, confirm, and wait for the chain. */
export function SentWallet(props: Props) {
  return (
    <OwnWallet>
      <Sender {...props} />
    </OwnWallet>
  )
}
