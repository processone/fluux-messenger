import { captureStorageScope } from '../../utils/storageScope'
import type { StorageBackend } from '../e2ee/PluginStorage'
import type { Element } from '@xmpp/client'
import { getBareJid } from '../jid'
import type { Message, MessageSecurityContext } from '../types'
import type { ModuleDependencies } from './BaseModule'

// The store is the only durable copy until the socket accepts a write.
export async function saveOutboxBytes(storage: StorageBackend, key: string, bytes: Uint8Array, check?: () => void) {
  await withKeychain(check, () => storage.put(key, bytes))
  const committed = await withKeychain(check, () => storage.get(key))
  if (!committed || committed.length !== bytes.length || !bytes.every((byte, i) => committed[i] === byte)) {
    throw new Error('Pending OMEMO text was not fully stored')
  }
}

// A damaged record must neither become retryable nor hide unrelated rows.
// Keep decoding separate from backend errors so a locked store still fails closed.
function decode(bytes: Uint8Array, own: string, peer: string, id: string) {
  try {
    const row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (row?.own !== own || row.peer !== peer || !id || row.id !== id ||
        typeof row.body !== 'string' || !row.body || !Number.isSafeInteger(row.timestamp) ||
        !Number.isFinite(new Date(row.timestamp).getTime()) || row.securityContext?.protocolId !== 'omemo:2' ||
        row.securityContext.trust !== 'verified') return
    const signals: unknown = row.securityContext.cleartextSignalsFrom
    if (signals !== undefined && (!Array.isArray(signals) || !signals.every(jid => typeof jid === 'string'))) return
    const securityContext: MessageSecurityContext = { protocolId: 'omemo:2', trust: 'verified' }
    if (Array.isArray(signals)) securityContext.cleartextSignalsFrom = signals
    return { id, body: row.body as string, timestamp: row.timestamp as number, securityContext }
  } catch {
    return
  }
}

// The native store rejects with this code before it can modify a sealed
// snapshot. Never repeat a transport write, a refusal or an ambiguous failure.
async function withKeychain<T>(check: (() => void) | undefined, operation: () => Promise<T>): Promise<T> {
  if (!check) return operation()
  let delay = 250
  for (;;) {
    check()
    try {
      return await operation()
    } catch (error) {
      const message = error instanceof Error ? error.message : error
      if (typeof message !== 'string' || !message.startsWith('e2ee-keychain-unavailable:')) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 5000)
    }
  }
}

// Individual composer writes have no batch boundary. Keep each text in the
// account's sealed OMEMO store until stream acceptance or reconciliation.
export class PendingTexts {
  private readonly active = new Map<string, symbol>()
  private readonly streams = new WeakMap<object, symbol>()
  private scope = captureStorageScope()
  private lastTime = 0

  constructor(private readonly deps: ModuleDependencies) {}

  private refreshScope() {
    if (!this.scope.isCurrent()) {
      // A returning account must reconcile its previous installation's rows.
      this.active.clear()
      this.scope = captureStorageScope()
    }
  }

  private prefix(own: string, peer: string) {
    return 'fluux/pending-text/v1\0' + JSON.stringify([own, peer]) + '\0'
  }

  // The desktop backend opens the account snapshot even for an absent key.
  // Wait before discovery or ratchet state can touch a locked store.
  async waitForAccess(storage: StorageBackend, check: () => void) {
    await withKeychain(check, () => storage.get('fluux/pending-text/v1'))
    check()
  }

  async stage(peer: string, id: string, body: string, securityContext: MessageSecurityContext, check?: () => void) {
    const storage = this.deps.getOmemoOutboxStorage?.()
    const own = getBareJid(this.deps.getCurrentJid() ?? '')
    if (!storage || !own || !body || securityContext.protocolId !== 'omemo:2') return
    const key = this.prefix(own, peer) + id
    const sm = this.deps.getXmpp()?.streamManagement
    this.refreshScope()
    const stream = (sm && this.streams.get(sm)) ?? Symbol()
    if (sm && !this.streams.has(sm)) {
      this.streams.set(sm, stream)
      sm.on('ack', (stanza: Element) => {
        if (!this.scope.isCurrent() || storage !== this.deps.getOmemoOutboxStorage?.() ||
            stanza.name !== 'message' || !stanza.attrs.to || !stanza.attrs.id) return
        const accepted = this.prefix(own, getBareJid(stanza.attrs.to)) + stanza.attrs.id
        if (this.active.get(accepted) !== stream) return
        this.active.delete(accepted)
        void storage.delete(accepted).catch(() => {})
      })
    }
    const timestamp = Math.max(Date.now(), this.lastTime + 1)
    this.lastTime = timestamp
    this.active.set(key, stream)
    try {
      // A retry reuses the same ID. Moving it to the retry time would
      // reorder the surviving suffix if the history cache also went away.
      const saved = await withKeychain(check, () => storage.get(key))
      if (saved) {
        const previous = decode(saved, own, peer, id)
        if (!previous || previous.body !== body) {
          throw new Error('Pending OMEMO text changed')
        }
        return new Date(previous.timestamp)
      }
      const bytes = new TextEncoder().encode(JSON.stringify({ own, peer, id, body, timestamp, securityContext }))
      await saveOutboxBytes(storage, key, bytes, check)
    } catch (error) {
      if (this.active.get(key) === stream) this.active.delete(key)
      throw error
    }
    return new Date(timestamp)
  }

  async cold(own: string, peer: string) {
    const storage = this.deps.getOmemoOutboxStorage?.()
    if (!storage || !own) return []
    this.refreshScope()
    const prefix = this.prefix(own, peer)
    const rows: Array<{ message: Message; retire: () => Promise<void> }> = []
    for (const key of await storage.list(prefix)) {
      if (this.active.has(key)) continue
      const bytes = await storage.get(key)
      if (!bytes) continue
      if (!key.startsWith(prefix) || this.active.has(key)) continue
      const row = decode(bytes, own, peer, key.slice(prefix.length))
      if (!row) continue
      rows.push({ message: {
        type: 'chat', conversationId: peer, from: own, isOutgoing: true, id: row.id,
        originId: row.id, stanzaId: undefined, body: row.body, timestamp: new Date(row.timestamp), securityContext: row.securityContext,
      }, retire: async () => {
        if (!this.active.has(key)) await storage.delete(key)
      } })
    }
    return rows.sort((a, b) => a.message.timestamp.getTime() - b.message.timestamp.getTime())
  }
}
