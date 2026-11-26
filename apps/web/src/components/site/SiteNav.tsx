/* eslint-disable @next/next/no-html-link-for-pages -- Plain anchors on purpose: this bar sits on the gift pages, and a link handled inside the app keeps the old page's script policy (C35). A full page load gives each page its own. */
import { VMark } from '@/components/gift/VMark.tsx'

/** The bar above the stage: Moi's mark, the three places a visitor may want next, and the way in for someone holding a link. */
export function SiteNav() {
  return (
    <nav className="site-nav" aria-label="Main">
      <a className="site-brand" href="/">
        <span className="site-brand-mark">
          <VMark width={18} />
        </span>
        Moi
      </a>
      <ul className="site-links">
        <li>
          <a href="/send">Send</a>
        </li>
        <li>
          <a href="/#how">How it works</a>
        </li>
        <li>
          <a href="/docs">Help</a>
        </li>
      </ul>
      <a className="btn btn-ink" href="/open">
        Open a gift
      </a>
    </nav>
  )
}
