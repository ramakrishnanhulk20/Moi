import { Closing, SiteFooter } from './Closing.tsx'
import { Drops } from './Drops.tsx'
import { GiftChoiceProvider } from './GiftChoice.tsx'
import { Hero } from './Hero.tsx'
import { HowItTravels } from './HowItTravels.tsx'
import { NameStory } from './NameStory.tsx'
import { Questions } from './Questions.tsx'
import { Safeguards } from './Safeguards.tsx'
import { SiteNav } from './SiteNav.tsx'
import { SmoothScroll } from './SmoothScroll.tsx'
import './landing.css'
import './sections.css'

/**
 * The landing page, top to bottom. Every section sits inside one choice of stock and amount, so the gift in the
 * stage, the cards and the questions all speak of the same thing.
 */
export function Landing() {
  return (
    <GiftChoiceProvider>
      <SmoothScroll />
      <div className="landing">
        <SiteNav />
        <main>
          <Hero />
          <HowItTravels />
          <NameStory />
          <Safeguards />
          <Drops />
          <Questions />
          <Closing />
        </main>
        <SiteFooter />
      </div>
    </GiftChoiceProvider>
  )
}
