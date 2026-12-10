import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const checker = fileURLToPath(new URL('./check-zustand-closures.mjs', import.meta.url))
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

// The CI guard's existing example of a new closure on every store read.
test('rejects a closure-returning room selector and reports its location', (t) => {
  const result = check(t, '\nconst hasRoom = useRoomStore((s) => (jid) => s.rooms.has(jid))\n')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /PinnedChips\.tsx:2: Zustand selector returns a new closure/)
})
