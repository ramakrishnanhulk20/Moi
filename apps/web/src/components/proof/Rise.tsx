'use client'

import type { ReactNode } from 'react'
import { useRise } from './useRise.ts'

/** A block of the page that fades in and rises once, as it first comes into view. */
export function Rise({ className, labelledBy, children }: { className?: string; labelledBy?: string; children: ReactNode }) {
  const [element, seen] = useRise<HTMLElement>()
  return (
    <section className={className === undefined ? 'proof-rise' : `proof-rise ${className}`} data-seen={seen} ref={element} aria-labelledby={labelledBy}>
      {children}
    </section>
  )
}
