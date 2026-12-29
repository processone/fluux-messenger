import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { xml } from '@xmpp/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStoreBindings } from '../bindings/storeBindings'
import { adminStore } from '../stores/adminStore'
import { blockingStore } from '../stores/blockingStore'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { consoleStore } from '../stores/consoleStore'
import { eventsStore } from '../stores/eventsStore'
import { ignoreStore } from '../stores/ignoreStore'
import { roomStore } from '../stores/roomStore'
import { rosterStore } from '../stores/rosterStore'
import { deserializeReadPointer, makeReadPointer, serializeReadPointer } from '../stores/shared/readPointer'
import * as cache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { createDefaultStoreBindings } from './defaultStoreBindings'
import type { ModuleDependencies } from './modules/BaseModule'
import { Chat } from './modules/Chat'
import { MAM } from './modules/MAM'
import * as stanzaDecrypt from './e2ee/stanzaDecrypt'
import { createPresenceReader } from './presenceReader'
import { createMockClient } from './sideEffects.testHelpers'
import { createMockRoom } from './test-utils'

const ROOM = 'discussion@conference.localhost'
// The first three stanzas of one tied millisecond in the ejabberd 24.12 lab replay.
const replay = () => [
  ['post-9', 'Discussion post 9', '2026-12-14T13:57:19.416013Z'],
  ['post-10', 'Discussion post 10', '2026-12-14T13:57:19.416089Z'],
  ['post-11', 'Discussion post 11', '2026-12-14T13:57:19.416143Z'],
].map(([id, body, stamp]) => xml('message', { from: `${ROOM}/Bob`, type: 'groupchat', id },
  xml('body', {}, body), xml('delay', { xmlns: 'urn:xmpp:delay', from: ROOM, stamp })))
const tiedReplay = () => replay().map(stanza => {
  const delay = stanza.getChild('delay', 'urn:xmpp:delay')!
  // Use the recorded posts at the seconds precision permitted by XEP-0203.
  delay.attrs.stamp = delay.attrs.stamp.replace(/\.\d+Z$/, 'Z')
  return stanza
})
const finishReplay = () => xml('message', { from: ROOM, type: 'groupchat' }, xml('subject', {}, 'Discussion'))
const ids = ['post-9', 'post-10', 'post-11']
const residentIds = () => roomStore.getState().messages.get(ROOM)?.map(message => message.id)
const openRoom = () => roomStore.getState().addRoom({ ...createMockRoom(ROOM, { joined: true, nickname: 'Alice' }), supportsMAM: false })
const deliver = async (stanzas = replay()) => {
  for (const stanza of stanzas) chat.handle(stanza)
  await roomStore.getState().waitForMessageArrivals(ROOM)
}
const waitForArchive = (amount = ids.length) => vi.waitFor(async () => expect(await cache.getMessageCount('room', ROOM)).toBe(amount))
const boundaryAt = (id: string) => {
  const row = roomStore.getState().getMessage(ROOM, id)!
  const pointer = makeReadPointer(row, 'room')
  const order = deserializeReadPointer(JSON.parse(JSON.stringify(serializeReadPointer(pointer))))!.order
  return { pointer, countAfter: () => cache.countUnreadInArchive('room', ROOM, { pointer: order, floor: row.timestamp }) }
}
let chat: Chat
let unbind: () => void

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  cache._resetDBForTesting()
  setStorageScopeJid('alice@localhost')
  openRoom()
  const client = createMockClient()
  unbind = createStoreBindings(client, () => ({
    admin: adminStore.getState(), blocking: blockingStore.getState(), chat: chatStore.getState(),
    connection: connectionStore.getState(), console: consoleStore.getState(), events: eventsStore.getState(),
    ignore: ignoreStore.getState(), room: roomStore.getState(), roster: rosterStore.getState(),
  }))
  const deps: ModuleDependencies = {
    stores: createDefaultStoreBindings(), presence: createPresenceReader(), getXmpp: () => null,
    getCurrentJid: () => 'alice@localhost/desktop', emit: client._emit, emitSDK: client._emitSDK,
    sendStanza: async () => { throw new Error('Unexpected stanza send') },
    sendIQ: async () => { throw new Error('Unexpected IQ send') },
  }
  chat = new Chat(deps, new MAM(deps))
})

afterEach(() => {
  unbind()
  roomStore.getState().reset()
  _resetStorageScopeForTesting()
  cache._resetDBForTesting()
  vi.restoreAllMocks()
})

// FLM-1117: discussion history is shown in posting order even when JS dates tie.
it('shows a rapid history replay in posting order before and after a cache reload', async () => {
  await deliver()
  expect(residentIds()).toEqual(ids)
  expect(roomStore.getState().rooms.get(ROOM)?.unreadCount).toBe(0)

  await waitForArchive()
  expect((await cache.getMessages('room', ROOM, { latest: true, limit: 2 })).map(message => message.id))
    .toEqual(['post-10', 'post-11'])
  roomStore.getState().reset()
  openRoom()
  await roomStore.getState().loadMessagesFromCache(ROOM)
  expect(residentIds()).toEqual(ids)
})

// FLM-1117: wire order resolves full-stamp ties, including across redelivery.
it('keeps an identical-stamp burst and its saved read boundary in wire order after redelivery', async () => {
  chat.setJoinHistoryReplay(ROOM, true)
  await deliver([...tiedReplay(), finishReplay()])
  await waitForArchive()
  const { countAfter } = boundaryAt(ids[1])
  expect(await countAfter()).toEqual({ unread: 1 })

  roomStore.getState().reset()
  openRoom()
  chat.setJoinHistoryReplay(ROOM, true)
  await deliver([tiedReplay()[1], finishReplay()])
  expect((await cache.getMessages('room', ROOM)).map(message => message.id)).toEqual(ids)
  expect(await countAfter()).toEqual({ unread: 1 })
})

it('learns replay order without letting it decide which copy supplies content', async () => {
  const [first, , last] = replay()
  await deliver([last])
  await vi.waitFor(async () => expect(await cache.getMessageCount('room', ROOM)).toBe(1))
  const lastOrder = roomStore.getState().getMessage(ROOM, ids[2])!.joinHistoryOrder
  roomStore.getState().updateRoom(ROOM, { supportsMAM: undefined })
  await deliver([first])
  await vi.waitFor(async () => expect(await cache.getMessageCount('room', ROOM)).toBe(2))
  const copy = roomStore.getState().getMessage(ROOM, ids[0])!
  const references = [{ type: 'data' as const, uri: 'https://xmpp.org/' }]
  await cache.saveMessage('room', { ...copy, references })
  await cache.saveMessage('room', { ...copy, references: [{ ...references[0], uri: 'https://xmpp.org/extensions/' }] })
  expect((await cache.getMessages('room', ROOM)).find(message => message.id === copy.id)?.references).toEqual(references)
  await cache.saveMessage('room', {
    ...copy, references: [{ ...references[0], uri: 'https://xmpp.org/extensions/' }],
    joinHistoryOrder: lastOrder,
  })
  expect((await cache.getMessages('room', ROOM)).find(message => message.id === copy.id)?.references).toEqual(references)
})

// FLM-1117 review: a sender-attested date naming the same millisecond does not contradict delay precision.
it('keeps delay precision when the decryptor supplies the same displayed millisecond', async () => {
  const stanzas = replay()
  const delay = stanzas[1].getChild('delay', 'urn:xmpp:delay')!
  const authoredAt = new Date(delay.attrs.stamp)
  vi.spyOn(stanzaDecrypt, 'readStashedAuthoredAt').mockImplementation(stanza => stanza === stanzas[1] ? authoredAt : undefined)
  await deliver(stanzas)
  expect(residentIds()).toEqual(ids)
  expect(roomStore.getState().getMessage(ROOM, ids[1])?.timestamp).toEqual(authoredAt)
})
