import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The four --fluux-edge-* values in apps/fluux/src/index.css are the only owner of the system-bar
// insets. Android System WebView can omit a bar from env(), so each edge there is the larger of
// env(safe-area-inset-*) and the --android-*-inset-* value KeyboardInsetsPlugin.kt publishes. A screen
// that reads either source itself decides the same edge a second time.
const DEFINITION_FILE = 'apps/fluux/src/index.css'
const START = '/* edge-definition:start */'
const END = '/* edge-definition:end */'
// CSS function names are case-insensitive and may break across lines, so the file is read whole.
const RAW_INSET = /env\(\s*safe-area-inset|--android-[a-z-]*inset-/gi
const SHIPPED = /\.(css|html|[cm]?[jt]sx?)$/
// src-tauri/src holds the scripts the native shell injects into the WebView, so they ship; the rest of
// src-tauri is native code, vendored crates and Android sources, which publish the values and never read them.
const SKIPPED = /(^|\/)(node_modules|dist|scripts)\/|(^|\/)src-tauri\/(?!src\/[^/]+$)/

/** Violations as "file:line: text" for each raw read outside the definition region. */
export function findRawInsetReads(files) {
  const violations = []
  for (const [file, text] of Object.entries(files)) {
    let scanned = text
    if (file === DEFINITION_FILE) {
      const start = text.indexOf(START)
      const end = text.indexOf(END)
      if (start === -1 || end < start) {
        violations.push(`${file}: edge definition is not delimited by ${START} and ${END}`)
        continue
      }
      // Blank the region but keep its newlines, so later line numbers stay true.
      scanned = text.slice(0, start) + text.slice(start, end + END.length).replace(/[^\n]/g, ' ') + text.slice(end + END.length)
    }
    const lines = scanned.split('\n')
    // A CSS comment may sit between the function name and its argument; blank it, keeping its newlines.
    scanned = scanned.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '))
    const reported = new Set()
    for (const match of scanned.matchAll(RAW_INSET)) {
      const line = scanned.slice(0, match.index).split('\n').length
      if (reported.has(line)) continue
      reported.add(line)
      violations.push(`${file}:${line}: ${lines[line - 1].trim()}`)
    }
  }
  return violations
}

/** The app's shipped sources under `root`, as relative path -> text. */
export function readShippedSources(root) {
  const files = {}
  for (const path of readdirSync(`${root}/apps/fluux`, { recursive: true })) {
    const relative = `apps/fluux/${path}`.replaceAll('\\', '/')
    if (!SHIPPED.test(relative) || SKIPPED.test(relative) || /\.test\./.test(relative)) continue
    try { files[relative] = readFileSync(`${root}/${relative}`, 'utf8') } catch { /* a directory named like a file */ }
  }
  return files
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = findRawInsetReads(readShippedSources(process.argv[2] ?? '.'))
  for (const violation of violations) console.error(`${violation}: read --fluux-edge-top/right/bottom/left instead.`)
  if (violations.length) process.exitCode = 1
}
