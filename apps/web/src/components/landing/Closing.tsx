import Link from 'next/link'
import { VMark } from '@/components/gift/VMark.tsx'

/** The last word before the footer: one sentence and the way in. */
export function Closing() {
  return (
    <section className="closing" aria-labelledby="closing-title">
      <h2 className="closing-title" id="closing-title">
        Someone you know has never owned a stock.
      </h2>
      <div className="closing-actions">
        <Link className="btn btn-dark" href="/send">
          Send them one
          <svg className="btn-arrow" viewBox="0 0 16 12" width="16" height="12" fill="none" aria-hidden="true" focusable="false">
            <path d="M1 6h13M9.5 1.5 14 6l-4.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Link>
        <Link className="btn btn-dark-line" href="/open">
          I have a link
        </Link>
      </div>
    </section>
  )
}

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
                <a href="#how">How it works</a>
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
                <a href="#questions">Questions</a>
              </li>
              <li>
                <a href="#safe">Safety</a>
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
