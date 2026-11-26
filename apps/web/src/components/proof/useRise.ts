'use client'

import { useEffect, useRef, useState } from 'react'

// A block has arrived once 15% of it is on screen. A block taller than the screen can never show 15% of itself, so
// it has also arrived once it fills 15% of the screen's height. The observer reports every percent of the block
// that comes into view, so a very tall list is still noticed.
const SHARE = 0.15
const STEPS = Array.from({ length: 101 }, (_, step) => step / 100)

/** True once the block has arrived on screen. It never goes back, so a block rises once. */
export function useRise<Kind extends Element>() {
  const element = useRef<Kind>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const node = element.current
    if (node === null) return
    const observer = new IntersectionObserver(
      (entries) => {
        const arrived = entries.some(
          (entry) => entry.isIntersecting && (entry.intersectionRatio >= SHARE || entry.intersectionRect.height >= SHARE * (entry.rootBounds?.height ?? window.innerHeight)),
        )
        if (arrived) {
          setSeen(true)
          observer.disconnect()
        }
      },
      { threshold: STEPS },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return [element, seen] as const
}
