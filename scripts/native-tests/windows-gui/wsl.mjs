import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkJourney, encodedPowerShell, parseOptions, psLiteral } from './common.mjs'
import { canonicalDestination, contains, requireOutside } from './paths.mjs'
import { acquireWorkspace, cleanWorkspace, confirmWorkspaceStopped, releaseWorkspace, startWorkspaceJob } from './workspace.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const powershell = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const command = (name, args) => execFileSync(name, args, { encoding: 'utf8', timeout: 30000 }).trim()
const windows = path => command('wslpath', ['-w', path])

async function main() {
  assert.equal(process.platform, 'linux', 'Use this entry point from WSL')
  const [mode, ...args] = process.argv.slice(2)
  assert.ok(['build', 'preflight', 'run', 'clean'].includes(mode), 'Choose build, preflight, run or clean')
  const options = parseOptions(args, { '--workspace': 'path', '--evidence': 'path', '--fail-after-session': 'flag', '--journey': 'path' })
  assert.ok(options['--workspace'], 'Supply --workspace on the Windows C drive, outside the checkout')
  const workspace = resolve(options['--workspace'])
  assert.ok(isAbsolute(options['--workspace']) && contains('/mnt/c', workspace), 'Use a Windows C-drive workspace')
  assert.match(basename(workspace), /^fluux-windows-gui-[a-zA-Z0-9-]+$/)
  assert.equal(await canonicalDestination(workspace), workspace, 'Workspace must not traverse a symlink')
  const project = await realpath(root)
  requireOutside(project, workspace, 'Workspace')
  let evidence
  let journey
  assert.ok(mode === 'run' || !options['--journey'], 'Only run accepts --journey')
  if (options['--journey']) {
    journey = checkJourney(JSON.parse(await readFile(resolve(options['--journey']), 'utf8')))
    assert.match(await readFile(journey.ca, 'utf8'), /-----BEGIN CERTIFICATE-----/, 'The journey CA must be a PEM certificate')
  }
  if (mode === 'run') {
    assert.ok(options['--evidence'] && isAbsolute(options['--evidence']), 'Supply an absolute --evidence directory outside the checkout')
    evidence = await canonicalDestination(options['--evidence'])
    requireOutside(project, evidence, 'Evidence')
    requireOutside(workspace, evidence, 'Evidence')
  }
  const marker = join(workspace, '.fluux-gui-workspace.json')
  const ownership = { kind: 'fluux-windows-gui', workspace, guardVersion: 1 }
  if (mode === 'clean') return cleanWorkspace(workspace, ownership)
  if (mode === 'build') assert.equal(command('git', ['-C', root, 'status', '--porcelain']), '', 'Commit the harness before building')
  const lease = await acquireWorkspace(workspace)
  try {
    if (mode === 'build') {
      await mkdir(workspace)
      await writeFile(marker, JSON.stringify(ownership), { flag: 'wx' })
      const commit = command('git', ['-C', root, 'rev-parse', 'HEAD'])
      execFileSync('git', ['-C', root, 'archive', '--format=tar', '-o', join(workspace, 'source.tar'), commit], { timeout: 120000 })
      await writeFile(join(workspace, 'source.json'), JSON.stringify({ commit }))
    }
    assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), ownership)
    const source = JSON.parse(await readFile(join(workspace, 'source.json'), 'utf8'))
    assert.equal(source.commit, command('git', ['-C', root, 'rev-parse', 'HEAD']), 'Rebuild the workspace for the current committed version')
    if (evidence) await mkdir(evidence)
    let journeyFile
    if (journey) {
      // Windows checks the exported module's bytes against this blob, since the export itself can be edited after the build.
      const [entry, ...others] = command('git', ['-C', root, 'ls-tree', source.commit, '--', journey.module]).split('\n')
      const [, , blob, path] = entry.match(/^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t(.*)$/) ?? []
      assert.ok(!others.length && path === journey.module, 'Commit the journey module as a regular file')
      // Windows reads WSL files through their UNC paths; the translated copy also records what the run used.
      journeyFile = join(evidence, 'journey.json')
      const paths = Object.fromEntries(Object.entries(journey.paths ?? {}).map(([name, path]) => [name, windows(path)]))
      await writeFile(journeyFile, JSON.stringify({ ...journey, blob, ca: windows(journey.ca), paths }, null, 2), { flag: 'wx' })
    }
    // Windows Node keeps driver traffic on Windows loopback even with WSL NAT networking.
    const script = mode === 'build' ? join(root, 'scripts/native-tests/windows-gui/windows.mjs') : join(workspace, 'source/scripts/native-tests/windows-gui/windows.mjs')
    const node = command(powershell, encodedPowerShell("$ErrorActionPreference='Stop'; (Get-Command node.exe -CommandType Application).Source"))
    const argv = [windows(script), mode, '--workspace', windows(workspace), '--commit', source.commit, '--lease-token', lease.token]
    if (evidence) argv.push('--evidence', windows(evidence))
    if (journeyFile) argv.push('--journey', windows(journeyFile))
    if (options['--fail-after-session']) argv.push('--fail-after-session')
    // Windows Node can outlive the bridge, so an interrupted handoff must retain the lease.
    await startWorkspaceJob(lease)
    let child
    const cancel = () => {
      const path = evidence ? join(evidence, 'cancel') : mode === 'build' ? join(workspace, 'build.cancel') : undefined
      if (path) writeFile(path, '').catch(error => console.error(error.message))
      else child.kill()
    }
    try {
      child = spawn(powershell, encodedPowerShell(`$ErrorActionPreference='Stop'; & ${psLiteral(node)} ${argv.map(psLiteral).join(' ')}; exit $LASTEXITCODE`), { stdio: 'inherit' })
      process.on('SIGINT', cancel)
      process.on('SIGTERM', cancel)
      const [code, signal] = await once(child, 'exit')
      assert.equal(signal, null, `Windows supervisor was terminated: ${signal}`)
      process.exitCode = code ?? 1
    } catch (error) {
      if (!child?.pid) await confirmWorkspaceStopped(lease)
      throw error
    } finally {
      process.off('SIGINT', cancel)
      process.off('SIGTERM', cancel)
    }
  } finally { await releaseWorkspace(lease) }
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })
