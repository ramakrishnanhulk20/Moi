import type { Metadata } from 'next'
import { connection } from 'next/server'
import type { ReactNode } from 'react'
import { mono, sans } from './fonts.ts'
import './globals.css'

export const metadata: Metadata = {
  metadataBase: new URL('https://moigift.site'),
  title: { default: 'Moi: give someone their first stock', template: '%s · Moi' },
  description: 'Send a tokenized stock as a link. Your friend opens it with just an email, with no wallet app to set up.',
  openGraph: { siteName: 'Moi', type: 'website', locale: 'en' },
  twitter: { card: 'summary_large_image', site: '@moi_gift' },
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Every page runs under the site policy (proxy.ts), whose nonce reaches only a page rendered per request. A page
  // built ahead of time would carry scripts without it, and the browser would refuse every one.
  await connection()
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  )
}
