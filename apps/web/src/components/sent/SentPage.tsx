'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { VMark } from '@/components/gift/VMark.tsx'
import { listMaking, listSent, sealEnded, sentGiftsVersion, watchSentGifts, type FinalState } from '@/lib/sentGifts.ts'
import { readSentGifts, type SentReadings } from '@/lib/sentRead.ts'
import { finalOf } from '@/lib/takeBack.ts'
import { SentRow } from './SentRow.tsx'
import './sent.css'

// Each gift costs the chain three small reads, so a long history shows its newest gifts.
const MOST_ROWS = 50

/**
 * The gifts sent from this browser. Their keys live here and nowhere else, so this is the one place a sender
 * can copy a link again or take a gift back. What each gift is doing is read from the vault every time the
 * page opens, and a gift that has ended has its key erased from the browser.
 */
export function SentPage() {
  // -1 on the server and until the page wakes up: the browser's storage cannot be read before that.
  const version = useSyncExternalStore(watchSentGifts, sentGiftsVersion, () => -1)
  const gifts = useMemo(() => (version < 0 ? null : listSent().slice(0, MOST_ROWS)), [version])
  const total = useMemo(() => (version < 0 ? 0 : listSent().length), [version])
  const unfinished = useMemo(() => (version < 0 ? 0 : listMaking().filter((making) => making.stoppedAt === null).length), [version])
  const [readings, setReadings] = useState<ReadonlyMap<number, SentReadings | 'silent'>>(new Map())
  // Bumped to make the page ask the chain again, after a gift is taken back or on the sender's say.
  const [looks, setLooks] = useState(0)
  const wanted = gifts === null ? '' : gifts.map((gift) => `${gift.chainId}:${gift.giftId}`).join(',')

  useEffect(() => {
    if (wanted === '') return undefined
    let alive = true
    const byChain = new Map<number, bigint[]>()
    for (const entry of wanted.split(',')) {
      const [chain = '', id = ''] = entry.split(':')
      byChain.set(Number(chain), [...(byChain.get(Number(chain)) ?? []), BigInt(id)])
    }
    void Promise.all([...byChain].map(async ([chainId, ids]) => [chainId, (await readSentGifts(chainId, ids)) ?? 'silent'] as const)).then((read) => {
      if (!alive) return
      setReadings(new Map(read))
      const finals: Record<string, FinalState> = {}
      for (const gift of listSent()) {
        const chainRead = read.find(([chainId]) => chainId === gift.chainId)?.[1]
        const reading = chainRead === undefined || chainRead === 'silent' ? undefined : chainRead.byId.get(gift.giftId)
        const final = reading === undefined || reading.gift.sender.toLowerCase() !== gift.sender.toLowerCase() ? null : finalOf(reading.gift)
        if (final !== null) finals[`${gift.chainId}:${gift.giftId}`] = final
      }
      sealEnded(finals)
    })
    return () => {
      alive = false
    }
  }, [wanted, looks])

  const silent = [...readings.values()].some((read) => read === 'silent')

  return (
    <section className="sent" aria-labelledby="sent-title">
      <p className="sent-kicker">
        <VMark width={14} />
        Your gifts
      </p>
      <h1 className="sent-title" id="sent-title">
        What you have sent.
      </h1>
      <p className="sent-lead">Every gift sent from this browser, as the chain holds it right now.</p>

      {unfinished > 0 ? (
        <p className="sent-notice">
          A gift you started did not finish. The <Link href="/send">send page</Link> shows where it stands.
        </p>
      ) : null}

      <div role="status">
        {gifts === null ? <p className="sent-said">Looking in this browser.</p> : null}
        {silent ? (
          <p className="sent-alert">
            The chain did not answer for some of these.{' '}
            <button type="button" className="sent-link" onClick={() => setLooks((count) => count + 1)}>
              Look again
            </button>
          </p>
        ) : null}
      </div>

      {gifts !== null && gifts.length === 0 ? (
        <div className="sent-empty">
          <p>No gift has been sent from this browser yet.</p>
          <Link className="btn btn-dark" href="/send">
            Send a stock
          </Link>
        </div>
      ) : null}

      {gifts !== null && gifts.length > 0 ? (
        <ul className="sent-list">
          {gifts.map((gift) => {
            const read = readings.get(gift.chainId)
            const chainRead = read === undefined || read === 'silent' ? undefined : read
            return (
              <SentRow
                key={`${gift.chainId}:${gift.giftId}`}
                sent={gift}
                reading={chainRead?.byId.get(gift.giftId)}
                chainNow={chainRead?.chainNow}
                vault={chainRead?.vault}
                onChanged={() => setLooks((count) => count + 1)}
              />
            )
          })}
        </ul>
      ) : null}
      {total > MOST_ROWS ? <p className="sent-said">Showing the newest {MOST_ROWS} of {total.toLocaleString('en-US')}.</p> : null}

      <p className="sent-foot">
        This list lives in this browser and nowhere else, because a gift&rsquo;s link is its key and Moi never sees it. A gift sent from another browser or device is just as safe on the
        chain, and its link is where it was made. If this browser&rsquo;s data is cleared, an unopened gift still comes back to the wallet that sent it when its time runs out.
      </p>
    </section>
  )
}
