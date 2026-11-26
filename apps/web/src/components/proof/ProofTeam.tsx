import type { ProofTeamWallet } from '@/lib/proofDetailsFeed.ts'
import { Rise } from './Rise.tsx'

/** The wallets Moi itself uses, none of which is ever counted. */
export function ProofTeam({ wallets }: { wallets: readonly ProofTeamWallet[] }) {
  return (
    <Rise className="proof-part" labelledBy="proof-team">
      <h2 className="proof-h2" id="proof-team">
        The team&rsquo;s wallets
      </h2>
      <p className="proof-said">These are the wallets Moi itself uses. None of them is ever counted.</p>
      <ul className="proof-team">
        {wallets.map((wallet) => (
          <li key={wallet.address}>
            <span className="proof-address">{wallet.address}</span>
            <span className="proof-role">{wallet.role}</span>
            <span className="proof-where">{wallet.chains.join(', ')}</span>
          </li>
        ))}
      </ul>
    </Rise>
  )
}
