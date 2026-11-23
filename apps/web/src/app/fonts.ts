import { IBM_Plex_Mono, Space_Grotesk } from 'next/font/google'

// The faces every page uses, declared once so the root layout is the only place that loads them.

/**
 * Headlines, running text and buttons. One family carries both roles: its squared terminals give a heavy
 * headline an edge, and it stays easy to read at text sizes. It has no italic cut, so emphasis is made with
 * colour or weight, never a slant.
 */
export const sans = Space_Grotesk({ subsets: ['latin'], variable: '--font-body', display: 'swap' })

/** Small labels and anything a person may copy, such as a link. */
export const mono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-mono', display: 'swap' })
