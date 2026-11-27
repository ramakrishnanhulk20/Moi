import type { Metadata } from 'next'
import { BreakPage } from '@/components/break/BreakPage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

export const metadata: Metadata = {
  title: 'Try to break it',
  description: "Run Moi's real vault code against a real gift and watch it refuse a claim, live and with nothing sent.",
}

export default function Break() {
  return (
    <PageShell>
      <BreakPage />
    </PageShell>
  )
}
