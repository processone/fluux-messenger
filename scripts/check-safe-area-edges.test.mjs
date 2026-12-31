import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { findRawInsetReads } from './check-safe-area-edges.mjs'

// Intent: a screen or overlay may only read the four --fluux-edge-* values (FLM-2369, screen-edge owner).
const definition = `/* edge-definition:start */
:root {
  --fluux-edge-bottom: max(env(safe-area-inset-bottom, 0px), var(--android-navigation-inset-bottom, 0px));
}
/* edge-definition:end */
`
const css = (body) => ({ 'apps/fluux/src/index.css': `${definition}${body}` })

test('accepts the definition and surfaces that read the edge values', () => {
  assert.deepEqual(findRawInsetReads({
    ...css('.bottom-nav { padding-bottom: var(--fluux-edge-bottom); }\n'),
    'apps/fluux/src/components/ui/TouchMenu.tsx': "paddingBottom: 'max(12px, var(--fluux-edge-bottom))',\n",
  }), [])
})

test('reports the restated Android merge, env-only and env-fallback reads with their lines', () => {
  assert.deepEqual(findRawInsetReads({
    ...css(`.viewer { padding-bottom: max(env(safe-area-inset-bottom, 0px), var(--android-navigation-inset-bottom, 0px)); }
.pb-safe { padding-bottom: calc(1rem + var(--bottom-safe-area, env(safe-area-inset-bottom))); }
`),
    'apps/fluux/src/components/ui/TouchMenu.tsx': "paddingBottom: 'max(12px, env(safe-area-inset-bottom))',\n",
    'apps/fluux/src/utils/messageStyles.tsx': 'pb-[env(safe-area-inset-bottom)]\n',
  }).map(violation => violation.split(': ')[0]), [
    'apps/fluux/src/index.css:6',
    'apps/fluux/src/index.css:7',
    'apps/fluux/src/components/ui/TouchMenu.tsx:1',
    'apps/fluux/src/utils/messageStyles.tsx:1',
  ])
})

test('reports a standalone Android variable read, a multiline env() and an uppercase env()', () => {
  assert.deepEqual(findRawInsetReads({
    ...css('.a { top: var(--android-system-bars-inset-top, 0px); }\n.b { padding-top: env(\n    safe-area-inset-top\n  ); }\n.c { padding-top: ENV( SAFE-AREA-INSET-TOP ); }\n'),
    'apps/fluux/src/hooks/probe.js': "style.paddingLeft = 'env(safe-area-inset-left)'\n",
  }).map(violation => violation.split(': ')[0]), [
    'apps/fluux/src/index.css:6',
    'apps/fluux/src/index.css:7',
    'apps/fluux/src/index.css:10',
    'apps/fluux/src/hooks/probe.js:1',
  ])
})

test('reports an env() with a comment between its name and argument', () => {
  assert.deepEqual(findRawInsetReads(css('.a { padding-top: env(/* status bar */ safe-area-inset-top); }\n')).map(violation => violation.split(': ')[0]), [
    'apps/fluux/src/index.css:6',
  ])
})

test('refuses a definition region that is missing or never closed', () => {
  assert.equal(findRawInsetReads({ 'apps/fluux/src/index.css': '/* edge-definition:start */\n:root {}\n' }).length, 1)
  assert.equal(findRawInsetReads({ 'apps/fluux/src/index.css': ':root { --a: env(safe-area-inset-top); }\n' }).length, 1)
})

test('the command exits non-zero on a raw read and zero on a clean tree', () => {
  const script = fileURLToPath(new URL('./check-safe-area-edges.mjs', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'edges-'))
  mkdirSync(join(root, 'apps/fluux/src/components'), { recursive: true })
  writeFileSync(join(root, DEFINITION_PATH), definition)
  const clean = spawnSync('node', [script, root], { encoding: 'utf8' })
  assert.equal(clean.status, 0, clean.stderr)
  writeFileSync(join(root, 'apps/fluux/src/components/Sheet.tsx'), "padding: 'env(safe-area-inset-bottom)'\n")
  const dirty = spawnSync('node', [script, root], { encoding: 'utf8' })
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /apps\/fluux\/src\/components\/Sheet\.tsx:1:/)
  rmSync(join(root, 'apps/fluux/src/components/Sheet.tsx'))
  // The shell injects src-tauri/src scripts into the WebView, so they read like any screen; native
  // publishers and vendored crates never do.
  mkdirSync(join(root, 'apps/fluux/src-tauri/src'), { recursive: true })
  mkdirSync(join(root, 'apps/fluux/src-tauri/vendor/wry'), { recursive: true })
  writeFileSync(join(root, 'apps/fluux/src-tauri/vendor/wry/script.js'), "el.style.top = 'env(safe-area-inset-top)'\n")
  writeFileSync(join(root, 'apps/fluux/src-tauri/src/Plugin.kt'), 'setProperty("--android-system-bars-inset-top", px)\n')
  assert.equal(spawnSync('node', [script, root], { encoding: 'utf8' }).status, 0)
  writeFileSync(join(root, 'apps/fluux/src-tauri/src/communication-init.js'), "el.style.top = 'env(safe-area-inset-top)'\n")
  const injected = spawnSync('node', [script, root], { encoding: 'utf8' })
  assert.equal(injected.status, 1)
  assert.match(injected.stderr, /apps\/fluux\/src-tauri\/src\/communication-init\.js:1:/)
})

const DEFINITION_PATH = 'apps/fluux/src/index.css'
