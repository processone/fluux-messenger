import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { RoomMessage } from '../core/types'
import type { StoredRoomMessage } from '../core/types/message-internal'
import * as cache from '../utils/messageCache'
import * as index from '../utils/searchIndex'
import { setStorageScopeJid } from '../utils/storageScope'
import { ignoreStore } from './ignoreStore'
import { roomStore } from './roomStore'
import { createRoom } from './roomStore.testHelpers'
import { searchStore } from './searchStore'

const account = 'sam@example.test'
const roomJid = 'garden@conference.example.test'
const emmaId = 'c77Ehp+JR1s2dOj6zY2GNQ=='
const oliviaId = 'yq439sgIUFqZH2FVOCWN2A=='
const editId = 'archive-delivery-door-edit'
const quoted = roomMessage('quote', 'Emma', emmaId, 'Delivery is through the south door.')
const reply = roomMessage('reply-archive-client-id', 'Olivia', oliviaId, 'Greenhouse delivery slots are confirmed.', {
  stanzaId: 'archive-delivery-reply', originId: 'origin-delivery-reply',
  replyTo: { id: editId, to: quoted.from, fallbackBody: 'Delivery is through the north door.' },
})
const unrelated = roomMessage(reply.id, 'Olivia', oliviaId, reply.body, {
  stanzaId: 'archive-next-week-delivery', originId: 'origin-next-week-delivery',
})

function roomMessage(id: string, nick: string, occupantId: string, body: string, extra?: Partial<RoomMessage>): RoomMessage {
  return {
    type: 'groupchat', roomJid, id, stanzaId: `archive-${id}`, originId: id,
    from: `${roomJid}/${nick}`, nick, occupantId, body, isDelayed: true, isOutgoing: false,
    timestamp: new Date('2026-12-12T09:30:00Z'), ...extra,
  }
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  index._resetDBForTesting()
  cache._resetDBForTesting()
  setStorageScopeJid(account)
  roomStore.getState().addRoom(createRoom(roomJid, { name: 'Community Garden', joined: true }))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  searchStore.getState().clearSearch()
  ignoreStore.getState().reset()
  roomStore.getState().reset()
  await index.closeSearchIndex()
  setStorageScopeJid(null)
  vi.useRealTimers()
})

async function runLocalSearch(query: string) {
  searchStore.getState().search(query)
  const finished = new Promise<void>(resolve => {
    const unsubscribe = searchStore.subscribe(state => {
      if (!state.isSearching) { unsubscribe(); resolve() }
    })
  })
  await vi.runOnlyPendingTimersAsync()
  await finished
  expect(searchStore.getState().error).toBeNull()
  return searchStore.getState().results
}

// The archived copy has a different client id but the same archive and origin ids.
const indexedReply = { ...reply, id: 'reply-live-client-id', replyTo: undefined }

async function seedLegacyRoomHistory() {
  await index.indexMessages([quoted, indexedReply, unrelated])
  const db = await openDB(`fluux-search-index:${account}`)
  try {
    const tx = db.transaction(['search-docs', 'search-meta'], 'readwrite')
    const docs = tx.objectStore('search-docs')
    const legacy = await docs.get(`room:${reply.stanzaId}`)
    delete legacy.replyTo
    await docs.put(legacy)
    await tx.objectStore('search-meta').delete('room-reference-backfill-complete')
    await tx.done
  } finally { db.close() }
  const editedQuote: StoredRoomMessage = {
    ...quoted, body: 'Delivery is through the north door.', isEdited: true, correctionStanzaIds: [editId],
  }
  await cache.saveMessages('room', [editedQuote, reply])
  await index.closeSearchIndex()
  ignoreStore.getState().addIgnored(roomJid, { identifier: emmaId, displayName: 'Emma' })
}

it('hides an old indexed reply to a muted author on the first offline cross-room search', async () => {
  await seedLegacyRoomHistory()
  const firstResults = await runLocalSearch('greenhouse')
  expect(firstResults.map(result => result.stanzaId)).toEqual([unrelated.stanzaId])

  await index.closeSearchIndex()
  expect(await index.search('greenhouse')).toEqual(expect.arrayContaining([
    expect.objectContaining({ messageId: indexedReply.id, replyTo: { id: editId, to: quoted.from } }),
  ]))
  expect(await index.getRoomSendersByStanzaId(roomJid, editId)).toEqual([{ occupantId: emmaId, nick: 'Emma' }])
  expect(await index.search('south door')).toMatchObject([{ stanzaId: quoted.stanzaId, body: quoted.body }])
})

it('logs a failed room reference backfill, searches with the existing mute check and retries on the next query', async () => {
  await seedLegacyRoomHistory()
  await index.indexMessage(roomMessage('emma-greenhouse', 'Emma', emmaId, 'Greenhouse spare pots are by the shelf.'))
  const unreadableCache = new DOMException('Message cache is temporarily unavailable', 'InvalidStateError')
  const walk = vi.spyOn(cache, 'iterateAllMessages').mockRejectedValueOnce(unreadableCache)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const fallbackResults = await runLocalSearch('greenhouse')
    expect(fallbackResults.map(row => row.stanzaId).sort()).toEqual([reply.stanzaId, unrelated.stanzaId].sort())
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('backfill room search references'), unreadableCache.name)

    const recoveredResults = await runLocalSearch('greenhouse')
    expect(recoveredResults.map(row => row.stanzaId)).toEqual([unrelated.stanzaId])
  } finally {
    warn.mockRestore()
    walk.mockRestore()
  }
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it('does not make search wait for an index rebuild when the room reference backfill is already complete', async () => {
  vi.useRealTimers()
  await cache.saveMessages('room', [quoted])
  await index.indexMessages([quoted])
  const counting = deferred()
  const release = deferred()
  const count = cache.getTotalMessageCount
  const heldCount = vi.spyOn(cache, 'getTotalMessageCount').mockImplementationOnce(async kind => {
    counting.resolve()
    await release.promise
    return count(kind)
  })
  const rebuilding = index.rebuildSearchIndex()
  try {
    await Promise.race([counting.promise, rebuilding.then(() => {
      throw new Error('The rebuild did not reach the held cache read')
    })])
    let completed = false
    const backfill = index.migrateRoomSearchReferences().then(() => { completed = true })
    try {
      await vi.waitFor(() => expect(completed).toBe(true))
    } finally {
      release.resolve()
      await backfill
    }
  } finally {
    release.resolve()
    await rebuilding
    heldCount.mockRestore()
  }
})
