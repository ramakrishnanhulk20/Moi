'use client'

import { usePrivy } from '@privy-io/react-auth'
import { useState } from 'react'
import { getAddress, type Address, type Hex } from 'viem'
import { OwnWallet } from '@/components/wallet/OwnWallet.tsx'
import { usePayingWallet } from '@/components/wallet/usePayingWallet.ts'
import { BNB_CHAIN_ID } from '@/lib/bnbChain.ts'
import { bnbRevertName, waitBnbMined } from '@/lib/bnbSentRead.ts'
import { bnbPorts, finishBnbWrap, type BnbPorts } from '@/lib/bnbSendRun.ts'
import { bnbSigner } from '@/lib/bnbSigner.ts'
import { revertName, waitMined } from '@/lib/sendChain.ts'
import type { SentGift } from '@/lib/sentGifts.ts'
import { backFaultWords, backRevertWords } from '@/lib/sentWords.ts'
import type { WalletCall } from '@/lib/takeBack.ts'
import { shortAddress } from '@/lib/vaults.ts'
import { walletFault } from '@/lib/walletFault.ts'
import { openWallet } from '@/lib/walletPort.ts'

type Props = Readonly<{
  chainId: number
  chain: string
  /** The one wallet the vault will take this call from, or null when any wallet will do. */
  must: Address | null
  coin: string
  yes: string
  onDone: () => void
  onCancel: () => void
}> &
  // One thing to do: send a call to the vault, or pay the wrap of a BNB Chain gift.
  (Readonly<{ call: WalletCall; wrap?: undefined }> | Readonly<{ wrap: SentGift; call?: undefined }>)

function Sender({ chainId, chain, call, wrap, must, coin, yes, onDone, onCancel }: Props) {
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
          This drop was sent from {shortAddress(must)}, and only that wallet can close it. The one connected is {shortAddress(wallet.address)}.
        </p>
        <button type="button" className="btn btn-small btn-dark-line" onClick={() => connect({ walletChainType: 'ethereum-only' })}>
          Use another wallet
        </button>
        {leave}
      </div>
    )
  }

  const finishWrap = async (record: SentGift) => {
    let ports: BnbPorts
    try {
      ports = bnbPorts(await bnbSigner(wallet), window.location.origin)
    } catch (error) {
      setSaid(backFaultWords(walletFault(error), coin))
      setBusy('no')
      return
    }
    // The first look at the wrap asks Moi whether it is paid already, before any wallet prompt.
    setBusy('chain')
    const outcome = await finishBnbWrap(record, ports, (step) => setBusy(step.kind === 'wrap' && step.stage === 'settling' ? 'chain' : 'wallet'))
    if (outcome.kind === 'wrapped') {
      onDone()
      return
    }
    setSaid(`${outcome.stop.message} ${outcome.stop.stillHeld}`)
    setBusy('no')
  }

  const send = async () => {
    setSaid(null)
    setBusy('wallet')
    if (wrap !== undefined) return finishWrap(wrap)
    if (call === undefined) return setBusy('no')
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
      onDone()
      return
    }
    if (mined.status === 'reverted') {
      const name = chainId === BNB_CHAIN_ID ? await bnbRevertName(getAddress(wallet.address), call, mined.blockNumber) : await revertName(chainId, getAddress(wallet.address), call, mined.blockNumber)
      setSaid(backRevertWords(name))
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

/**
 * One call to the vault from the visitor's own wallet: connect it, confirm, and wait for the chain. For a BNB Chain
 * gift whose wrap is unpaid it pays the wrap instead, through the BNB send code, and waits for Moi to settle it.
 */
export function SentWallet(props: Props) {
  return (
    <OwnWallet>
      <Sender {...props} />
    </OwnWallet>
  )
}
