import type { Metadata } from 'next'
import { Closing, SiteFooter } from '@/components/landing/Closing.tsx'
import { Drops } from '@/components/landing/Drops.tsx'
import { Landing } from '@/components/landing/Landing.tsx'
import { NameStory } from '@/components/landing/NameStory.tsx'
import { Questions } from '@/components/landing/Questions.tsx'
import { Safeguards } from '@/components/landing/Safeguards.tsx'
import { SmoothScroll } from '@/components/landing/SmoothScroll.tsx'
import '@/components/landing/sections.css'

// A page for trying designs before they reach the real screens. Nothing links here, and search engines are told
// to leave it out. Today it holds the whole landing page: the parts already on the home page, then the ones
// still waiting for a yes.
export const metadata: Metadata = {
  title: 'Lab',
  robots: { index: false, follow: false },
}

export default function Lab() {
  return (
    <>
      <SmoothScroll />
      <Landing
        more={
          <>
            <NameStory />
            <Safeguards />
            <Drops />
            <Questions />
            <Closing />
          </>
        }
        foot={<SiteFooter />}
      />
    </>
  )
}
