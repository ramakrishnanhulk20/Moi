'use client'

import { Environment, Html, Lightformer } from '@react-three/drei'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import gsap from 'gsap'
import { useEffect, useMemo, useRef, type RefObject } from 'react'
import * as THREE from 'three'
import { Certificate, type CertificateProps } from './Certificate.tsx'
import { CLAIM, TOUCH, span } from './giftTiming.ts'

const BODY_W = 2.4
const BODY_H = 1.5
const BODY_D = 0.05
const FLAP_H = 0.95
const FLAP_OPEN = -2.8
const GOLD = '#F2B13D'
// The envelope is a hollow shell with an open top, so the lined back panel shows through the mouth.
const PANEL = 0.012
const REST_TURN = -0.32
const OPEN_TURN = -0.12
const REST_LEAN = 0.12

// The certificate is 880 by 568 CSS pixels. drei's Html turns one pixel into DISTANCE_FACTOR / 400
// world units, so a factor of 1 makes it 2.2 units wide next to the 2.4 unit envelope.
const DISTANCE_FACTOR = 1
const CERT_PX = { w: 880, h: 568 }
const CERT_W = (CERT_PX.w * DISTANCE_FACTOR) / 400
const CERT_H = (CERT_PX.h * DISTANCE_FACTOR) / 400
const MOUTH_Y = BODY_H / 2
const RISE_TO = 1.35
// The certificate's top edge never rises closer than this to the top of the canvas, in screen pixels.
const TOP_MARGIN_PX = 16
// Mid-flight the certificate lifts toward the camera, so it clears the envelope's front panel instead of sliding through it.
const LIFT = 0.4
// The settled certificate takes at most this share of the room around its centre, measured to the nearer of the
// box's top and bottom edges, so it stays whole however wide and short the box is.
const ROOM_SHARE = 0.92
const MAX_TILT = (8 * Math.PI) / 180

// The certificate is drawn over the canvas in CSS 3D, and CSS reads one unit of this scene as one pixel. At the
// scene's natural size the camera would stand six pixels from the certificate, which magnifies it more than a
// hundred times, and a third of a pixel of rounding in the page's layout then paints it forty pixels off its
// spot, to the left on one screen and to the right on another. So everything is built a hundred times larger
// and the camera stands a hundred times further back. The picture is identical, the magnification is close to
// one, and rounding no longer shows. Every other number in this file stays in the scene's own small units.
const WORLD = 100
const HOVER_GROW = 0.04

// Once the certificate is out, the envelope drops back and darkens. On the landing page its lower half stays in
// view under the certificate, so it drops further and keeps more of its light.
const SETTLED = {
  touch: { sink: 0.62, dim: 0.5 },
  claim: { sink: 0.5, dim: 0.65 },
} as const

// Three turns counter-clockwise on screen with a positive z angle, the opposite of CSS rotateZ.
const FINAL_TURN = {
  touch: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -0.2, 0.07)),
  touchCompact: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 0.05)),
  claim: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -0.04)),
} as const

const FLAP_EDGE_LENGTH = Math.hypot(BODY_W / 2, FLAP_H)
const FLAP_EDGE_ANGLE = Math.atan2(FLAP_H, BODY_W / 2)

const FRONT_STRIPS: readonly { position: [number, number, number]; size: [number, number, number] }[] = [
  { position: [0, 0.66, 0.027], size: [2.24, 0.02, 0.004] },
  { position: [0, -0.66, 0.027], size: [2.24, 0.02, 0.004] },
  { position: [-1.11, 0, 0.027], size: [0.02, 1.34, 0.004] },
  { position: [1.11, 0, 0.027], size: [0.02, 1.34, 0.004] },
]

const clampUnit = (value: number) => Math.min(1, Math.max(-1, value))

/** Where the envelope rests and where the certificate lands, as fractions of the canvas box. */
export type GiftLayout = { restX: number; restY: number; finalX: number; finalY: number; finalW: number }

/**
 * 'touch' is the landing page gift: a click plays it and the cursor tilts it. 'claim' is the claim page gift,
 * which waits mid-rise until the claim lands. Both run on seconds since the opening began, handed in from outside.
 */
export type SceneMode = 'touch' | 'claim'

type SceneProps = {
  /** Seconds since the opening began. The page keeps it moving; the scene reads it every frame and never writes it. */
  seconds: RefObject<number>
  /** 1 while the pointer is over the gift, else 0. */
  hover: RefObject<number>
  /** 1 while something is on its way and the gift should look alive, else 0. */
  busy: RefObject<number>
  layout: GiftLayout
  mode: SceneMode
  /** Whether the gift turns to face the cursor. Off for touch screens, where there is no cursor to follow. */
  tilt: boolean
  compact: boolean
  certificate: CertificateProps
  layer: RefObject<HTMLDivElement | null>
  onFirstFrame: () => void
}

function makeMaterials() {
  // Black lacquer: a dark body under a full clearcoat, so what reads against the page is the highlight and the gold.
  const body = new THREE.MeshPhysicalMaterial({ color: '#1E0E10', roughness: 0.4, clearcoat: 1, clearcoatRoughness: 0.15 })
  const foil = new THREE.MeshStandardMaterial({ color: GOLD, metalness: 1, roughness: 0.25 })
  // The seal fades out as it breaks, so both of its materials are transparent from the start.
  const seal = new THREE.MeshStandardMaterial({ color: GOLD, metalness: 1, roughness: 0.2, transparent: true })
  const emboss = new THREE.MeshStandardMaterial({ color: '#C8891E', metalness: 1, roughness: 0.3, transparent: true })
  const liner = new THREE.MeshStandardMaterial({ color: '#C8891E', metalness: 0.6, roughness: 0.35 })
  // A faint glow in each material's own colour keeps any face from going black where no light reaches it.
  const glows: [THREE.MeshStandardMaterial, number][] = [
    [body, 0.1],
    [foil, 0.3],
    [seal, 0.3],
    [emboss, 0.3],
    [liner, 0.2],
  ]
  for (const [material, glow] of glows) {
    material.emissive.copy(material.color)
    material.emissiveIntensity = glow
  }
  // The gold takes more from the dim environment than the lacquer does, so it stays bright while the body stays black.
  for (const material of [foil, seal, emboss, liner]) material.envMapIntensity = 3
  const dimmable = glows.map(([material, glow]) => ({ material, base: material.color.clone(), glow }))
  return { body, foil, seal, emboss, liner, dimmable, sealMaterials: [seal, emboss] }
}

// One set of materials for the page's gift, made when this file loads, which only ever happens in a browser.
// Every frame retints them, so they live out here rather than in React's memo, which expects its values left alone.
const materials = makeMaterials()

function Gift({ seconds, hover, busy, layout, mode, tilt, compact, certificate, layer, onFirstFrame }: SceneProps) {
  const world = useRef<THREE.Group>(null)
  const root = useRef<THREE.Group>(null)
  const lean = useRef<THREE.Group>(null)
  const flap = useRef<THREE.Group>(null)
  const seal = useRef<THREE.Group>(null)
  const card = useRef<THREE.Group>(null)
  const face = useRef<HTMLDivElement>(null)
  const frames = useRef(0)
  const pointer = useRef({ x: 0, y: 0 })
  const eased = useRef({ x: 0, y: 0, hover: 0, busy: 0 })
  const canvas = useThree((state) => state.gl.domElement)

  const flapGeometry = useMemo(() => {
    const shape = new THREE.Shape([new THREE.Vector2(-BODY_W / 2, 0), new THREE.Vector2(BODY_W / 2, 0), new THREE.Vector2(0, -FLAP_H)])
    return new THREE.ExtrudeGeometry(shape, { depth: 0.01, bevelEnabled: false })
  }, [])
  // The gold lining is its own triangle just behind the flap, turned to face backwards, so it is the
  // face you see once the flap is open.
  const linerGeometry = useMemo(() => {
    const shape = new THREE.Shape([new THREE.Vector2(-BODY_W / 2, 0), new THREE.Vector2(BODY_W / 2, 0), new THREE.Vector2(0, -FLAP_H)])
    return new THREE.ShapeGeometry(shape)
  }, [])
  const chevronGeometry = useMemo(() => {
    const shape = new THREE.Shape([
      new THREE.Vector2(-0.12, 0.07),
      new THREE.Vector2(0, -0.07),
      new THREE.Vector2(0.12, 0.07),
      new THREE.Vector2(0.08, 0.07),
      new THREE.Vector2(0, -0.015),
      new THREE.Vector2(-0.08, 0.07),
    ])
    return new THREE.ExtrudeGeometry(shape, { depth: 0.01, bevelEnabled: false })
  }, [])
  useEffect(
    () => () => {
      flapGeometry.dispose()
      linerGeometry.dispose()
      chevronGeometry.dispose()
    },
    [flapGeometry, linerGeometry, chevronGeometry],
  )

  const eases = useMemo(
    () => ({
      power2InOut: gsap.parseEase('power2.inOut'),
      power2In: gsap.parseEase('power2.in'),
      power3Out: gsap.parseEase('power3.out'),
    }),
    [],
  )
  // Scratch objects, so a frame allocates nothing.
  const scratch = useMemo(
    () => ({
      pocketPos: new THREE.Vector3(),
      pocketQuat: new THREE.Quaternion(),
      localQuat: new THREE.Quaternion(),
      leanInverse: new THREE.Quaternion(),
      slant: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -0.5, 0)),
      finalPos: new THREE.Vector3(),
      finalQuat: new THREE.Quaternion(),
      sway: new THREE.Quaternion(),
      swayAngles: new THREE.Euler(),
      bottom: new THREE.Vector3(),
    }),
    [],
  )

  // The cursor is measured from where the gift rests, so the gift faces it squarely when the cursor is on it.
  useEffect(() => {
    if (!tilt) return
    const aim = pointer.current
    const onMove = (event: PointerEvent) => {
      const box = canvas.getBoundingClientRect()
      const reach = Math.max(box.width, box.height) / 2
      aim.x = clampUnit((event.clientX - (box.left + layout.restX * box.width)) / reach)
      aim.y = clampUnit((event.clientY - (box.top + layout.restY * box.height)) / reach)
    }
    window.addEventListener('pointermove', onMove, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onMove)
      aim.x = 0
      aim.y = 0
    }
  }, [tilt, canvas, layout])

  // Priority -1 puts this ahead of drei's Html, which reads the certificate's pose in its own frame callback.
  // Run after it, the certificate on the page would trail the canvas by a frame. Only a priority above zero
  // takes rendering away from the canvas, so this one leaves it alone.
  useFrame((state) => {
    if (!world.current || !root.current || !lean.current || !flap.current || !seal.current || !card.current) return

    const now = Math.max(0, seconds.current)
    let flapT: number
    let sealT: number
    let riseT: number
    let travelT: number
    if (mode === 'claim') {
      flapT = eases.power2InOut(span(now, 0, CLAIM.flapEnd))
      sealT = eases.power2In(span(now, 0, CLAIM.sealEnd))
      travelT = eases.power2InOut(span(now, CLAIM.hold, CLAIM.hold + CLAIM.settle))
      riseT = 0.5 * eases.power3Out(span(now, CLAIM.riseStart, CLAIM.hold)) + 0.5 * travelT
    } else {
      flapT = eases.power2InOut(span(now, 0, TOUCH.flapEnd))
      sealT = eases.power2In(span(now, 0, TOUCH.sealEnd))
      riseT = eases.power3Out(span(now, TOUCH.riseStart, TOUCH.riseEnd))
      travelT = eases.power2InOut(span(now, TOUCH.travelStart, TOUCH.travelEnd))
    }
    const settled = SETTLED[mode]

    // Objects are placed as fractions of the canvas on the z = 0 plane.
    const { size } = state
    // What the camera sees at the gift's distance, in the scene's own units.
    const viewWidth = state.viewport.width / WORLD
    const viewHeight = state.viewport.height / WORLD
    const float = 0.06 * Math.sin((state.clock.elapsedTime * Math.PI * 2) / 6)
    const restWorldY = viewHeight * (0.5 - layout.restY)
    root.current.position.set(viewWidth * (layout.restX - 0.5), restWorldY + float - settled.sink * travelT, 0)

    // The cursor adds up to 8 degrees on top of a three-quarter pose that turns toward the camera as the flap opens.
    const look = eased.current
    look.y += (pointer.current.x * MAX_TILT - look.y) * 0.08
    look.x += (pointer.current.y * MAX_TILT - look.x) * 0.08
    look.hover += (hover.current - look.hover) * 0.12
    look.busy += (busy.current - look.busy) * 0.08
    // While something is on its way the gift fidgets: it rocks a little from side to side and the certificate
    // nudges at the mouth, so a wait reads as work going on and not as a page that has stopped.
    const beat = state.clock.elapsedTime
    const rock = Math.sin(beat * 4.2) * 0.035 * look.busy
    const nudge = Math.sin(beat * 2.8) * 0.05 * look.busy
    lean.current.rotation.set(REST_LEAN + look.x, THREE.MathUtils.lerp(REST_TURN, OPEN_TURN, flapT) + look.y, rock)
    root.current.scale.setScalar(1 + HOVER_GROW * look.hover * (1 - travelT))
    world.current.updateMatrixWorld(true)

    flap.current.rotation.x = FLAP_OPEN * flapT

    // The seal breaks before the flap has turned far enough to show its back.
    seal.current.visible = sealT < 1
    seal.current.scale.setScalar(Math.max(1 - sealT, 0.0001))
    for (const material of materials.sealMaterials) material.opacity = 1 - sealT

    // Pocket pose: the certificate rises out of the mouth, turning square to the camera on the way. On a
    // short canvas 1.35 units would push its top off the screen, so the rise stops where the top has a margin.
    const pixelsPerUnit = size.width / viewWidth
    const topLimit = viewHeight / 2 - TOP_MARGIN_PX / pixelsPerUnit
    const rise = Math.min(RISE_TO, topLimit - CERT_H / 2 - restWorldY)
    scratch.pocketPos.set(0, rise * riseT + nudge, 0.03).applyMatrix4(lean.current.matrixWorld)
    world.current.worldToLocal(scratch.pocketPos)
    scratch.leanInverse.copy(lean.current.quaternion).invert()
    scratch.localQuat.copy(scratch.slant).slerp(scratch.leanInverse, riseT)
    scratch.pocketQuat.copy(lean.current.quaternion).multiply(scratch.localQuat)

    // Final pose: where the certificate lands, sized in screen pixels. It keeps half of the gift's turn toward the cursor.
    const room = 2 * Math.min(layout.finalY, 1 - layout.finalY) * size.height * ROOM_SHARE
    const finalWidth = Math.min(layout.finalW * size.width, (room * CERT_PX.w) / CERT_PX.h)
    const finalScale = finalWidth / (pixelsPerUnit * CERT_W)
    scratch.finalPos.set(viewWidth * (layout.finalX - 0.5), viewHeight * (0.5 - layout.finalY), 0)
    scratch.sway.setFromEuler(scratch.swayAngles.set(look.x / 2, look.y / 2, 0))
    const turn = mode === 'claim' ? FINAL_TURN.claim : compact ? FINAL_TURN.touchCompact : FINAL_TURN.touch
    scratch.finalQuat.copy(turn).multiply(scratch.sway)

    card.current.position.copy(scratch.pocketPos).lerp(scratch.finalPos, travelT)
    card.current.position.z += LIFT * Math.sin(Math.PI * travelT)
    card.current.quaternion.copy(scratch.pocketQuat).slerp(scratch.finalQuat, travelT)
    card.current.scale.setScalar(THREE.MathUtils.lerp(1, finalScale, travelT))

    // The part of the certificate still inside the envelope is cut off along the mouth. The cut is
    // released over the first quarter of the flight, once the certificate has started to leave the pocket.
    const element = face.current
    if (element) {
      const certHeight = CERT_H * card.current.scale.x
      scratch.bottom.set(0, -certHeight / 2, 0).applyQuaternion(card.current.quaternion).add(card.current.position)
      world.current.localToWorld(scratch.bottom)
      lean.current.worldToLocal(scratch.bottom)
      const below = span(MOUTH_Y - scratch.bottom.y, 0, certHeight)
      const inside = span(0.13 - scratch.bottom.z, 0, 0.1)
      const released = span(travelT, 0, 0.25)
      const hidden = below * inside * (1 - released * released * (3 - 2 * released))
      element.style.visibility = riseT > 0 ? 'visible' : 'hidden'
      element.style.clipPath = hidden > 0.001 ? `inset(0 0 ${(hidden * 100).toFixed(2)}% 0)` : 'none'
    }

    const dim = 1 - settled.dim * travelT
    for (const entry of materials.dimmable) {
      entry.material.color.copy(entry.base).multiplyScalar(dim)
      entry.material.emissiveIntensity = entry.glow * dim
    }

    frames.current += 1
    if (frames.current === 3) onFirstFrame()
  }, -1)

  // The strips sit just inside each slanted edge of the flap, on both of its faces.
  const edgeMid = { x: BODY_W / 4, y: -FLAP_H / 2 }
  const edgeNormal = { x: Math.sin(FLAP_EDGE_ANGLE), y: Math.cos(FLAP_EDGE_ANGLE) }
  const inset = 0.05

  return (
    <group ref={world} scale={WORLD}>
      <group ref={root}>
        <group ref={lean}>
          <mesh position={[0, 0, BODY_D / 2 - PANEL / 2]} material={materials.body}>
            <boxGeometry args={[BODY_W, BODY_H, PANEL]} />
          </mesh>
          <mesh position={[0, 0, -(BODY_D / 2 - PANEL / 2)]} material={materials.body}>
            <boxGeometry args={[BODY_W, BODY_H, PANEL]} />
          </mesh>
          <mesh position={[-(BODY_W / 2 - PANEL / 2), 0, 0]} material={materials.body}>
            <boxGeometry args={[PANEL, BODY_H, BODY_D - 2 * PANEL]} />
          </mesh>
          <mesh position={[BODY_W / 2 - PANEL / 2, 0, 0]} material={materials.body}>
            <boxGeometry args={[PANEL, BODY_H, BODY_D - 2 * PANEL]} />
          </mesh>
          <mesh position={[0, -(BODY_H / 2 - PANEL / 2), 0]} material={materials.body}>
            <boxGeometry args={[BODY_W - 2 * PANEL, PANEL, BODY_D - 2 * PANEL]} />
          </mesh>
          <mesh position={[0, -0.025, -(BODY_D / 2 - PANEL) + 0.0005]} material={materials.liner}>
            <planeGeometry args={[2.3, 1.4]} />
          </mesh>

          {FRONT_STRIPS.map((strip, index) => (
            <mesh key={index} position={strip.position} material={materials.foil}>
              <boxGeometry args={strip.size} />
            </mesh>
          ))}

          <group ref={flap} position={[0, BODY_H / 2, 0.032]}>
            <mesh material={materials.body} geometry={flapGeometry} />
            <mesh position={[0, 0, -0.001]} rotation={[0, Math.PI, 0]} material={materials.liner} geometry={linerGeometry} />
            <mesh
              position={[-edgeMid.x + edgeNormal.x * inset, edgeMid.y + edgeNormal.y * inset, 0.005]}
              rotation={[0, 0, -FLAP_EDGE_ANGLE]}
              material={materials.foil}
            >
              <boxGeometry args={[FLAP_EDGE_LENGTH * 0.94, 0.02, 0.018]} />
            </mesh>
            <mesh
              position={[edgeMid.x - edgeNormal.x * inset, edgeMid.y + edgeNormal.y * inset, 0.005]}
              rotation={[0, 0, FLAP_EDGE_ANGLE]}
              material={materials.foil}
            >
              <boxGeometry args={[FLAP_EDGE_LENGTH * 0.94, 0.02, 0.018]} />
            </mesh>
            <group ref={seal} position={[0, -0.8, 0.03]}>
              <mesh rotation={[Math.PI / 2, 0, 0]} material={materials.seal}>
                <cylinderGeometry args={[0.2, 0.2, 0.04, 48]} />
              </mesh>
              <mesh position={[0, 0, 0.02]} material={materials.emboss} geometry={chevronGeometry} />
            </group>
          </group>
        </group>
      </group>

      {/* The certificate is not a child of the envelope: it starts in the pocket and then flies to its own pose. */}
      <group ref={card}>
        <Html ref={face} portal={layer as RefObject<HTMLElement>} transform distanceFactor={DISTANCE_FACTOR} pointerEvents="none">
          <div style={{ width: CERT_PX.w }}>
            <Certificate {...certificate} />
          </div>
        </Html>
      </group>
    </group>
  )
}

/**
 * The 3D envelope and certificate. Lighting is procedural: three plain lights and an Environment made of two
 * Lightformers, so nothing is downloaded. `active` stops the drawing while the gift is off screen.
 */
export function EnvelopeScene({ active, ...gift }: SceneProps & { active: boolean }) {
  return (
    <Canvas
      dpr={[1, gift.compact ? 1.5 : 2]}
      gl={{ antialias: true, alpha: true }}
      camera={{ fov: 35, position: [0, 0, 6 * WORLD], near: WORLD / 10, far: 20 * WORLD }}
      frameloop={active ? 'always' : 'never'}
      // Nothing in the scene listens for the pointer, and the canvas covers words and buttons on some pages.
      style={{ pointerEvents: 'none' }}
    >
      <ambientLight intensity={0.6} color="#FFF1DC" />
      <directionalLight position={[-3, 4, 5]} intensity={2.2} color="#FFE3B3" />
      <directionalLight position={[0, 0.5, 6]} intensity={0.8} color="#FFE3B3" />
      <directionalLight position={[3, 1, -3]} intensity={1.6} color={GOLD} />
      <Environment resolution={256} frames={1}>
        <color attach="background" args={['#2A1E10']} />
        <Lightformer form="rect" intensity={2} color="#FFDDAA" position={[-2.6, -0.9, 6.5]} scale={[0.8, 6, 1]} />
        <Lightformer form="ring" intensity={1} color={GOLD} position={[5.5, 0.5, 3]} scale={3.5} />
      </Environment>
      <Gift {...gift} />
    </Canvas>
  )
}
