import type { Metadata } from 'next'
import { ProofPage } from '@/components/proof/ProofPage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

export const metadata: Metadata = {
  title: 'Proof',
  description: 'Every Moi gift and the people it reached, read from the chain.',
}

export default function Proof() {
  return (
    <PageShell>
      <ProofPage />
    </PageShell>
  )
}
