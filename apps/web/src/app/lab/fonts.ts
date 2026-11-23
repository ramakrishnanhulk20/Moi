import {
  Archivo,
  Bricolage_Grotesque,
  Geist,
  Geist_Mono,
  Hanken_Grotesk,
  IBM_Plex_Mono,
  IBM_Plex_Sans,
  Instrument_Sans,
  Instrument_Serif,
  Inter,
  Newsreader,
  Plus_Jakarta_Sans,
  Space_Grotesk,
  Space_Mono,
} from 'next/font/google'
import { body, display, mono } from '../fonts.ts'

// The faces the lab's font bench can put on the page. None is preloaded: a face downloads the first time it is
// picked, so trying fonts costs the lab page nothing until someone does.

const spaceGrotesk = Space_Grotesk({ subsets: ['latin'], display: 'swap', preload: false })
const bricolage = Bricolage_Grotesque({ subsets: ['latin'], display: 'swap', preload: false })
const instrumentSerif = Instrument_Serif({ subsets: ['latin'], weight: '400', style: ['normal', 'italic'], display: 'swap', preload: false })
const newsreader = Newsreader({ subsets: ['latin'], style: ['normal', 'italic'], display: 'swap', preload: false })
const jakarta = Plus_Jakarta_Sans({ subsets: ['latin'], style: ['normal', 'italic'], display: 'swap', preload: false })
const hanken = Hanken_Grotesk({ subsets: ['latin'], style: ['normal', 'italic'], display: 'swap', preload: false })
const archivo = Archivo({ subsets: ['latin'], style: ['normal', 'italic'], display: 'swap', preload: false })
const geist = Geist({ subsets: ['latin'], display: 'swap', preload: false })
const plexSans = IBM_Plex_Sans({ subsets: ['latin'], weight: ['400', '500', '600', '700'], display: 'swap', preload: false })
const instrumentSans = Instrument_Sans({ subsets: ['latin'], display: 'swap', preload: false })
const inter = Inter({ subsets: ['latin'], display: 'swap', preload: false })
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500', '600'], display: 'swap', preload: false })
const spaceMono = Space_Mono({ subsets: ['latin'], weight: ['400', '700'], display: 'swap', preload: false })
const geistMono = Geist_Mono({ subsets: ['latin'], display: 'swap', preload: false })

/** A face by the name a person knows it by, with the family value CSS needs. */
export type Face = Readonly<{ id: string; name: string; family: string }>

/**
 * A headline face, with how it is set. Each face has its own weight and letter spacing, because a serif and a
 * grotesk carry a headline differently. `scale` sizes it against the page's own headline, so a wide face still
 * fits its line. `accent` says whether the gold words lean: a face with no italic cut keeps them upright
 * rather than let the browser fake a slant.
 */
export type HeadlineFace = Face & Readonly<{ weight: number; tracking: string; scale: number; accent: 'italic' | 'normal' }>

export const HEADLINE_FACES: readonly HeadlineFace[] = [
  { id: 'fraunces', name: 'Fraunces', family: display.style.fontFamily, weight: 400, tracking: '-0.025em', scale: 1, accent: 'italic' },
  { id: 'space-grotesk', name: 'Space Grotesk', family: spaceGrotesk.style.fontFamily, weight: 700, tracking: '-0.035em', scale: 0.86, accent: 'normal' },
  { id: 'bricolage', name: 'Bricolage Grotesque', family: bricolage.style.fontFamily, weight: 600, tracking: '-0.03em', scale: 0.92, accent: 'normal' },
  { id: 'instrument-serif', name: 'Instrument Serif', family: instrumentSerif.style.fontFamily, weight: 400, tracking: '-0.015em', scale: 1.14, accent: 'italic' },
  { id: 'newsreader', name: 'Newsreader', family: newsreader.style.fontFamily, weight: 400, tracking: '-0.03em', scale: 1.02, accent: 'italic' },
  { id: 'jakarta', name: 'Plus Jakarta Sans', family: jakarta.style.fontFamily, weight: 700, tracking: '-0.04em', scale: 0.84, accent: 'italic' },
  { id: 'hanken', name: 'Hanken Grotesk', family: hanken.style.fontFamily, weight: 700, tracking: '-0.035em', scale: 0.9, accent: 'italic' },
  { id: 'archivo', name: 'Archivo', family: archivo.style.fontFamily, weight: 700, tracking: '-0.035em', scale: 0.88, accent: 'italic' },
  { id: 'geist', name: 'Geist', family: geist.style.fontFamily, weight: 600, tracking: '-0.045em', scale: 0.9, accent: 'normal' },
]

export const TEXT_FACES: readonly Face[] = [
  { id: 'manrope', name: 'Manrope', family: body.style.fontFamily },
  { id: 'space-grotesk', name: 'Space Grotesk', family: spaceGrotesk.style.fontFamily },
  { id: 'geist', name: 'Geist', family: geist.style.fontFamily },
  { id: 'plex-sans', name: 'IBM Plex Sans', family: plexSans.style.fontFamily },
  { id: 'instrument-sans', name: 'Instrument Sans', family: instrumentSans.style.fontFamily },
  { id: 'jakarta', name: 'Plus Jakarta Sans', family: jakarta.style.fontFamily },
  { id: 'hanken', name: 'Hanken Grotesk', family: hanken.style.fontFamily },
  { id: 'inter', name: 'Inter', family: inter.style.fontFamily },
]

export const LABEL_FACES: readonly Face[] = [
  { id: 'jetbrains-mono', name: 'JetBrains Mono', family: mono.style.fontFamily },
  { id: 'plex-mono', name: 'IBM Plex Mono', family: plexMono.style.fontFamily },
  { id: 'space-mono', name: 'Space Mono', family: spaceMono.style.fontFamily },
  { id: 'geist-mono', name: 'Geist Mono', family: geistMono.style.fontFamily },
]

/** Which three faces are on the page, by id. */
export type FontPick = Readonly<{ headline: string; text: string; labels: string }>

/** A ready-made set of three faces. `from` says where the set was used before. */
export type Look = Readonly<{ id: string; name: string; from: string; pick: FontPick }>

export const LOOKS: readonly Look[] = [
  { id: 'moi', name: 'Moi today', from: 'The live Moi site', pick: { headline: 'fraunces', text: 'manrope', labels: 'jetbrains-mono' } },
  { id: 'archegos', name: 'Archegos', from: 'Your Archegos project', pick: { headline: 'space-grotesk', text: 'space-grotesk', labels: 'plex-mono' } },
  { id: 'patina', name: 'Patina', from: 'Your Patina project', pick: { headline: 'space-grotesk', text: 'geist', labels: 'space-mono' } },
  { id: 'kaaval', name: 'Kaaval', from: 'Your Bitget project', pick: { headline: 'bricolage', text: 'plex-sans', labels: 'plex-mono' } },
  { id: 'bricolage-manrope', name: 'Bricolage', from: 'Your Binance project', pick: { headline: 'bricolage', text: 'manrope', labels: 'plex-mono' } },
  { id: 'q-day', name: 'Instrument', from: 'Your Q-Day project', pick: { headline: 'instrument-serif', text: 'hanken', labels: 'plex-mono' } },
  { id: 'newsreader', name: 'Newsreader', from: 'Your Q-Day project', pick: { headline: 'newsreader', text: 'hanken', labels: 'plex-mono' } },
  { id: 'paypal', name: 'Fraunces, lighter text', from: 'Your PayPal project', pick: { headline: 'fraunces', text: 'instrument-sans', labels: 'plex-mono' } },
  { id: 'z-tor', name: 'Z-Tor', from: 'Your Z-Tor project', pick: { headline: 'jakarta', text: 'jakarta', labels: 'plex-mono' } },
  { id: 'monad', name: 'Archivo', from: 'Your Monad project', pick: { headline: 'archivo', text: 'inter', labels: 'plex-mono' } },
  { id: 'geist', name: 'Geist', from: 'New here: the plain product look', pick: { headline: 'geist', text: 'geist', labels: 'geist-mono' } },
]

export const DEFAULT_PICK: FontPick = { headline: 'fraunces', text: 'manrope', labels: 'jetbrains-mono' }
