'use client'

import type { CSSProperties } from 'react'
import { VMark } from '@/components/gift/VMark.tsx'
import { useSeen } from './useSeen.ts'

const STORY =
  'Moi is the gift of money Tamil families give at weddings, written in the family notebook so it is never forgotten. Here the gift is a share of a company, and the notebook is a public chain.'

/** Where the name comes from, set large. The words arrive one after another once the section is in view. */
export function NameStory() {
  const [element, seen] = useSeen<HTMLElement>(0.35)
  return (
    <section className="story reveal-words" data-seen={seen ? 'true' : 'false'} ref={element}>
      <p className="section-label">
        <VMark width={14} />
        The name
      </p>
      <p className="story-text">
        <span className="sr-only">{STORY}</span>
        {STORY.split(' ').map((word, index) => (
          <span className="story-word" aria-hidden="true" key={index} style={{ '--turn': index } as CSSProperties}>
            {word}{' '}
          </span>
        ))}
      </p>
    </section>
  )
}
