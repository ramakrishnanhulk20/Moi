'use client'

import type { CSSProperties } from 'react'
import { VMark } from '@/components/gift/VMark.tsx'
import { DROP_MAX_PEOPLE, currentVaultOn } from '@/lib/vaults.ts'
// By path, not "@/": the older tests that draw this section stub only the "@/" modules they know.
import { useKeeperWorking } from '../../lib/keeperHealth.ts'
import { useSeen } from './useSeen.ts'

// The squares fill in a scattered order, so the crowd seems to arrive from everywhere at once. Multiplying by
// a number that shares no factor with the count visits every square exactly once.
const SCATTER = 263
const FILL_MS = 1_800

const order = (index: number) => (index * SCATTER) % DROP_MAX_PEOPLE
// Drops go to the vaults new gifts go to, on Base (8453) and on BNB Chain (56).
const DROP_CHAINS = [8453, 56] as const

/** A drop: one link for a crowd. The picture is one square per person the link can hold. */
export function Drops() {
  const [element, seen] = useSeen<HTMLElement>(0.3)
  const testing = DROP_CHAINS.some((chainId) => currentVaultOn(chainId)?.live === false)
  // The section speaks for a drop on either chain, so it promises only while both keepers work.
  const keeperWorking = useKeeperWorking(DROP_CHAINS)

  return (
    <section className="drops" data-seen={seen ? 'true' : 'false'} ref={element} aria-labelledby="drops-title">
      <div className="drops-copy">
        <p className="section-label">
          <VMark width={14} />
          Drops, on Base and BNB Chain{testing ? ' · in testing' : ''}
        </p>
        <h2 className="drops-title" id="drops-title">
          One link for a whole crowd.
        </h2>
        <p className="drops-text">
          A drop is a single link that many people can open. Post it to your community, your class or your wedding
          guests, and each person who opens it gets the same amount of the stock.
        </p>
        <ul className="drops-facts">
          <li>Up to {DROP_MAX_PEOPLE} people on one link.</li>
          <li>The same amount for each person, and one gift per person.</li>
          <li>
            {keeperWorking
              ? 'Shares nobody opens come back to you by themselves after the gift runs out.'
              : 'Whatever nobody has opened when the gift runs out, you can bring back from Your gifts.'}
          </li>
        </ul>
      </div>
      <div className="drops-picture" aria-hidden="true">
        <div className="drops-grid">
          {Array.from({ length: DROP_MAX_PEOPLE }, (_, index) => (
            <span key={index} style={{ '--wait': `${Math.round((order(index) / DROP_MAX_PEOPLE) * FILL_MS)}ms` } as CSSProperties} />
          ))}
        </div>
        <p className="drops-caption">One square, one person.</p>
      </div>
    </section>
  )
}
