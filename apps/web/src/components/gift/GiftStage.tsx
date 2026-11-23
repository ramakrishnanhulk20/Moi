'use client'

import gsap from 'gsap'
import dynamic from 'next/dynamic'
import { Component, useEffect, useRef, useState, type ReactNode } from 'react'
import { Certificate, type CertificateProps } from './Certificate.tsx'
import { EnvelopeFallback } from './EnvelopeFallback.tsx'
import type { GiftLayout } from './EnvelopeScene.tsx'
import { TOUCH, touchHand } from './giftTiming.ts'
import { useMediaQuery } from './useMediaQuery.ts'
import { VMark } from './VMark.tsx'
import './gift-stage.css'

// The 3D code is a separate download, started only after the first paint, so the page's words never wait on it.
const EnvelopeScene = dynamic(() => import('./EnvelopeScene.tsx').then((module) => module.EnvelopeScene), { ssr: false })

// Closing plays the opening backwards, this many times faster.
const CLOSE_SPEED = 1.8

// The wide-screen spots, as gift-stage.css has them. They stand only until the first read of the real values.
const WIDE_LAYOUT: GiftLayout = { restX: 0.73, restY: 0.5, finalX: 0.735, finalY: 0.45, finalW: 0.42 }

/** A browser with no WebGL makes the canvas throw. This keeps that from taking the page down, and says so. */
class SceneBoundary extends Component<{ children: ReactNode; onFail: () => void }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override componentDidCatch() {
    this.props.onFail()
  }
  override render() {
    return this.state.failed ? null : this.props.children
  }
}

// The spots live in gift-stage.css as custom properties, so the drawing that stands in for the scene and the
// still composite sit exactly where the 3D gift does.
function readLayout(element: HTMLElement): GiftLayout {
  const style = getComputedStyle(element)
  const read = (name: string, fallback: number) => {
    const value = Number.parseFloat(style.getPropertyValue(name))
    return Number.isFinite(value) ? value : fallback
  }
  return {
    restX: read('--rest-x', WIDE_LAYOUT.restX),
    restY: read('--rest-y', WIDE_LAYOUT.restY),
    finalX: read('--final-x', WIDE_LAYOUT.finalX),
    finalY: read('--final-y', WIDE_LAYOUT.finalY),
    finalW: read('--final-w', WIDE_LAYOUT.finalW),
  }
}

function sameLayout(a: GiftLayout, b: GiftLayout): boolean {
  return a.restX === b.restX && a.restY === b.restY && a.finalX === b.finalX && a.finalY === b.finalY && a.finalW === b.finalW
}

function spoken(certificate: CertificateProps): string {
  const count = certificate.figure.state === 'ready' ? `${certificate.figure.text} ` : ''
  const worth = certificate.worth === null ? '' : `, ${certificate.worth.toLowerCase()}`
  return `The gift is open. Inside is a certificate for ${count}${certificate.holding.toLowerCase()}${worth}.`
}

/**
 * The landing page gift: the 3D envelope, a button laid over it that opens and closes it, and the drawing that
 * stands in until the scene's first frame. One number, seconds since the click, drives the scene and the
 * signature alike. With reduced motion, or with no WebGL, the open gift is shown still instead.
 */
export function GiftStage({ certificate }: { certificate: CertificateProps }) {
  const compact = useMediaQuery('(max-width: 1023px)')
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)')
  const cursor = useMediaQuery('(hover: hover) and (pointer: fine)')
  const stage = useRef<HTMLDivElement>(null)
  const cardLayer = useRef<HTMLDivElement>(null)
  const seconds = useRef(0)
  const hover = useRef(0)
  const tween = useRef<gsap.core.Tween | null>(null)
  const [layout, setLayout] = useState<GiftLayout>(WIDE_LAYOUT)
  const [sceneMounted, setSceneMounted] = useState(false)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [inView, setInView] = useState(true)
  const [open, setOpen] = useState(false)
  const still = reduced || failed

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const apply = () => {
      const next = readLayout(element)
      setLayout((shown) => (sameLayout(shown, next) ? shown : next))
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (reduced) return
    let second = 0
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setSceneMounted(true))
    })
    return () => {
      cancelAnimationFrame(first)
      cancelAnimationFrame(second)
    }
  }, [reduced])

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const observer = new IntersectionObserver(([entry]) => setInView(entry?.isIntersecting ?? true))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => () => void tween.current?.kill(), [])

  const play = (opening: boolean) => {
    tween.current?.kill()
    const target = opening ? TOUCH.end : 0
    const distance = Math.abs(target - seconds.current)
    tween.current = gsap.to(seconds, {
      current: target,
      duration: opening ? distance : distance / CLOSE_SPEED,
      ease: 'none',
      onUpdate: () => stage.current?.style.setProperty('--hand', touchHand(seconds.current).toFixed(3)),
    })
  }

  const toggle = () => {
    setOpen(!open)
    play(!open)
  }

  if (still) {
    return (
      <div className="gift" ref={stage} data-still="true">
        <div className="gift-glow" aria-hidden="true" />
        <div className="gift-still">
          <div className="gift-still-envelope" aria-hidden="true">
            <EnvelopeFallback open />
          </div>
          <div className="gift-still-cert">
            <Certificate {...certificate} />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="gift" ref={stage} data-open={open ? 'true' : 'false'}>
      <div className="gift-glow" aria-hidden="true" />
      <div className="gift-canvas" aria-hidden="true">
        {sceneMounted ? (
          <SceneBoundary onFail={() => setFailed(true)}>
            <EnvelopeScene
              seconds={seconds}
              hover={hover}
              layout={layout}
              mode="touch"
              tilt={cursor}
              compact={compact}
              certificate={certificate}
              active={inView}
              layer={cardLayer}
              onFirstFrame={() => setReady(true)}
            />
          </SceneBoundary>
        ) : null}
        <div className="gift-card-layer" ref={cardLayer} />
      </div>
      <div className="gift-fallback" data-gone={ready ? 'true' : 'false'} aria-hidden="true">
        <EnvelopeFallback open={false} />
      </div>
      <button
        type="button"
        className="gift-trigger"
        aria-pressed={open}
        aria-label={open ? 'Put the gift back in its envelope' : 'Open the gift'}
        onClick={toggle}
        onPointerEnter={() => {
          hover.current = 1
        }}
        onPointerLeave={() => {
          hover.current = 0
        }}
      />
      <p className="gift-hint" aria-hidden="true">
        <VMark width={14} />
        <span className="gift-hint-fine">{open ? 'Click again to close it' : 'Click the gift to open it'}</span>
        <span className="gift-hint-coarse">{open ? 'Tap again to close it' : 'Tap the gift to open it'}</span>
      </p>
      <p className="gift-said" role="status">
        {open ? spoken(certificate) : ''}
      </p>
    </div>
  )
}
