import defaultMdxComponents from 'fumadocs-ui/mdx'
import type { MDXComponents } from 'mdx/types'
import type { ComponentProps } from 'react'
import { Mermaid } from './Mermaid.tsx'

// The gift pages and /open run under their own script policy (proxy.ts), which only a fresh page load brings.
// Fumadocs draws page links as in-app links, so a link to one of them is drawn as a plain anchor instead.
const LOCKED_PAGE = /^\/(open(?:[?#]|$)|g\/)/

function DocsLink(props: ComponentProps<'a'>) {
  const href = props.href ?? ''
  if (LOCKED_PAGE.test(href)) return <a {...props} />
  const Link = defaultMdxComponents.a
  return Link === undefined ? <a {...props} /> : <Link {...props} />
}

export function getMDXComponents(): MDXComponents {
  return { ...defaultMdxComponents, a: DocsLink, Mermaid }
}
