import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

export const projectEnvPath = fileURLToPath(new URL('../../../../.env', import.meta.url))

/**
 * The project's .env merged under the process environment, so a variable set in the shell wins. The values
 * go straight to loadEnv and are never printed.
 */
export function readProjectEnv(): Record<string, string | undefined> {
  const fromFile = existsSync(projectEnvPath) ? parseEnv(readFileSync(projectEnvPath, 'utf8')) : {}
  return { ...fromFile, ...process.env }
}
