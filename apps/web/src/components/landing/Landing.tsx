import type { ReactNode } from 'react'
import { GiftChoiceProvider } from './GiftChoice.tsx'
import { Hero } from './Hero.tsx'
import { HowItTravels } from './HowItTravels.tsx'
import { SiteNav } from './SiteNav.tsx'
import './landing.css'

/**
 * The landing page: the stage with the gift, then the cards that hold working pieces of the product. `more` is
 * whatever follows the cards, and `foot` whatever closes the page; both sit inside the same choice of stock and
 * amount, so any section may read it.
 */
export function Landing({ more, foot }: { more?: ReactNode; foot?: ReactNode }) {
  return (
    <GiftChoiceProvider>
      <div className="landing">
        <SiteNav />
        <main>
          <Hero />
          <HowItTravels />
          {more}
        </main>
        {foot}
      </div>
    </GiftChoiceProvider>
  )
}
