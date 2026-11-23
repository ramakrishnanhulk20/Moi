import type { Metadata } from 'next'
import { OpenLink } from '@/components/claim/OpenLink.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

export const metadata: Metadata = {
  title: 'Open a gift',
  description: 'Paste the link someone sent you to open your gift.',
}

export default function Open() {
  return (
    <PageShell>
      <OpenLink />
    </PageShell>
  )
}
