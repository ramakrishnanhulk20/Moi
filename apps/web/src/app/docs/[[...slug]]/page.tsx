import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { DocsBody, DocsDescription, DocsPage, DocsTitle, PageFooter } from 'fumadocs-ui/layouts/notebook/page'
import { EditLink } from '@/components/docs/EditLink.tsx'
import { getMDXComponents } from '@/components/docs/mdx-components.tsx'
import { source } from '@/lib/source.ts'

type DocsParams = { params: Promise<{ slug?: string[] }> }

export default async function Page({ params }: DocsParams) {
  const { slug } = await params
  const page = source.getPage(slug)
  if (!page) notFound()
  const Body = page.data.body

  return (
    <DocsPage
      toc={page.data.toc}
      footer={{
        component: (
          <>
            <PageFooter />
            <EditLink path={page.path} />
          </>
        ),
      }}
    >
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <Body components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  )
}

export function generateStaticParams() {
  return source.generateParams()
}

export async function generateMetadata({ params }: DocsParams): Promise<Metadata> {
  const { slug } = await params
  const page = source.getPage(slug)
  if (!page) notFound()
  return { title: page.data.title, description: page.data.description }
}
