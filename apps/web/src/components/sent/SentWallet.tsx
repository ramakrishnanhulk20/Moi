'use client'

import { usePrivy } from '@privy-io/react-auth'
import { useEffect, useState } from 'react'
import { getAddress, isAddress, type Address, type Hex } from 'viem'
import { OwnWallet } from '@/components/wallet/OwnWallet.tsx'
import { usePayingWallet } from '@/components/wallet/usePayingWallet.ts'
import { BNB_CHAIN_ID, bnbReader } from '@/lib/bnbChain.ts'
import { bnbRevertName, waitBnbMined } from '@/lib/bnbSentRead.ts'
import { bnbSigner } from '@/lib/bnbSigner.ts'
import { readerFor } from '@/lib/giftRead.ts'
import { revertName, waitMined } from '@/lib/sendChain.ts'
import { backFaultWords, backRevertDataWords, backRevertWords, VAULT_SENT_WORDS, vaultBackRevertWords } from '@/lib/sentWords.ts'
import { boundedCheck, checkBeforeWallet, dryRunOn, type BeforeWallet, type WalletCall } from '@/lib/takeBack.ts'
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
  // Bumped after a try that did not go through, so the next tap rests on a fresh check of the chain as it is then.
  const [round, setRound] = useState(0)
  const [checked, setChecked] = useState<Readonly<{ key: string; before: BeforeWallet }> | null>(null)

  const from = wallet !== null && isAddress(wallet.address, { strict: false }) ? getAddress(wallet.address) : null
  const mayCall = from !== null && (must === null || from.toLowerCase() === must.toLowerCase())
  const v3 = revertNamer !== undefined
  const { to, data } = call
  // The check runs as soon as the wallet that will send is known, never between the Yes tap and the wallet: Safari
  // opens a wallet's popup (Base Account, Coinbase) only from a tap with no network wait before it.
  const checkKey = ready && walletsReady && mayCall ? `${chainId}:${from}:${to}:${data}:${round}` : null
  useEffect(() => {
    if (checkKey === null || from === null) return
    let current = true
    // Moi's own reader for the chain, the one the Sent page reads gifts with: a gift opened since that read stops here,
    // before the sender pays a fee for a call the vault would undo.
    const reader = chainId === BNB_CHAIN_ID ? bnbReader() : readerFor(chainId)
    void boundedCheck(checkBeforeWallet(dryRunOn(reader), { to, data }, from, (revertData) => backRevertDataWords(chainId, v3, revertData))).then((before) => {
      if (current) setChecked({ key: checkKey, before })
    })
    return () => {
      current = false
    }
  }, [checkKey, chainId, from, to, data, v3])
  const before = checked !== null && checked.key === checkKey ? checked.before : null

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

  // The wallet is asked before anything here is awaited, so the tap that opens it is still the sender's own.
  const send = async () => {
    if (before === null || !before.go || from === null) return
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
      setRound((was) => was + 1)
      return
    }
    setBusy('chain')
    const mined = chainId === BNB_CHAIN_ID ? await waitBnbMined(hash) : await waitMined(chainId, hash)
    if (mined.status === 'success') {
      onDone(hash)
      return
    }
    if (mined.status === 'reverted') {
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
    setRound((was) => was + 1)
  }

  // A call the vault would undo has no Yes at all: its words stand where the button was.
  const refused = before !== null && !before.go ? before.words : null
  const shown = refused ?? said

  return (
    <div className="sent-ask">
      {refused === null ? (
        <button type="button" className="btn btn-small btn-dark" disabled={busy !== 'no' || before === null} onClick={() => void send()}>
          {busy === 'wallet' ? 'Confirm in your wallet' : busy === 'chain' ? `Confirming on ${chain}` : yes}
        </button>
      ) : null}
      {leave}
      <div role="status">{shown === null ? null : <p className="sent-alert">{shown}</p>}</div>
    </div>
  )
}

/**
 * One call to the vault from the visitor's own wallet: connect it, check the call on Moi's reader as soon as the wallet
 * that may send it is connected, at most CHECK_BEFORE_WALLET_MS, then confirm and wait for the chain. A call the vault
 * would undo shows its words in place of the Yes button, and no wallet opens. The Yes tap asks the wallet before any
 * read, so a wallet that opens a popup is opened by the tap itself.
 */
export function SentWallet(props: Props) {
  return (
    <OwnWallet>
      <Sender {...props} />
    </OwnWallet>
  )
}
