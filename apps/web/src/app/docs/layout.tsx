import { DocsLayout } from 'fumadocs-ui/layouts/notebook'
import { RootProvider } from 'fumadocs-ui/provider/next'
import type { ReactNode } from 'react'
import { DocsBrand } from '@/components/docs/DocsBrand.tsx'
import { source } from '@/lib/source.ts'
import '@/components/docs/docs.css'

// "Open a gift" is a plain same-tab anchor: every page runs one script policy, and a full page load gives /open a
// fresh nonce of its own (C35, V3-C98). Fumadocs draws a link item with next/link, or in a new tab when marked external,
// so this one is a custom item. The classes are the ones Fumadocs gives its own link in the top bar and in the menu, so it looks the same.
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
            { text: 'Send a gift', url: '/send' },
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
