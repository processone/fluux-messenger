import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { findRawInsetReads } from './check-safe-area-edges.mjs'

// Intent: a screen or overlay may only read the four --fluux-edge-* values (FLM-2369, screen-edge owner).
const definition = `/* edge-definition:start */
:root {
  --fluux-edge-bottom: max(env(safe-area-inset-bottom, 0px), var(--android-navigation-inset-bottom, 0px));
}
/* edge-definition:end */
`

test('accepts the definition and surfaces that read the edge values', () => {
  assert.deepEqual(findRawInsetReads({
    'apps/fluux/src/index.css': `${definition}.bottom-nav { padding-bottom: var(--fluux-edge-bottom); }\n`,
    'apps/fluux/src/components/ui/TouchMenu.tsx': "paddingBottom: 'max(12px, var(--fluux-edge-bottom))',\n",
  }), [])
})

test('refuses the restated Android merge, env-only and env-fallback reads outside the definition', () => {
  assert.deepEqual(findRawInsetReads({
    'apps/fluux/src/index.css': `${definition}.viewer { padding-bottom: max(env(safe-area-inset-bottom, 0px), var(--android-navigation-inset-bottom, 0px)); }
.pb-safe { padding-bottom: calc(1rem + var(--bottom-safe-area, env(safe-area-inset-bottom))); }
`,
    'apps/fluux/src/components/ui/TouchMenu.tsx': "paddingBottom: 'max(12px, env(safe-area-inset-bottom))',\n",
    'apps/fluux/src/utils/messageStyles.tsx': 'pb-[env(safe-area-inset-bottom)]\n',
  }).map(violation => violation.split(': ')[0]), [
    'apps/fluux/src/index.css:6',
    'apps/fluux/src/index.css:7',
    'apps/fluux/src/components/ui/TouchMenu.tsx:1',
    'apps/fluux/src/utils/messageStyles.tsx:1',
  ])
})

test('refuses a definition region that is never closed', () => {
  assert.equal(findRawInsetReads({ 'apps/fluux/src/index.css': '/* edge-definition:start */\n:root {}\n' }).length, 1)
})

test('the repository passes its own check', () => {
  const css = readFileSync(new URL('../apps/fluux/src/index.css', import.meta.url), 'utf8')
  assert.deepEqual(findRawInsetReads({ 'apps/fluux/src/index.css': css }), [])
})
