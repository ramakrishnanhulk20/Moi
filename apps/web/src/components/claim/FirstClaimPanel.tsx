'use client'

import { DECLARATION_V1 } from '@moi/base/declaration'
import { ClaimFlowError, claimGift, type ClaimFlowErrorCode } from '@moi/bnb/client/claim'
import { PrivyProvider, getEmbeddedConnectedWallet, usePrivy, useWallets, type PrivyClientConfig } from '@privy-io/react-auth'
import { Component, useState, type ReactNode } from 'react'
import { getAddress, type Address, type Hex } from 'viem'
import { bsc } from 'viem/chains'

// Privy throws on an app id that is not exactly this long, and the throw would take the page down.
const APP_ID_LENGTH = 25

const CONFIG: PrivyClientConfig = {
  loginMethods: ['email', 'google'],
  embeddedWallets: { ethereum: { createOnLogin: 'users-without-wallets' } },
  defaultChain: bsc,
  supportedChains: [bsc],
  appearance: {
    theme: '#1A1012',
    accentColor: '#F2B13D',
    logo: '/v-mark.svg',
    landingHeader: 'Sign in to open your gift',
    loginMessage: 'Moi makes a wallet for you. No seed phrase, no fees.',
    walletChainType: 'ethereum-only',
  },
}

// The refusals where a second go can help: the server or the chain did not answer, or the claim was sent and
// is not confirmed yet. Every other refusal is final until the person changes something.
const TRY_AGAIN_CODES: ReadonlySet<ClaimFlowErrorCode> = new Set(['server_unreachable', 'unconfirmed', 'chain_unavailable'])

const SOMETHING_WENT_WRONG = 'Something went wrong on our side. Nothing was lost. Try again in a minute.'

type Refusal = Readonly<{ text: string; again: boolean }>

/**
 * A browser that blocks site data makes Privy throw as it starts, which would take the whole page down. The
 * page carries on without sign-in instead, and says so.
 */
class SignInFailSafe extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/**
 * The reader claimGift wants, taken from its own signature. The BNB package carries its own copy of viem's types,
 * which do not match this app's copy even though the objects are the same at run time.
 */
export type BnbReader = Parameters<typeof claimGift>[0]['publicClient']

/** Where a claim is, as the rest of the page needs to know it. BNB Chain claims have one wait: Moi sending it. */
export type FirstClaimProgress = 'idle' | 'sending'

type PanelProps = Readonly<{
  giftId: bigint
  vault: Address
  claimKey: Hex
  /** The page's reader for BNB Chain, which claimGift uses to see the claim land. */
  publicClient: BnbReader
  /** Told when the claim is on its way, and when it stops without a gift. */
  onProgress: (progress: FirstClaimProgress) => void
  /** Called once the chain itself shows the gift in this person's wallet. */
  onMine: (hash: Hex, wallet: Address) => void
}>

function ClaimSteps({ giftId, vault, claimKey, publicClient, onProgress, onMine }: PanelProps) {
  const { ready, authenticated, user, login, logout } = usePrivy()
  const { wallets } = useWallets()
  const [agreed, setAgreed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const wallet = getEmbeddedConnectedWallet(wallets)

  if (!ready) {
    return (
      <p className="claim-status" role="status">
        Getting sign-in ready.
      </p>
    )
  }

  if (!authenticated) {
    return (
      <div className="claim">
        <button type="button" className="btn btn-gold" onClick={() => login()}>
          Sign in to open it
        </button>
        <p className="claim-status">With an email or Google. Moi makes a wallet for you behind that sign-in: no app, no seed phrase, no fee.</p>
      </div>
    )
  }

  const open = async () => {
    if (wallet === null) return
    setRefusal(null)
    setBusy(true)
    onProgress('sending')
    const recipient = getAddress(wallet.address)
    try {
      const { txHash } = await claimGift(
        { fetch: window.fetch.bind(window), origin: window.location.origin, publicClient, vault },
        { giftId, claimKey, recipient, declaration: true },
      )
      onMine(txHash, recipient)
    } catch (error) {
      setRefusal(error instanceof ClaimFlowError ? { text: error.message, again: TRY_AGAIN_CODES.has(error.code) } : { text: SOMETHING_WENT_WRONG, again: false })
      setBusy(false)
      onProgress('idle')
    }
  }

  const who = user?.email?.address ?? user?.google?.email ?? 'your account'

  return (
    <div className="claim">
      <p className="claim-status">
        Signed in as <span className="claim-who">{who}</span>.{' '}
        <button type="button" className="claim-link" onClick={() => void logout()} disabled={busy}>
          Not you? Sign out
        </button>
      </p>
      <label className="claim-declare">
        <input type="checkbox" checked={agreed} disabled={busy} onChange={(event) => setAgreed(event.target.checked)} />
        <span>{DECLARATION_V1}</span>
      </label>
      <button type="button" className="btn btn-gold" disabled={!agreed || wallet === null || busy} onClick={() => void open()}>
        {wallet === null ? 'Setting up your wallet' : 'Open my gift'}
      </button>
      <div role="status">
        {refusal === null ? null : refusal.again ? (
          <div className="desk-alert claim-ask">
            <p>{refusal.text}</p>
            <button type="button" className="btn btn-small btn-line" onClick={() => void open()}>
              Try again
            </button>
          </div>
        ) : (
          <p className="desk-alert">{refusal.text}</p>
        )}
      </div>
    </div>
  )
}

/**
 * The last step of a first-form gift's page: sign in, tick the declaration, open the gift. Sign-in is Privy's,
 * and it is loaded only here, after the page has taken the link's key out of the address bar, because Privy
 * sends the page's address to its server when a Google sign-in starts. Moi's server pays the network fee.
 */
export function FirstClaimPanel(props: PanelProps) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? ''
  const unavailable = (
    <p className="desk-alert" role="status">
      Sign-in could not start in this browser. It needs to keep a little site data. Allow that for this site, or open the link in another browser.
    </p>
  )
  if (appId.length !== APP_ID_LENGTH) return unavailable
  return (
    <SignInFailSafe fallback={unavailable}>
      <PrivyProvider appId={appId} config={CONFIG}>
        <ClaimSteps {...props} />
      </PrivyProvider>
    </SignInFailSafe>
  )
}
