import { sharesText } from '@/lib/giftView.ts'
import { type ProofChainDetails, vaultName } from '@/lib/proofDetailsFeed.ts'
import { Rise } from './Rise.tsx'

/** What each vault holds of every stock against what its unopened gifts owe. */
export function ProofReserves({ chains }: { chains: readonly ProofChainDetails[] }) {
  // The sentence under the tables is a claim about every vault, so it is said only when every vault was read and
  // none is short. A short or unread vault must never sit beside a sentence that says otherwise.
  const allCovered = chains.every((chain) => !chain.reservesError && chain.reserves.every((reserve) => reserve.covered))

  return (
    <Rise className="proof-part" labelledBy="proof-holds">
      <h2 className="proof-h2" id="proof-holds">
        What the vaults hold
      </h2>
      {chains.map((chain) => (
        <div className="proof-chain" key={`${chain.chainId}:${chain.vault}`}>
          <div className="proof-chain-head">
            <h3 className="proof-h3">{vaultName(chain.chainId, chain.vault)}</h3>
            {chain.reservesError ? null : <p className="proof-note">read at block {chain.reservesBlock}</p>}
          </div>

          {chain.reservesError ? (
            <p className="proof-said">The chain did not answer for this vault&rsquo;s holdings just now. The rest of the page is unaffected.</p>
          ) : null}

          {chain.reserves.length > 0 ? (
            <table className="proof-table" role="table">
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader">Stock</th>
                  <th role="columnheader">Held</th>
                  <th role="columnheader">Owed to open gifts</th>
                  <th role="columnheader">
                    <span className="proof-sr">Status</span>
                  </th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {chain.reserves.map((reserve) => (
                  <tr role="row" key={reserve.token}>
                    <td role="cell" className="proof-first">
                      {reserve.symbol}
                    </td>
                    <td role="cell" data-label="Held">
                      {sharesText(BigInt(reserve.held), reserve.decimals)}
                    </td>
                    <td role="cell" data-label="Owed to open gifts">
                      {sharesText(BigInt(reserve.owed), reserve.decimals)}
                    </td>
                    <td role="cell" className="proof-last">
                      <span className="proof-chip" data-tone={reserve.covered ? 'covered' : 'short'}>
                        {reserve.covered ? 'Covered' : 'Short'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </div>
      ))}
      {allCovered ? <p className="proof-said">Every gift that has not been opened yet is backed one for one: each vault holds at least what it owes in each stock.</p> : null}
    </Rise>
  )
}
