import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ensureDeclarations } from './pretypecheck.mjs'

const sdk = '@fluux/sdk'
const omemo = '@fluux/omemo'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'fluux-pretypecheck-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let time = Math.ceil(Date.now() / 1000)
  function write(path, content = '') {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    time += 10
    utimesSync(file, time, time)
  }

  write('tsconfig.base.json', '{}')
  write('package-lock.json', '{}')
  for (const [dir, name] of [['fluux-sdk', sdk], ['omemo', omemo]]) {
    const exports = { '.': { types: './dist/index.d.ts' } }
    if (name === sdk) exports['./core'] = { require: { types: './dist/core/index.d.cts' } }
    write(`packages/${dir}/package.json`, JSON.stringify({ name, exports }))
    write(`packages/${dir}/tsconfig.json`, '{}')
    write(`packages/${dir}/tsconfig.build.json`, JSON.stringify({
      extends: '../../tsconfig.base.json',
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/**/*.test.ts'],
    }))
    write(`packages/${dir}/tsup.config.ts`)
    write(`packages/${dir}/src/index.ts`)
  }

  function build(name) {
    if (name === sdk) {
      write('packages/fluux-sdk/dist/index.d.ts', 'export {}')
      write('packages/fluux-sdk/dist/core/index.d.cts', "export * from '../shared.cjs'")
      write('packages/fluux-sdk/dist/shared.d.cts', 'export {}')
    } else {
      write('packages/omemo/dist/index.d.ts', 'export {}')
    }
  }

  function run() {
    const calls = []
    ensureDeclarations(root, name => { calls.push(name); build(name) })
    return calls
  }
  return { root, write, build, run }
}

test('builds missing workspaces once', t => {
  const { run } = fixture(t)
  assert.deepEqual(run(), [sdk, omemo])
  assert.deepEqual(run(), [])
})

test('CI reuses prebuilt declarations but still repairs a missing package', t => {
  const { root, write, build } = fixture(t)
  build(sdk)
  build(omemo)
  write('npm.mjs', 'console.log(JSON.stringify(process.argv.slice(2)))')
  const hook = fileURLToPath(new URL('./pretypecheck.mjs', import.meta.url))
  const run = () => execFileSync(process.execPath, [hook], {
    cwd: root,
    env: { ...process.env, CI: 'true', npm_execpath: join(root, 'npm.mjs') },
    encoding: 'utf8',
  }).split(/\r?\n/).filter(line => line.startsWith('["run"')).map(line => JSON.parse(line))
  assert.deepEqual(run(), [])
  rmSync(join(root, 'packages/omemo/dist/index.d.ts'))
  assert.deepEqual(run(), [['run', 'build', '--workspace', omemo]])
})

test('repairs only the package missing a public or shared declaration', t => {
  const { root, run } = fixture(t)
  run()
  for (const file of ['core/index.d.cts', 'shared.d.cts']) {
    rmSync(join(root, 'packages/fluux-sdk/dist', file))
    assert.deepEqual(run(), [sdk])
  }
  rmSync(join(root, 'packages/omemo/dist/index.d.ts'))
  assert.deepEqual(run(), [omemo])
})

test('checks production sources and build configuration independently', t => {
  const { write, run } = fixture(t)
  run()
  write('packages/fluux-sdk/src/store.test.ts')
  assert.deepEqual(run(), [])
  write('packages/fluux-sdk/src/react/provider.tsx')
  assert.deepEqual(run(), [sdk])
  assert.deepEqual(run(), [])
  write('packages/omemo/tsup.config.ts')
  assert.deepEqual(run(), [omemo])
  write('tsconfig.base.json', '{}')
  assert.deepEqual(run(), [sdk, omemo])
  write('package-lock.json', '{}')
  assert.deepEqual(run(), [sdk, omemo])
})

test('detects a removed source through the parent directory timestamp', t => {
  const { root, write, run } = fixture(t)
  write('packages/omemo/src/obsolete.ts')
  run()
  const src = join(root, 'packages/omemo/src')
  rmSync(join(src, 'obsolete.ts'))
  const later = Math.ceil(Date.now() / 1000) + 600
  utimesSync(src, later, later)
  assert.deepEqual(run(), [omemo])
})

test('stops at a failed build before typechecking', t => {
  const { root } = fixture(t)
  assert.throws(() => ensureDeclarations(root, () => { throw new Error('build failed') }), /build failed/)
})
