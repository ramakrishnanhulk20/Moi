/* eslint-disable @next/next/no-html-link-for-pages -- Plain anchors on purpose: this bar sits on the gift pages, and a link handled inside the app keeps the old page's script policy (C35). A full page load gives each page its own. */
import { VMark } from '@/components/gift/VMark.tsx'

/**
 * The bar above the stage: Moi's mark, the places a visitor may want next, and the way in for someone holding a link.
 * On a phone the links fold into a Menu. It is a details element, so it opens with no script at all.
 */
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
      <details className="site-menu">
        <summary className="site-menu-button">Menu</summary>
        <ul className="site-menu-list">
          <li>
            <a href="/send">Send</a>
          </li>
          <li>
            <a href="/#how">How it works</a>
          </li>
          <li>
            <a href="/docs">Help</a>
          </li>
          <li>
            <a href="/sent">Your gifts</a>
          </li>
        </ul>
      </details>
      <a className="btn btn-ink" href="/open">
        Open a gift
      </a>
    </nav>
  )
}
