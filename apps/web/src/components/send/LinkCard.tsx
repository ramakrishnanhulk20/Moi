'use client'

import { giftPath, type GiftRoute } from '@moi/base/link'
import { rawToShares, readTokenInfo } from '@moi/bnb/chain'
import { readGift } from '@moi/bnb/vault'
import Link from 'next/link'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Hex } from 'viem'
import { BNB_VAULT, bnbReader } from '@/lib/bnbChain.ts'
import { bnbGiftPath } from '@/lib/bnbLink.ts'
import { BNB_TRY_WRAP_WORDS, BNB_WRAP_FAILED_WORDS, bnbHoldsWords } from '@/lib/bnbSendWords.ts'
import { readGiftSnapshot, type GiftSnapshot } from '@/lib/giftRead.ts'
import { sharesText, tokenLabel } from '@/lib/giftView.ts'
import { linkFor } from '@/lib/sendPorts.ts'
import type { RowState } from '@/lib/sendRun.ts'
import { rowStateText } from '@/lib/sendWords.ts'

const DAY = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' } as const
const HIDDEN = '•'.repeat(10)
const nothingToWatch = () => () => undefined

/** The gift a card is for. A BNB Chain gift arrives with its finished link, and says whether its gift wrap is paid. */
export type LinkTarget =
  | Readonly<{ kind: 'base'; route: GiftRoute; claimKey: Hex }>
  | Readonly<{
      kind: 'bnb'
      giftId: bigint
      link: string
      /** The stock's name, for what the gift holds. */
      name: string
      wrap: Readonly<{
        /** False while the gift wrap is not paid: the friend cannot open the gift until it is. */
        done: boolean
        /** Where a wrap being paid now has got to, or null when none is running. */
        row: RowState | null
        /** Why the last try at the wrap stopped, in the BNB core's words. */
        message: string | null
        onTry: () => void
      }>
    }>

/** What a BNB Chain gift holds and when it runs out, read from the vault and not remembered. Null when the chain does not answer. */
async function readBnbHold(giftId: bigint): Promise<Readonly<{ shares: string; expiry: number }> | null> {
  try {
    // The BNB package carries its own copy of viem's types, which do not match this app's copy even though the
    // reader is the same object at run time.
    const reader = bnbReader() as unknown as Parameters<typeof readGift>[0]
    const gift = await readGift(reader, BNB_VAULT, giftId)
    const info = await readTokenInfo(gift.token, reader)
    return { shares: sharesText(rawToShares(gift.amount, info.uiMultiplier), info.decimals), expiry: Number(gift.expiry) }
  } catch {
    return null
  }
}

/**
 * A gift that is on the chain, and its link. The link is the gift: whoever holds it can open it. So it is
 * hidden until the sender asks to see it, and it goes nowhere but the clipboard or the share sheet, on the
 * sender's own say. What the gift holds and when it runs out are read from the vault, not remembered.
 */
export function LinkCard({ target, kept, people, chain, onAgain }: { target: LinkTarget; kept: boolean; people: number; chain: string; onAgain: () => void }) {
  const [shown, setShown] = useState(false)
  const [copied, setCopied] = useState(false)
  const [snapshot, setSnapshot] = useState<GiftSnapshot | null>(null)
  const [bnbHold, setBnbHold] = useState<Readonly<{ shares: string; expiry: number }> | null>(null)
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
  const onBnb = target.kind === 'bnb'
  const link = onBnb ? target.link : origin === '' ? null : linkFor(origin, target.route, target.claimKey)
  const where = onBnb ? bnbGiftPath(target.giftId) : giftPath(target.route)
  const giftNumber = onBnb ? target.giftId : target.route.giftId
  const bnbGiftId = onBnb ? target.giftId : null
  const route = onBnb ? null : target.route

  useEffect(() => {
    let alive = true
    if (route !== null) {
      void readGiftSnapshot(route).then((read) => {
        if (alive && read.kind === 'gift') setSnapshot(read.snapshot)
      })
    } else if (bnbGiftId !== null) {
      void readBnbHold(bnbGiftId).then((read) => {
        if (alive) setBnbHold(read)
      })
    }
    return () => {
      alive = false
    }
  }, [route, bnbGiftId])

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
    target.kind === 'bnb'
      ? bnbHold === null
        ? null
        : `${bnbHold.shares} shares of ${tokenLabel(target.name, null)}`
      : snapshot === null || snapshot.sharesPerSlot === null || snapshot.token.decimals === null
        ? null
        : `${sharesText(snapshot.sharesPerSlot, snapshot.token.decimals)} shares of ${tokenLabel(snapshot.token.name, snapshot.token.symbol)}`
  const expiry = target.kind === 'bnb' ? (bnbHold === null ? null : bnbHold.expiry) : snapshot === null ? null : Number(snapshot.gift.expiry)
  const until = expiry === null ? null : new Intl.DateTimeFormat(undefined, DAY).format(new Date(expiry * 1000))
  const sentence = target.kind === 'bnb' && holds !== null && until !== null ? bnbHoldsWords(holds, until) : null

  return (
    <div className="send-linked">
      <p className="send-linked-kicker">
        Gift {giftNumber.toString()} on {chain}
      </p>
      <h3 className="send-linked-title">Your gift is ready.</h3>
      <p className="send-linked-lead">
        {people === 1
          ? 'Send this link to your friend. Whoever holds it can open the gift, so send it to them alone.'
          : `Send this link to your group. Each of the ${people.toLocaleString('en-US')} people who open it gets one part, once.`}
      </p>
      <div className="send-linkbox">
        <code data-shown={shown && link !== null ? 'true' : undefined}>{shown && link !== null ? link : `${origin}${where}#${HIDDEN}`}</code>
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
      {target.kind === 'bnb' && !target.wrap.done ? (
        <>
          <p className="send-alert">{BNB_WRAP_FAILED_WORDS}</p>
          {target.wrap.message === null ? null : <p className="send-alert">{target.wrap.message}</p>}
          <button type="button" className="btn btn-dark" disabled={target.wrap.row !== null} onClick={target.wrap.onTry}>
            {BNB_TRY_WRAP_WORDS}
          </button>
          <div role="status">{target.wrap.row === null ? null : <p className="send-said">{rowStateText(target.wrap.row, chain)}</p>}</div>
        </>
      ) : null}
      <div role="status">
        {sentence !== null ? (
          <p className="send-said">
            {sentence.before}
            <Link href="/sent">{sentence.link}</Link>
            {sentence.after}
          </p>
        ) : target.kind === 'base' && holds !== null && until !== null ? (
          <p className="send-said">
            {people === 1 ? `It holds ${holds}.` : `It holds ${holds} for each person.`} If nobody opens it by {until}, what is left comes back to your wallet by itself.
          </p>
        ) : null}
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
