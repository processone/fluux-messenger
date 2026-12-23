/**
 * Drives the real Chat and MAM modules, store bindings, chat store and message
 * cache against one conversation, for tests of what may change an encrypted message.
 */
import { vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { xml, type Element } from '@xmpp/client'
import { chatStore } from './chatStore'
import { createStoreBindings, type StoreRefs } from '../bindings/storeBindings'
import type { SDKEventSource } from '../core/types/eventSource'
import { Chat } from '../core/modules/Chat'
import { MAM } from '../core/modules/MAM'
import type { ModuleDependencies } from '../core/modules/BaseModule'
import { createPresenceReader } from '../core/presenceReader'
import { E2EEManager, InMemoryStorageBackend, type XMPPPrimitives } from '../core/e2ee'
import { DummyPlaintextPlugin } from '../core/e2ee/DummyPlaintextPlugin'
import { createDefaultStoreBindings } from '../core/defaultStoreBindings'
import { roomStore } from './roomStore'
import { connectionStore } from './connectionStore'
import { rosterStore } from './rosterStore'
import type { SDKEvents } from '../core/types/sdk-events'
import type { Message, MessageSecurityContext } from '../core/types'
import { type StoredMessage } from '../core/types/message-internal'
import * as cache from '../utils/messageCache'
import { _clearRetractedIdentitiesForTesting } from '../utils/retractedIdentities'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { _resetForTesting } from './shared/throttledStorage'
import { _clearAllTransientForTesting } from './shared/transientUnread'

export const OWN = 'alice@example.org'
export const PEER = 'bob@example.org'
export const authenticatedDevice = { jid: PEER, deviceId: '7', fingerprint: 'ab'.repeat(32) }
export const verified = (protocolId: string): MessageSecurityContext => ({ protocolId, trust: 'verified' })

export const original = (extra: Partial<Message> = {}): Message => ({
  type: 'chat', id: 'enc-1', stanzaId: 'arch-1', originId: undefined, conversationId: PEER, from: PEER,
  body: 'genuine', timestamp: new Date('2026-12-20T10:00:00Z'), isOutgoing: false, ...extra,
})
export const resident = () => chatStore.getState().messages.get(PEER) ?? []
export const stored = () => cache.getMessages('chat', PEER, {}) as Promise<StoredMessage[]>

/** Database work under way, and how much was ever started. */
const pendingWork = new Set<IDBTransaction | IDBOpenDBRequest>()
let startedWork = 0
function trackWork<T extends IDBTransaction | IDBOpenDBRequest>(work: T, ends: string[]): T {
  startedWork++
  pendingWork.add(work)
  for (const end of ends) work.addEventListener(end, () => pendingWork.delete(work))
  return work
}
const { open } = IDBFactory.prototype
IDBFactory.prototype.open = function (...args) {
  return trackWork(Reflect.apply(open, this, args), ['success', 'error'])
}
const { transaction } = IDBDatabase.prototype
IDBDatabase.prototype.transaction = function (...args) {
  return trackWork(Reflect.apply(transaction, this, args), ['complete', 'abort'])
}

/**
 * Resolves once the stores and the cache have nothing left to do, however long that takes.
 * They work without telling their caller, but every step is a database transaction, or follows
 * from one either at once or after a timer of zero. So they are done when none is open and a
 * later timer of zero finds that none was started in between.
 */
export async function settle(): Promise<void> {
  let seen: number
  do {
    seen = startedWork
    await new Promise<void>(resolve => setTimeout(resolve, 0))
  } while (pendingWork.size > 0 || startedWork !== seen)
}

let detach: () => void

export function harness(manager: E2EEManager | null = null) {
  const handlers = new Map<keyof SDKEvents, (payload: never) => void>()
  const source: SDKEventSource = {
    subscribe(event, handler) {
      handlers.set(event, handler as (payload: never) => void)
      return () => { handlers.delete(event) }
    },
  }
  detach = createStoreBindings(source, () => ({ chat: chatStore.getState(), room: roomStore.getState(),
    connection: connectionStore.getState(), roster: rosterStore.getState() }) as StoreRefs)
  const sent: Element[] = []
  const collectors = new Map<string, (stanza: Element) => void>()
  let archive: { id: string; message: Element }[] = []
  const deps: ModuleDependencies = {
    stores: createDefaultStoreBindings(),
    presence: createPresenceReader(),
    sendStanza: async stanza => { sent.push(stanza) },
    sendIQ: async iq => {
      const queryid = iq.getChild('query', 'urn:xmpp:mam:2')!.attrs.queryid
      for (const { id, message } of archive) {
        collectors.get(queryid)?.(xml('message', {}, xml('result', { xmlns: 'urn:xmpp:mam:2', queryid, id },
          xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
            xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-12-20T10:00:00Z' }), message))))
      }
      return xml('iq', { type: 'result' }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' }))
    },
    registerMAMCollector: (id, handler) => { collectors.set(id, handler); return () => { collectors.delete(id) } },
    getCurrentJid: () => `${OWN}/desktop`,
    getXmpp: () => null,
    getE2EEManager: () => manager,
    emit: () => {},
    emitSDK: (event, payload) => { handlers.get(event)?.(payload as never) },
  }
  const mam = new MAM(deps)
  return { chat: new Chat(deps, mam), mam, sent, serve: (entries: typeof archive) => { archive = entries } }
}

export async function managerWithPlugin(trust: MessageSecurityContext['trust'] = 'verified', extra: Partial<MessageSecurityContext> = {}) {
  const manager = new E2EEManager({
    storage: new InMemoryStorageBackend(),
    account: { jid: OWN },
    xmpp: {
      sendStanza: async () => {}, queryDisco: async () => ({ features: [], identities: [] }), publishPEP: async () => {},
      retractPEP: async () => {}, deletePEP: async () => {}, queryPEP: async () => [], subscribePEP: () => ({ unsubscribe() {} }),
    } as XMPPPrimitives,
  })
  const plugin = new DummyPlaintextPlugin()
  const decrypt = plugin.decrypt.bind(plugin)
  vi.spyOn(plugin, 'decrypt').mockImplementation(async (...args) => {
    const result = await decrypt(...args)
    return { ...result, securityContext: { ...result.securityContext, trust, ...extra } }
  })
  await manager.register(plugin)
  return manager
}

export function setUpEncryptedConversation() {
  globalThis.indexedDB = new IDBFactory()
  _resetStorageScopeForTesting()
  cache._resetDBForTesting()
  setStorageScopeJid(OWN)
  _resetForTesting()
  _clearAllTransientForTesting()
  _clearRetractedIdentitiesForTesting()
  localStorage.clear()
  chatStore.setState({
    conversationEntities: new Map(), conversationMeta: new Map(), conversations: new Map(), messages: new Map(),
    activeConversationId: PEER, windowAtLiveEdge: new Map(), pendingRetractions: new Map(),
    conversationCoverage: new Map(), conversationGaps: new Map(), mamQueryStates: new Map(),
  })
  rosterStore.getState().setContacts([{ jid: PEER, name: 'Bob', subscription: 'both', groups: [], presence: 'online' }])
  chatStore.getState().addConversation({ id: PEER, type: 'chat', name: 'Bob', unreadCount: 0 })
}

export async function tearDownEncryptedConversation() {
  detach?.()
  // Work a test left behind must not reach the next one.
  await settle()
  _resetForTesting()
  cache._resetDBForTesting()
}
