import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { chatStore } from './chatStore'
import type { Message } from '../core/types'
import * as cache from '../utils/messageCache'
import { createDefaultStoreBindings } from '../core/defaultStoreBindings'
import { E2EEManager, InMemoryStorageBackend } from '../core/e2ee'
import { DeferredDecryptEngine } from '../core/e2ee/deferredDecrypt'
import { DummyPlaintextPlugin } from '../core/e2ee/DummyPlaintextPlugin'
import { serialize } from '../core/e2ee/payloadEnvelope'
import { COULD_NOT_DECRYPT_BODY } from '../core/e2ee/stanzaDecrypt'
import { setStorageScopeJid } from '../utils/storageScope'

const account = 'alice@example.com'
const contact = 'bob@example.com'
const history: Message = {
  type: 'chat', conversationId: contact, from: contact, isOutgoing: false,
  id: 'bob-desktop-471', originId: 'bob-desktop-471', stanzaId: '2123821875608347',
  ownArchiveId: '2123821875608347', ownArchiveBy: account,
  body: 'I left the tickets at reception.', timestamp: new Date('2026-12-18T18:24:11Z'),
  securityContext: { protocolId: 'omemo:2', trust: 'tofu', legacyReplayKey: 'sJBOeZ5USh5RKK8yB+FTMMqDcd6OZZ44nGPg9SVJ5ow=' },
}

const repeat: Message = {
  ...history, id: 'bob-desktop-588', originId: 'bob-desktop-588', stanzaId: '2123821883945001',
  ownArchiveId: '2123821883945001', timestamp: new Date('2026-12-18T18:24:19Z'),
}

beforeEach(() => {
  setStorageScopeJid(account)
  chatStore.getState().reset()
  chatStore.getState().addConversation({ id: contact, name: 'Bob', type: 'chat', unreadCount: 0 })
})
afterEach(async () => {
  chatStore.getState().reset()
  vi.restoreAllMocks()
  await cache.clearAllMessages()
  setStorageScopeJid(null)
})

it('keeps the saved archive row when the same authenticated legacy delivery arrives live under new IDs (FLM-1870)', async () => {
  expect(await cache.saveMessages('chat', [history])).toBe(true)
  expect(chatStore.getState().messages.get(contact)).toBeUndefined()
  await new Promise<void>(onAccepted => chatStore.getState().addMessage(repeat, { onAccepted }))
  expect(chatStore.getState().lastArrivedMessage.get(contact)).toBeUndefined()
  expect(chatStore.getState().conversations.get(contact)?.unreadCount).toBe(0)
  expect(await cache.getMessages('chat', contact)).toMatchObject([{ id: history.id, ownArchiveId: history.ownArchiveId, body: history.body }])
})


it.each(['on the same page', 'on revisit'])('keeps one archived row %s without losing the page cursor (FLM-1870)', async (mode) => {
  const later: Message = {
    ...repeat, id: 'bob-desktop-589', originId: 'bob-desktop-589', stanzaId: '2123821887034153',
    ownArchiveId: '2123821887034153', timestamp: new Date('2026-12-18T18:24:22Z'),
    body: 'I’ll meet you by the entrance.', securityContext: undefined,
  }
  const revisit = mode === 'on revisit'
  if (revisit) expect(await cache.saveMessages('chat', [history])).toBe(true)
  const rsmFirst = (revisit ? repeat : history).ownArchiveId
  chatStore.getState().mergeMAMMessages(contact, revisit ? [repeat, later] : [history, repeat, later],
    { first: rsmFirst, last: later.ownArchiveId }, false, 'backward')

  await vi.waitFor(async () => expect((await cache.getMessages('chat', contact)).map(row => row.id)).toContain(later.id))
  const rows = await cache.getMessages('chat', contact)
  expect(rows.map(({ id, ownArchiveId }) => [id, ownArchiveId])).toEqual([
    [history.id, history.ownArchiveId], [later.id, later.ownArchiveId],
  ])
  expect(chatStore.getState().getMAMQueryState(contact)).toMatchObject({ oldestFetchedId: rsmFirst, isHistoryComplete: false })
})

it.each(['resident', 'cached'])('does not recover a second readable row from a %s waiting legacy copy (FLM-1870)', async (location) => {
  const pending = { ...repeat, body: COULD_NOT_DECRYPT_BODY, securityContext: undefined,
    encryptedPayload: '<plain xmlns="urn:fluux:e2ee-dummy:0">Y2lwaGVydGV4dA==</plain>' }
  expect(await cache.saveMessages('chat', [history, pending])).toBe(true)
  if (location === 'resident') chatStore.setState({ messages: new Map([[contact, [history, pending]]]) })
  const manager = new E2EEManager({ storage: new InMemoryStorageBackend(), account: { jid: account }, xmpp: {
    sendStanza: async () => {}, queryDisco: async () => ({ features: [], identities: [] }),
    publishPEP: async () => {}, retractPEP: async () => {}, deletePEP: async () => {},
    queryPEP: async () => [], subscribePEP: () => ({ unsubscribe() {} }),
  } })
  await manager.register(new DummyPlaintextPlugin())
  vi.spyOn(manager, 'decryptArchive').mockResolvedValue({
    status: 'ok', plaintext: new TextEncoder().encode(serialize([xml('body', {}, history.body!)])),
    senderDevice: { jid: contact, deviceId: '41' }, securityContext: history.securityContext!,
  })
  const stores = createDefaultStoreBindings()
  const engine = new DeferredDecryptEngine({ getManager: () => manager, getStores: () => stores,
    getOwnBareJid: () => account, cache, updateSearchIndex: async () => {} })

  expect(await engine.retryPending()).toBe(0)
  expect((await cache.getMessages('chat', contact)).map(({ id, body }) => [id, body])).toEqual([[history.id, history.body]])
  if (location === 'resident') expect(chatStore.getState().messages.get(contact)?.map(row => row.id)).toEqual([history.id])
})
