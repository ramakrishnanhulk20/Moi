import { DocsLayout } from 'fumadocs-ui/layouts/notebook'
import { RootProvider } from 'fumadocs-ui/provider/next'
import type { ReactNode } from 'react'
import { DocsBrand } from '@/components/docs/DocsBrand.tsx'
import { source } from '@/lib/source.ts'
import '@/components/docs/docs.css'

// "Send a gift" and "Open a gift" are plain same-tab anchors (V3-C98). /send's policy only reports while wallets are
// watched, and only a full page load gives it that policy instead of the docs' enforced one; a full page load also
// gives /open a fresh nonce of its own (C35). Fumadocs draws a link item with next/link, or in a new tab when marked
// external, so these are custom items. The classes are the ones Fumadocs gives its own link in the top bar and in the menu, so they look the same.
const BAR_LINK = 'text-sm text-fd-muted-foreground transition-colors hover:text-fd-accent-foreground data-[active=true]:text-fd-primary'
const MENU_LINK =
  'relative flex flex-row items-center gap-2 rounded-lg p-2 text-start text-fd-muted-foreground wrap-anywhere transition-colors hover:bg-fd-accent/50 hover:text-fd-accent-foreground/80 hover:transition-none data-[active=true]:bg-fd-primary/10 data-[active=true]:text-fd-primary data-[active=true]:hover:transition-colors'

export default function DocsRootLayout({ children }: { children: ReactNode }) {
  return (
    <div className="moi-docs">
      <RootProvider theme={{ enabled: false }} search={{ options: { api: '/docs-search' } }}>
        <DocsLayout
          tree={source.getPageTree()}
          nav={{ title: <DocsBrand />, url: '/', mode: 'top' }}
          links={[
            {
              type: 'custom',
              on: 'nav',
              children: (
                <a className={BAR_LINK} href="/send" data-active="false">
                  Send a gift
                </a>
              ),
            },
            {
              type: 'custom',
              on: 'menu',
              children: (
                <a className={MENU_LINK} href="/send" data-active="false">
                  Send a gift
                </a>
              ),
            },
            {
              type: 'custom',
              on: 'nav',
              children: (
                <a className={BAR_LINK} href="/open" data-active="false">
                  Open a gift
                </a>
              ),
            },
            {
              type: 'custom',
              on: 'menu',
              children: (
                <a className={MENU_LINK} href="/open" data-active="false">
                  Open a gift
                </a>
              ),
            },
            { text: 'Proof', url: '/proof' },
            { text: 'GitHub', url: 'https://github.com/ramakrishnanhulk20/Moi', external: true },
          ]}
          themeSwitch={{ enabled: false }}
        >
          {children}
        </DocsLayout>
      </RootProvider>
    </div>
  )
}
