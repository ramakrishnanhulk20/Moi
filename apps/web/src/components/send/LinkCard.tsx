'use client'

import { giftPath, type GiftRoute } from '@moi/base/link'
import Link from 'next/link'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Hex } from 'viem'
import { readGiftSnapshot, type GiftSnapshot } from '@/lib/giftRead.ts'
import { sharesText, tokenLabel } from '@/lib/giftView.ts'
import { linkFor } from '@/lib/sendPorts.ts'

const DAY = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' } as const
const HIDDEN = '•'.repeat(10)
const nothingToWatch = () => () => undefined

/**
 * A gift that is on the chain, and its link. The link is the gift: whoever holds it can open it. So it is
 * hidden until the sender asks to see it, and it goes nowhere but the clipboard or the share sheet, on the
 * sender's own say. What the gift holds and when it runs out are read from the vault, not remembered.
 */
export function LinkCard({ route, claimKey, kept, people, chain, onAgain }: { route: GiftRoute; claimKey: Hex; kept: boolean; people: number; chain: string; onAgain: () => void }) {
  const [shown, setShown] = useState(false)
  const [copied, setCopied] = useState(false)
  const [snapshot, setSnapshot] = useState<GiftSnapshot | null>(null)
  const timer = useRef<number | null>(null)
  // False on the server and while the page wakes up, then true where the device has a share sheet.
  const canShare = useSyncExternalStore(
    nothingToWatch,
    () => typeof navigator.share === 'function',
    () => false,
  )
  const origin = useSyncExternalStore(
    nothingToWatch,
    () => window.location.origin,
    () => '',
  )
  const link = origin === '' ? null : linkFor(origin, route, claimKey)

  useEffect(() => {
    let alive = true
    void readGiftSnapshot(route).then((read) => {
      if (alive && read.kind === 'gift') setSnapshot(read.snapshot)
    })
    return () => {
      alive = false
    }
  }, [route])

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const copy = async () => {
    if (link === null) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      if (timer.current !== null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 2_000)
    } catch {
      // The browser would not copy, so the link is shown for the sender to copy by hand.
      setShown(true)
    }
  }

  const share = async () => {
    if (link === null) return
    try {
      await navigator.share({ title: 'A gift for you', url: link })
    } catch {
      // Closing the share sheet lands here too, and nothing needs to happen.
    }
  }

  const holds =
    snapshot === null || snapshot.sharesPerSlot === null || snapshot.token.decimals === null
      ? null
      : `${sharesText(snapshot.sharesPerSlot, snapshot.token.decimals)} shares of ${tokenLabel(snapshot.token.name, snapshot.token.symbol)}`
  const until = snapshot === null ? null : new Intl.DateTimeFormat(undefined, DAY).format(new Date(Number(snapshot.gift.expiry) * 1000))

  return (
    <div className="send-linked">
      <p className="send-linked-kicker">
        Gift {route.giftId.toString()} on {chain}
      </p>
      <h3 className="send-linked-title">Your gift is ready.</h3>
      <p className="send-linked-lead">
        {people === 1
          ? 'Send this link to your friend. Whoever holds it can open the gift, so send it to them alone.'
          : `Send this link to your group. Each of the ${people.toLocaleString('en-US')} people who open it gets one part, once.`}
      </p>
      <div className="send-linkbox">
        <code data-shown={shown && link !== null ? 'true' : undefined}>{shown && link !== null ? link : `${origin}${giftPath(route)}#${HIDDEN}`}</code>
        <button type="button" className="send-link" aria-pressed={shown} onClick={() => setShown((value) => !value)}>
          {shown ? 'Hide' : 'Show'}
        </button>
      </div>
      <div className="send-linked-actions">
        <button type="button" className="btn btn-gold" disabled={link === null} onClick={() => void copy()}>
          {copied ? 'Copied' : 'Copy the link'}
        </button>
        {canShare ? (
          <button type="button" className="btn btn-dark-line" onClick={() => void share()}>
            Share
          </button>
        ) : null}
      </div>
      {origin !== '' && link === null ? (
        <p className="send-alert">This page is not on a secure address, so the link cannot be written out here. The gift is safe: open Moi on its own address and look under your gifts.</p>
      ) : null}
      <div role="status">
        {holds === null || until === null ? null : (
          <p className="send-said">
            {people === 1 ? `It holds ${holds}.` : `It holds ${holds} for each person.`} If nobody opens it by {until}, what is left comes back to your wallet by itself.
          </p>
        )}
      </div>
      {kept ? (
        <p className="send-said">
          The link is also kept in this browser, under <Link href="/sent">your gifts</Link>, where you can copy it again or take the gift back.
        </p>
      ) : (
        <p className="send-alert">This browser would not save the link. Copy it now: once you leave this page it cannot be shown again.</p>
      )}
      <button type="button" className="send-link" onClick={onAgain}>
        Send another gift
      </button>
    </div>
  )
}
