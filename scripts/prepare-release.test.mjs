import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const changelogFile = 'apps/fluux/src/data/changelog.ts'

for (const { version, date, tag = false, branch } of [
  { version: '0.18.0', date: 'Unreleased' },
  { version: '0.18.0-beta.1', date: 'Unreleased' },
  { version: '0.18.0', date: 'Unreleased', tag: true },
  { version: '0.18.0-beta.1', date: 'Unreleased', tag: true },
  { version: '0.18.0', date: ' Unreleased ' },
  { version: '0.18.0', date: '2026-09-15', branch: 'main' },
  { version: '0.18.0-beta.1', date: '2026-09-15', branch: 'maintenance/0.18' },
  { version: '0.18.0-beta.1', date: '2026-09-15', branch: 'maintenance/0.18', tag: true },
]) {
  const isDraft = date.trim() === 'Unreleased'
  test(`release preparation ${isDraft ? 'rejects' : 'preserves'} ${date} for ${version}${tag ? ' with --tag' : ''}`, async (t) => {
    const fixture = mkdtempSync(join(root, '.prepare-release-test-'))
    t.after(() => rmSync(fixture, { recursive: true, force: true }))
    const inputs = new Map()
    const write = (file, content) => {
      const target = join(fixture, file)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
      inputs.set(file, content)
    }
    const read = (file) => readFileSync(join(fixture, file), 'utf8')
    const entry = (entryVersion, entryDate) => `{
      version: '${entryVersion}',
      date: '${entryDate}',
      sections: [{ type: 'fixed', items: ['Fix for ${entryVersion}'] }],
    }`

    for (const file of ['package.json', 'apps/fluux/package.json', 'packages/fluux-sdk/package.json']) {
      write(file, JSON.stringify({ type: 'module', version: '0.17.4' }))
    }
    write(changelogFile, `export const changelog = [
      ${entry('0.19.0', 'Unreleased')},
      ${entry('0.18.0', date)},
      ${entry('0.17.4', '2026-09-15')},
      ${entry('0.17.3', '2026-09-01')},
      ${entry('0.0.1', '2025-12-01')},
    ]`)
    write('apps/fluux/desktop-release.json', JSON.stringify({version:'0.17.4'}))
    write('packages/fluux-sdk/src/version.ts', "export const SDK_VERSION = '0.17.4'\n")
    write('apps/fluux/src-tauri/tauri.conf.json', JSON.stringify({
      version: '0.17.4',
      bundle: { macOS: { bundleVersion: '0.17.4' }, createUpdaterArtifacts: true },
    }))
    write('apps/fluux/src-tauri/Cargo.toml', '[package]\nversion = "0.17.4"\n')
    write('packaging/debian/changelog', 'fluux-messenger (0.17.4-1) unstable; urgency=medium\n\n -- Maintainer  Tue, 15 Sep 2026 12:00:00 +0000\n')
    write('packaging/flatpak/net.process_one.fluux.metainfo.xml', '<component>\n  <releases>\n  </releases>\n</component>\n')
    write('fluux-messenger.doap', '<Project>\n  <!-- Releases -->\n</Project>\n')
    // Only some checkouts have a generated iOS project; the --tag runs cover its absence.
    const iosTargets = ['fluux_iOS', 'FluuxNotification', 'FluuxShare']
    if (!tag) {
      write('apps/fluux/src-tauri/gen/apple/project.yml', iosTargets.map((target) =>
        `  ${target}:\n    info:\n      properties:\n        CFBundleShortVersionString: 0.17.4\n        CFBundleVersion: "0.17.4"\n`).join(''))
      for (const target of iosTargets) {
        write(`apps/fluux/src-tauri/gen/apple/${target}/Info.plist`,
          '<dict>\n\t<key>CFBundleShortVersionString</key>\n\t<string>0.17.4</string>\n\t<key>CFBundleVersion</key>\n\t<string>202610290944</string>\n</dict>\n')
      }
    }
    // A fragment character keeps the preload URL boundary observable on non-Windows runners.
    write('isolate-toolchain #1.mjs', `
      import childProcess from 'node:child_process'
      import { appendFileSync } from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const spawn = childProcess.spawnSync
      const unexpected = (command) => {
        appendFileSync(new URL('./unexpected-launch', import.meta.url), command + '\\n')
        throw new Error('Unexpected command: ' + command)
      }
      childProcess.execSync = (command) => {
        appendFileSync(new URL('./toolchain-calls', import.meta.url), command + '\\n')
        if (command === 'git tag --list "v*"') return 'v0.17.3\\nv0.17.4\\n'
        if (['npm install --package-lock-only', 'cargo check'].includes(command)) return ''
        if (${tag} && command === 'git tag -a v0.18.0-beta.1 -m "Release v0.18.0-beta.1"') return ''
        return unexpected(command)
      }
      childProcess.spawnSync = (program, args, options) => {
        if (program === 'git' && args?.length === 2 && args[0] === 'branch' && args[1] === '--show-current') {
          return spawn(program, args, options)
        }
        return unexpected(JSON.stringify([program, args]))
      }
      syncBuiltinESMExports()
    `)
    mkdirSync(join(fixture, 'scripts'))
    for (const script of ['prepare-release.js', 'update-channel-contract.mjs']) {
      copyFileSync(join(root, `scripts/${script}`), join(fixture, `scripts/${script}`))
    }

    if (branch) {
      const git = spawnSync('git', ['init', '-b', branch], { cwd: fixture, encoding: 'utf8' })
      assert.equal(git.status, 0, git.error?.message || git.stderr)
    }

    const run = () => spawnSync(process.execPath, [
      '--import', pathToFileURL(join(fixture, 'isolate-toolchain #1.mjs')).href,
      join(fixture, 'scripts/prepare-release.js'), version,
      ...(tag ? ['--tag'] : []),
    ], { cwd: fixture, encoding: 'utf8' })
    const result = run()
    if (isDraft) {
      assert.equal(result.status, 1, result.stderr || result.stdout)
      assert.ok(result.stderr.includes(`Cannot prepare v${version}`))
      assert.ok(result.stderr.includes('set the real release date (YYYY-MM-DD) by hand for v0.18.0'))
      assert.ok(result.stderr.includes(changelogFile))
      for (const [file, content] of inputs) {
        assert.equal(read(file), content, `${file} must remain unchanged`)
      }
      for (const file of ['CHANGELOG.md', 'RELEASE_NOTES.md', 'toolchain-calls']) {
        assert.equal(existsSync(join(fixture, file)), false, `${file} must not be created`)
      }
      return
    }
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.equal(result.stderr, '')
    const nextSteps = result.stdout.split('Next steps:')[1]
    // Requested maintenance guidance: main runs the workflow; the full selected tag supplies the build.
    if (branch === 'main') {
      assert.match(nextSteps, /Push: git push origin main && git push origin v0\.18\.0\b/)
      assert.doesNotMatch(nextSteps, /gh workflow run/)
    } else {
      if (tag) {
        assert.match(result.stdout, /Created tag: v0\.18\.0-beta\.1\b/)
        assert.doesNotMatch(result.stdout, /To push: git push origin/)
        assert.match(nextSteps, /verify the local tag points to the reviewed commit on main before pushing it\./)
      } else {
        assert.match(nextSteps, /Merge through review, then follow docs\/RELEASE\.md to tag the reviewed commit on main\./)
      }
      assert.match(nextSteps, /If v0\.18\.0-beta\.1 already exists on GitHub as an eligible protected tag/)
      assert.match(nextSteps, /gh workflow run release\.yml --repo processone\/fluux-messenger --ref main -f tag=v0\.18\.0-beta\.1\b/)
      assert.match(nextSteps, /main supplies the workflow; v0\.18\.0-beta\.1 supplies the build source\./)
      assert.doesNotMatch(nextSteps, /git (?:tag -a|push origin main)/)
    }
    // Approved channel plan: release preparation preserves full Desktop identity.
    assert.equal(JSON.parse(read('apps/fluux/desktop-release.json')).version, version)

    const { changelog } = await import(pathToFileURL(join(fixture, changelogFile)).href)
    const releaseDate = changelog.find((entry) => entry.version === '0.18.0').date
    assert.equal(releaseDate, date)
    assert.equal(changelog.find((entry) => entry.version === '0.19.0').date, 'Unreleased')
    assert.equal(changelog.find((entry) => entry.version === '0.17.4').date, '2026-09-15')
    assert.ok(read('CHANGELOG.md').includes(`## [0.18.0] - ${releaseDate}\n`))
    assert.ok(read('CHANGELOG.md').includes('## [0.19.0] - Unreleased\n'))
    // Exact Beta preparation: public notes identify the prerelease, not its future stable release.
    assert.equal(read('RELEASE_NOTES.md').split('\n')[0], `## What's New in v${version}`)
    assert.ok(read('RELEASE_NOTES.md').includes('Fix for 0.18.0'))
    assert.ok(!read('RELEASE_NOTES.md').includes('Fix for 0.19.0'))
    const compare = (from, to) => `https://github.com/processone/fluux-messenger/compare/${from}...${to}`
    const linkDefinitions = read('CHANGELOG.md').split('\n').filter((line) => /^\[[^\]]+\]: /.test(line))
    assert.deepEqual(linkDefinitions, [
      `[0.18.0]: ${compare('v0.17.4', `v${version}`)}`,
      `[0.17.4]: ${compare('v0.17.3', 'v0.17.4')}`,
    ], 'only the prepared release and releases with both tags are linked')
    assert.ok(read('RELEASE_NOTES.md').includes('[Full Changelog](https://github.com/processone/fluux-messenger/blob/main/CHANGELOG.md)'))
    assert.ok(read('RELEASE_NOTES.md').includes(`[All changes](${compare('v0.17.4', `v${version}`)})`))
    const debDate = new Date(`${releaseDate}T12:00:00Z`).toUTCString().replace('GMT', '+0000')
    assert.ok(read('packaging/debian/changelog').includes(`  ${debDate}\n`))
    assert.ok(read('packaging/flatpak/net.process_one.fluux.metainfo.xml').includes(`<release version="0.18.0" date="${releaseDate}">`))
    assert.ok(read('fluux-messenger.doap').includes(`<created>${releaseDate}</created>`))
    if (!tag) {
      const project = read('apps/fluux/src-tauri/gen/apple/project.yml')
      assert.equal(project.match(/CFBundleShortVersionString: 0\.18\.0\n/g)?.length, 3)
      assert.equal(project.match(/CFBundleVersion: "0\.17\.4"/g)?.length, 3, 'build numbers stay with Tauri')
      for (const target of iosTargets) {
        const plist = read(`apps/fluux/src-tauri/gen/apple/${target}/Info.plist`)
        assert.ok(plist.includes('<key>CFBundleShortVersionString</key>\n\t<string>0.18.0</string>'), target)
        assert.ok(plist.includes('<string>202610290944</string>'), `${target} keeps its build number`)
      }
    } else {
      assert.equal(existsSync(join(fixture, 'apps/fluux/src-tauri/gen/apple')), false)
    }

    const firstChangelog = changelog
    const firstMarkdown = read('CHANGELOG.md')
    const repeated = run()
    assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout)
    assert.equal(repeated.stderr, '')
    assert.equal(existsSync(join(fixture, 'unexpected-launch')), false)
    const rerun = await import(`${pathToFileURL(join(fixture, changelogFile)).href}?rerun`)
    assert.deepEqual(rerun.changelog, firstChangelog)
    assert.equal(read('CHANGELOG.md'), firstMarkdown)
  })
}
