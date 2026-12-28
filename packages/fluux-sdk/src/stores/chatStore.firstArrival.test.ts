import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message } from '../core/types'
import * as cache from '../utils/messageCache'
import { setStorageScopeJid } from '../utils/storageScope'
import { chatStore } from './chatStore'
import { connectionStore } from './connectionStore'
import { _resetForTesting, cancel } from './shared/throttledStorage'

const ACCOUNT = 'alice@example.com'
const PEER = 'juliet@example.com'
const CHAT_SNAPSHOT = `xmpp-chat-storage:${ACCOUNT}`

const firstMessage: Message = {
  type: 'chat',
  id: 'juliet-meeting-time',
  conversationId: PEER,
  from: PEER,
  stanzaId: undefined,
  originId: undefined,
  body: 'I can meet at the station at six.',
  isOutgoing: false,
  timestamp: new Date('2026-07-14T16:30:00Z'),
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(firstMessage.timestamp)
  localStorage.clear()
  globalThis.indexedDB = new IDBFactory()
  cache._resetDBForTesting()
  setStorageScopeJid(ACCOUNT)
  chatStore.getState().switchAccount(ACCOUNT)
  connectionStore.getState().setWindowVisible(false)
  _resetForTesting()
})

afterEach(() => {
  connectionStore.getState().setWindowVisible(true)
  _resetForTesting()
  setStorageScopeJid(null)
  chatStore.getState().switchAccount(null)
  _resetForTesting()
  cache._resetDBForTesting()
  vi.useRealTimers()
})

// FLM-2304: Android can stop Fluux after caching the first notified message but before the chat snapshot timer runs.
it('restores a first incoming chat when the pending snapshot is lost', async () => {
  const chat = chatStore.getState()
  chat.addConversation({ id: 'benvolio@example.com', name: 'Benvolio', type: 'chat', unreadCount: 0 })
  chat.addConversation({ id: PEER, name: 'Juliet', type: 'chat', unreadCount: 0 })
  chat.addMessage(firstMessage)

  expect(await cache.getMessage('chat', PEER, firstMessage.id)).toMatchObject({ body: 'I can meet at the station at six.' })

  // Process death drops trailing writes without a timer or pagehide; the new session can only read disk.
  cancel(CHAT_SNAPSHOT)
  chatStore.getState().switchAccount(ACCOUNT)

  expect(chatStore.getState().activeConversations()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: PEER, name: 'Juliet', unreadCount: 1 }),
  ]))
  await vi.waitFor(() => expect(chatStore.getState().conversations.get(PEER)?.lastMessage?.body)
    .toBe('I can meet at the station at six.'))
  expect(await chatStore.getState().loadMessagesFromCache(PEER, { peek: true })).toEqual([
    expect.objectContaining({ id: 'juliet-meeting-time', body: 'I can meet at the station at six.' }),
  ])
})
