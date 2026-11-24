'use client'

import gsap from 'gsap'
import dynamic from 'next/dynamic'
import { Component, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { Certificate, type CertificateProps } from './Certificate.tsx'
import { EnvelopeFallback } from './EnvelopeFallback.tsx'
import type { GiftLayout, SceneMode } from './EnvelopeScene.tsx'
import { CLAIM, TOUCH, claimHand, touchHand } from './giftTiming.ts'
import { useMediaQuery } from './useMediaQuery.ts'
import { VMark } from './VMark.tsx'
import './gift-stage.css'

// The 3D code is a separate download, started only after the first paint, so the page's words never wait on it.
const EnvelopeScene = dynamic(() => import('./EnvelopeScene.tsx').then((module) => module.EnvelopeScene), { ssr: false })

// Closing plays the opening backwards, this many times faster.
const CLOSE_SPEED = 1.8

// Each mode's spots, as gift-stage.css has them. They stand only until the first read of the real values.
const FIRST_LAYOUT: Record<SceneMode, GiftLayout> = {
  touch: { restX: 0.73, restY: 0.5, finalX: 0.735, finalY: 0.45, finalW: 0.42 },
  claim: { restX: 0.5, restY: 0.56, finalX: 0.5, finalY: 0.5, finalW: 0.9 },
}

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
function readLayout(element: HTMLElement, first: GiftLayout): GiftLayout {
  const style = getComputedStyle(element)
  const read = (name: string, fallback: number) => {
    const value = Number.parseFloat(style.getPropertyValue(name))
    return Number.isFinite(value) ? value : fallback
  }
  return {
    restX: read('--rest-x', first.restX),
    restY: read('--rest-y', first.restY),
    finalX: read('--final-x', first.finalX),
    finalY: read('--final-y', first.finalY),
    finalW: read('--final-w', first.finalW),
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
 * The box a gift lives in: the 3D scene, the drawing that stands in until its first frame, and whatever a page
 * lays over it. With reduced motion, or with no WebGL, a still drawing is shown instead: the open gift when
 * `stillOpen` is true, the sealed envelope otherwise.
 */
function GiftFrame({
  mode,
  stage,
  seconds,
  hover,
  tilt,
  busy,
  waiting,
  open,
  stillOpen,
  certificate,
  behind,
  children,
}: {
  mode: SceneMode
  stage: RefObject<HTMLDivElement | null>
  seconds: RefObject<number>
  hover: RefObject<number>
  tilt: boolean
  /** 1 while something is on its way and the gift should fidget, else 0. */
  busy: RefObject<number>
  waiting: boolean
  open: boolean
  stillOpen: boolean
  certificate: CertificateProps
  /** Drawn behind the envelope. */
  behind?: ReactNode
  children?: ReactNode
}) {
  const compact = useMediaQuery('(max-width: 1023px)')
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)')
  const cardLayer = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<GiftLayout>(FIRST_LAYOUT[mode])
  const [sceneMounted, setSceneMounted] = useState(false)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [inView, setInView] = useState(true)
  const still = reduced || failed

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const apply = () => {
      const next = readLayout(element, FIRST_LAYOUT[mode])
      setLayout((shown) => (sameLayout(shown, next) ? shown : next))
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(element)
    return () => observer.disconnect()
  }, [stage, mode])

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
  }, [stage])

  if (still) {
    return (
      <div className={`gift gift-${mode}`} ref={stage} data-still="true" data-open={stillOpen ? 'true' : 'false'}>
        <div className="gift-glow" aria-hidden="true" />
        {stillOpen ? (
          <div className="gift-still">
            <div className="gift-still-envelope" aria-hidden="true">
              <EnvelopeFallback open />
            </div>
            <div className="gift-still-cert">
              <Certificate {...certificate} />
            </div>
          </div>
        ) : (
          <div className="gift-fallback" aria-hidden="true">
            <EnvelopeFallback open={false} />
          </div>
        )}
      </div>
    )
  }

  return (
    <div className={`gift gift-${mode}`} ref={stage} data-open={open ? 'true' : 'false'} data-waiting={waiting ? 'true' : 'false'}>
      <div className="gift-glow" aria-hidden="true" />
      {behind}
      <div className="gift-canvas" aria-hidden="true">
        {sceneMounted ? (
          <SceneBoundary onFail={() => setFailed(true)}>
            <EnvelopeScene
              seconds={seconds}
              hover={hover}
              busy={busy}
              layout={layout}
              mode={mode}
              tilt={tilt}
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
      {children}
    </div>
  )
}

/**
 * The landing page gift: the envelope turns toward the cursor, and a button laid over it opens and closes it.
 * One number, seconds since the click, drives the scene and the signature alike.
 */
export function GiftStage({ certificate }: { certificate: CertificateProps }) {
  const cursor = useMediaQuery('(hover: hover) and (pointer: fine)')
  const stage = useRef<HTMLDivElement>(null)
  const seconds = useRef(0)
  const hover = useRef(0)
  const busy = useRef(0)
  const tween = useRef<gsap.core.Tween | null>(null)
  const [open, setOpen] = useState(false)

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

  // Where the gift cannot move there is nothing to open, so the still drawing is the open gift.
  return (
    <GiftFrame mode="touch" stage={stage} seconds={seconds} hover={hover} busy={busy} waiting={false} tilt={cursor} open={open} stillOpen certificate={certificate}>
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
    </GiftFrame>
  )
}

/** Where a gift page's envelope is: sealed, opening while the claim is on its way, or open with the claim landed. */
export type ClaimGiftStep = 'sealed' | 'opening' | 'open'

const CLAIM_SECONDS: Record<ClaimGiftStep, number> = { sealed: 0, opening: CLAIM.hold, open: CLAIM.end }

// The gold flecks thrown out when a gift opens: each one's direction in degrees and how far it flies, as a share
// of the box's height. Fixed numbers, so the burst looks scattered and is still the same on every device.
const FLECKS: readonly (readonly [number, number])[] = [
  [8, 34], [31, 46], [52, 30], [74, 42], [97, 36], [118, 48], [141, 31], [163, 44], [186, 35],
  [208, 47], [229, 32], [251, 43], [273, 37], [296, 49], [318, 33], [339, 45],
]

/**
 * A gift page's envelope. It has no button of its own: the page moves it. It opens halfway while a claim is on
 * its way, so the wait has something honest to look at, and finishes only when the claim has landed.
 */
export function ClaimGift({ step, certificate }: { step: ClaimGiftStep; certificate: CertificateProps }) {
  const stage = useRef<HTMLDivElement>(null)
  const seconds = useRef(0)
  const hover = useRef(0)
  const busy = useRef(0)

  useEffect(() => {
    busy.current = step === 'opening' ? 1 : 0
    const target = CLAIM_SECONDS[step]
    const distance = Math.abs(target - seconds.current)
    const tween = gsap.to(seconds, {
      current: target,
      duration: target > seconds.current ? distance : distance / CLOSE_SPEED,
      ease: 'none',
      onUpdate: () => stage.current?.style.setProperty('--hand', claimHand(seconds.current).toFixed(3)),
    })
    return () => void tween.kill()
  }, [step])

  const open = step === 'open'
  return (
    <GiftFrame
      mode="claim"
      stage={stage}
      seconds={seconds}
      hover={hover}
      busy={busy}
      waiting={step === 'opening'}
      tilt={false}
      open={open}
      stillOpen={open}
      certificate={certificate}
      behind={
        <div className="gift-rings" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      }
    >
      {open ? (
        <div className="gift-burst" aria-hidden="true">
          {FLECKS.map(([turn, reach]) => (
            <span key={turn} style={{ '--turn': `${turn}deg`, '--reach': `${reach}cqh` } as CSSProperties} />
          ))}
        </div>
      ) : null}
    </GiftFrame>
  )
}
