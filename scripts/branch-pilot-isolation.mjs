import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const metadata = ['PILOT_EXPECTED_HEAD', 'PILOT_CHECKOUT_HEAD', 'PILOT_STARTED', 'PILOT_RESULT', 'PILOT_BASE', 'PILOT_DISCOVERY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']
const reports = ['pilot-files.bin', 'pilot-scope.json', 'pilot-selection.json', 'pilot-discovery.json', 'pilot-tests.json', 'pilot-tests.json.completion.json', 'pilot-modal-keyboard-tests.json', 'pilot-modal-keyboard-tests.json.completion.json', 'pilot-summary.md', 'e2e/playwright-report', 'e2e/playwright-modal-keyboard-report']

export function runCandidate(command, source, env = process.env) {
  const root = path.resolve(source)
  if (lstatSync(root).isSymbolicLink() || !existsSync(path.join(root, '.git')) || !lstatSync(path.join(root, '.git')).isDirectory()) throw new Error('Candidate needs a normal checkout with its own Git directory')
  const nodeRoot = path.resolve(path.dirname(realpathSync(process.execPath)), '..')
  // The runner's home, temporary files, runtime credentials and process namespace are never mounted.
  const args = ['--die-with-parent', '--new-session', '--unshare-all', '--share-net', '--clearenv', '--ro-bind', '/usr', '/usr']
  for (const dir of ['/lib', '/lib64']) if (existsSync(dir)) args.push('--ro-bind', dir, dir)
  args.push('--symlink', 'usr/bin', '/bin', '--ro-bind', nodeRoot, '/opt/node', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp')
  for (const file of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/etc/os-release', '/etc/ld.so.cache', '/etc/ssl/certs', '/etc/fonts']) {
    if (existsSync(file)) args.push('--ro-bind', file, file)
  }
  if (env.PILOT_BROWSER_SEED && existsSync(env.PILOT_BROWSER_SEED)) args.push('--ro-bind', realpathSync(env.PILOT_BROWSER_SEED), '/browser-seed')
  args.push('--bind', root, '/work', '--ro-bind', path.join(root, '.git'), '/work/.git')
  args.push('--ro-bind', fileURLToPath(new URL('./branch-pilot-record.mjs', import.meta.url)), '/pilot-record.mjs')
  for (const [key, value] of Object.entries({ PATH: '/opt/node/bin:/usr/bin:/bin', HOME: '/work/.pilot-home', XDG_CACHE_HOME: '/work/.pilot-home/cache', PLAYWRIGHT_BROWSERS_PATH: '/work/.pilot-browsers', CI: 'true', GITHUB_STEP_SUMMARY: '/work/pilot-summary.md' })) args.push('--setenv', key, value)
  for (const key of metadata) if (env[key] !== undefined) args.push('--setenv', key, env[key])
  args.push('--chdir', '/work', '--', ...command)
  return spawnSync('/usr/bin/bwrap', args, { stdio: 'inherit', env: { PATH: '/usr/bin:/bin' } })
}

export function collectReports(source, destination, records = false) {
  const root = path.resolve(source), target = path.resolve(destination)
  if (lstatSync(root).isSymbolicLink() || target === root || target.startsWith(root + path.sep)) throw new Error('Artifact staging must be outside the candidate')
  function copy(relative) {
    const parts = relative.split(path.sep)
    let input = root
    for (const part of parts) {
      input = path.join(input, part)
      if (!existsSync(input) || lstatSync(input).isSymbolicLink()) return
    }
    const stat = lstatSync(input)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(input)) copy(path.join(relative, entry))
    } else if (stat.isFile()) {
      const output = path.join(target, relative)
      mkdirSync(path.dirname(output), { recursive: true })
      copyFileSync(input, output)
    }
  }
  // A candidate can plant symlinks aimed at runner files that do not exist in its namespace.
  // Publish only regular files after its namespace has exited, never its original tree.
  for (const report of reports) copy(report)
  if (records) for (const report of ['pilot-result.json', 'pilot-selection-result.json']) copy(report)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, ...args] = process.argv.slice(2)
  const source = path.join(process.env.GITHUB_WORKSPACE, 'candidate')
  if (mode === 'run') {
    const result = runCandidate(args, source)
    if (result.error) console.error(result.error.message)
    process.exitCode = result.status ?? 1
  } else if (mode === 'collect') collectReports(source, path.join(process.env.RUNNER_TEMP, 'pilot-artifacts'), args.includes('--records'))
  else throw new Error(`Unknown isolation command: ${mode}`)
}
