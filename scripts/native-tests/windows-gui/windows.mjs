import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdir, readFile, writeFile, rm, access, realpath } from 'node:fs/promises'
import { appendFileSync, closeSync, openSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkBuild, checkJourney, cleanupProfiles, driverVersion, encodedPowerShell, features, gitBlobId, identity, parseOptions, psLiteral, sha256 } from './common.mjs'
import { confirmWorkspaceStopped, leaseFile, requireWorkspaceJob } from './workspace.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ps = script => execFileSync('powershell.exe', encodedPowerShell(`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; ${script}`), { encoding: 'utf8', timeout: 30000 }).trim()
let buildLog
let workspaceLease
let internalWorker = false
let jobMayHaveStarted = false
let jobShutdownConfirmed = false
const invoke = (program, args, cwd) => {
  const output = buildLog ? openSync(buildLog, 'a') : undefined
  try {
    // The Win32 root has no redirected console handles; give each build command its own log handle.
    const result = spawnSync(program, args, { cwd, stdio: output === undefined ? 'inherit' : ['ignore', output, output], timeout: 3600000,
      env: { ...process.env, CARGO_BUILD_JOBS: '2', FLUUX_ANOMALY: '1' } })
    if (result.error) throw result.error
    assert.equal(result.status, 0, `${program} failed: ${result.status}`)
  } finally { if (output !== undefined) closeSync(output) }
}
const npm = (args, cwd) => invoke('cmd.exe', ['/d', '/s', '/c', `npm.cmd ${args.join(' ')}`], cwd)
const runtimeVersion = () => ps(`Get-ItemProperty 'HKCU:\\Software\\Microsoft\\EdgeUpdate\\Clients\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\*' -ErrorAction SilentlyContinue | Where-Object name -Like '*WebView*' | Select-Object -First 1 -ExpandProperty pv`)

async function ownedJob({ script, args, workspace, env = process.env, cancelFile, record, timeout }) {
  const argv = [script, ...args]
  assert.ok(argv.every(value => !value.includes('"')), 'Windows arguments must not contain quote characters')
  const command = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Add-Type -Path ${psLiteral(join(here, 'OwnedJob.cs'))}; $job=[FluuxOwnedJob]::new(); $code=1; try { $job.Start(${psLiteral(process.execPath)}, ${psLiteral(argv.map(value => `"${value}"`).join(' '))}, ${psLiteral(workspace)}); $code=$job.Wait(${timeout}, ${psLiteral(cancelFile)}) } finally { try { $job.Stop(); @{remaining=$job.ActiveProcesses();worker=$job.ProcessId;exit=$code;cancelled=$job.Cancelled} | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath ${psLiteral(record)} } finally { $job.Dispose() } }; exit $code`
  await requireWorkspaceJob(workspaceLease)
  jobMayHaveStarted = true
  jobShutdownConfirmed = false
  let child
  let exit
  try {
    child = spawn('powershell.exe', encodedPowerShell(command), { env, stdio: 'inherit' })
    exit = await once(child, 'exit')
  } catch (error) {
    if (!child?.pid) jobMayHaveStarted = false
    throw error
  }
  const [code, signal] = exit
  assert.equal(signal, null)
  const job = JSON.parse((await readFile(record, 'utf8')).replace(/^\uFEFF/, ''))
  assert.equal(job.remaining, 0, 'Owned job still contains processes')
  jobShutdownConfirmed = true
  return { code, shutdownConfirmed: true }
}

async function build(workspace) {
  const source = join(workspace, 'source')
  await mkdir(source)
  const archive = join(workspace, 'source.tar')
  const archiveSha256 = sha256(await readFile(archive))
  invoke('tar.exe', ['-xf', archive, '-C', source], workspace)
  await rm(archive)
  const version = runtimeVersion()
  assert.match(version, /^\d+\.\d+\.\d+\.\d+$/)
  const tools = join(workspace, 'tools')
  invoke('cargo.exe', ['install', 'tauri-driver', '--locked', '--version', driverVersion, '--root', tools], workspace)
  const edge = join(tools, 'edge')
  await mkdir(edge)
  const zip = join(tools, 'edge.zip')
  const response = await fetch(`https://msedgedriver.microsoft.com/${version}/edgedriver_win64.zip`, { signal: AbortSignal.timeout(120000) })
  assert.equal(response.ok, true, `No matching Edge driver for WebView2 ${version}`)
  await writeFile(zip, Buffer.from(await response.arrayBuffer()))
  ps(`Expand-Archive -LiteralPath ${psLiteral(zip)} -DestinationPath ${psLiteral(edge)}`)
  await rm(zip)
  // The installed compiler carries CMake even when its optional directory is not on PATH.
  const vswhere = join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe')
  const cmake = ps(`& ${psLiteral(vswhere)} -latest -products * -find 'Common7\\IDE\\CommonExtensions\\Microsoft\\CMake\\CMake\\bin\\cmake.exe'`)
  if (cmake) process.env.PATH = `${dirname(cmake)};${process.env.PATH}`
  npm(['ci'], source)
  npm(['run', 'build:sdk'], source)
  const appRoot = join(source, 'apps/fluux')
  invoke(process.execPath, ['scripts/tauri.mjs', 'build', '--debug', '--no-bundle', '--config', 'src-tauri/tauri.dev.conf.json', '--config', 'src-tauri/tauri.windows-gui.conf.json'], appRoot)
  const app = join(appRoot, 'src-tauri/target/debug/fluux.exe')
  const { commit } = JSON.parse(await readFile(join(workspace, 'source.json'), 'utf8'))
  const config = JSON.parse(await readFile(join(appRoot, 'src-tauri/tauri.windows-gui.conf.json'), 'utf8'))
  assert.equal(config.identifier, identity)
  assert.deepEqual(config.build.features, features)
  await writeFile(`${app}.windows-gui-build.json`, JSON.stringify({
    commit, version: JSON.parse(await readFile(join(appRoot, 'src-tauri/tauri.conf.json'), 'utf8')).version,
    identity, features, bundled: false, archiveSha256, sha256: sha256(await readFile(app)),
  }, null, 2), { flag: 'wx' })
}

async function inventory(workspace, expectedCommit) {
  const app = join(workspace, 'source/apps/fluux/src-tauri/target/debug/fluux.exe')
  assert.equal(JSON.parse(await readFile(join(workspace, 'source.json'), 'utf8')).commit, expectedCommit)
  const build = await checkBuild(app, expectedCommit)
  const driver = join(workspace, 'tools/bin/tauri-driver.exe')
  const edge = join(workspace, 'tools/edge/msedgedriver.exe')
  await access(driver); await access(edge)
  const crates = JSON.parse(await readFile(join(workspace, 'tools/.crates2.json'), 'utf8'))
  assert.ok(Object.keys(crates.installs).some(key => key.startsWith(`tauri-driver ${driverVersion} `)))
  const webview = runtimeVersion()
  const edgeVersion = execFileSync(edge, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim()
  assert.equal(edgeVersion.match(/\d+\.\d+\.\d+\.\d+/)?.[0], webview, 'Rebuild tools after a WebView2 update')
  const roots = JSON.parse(ps(`@([Environment]::GetFolderPath('ApplicationData'),[Environment]::GetFolderPath('LocalApplicationData')) | ConvertTo-Json -Compress`))
  const nativeProfiles = [...new Set(roots.map(root => join(root, identity)))]
  const desktop = ps(`Add-Type -Path ${psLiteral(join(here, 'OwnedJob.cs'))}; [FluuxOwnedJob]::CheckDesktop(); [System.Diagnostics.Process]::GetCurrentProcess().SessionId`)
  return { app, build, driver, driverVersion, edge, edgeVersion, webview, nativeProfiles, desktopSession: Number(desktop), node: process.version, os: ps(`[Environment]::OSVersion.Version.ToString()`) }
}

async function port() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const value = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return value
}

async function loadJourney(file) {
  const journey = checkJourney(JSON.parse(await readFile(file, 'utf8')))
  // In run mode this file executes from the workspace export, so the module resolves inside reviewed source.
  const source = await realpath.native(resolve(here, '../../..'))
  const module = join(source, ...journey.module.split('/'))
  // A link or junction anywhere on the way would import a file other than the one checked here.
  assert.equal(await realpath.native(module), module, 'Journey module must be a file of the source export itself')
  assert.match(journey.blob, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, 'The launcher must name the committed journey blob')
  assert.equal(gitBlobId(await readFile(module), journey.blob.length === 64 ? 'sha256' : 'sha1'), journey.blob,
    'Journey module differs from the reviewed commit')
  await access(journey.ca)
  return { ...journey, module: pathToFileURL(module).href, webdriver: pathToFileURL(join(source, 'scripts/native-tests/linux-gui/webdriver.mjs')).href }
}

async function run(workspace, evidence, fail, expectedCommit, journeyFile) {
  const journey = journeyFile ? await loadJourney(journeyFile) : undefined
  const info = await inventory(workspace, expectedCommit)
  await writeFile(join(evidence, 'identity.json'), JSON.stringify(info, null, 2), { flag: 'wx' })
  const owned = []
  const token = randomUUID()
  const profile = join(workspace, `profile-${token}`)
  const config = join(evidence, 'run.json')
  let supervisorCode
  let shutdownConfirmed = false
  let runError
  try {
    for (const path of [...info.nativeProfiles, profile]) {
      // Exclusive creation refuses existing user data, including leftovers from an interrupted run.
      await mkdir(path)
      owned.push(path)
      await writeFile(join(path, '.gui-test-owner'), token, { flag: 'wx' })
    }
    const driverPort = await port()
    let nativePort = await port()
    while (nativePort === driverPort) nativePort = await port()
    await writeFile(config, JSON.stringify({ ...info, profile, evidence, driverPort, nativePort, fail, journey }))
    const env = { ...process.env, FLUUX_GUI_TEST_TOKEN: token, WEBVIEW2_USER_DATA_FOLDER: join(profile, 'webview') }
    if (journey) {
      // rustls-native-certs reads these instead of the Windows stores, so the disposable CA is the only trust root.
      // Windows names are case-insensitive, so an inherited variant in any case would still add roots.
      for (const name of Object.keys(env)) if (/^SSL_CERT_(?:FILE|DIR)$/i.test(name)) delete env[name]
      env.SSL_CERT_FILE = journey.ca
    }
    // Inline commands work under Restricted script policy; no execution-policy setting is changed.
    const result = await ownedJob({ script: join(here, 'worker.mjs'), args: [config], workspace, env,
      cancelFile: join(evidence, 'cancel'), record: join(evidence, 'job.json'), timeout: journey ? journey.deadlineSeconds * 1000 : 150000 })
    supervisorCode = result.code
    shutdownConfirmed = result.shutdownConfirmed
    assert.equal(supervisorCode, 0, 'Windows smoke failed; inspect worker-result.json and native.log')
  } catch (error) { runError = error; throw error } finally {
    const cleanup = await cleanupProfiles(owned, token, !jobMayHaveStarted || shutdownConfirmed)
    await writeFile(join(evidence, 'cleanup.json'), JSON.stringify({ ...cleanup, owned, supervisorCode,
      workerMayHaveStarted: jobMayHaveStarted, shutdownConfirmed, error: cleanup.errors.length ? 'Some owned profiles were retained; inspect errors' : null }, null, 2))
    if (cleanup.errors.length && !runError) throw new Error('Profile cleanup failed; inspect cleanup.json')
  }
}

async function main() {
  assert.equal(process.platform, 'win32', 'The Windows worker requires native Windows Node')
  const [mode, ...args] = process.argv.slice(2)
  internalWorker = mode === 'build-worker'
  const options = parseOptions(args, { '--workspace': 'path', '--evidence': 'path', '--fail-after-session': 'flag', '--commit': 'value', '--lease-token': 'value', '--journey': 'path' })
  const workspace = resolve(options['--workspace'])
  workspaceLease = { file: leaseFile(workspace), token: options['--lease-token'] }
  await requireWorkspaceJob(workspaceLease)
  if (mode === 'build') {
    let result
    try {
      result = await ownedJob({ script: fileURLToPath(import.meta.url), args: ['build-worker', '--workspace', workspace, '--lease-token', workspaceLease.token], workspace,
        cancelFile: join(workspace, 'build.cancel'), record: join(workspace, 'build-job.json'), timeout: 3600000 })
    } finally {
      try { process.stdout.write(await readFile(join(workspace, 'build.log'))) } catch (error) {
        if (error.code !== 'ENOENT') throw error
        console.error('The build worker did not create build.log')
      }
    }
    assert.equal(result.code, 0, 'Windows build failed; inspect build.log and build-job.json')
    return
  }
  if (mode === 'build-worker') {
    buildLog = join(workspace, 'build.log')
    await writeFile(buildLog, '', { flag: 'wx' })
    return build(workspace)
  }
  if (mode === 'preflight') { console.log(JSON.stringify(await inventory(workspace, options['--commit']), null, 2)); return }
  assert.equal(mode, 'run')
  await run(workspace, resolve(options['--evidence']), options['--fail-after-session'] ?? false, options['--commit'], options['--journey'] && resolve(options['--journey']))
}
main().catch(error => {
  if (buildLog) appendFileSync(buildLog, `${error.stack}\n`)
  else console.error(error.stack)
  process.exitCode = 1
}).finally(async () => {
  // The inner build worker cannot certify its own job's shutdown.
  if (workspaceLease && !internalWorker && (!jobMayHaveStarted || jobShutdownConfirmed)) await confirmWorkspaceStopped(workspaceLease)
})
