import type { Metadata } from 'next'
import { PageShell } from '@/components/site/PageShell.tsx'
import { WaitingBench } from './WaitingBench.tsx'

// A page for trying designs before they reach the real screens. Nothing links here, and search engines are told
// to leave it out. Today it holds the wait while a gift is being opened.
export const metadata: Metadata = {
  title: 'Lab',
  robots: { index: false, follow: false },
}

export default function Lab() {
  return (
    <PageShell>
      <WaitingBench />
      <style>{'.bench-row{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;padding:24px 0}'}</style>
    </PageShell>
  )
}
