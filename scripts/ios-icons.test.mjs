import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { opaquePng } from '../apps/fluux/scripts/png-opaque.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function fixture(t, initialized = true) {
  const root = mkdtempSync(resolve(tmpdir(), 'fluux-ios-icons-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = resolve(root, 'apps/fluux')
  const native = resolve(app, 'src-tauri')
  mkdirSync(resolve(app, 'scripts'), { recursive: true })
  mkdirSync(resolve(root, 'scripts'), { recursive: true })
  cpSync(resolve(repo, 'apps/fluux/package.json'), resolve(app, 'package.json'))
  cpSync(resolve(repo, 'apps/fluux/src-tauri/icons'), resolve(native, 'icons'), { recursive: true })
  cpSync(resolve(repo, 'scripts/select-icon-variant.mjs'), resolve(root, 'scripts/select-icon-variant.mjs'))
  cpSync(resolve(repo, 'apps/fluux/scripts/mobile-share-resources.mjs'), resolve(app, 'scripts/mobile-share-resources.mjs'))
  cpSync(resolve(repo, 'apps/fluux/src/i18n/locales'), resolve(app, 'src/i18n/locales'), { recursive: true })
  for (const script of ['apps/fluux/scripts/tauri-ios-icons.mjs', 'apps/fluux/scripts/png-opaque.mjs']) {
    if (existsSync(resolve(repo, script))) cpSync(resolve(repo, script), resolve(root, script))
  }
  const entrypoint = 'apps/fluux/scripts/tauri.mjs'
  if (existsSync(resolve(repo, entrypoint))) cpSync(resolve(repo, entrypoint), resolve(root, entrypoint))
  symlinkSync(resolve(repo, 'node_modules'), resolve(root, 'node_modules'), 'dir')
  const catalog = resolve(native, 'gen/apple/Assets.xcassets/AppIcon.appiconset')
  if (initialized) {
    mkdirSync(catalog, { recursive: true })
    writeFileSync(resolve(catalog, 'Contents.json'), '{"fixture":"preserve catalog metadata"}\n')
    writeFileSync(resolve(catalog, 'AppIcon-512@2x.png'), 'default template icon')
  }
  // A future Android project must not be touched by iOS icon preparation.
  const android = resolve(native, 'gen/android/app/src/main/res')
  mkdirSync(android, { recursive: true })
  writeFileSync(resolve(android, 'sentinel.txt'), 'android assets')
  return { app, native, catalog, android }
}

for (const style of ['hollow', 'plain']) {
  test(`iOS preparation replaces the template icon using ${style}, preserving other targets`, t => {
    const { app, native, catalog, android } = fixture(t)
    execFileSync('npm', ['run', 'tauri:ios:icons', '--if-present'], {
      cwd: app, env: { ...process.env, VITE_FLUUX_ICON_STYLE: style }, stdio: 'pipe',
    })
    const icon = readFileSync(resolve(catalog, 'AppIcon-512@2x.png'))
    assert.notEqual(icon.toString(), 'default template icon', 'the Xcode catalog must receive the Fluux icon')
    const expected = resolve(native, `icons/icon-variants/${style}/dist/icons`)
    const names = readdirSync(resolve(expected, 'ios')).filter(name => name.endsWith('.png'))
    for (const name of names) {
      const png = readFileSync(resolve(catalog, name))
      const reference = readFileSync(resolve(expected, 'ios', name))
      assert.equal(png.subarray(1, 4).toString(), 'PNG')
      assert.equal(png.readUInt32BE(16), reference.readUInt32BE(16), `${name} width`)
      assert.equal(png.readUInt32BE(20), reference.readUInt32BE(20), `${name} height`)
      assert.equal(png[25], 2, `${name} must be RGB without alpha for App Store Connect`)
    }
    assert.deepEqual(readFileSync(resolve(native, 'icons/icon.icns')), readFileSync(resolve(expected, 'icon.icns')))
    assert.deepEqual(readdirSync(android), ['sentinel.txt'])
    assert.equal(readFileSync(resolve(catalog, 'Contents.json'), 'utf8'), '{"fixture":"preserve catalog metadata"}\n')
  })
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

test('flattening an RGBA PNG composites it on white and keeps opaque pixels exact', () => {
  // 2x1: an opaque red pixel, then a half-transparent black one, stored with the Sub filter.
  const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 6, 0, 0, 0])
  const row = Buffer.from([1, 255, 0, 0, 255, 1, 0, 0, 129])
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const rgba = Buffer.concat([signature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(row)), pngChunk('IEND', Buffer.alloc(0))])

  const rgb = opaquePng(rgba)
  assert.equal(rgb[25], 2)
  const idat = rgb.indexOf('IDAT')
  const pixels = inflateSync(rgb.subarray(idat + 4, idat + 4 + rgb.readUInt32BE(idat - 4)))
  assert.deepEqual([...pixels], [0, 255, 0, 0, 127, 127, 127])
  assert.equal(opaquePng(rgb), rgb)
})

test('iOS preparation requires initialization rather than silently leaving default assets', t => {
  const { app } = fixture(t, false)
  assert.throws(() => execFileSync('npm', ['run', 'tauri:ios:icons', '--if-present'], {
    cwd: app, stdio: 'pipe',
  }), error => /tauri:ios:init/.test(error.stderr?.toString() ?? ''))
})

// The Tauri CLI answers help, version and usage errors by exiting on the thread its
// native binding starts. Under Node 26 that exit can tear down V8 while Node's main
// thread still uses it, so the process dies with SIGSEGV after printing its output.
// These tests only invoke Tauri commands that end through the binding's callback.
// Reported upstream as tauri-apps/tauri#16770.

// The build phase of a generated Xcode project (#1516). Outside `tauri ios build` and
// `tauri ios dev`, Tauri refuses it before compiling Rust.
const xcodeBuildPhase = ['ios', 'xcode-script', '--platform', 'iOS Simulator', '--sdk-root', '/missing-sdk', '--configuration', 'debug', 'arm64']

test('the npm entrypoint used by Xcode replaces the template before invoking Tauri', t => {
  const { app, native, catalog } = fixture(t)
  // Without a Tauri configuration, Tauri aborts before it reaches the build phase.
  cpSync(resolve(repo, 'apps/fluux/src-tauri/tauri.conf.json'), resolve(native, 'tauri.conf.json'))
  assert.throws(() => execFileSync('npm', ['run', '--', 'tauri', ...xcodeBuildPhase], {
    cwd: app, stdio: 'pipe',
  }), error => error.status === 1 && /must be running while Xcode builds the app/.test(error.stderr?.toString() ?? ''))
  const icon = readFileSync(resolve(catalog, 'AppIcon-512@2x.png'))
  assert.notEqual(icon.toString(), 'default template icon', 'direct Xcode builds must prepare the icon')
  assert.equal(icon.subarray(1, 4).toString(), 'PNG')
})

test('ordinary Tauri commands work without an initialized iOS project', t => {
  const { app, native } = fixture(t, false)
  const output = execFileSync('npm', ['run', '--', 'tauri', 'completions', '--shell', 'bash'], {
    cwd: app, encoding: 'utf8', stdio: 'pipe',
  })
  assert.match(output, /complete -F \S+ .*\btauri\b/)
  assert.equal(existsSync(resolve(native, 'gen/apple')), false)
})

test('the Xcode entrypoint stops if icon preparation cannot complete', t => {
  const { app } = fixture(t, false)
  assert.throws(() => execFileSync('npm', ['run', '--', 'tauri', ...xcodeBuildPhase], {
    cwd: app, stdio: 'pipe',
  }), error => error.status === 1 && /tauri:ios:init/.test(error.stderr?.toString() ?? ''))
})

test('the wrapper preserves Tauri command failures', t => {
  const { app } = fixture(t, false)
  const source = 'missing-fluux-icon.png'
  assert.throws(() => execFileSync('npm', ['run', '--', 'tauri', 'icon', source, '--output', 'icons-out'], {
    cwd: app, stdio: 'pipe',
  }), error => error.status === 1 && error.stderr.toString().includes(source))
})
