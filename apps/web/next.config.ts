import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'
import { createMDX } from 'fumadocs-mdx/next'
import type { NextConfig } from 'next'
import { OUTSIDE_PROXY_SOURCE } from './src/lib/sitePolicy.ts'

// The project keeps one .env at the repository root, two folders up, shared with the contract and server
// scripts. Next reads .env files from its own folder only, and its loader ignores a second folder once it has
// read the first, so the root file is read here. A variable the shell or the platform already set wins. On
// Vercel there is no file and the settings come from the project's environment.
const rootEnv = path.join(import.meta.dirname, '../../.env')
if (existsSync(rootEnv)) {
  for (const [name, value] of Object.entries(parseEnv(readFileSync(rootEnv, 'utf8')))) {
    if (value !== undefined) process.env[name] ??= value
  }
}

const config: NextConfig = {
  // A verification build must never write into the folder the dev server is using.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  transpilePackages: ['@moi/base', '@moi/bnb', '@moi/escrow'],
  // Privy's sign-in carries code for chains Moi does not use, behind optional packages that are not installed.
  // The bundler still has to find something for each import, so each one resolves to a file with nothing in it.
  turbopack: {
    resolveAlias: {
      '@solana/kit': './absent.cjs',
      '@solana-program/system': './absent.cjs',
      '@solana-program/token': './absent.cjs',
      '@solana-program/memo': './absent.cjs',
      '@farcaster/mini-app-solana': './absent.cjs',
    },
  },
  poweredByHeader: false,
  // Types are checked by `npm run typecheck` on the project's own TypeScript, the same one chains/base/core uses.
  typescript: { ignoreBuildErrors: true },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // C35: a gift page never tells another site where the visitor came from, and cannot be framed.
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
      {
        // Every page gets the proxy's full policy, which holds frame-ancestors 'none' already. A second policy on
        // the same response would apply too, so this one goes only where the proxy never runs.
        source: OUTSIDE_PROXY_SOURCE,
        headers: [{ key: 'Content-Security-Policy', value: "frame-ancestors 'none'" }],
      },
    ]
  },
}

export default createMDX()(config)
