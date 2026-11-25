// Searches a finished build for any copy of the project's settings. A bundler that meets a relative path to
// the .env beside import.meta.url treats the file as something the code needs and copies it, keys included,
// into the build. That happened once here, on a developer's machine, and was caught by reading the output.
// This reads the output every time.
//   npm run check:build -w apps/web -- [build folder]     (default: .next-check)
// It looks for files named like the settings file, and for lines that set a name from .env.example to a value.
// It prints file paths and setting names only, never a value. Exit code 1 when it finds anything.
// Not covered: a secret written into the build some other way, for example inside a script's own text.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const folder = process.argv[2] ?? '.next-check'
const root = fileURLToPath(new URL('../', import.meta.url))
const build = join(root, folder)
if (!existsSync(build)) {
  console.error(`No build at ${folder}. Build first: NEXT_DIST_DIR=${folder} npx next build`)
  process.exit(1)
}

// Every setting the project names, from the template that lists them all. Public ones are meant to be seen.
const example = readFileSync(join(root, '..', '..', '.env.example'), 'utf8')
const names = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]).filter((name) => !name.startsWith('NEXT_PUBLIC_'))
const settingLine = new RegExp(`^(?:export\\s+)?(${names.join('|')})=\\S`, 'm')
const MAX_BYTES = 8 * 1024 * 1024

const found = []
let read = 0
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'cache') walk(path)
      continue
    }
    if (/^\.env(\.|$)/.test(entry.name)) found.push(`${path}: a file named like the settings file`)
    if (statSync(path).size > MAX_BYTES) continue
    read += 1
    const match = settingLine.exec(readFileSync(path, 'utf8'))
    if (match !== null) found.push(`${path}: a line that sets ${match[1]}`)
  }
}
walk(build)

if (found.length > 0) {
  console.error(`${found.length} sign(s) of the settings file in ${folder}:`)
  for (const line of found) console.error(`  ${line}`)
  console.error('Delete this build folder now. It may hold keys.')
  process.exit(1)
}
console.log(`${folder}: ${read} files read, ${names.length} setting names looked for, no copy of the settings found`)
