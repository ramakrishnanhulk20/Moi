'use client'

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'

/** True once the element has come into view. It never goes back, so a section rises once. */
export function useSeen<Kind extends Element>(threshold = 0.2) {
  const element = useRef<Kind>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const node = element.current
    if (!node) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setSeen(true)
          observer.disconnect()
        }
      },
      { threshold },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [threshold])
  return [element, seen] as const
}

function everyMinute(notify: () => void): () => void {
  const timer = window.setInterval(notify, 60_000)
  return () => window.clearInterval(timer)
}

/**
 * The time now, to the minute, in milliseconds. It is null on the server and through hydration, so a page built
 * a while ago never shows a stale clock as if it were the visitor's.
 */
export function useMinute(): number | null {
  return useSyncExternalStore(
    everyMinute,
    () => Math.floor(Date.now() / 60_000) * 60_000,
    () => null,
  )
}
