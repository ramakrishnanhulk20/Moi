'use client'

import { PrivyProvider, useConnectWallet, usePrivy, useWallets, type PrivyClientConfig } from '@privy-io/react-auth'
import { Component, useState, type ReactNode } from 'react'
import { getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import type { RefusalWords } from '@/lib/claimWords.ts'
import { sharesText } from '@/lib/giftView.ts'
import { chainTime, vaultFor } from '@/lib/giftRead.ts'
import { requestGift, type GiftBundle } from '@/lib/sendRequest.ts'
import { dollarsText } from '@/lib/sendTerms.ts'
import { sendRefusal } from '@/lib/sendWords.ts'
import type { StockChoice } from '@/lib/stockFeed.ts'
import { shortAddress } from '@/lib/vaults.ts'

// Privy throws on an app id that is not exactly this long, and the throw would take the page down.
const APP_ID_LENGTH = 25
// Every stock a gift can hold counts shares with this many decimal places.
const STOCK_DECIMALS = 8

const SETTINGS: PrivyClientConfig = {
  loginMethods: ['wallet'],
  defaultChain: base,
  supportedChains: [base],
  appearance: {
    theme: '#1A1012',
    accentColor: '#F2B13D',
    logo: '/v-mark.svg',
    walletChainType: 'ethereum-only',
  },
}

const LOST_TOUCH: RefusalWords = { text: 'This page lost touch with Moi before it heard back. Nothing was spent. Try again.', again: true }
const NO_CLOCK: RefusalWords = { text: 'The chain did not answer, so the gift could not be timed. Nothing was spent. Try again in a minute.', again: true }

/** A browser that blocks site data makes Privy throw as it starts. The page carries on without it, and says so. */
class WalletFailSafe extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

type WalletProps = Readonly<{
  stock: StockChoice | undefined
  /** The gift's total in USDC units, or undefined while the form is not right yet. */
  total: bigint | undefined
  people: number
  note: string
  waitSeconds: number
  agreed: boolean
}>

// A key for a gift that is only being checked. Nothing is funded behind it, so it lives in memory and is thrown
// away with the page.
function freshKey(): Hex {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const key: Hex = `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
    try {
      privateKeyToAccount(key)
      return key
    } catch {
      // One draw in 2^128 is not a usable key: draw again.
    }
  }
}

function Checked({ bundle, stock }: { bundle: GiftBundle; stock: StockChoice }) {
  return (
    <div className="send-checked" role="status">
      <p className="send-checked-title">This gift checks out.</p>
      <dl>
        <div>
          <dt>It buys</dt>
          <dd>
            {sharesText(bundle.amountOut, STOCK_DECIMALS)} shares of {stock.name}
          </dd>
        </div>
        <div>
          <dt>At the least</dt>
          <dd>{sharesText(bundle.minOut, STOCK_DECIMALS)} shares, if the price moves before your wallet signs</dd>
        </div>
        {bundle.slots > 1 ? (
          <div>
            <dt>Each person</dt>
            <dd>
              {sharesText(bundle.amountPerSlot, STOCK_DECIMALS)} shares, for {bundle.slots.toLocaleString('en-US')} people
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  )
}

function Steps({ stock, total, people, note, waitSeconds, agreed }: WalletProps) {
  const { ready } = usePrivy()
  const { wallets, ready: walletsReady } = useWallets()
  const { connectWallet } = useConnectWallet()
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)
  const [bundle, setBundle] = useState<GiftBundle | null>(null)

  if (!ready || !walletsReady) {
    return (
      <p className="send-status" role="status">
        Getting wallets ready.
      </p>
    )
  }

  // The wallet that pays is the sender's own, never one Moi made: the money in a gift never passes through Moi.
  const wallet = wallets.find((entry) => entry.walletClientType !== 'privy') ?? null

  if (wallet === null) {
    return (
      <div className="send-wallet">
        <button type="button" className="btn btn-dark" onClick={() => connectWallet({ walletChainType: 'ethereum-only' })}>
          Connect a wallet
        </button>
        <p className="send-said">The wallet that pays. It needs USDC on the stock&rsquo;s chain, and a little of that chain&rsquo;s coin for the network fee.</p>
      </div>
    )
  }

  const check = async () => {
    if (stock === undefined || total === undefined) return
    setBusy(true)
    setRefusal(null)
    setBundle(null)
    const now = await chainTime(stock.chainId)
    if (now === undefined) {
      setRefusal(NO_CLOCK)
      setBusy(false)
      return
    }
    const vault = vaultFor(stock.chainId) ?? null
    const claimKey = freshKey()
    // A note can only be sealed against a real vault. Where the chain has none yet, the check runs without it.
    let sealed: Hex = '0x'
    if (vault !== null && note.trim() !== '') {
      const { publicNote, sealNote } = await import('@moi/base/note')
      const result = people === 1 ? await sealNote(note, claimKey, { chainId: stock.chainId, vault }) : publicNote(note)
      if (!result.ok) {
        setRefusal({ text: result.reason === 'too_long' ? 'The note is too long. Shorten it a little.' : 'The note has characters that cannot be stored. Remove any unusual symbols.', again: false })
        setBusy(false)
        return
      }
      sealed = result.note
    }
    const answer = await requestGift({
      chainId: stock.chainId,
      stock: getAddress(stock.token),
      usdcIn: total,
      buyer: getAddress(wallet.address),
      people,
      claimKey,
      vault,
      expiry: now + BigInt(waitSeconds),
      note: sealed,
    })
    if (answer.kind === 'bundle') setBundle(answer.bundle)
    else setRefusal(answer.kind === 'refused' ? sendRefusal(answer.code) : LOST_TOUCH)
    setBusy(false)
  }

  const canCheck = stock !== undefined && total !== undefined && agreed

  return (
    <div className="send-wallet">
      <p className="send-said">
        Paying from <span className="send-from">{shortAddress(wallet.address)}</span>.{' '}
        <button type="button" className="send-link" disabled={busy} onClick={() => void wallet.disconnect()}>
          Use another wallet
        </button>
      </p>
      <button type="button" className="btn btn-dark" disabled={!canCheck || busy} onClick={() => void check()}>
        {busy ? 'Checking the gift' : total === undefined ? 'Check this gift' : `Check this ${dollarsText(total)} gift`}
      </button>
      <div role="status">
        {busy ? (
          <p className="send-said">Moi is pricing the gift and trying the purchase out. Nothing is spent by checking.</p>
        ) : !canCheck ? (
          <p className="send-said">{stock === undefined ? 'Pick a stock first.' : total === undefined ? 'Set the amount first.' : 'Tick the declaration first.'}</p>
        ) : null}
        {refusal === null ? null : <p className="send-alert">{refusal.text}</p>}
        {bundle !== null && stock !== undefined ? <Checked bundle={bundle} stock={stock} /> : null}
      </div>
    </div>
  )
}

/**
 * The last part of the send page: connect the wallet that pays, then have Moi's server price and check the
 * gift. Privy is used only to connect the sender's own wallet, and is loaded only here.
 */
export function SendWallet(props: WalletProps) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? ''
  const unavailable = (
    <p className="send-alert" role="status">
      Wallets could not be reached in this browser. It needs to keep a little site data. Allow that for this site, or try another browser.
    </p>
  )
  if (appId.length !== APP_ID_LENGTH) return unavailable
  return (
    <WalletFailSafe fallback={unavailable}>
      <PrivyProvider appId={appId} config={SETTINGS}>
        <Steps {...props} />
      </PrivyProvider>
    </WalletFailSafe>
  )
}
