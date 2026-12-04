import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkBuild, checkJourney, cleanupProfiles, gitBlobId, parseOptions } from './common.mjs'

const config = JSON.parse(await readFile(new URL('../../../apps/fluux/src-tauri/tauri.windows-gui.conf.json', import.meta.url), 'utf8'))
const devConfig = JSON.parse(await readFile(new URL('../../../apps/fluux/src-tauri/tauri.dev.conf.json', import.meta.url), 'utf8'))

test('build record binds bytes, reviewed commit, identity and TLS features', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fluux-build-record-'))
  try {
    const app = join(directory, 'native-executable')
    await copyFile(process.execPath, app)
    await chmod(app, 0o700)
    const record = {
      identity: config.identifier, features: config.build.features, bundled: false,
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      sha256: hash('sha256', await readFile(app)),
    }
    const save = value => writeFile(`${app}.windows-gui-build.json`, JSON.stringify(value))
    await save(record)
    assert.deepEqual(await checkBuild(app, record.commit), record)
    // The commit header retains its parent even in a shallow hosted checkout.
    const previousCommit = execFileSync('git', ['cat-file', '-p', 'HEAD'], { encoding: 'utf8' })
      .match(/^parent ([a-f0-9]{40})$/m)?.[1]
    assert.ok(previousCommit)
    await assert.rejects(checkBuild(app, previousCommit), /reviewed source commit/)
    await save({ ...record, identity: devConfig.identifier })
    await assert.rejects(checkBuild(app, record.commit), /disposable Dev GUI identity/)
    await save({ ...record, features: devConfig.build.features })
    await assert.rejects(checkBuild(app, record.commit))
    await save({ ...record, sha256: hash('sha256', await readFile(new URL('./common.mjs', import.meta.url))) })
    await assert.rejects(checkBuild(app, record.commit), /Executable differs/)
    await save(record)
    await appendFile(app, Buffer.from([0]))
    await assert.rejects(checkBuild(app, record.commit), /Executable differs/)
  } finally { await rm(directory, { recursive: true }) }
})

test('WSL entry-point options reject missing, duplicate and unknown inputs', () => {
  const allowed = { '--workspace': 'path', '--evidence': 'path', '--fail-after-session': 'flag' }
  assert.deepEqual(parseOptions(['--workspace', 'C:\\Temp\\fluux-windows-gui-smoke', '--fail-after-session'], allowed), {
    '--workspace': 'C:\\Temp\\fluux-windows-gui-smoke', '--fail-after-session': true,
  })
  assert.throws(() => parseOptions(['--evidence'], allowed), /needs a value/)
  assert.throws(() => parseOptions(['--workspace', 'C:\\Temp', '--workspace', 'C:\\Temp'], allowed), /Duplicate/)
  assert.throws(() => parseOptions(['--inherited-profile', 'C:\\Temp'], allowed), /Unknown/)
})

// The README admits only reviewed, committed source on Windows; a journey module is resolved inside that export.
test('journey configuration names a module inside the source export and bounds the session', () => {
  const journey = {
    module: 'scripts/native-tests/windows-gui/tls-sign-in/tls-sign-in-journey.mjs',
    ca: '/home/tester/scratch/windows-tls-sign-in.Xb12/ca.pem', deadlineSeconds: 300,
    paths: { events: '/home/tester/scratch/windows-tls-sign-in.Xb12/server.jsonl' },
    data: { port: 40123, domain: 'xmpp.fixture.test', expect: 'signed-in' },
  }
  assert.deepEqual(checkJourney(journey), journey)
  for (const module of ['../outside/journey.mjs', 'scripts/../../outside.mjs', 'scripts/./journey.mjs', '/home/tester/journey.mjs',
    'scripts\\journey.mjs', 'scripts/journey.js', 'C:/journey.mjs']) {
    assert.throws(() => checkJourney({ ...journey, module }), /repository-relative/, module)
  }
  assert.throws(() => checkJourney({ ...journey, ca: 'ca.pem' }), /absolute path/)
  for (const deadlineSeconds of [undefined, 59, 3601, 120.5]) {
    assert.throws(() => checkJourney({ ...journey, deadlineSeconds }), /deadlineSeconds/)
  }
  assert.throws(() => checkJourney({ ...journey, paths: { events: 'server.jsonl' } }), /absolute/)
  assert.throws(() => checkJourney([journey]), /JSON object/)
})

async function profiles(action) {
  const directory = await mkdtemp(join(tmpdir(), 'fluux-cleanup-'))
  const local = join(directory, 'Local', config.identifier)
  const roaming = join(directory, 'Roaming', config.identifier)
  const token = 'current-test-run'
  try {
    for (const path of [local, roaming]) {
      await mkdir(path, { recursive: true })
      await writeFile(join(path, '.gui-test-owner'), token)
    }
    await action({ local, roaming, token })
  } finally { await rm(directory, { recursive: true }) }
}

// Review finding: Windows must refuse an exported journey whose bytes differ from the commit's blob.
test('journey blob id matches Git for the exported bytes and changes with them', () => {
  const module = 'scripts/native-tests/windows-gui/tls-sign-in/tls-sign-in-journey.mjs'
  const cwd = new URL('.', import.meta.url)
  const bytes = execFileSync('git', ['show', `HEAD:${module}`], { cwd })
  const id = execFileSync('git', ['rev-parse', `HEAD:${module}`], { cwd, encoding: 'utf8' }).trim()
  assert.equal(gitBlobId(bytes, 'sha1'), id)
  assert.notEqual(gitBlobId(Buffer.concat([bytes, Buffer.from('\n')]), 'sha1'), id)
})

test('unconfirmed shutdown retains every profile without touching its marker', async () => {
  await profiles(async ({ local, roaming, token }) => {
    const result = await cleanupProfiles([local, roaming], token, false)
    assert.deepEqual(result.removed, [])
    assert.deepEqual(result.retained, [local, roaming])
    assert.equal(await readFile(join(local, '.gui-test-owner'), 'utf8'), token)
    assert.equal(await readFile(join(roaming, '.gui-test-owner'), 'utf8'), token)
  })
})

test('confirmed shutdown removes all independently owned profiles despite a foreign marker', async () => {
  await profiles(async ({ local, roaming, token }) => {
    await writeFile(join(roaming, '.gui-test-owner'), 'another-test-run')
    const result = await cleanupProfiles([local, roaming], token, true)
    assert.deepEqual(result.removed, [local])
    assert.deepEqual(result.retained, [roaming])
    assert.equal(result.errors.length, 1)
    await assert.rejects(readFile(join(local, '.gui-test-owner')), { code: 'ENOENT' })
    assert.equal(await readFile(join(roaming, '.gui-test-owner'), 'utf8'), 'another-test-run')
  })
})
