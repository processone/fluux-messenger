import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export const identity = 'net.processone.fluux.dev.gui-test'
export const driverVersion = '2.0.5'
export const features = ['production-tls', 'windows-gui-test']
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
// Git's object id for file bytes: its object format's hash over a type-and-length header and the bytes.
export const gitBlobId = (bytes, format) => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
export const psLiteral = value => `'${String(value).replaceAll("'", "''")}'`
export const encodedPowerShell = script => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]

export async function checkBuild(app, expectedCommit) {
  const build = JSON.parse(await readFile(`${app}.windows-gui-build.json`, 'utf8'))
  assert.equal(build.identity, identity, 'Only the disposable Dev GUI identity is allowed')
  assert.deepEqual(build.features, features)
  assert.match(expectedCommit, /^[a-f0-9]{40}$/, 'Supply the reviewed source commit')
  assert.equal(build.commit, expectedCommit, 'Executable was not built from the reviewed source commit')
  assert.equal(build.sha256, sha256(await readFile(app)), 'Executable differs from its build record; rebuild')
  assert.equal(build.bundled, false)
  return build
}

export async function cleanupProfiles(owned, token, shutdownConfirmed) {
  const removed = []
  const errors = []
  for (const path of [...owned].reverse()) {
    try {
      assert.ok(shutdownConfirmed, 'Retaining profiles because owned-job shutdown was not confirmed')
      assert.equal(await readFile(join(path, '.gui-test-owner'), 'utf8'), token, 'Profile ownership changed')
      await rm(path, { recursive: true })
      removed.push(path)
    } catch (error) { errors.push({ path, error: error.message }) }
  }
  return { removed, retained: owned.filter(path => !removed.includes(path)), errors }
}

// Windows imports the module from the reviewed workspace export, so its name must stay inside that tree.
export function checkJourney(journey) {
  assert.ok(journey && typeof journey === 'object' && !Array.isArray(journey), 'A journey configuration must be a JSON object')
  assert.ok(typeof journey.module === 'string' && /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*\.mjs$/.test(journey.module),
    'Name the journey module by its repository-relative .mjs path')
  assert.ok(typeof journey.ca === 'string' && isAbsolute(journey.ca), 'Supply the disposable CA certificate as an absolute path')
  // The supervisor's deadline bounds the whole session, including a journey's own waits.
  assert.ok(Number.isInteger(journey.deadlineSeconds) && journey.deadlineSeconds >= 60 && journey.deadlineSeconds <= 3600,
    'Give the journey a whole-session deadlineSeconds from 60 to 3600')
  const paths = journey.paths ?? {}
  assert.ok(typeof paths === 'object' && !Array.isArray(paths), 'Journey paths must be an object')
  for (const value of Object.values(paths)) assert.ok(typeof value === 'string' && isAbsolute(value), 'Journey paths must be absolute')
  return journey
}

export function parseOptions(args, allowed) {
  const options = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    assert.ok(Object.hasOwn(allowed, key), `Unknown option: ${key}`)
    assert.ok(!Object.hasOwn(options, key), `Duplicate option: ${key}`)
    if (allowed[key] === 'flag') options[key] = true
    else {
      assert.ok(args[i + 1] && !args[i + 1].startsWith('--'), `${key} needs a value`)
      options[key] = args[++i]
    }
  }
  return options
}
