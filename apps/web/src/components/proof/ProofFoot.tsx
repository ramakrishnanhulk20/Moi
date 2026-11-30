import { Fragment } from 'react'
import { currentVaultOn, firstVaultOn } from '@/lib/vaults.ts'
import { Rise } from './Rise.tsx'

// Grouped by chain, because a list of "Chain, which vault" names joined by commas cannot be read.
const CHAINS = [
  { chain: 'BNB Chain', vaults: [firstVaultOn(56), currentVaultOn(56)] },
  { chain: 'Base', vaults: [firstVaultOn(8453), currentVaultOn(8453)] },
]

/** The page's last line: how fresh it is, and where each vault's source can be read. */
export function ProofFoot() {
  const groups = CHAINS.flatMap(({ chain, vaults }) => {
    const links = vaults.flatMap((record) =>
      record === null ? [] : [{ label: record.generation === 'v3' ? 'the new vault' : 'the first vault', href: record.source }],
    )
    return links.length === 0 ? [] : [{ chain, links }]
  })

  return (
    <Rise className="proof-end">
      <p className="proof-foot">
        Read live from the chain each time this page opens, at most a minute old. Every vault&rsquo;s source code is verified:{' '}
        {groups.map((group, groupIndex) => (
          <Fragment key={group.chain}>
            {groupIndex > 0 ? '; ' : null}
            on {group.chain},{' '}
            {group.links.map((link, index) => (
              <Fragment key={link.href}>
                {index > 0 ? ' and ' : null}
                <a href={link.href} target="_blank" rel="noreferrer">
                  {link.label}
                </a>
              </Fragment>
            ))}
          </Fragment>
        ))}
        .
      </p>
    </Rise>
  )
}
