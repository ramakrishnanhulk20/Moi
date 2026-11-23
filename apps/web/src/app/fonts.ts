import { Fraunces, JetBrains_Mono, Manrope } from 'next/font/google'

// The three faces every page uses. They are declared once here so the root layout and any page that needs a
// face's name read the same objects.

/** Headlines. The italic cut and the soft and wonk axes are loaded because the accent words use them. */
export const display = Fraunces({
  subsets: ['latin'],
  style: ['normal', 'italic'],
  axes: ['opsz', 'SOFT', 'WONK'],
  variable: '--font-display',
  display: 'swap',
})

/** Running text and buttons. */
export const body = Manrope({ subsets: ['latin'], variable: '--font-body', display: 'swap' })

/** Small labels and anything a person may copy, such as a link. */
export const mono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-mono', display: 'swap' })
