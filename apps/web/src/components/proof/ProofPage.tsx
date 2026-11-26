'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { VMark } from '@/components/gift/VMark.tsx'
import { fetchProofPage, type ProofPageRead } from '@/lib/proofDetailsFeed.ts'
import { ProofFoot } from './ProofFoot.tsx'
import { ProofHow } from './ProofHow.tsx'
import { ProofOpenings } from './ProofOpenings.tsx'
import { ProofReserves } from './ProofReserves.tsx'
import { ProofStage } from './ProofStage.tsx'
import { ProofTeam } from './ProofTeam.tsx'
import './proof.css'

function Said({ children, onAgain }: { children: ReactNode; onAgain: () => void }) {
  return (
    <p className="proof-said" role="status">
      {children}{' '}
      <button type="button" className="proof-link" onClick={onAgain}>
        Try again
      </button>
    </p>
  )
}

/**
 * The public page that backs Moi's number: the count and how it is counted, every opening with its transaction,
 * what each vault holds against what it owes, and the team's own wallets. Everything is read from the server once
 * when the page opens, and each part that cannot be read says so instead of showing a guess.
 */
export function ProofPage() {
  const [read, setRead] = useState<ProofPageRead | null>(null)
  // Bumped by "Try again" to make the page ask the server again.
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let live = true
    void fetchProofPage().then((next) => {
      if (live) setRead(next)
    })
    return () => {
      live = false
    }
  }, [attempt])

  const again = () => {
    setRead(null)
    setAttempt((tries) => tries + 1)
  }

  const count = read === null || read.count.state === 'error' ? null : read.count
  const details = read === null || read.details.state === 'error' ? null : read.details

  return (
    <section className="proof" aria-labelledby="proof-title">
      <p className="proof-kicker">
        <VMark width={14} />
        Proof
      </p>
      <h1 className="proof-title" id="proof-title">
        Every gift, on the chain.
      </h1>
      <p className="proof-lead">Moi&rsquo;s numbers come from its vaults on the chain, not from a database. Each one is here with a link, so you can check it yourself.</p>

      {read === null ? (
        <p className="proof-said" role="status">
          Reading the vaults
        </p>
      ) : null}

      {read !== null && count === null && details === null ? <Said onAgain={again}>The vaults did not answer just now. Try again in a minute.</Said> : null}

      {read !== null && (count !== null || details !== null) ? (
        <>
          {count !== null ? <ProofStage count={count} /> : <Said onAgain={again}>The vaults did not answer just now. Try again in a minute.</Said>}
          <ProofHow />
          {details !== null ? (
            <>
              <ProofOpenings chains={details.chains} />
              <ProofReserves chains={details.chains} />
              <ProofTeam wallets={details.teamWallets} />
            </>
          ) : (
            <Said onAgain={again}>The full list did not load. Try again in a minute.</Said>
          )}
          <ProofFoot />
        </>
      ) : null}
    </section>
  )
}
