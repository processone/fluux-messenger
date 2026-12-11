#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { supportedLanguages } from '../apps/fluux/src/i18n/languages.ts'

const require = createRequire(new URL('../apps/fluux/package.json', import.meta.url))
const catalog = require('@emoji-mart/data')
const cldrLocale = { nb: 'no', 'zh-CN': 'zh' }
const dir = new URL('../apps/fluux/src/emoji-search/packs/', import.meta.url)
const notices = new URL('../apps/fluux/public/emoji-search-notices.txt', import.meta.url)
const inputs = [
  ['cldr-annotations-full', 'annotations', 'ce415a4898da7a4ca755437de2593863c05045fc6b1649d8da5ee05fa3bdc33b'],
  ['cldr-annotations-derived-full', 'annotationsDerived', 'e83ab0348ec09f4b5bb27f658b9c424c9c8fbf512484b728903515b9f01c3c28'],
]
const [source, flag, ...rest] = process.argv.slice(2)
if (!source || (flag && flag !== '--check') || rest.length) {
  throw new Error('Usage: node scripts/generate-emoji-search.mjs <CLDR archive directory> [--check]')
}
const check = flag === '--check'
const archives = inputs.map(([name, subtree, digest]) => {
  const path = join(source, `${name}-49.0.0.tgz`)
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex')
  if (actual !== digest) throw new Error(`Unexpected SHA-256 for ${path}`)
  return { path, subtree }
})

function read(path, entry) {
  return execFileSync('tar', ['-xOzf', path, `package/${entry}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
}

function write(path, content) {
  if (check) {
    if (readFileSync(path, 'utf8') !== content) throw new Error(`Regenerate ${path.pathname}`)
  } else {
    writeFileSync(path, content)
  }
}

const stripPresentation = (emoji) => emoji.replace(/[\uFE0E\uFE0F]/gu, '')
const locales = supportedLanguages.filter(locale => locale !== 'en')
const names = new Set(locales.map(locale => `emoji-search-${locale}.json`))
if (!check) mkdirSync(dir, { recursive: true })
for (const name of readdirSync(dir)) {
  if (name.endsWith('.json') && !names.has(name)) throw new Error(`Remove obsolete pack ${name}`)
}

let bytes = 0
let gzipped = 0
for (const locale of locales) {
  const sourceLocale = cldrLocale[locale] ?? locale
  const dictionaries = archives.map(({ path, subtree }) => {
    const parsed = JSON.parse(read(path, `${subtree}/${sourceLocale}/annotations.json`))
    const terms = parsed[subtree].annotations
    return { terms, bySequence: new Map(Object.entries(terms).map(([emoji, term]) => [stripPresentation(emoji), term])) }
  })
  const entries = Object.create(null)
  for (const [id, emoji] of Object.entries(catalog.emojis)) {
    const glyph = emoji.skins[0].native
    const matches = dictionaries.map(({ terms, bySequence }) => terms[glyph] ?? bySequence.get(stripPresentation(glyph)))
    const name = matches.find(term => term?.tts?.[0])?.tts[0] ?? ''
    const keywords = [...new Set(matches.flatMap(term => term?.default ?? []))].filter(term => term !== name)
    if (name || keywords.length) entries[id] = [name, ...keywords]
  }
  const pack = `${JSON.stringify({ locale, entries })}\n`
  const size = Buffer.byteLength(pack)
  const compressed = gzipSync(pack).length
  bytes += size
  gzipped += compressed
  write(new URL(`emoji-search-${locale}.json`, dir), pack)
  console.log(`${locale} (${sourceLocale}): ${Object.keys(entries).length}/${Object.keys(catalog.emojis).length} entries; ${size} bytes, ${compressed} gzipped`)
}

const noticesText = `Emoji picker search annotations: Unicode CLDR 49.0.0\nhttps://github.com/unicode-org/cldr-json/tree/49.0.0\n\n${read(archives[0].path, 'LICENSE').trimEnd()}\n\nEmoji picker label data: @emoji-mart/data\nhttps://github.com/missive/emoji-mart\n\n${readFileSync(require.resolve('@emoji-mart/data/LICENSE'), 'utf8').trimEnd()}\n`
write(notices, noticesText)
console.log(`${locales.length} packs: ${bytes} bytes, ${gzipped} separately gzipped`)
