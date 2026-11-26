import { Fragment } from 'react'
import { VAULTS } from '@/lib/vaults.ts'
import { Rise } from './Rise.tsx'

// The two vaults whose verified source the foot links to, by chain id.
const SOURCES = [
  { label: 'Base vault', chainId: 8453 },
  { label: 'BNB Chain vault', chainId: 56 },
] as const

/** The page's last line: how fresh it is, and where each vault's source can be read. */
export function ProofFoot() {
  const links = SOURCES.flatMap((entry) => {
    const vault = VAULTS.find((record) => record.chainId === entry.chainId)
    return vault === undefined ? [] : [{ label: entry.label, href: vault.source }]
  })

  return (
    <Rise className="proof-end">
      <p className="proof-foot">
        Read live from the chain each time this page opens, at most a minute old. Both vaults&rsquo; source code is verified:{' '}
        {links.map((link, index) => (
          <Fragment key={link.href}>
            {index > 0 ? ' and ' : null}
            <a href={link.href} target="_blank" rel="noreferrer">
              {link.label}
            </a>
          </Fragment>
        ))}
        .
      </p>
    </Rise>
  )
}
