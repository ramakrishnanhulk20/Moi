import type { Metadata } from 'next'
import { Landing } from '@/components/landing/Landing.tsx'

// A page for trying designs before they reach the real screens. Nothing links here, and search engines are told
// to leave it out.
export const metadata: Metadata = {
  title: 'Lab',
  robots: { index: false, follow: false },
}

export default function Lab() {
  return <Landing />
}
