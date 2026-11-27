import { VMark } from '@/components/gift/VMark.tsx'

/** The docs nav title: the same dark tile and wordmark as the site's own top bar. */
export function DocsBrand() {
  return (
    <span className="docs-brand" aria-label="Moi, home" role="img">
      <span className="docs-brand-mark">
        <VMark width={18} />
      </span>
      <span className="docs-wordmark">Moi</span>
    </span>
  )
}
