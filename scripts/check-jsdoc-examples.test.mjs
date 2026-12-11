import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractExamples } from './check-jsdoc-examples.mjs'

const doc = (body) => `/**\n${body}\n */\nexport const x = 1\n`

test('extracts a fenced typescript block from a doc comment', () => {
  const blocks = extractExamples(doc(' * ```typescript\n * const a = 1\n * ```'))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].language, 'typescript')
  assert.equal(blocks[0].code, 'const a = 1')
  assert.equal(blocks[0].fragment, false)
})

test('reports the line of the opening fence, so a failure points at the source', () => {
  const source = `const before = 1\n\n${doc(' * ```ts\n * const a = 1\n * ```')}`
  const blocks = extractExamples(source)
  assert.equal(blocks.length, 1)
  // Line 3 is `/**`, line 4 is the fence.
  assert.equal(blocks[0].line, 4)
})

test('ignores fences in languages that are not TypeScript', () => {
  const blocks = extractExamples(doc(' * ```bash\n * npm install\n * ```\n * ```xml\n * <iq/>\n * ```'))
  assert.deepEqual(blocks, [])
})

test('marks a block as a fragment when the fence says so', () => {
  const blocks = extractExamples(doc(' * ```tsx fragment\n * <App />\n * ```'))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].fragment, true)
})

test('an unknown modifier does not silently exempt a block', () => {
  const blocks = extractExamples(doc(' * ```tsx skipme\n * <App />\n * ```'))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].fragment, false)
})

test('keeps blank lines inside a block, so reported line numbers stay true', () => {
  const blocks = extractExamples(doc(' * ```ts\n * const a = 1\n *\n * const b = 2\n * ```'))
  assert.equal(blocks[0].code, 'const a = 1\n\nconst b = 2')
})

test('reads every block in a comment that carries several', () => {
  const blocks = extractExamples(
    doc(' * ```ts\n * const a = 1\n * ```\n * @example\n * ```ts\n * const b = 2\n * ```'),
  )
  assert.deepEqual(
    blocks.map((b) => b.code),
    ['const a = 1', 'const b = 2'],
  )
})

test('leaves ordinary comments alone', () => {
  const blocks = extractExamples('// ```ts\n// const a = 1\n// ```\nexport const x = 1\n')
  assert.deepEqual(blocks, [])
})

test('the CLI does not silently skip SDK examples in a checkout path with spaces', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fluux examples '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cli = 'scripts/check-jsdoc-examples.mjs'
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'packages/fluux-sdk'), { recursive: true })
  copyFileSync(new URL('./check-jsdoc-examples.mjs', import.meta.url), join(root, cli))
  symlinkSync(
    fileURLToPath(new URL('../packages/fluux-sdk/src', import.meta.url)),
    join(root, 'packages/fluux-sdk/src'),
    'junction',
  )

  // List mode shares the compiler's entry point without running TypeScript twice.
  const output = execFileSync(process.execPath, [cli, '--list'], { cwd: root, encoding: 'utf8' })
  assert.match(output, /\n[1-9]\d* example\(s\)\s*$/)
})
