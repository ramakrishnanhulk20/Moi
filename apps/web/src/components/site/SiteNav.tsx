import Link from 'next/link'
import { VMark } from '@/components/gift/VMark.tsx'

/** The bar above the stage: Moi's mark, the three places a visitor may want next, and the way in for someone holding a link. */
export function SiteNav() {
  return (
    <nav className="site-nav" aria-label="Main">
      <Link className="site-brand" href="/">
        <span className="site-brand-mark">
          <VMark width={18} />
        </span>
        Moi
      </Link>
      <ul className="site-links">
        <li>
          <Link href="/send">Send</Link>
        </li>
        <li>
          <Link href="/#how">How it works</Link>
        </li>
        <li>
          <Link href="/docs">Help</Link>
        </li>
      </ul>
      <Link className="btn btn-ink" href="/open">
        Open a gift
      </Link>
    </nav>
  )
}
