import { expect } from 'vitest'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { PeerOptions, PeerRequests, Protocol } from './messagingPeer'

export function loopbackWebSocket(value: string | undefined): string | undefined {
  if (!value) return undefined
  const url = new URL(value)
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
    throw new Error('OMEMO_LIVE_WS must be an uncredentialed ws://127.0.0.1 URL for a disposable server')
  }
  return url.href
}

const asError = (reason: unknown): Error => reason instanceof Error ? reason : new Error(String(reason))

class PeerWorker {
  private readonly worker: Worker
  private seq = 0
  private terminalError?: Error
  private readonly pending = new Map<number, (error?: Error, value?: unknown) => void>()

  constructor(options: PeerOptions) {
    this.worker = new Worker(new URL('./messagingPeer.ts', import.meta.url), { workerData: options })
    this.worker.on('message', ({ seq, error, value }: { seq: number; error?: string; value?: unknown }) => {
      this.pending.get(seq)?.(error ? new Error(error) : undefined, value)
    })
    this.worker.once('error', (error) => this.stop(asError(error)))
    this.worker.once('exit', (code) => this.stop(new Error(`Peer worker exited (${code})`)))
  }

  private stop(error: Error): void {
    this.terminalError ??= error
    for (const complete of this.pending.values()) complete(this.terminalError)
  }

  request<K extends keyof PeerRequests>(kind: K, input: PeerRequests[K]['input']): Promise<PeerRequests[K]['output']> {
    if (this.terminalError) return Promise.reject(this.terminalError)
    const seq = ++this.seq
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timeout)
        this.pending.delete(seq)
        if (error) reject(new Error(`${kind}: ${error.message}`, { cause: error }))
        else resolve(value as PeerRequests[K]['output'])
      }
      // A suspended recovery can span the Android client's reconnect backoff.
      const waitForPhone = kind === 'reconcile' && ['server-restart', 'server-crash', 'receipt-restart'].includes(process.env.OMEMO_ANDROID ?? '')
      const timeout = setTimeout(() => finish(new Error('Peer command timed out')), waitForPhone ? 150_000 : 25_000)
      this.pending.set(seq, finish)
      try { this.worker.postMessage({ seq, kind, input }) } catch (error) { finish(asError(error)) }
    })
  }

  async crash(): Promise<void> {
    await this.worker.terminate()
  }

  async close(): Promise<void> {
    try {
      if (!this.terminalError) await this.request('disconnect', undefined)
    } finally { await this.worker.terminate() }
  }
}

type PeerCommands = {
  [K in Exclude<keyof PeerRequests, 'connect' | 'disconnect'>]:
    (...input: PeerRequests[K]['input'] extends undefined ? [] : [PeerRequests[K]['input']]) => Promise<PeerRequests[K]['output']>
}

export type LivePeer = PeerRequests['connect']['output'] & PeerCommands & { logout: () => Promise<void>; crash: () => Promise<void> }

// Keep the same worker, connection and original send promises throughout.
// Restoring access is the only stimulus after observing repeated failed reads.
export async function unlockBurst(sender: LivePeer, to: string, bodies: string[], whileLocked: () => Promise<void>) {
  const from = await sender.sentCursor()
  await sender.keychain('lock')
  const pending = sender.burst({ to, bodies })
  try {
    await expect.poll(() => sender.keychain('status')).toBeGreaterThanOrEqual(2)
    expect(await sender.sentSince({ from, to, allow: '' })).toBe(0)
    await whileLocked()
  } finally {
    await sender.keychain('unlock')
  }
  const sent = await pending
  expect(new Set(sent.ids).size).toBe(bodies.length)
  expect(sent.wireIds).toEqual(sent.ids)
  return sent
}

export function liveMessagingFixture(ws: string) {
  const workers = new Set<PeerWorker>()
  const installations = new Map<string, { directory: string; peer?: PeerWorker }>()
  let root: string | undefined

  async function closePeer(worker: PeerWorker, crash = false) {
    if (!workers.delete(worker)) return
    try { await (crash ? worker.crash() : worker.close()) } finally {
      for (const installation of installations.values()) {
        if (installation.peer === worker) installation.peer = undefined
      }
    }
  }

  return {
    async connect(user: string, resource: string, formats: Protocol[], options: {
      stateRoot?: string; desktopOutbox?: boolean; reuseDeviceId?: number; opportunistic?: boolean; manualArchive?: boolean; rotationClock?: number
      legacyRotation?: boolean
      rejectInitialRotationPublish?: boolean
    } = {}): Promise<LivePeer> {
      const key = `${user}/${resource}`
      let installation = installations.get(key)
      if (options.stateRoot && !installation) {
        root ??= await mkdtemp(join(options.stateRoot, 'omemo-installations-'))
        const directory = join(root, String(installations.size))
        await mkdir(directory, { mode: 0o700 })
        installation = { directory }
        installations.set(key, installation)
      }
      if (installation?.peer) throw new Error('Log out before reopening an installation')
      const worker = new PeerWorker({ ws, user, resource, formats, directory: installation?.directory, desktopOutbox: options.desktopOutbox,
        reuseDeviceId: options.reuseDeviceId, opportunistic: options.opportunistic, manualArchive: options.manualArchive,
        legacyRotation: options.legacyRotation, rotationClock: options.rotationClock, rejectInitialRotationPublish: options.rejectInitialRotationPublish })
      workers.add(worker)
      if (installation) installation.peer = worker
      const identity = await worker.request('connect', undefined)
      return {
        ...identity,
        send: (input) => worker.request('send', input),
        deliveryReceipts: (input) => worker.request('deliveryReceipts', input),
        claims: () => worker.request('claims', undefined),
        recovery: (input) => worker.request('recovery', input),
        outbox: (input) => worker.request('outbox', input),
        importOutbox: (input) => worker.request('importOutbox', input),
        retireOutbox: (input) => worker.request('retireOutbox', input),
        reconcile: (input) => worker.request('reconcile', input),
        keychain: (input) => worker.request('keychain', input),
        burst: (input) => worker.request('burst', input),
        wait: (input) => worker.request('wait', input),
        slot: (input) => worker.request('slot', input),
        attachment: (input) => worker.request('attachment', input),
        incomingId: (input) => worker.request('incomingId', input),
        observe: (input) => worker.request('observe', input),
        receivedIds: (from) => worker.request('receivedIds', from),
        sentCursor: () => worker.request('sentCursor', undefined),
        sentSince: (input) => worker.request('sentSince', input),
        focus: (input) => worker.request('focus', input),
        archive: (input) => worker.request('archive', input),
        timeline: (input) => worker.request('timeline', input),
        trust: (input) => worker.request('trust', input),
        decide: (input) => worker.request('decide', input),
        previousTrust: (input) => worker.request('previousTrust', input),
        publishBoth: () => worker.request('publishBoth', undefined),
        fault: (input) => worker.request('fault', input),
        retireLegacy: (input) => worker.request('retireLegacy', input),
        publication: (input) => worker.request('publication', input),
        mask: (input) => worker.request('mask', input),
        bundle: (input) => worker.request('bundle', input),
        legacyRotation: (input) => worker.request('legacyRotation', input),
        legacyExchange: (input) => worker.request('legacyExchange', input),
        rotationFault: (input) => worker.request('rotationFault', input),
        rotationSnapshot: () => worker.request('rotationSnapshot', undefined),
        rotateAt: (input) => worker.request('rotateAt', input),
        network: (input) => worker.request('network', input),
        reconnectAt: (input) => worker.request('reconnectAt', input),
        holdFirst: (input) => worker.request('holdFirst', input),
        releaseFirst: (input) => worker.request('releaseFirst', input),
        disable: () => worker.request('disable', undefined),
        enable: (input) => worker.request('enable', input),
        logout: () => closePeer(worker),
        crash: () => closePeer(worker, true),
      }
    },
    async eraseLoggedOutInstallation(user: string, resource: string): Promise<void> {
      const installation = installations.get(`${user}/${resource}`)
      if (!installation || installation.peer) throw new Error('Only a logged-out disposable installation can be erased')
      await rm(installation.directory, { recursive: true })
      await mkdir(installation.directory, { mode: 0o700 })
    },
    async close(): Promise<void> {
      const results = await Promise.allSettled([...workers].map(worker => closePeer(worker)))
      if (root) await rm(root, { recursive: true, force: true })
      for (const result of results) if (result.status === 'rejected') throw result.reason
    },
  }
}
