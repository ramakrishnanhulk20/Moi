import type { Metadata } from 'next'
import { Landing } from '@/components/landing/Landing.tsx'
import { FontBench } from './FontBench.tsx'

// A page for trying designs before they reach the real screens. Nothing links here, and search engines are told
// to leave it out. The font bench around the page lives in this folder only, so it goes when the lab does.
export const metadata: Metadata = {
  title: 'Lab',
  robots: { index: false, follow: false },
}

export default function Lab() {
  return (
    <FontBench>
      <Landing />
    </FontBench>
  )
}
