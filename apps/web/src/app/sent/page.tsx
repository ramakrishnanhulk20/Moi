import type { Metadata } from 'next'
import { SentPage } from '@/components/sent/SentPage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

export const metadata: Metadata = {
  title: 'Your gifts',
  description: 'The gifts you have sent from this browser, with their links.',
  // A page about one person's own gifts has nothing for a search engine.
  robots: { index: false, follow: false },
}

export default function Sent() {
  return (
    <PageShell>
      <SentPage />
    </PageShell>
  )
}
