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
      const timeout = setTimeout(() => finish(new Error('Peer command timed out')), 25_000)
      this.pending.set(seq, finish)
      try { this.worker.postMessage({ seq, kind, input }) } catch (error) { finish(asError(error)) }
    })
  }

  async close(): Promise<void> {
    try {
      if (!this.terminalError) await this.request('disconnect', undefined)
    } finally { await this.worker.terminate() }
  }
}

export interface LivePeer {
  jid: string
  device: number
  send: (input: PeerRequests['send']['input']) => Promise<PeerRequests['send']['output']>
  wait: (input: PeerRequests['wait']['input']) => Promise<PeerRequests['wait']['output']>
  observe: (input: PeerRequests['observe']['input']) => Promise<PeerRequests['observe']['output']>
}

export function liveMessagingFixture(ws: string) {
  const workers: PeerWorker[] = []
  return {
    async connect(user: string, resource: string, formats: Protocol[]): Promise<LivePeer> {
      const worker = new PeerWorker({ ws, user, resource, formats })
      workers.push(worker)
      const identity = await worker.request('connect', undefined)
      return {
        ...identity,
        send: (input) => worker.request('send', input),
        wait: (id) => worker.request('wait', id),
        observe: (input) => worker.request('observe', input),
      }
    },
    async close(): Promise<void> {
      const results = await Promise.allSettled(workers.splice(0).map((worker) => worker.close()))
      for (const result of results) if (result.status === 'rejected') throw result.reason
    },
  }
}
