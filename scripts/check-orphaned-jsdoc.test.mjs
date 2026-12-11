import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { findOrphanedDocComments } from './check-orphaned-jsdoc.mjs'

test('flags a @param comment followed by another doc comment', () => {
  const source = [
    '  /**',
    '   * Set the subject.',
    '   * @param roomJid - The room',
    '   */',
    '  /**',
    '   * Something else entirely.',
    '   */',
    '  async somethingElse() {}',
  ].join('\n')

  const found = findOrphanedDocComments(source)
  assert.equal(found.length, 1)
  assert.equal(found[0].line, 1)
  assert.equal(found[0].summary, 'Set the subject.')
})

test('flags @returns as well, since it also documents a callable', () => {
  const source = ['/**', ' * Reads a thing.', ' * @returns the thing', ' */', '/** Next. */', 'const x = 1'].join('\n')
  assert.equal(findOrphanedDocComments(source).length, 1)
})

test('leaves a @param comment alone when a declaration follows it', () => {
  const source = ['  /**', '   * Set the subject.', '   * @param roomJid - The room', '   */', '  async setSubject() {}'].join('\n')
  assert.deepEqual(findOrphanedDocComments(source), [])
})

test('leaves adjacent comments alone when the first documents no callable', () => {
  // A module description followed by a constant's: the common legitimate shape.
  const source = [
    '/**',
    ' * Multi-User Chat module.',
    ' * @category Core',
    ' */',
    '/** Default timeout. */',
    'const JOIN_TIMEOUT_MS = 30000',
  ].join('\n')
  assert.deepEqual(findOrphanedDocComments(source), [])
})

test('leaves a blank line between comments alone', () => {
  // Separated blocks read as two independent comments, not a stranding.
  const source = ['/**', ' * Does a thing.', ' * @param a - first', ' */', '', '/** Next. */', 'const x = 1'].join('\n')
  assert.deepEqual(findOrphanedDocComments(source), [])
})

test('reports every stranded comment in a file', () => {
  const one = ['/**', ' * A.', ' * @param a - x', ' */', '/** B. */', 'const b = 1'].join('\n')
  const two = ['/**', ' * C.', ' * @param c - x', ' */', '/** D. */', 'const d = 1'].join('\n')
  assert.equal(findOrphanedDocComments(`${one}\n${two}`).length, 2)
})

test('ignores line comments that merely mention @param', () => {
  const source = ['// @param is not a doc tag here', 'const x = 1'].join('\n')
  assert.deepEqual(findOrphanedDocComments(source), [])
})

test('the CLI reports stranded JSDoc instead of silently passing in a checkout with spaces', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fluux comments '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cli = join('scripts', 'check-orphaned-jsdoc.mjs')
  const sourcePath = join('packages', 'fluux-sdk', 'src', 'core', 'modules', 'Profile.ts')
  const sourceFile = join(root, sourcePath)
  mkdirSync(join(root, 'scripts'))
  mkdirSync(dirname(sourceFile), { recursive: true })
  mkdirSync(join(root, 'apps', 'fluux', 'src'), { recursive: true })
  copyFileSync(new URL('./check-orphaned-jsdoc.mjs', import.meta.url), join(root, cli))

  // Reduce the stranded room-avatar JSDoc from #1274 to the two SDK signatures.
  writeFileSync(sourceFile, `interface Profile {
  /**
   * Fetch a room's avatar from its vCard (XEP-0054).
   * @param roomJid - The room's bare JID
   */
  /** Fetch an occupant's avatar from their vCard (XEP-0398). */
  fetchOccupantAvatar(roomJid: string, nick: string, avatarHash: string): Promise<void>
  fetchRoomAvatar(roomJid: string, knownHash?: string): Promise<void>
}
`)

  const result = spawnSync(process.execPath, [cli], { cwd: root, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 1, 'Expected the CLI to reject the stranded comment')
  assert.ok(result.stderr.includes(`  ${sourcePath}:2\n`), result.stderr)
})
