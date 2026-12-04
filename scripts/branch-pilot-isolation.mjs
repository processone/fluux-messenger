import { spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const metadata = ['PILOT_EXPECTED_HEAD', 'PILOT_CHECKOUT_HEAD', 'PILOT_STARTED', 'PILOT_RESULT', 'PILOT_BASE', 'PILOT_DISCOVERY', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT']
const reports = ['pilot-files.bin', 'pilot-scope.json', 'pilot-selection.json', 'pilot-discovery.json', 'pilot-tests.json', 'pilot-tests.json.completion.json', 'pilot-modal-keyboard-tests.json', 'pilot-modal-keyboard-tests.json.completion.json', 'pilot-summary.md', 'e2e/playwright-report', 'e2e/playwright-modal-keyboard-report']

function run(command, args, env, inert = false) {
  const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'], env })
  for (const [input, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    const decoder = new StringDecoder('utf8')
    // Actions accepts commands inside a line, so a line prefix alone is not a boundary.
    const write = text => {
      if (!output.write(inert ? text.replaceAll(':', '\\x3a').replaceAll('#', '\\x23') : text)) {
        input.pause()
        output.once('drain', () => input.resume())
      }
    }
    input.on('data', chunk => write(decoder.write(chunk)))
    input.on('end', () => write(decoder.end()))
  }
  return new Promise(resolve => {
    child.once('error', error => resolve({ error }))
    child.once('close', (status, signal) => resolve({ status, signal }))
  })
}

function joinSockets(left, right) {
  left.on('error', () => right.destroy())
  right.on('error', () => left.destroy())
  left.on('close', () => right.destroy())
  right.on('close', () => left.destroy())
  left.pipe(right).pipe(left)
}

async function publicGateway(socket) {
  const blocked = new net.BlockList()
  for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(address, prefix)
  for (const addresses of Object.values(os.networkInterfaces())) for (const address of addresses ?? []) if (address.family === 'IPv4') blocked.addAddress(address.address)
  const sockets = new Set()
  const keep = connection => { sockets.add(connection); connection.on('close', () => sockets.delete(connection)); return connection }
  const server = http.createServer()
  server.on('connection', keep)
  async function target(url) {
    const addresses = await lookup(url.hostname, { family: 4, all: true })
    if (!server.listening || !addresses.length || addresses.some(({ address }) => blocked.check(address))) throw new Error('Public targets only')
    // Connect to the checked numeric address; resolving again would permit DNS rebinding.
    return { host: addresses[0].address, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) }
  }
  server.on('connect', async (request, client, head) => {
    try {
      const address = await target(new URL(`https://${request.url}`))
      const upstream = keep(net.connect(address))
      upstream.on('error', () => client.destroy())
      upstream.once('connect', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.write(head); joinSockets(client, upstream) })
    } catch { client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') }
  })
  server.on('request', async (request, response) => {
    try {
      const url = new URL(request.url)
      if (url.protocol !== 'http:') throw new Error('HTTP proxy target required')
      const address = await target(url)
      const headers = { ...request.headers, host: url.host }
      delete headers['proxy-authorization']
      delete headers['proxy-connection']
      const upstream = http.request({ ...address, method: request.method, path: url.pathname + url.search, headers }, result => {
        response.writeHead(result.statusCode, result.headers); result.pipe(response)
      })
      upstream.on('socket', keep)
      upstream.on('error', () => response.destroy())
      request.on('aborted', () => upstream.destroy())
      request.pipe(upstream)
    } catch { response.writeHead(403); response.end() }
  })
  server.listen(socket)
  await once(server, 'listening')
  return () => { for (const connection of sockets) connection.destroy(); server.close() }
}

async function inside(command) {
  const sockets = new Set()
  const bridge = net.createServer(client => {
    const upstream = net.connect('/pilot-egress.sock')
    for (const socket of [client, upstream]) { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) }
    joinSockets(client, upstream)
  }).listen(0, '127.0.0.1')
  await once(bridge, 'listening')
  const proxy = `http://127.0.0.1:${bridge.address().port}`
  try { return await run(command[0], command.slice(1), { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' }) }
  finally { for (const socket of sockets) socket.destroy(); bridge.close() }
}

export async function runCandidate(command, source, env = process.env) {
  const root = path.resolve(source)
  if (lstatSync(root).isSymbolicLink() || !existsSync(path.join(root, '.git')) || !lstatSync(path.join(root, '.git')).isDirectory()) throw new Error('Candidate needs a normal checkout with its own Git directory')
  const nodeRoot = path.resolve(path.dirname(realpathSync(process.execPath)), '..')
  // The runner's home, temporary files, runtime credentials and process namespace are never mounted.
  const args = ['--die-with-parent', '--new-session', '--unshare-all', '--clearenv', '--ro-bind', '/usr', '/usr']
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
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'pilot-egress-'))
  let close
  try {
    const socket = path.join(temporary, 'public.sock')
    close = await publicGateway(socket)
    args.push('--ro-bind', socket, '/pilot-egress.sock', '--ro-bind', fileURLToPath(import.meta.url), '/pilot-isolation.mjs')
    args.push('--chdir', '/work', '--', 'node', '/pilot-isolation.mjs', 'inside', ...command)
    return await run('/usr/bin/bwrap', args, { PATH: '/usr/bin:/bin' }, true)
  } finally { close?.(); await rm(temporary, { recursive: true, force: true }) }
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
  if (mode === 'run' || mode === 'inside') {
    const result = mode === 'inside' ? await inside(args) : await runCandidate(args, path.join(process.env.GITHUB_WORKSPACE, 'candidate'))
    if (result.error) console.error(result.error.message)
    process.exitCode = result.status ?? 1
  } else if (mode === 'collect') collectReports(path.join(process.env.GITHUB_WORKSPACE, 'candidate'), path.join(process.env.RUNNER_TEMP, 'pilot-artifacts'), args.includes('--records'))
  else throw new Error(`Unknown isolation command: ${mode}`)
}
