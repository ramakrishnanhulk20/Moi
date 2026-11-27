import { createFromSource } from 'fumadocs-core/search/server'
import { source } from '@/lib/source.ts'

// Lives outside /api because /api/[...path] belongs to the BNB server.
export const { GET } = createFromSource(source)
