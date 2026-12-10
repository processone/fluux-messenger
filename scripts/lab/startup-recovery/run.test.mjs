import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'

function checkout(t) {
  const root = mkdtempSync('/tmp/fluux-lab-run-')
  const runner = join(root, 'scripts/lab/startup-recovery/run.sh')
  const target = join(root, 'apps/fluux/src-tauri/target/startup-lab')
  const binary = join(target, 'Fluux Startup Lab.app/Contents/MacOS/fluux')
  const home = join(target, 'home')
  const out = join(root, 'previous run')
  const bin = join(root, 'bin')
  const socket = join(root, 'lab.sock')
  const opened = join(root, 'opened')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of [dirname(runner), dirname(binary), home, out, bin]) mkdirSync(dir, { recursive: true })
  copyFileSync(new URL('./run.sh', import.meta.url), runner)
  writeFileSync(binary, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(home, 'profile-marker'), 'disposable profile\n')
  writeFileSync(join(out, 'summary.txt'), 'outcome=Open\n')

  // Keep the real Darwin lookups, but isolate them from unrelated lab runs on the same Mac.
  writeFileSync(join(bin, 'lsof'), `#!/bin/sh
for arg do
  shift
  case $arg in
    /tmp/net_processone_fluux_startup_lab_si.sock) arg=$LAB_TEST_SOCKET ;;
  esac
  set -- "$@" "$arg"
done
# Skip this shim but keep the caller's search path, including any addition from run.sh.
export PATH="\${PATH#*:}"
exec lsof "$@"
`, { mode: 0o755 })
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\n/bin/ps "$@" | grep -F -- "$LAB_TEST_ROOT/"\n', { mode: 0o755 })
  writeFileSync(join(bin, 'open'), '#!/bin/sh\n: >"$LAB_TEST_OPENED"\nexit 1\n', { mode: 0o755 })
  const run = () => {
    const result = spawnSync('/bin/sh', [runner, 'normal', out], {
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, LAB_TEST_ROOT: root,
        LAB_TEST_SOCKET: socket, LAB_TEST_OPENED: opened },
      encoding: 'utf8', timeout: 5000,
    })
    assert.ifError(result.error)
    return { status: result.status, stderr: result.stderr }
  }
  const assertRefused = () => {
    const blocked = run()
    assert.equal(blocked.status, 1)
    assert.equal(existsSync(opened), false, 'must refuse before calling open')
    assert.match(blocked.stderr, /Fluux Startup Lab is already running.*quit it/i)
    assert.equal(readFileSync(join(home, 'profile-marker'), 'utf8'), 'disposable profile\n')
    assert.equal(readFileSync(join(out, 'summary.txt'), 'utf8'), 'outcome=Open\n')
  }
  return { root, socket, opened, run, assertRefused }
}

function stopAfterTest(t, child) {
  const stopped = once(child, 'exit')
  t.after(async () => {
    child.kill()
    await stopped
  })
  return stopped
}

const onMac = { skip: process.platform !== 'darwin', timeout: 15000 }

test('run.sh refuses a live cross-worktree owner but not a stale socket', onMac, async (t) => {
  const { socket, opened, run, assertRefused } = checkout(t)
  const otherCopy = spawn(process.execPath, ['-e', `
    const { createServer } = require('node:net')
    createServer().listen(process.argv[1], () => process.send('listening'))
    process.on('disconnect', () => process.exit(0))
  `, socket], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const stopped = stopAfterTest(t, otherCopy)
  const [ready] = await once(otherCopy, 'message')
  assert.equal(ready, 'listening')
  assertRefused()
  assert.equal(otherCopy.kill(0), true)

  otherCopy.disconnect()
  assert.deepEqual(await stopped, [0, null])
  assert(lstatSync(socket).isSocket())
  run()
  assert.equal(existsSync(opened), true, 'must launch when the socket has no owner')
})

test('run.sh refuses another lab executable before it owns the socket', onMac, async (t) => {
  const { root, socket, assertRefused } = checkout(t)
  const binary = join(root, 'another worktree/Fluux Startup Lab.app/Contents/MacOS/fluux')
  mkdirSync(dirname(binary), { recursive: true })
  // Darwin reports the invoked path; copying a system binary can make macOS refuse execution.
  symlinkSync('/bin/cat', binary)
  const otherCopy = spawn(binary, ['-u'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const stopped = stopAfterTest(t, otherCopy)
  const echo = once(otherCopy.stdout, 'data')
  otherCopy.stdin.write('ready\n')
  const [ready] = await echo
  assert.equal(ready.toString(), 'ready\n')
  assert.equal(existsSync(socket), false)
  assertRefused()
  otherCopy.stdin.end()
  assert.deepEqual(await stopped, [0, null])
})
