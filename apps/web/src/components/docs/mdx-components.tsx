import defaultMdxComponents from 'fumadocs-ui/mdx'
import type { MDXComponents } from 'mdx/types'
import type { ComponentProps } from 'react'
import { Mermaid } from './Mermaid.tsx'

// Every page runs one script policy (proxy.ts), and a fresh page load gives the gift pages and /open a nonce of their own.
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
