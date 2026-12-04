import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createProtocolLog } from './protocol-log.mjs'

const status = { method: 'GET', path: '/status', status: 200, response: { value: { ready: true, message: 'No sessions' } } }

test('native diagnostic preservation: a queued filesystem failure waits for teardown reporting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fluux-protocol-error-'))
  try {
    const log = createProtocolLog(directory)
    await assert.doesNotReject(log.write(status))
    await assert.rejects(log.flush(), { code: 'EISDIR' })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('native diagnostic preservation: flush keeps the observed driver reading as JSON lines', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fluux-protocol-pass-'))
  try {
    const path = join(directory, 'session.jsonl')
    const log = createProtocolLog(path)
    log.write(status)
    await log.flush()
    assert.equal(await readFile(path, 'utf8'), `${JSON.stringify(status)}\n`)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
