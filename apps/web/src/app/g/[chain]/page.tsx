import { parseFirstLinkPath } from '@moi/base/link'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { FirstGiftPage } from '@/components/claim/FirstGiftPage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'

// A gift link is private to the people it was sent to, so no search engine should keep one. The title never
// carries anything the sender or a token wrote: it is the same for every gift.
export const metadata: Metadata = {
  title: 'A gift',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

// Next.js allows one name for the dynamic part at each level of the path. Today's links put the chain's word
// after /g/, so that level is called `chain`; in a first-form link the same place holds the gift's number.
export default async function FirstGift({ params }: { params: Promise<{ chain: string }> }) {
  const { chain: text } = await params
  // Only the one spelling the first links were written with is a gift's page. Anything else is not found, never guessed at.
  const id = parseFirstLinkPath(`/g/${text}`)
  if (id === undefined) notFound()
  return (
    <PageShell>
      <FirstGiftPage giftId={id.toString()} />
    </PageShell>
  )
}
