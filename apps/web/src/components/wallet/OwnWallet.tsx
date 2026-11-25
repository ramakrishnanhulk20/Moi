'use client'

import { PrivyProvider, type PrivyClientConfig } from '@privy-io/react-auth'
import { Component, type ReactNode } from 'react'
import { base, baseSepolia } from 'viem/chains'
import './wallet.css'

// Privy throws on an app id that is not exactly this long, and the throw would take the page down.
const APP_ID_LENGTH = 25

// Wallets only: a sender pays from a wallet of their own, never from one Moi made for them.
const SETTINGS: PrivyClientConfig = {
  loginMethods: ['wallet'],
  defaultChain: base,
  supportedChains: [base, baseSepolia],
  appearance: {
    theme: '#1A1012',
    accentColor: '#F2B13D',
    logo: '/v-mark.svg',
    walletChainType: 'ethereum-only',
    // Wallets are the only way in here, so they are what the list opens on. Privy warns on every render otherwise.
    showWalletLoginFirst: true,
  },
}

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

/**
 * Everything inside can connect the visitor's own wallet. Privy is used for that and nothing else here, and it
 * is a large download, so the parts of a page that need this are loaded only when someone reaches them.
 */
export function OwnWallet({ children }: { children: ReactNode }) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? ''
  const unavailable = (
    <p className="wallet-alert" role="status">
      Wallets could not be reached in this browser. It needs to keep a little site data. Allow that for this site, or try another browser.
    </p>
  )
  if (appId.length !== APP_ID_LENGTH) return unavailable
  return (
    <WalletFailSafe fallback={unavailable}>
      <PrivyProvider appId={appId} config={SETTINGS}>
        {children}
      </PrivyProvider>
    </WalletFailSafe>
  )
}
