import { GiftChoiceProvider } from './GiftChoice.tsx'
import { Hero } from './Hero.tsx'
import { HowItTravels } from './HowItTravels.tsx'
import { SiteNav } from './SiteNav.tsx'
import './landing.css'

/** The landing page's first two parts: the stage with the gift, and the cards that hold working pieces of the product. */
export function Landing() {
  return (
    <GiftChoiceProvider>
      <div className="landing">
        <SiteNav />
        <main>
          <Hero />
          <HowItTravels />
        </main>
      </div>
    </GiftChoiceProvider>
  )
}
