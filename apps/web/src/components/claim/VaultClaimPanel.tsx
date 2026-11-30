'use client'

import { PrivyProvider, getEmbeddedConnectedWallet, getIdentityToken, usePrivy, useUser, useWallets, type PrivyClientConfig } from '@privy-io/react-auth'
import { Component, useEffect, useMemo, useState, type ReactNode } from 'react'
import { getAddress, type Address, type Hex } from 'viem'
import { base, bsc } from 'viem/chains'
import { claimRefusal, staleApprovalRetryLine, type RefusalWords } from '@/lib/claimWords.ts'
import { declarationFor, requestVaultClaim, type VaultClaimAnswer } from '@/lib/vaultClaimRequest.ts'
import { confirmVaultClaim, hasClaimed, readVaultGift, type VaultChainId, type VaultReader } from '@/lib/vaultGiftRead.ts'

// Privy throws on an app id that is not exactly this long, and the throw would take the page down.
const APP_ID_LENGTH = 25
// Sign-in is set up for the gift's own chain only, so a wallet made here never offers another chain.
const NETWORKS = { 8453: base, 56: bsc } as const

const LOST_TOUCH: RefusalWords = {
  text: 'This page lost touch with Moi before it heard back. Reload the page to see where the gift stands before trying again.',
  again: false,
}

const UNSURE_WORDS =
  'Moi sent your gift, but this page could not see it on the chain yet. Wait a minute and reload: if the page says the gift has been opened, it is yours.'

function settings(chainId: VaultChainId): PrivyClientConfig {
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

/** Where a claim is, as the rest of the page needs to know it. */
export type VaultClaimProgress = 'idle' | 'sending' | 'confirming'

type Phase = VaultClaimProgress | 'unsure'

type PanelProps = Readonly<{
  chainId: VaultChainId
  vault: Address
  giftId: bigint
  claimKey: Hex
  /** Told where the claim is: on its way to the chain, being confirmed, or not in flight. */
  onProgress: (progress: VaultClaimProgress) => void
  /** Told the line to show while Moi sends the claim a second time, and null when that is over. */
  onNotice: (line: string | null) => void
  /** Called once the vault itself shows the gift paid to this person's wallet. */
  onMine: (hash: Hex, wallet: Address) => void
}>

/** Everything one claim attempt needs, so the attempt can be run and tested without the sign-in widget. */
export type ClaimRun = Readonly<{
  chainId: VaultChainId
  vault: Address
  giftId: bigint
  claimKey: Hex
  recipient: Address
  /** The sign-in's identity token, read fresh for each request: the server refuses one more than an hour old. */
  getToken: () => Promise<string | null>
  refreshUser: () => Promise<unknown>
  /** The vault's approvalEpoch right now, or undefined when it could not be read. */
  readEpoch: () => Promise<bigint | undefined>
  onNotice: (line: string | null) => void
  onConfirming: () => void
  /** Moi's reader for the chain, handed in by tests. */
  reader?: VaultReader
}>

/**
 * How one claim ended: 'claimed' only when the vault's own GiftClaimed was seen for this gift and this wallet,
 * 'unsure' when Moi said it sent the claim and the page could not see it land, and 'refused' with the words to show.
 */
export type ClaimResult = Readonly<{ kind: 'claimed'; hash: Hex }> | Readonly<{ kind: 'unsure' }> | Readonly<{ kind: 'refused'; words: RefusalWords }>

/**
 * Sends one slot of the gift to `recipient` through Moi's relayer and waits for the vault's own word that it
 * landed. A sign-in token made before the wallet existed lists no wallet, so one 'sign_in_required' is answered with
 * a refresh of the user and one more try. A relayed claim that fails its simulation after Moi's go-ahead went out
 * of date (the vault's approvalEpoch moved while it was on its way) is sent once more with a fresh go-ahead, and
 * never a second time. Never throws.
 */
export async function runVaultClaim(run: ClaimRun): Promise<ClaimResult> {
  const epochBefore = await run.readEpoch()
  const send = async (): Promise<VaultClaimAnswer> => {
    let token: string | null
    try {
      token = await run.getToken()
    } catch {
      token = null
    }
    return token === null ? { kind: 'refused', code: 'sign_in_required' } : requestVaultClaim(run.claimKey, run.chainId, run.vault, run.giftId, run.recipient, token)
  }

  let answer = await send()
  if (answer.kind === 'refused' && answer.code === 'sign_in_required') {
    try {
      await run.refreshUser()
      answer = await send()
    } catch {
      // The refresh failed: the first answer stands, and its words ask for a new sign-in.
    }
  }
  if (answer.kind === 'refused' && answer.code === 'relay_failed:simulation_failed') {
    const line = staleApprovalRetryLine(answer.code, epochBefore, await run.readEpoch())
    if (line !== null) {
      run.onNotice(line)
      answer = await send()
    }
  }

  if (answer.kind !== 'relayed') return { kind: 'refused', words: answer.kind === 'refused' ? claimRefusal(answer.code) : LOST_TOUCH }
  run.onConfirming()
  const landed = await confirmVaultClaim(run.chainId, run.vault, answer.hash, { giftId: run.giftId, recipient: run.recipient }, run.reader)
  if (landed.kind === 'confirmed') return { kind: 'claimed', hash: answer.hash }
  if (landed.kind === 'failed') return { kind: 'refused', words: claimRefusal('relay_failed:reverted') }
  return { kind: 'unsure' }
}

async function currentEpoch(chainId: VaultChainId, vault: Address, giftId: bigint): Promise<bigint | undefined> {
  const read = await readVaultGift(chainId, vault, giftId)
  return read.kind === 'gift' ? read.snapshot.approvalEpoch : undefined
}

type SignedInProps = PanelProps &
  Readonly<{
    who: string
    wallet: Readonly<{ address: string }> | null
    signOut: () => void
    getToken: () => Promise<string | null>
    refreshUser: () => Promise<unknown>
  }>

/** The part of the panel for someone who is signed in: the declaration, the button, and what came of pressing it. */
export function SignedInClaim({ chainId, vault, giftId, claimKey, who, wallet, signOut, getToken, refreshUser, onProgress, onNotice, onMine }: SignedInProps) {
  const [agreed, setAgreed] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [refusal, setRefusal] = useState<RefusalWords | null>(null)
  const [already, setAlready] = useState(false)
  const walletAt = wallet === null ? null : wallet.address

  // A drop gives each wallet one slot, and the vault says so by hasClaimed. Asked once the sign-in's wallet is known.
  useEffect(() => {
    if (walletAt === null) return
    let live = true
    void hasClaimed(chainId, vault, giftId, walletAt).then((done) => {
      if (live) setAlready(done === true)
    })
    return () => {
      live = false
    }
  }, [chainId, vault, giftId, walletAt])

  const open = async () => {
    if (wallet === null || !agreed) return
    const recipient = getAddress(wallet.address)
    setRefusal(null)
    setPhase('sending')
    onProgress('sending')
    const result = await runVaultClaim({
      chainId,
      vault,
      giftId,
      claimKey,
      recipient,
      getToken,
      refreshUser,
      readEpoch: () => currentEpoch(chainId, vault, giftId),
      onNotice,
      onConfirming: () => {
        setPhase('confirming')
        onProgress('confirming')
      },
    })
    onNotice(null)
    if (result.kind === 'claimed') {
      onMine(result.hash, recipient)
      return
    }
    if (result.kind === 'unsure') {
      setPhase('unsure')
      onProgress('idle')
      return
    }
    setRefusal(result.words)
    setPhase('idle')
    onProgress('idle')
  }

  const busy = phase !== 'idle'

  return (
    <div className="claim">
      <p className="claim-status">
        Signed in as <span className="claim-who">{who}</span>.{' '}
        <button type="button" className="claim-link" onClick={signOut} disabled={busy}>
          Not you? Sign out
        </button>
      </p>
      {already ? (
        <p className="desk-alert desk-alert-calm" role="status">
          You already opened your share of this gift with this sign-in.
        </p>
      ) : (
        <>
          <label className="claim-declare">
            <input type="checkbox" checked={agreed} disabled={busy} onChange={(event) => setAgreed(event.target.checked)} />
            <span>{declarationFor(chainId).text}</span>
          </label>
          <button type="button" className="btn btn-gold" disabled={!agreed || wallet === null || busy} onClick={() => void open()}>
            {wallet === null ? 'Setting up your wallet' : 'Open my gift'}
          </button>
          <div role="status">
            {phase === 'unsure' ? (
              <p className="desk-alert">{UNSURE_WORDS}</p>
            ) : refusal === null ? null : refusal.again ? (
              <div className="desk-alert claim-ask">
                <p>{refusal.text}</p>
                <button type="button" className="btn btn-small btn-line" disabled={!agreed || busy} onClick={() => void open()}>
                  Try again
                </button>
              </div>
            ) : (
              <p className="desk-alert">{refusal.text}</p>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function ClaimSteps(props: PanelProps) {
  const { ready, authenticated, user, login, logout } = usePrivy()
  const { wallets } = useWallets()
  const { refreshUser } = useUser()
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

  const who = user?.email?.address ?? user?.google?.email ?? 'your account'
  return <SignedInClaim {...props} who={who} wallet={wallet} signOut={() => void logout()} getToken={getIdentityToken} refreshUser={refreshUser} />
}

/**
 * The last step of a version 3 gift's page: sign in, tick the declaration, open the gift. Sign-in is Privy's, and it
 * is loaded only here, after the page has taken the link's key out of the address bar, because Privy sends the
 * page's address to its server when a Google sign-in starts. Moi's server pays the network fee.
 */
export function VaultClaimPanel(props: PanelProps) {
  const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? ''
  const config = useMemo(() => settings(props.chainId), [props.chainId])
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
