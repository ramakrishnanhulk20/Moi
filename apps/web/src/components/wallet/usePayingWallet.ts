'use client'

import { useConnectWallet, useWallets, type ConnectedWallet, type ConnectWalletModalOptions } from '@privy-io/react-auth'
import { useRef, useState } from 'react'
import { pickPayingWallet, readDropped, writeDropped } from '@/lib/payingWallet.ts'

type PayingWallet = Readonly<{
  ready: boolean
  /** The wallet that pays, or null when none is connected or the sender dropped the ones that are. */
  wallet: ConnectedWallet | null
  /** Opens Privy's wallet list. Whichever wallet the sender connects there becomes the paying wallet. */
  connect: (options?: ConnectWalletModalOptions) => void
  /** Stops using the paying wallet. Moi forgets it even where the wallet app will not let a page disconnect it. */
  drop: () => void
  /** The address Moi just stopped using, until the sender connects a wallet again. */
  lastDropped: string | null
}>

/**
 * Chooses which connected wallet pays, for a page where the sender can switch wallets or let one go.
 * Privy cannot disconnect a browser-extension wallet from a page, so a wallet the sender lets go of is kept in a
 * list in this browser, and Moi skips it from then on, until the sender connects it again.
 */
export function usePayingWallet(options?: Readonly<{ must?: string | null }>): PayingWallet {
  const { wallets, ready } = useWallets()
  const [chosen, setChosen] = useState<string | null>(null)
  const [dropped, setDropped] = useState<readonly string[]>(readDropped)
  const [lastDropped, setLastDropped] = useState<string | null>(null)
  // The connect callback fires long after the render that made it, so it reads the list from here, never from a stale render.
  const droppedNow = useRef(dropped)
  // Privy reports a connection about a second after the wallet shows up, once its list has closed. A wallet the sender
  // dropped in that gap must stay dropped, so a report only counts while a connection the sender asked for is open.
  const asked = useRef(false)

  const keep = (next: readonly string[]) => {
    droppedNow.current = next
    writeDropped(next)
    setDropped(next)
  }

  const { connectWallet } = useConnectWallet({
    onSuccess: ({ wallet: connected }) => {
      if (!asked.current) return
      asked.current = false
      const address = connected.address.toLowerCase()
      setChosen(address)
      setLastDropped(null)
      if (droppedNow.current.includes(address)) keep(droppedNow.current.filter((entry) => entry !== address))
    },
  })

  const must = options?.must ?? null
  // A wallet that must pay is used when it is among several. When it is not connected, the ordinary pick still comes
  // back, so the page can say which wallet is connected instead.
  const picked = ready ? (pickPayingWallet(wallets, chosen, dropped, must) ?? (must === null ? null : pickPayingWallet(wallets, chosen, dropped))) : null

  const connect = (opened?: ConnectWalletModalOptions) => {
    asked.current = true
    setLastDropped(null)
    connectWallet(opened)
  }

  // Disconnect means no wallet at all: every connected one is dropped, so the page never quietly moves to another.
  const drop = () => {
    if (picked === null) return
    asked.current = false
    const outside = wallets.filter((entry) => entry.walletClientType !== 'privy')
    const addresses = outside.map((entry) => entry.address.toLowerCase())
    keep([...droppedNow.current.filter((entry) => !addresses.includes(entry)), ...addresses])
    setLastDropped(picked.address.toLowerCase())
    setChosen(null)
    for (const entry of outside) {
      try {
        void Promise.resolve(entry.disconnect()).catch(() => undefined)
      } catch {
        // A wallet app that refuses is already dropped here, which is what stops the page using it.
      }
    }
  }

  return { ready, wallet: picked, connect, drop, lastDropped }
}
