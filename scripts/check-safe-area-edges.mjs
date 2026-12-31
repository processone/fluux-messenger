import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The four --fluux-edge-* values in apps/fluux/src/index.css are the only owner of the system-bar
// insets. Android System WebView can omit a bar from env(), so each edge there is the larger of
// env(safe-area-inset-*) and the --android-*-inset-* value KeyboardInsetsPlugin.kt publishes. A screen
// that reads either source itself decides the same edge a second time.
const DEFINITION_FILE = 'apps/fluux/src/index.css'
const START = '/* edge-definition:start */'
const END = '/* edge-definition:end */'
const RAW_INSET = /env\(\s*safe-area-inset|--android-[a-z-]*inset-/

/** Violations as "file:line: text" for each raw read outside the definition region. */
export function findRawInsetReads(files) {
  const violations = []
  for (const [file, text] of Object.entries(files)) {
    let inDefinition = false
    text.split('\n').forEach((line, index) => {
      if (file === DEFINITION_FILE) {
        if (line.includes(START)) inDefinition = true
        if (inDefinition) {
          if (line.includes(END)) inDefinition = false
          return
        }
      }
      if (RAW_INSET.test(line)) violations.push(`${file}:${index + 1}: ${line.trim()}`)
    })
    if (file === DEFINITION_FILE && inDefinition) violations.push(`${file}: edge definition is not closed by ${END}`)
  }
  return violations
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = readdirSync('apps/fluux', { recursive: true })
    .map(path => `apps/fluux/${path}`)
    .filter(path => /\.(css|tsx?|html)$/.test(path) && !/(^|\/)(node_modules|dist|src-tauri)\//.test(path) && !/\.test\./.test(path))
  const violations = findRawInsetReads(Object.fromEntries(paths.map(path => [path, readFileSync(path, 'utf8')])))
  for (const violation of violations) console.error(`${violation}: read --fluux-edge-top/right/bottom/left instead.`)
  if (violations.length) process.exitCode = 1
}
