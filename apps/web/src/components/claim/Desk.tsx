import type { ReactNode } from 'react'
import { VMark } from '@/components/gift/VMark.tsx'

export function Desk({ kicker, gift, children }: { kicker: string; gift: ReactNode; children: ReactNode }) {
  return (
    <section className="desk" aria-labelledby="gift-title">
      <div className="desk-copy">
        <p className="desk-kicker">
          <VMark width={14} />
          {kicker}
        </p>
        {children}
      </div>
      <div className="desk-gift">{gift}</div>
    </section>
  )
}
