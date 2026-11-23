import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import { body, display, mono } from './fonts.ts'
import './globals.css'

export const metadata: Metadata = {
  title: { default: 'Moi: give someone their first stock', template: '%s · Moi' },
  description: 'Send a real share of a company as a link. Your friend opens it with an email and owns it.',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${body.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  )
}
