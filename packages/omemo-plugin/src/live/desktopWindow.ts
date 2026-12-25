import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, open, readFile, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const bundle = fileURLToPath(new URL('../../../../apps/fluux/src-tauri/target/omemo-ui/', import.meta.url))

export async function desktopWindow(root: string, scenario:
  | { kind: 'remove'; stale: number; fingerprint: string }
  | { kind: 'recovery'; phone: number; fingerprint: string }
  | { kind: 'approve'; persistent?: boolean; phone: number; fingerprint: string }) {
  const token = await readFile(join(bundle, 'token'), 'utf8')
  const home = await mkdtemp(join(root, 'desktop-'))
  let failure: Error | undefined
  let stage = 'starting'
  let resumed = false
  let stopping = false
  let device = 0
  let ids: string[] = []
  let reply: ((command: object) => void) | undefined
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/' + token || req.headers.host !== '127.0.0.1:45284') {
      res.writeHead(403).end()
      return
    }
    res.setHeader('Access-Control-Allow-Origin', 'tauri://localhost')
    const respond = (data: object) => res.end(JSON.stringify(data))
    try {
      let body = ''
      for await (const chunk of req) body += chunk
      const report = JSON.parse(body)
      stage = report.stage
      if (process.env.OMEMO_ANDROID === 'desktop-crash') console.info('Desktop checkpoint', stage)
      ids = report.ids ?? []
      if (stage === 'boot') respond({ ...scenario, resumed })
      else if (stage === 'failed') {
        failure = new Error('Desktop UI failed at ' + report.current + ' ' + JSON.stringify(report.controls))
        respond({})
      } else {
        if (stage === 'registered') device = report.device
        reply = respond
      }
    } catch { res.writeHead(400).end() }
  })
  server.listen(45284, '127.0.0.1')
  await once(server, 'listening')
  // The runner owns a single disposable mock keychain. No credential path
  // survives launch, and the OS releases the contents after the final close.
  const path = join(home, 'lab-store')
  const store = scenario.kind === 'recovery' || (scenario.kind === 'approve' && scenario.persistent) ? await open(path, 'wx+', 0o600) : undefined
  if (store) await unlink(path)
  function launch() {
    const child = spawn(join(bundle, 'fluux'), [], {
      cwd: home, stdio: store ? ['ignore', 'ignore', 'ignore', store.fd] : 'ignore',
      env: {
        ...process.env, HOME: home, CFFIXED_USER_HOME: home, FLUUX_STARTUP_LAB_HOME: home,
        FLUUX_STARTUP_LAB_RESTART: store ? '1' : undefined,
      },
    })
    child.on('error', error => { failure = error })
    child.on('exit', code => {
      if (!stopping) failure ??= new Error('Desktop exited at ' + stage + ' (' + code + ')')
    })
    return child
  }
  let app = launch()
  async function stop(signal: NodeJS.Signals = 'SIGTERM') {
    stopping = true
    if (app.exitCode === null && app.signalCode === null && app.kill(signal)) await once(app, 'exit')
    server.closeAllConnections()
  }
  return {
    messageIds: () => ids,
    async crash() {
      if (scenario.kind !== 'recovery' || !['written', 'submitted'].includes(stage) || failure) {
        throw failure ?? new Error('Desktop not at crash boundary')
      }
      await stop('SIGKILL')
      if (app.signalCode !== 'SIGKILL') throw new Error('Expected forced application termination')
      stage = 'crashed'
      reply = undefined
    },
    async restart() {
      if (!store || !['done', 'crashed'].includes(stage) || failure) throw failure ?? new Error('Desktop not ready for restart')
      await stop()
      reply = undefined
      stage = 'restarting'
      device = 0
      resumed = true
      stopping = false
      app = launch()
    },
    async wait(expected: string) {
      // A new native process must load the webview, reconnect and reopen
      // its OMEMO store before the registration screen becomes available.
      const attempts = expected === 'registered' && resumed ? 1200 : 600
      for (let i = 0; i < attempts; i++) {
        if (failure) throw failure
        if (stage === expected && reply) return device
        await sleep(100)
      }
      throw new Error('Desktop stalled at ' + stage + ' waiting for ' + expected)
    },
    proceed(command: object = {}) {
      if (!reply) throw new Error('Desktop not waiting')
      reply(command)
      reply = undefined
    },
    async close() {
      server.close()
      try { await stop() } finally { await store?.close() }
    },
  }
}
