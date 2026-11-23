'use client'

import gsap from 'gsap'
import Lenis from 'lenis'
import { useEffect } from 'react'
import 'lenis/dist/lenis.css'

/**
 * Smooths the page's wheel scrolling and its jumps to a section. It renders nothing. With reduced motion it
 * does not start, and the page scrolls the way the browser scrolls it.
 */
export function SmoothScroll() {
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const lenis = new Lenis({ lerp: 0.1, smoothWheel: true, anchors: true })
    // One clock for the page: the gift's opening already runs on this ticker, so the scroll and the gift never
    // fight over frames.
    const tick = (time: number) => lenis.raf(time * 1000)
    gsap.ticker.add(tick)
    return () => {
      gsap.ticker.remove(tick)
      lenis.destroy()
    }
  }, [])
  return null
}
