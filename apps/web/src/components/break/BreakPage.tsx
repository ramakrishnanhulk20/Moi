import { VMark } from '@/components/gift/VMark.tsx'
import '@/components/proof/proof.css'
import { BreakCard } from './BreakCard.tsx'
import { BreakHow } from './BreakHow.tsx'
import { BreakTakeBacks } from './BreakTakeBacks.tsx'
import './break.css'

/**
 * The page where a visitor with no wallet watches Moi's real vaults refuse and pay, as simulations on the chains'
 * public nodes. Each card reads its chain's demo gift from the chain when it opens, and nothing here is sent.
 */
export function BreakPage() {
  return (
    <section className="proof break" aria-labelledby="break-title">
      <div className="proof-stage break-stage">
        <p className="proof-kicker">
          <VMark width={14} />
          Live on the real vaults
        </p>
        <h1 className="proof-title" id="break-title">
          Try to break it.
        </h1>
        <p className="proof-lead">
          Each button runs Moi&rsquo;s real vault code against a real gift, on the chain&rsquo;s public node, as a simulation. Nothing is sent, nobody pays, and the key it uses is made in this
          page and thrown away.
        </p>
      </div>

      <div className="break-cards">
        <BreakCard chain="base" />
        <BreakCard chain="bnb" />
      </div>

      <BreakTakeBacks />
      <BreakHow />
    </section>
  )
}
