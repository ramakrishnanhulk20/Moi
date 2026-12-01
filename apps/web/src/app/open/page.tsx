import type { Metadata } from 'next'
import { connection } from 'next/server'
import { OpenLink } from '@/components/claim/OpenLink.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

export const metadata: Metadata = {
  title: 'Open a gift',
  description: 'Paste the link someone sent you to open your gift.',
}

export default async function Open() {
  // The page runs under the site's script policy (proxy.ts), whose nonce reaches only a page rendered per request.
  await connection()
  return (
    <PageShell>
      <OpenLink />
    </PageShell>
  )
}
