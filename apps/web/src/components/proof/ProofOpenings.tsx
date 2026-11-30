import { type ProofChainDetails, vaultName } from '@/lib/proofDetailsFeed.ts'
import { shortAddress } from '@/lib/vaults.ts'
import { Rise } from './Rise.tsx'

const format = (value: number) => value.toLocaleString('en-US')

/** Every opening, one ledger per chain, each with the transaction that did it. */
export function ProofOpenings({ chains }: { chains: readonly ProofChainDetails[] }) {
  return (
    <Rise className="proof-part" labelledBy="proof-openings">
      <h2 className="proof-h2" id="proof-openings">
        Every opening
      </h2>
      {chains.map((chain) => (
        <div className="proof-chain" key={`${chain.chainId}:${chain.vault}`}>
          <div className="proof-chain-head">
            <h3 className="proof-h3">{vaultName(chain.chainId, chain.vault)}</h3>
            <p className="proof-note">{format(chain.claimsTotal)} opened</p>
          </div>

          {chain.claims.length > 0 ? (
            <table className="proof-table" role="table">
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader">Gift</th>
                  <th role="columnheader">Opened by</th>
                  <th role="columnheader">From</th>
                  <th role="columnheader">Block</th>
                  <th role="columnheader">
                    <span className="proof-sr">Transaction</span>
                  </th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {chain.claims.map((claim) => (
                  <tr role="row" key={`${claim.giftId}:${claim.txHash}`}>
                    <td role="cell" className="proof-mono proof-first">
                      #{claim.giftId}
                    </td>
                    <td role="cell" data-label="Opened by">
                      <span className="proof-who">
                        <span className="proof-mono">{shortAddress(claim.recipient)}</span>
                        {claim.recipientIsTeam ? (
                          <span className="proof-chip" data-tone="over">
                            Team wallet, not counted
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td role="cell" data-label="From">
                      <span className="proof-who">
                        <span className="proof-mono">{shortAddress(claim.sender)}</span>
                        {claim.senderIsTeam ? (
                          <span className="proof-chip" data-tone="back">
                            The team
                          </span>
                        ) : null}
                      </span>
                    </td>
                    <td role="cell" data-label="Block" className="proof-mono proof-block">
                      {claim.block}
                    </td>
                    <td role="cell" className="proof-last">
                      <a href={`${chain.explorer}${claim.txHash}`} target="_blank" rel="noreferrer">
                        See it<span className="proof-sr"> for gift #{claim.giftId}</span>
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}

          {chain.claims.length < chain.claimsTotal ? (
            <p className="proof-said">
              Showing the newest {format(chain.claims.length)} of {format(chain.claimsTotal)}.
            </p>
          ) : null}
        </div>
      ))}
    </Rise>
  )
}
