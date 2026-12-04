import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectReports, dependencyEndpoint, runCandidate } from './branch-pilot-isolation.mjs'

async function isolated(run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fluux-pilot-isolation-'))
  try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function controller(mode, env, command = []) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./branch-pilot-isolation.mjs', import.meta.url)), mode, ...command], { env: { PATH: process.env.PATH, ...env } })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const [status] = await once(child, 'close')
  return { status, stdout, stderr }
}

// The locked registry/mirrors and observed Chrome redirect need HTTPS, not runner-platform APIs.
test('dependency authorities accept the actual download origins but reject platform hosts and other ports', () => {
  for (const origin of ['https://registry.npmjs.org', 'https://cdn.playwright.dev', 'https://playwright.download.prss.microsoft.com', 'https://storage.googleapis.com']) {
    const url = new URL(origin)
    assert.deepEqual(dependencyEndpoint(url), { hostname: url.hostname, port: 443 })
  }
  for (const destination of ['https://results-receiver.actions.githubusercontent.com', 'https://pipelines.actions.githubusercontent.com', 'https://github.com/actions/runner', 'https://1.1.1.1', 'https://registry.npmjs.org:80', 'https://cdn.playwright.dev:8080', 'http://registry.npmjs.org', 'https://user@registry.npmjs.org']) assert.throws(() => dependencyEndpoint(new URL(destination)))
})

// Advisory execution must be isolated from runner caches even when its workflow has only read permissions.
test('candidate execution cannot read runner credentials or read/write outside cache files', () => isolated(async dir => {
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
  const result = await runCandidate(['node', '-e', code], source, { ...process.env, PILOT_BROWSER_SEED: seed, ACTIONS_RUNTIME_TOKEN: 'disposable-runtime-credential', GITHUB_TOKEN: 'disposable-repository-credential' })
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(readFileSync(path.join(source, 'probe.json'))), { runtime: false, github: false, processCredentialVisible: false, readable: false, writable: false, gitReadable: true, gitWritable: false })
  assert.equal(readFileSync(canary, 'utf8'), before)
  assert.equal(readFileSync(path.join(seed, 'package.json'), 'utf8'), before)
}))

// Private files alone do not protect runner services or the Actions command interpreter.
test('controller blocks direct and proxied runner services and emits inert candidate output', () => isolated(async dir => {
  const source = path.join(dir, 'candidate')
  mkdirSync(source)
  assert.equal(spawnSync('git', ['init', source], { encoding: 'utf8' }).status, 0)
  let hits = 0
  const canary = http.createServer((_request, response) => { hits++; response.end('disposable service canary') }).listen(0, '127.0.0.1')
  await once(canary, 'listening')
  try {
    const code = `
      const http = require('node:http'), assert = require('node:assert/strict')
      function get(options) { return new Promise(resolve => {
        http.get(options, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) }).on('error', error => resolve(error.code))
      }) }
      ;(async () => {
        const target = 'http://127.0.0.1:${canary.address().port}/'
        assert.equal(await get(target), 'ECONNREFUSED')
        const proxy = new URL(process.env.HTTP_PROXY)
        assert.equal(await get({ hostname: proxy.hostname, port: proxy.port, path: target }), 403)
        const tunnel = await new Promise(resolve => {
          const request = http.request({ hostname: proxy.hostname, port: proxy.port, method: 'CONNECT', path: '127.0.0.1:${canary.address().port}' })
          request.on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode) })
          request.on('error', error => resolve(error.code))
          request.end()
        })
        assert.equal(tunnel, 403)
        process.stdout.write(':')
        await new Promise(resolve => setImmediate(resolve))
        process.stdout.write(':error::disposable-output-canary\\n')
        process.stderr.write('##[error]disposable-output-canary\\n')
      })().catch(error => { console.error(error); process.exitCode = 1 })
    `
    const child = spawn(process.execPath, [fileURLToPath(new URL('./branch-pilot-isolation.mjs', import.meta.url)), 'run', 'node', '-e', code], {
      env: { PATH: process.env.PATH, GITHUB_WORKSPACE: dir, ACTIONS_RUNTIME_TOKEN: 'disposable-runtime-credential', GITHUB_TOKEN: 'disposable-repository-credential' },
    })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const [status] = await once(child, 'close')
    assert.equal(status, 0, stderr)
    assert.equal(hits, 0)
    assert.equal(stdout, '\\x3a\\x3aerror\\x3a\\x3adisposable-output-canary\n')
    assert.equal(stderr, '\\x23\\x23[error]disposable-output-canary\n')
  } finally { canary.closeAllConnections(); await new Promise(resolve => canary.close(resolve)) }
}))

// Artifact extraction must not traverse candidate paths, even when both input names are hostile links.
test('both downstream paths allocate private inputs and expose only regular read-only data', () => isolated(async dir => {
  const source = path.join(dir, 'candidate'), runner = path.join(dir, 'runner'), sentinel = path.join(dir, 'outside.json')
  mkdirSync(source); mkdirSync(runner)
  assert.equal(spawnSync('git', ['init', source], { encoding: 'utf8' }).status, 0)
  copyFileSync(new URL('../package.json', import.meta.url), sentinel)
  const before = readFileSync(sentinel, 'utf8')
  for (const name of ['pilot-files.bin', 'pilot-scope.json']) symlinkSync(sentinel, path.join(source, name))
  const files = spawnSync('git', ['ls-files', '-z', '--', 'scripts/branch-pilot-isolation.mjs'], { encoding: 'utf8' })
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
  assert.equal(files.status, 0); assert.equal(head.status, 0)
  const artifact = path.join(dir, 'selection.json')
  const classified = spawnSync(process.execPath, [fileURLToPath(new URL('./branch-pilot.mjs', import.meta.url)), '--classify', '--output=' + artifact], { input: files.stdout, encoding: 'utf8', env: { ...process.env, PILOT_BASE: head.stdout.trim() } })
  assert.equal(classified.status, 0, classified.stderr)
  const scopeBytes = readFileSync(artifact, 'utf8'), allocated = new Set()
  for (const scope of ['omemo', 'chromium', 'webkit']) {
    const jobEnv = { GITHUB_WORKSPACE: dir, RUNNER_TEMP: runner, GITHUB_ENV: path.join(dir, `environment-${scope}`), PILOT_REQUIRE_INPUTS: 'true' }
    const allocatedInput = await controller('inputs', jobEnv)
    assert.equal(allocatedInput.status, 0, allocatedInput.stderr)
    assert.ok(allocatedInput.stdout.startsWith('path='))
    const inputs = allocatedInput.stdout.trim().slice('path='.length)
    const handed = Object.fromEntries(readFileSync(jobEnv.GITHUB_ENV, 'utf8').trim().split('\n').map(line => { const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)] }))
    const commandEnv = { ...jobEnv, ...handed }
    allocated.add(inputs)
    assert.equal(path.dirname(inputs), runner)
    writeFileSync(path.join(inputs, 'pilot-files.bin'), files.stdout)
    writeFileSync(path.join(inputs, 'pilot-scope.json'), scopeBytes)
    copyFileSync(sentinel, path.join(inputs, 'unneeded.json'))
    const code = `
      const fs = require('node:fs'), assert = require('node:assert/strict')
      assert.equal(fs.readFileSync(process.env.PILOT_SCOPE_FILE, 'utf8'), ${JSON.stringify(scopeBytes)})
      assert.equal(fs.readFileSync('/pilot-inputs/pilot-files.bin', 'utf8'), ${JSON.stringify(files.stdout)})
      assert.equal(fs.existsSync('/pilot-inputs/unneeded.json'), false)
      for (const file of ['pilot-scope.json', 'pilot-files.bin']) assert.throws(() => fs.writeFileSync('/pilot-inputs/' + file, 'changed'), { code: 'EROFS' })
      if (${JSON.stringify(scope)} !== 'omemo') fs.writeFileSync('pilot-selection.json', JSON.stringify({ status: 'complete', head: ${JSON.stringify(head.stdout.trim())}, mergeBase: ${JSON.stringify(head.stdout.trim())}, projects: [] }))
      const recorded = require('node:child_process').spawnSync(process.execPath, ['/pilot-record.mjs', ${JSON.stringify(scope)}], { encoding: 'utf8' })
      assert.equal(recorded.status, 0, recorded.stderr)
      assert.equal(JSON.parse(recorded.stdout).mergeBase, ${JSON.stringify(head.stdout.trim())})
    `
    const result = await controller('run', commandEnv, ['node', '-e', code])
    assert.equal(result.status, 0, result.stderr)
    const staged = await controller('collect', commandEnv)
    assert.equal(staged.status, 0, staged.stderr)
    assert.equal(readFileSync(path.join(runner, 'pilot-artifacts/pilot-scope.json'), 'utf8'), scopeBytes)
    assert.equal(readFileSync(path.join(runner, 'pilot-artifacts/pilot-files.bin'), 'utf8'), files.stdout)
    assert.equal(readFileSync(sentinel, 'utf8'), before)
    for (const mode of ['run', 'collect']) {
      const missing = await controller(mode, jobEnv, mode === 'run' ? ['node', '-e', ''] : [])
      assert.equal(missing.status, 1)
      assert.equal(missing.stdout, '')
    }
  }
  assert.equal(allocated.size, 3)
  const inputs = [...allocated].at(-1)
  rmSync(path.join(inputs, 'pilot-scope.json'))
  symlinkSync(sentinel, path.join(inputs, 'pilot-scope.json'))
  await assert.rejects(() => runCandidate(['node', '-e', ''], source, { PATH: process.env.PATH, PILOT_INPUTS: inputs }))
}))

// Rejected names and parser failures must not become host-side Actions commands.
test('host collection and both JSON projections reject candidate data with inert diagnostics', () => isolated(async dir => {
  const runner = path.join(dir, '::error::disposable-diagnostic'), source = path.join(dir, 'candidate')
  mkdirSync(runner); mkdirSync(source)
  const stage = path.join(runner, 'pilot-artifacts')
  mkdirSync(stage)
  const env = { GITHUB_WORKSPACE: dir, RUNNER_TEMP: runner }
  for (const [mode, file] of [['scopes', path.join(stage, 'pilot-scope.json')], ['selected', path.join(source, 'pilot-selection.json')]]) {
    for (const bytes of ['{"::error::disposable-payload"', 'x'.repeat(1024 * 1024 + 1)]) {
      writeFileSync(file, bytes)
      const result = await controller(mode, env)
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.ok(result.stderr.trim().length > 0)
      assert.doesNotMatch(result.stderr, /::|##\[/)
    }
  }
  const classified = spawnSync(process.execPath, [fileURLToPath(new URL('./branch-pilot.mjs', import.meta.url)), '--classify', '--output=' + path.join(stage, 'pilot-scope.json')], { input: 'scripts/branch-pilot-isolation.mjs\0', encoding: 'utf8' })
  assert.equal(classified.status, 0, classified.stderr)
  const scope = JSON.parse(readFileSync(path.join(stage, 'pilot-scope.json'), 'utf8'))
  env.PILOT_EXPECTED_HEAD = scope.head
  const exported = await controller('scopes', env)
  assert.equal(exported.status, 0, exported.stderr)
  assert.equal(exported.stdout, `omemo=${scope.omemo === true}\nbrowser=${scope.browser === true}\n`)
  const captured = JSON.parse(readFileSync(new URL('./fixtures/branch-pilot-projects.json', import.meta.url), 'utf8'))
  env.PILOT_EXPECTED_HEAD = captured.source
  for (const projects of [captured.projects.map(project => project.id), []]) {
    writeFileSync(path.join(source, 'pilot-selection.json'), JSON.stringify({ head: captured.source, status: 'complete', projects }))
    const selected = await controller('selected', env)
    assert.equal(selected.status, 0, selected.stderr)
    assert.equal(selected.stdout, projects.length ? 'selected=true\n' : 'selected=false\n')
  }
  rmSync(stage, { recursive: true }); writeFileSync(stage, 'not a directory')
  copyFileSync(new URL('../package.json', import.meta.url), path.join(source, 'pilot-summary.md'))
  const failed = await controller('collect', env)
  assert.equal(failed.status, 1)
  assert.doesNotMatch(failed.stdout + failed.stderr, /::|##\[/)
  rmSync(stage)
  const report = path.join(source, 'e2e/playwright-report')
  mkdirSync(report, { recursive: true })
  for (const name of ['index.html', '::error::disposable-payload', 'a'.repeat(129)]) copyFileSync(new URL('../package.json', import.meta.url), path.join(report, name))
  const deep = path.join(report, ...Array(11).fill('a'.repeat(100)))
  mkdirSync(deep, { recursive: true }); copyFileSync(new URL('../package.json', import.meta.url), path.join(deep, 'index.html'))
  const collected = await controller('collect', env)
  assert.equal(collected.status, 0, collected.stderr)
  assert.equal(collected.stdout + collected.stderr, '')
  assert.deepEqual(readdirSync(path.join(stage, 'e2e/playwright-report')), ['index.html'])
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
