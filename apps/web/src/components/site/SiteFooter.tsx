/* eslint-disable @next/next/no-html-link-for-pages -- Plain anchors on purpose, as in SiteNav: every page runs one script policy, and a full page load gives each page a fresh nonce and its own header, report only on /send and /sent (C35, V3-C98). */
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
                <a href="/send">Send a stock</a>
              </li>
              <li>
                <a href="/open">Open a gift</a>
              </li>
              <li>
                <a href="/sent">Your gifts</a>
              </li>
              <li>
                <a href="/#how">How it works</a>
              </li>
            </ul>
          </div>
          <div>
            <p className="site-footer-heading">Help</p>
            <ul>
              <li>
                <a href="/docs">Docs</a>
              </li>
              <li>
                <a href="/#questions">Questions</a>
              </li>
              <li>
                <a href="/#safe">Safety</a>
              </li>
              <li>
                <a href="/break">Try to break it</a>
              </li>
              <li>
                <a href="/docs/terms">Terms</a>
              </li>
              <li>
                <a href="/docs/privacy">Privacy</a>
              </li>
            </ul>
          </div>
          <div>
            <p className="site-footer-heading">Follow</p>
            <ul>
              <li>
                <a href="https://x.com/moi_gift" target="_blank" rel="noreferrer">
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
