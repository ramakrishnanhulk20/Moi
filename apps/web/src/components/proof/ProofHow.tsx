import { Rise } from './Rise.tsx'

/** How the number is counted, in six plain sentences. */
export function ProofHow() {
  return (
    <Rise className="proof-part" labelledBy="proof-how">
      <h2 className="proof-h2" id="proof-how">
        How we count
      </h2>
      <ol className="proof-how">
        <li>A person is a wallet that received a gift, read from each vault&rsquo;s own record of every opening.</li>
        <li>Each wallet counts once, however many gifts it opened.</li>
        <li>Wallets the team uses are left out completely. They are listed at the bottom of this page.</li>
        <li>Gifts the team sent still count the people who opened them, on their own line above, so the number is never padded.</li>
        <li>
          Moi&rsquo;s gas wallet sends most openings on people&rsquo;s behalf. It is never counted: the person is the one who receives, not the one who sends the transaction.
        </li>
        <li>
          BNB Chain&rsquo;s first 13 openings, from before this count existed, were rebuilt once from the chain&rsquo;s history. They are in the list below with their transactions like every
          other.
        </li>
      </ol>
    </Rise>
  )
}
