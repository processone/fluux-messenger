import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

function bundle(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'startup-lab-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const executable = join(root, 'Fluux Startup Lab.app', 'Contents', 'MacOS', 'Fluux Startup Lab')
  mkdirSync(dirname(executable), { recursive: true })
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(root, 'outside'))
  copyFileSync(new URL('./launcher.sh', import.meta.url), executable)
  writeFileSync(join(dirname(executable), 'fluux'), `#!/usr/bin/env node
const { HOME, CFFIXED_USER_HOME, FLUUX_STARTUP_LAB_HOME } = process.env
console.log(JSON.stringify({ homes: [HOME, CFFIXED_USER_HOME, FLUUX_STARTUP_LAB_HOME], args: process.argv.slice(2) }))
`, { mode: 0o755 })
  const launch = (...args) => JSON.parse(execFileSync('/bin/sh', [executable, ...args], {
    env: { ...process.env, HOME: join(root, 'outside'), CFFIXED_USER_HOME: join(root, 'outside'),
      PATH: `${join(root, 'bin')}:${process.env.PATH}`, LAB_TEST_ROOT: root },
    encoding: 'utf8',
  }))
  return { root, launch }
}

// A fresh or explicitly selected lab home must own both the shell and Cocoa paths.
test('the launcher redirects WebKit for both default and explicit lab homes', { skip: process.platform === 'win32' }, (t) => {
  const { root, launch } = bundle(t)
  const preferences = ['-AppleLanguages', '(en-US)', '-AppleLocale', 'en_US']
  assert.deepEqual(launch(...preferences).homes, Array(3).fill(join(root, 'home')))

  const home = join(root, 'another run')
  const args = [`--lab-home=${home}`, '--lab-stall=first-page', ...preferences]
  assert.deepEqual(launch(...args), { homes: Array(3).fill(home), args })
})

// Moving WebKit's home must not replace the ordinary macOS language selection.
test('the launcher keeps app, global and explicit preferences in precedence order', { skip: process.platform !== 'darwin' }, (t) => {
  const { root, launch } = bundle(t)
  const globalPrefs = join(root, 'global.plist')
  const app = join(root, 'app.plist')
  const plist = (...args) => execFileSync('/usr/bin/plutil', args)
  plist('-create', 'xml1', globalPrefs)
  plist('-insert', 'AppleLanguages', '-json', '["fr-CA","en-CA"]', globalPrefs)
  plist('-insert', 'AppleLocale', '-string', 'fr_CA', globalPrefs)
  plist('-create', 'xml1', app)
  plist('-insert', 'AppleLanguages', '-json', '["de-AT","es-ES"]', app)
  // Read actual defaults values, but keep the caller's preference domains disposable.
  writeFileSync(join(root, 'bin', 'defaults'), `#!/bin/sh
set -eu
[ "$HOME" = "$LAB_TEST_ROOT/outside" ]
[ "$CFFIXED_USER_HOME" = "$HOME" ]
case "$2" in
  net.processone.fluux.startup-lab) domain=app ;;
  -g) domain=global ;;
  *) exit 2 ;;
esac
exec /usr/bin/defaults read "$LAB_TEST_ROOT/$domain.plist" "$3"
`, { mode: 0o755 })

  const resolvePreferences = ({ args }) => ({
    languages: args[args.indexOf('-AppleLanguages') + 1]?.match(/[a-z]{2}-[A-Z]{2}/g),
    locale: args[args.indexOf('-AppleLocale') + 1],
  })
  assert.deepEqual(resolvePreferences(launch()), { languages: ['de-AT', 'es-ES'], locale: 'fr_CA' })
  plist('-remove', 'AppleLanguages', app)
  assert.deepEqual(resolvePreferences(launch()), { languages: ['fr-CA', 'en-CA'], locale: 'fr_CA' })
  const explicit = ['-AppleLanguages', '(es-MX)', '-AppleLocale', 'es_MX']
  assert.deepEqual(launch(...explicit).args, explicit)
})
