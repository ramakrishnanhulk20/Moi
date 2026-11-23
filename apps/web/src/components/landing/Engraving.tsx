const fixed = (value: number) => value.toFixed(1)

// One closed curve whose radius swells and shrinks as it goes round. Several of them, each started a little
// further round, weave into the rosette a banknote engraver would cut.
function wavyRing(radius: number, depth: number, lobes: number, turn: number): string {
  const steps = 288
  let path = ''
  for (let step = 0; step <= steps; step += 1) {
    const angle = (step / steps) * Math.PI * 2
    const r = radius + depth * Math.sin(lobes * angle + turn)
    path += `${step === 0 ? 'M' : 'L'}${fixed(r * Math.cos(angle))} ${fixed(r * Math.sin(angle))}`
  }
  return `${path}Z`
}

const OUTER: readonly string[] = [0, 1, 2, 3, 4, 5].map((index) => wavyRing(300, 58, 14, (index * Math.PI) / 3))
const INNER: readonly string[] = [0, 1, 2, 3].map((index) => wavyRing(172, 34, 10, (index * Math.PI) / 2))

/** The engraved rosette behind the gift: the same line work as the certificate's border, drawn large and faint. */
export function Engraving() {
  return (
    <svg className="stage-engraving" viewBox="-380 -380 760 760" aria-hidden="true" focusable="false">
      <g className="stage-engraving-outer">
        {OUTER.map((d, index) => (
          <path key={index} d={d} vectorEffect="non-scaling-stroke" />
        ))}
      </g>
      <g className="stage-engraving-inner">
        {INNER.map((d, index) => (
          <path key={index} d={d} vectorEffect="non-scaling-stroke" />
        ))}
      </g>
    </svg>
  )
}
