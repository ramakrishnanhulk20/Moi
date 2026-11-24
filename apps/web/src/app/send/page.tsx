import type { Metadata } from 'next'
import { SendPage } from '@/components/send/SendPage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

export const metadata: Metadata = {
  title: 'Send a stock',
  description: 'Pick a stock and an amount, and send it to a friend as a link.',
}

export default function Send() {
  return (
    <PageShell>
      <SendPage />
    </PageShell>
  )
}
