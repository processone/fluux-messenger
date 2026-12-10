import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const checker = fileURLToPath(new URL('./check-zustand-selector-returns.mjs', import.meta.url))
const pinnedChips = 'apps/fluux/src/components/appbar/PinnedChips.tsx'

function check(t, source) {
  const root = mkdtempSync(join(tmpdir(), 'fluux-zustand-closures-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, pinnedChips)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, source)
  const result = spawnSync(process.execPath, [checker], { cwd: root, encoding: 'utf8' })
  assert.ifError(result.error)
  return result
}

// Batch #2240: these PinnedChips selectors return JIDs or null, not the some() predicate.
test('accepts the pinned chat and room selectors', (t) => {
  const result = check(t, `
const chat = useChatStore((s) => (drawn.some((p) => p.kind === 'chat' && p.jid === s.activeConversationId) ? s.activeConversationId : null))
const room = useRoomStore((s) => (drawn.some((p) => p.kind === 'room' && p.jid === s.activeRoomJid) ? s.activeRoomJid : null))
`)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
})

// The existing CI guard rejects newly allocated references, even behind parentheses or a fallback.
for (const [kind, expression] of [
  ['a closure', '(jid) => s.rooms.has(jid)'],
  ['a function expression', '(function hasRoom(jid) { return s.rooms.has(jid) })'],
  ['a closure in a conditional branch', '(s.activeRoomJid ? (jid) => s.rooms.has(jid) : null)'],
  ['an object literal', '({ jid: s.activeRoomJid })'],
  ['an array literal', '([s.activeRoomJid])'],
  ['a Set fallback', '(s.rooms.get(s.activeRoomJid)?.participants ?? new Set())'],
]) {
  test(`rejects ${kind} and reports its location`, (t) => {
    const result = check(t, `\nuseRoomStore((s) => ${expression})\n`)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /PinnedChips\.tsx:2: Zustand selector can create a new return value/)
  })
}
