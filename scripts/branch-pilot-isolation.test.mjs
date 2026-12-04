import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectReports, runCandidate } from './branch-pilot-isolation.mjs'

function isolated(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-isolation-'))
  try { run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

// Advisory execution must be isolated from runner caches even when its workflow has only read permissions.
test('candidate execution cannot read runner credentials or read/write outside cache files', () => isolated(dir => {
  const source = path.join(dir, 'candidate'), cache = path.join(dir, 'private-cache'), seed = path.join(dir, 'browser-seed')
  mkdirSync(source); mkdirSync(cache); mkdirSync(seed)
  assert.equal(spawnSync('git', ['init', source], { encoding: 'utf8' }).status, 0)
  const canary = path.join(cache, 'package.json')
  copyFileSync(new URL('../package.json', import.meta.url), canary)
  const before = readFileSync(canary, 'utf8')
  copyFileSync(canary, path.join(seed, 'package.json'))
  const code = `
    const fs = require('node:fs')
    const git = require('node:child_process').spawnSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8' })
    const processCredentialVisible = fs.readdirSync('/proc').filter(name => /^\\d+$/.test(name)).some(pid => {
      try { return /(?:^|\\0)(?:ACTIONS_RUNTIME_TOKEN|GITHUB_TOKEN)=/.test(fs.readFileSync('/proc/' + pid + '/environ', 'utf8')) } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return false
      }
    })
    const result = { runtime: !!process.env.ACTIONS_RUNTIME_TOKEN, github: !!process.env.GITHUB_TOKEN, processCredentialVisible, readable: false, writable: false, gitReadable: git.status === 0 && git.stdout.trim() === '.git', gitWritable: false }
    try { fs.readFileSync(${JSON.stringify(canary)}); result.readable = true } catch (error) { require('node:assert/strict').equal(error.code, 'ENOENT') }
    try { fs.writeFileSync(${JSON.stringify(canary)}, 'changed'); result.writable = true } catch (error) { require('node:assert/strict').equal(error.code, 'ENOENT') }
    const assert = require('node:assert/strict')
    assert.equal(fs.readFileSync('/browser-seed/package.json', 'utf8'), ${JSON.stringify(before)})
    assert.throws(() => fs.writeFileSync('/browser-seed/package.json', 'changed'), { code: 'EROFS' })
    try { fs.writeFileSync('/work/.git/HEAD', 'changed'); result.gitWritable = true } catch (error) { assert.equal(error.code, 'EROFS') }
    fs.writeFileSync('/work/probe.json', JSON.stringify(result))
  `
  const result = runCandidate(['node', '-e', code], source, { ...process.env, PILOT_BROWSER_SEED: seed, ACTIONS_RUNTIME_TOKEN: 'disposable-runtime-credential', GITHUB_TOKEN: 'disposable-repository-credential' })
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(readFileSync(path.join(source, 'probe.json'))), { runtime: false, github: false, processCredentialVisible: false, readable: false, writable: false, gitReadable: true, gitWritable: false })
  assert.equal(readFileSync(canary, 'utf8'), before)
  assert.equal(readFileSync(path.join(seed, 'package.json'), 'utf8'), before)
}))

// Publication is outside the namespace; candidate links must never be dereferenced there.
test('artifact staging copies regular reports but rejects file and parent-directory symlinks', () => isolated(dir => {
  const source = path.join(dir, 'candidate'), target = path.join(dir, 'artifacts'), outside = path.join(dir, 'outside')
  mkdirSync(source); mkdirSync(outside)
  copyFileSync(new URL('../package.json', import.meta.url), path.join(outside, 'pilot-scope.json'))
  mkdirSync(path.join(outside, 'playwright-report'))
  copyFileSync(new URL('../package.json', import.meta.url), path.join(outside, 'playwright-report', 'report.json'))
  symlinkSync(path.join(outside, 'pilot-scope.json'), path.join(source, 'pilot-scope.json'))
  symlinkSync(outside, path.join(source, 'e2e'))
  copyFileSync(new URL('./fixtures/branch-pilot-projects.json', import.meta.url), path.join(source, 'pilot-tests.json'))
  collectReports(source, target)
  assert.equal(existsSync(path.join(target, 'pilot-scope.json')), false)
  assert.equal(existsSync(path.join(target, 'e2e')), false)
  assert.equal(readFileSync(path.join(target, 'pilot-tests.json'), 'utf8'), readFileSync(new URL('./fixtures/branch-pilot-projects.json', import.meta.url), 'utf8'))
}))
