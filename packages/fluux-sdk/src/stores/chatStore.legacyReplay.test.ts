import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { chatStore } from './chatStore'
import type { Message } from '../core/types'
import { clearAllMessages, getMessages, saveMessages } from '../utils/messageCache'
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

beforeEach(() => {
  setStorageScopeJid(account)
  chatStore.getState().reset()
  chatStore.getState().addConversation({ id: contact, name: 'Bob', type: 'chat', unreadCount: 0 })
})
afterEach(async () => {
  chatStore.getState().reset()
  await clearAllMessages()
  setStorageScopeJid(null)
})

it('keeps the saved archive row when the same authenticated legacy delivery arrives live under new IDs (FLM-1870)', async () => {
  expect(await saveMessages('chat', [history])).toBe(true)
  expect(chatStore.getState().messages.get(contact)).toBeUndefined()
  const live: Message = {
    ...history, id: 'bob-desktop-588', originId: 'bob-desktop-588', stanzaId: '2123821883945001',
    ownArchiveId: '2123821883945001', timestamp: new Date('2026-12-18T18:24:19Z'),
  }
  await new Promise<void>(onAccepted => chatStore.getState().addMessage(live, { onAccepted }))
  expect(chatStore.getState().lastArrivedMessage.get(contact)).toBeUndefined()
  expect(chatStore.getState().conversations.get(contact)?.unreadCount).toBe(0)
  expect(await getMessages('chat', contact)).toMatchObject([{ id: history.id, ownArchiveId: history.ownArchiveId, body: history.body }])
})
