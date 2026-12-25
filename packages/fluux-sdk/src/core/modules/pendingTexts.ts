import type { Element } from '@xmpp/client'
import { getBareJid } from '../jid'
import type { Message, MessageSecurityContext } from '../types'
import type { ModuleDependencies } from './BaseModule'

// Individual composer writes have no batch boundary. Keep each text in the
// account's sealed OMEMO store until stream acceptance or reconciliation.
export class PendingTexts {
  private readonly active = new Set<string>()
  private readonly watched = new WeakSet<object>()
  private lastTime = 0

  constructor(private readonly deps: ModuleDependencies) {}

  private prefix(own: string, peer: string) {
    return 'fluux/pending-text/v1\0' + JSON.stringify([own, peer]) + '\0'
  }

  async stage(peer: string, id: string, body: string, securityContext: MessageSecurityContext) {
    const storage = this.deps.getOmemoOutboxStorage?.()
    const own = getBareJid(this.deps.getCurrentJid() ?? '')
    if (!storage || !own || !body || securityContext.protocolId !== 'omemo:2') return
    const key = this.prefix(own, peer) + id
    const sm = this.deps.getXmpp()?.streamManagement
    if (sm && !this.watched.has(sm)) {
      this.watched.add(sm)
      sm.on('ack', (stanza: Element) => {
        if (stanza.name !== 'message' || !stanza.attrs.to || !stanza.attrs.id) return
        const accepted = this.prefix(own, getBareJid(stanza.attrs.to)) + stanza.attrs.id
        if (this.active.delete(accepted)) void storage.delete(accepted).catch(() => {})
      })
    }
    const timestamp = Math.max(Date.now(), this.lastTime + 1)
    this.lastTime = timestamp
    this.active.add(key)
    try {
      // A retry reuses the same ID. Moving it to the retry time would
      // reorder the surviving suffix if the history cache also went away.
      const saved = await storage.get(key)
      if (saved) {
        const previous = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(saved))
        if (previous.own !== own || previous.peer !== peer || previous.id !== id ||
            previous.body !== body || !Number.isSafeInteger(previous.timestamp)) {
          throw new Error('Pending OMEMO text changed')
        }
        return new Date(previous.timestamp)
      }
      await storage.put(key, new TextEncoder().encode(JSON.stringify({ own, peer, id, body, timestamp, securityContext })))
    } catch (error) {
      this.active.delete(key)
      throw error
    }
    return new Date(timestamp)
  }

  async cold(own: string, peer: string) {
    const storage = this.deps.getOmemoOutboxStorage?.()
    if (!storage || !own) return []
    const prefix = this.prefix(own, peer)
    const rows: Array<{ message: Message; retire: () => Promise<void> }> = []
    for (const key of await storage.list(prefix)) {
      if (this.active.has(key)) continue
      const bytes = await storage.get(key)
      if (!bytes) continue
      const row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (row?.own !== own || row.peer !== peer || typeof row.id !== 'string' || !row.id ||
          prefix + row.id !== key || typeof row.body !== 'string' || !row.body ||
          !Number.isSafeInteger(row.timestamp) || row.securityContext?.protocolId !== 'omemo:2') continue
      rows.push({ message: {
        type: 'chat', conversationId: peer, from: own, isOutgoing: true, id: row.id,
        originId: row.id, stanzaId: undefined, body: row.body, timestamp: new Date(row.timestamp), securityContext: row.securityContext,
      }, retire: () => storage.delete(key) })
    }
    return rows.sort((a, b) => a.message.timestamp.getTime() - b.message.timestamp.getTime())
  }
}
