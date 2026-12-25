import type { StorageBackend } from '../e2ee/PluginStorage'
import type { Element } from '@xmpp/client'
import { getBareJid } from '../jid'
import { NS_CARBONS, NS_DELAY, NS_EME, NS_FORWARD, NS_MAM, NS_MUC_USER, NS_RECEIPTS, NS_STANZA_ID } from '../namespaces'

// A receipt is a peer delivery signal, not proof of decryption. Keep only a
// bounded window across reconnects. Missing evidence always blocks a known gap.
export class BurstReceipts {
  private requests = new Map<string, boolean>()
  private account?: string
  private backend?: StorageBackend
  private pending = Promise.resolve()
  private queuedAccount?: string
  private queuedBackend?: StorageBackend
  private static readonly limit = 1024

  constructor(private readonly storage: () => StorageBackend | undefined) {}

  // Stanza handling is synchronous. Serialize cold loading and mutations so
  // a request immediately followed by its receipt cannot overwrite the ack.
  private enqueue(own: string, update?: () => boolean) {
    const backend = this.storage()
    // A previous account's failure must not block an independent store.
    const sameScope = own === this.queuedAccount && backend === this.queuedBackend
    this.queuedAccount = own
    this.queuedBackend = backend
    const previous = sameScope ? this.pending : this.pending.catch(() => {})
    const operation = previous.then(async () => {
      const key = 'fluux/burst-receipts/v1\0' + own
      if (this.account !== own || this.backend !== backend) {
        const bytes = await backend?.get(key)
        const rows: unknown = bytes ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) : []
        const loaded = new Map<string, boolean>()
        if (!Array.isArray(rows) || rows.length > BurstReceipts.limit) throw new Error('Invalid receipt storage')
        for (const row of rows) {
          if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' ||
              typeof row[1] !== 'boolean' || loaded.has(row[0])) throw new Error('Invalid receipt entry')
          const parts = JSON.parse(row[0])
          if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== own ||
              !parts.every(part => typeof part === 'string' && part.length)) throw new Error('Invalid receipt scope')
          loaded.set(row[0], row[1])
        }
        this.requests = loaded
        this.account = own
        this.backend = backend
      }
      if (update?.() && backend) {
        await backend.put(key, new TextEncoder().encode(JSON.stringify([...this.requests])))
      }
    })
    // A failed read-only restore can be retried after unlock. A failed
    // mutation still blocks this scope from using a partial snapshot.
    this.pending = update ? operation : operation.catch(() => previous)
    void this.pending.catch(() => {})
    return operation
  }

  flush() {
    return this.pending
  }

  restore(own: string) {
    return this.enqueue(own)
  }

  request(own: string, peer: string, id: string) {
    if (!own || !peer || !id || own === peer) return
    const key = JSON.stringify([own, peer, id])
    this.enqueue(own, () => {
      if (this.requests.has(key)) return false
      this.requests.set(key, false)
      if (this.requests.size > BurstReceipts.limit) this.requests.delete(this.requests.keys().next().value!)
      return true
    })
  }

  requested(own: string, peer: string, id: string) {
    return this.requests.has(JSON.stringify([own, peer, id]))
  }

  confirmed(own: string, peer: string, id: string) {
    return this.requests.get(JSON.stringify([own, peer, id])) === true
  }

  // Called after Chat has validated the XEP-0280 wrapper. A sent carbon
  // lets another installation correlate the corresponding receipt carbon.
  observe(stanza: Element, own: string, sentCarbon: boolean) {
    const { type, id, from, to } = stanza.attrs
    if (!own || !from || !to || (type && type !== 'chat' && type !== 'normal') ||
        stanza.getChild('delay', NS_DELAY) || stanza.getChild('x', NS_MUC_USER) ||
        stanza.getChild('result', NS_MAM) || stanza.getChild('forwarded', NS_FORWARD) ||
        stanza.getChild('sent', NS_CARBONS) || stanza.getChild('received', NS_CARBONS)) return

    if (sentCarbon) {
      if (id && getBareJid(from) === own && stanza.getChild('request', NS_RECEIPTS) &&
          stanza.getChild('origin-id', NS_STANZA_ID)?.attrs.id === id && stanza.getChild('encryption', NS_EME)) {
        this.request(own, getBareJid(to), id)
      }
      return
    }
    if (!stanza.getChild('received', NS_RECEIPTS)) return
    const receipts = stanza.getChildren('received', NS_RECEIPTS)
    if (receipts.length !== 1 || getBareJid(to) !== own || stanza.getChild('request', NS_RECEIPTS) ||
        stanza.getChild('body') || stanza.getChild('encrypted')) return
    const received = receipts[0].attrs.id
    if (!received) return
    const key = JSON.stringify([own, getBareJid(from), received])
    this.enqueue(own, () => {
      if (this.requests.get(key) !== false) return false
      this.requests.set(key, true)
      return true
    })
  }
}
