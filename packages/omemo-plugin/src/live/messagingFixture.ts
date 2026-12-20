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

class PeerWorker {
  private readonly worker: Worker
  private seq = 0

  constructor(options: PeerOptions) {
    this.worker = new Worker(new URL('./messagingPeer.ts', import.meta.url), { workerData: options })
  }

  request<K extends keyof PeerRequests>(kind: K, input: PeerRequests[K]['input']): Promise<PeerRequests[K]['output']> {
    const seq = ++this.seq
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, value?: PeerRequests[K]['output']) => {
        clearTimeout(timeout)
        this.worker.off('message', onMessage).off('error', onError).off('exit', onExit)
        if (error) reject(error)
        else resolve(value as PeerRequests[K]['output'])
      }
      const onMessage = (reply: { seq: number; error?: string; value?: PeerRequests[K]['output'] }) => {
        if (reply.seq === seq) finish(reply.error ? new Error(`${kind}: ${reply.error}`) : undefined, reply.value)
      }
      const onError = (error: Error) => finish(error)
      const onExit = (code: number) => finish(new Error(`Peer stopped during ${kind} (${code})`))
      const timeout = setTimeout(() => finish(new Error(`Peer command timed out: ${kind}`)), 25_000)
      this.worker.on('message', onMessage).once('error', onError).once('exit', onExit)
      this.worker.postMessage({ seq, kind, input })
    })
  }

  async close(): Promise<void> {
    try { await this.request('disconnect', undefined) } finally { await this.worker.terminate() }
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
