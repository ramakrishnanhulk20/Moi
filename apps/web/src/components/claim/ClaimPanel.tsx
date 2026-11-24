'use client'

import { DECLARATION_V1 } from '@moi/base/declaration'
import type { GiftRoute } from '@moi/base/link'
import { PrivyProvider, getEmbeddedConnectedWallet, getIdentityToken, usePrivy, useUser, useWallets, type PrivyClientConfig } from '@privy-io/react-auth'
import { Component, useMemo, useState, type ReactNode } from 'react'
import { getAddress, type Address, type Hex } from 'viem'
import { base, baseSepolia } from 'viem/chains'
import type { ClaimGiftStep } from '@/components/gift/GiftStage.tsx'
import { requestClaim, type ClaimAnswer } from '@/lib/claimRequest.ts'
import { claimRefusal, type RefusalWords } from '@/lib/claimWords.ts'
import { confirmClaim } from '@/lib/giftRead.ts'

// Privy throws on an app id that is not exactly this long, and the throw would take the page down.
const APP_ID_LENGTH = 25
const NETWORKS = { 8453: base, 84532: baseSepolia } as const

const LOST_TOUCH: RefusalWords = {
  text: 'This page lost touch with Moi before it heard back. Reload the page to see where the gift stands before trying again.',
  again: false,
}

function settings(chainId: keyof typeof NETWORKS): PrivyClientConfig {
  const network = NETWORKS[chainId]
  return {
    loginMethods: ['email', 'google'],
    embeddedWallets: { ethereum: { createOnLogin: 'users-without-wallets' } },
    defaultChain: network,
    supportedChains: [network],
    appearance: {
      theme: '#1A1012',
      accentColor: '#F2B13D',
      logo: '/v-mark.svg',
      landingHeader: 'Sign in to open your gift',
      loginMessage: 'Moi makes a wallet for you. No seed phrase, no fees.',
      walletChainType: 'ethereum-only',
    },
  }
}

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

type PanelProps = Readonly<{
  route: GiftRoute
  vault: Address
  claimKey: Hex
  /** Moves the envelope: sealed, opening while the claim is on its way, sealed again if it is refused. */
  onStep: (step: ClaimGiftStep) => void
  /** Called once the chain itself shows the gift in this person's wallet. */
  onMine: (hash: Hex, wallet: Address) => void
}>

type Phase = 'idle' | 'sending' | 'confirming' | 'unsure'

function ClaimSteps({ route, vault, claimKey, onStep, onMine }: PanelProps) {
  const { ready, authenticated, user, login, logout } = usePrivy()
  const { wallets } = useWallets()
  const { refreshUser } = useUser()
  const [agreed, setAgreed] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)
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
    setPhase('sending')
    onStep('opening')
    const recipient = getAddress(wallet.address)
    // The token is read right before each request: the server refuses one more than an hour old.
    const send = async (): Promise<ClaimAnswer> => {
      const token = await getIdentityToken()
      return token === null ? { kind: 'refused', code: 'sign_in_required' } : requestClaim(claimKey, route, vault, recipient, token)
    }
    let answer = await send()
    if (answer.kind === 'refused' && answer.code === 'sign_in_required') {
      // A token made before the wallet existed lists no wallet. A fresh one does, so ask Privy once and try again.
      try {
        await refreshUser()
        answer = await send()
      } catch {
        // The refresh failed: the first answer stands, and its words ask for a new sign-in.
      }
    }
    if (answer.kind === 'relayed') {
      setPhase('confirming')
      const landed = await confirmClaim(route, answer.hash, recipient)
      if (landed === 'landed') {
        onMine(answer.hash, recipient)
        return
      }
      setPhase('unsure')
      return
    }
    setRefusal(answer.kind === 'refused' ? claimRefusal(answer.code) : LOST_TOUCH)
    setPhase('idle')
    onStep('sealed')
  }

  const who = user?.email?.address ?? user?.google?.email ?? 'your account'
  const busy = phase !== 'idle'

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
        {wallet === null ? 'Setting up your wallet' : phase === 'sending' ? 'Opening your gift' : phase === 'confirming' ? 'Checking the chain' : 'Open my gift'}
      </button>
      <div role="status">
        {phase === 'sending' ? (
          <p className="claim-status">Moi is sending your gift and paying the network fee. This can take up to two minutes. Keep this page open.</p>
        ) : phase === 'confirming' ? (
          <p className="claim-status">Sent. Waiting for the chain to show it.</p>
        ) : phase === 'unsure' ? (
          <p className="desk-alert">
            Moi sent your gift, but this page could not see it on the chain yet. Wait a minute and reload: if the page says the gift has been opened, it is
            yours.
          </p>
        ) : refusal !== null ? (
          <p className="desk-alert">{refusal.text}</p>
        ) : null}
      </div>
    </div>
  )
}

/**
 * The last step of a gift's page: sign in, tick the declaration, open the gift. Sign-in is Privy's, and it is
 * loaded only here, after the page has taken the link's key out of the address bar, because Privy sends the
 * page's address to its server when a Google sign-in starts.
 */
export function ClaimPanel(props: PanelProps) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? ''
  const chainId = props.route.chainId
  const config = useMemo(() => settings(chainId), [chainId])
  const unavailable = (
    <p className="desk-alert" role="status">
      Sign-in could not start in this browser. It needs to keep a little site data. Allow that for this site, or open the link in another browser.
    </p>
  )
  if (appId.length !== APP_ID_LENGTH) return unavailable
  return (
    <SignInFailSafe fallback={unavailable}>
      <PrivyProvider appId={appId} config={config}>
        <ClaimSteps {...props} />
      </PrivyProvider>
    </SignInFailSafe>
  )
}
