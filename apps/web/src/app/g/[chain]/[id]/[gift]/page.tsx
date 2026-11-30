import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { VaultGiftPage } from '@/components/claim/VaultGiftPage.tsx'
import { PageShell } from '@/components/site/PageShell.tsx'
import { parseVaultGiftPath } from '@/lib/giftLink.ts'

// A gift link is private to the people it was sent to, so no search engine should keep one. The title never
// carries anything the sender or a token wrote: it is the same for every gift.
export const metadata: Metadata = {
  title: 'A gift',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

export default async function VaultGift({ params }: { params: Promise<{ chain: string; id: string; gift: string }> }) {
  const { chain, id, gift } = await params
  // `id` holds the vault's address here. Only a version 3 vault of Moi's, on the chain the link names, is a gift's
  // page: the registry's parser answers null for any other address, and a first vault never has links like this.
  const place = parseVaultGiftPath(`/g/${chain}/${id}/${gift}`)
  if (place === null || place.vault.generation !== 'v3') notFound()
  const { chainId, address } = place.vault
  if (chainId !== 8453 && chainId !== 56) notFound()
  return (
    <PageShell>
      <VaultGiftPage chainId={chainId} vault={address} giftId={place.giftId.toString()} />
    </PageShell>
  )
}
