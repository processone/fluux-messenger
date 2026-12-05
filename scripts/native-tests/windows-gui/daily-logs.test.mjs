import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDailyLogs } from './tls-sign-in/tls-sign-in-journey.mjs'

// Intent: the refused sign-in journey finds the app's log under both names Fluux writes
// (docs/TROUBLESHOOTING.md, Log Files).
test('the daily log is read under its ordinary name and its kept name', async () => {
  const daily = await mkdtemp(join(tmpdir(), 'fluux-daily-logs-'))
  try {
    await writeFile(join(daily, 'fluux.2026-07-22.log'), 'ordinary\n')
    await writeFile(join(daily, 'fluux.2026-07-23.kept.log'), 'kept\n')
    await writeFile(join(daily, 'fluux.support.log'), 'saved copy\n')
    const lines = (await readDailyLogs(daily)).split('\n').filter(Boolean).sort()
    assert.deepEqual(lines, ['kept', 'ordinary'])
  } finally { await rm(daily, { recursive: true }) }
})

// Intent: a link at a log's name, which Fluux refuses to write through, does not hide the kept log.
test('a dangling link at a dated name leaves the kept log readable', async () => {
  const daily = await mkdtemp(join(tmpdir(), 'fluux-daily-logs-'))
  try {
    // A junction needs no link-creation permission on Windows; elsewhere the type is ignored.
    await symlink(join(daily, 'gone'), join(daily, 'fluux.2026-07-23.log'), 'junction')
    await writeFile(join(daily, 'fluux.2026-07-23.kept.log'), 'kept\n')
    assert.equal(await readDailyLogs(daily), 'kept\n')
  } finally { await rm(daily, { recursive: true }) }
})
