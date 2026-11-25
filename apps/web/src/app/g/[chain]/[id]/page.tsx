import { parseGiftPath } from '@moi/base/link'
import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { BnbGiftPage } from '@/components/claim/BnbGiftPage.tsx'
import { GiftPage } from '@/components/claim/GiftPage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'
import { BNB_LINK_WORD, parseBnbGiftPath } from '@/lib/bnbLink.ts'

// A gift link is private to the people it was sent to, so no search engine should keep one. The title never
// carries anything the sender or a token wrote: it is the same for every gift.
export const metadata: Metadata = {
  title: 'A gift',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default async function Gift({ params }: { params: Promise<{ chain: string; id: string }> }) {
  const { chain, id } = await params
  // BNB Chain gifts are read and claimed by their own page: the Base link code does not know the word.
  if (chain === BNB_LINK_WORD) {
    const bnbGiftId = parseBnbGiftPath(`/g/${chain}/${id}`)
    if (bnbGiftId === undefined) notFound()
    return (
      <PageShell>
        <BnbGiftPage giftId={bnbGiftId.toString()} />
      </PageShell>
    )
  }
  // Only the one spelling the link code writes is a gift's page. Anything else is not found, never guessed at.
  const route = parseGiftPath(`/g/${chain}/${id}`)
  if (route === undefined) notFound()
  return (
    <PageShell>
      <GiftPage chainId={route.chainId} giftId={route.giftId.toString()} />
    </PageShell>
  )
}
