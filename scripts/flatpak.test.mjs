import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import toml from '@iarna/toml'
import YAML from 'yaml'

const id = 'net.process_one.fluux'
const read = path => readFileSync(path, 'utf8')
const legacy = YAML.parse(read(`packaging/flatpak/${id}.yaml`))

test('source build, desktop entry and smoke test use the published Flatpak ID', () => {
  const workflow = read('.github/workflows/flatpak-source.yml')
  assert.equal(legacy['app-id'], id)
  assert.ok(workflow.includes(`fluux-source.flatpak ${id}`))
  assert.ok(workflow.includes(`flathub-build org.flatpak.Builder ${id}.yaml`))
  assert.ok(read('scripts/native-tests/flatpak/smoke.py').includes(`APP = "${id}"`))
  const metadata = read(`packaging/flatpak/${id}.metainfo.xml`)
  assert.ok(metadata.includes(`<id>${id}</id>`))
  assert.ok(metadata.includes(`<launchable type="desktop-id">${id}.desktop</launchable>`))
})

test('GitHub still packages its existing binary independently', () => {
  const release = read('.github/workflows/release.yml')
  for (const { path } of legacy.modules.at(-1).sources) {
    assert.ok(release.includes(`flatpak-build/${path}`) || release.includes(`/${path} flatpak-build/`))
  }
  assert.match(release, /flatpak-builder --user --install-deps-from=flathub .*net\.process_one\.fluux\.yaml/)
  assert.ok(release.includes(`--repo=repo build-dir ${id}.yaml`))
  assert.ok(!release.includes('flatpak-source.mjs'))
})

test('Flatpak keeps desktop integrations and only migrates the recent Flatpak ID', () => {
  const permissions = legacy['finish-args']
  for (const permission of [
    '--filesystem=~/.var/app/net.processone.fluux:ro',
    '--talk-name=org.freedesktop.secrets',
    '--talk-name=org.freedesktop.Notifications',
    '--talk-name=org.kde.StatusNotifierWatcher',
    '--filesystem=xdg-run/tray-icon:create',
  ]) assert.ok(permissions.includes(permission), permission)
  assert.ok(!permissions.some(arg => arg.startsWith('--filesystem=xdg-download')))
  assert.ok(!permissions.some(arg => arg.includes('com.processone.fluux')))
  assert.ok(!read(`packaging/flatpak/${id}.metainfo.xml`).includes('com.processone.fluux'))
})

test('Flathub gets a standalone, commit-pinned recipe with offline dependencies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fluux-flatpak-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const output = join(dir, 'submission')
  execFileSync(process.execPath, ['scripts/flatpak-source.mjs', output])
  const manifest = YAML.parse(read(join(output, `${id}.yaml`)))
  assert.equal(manifest['app-id'], id)
  for (const key of ['runtime', 'runtime-version', 'sdk']) assert.equal(manifest[key], legacy[key])
  assert.deepEqual(manifest['finish-args'], legacy['finish-args'])
  assert.notEqual(manifest['appstream-compose'], false)
  assert.ok(existsSync(join(output, manifest.modules[0])))
  const app = manifest.modules.at(-1)
  assert.deepEqual(app.sources, [
    { type: 'git', url: 'https://github.com/processone/fluux-messenger.git',
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() },
    'npm-sources.json', 'cargo-sources.json',
  ])
  const commands = app['build-commands'].join('\n')
  assert.match(commands, /npm ci --offline/)
  assert.match(commands, /tauri build -- --no-bundle/)
  assert.ok(commands.endsWith(legacy.modules.at(-1)['build-commands'].join('\n')))
  const npm = JSON.parse(read(join(output, 'npm-sources.json')))
  const pinned = file => execFileSync('git', ['show', 'HEAD:' + file], { encoding: 'utf8' })
  const packages = Object.values(JSON.parse(pinned('package-lock.json')).packages)
  assert.deepEqual(new Set(npm.map(x => x.url)), new Set(packages.filter(x => x.integrity).map(x => x.resolved)))
  for (const file of npm) {
    const integrity = packages.find(pkg => pkg.resolved === file.url).integrity
    const hash = Buffer.from(integrity.slice(7), 'base64').toString('hex')
    assert.equal(file.sha512, hash)
    assert.equal(file.dest + '/' + file['dest-filename'],
      `.npm/_cacache/content-v2/sha512/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash.slice(4)}`)
  }
  const cargo = JSON.parse(read(join(output, 'cargo-sources.json')))
  const crates = toml.parse(pinned('apps/fluux/src-tauri/Cargo.lock')).package
  assert.deepEqual(cargo.filter(x => x.type === 'archive').map(x => x.sha256),
    crates.filter(x => x.source).map(x => x.checksum))
})
