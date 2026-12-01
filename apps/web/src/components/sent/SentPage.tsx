'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { VMark } from '@/components/gift/VMark.tsx'
import { BNB_CHAIN_ID } from '@/lib/bnbChain.ts'
import { CHAIN_CARDS, type StockChain } from '@/lib/chainChoice.ts'
import { oldBnbGifts } from '@/lib/oldBnbGifts.ts'
import { listMaking, listSent, sealEnded, sentGiftKey, sentGiftsVersion, watchSentGifts, type MakingGift } from '@/lib/sentGifts.ts'
import { mergeSentSources, readingFor, readSentVaults, sentFinals, type ChainReading } from '@/lib/sentRead.ts'
// By path, not "@/": the older tests that draw this page stub only the "@/" modules they know.
import { useKeeperWorking } from '../../lib/keeperHealth.ts'
import { SentRow } from './SentRow.tsx'
import './sent.css'

// Each gift costs the chain three small reads, so a long history shows its newest gifts.
const MOST_ROWS = 50
// Base and BNB Chain, the two chains whose keepers the foot line speaks for.
const KEEPER_CHAINS = [8453, 56] as const

/**
 * The chains that hold a started gift this notice should point at, Base first. A record with a stoppedAt is a run
 * that stopped with nothing made: it waits out its pause before the send page says anything, so it is not counted.
 */
export function unfinishedChains(unfinished: readonly MakingGift[]): StockChain[] {
  const open = unfinished.filter((making) => making.stoppedAt === null)
  return CHAIN_CARDS.map((card) => card.chain).filter((chain) => open.some((making) => (making.chainId === BNB_CHAIN_ID ? 'bnb' : 'base') === chain))
}

/** The note about a gift that did not finish. Each link opens the send page already on the chain that holds the gift. */
export function UnfinishedNotice({ chains }: { chains: readonly StockChain[] }) {
  const [first, second] = CHAIN_CARDS.filter((card) => chains.includes(card.chain))
  if (first === undefined) return null
  if (second === undefined) {
    return (
      <p className="sent-notice">
        A gift you started did not finish. The <Link href={`/send?chain=${first.chain}`}>send page</Link> shows where it stands.
      </p>
    )
  }
  return (
    <p className="sent-notice">
      Gifts you started did not finish. The <Link href={`/send?chain=${first.chain}`}>send page for {first.name}</Link> and the{' '}
      <Link href={`/send?chain=${second.chain}`}>send page for {second.name}</Link> show where they stand.
    </p>
  )
}

/**
 * The gifts sent from this browser, on Base and on BNB Chain, including those the first BNB site kept here. Their
 * keys live here and nowhere else, so this is the one place a sender can copy a link again or take a gift back.
 * What each gift is doing is read from its chain's vault every time the page opens, and a gift that has ended has
 * its key erased from this site's own records.
 */
export function SentPage() {
  // -1 on the server and until the page wakes up: the browser's storage cannot be read before that.
  const version = useSyncExternalStore(watchSentGifts, sentGiftsVersion, () => -1)
  const list = useMemo(() => (version < 0 ? null : mergeSentSources(listSent(), listMaking(), oldBnbGifts())), [version])
  const gifts = useMemo(() => (list === null ? null : list.gifts.slice(0, MOST_ROWS)), [list])
  const total = list === null ? 0 : list.gifts.length
  const unfinished = useMemo(() => (list === null ? [] : unfinishedChains(list.unfinished)), [list])
  const [readings, setReadings] = useState<ReadonlyMap<string, ChainReading | 'silent'>>(new Map())
  // Bumped to make the page ask the chain again, after a gift is taken back or on the sender's say.
  const [looks, setLooks] = useState(0)
  const wanted = gifts === null ? '' : gifts.map(({ sent }) => sentGiftKey(sent)).join(',')

  useEffect(() => {
    if (wanted === '') return undefined
    let alive = true
    // Each name is `<chainId>:<vault>:<giftId>`; a gift that names no vault of Moi's has an empty vault and is never read.
    const named = wanted.split(',').map((entry) => {
      const [chain = '', vault = '', giftId = ''] = entry.split(':')
      return { chainId: Number(chain), vault, giftId }
    })
    void readSentVaults(named).then((read) => {
      if (!alive) return
      setReadings(read)
      sealEnded(sentFinals(listSent(), read))
    })
    return () => {
      alive = false
    }
  }, [wanted, looks])

  const silent = [...readings.values()].some((read) => read === 'silent')
  // With the list gone a gift could be on either chain, so the foot says it goes back by itself only while both keepers work.
  const keeperWorking = useKeeperWorking(KEEPER_CHAINS)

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

      <UnfinishedNotice chains={unfinished} />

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
          {gifts.map(({ sent, fromOldSite }) => {
            const read = readingFor(sent, readings)
            return (
              <SentRow
                key={sentGiftKey(sent)}
                sent={sent}
                chainRead={read === undefined || read === 'silent' ? undefined : read}
                fromOldSite={fromOldSite}
                onChanged={() => setLooks((count) => count + 1)}
              />
            )
          })}
        </ul>
      ) : null}
      {total > MOST_ROWS ? <p className="sent-said">Showing the newest {MOST_ROWS} of {total.toLocaleString('en-US')}.</p> : null}

      <p className="sent-foot">
        This list lives in this browser and nowhere else, because a gift&rsquo;s link is its key and Moi never sees it. A gift sent from another browser or device is just as safe on the
        chain, and its link is where it was made.{' '}
        {keeperWorking
          ? 'If this browser’s data is cleared, an unopened gift can still go back to the wallet that sent it once its time runs out.'
          : 'If this browser’s data is cleared, an unopened gift stays in the vault, and once its time runs out any wallet can bring it back to the wallet that sent it.'}
      </p>
    </section>
  )
}
