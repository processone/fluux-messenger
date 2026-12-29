import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message } from '../core/types'
import * as cache from '../utils/messageCache'
import { setStorageScopeJid } from '../utils/storageScope'
import { chatStore } from './chatStore'
import { rosterStore } from './rosterStore'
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
  rosterStore.getState().setContacts([
    { jid: PEER, name: 'Juliet', subscription: 'both', presence: 'offline' },
    { jid: 'romeo@example.com', name: 'Romeo', subscription: 'both', presence: 'offline' },
  ], ACCOUNT)
  _resetForTesting()
})

afterEach(() => {
  rosterStore.getState().reset()
  _resetForTesting()
  setStorageScopeJid(null)
  chatStore.getState().switchAccount(null)
  _resetForTesting()
  cache._resetDBForTesting()
  vi.useRealTimers()
})

// FLM-2304: Android can keep the first cached message even when the conversation snapshot never reaches disk.
it('rebuilds the missing roster chat from the archive without inventing a chat for a contact with no messages', async () => {
  const chat = chatStore.getState()
  chat.addConversation({ id: 'benvolio@example.com', name: 'Benvolio', type: 'chat', unreadCount: 0 })
  chat.addConversation({ id: PEER, name: 'Juliet', type: 'chat', unreadCount: 0 })
  chat.addMessage(firstMessage)

  expect(await cache.getMessage('chat', PEER, firstMessage.id)).toMatchObject({ body: 'I can meet at the station at six.' })

  // Process death drops trailing writes without a timer or pagehide; the new session can only read disk.
  cancel(CHAT_SNAPSHOT)
  chatStore.getState().switchAccount(ACCOUNT)
  expect(chatStore.getState().hasConversation(PEER)).toBe(false)

  await chatStore.getState().restoreMissingRosterChats()

  expect(chatStore.getState().activeConversations()).toEqual([
    expect.objectContaining({ id: 'benvolio@example.com', name: 'Benvolio' }),
    expect.objectContaining({ id: PEER, name: 'Juliet', unreadCount: 1,
      lastMessage: expect.objectContaining({ body: 'I can meet at the station at six.' }) }),
  ])
  expect(await chatStore.getState().loadMessagesFromCache(PEER, { peek: true })).toEqual([
    expect.objectContaining({ id: 'juliet-meeting-time', body: 'I can meet at the station at six.' }),
  ])
})
