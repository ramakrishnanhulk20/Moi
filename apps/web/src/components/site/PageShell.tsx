import type { ReactNode } from 'react'
import { SiteFooter } from './SiteFooter.tsx'
import { SiteNav } from './SiteNav.tsx'
import './site.css'

/** The frame every page sits in: the bar on top, the page's own content, the footer. */
export function PageShell({ children }: { children: ReactNode }) {
  return (
    <div className="page">
      <SiteNav />
      <main>{children}</main>
      <SiteFooter />
    </div>
  )
}
