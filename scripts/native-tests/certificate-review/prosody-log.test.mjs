// Intent: verify.mjs must read Prosody's real file-log layout, accept an authentication that follows its encrypted stream,
// and reject one that precedes it or whose count differs from the window's sign-ins. Lines are from a real Prosody 13 run.
import assert from 'node:assert/strict'
import test from 'node:test'
import { checkProsodyLog } from './prosody-log.mjs'

const line = (source, message) => `Dec 09 19:07:39 ${source}\tinfo\t${message}`
const encrypted = source => line(source, 'Stream encrypted (TLSv1.3 with TLS_AES_256_GCM_SHA384)')
const authenticated = source => line(source, 'Authenticated as alice@localhost [prosody:registered]')
const probe = [line('c2s572c9de9f930', 'Client connected'), encrypted('c2s572c9de9f930'), line('c2s572c9de9f930', 'Client disconnected: closed')]

test('counts authentications that follow their encrypted stream, and ignores a probe that never authenticated', () => {
  const log = [...probe, encrypted('c2s572c9de19d40'), authenticated('c2s572c9de19d40'), encrypted('c2s572c9de85340'), authenticated('c2s572c9de85340')].join('\n')
  assert.deepEqual(checkProsodyLog(log, 2, 'self'), { authenticated: 2, streamsEncrypted: 3 })
})

test('rejects an authentication that precedes its stream being encrypted', () => {
  const log = [authenticated('c2s572c9de19d40'), encrypted('c2s572c9de19d40')].join('\n')
  assert.throws(() => checkProsodyLog(log, 1, 'self'), /before the stream was encrypted/)
})

test('rejects a count that differs from the window sign-ins', () => {
  const log = [encrypted('c2s572c9de19d40'), authenticated('c2s572c9de19d40')].join('\n')
  assert.throws(() => checkProsodyLog(log, 2, 'self'), /1 authentications, the window 2 sign-ins/)
  assert.throws(() => checkProsodyLog(log, 0, 'changed'), /1 authentications, the window 0 sign-ins/)
})
