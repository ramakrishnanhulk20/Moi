import Link from 'next/link'
import { VMark } from '@/components/gift/VMark.tsx'

/** The foot of every page: where things are, and the plain words the product owes a visitor. */
export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-top">
        <div className="site-footer-brand">
          <span className="site-brand-mark">
            <VMark width={18} />
          </span>
          <p>Stock gifts, sent as a link.</p>
        </div>
        <nav className="site-footer-links" aria-label="Footer">
          <div>
            <p className="site-footer-heading">Product</p>
            <ul>
              <li>
                <Link href="/send">Send a stock</Link>
              </li>
              <li>
                <Link href="/open">Open a gift</Link>
              </li>
              <li>
                <Link href="/sent">Your gifts</Link>
              </li>
              <li>
                <Link href="/#how">How it works</Link>
              </li>
            </ul>
          </div>
          <div>
            <p className="site-footer-heading">Help</p>
            <ul>
              <li>
                <Link href="/docs">Docs</Link>
              </li>
              <li>
                <Link href="/#questions">Questions</Link>
              </li>
              <li>
                <Link href="/#safe">Safety</Link>
              </li>
            </ul>
          </div>
          <div>
            <p className="site-footer-heading">Follow</p>
            <ul>
              <li>
                <a href="https://x.com/ram_krish2000" target="_blank" rel="noreferrer">
                  X
                </a>
              </li>
              <li>
                <a href="https://github.com/ramakrishnanhulk20/Moi" target="_blank" rel="noreferrer">
                  GitHub
                </a>
              </li>
            </ul>
          </div>
        </nav>
      </div>
      <p className="site-footer-small">
        Moi is not investment advice. Gifts are not available to US persons or in restricted regions. Stock tokens
        are issued by third parties, not by Moi.
      </p>
    </footer>
  )
}
