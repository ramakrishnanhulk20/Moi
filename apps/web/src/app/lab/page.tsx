import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { SendLab } from '@/components/send/SendLab.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

export const metadata: Metadata = {
  title: 'Workbench',
  robots: { index: false, follow: false },
}

export default function Lab() {
  // A workbench for looking at screens. It is built only on a developer's machine: everywhere else it is a 404.
  if (process.env.NODE_ENV !== 'development') notFound()
  return (
    <PageShell>
      <SendLab />
    </PageShell>
  )
}
