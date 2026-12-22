import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
import * as cache from './messageCache'
import * as searchIndex from './searchIndex'
import { CHAT_SCOPE, correctionReferenceKeys, identityKeys, roomScope } from './messageIdentity'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'
import { _clearRetractedIdentitiesForTesting } from './retractedIdentities'
import { retractUnresidentChatTarget, retractUnresidentRoomTarget } from '../stores/shared/retractionStorage'
import { cacheMigrationStore } from '../stores/cacheMigrationStore'

const DB_NAME = 'fluux-message-cache'
const CHAT = 'peer@example.test'
const ROOM = 'room@conference.example.test'
const CHAT_STORE = 'messages-canonical'
const ROOM_STORE = 'room-messages-canonical'

function fixtures() {
  const common = { id: 'original', stanzaId: 'original-archive', body: 'saved current correction', originalBody: 'original text', timestamp: 1000, isOutgoing: false, isEdited: true, correctionStanzaIds: ['older-alias', 'current-alias'], reactions: { ok: ['peer'] }, ids: ['original', 'old-client-id'] }
  const chat: cache.StoredMessage = { ...common, type: 'chat', conversationId: CHAT, from: CHAT, cacheKey: 'preserved-chat-key', identityKeys: [] }
  const room: cache.StoredRoomMessage = { ...common, type: 'groupchat', roomJid: ROOM, from: `${ROOM}/Peer`, nick: 'Peer', occupantId: 'peer-occupant', cacheKey: 'preserved-room-key', identityKeys: [] }
  chat.identityKeys = identityKeys(CHAT_SCOPE, chat)
  room.identityKeys = identityKeys(roomScope(ROOM), room)
  return { chat, room }
}

async function seedV5() {
  const rows = fixtures()
  const db = await openDB(DB_NAME, 5, {
    upgrade(database) {
      const chat = database.createObjectStore(CHAT_STORE, { keyPath: 'cacheKey' })
      chat.createIndex('conversationId', 'conversationId')
      chat.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
      chat.createIndex('ids', 'ids', { multiEntry: true })
      chat.createIndex('timestamp', 'timestamp')
      chat.createIndex('conv_timestamp', ['conversationId', 'timestamp'])
      chat.createIndex('encryptedPayload', 'encryptedPayload')
      const room = database.createObjectStore(ROOM_STORE, { keyPath: 'cacheKey' })
      room.createIndex('roomJid', 'roomJid')
      room.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
      room.createIndex('ids', 'ids', { multiEntry: true })
      room.createIndex('timestamp', 'timestamp')
      room.createIndex('room_timestamp', ['roomJid', 'timestamp'])
      room.createIndex('room_ts_from_id', ['roomJid', 'timestamp', 'from', 'id'])
    },
  })
  const tx = db.transaction([CHAT_STORE, ROOM_STORE], 'readwrite')
  await tx.objectStore(CHAT_STORE).put(rows.chat)
  await tx.objectStore(ROOM_STORE).put(rows.room)
  await tx.done
  db.close()
  return rows
}

async function seedManyV5(chatCount: number, roomCount: number) {
  const base = await seedV5()
  function rows<T extends cache.StoredMessage | cache.StoredRoomMessage>(template: T, count: number): T[] {
    return Array.from({ length: count }, (_, i) => {
      const id = `message-${String(i).padStart(4, '0')}`
      const row = {
        ...template, id, stanzaId: `archive-${id}`, cacheKey: `preserved-${id}`,
        ids: [id, `absorbed-${id}`], timestamp: 1000 + i,
        correctionStanzaIds: i % 3 === 0 ? [] : [`correction-${id}`],
      }
      const scope = row.type === 'chat' ? CHAT_SCOPE : roomScope((row as cache.StoredRoomMessage).roomJid)
      row.identityKeys = identityKeys(scope, row)
      // Include already-indexed corrections as well as rows needing backfill.
      if (i % 3 === 1) row.identityKeys.push(...correctionReferenceKeys(scope, row))
      return row
    })
  }
  const chat = rows(base.chat, chatCount)
  const room = rows(base.room, roomCount)
  const db = await openDB(DB_NAME)
  const tx = db.transaction([CHAT_STORE, ROOM_STORE], 'readwrite')
  await tx.objectStore(CHAT_STORE).clear()
  await tx.objectStore(ROOM_STORE).clear()
  await Promise.all([
    ...chat.map(row => tx.objectStore(CHAT_STORE).put(row)),
    ...room.map(row => tx.objectStore(ROOM_STORE).put(row)),
  ])
  await tx.done
  db.close()
  return { chat, room }
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  cache._resetDBForTesting()
  searchIndex._resetDBForTesting()
  _resetStorageScopeForTesting()
  _clearRetractedIdentitiesForTesting()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await searchIndex.closeSearchIndex()
  cache._resetDBForTesting()
})

describe('version-5 retracted row cleanup', () => {
  // FLM-8: the cleanup only emptied `body`, so an old deleted message kept its attachment,
  // earlier versions, preview and ciphertext on disk.
  it('scrubs everything a retracted row still holds and leaves live rows alone', async () => {
    const { chat, room } = await seedV5()
    const retained = {
      isRetracted: true, retractedAt: 2000, body: 'secret text', originalBody: 'first version',
      correctionAlternatives: [{ body: 'older version', timestamp: 900 }],
      attachment: { url: 'https://files.example.test/secret.png', name: 'secret.png' },
      linkPreview: { url: 'https://example.test/x', title: 'secret page' },
      encryptedPayload: 'ciphertext', unsupportedEncryption: 'omemo',
    }
    const db = await openDB(DB_NAME)
    const tx = db.transaction([CHAT_STORE, ROOM_STORE], 'readwrite')
    await tx.objectStore(CHAT_STORE).put({ ...chat, ...retained } as unknown as cache.StoredMessage)
    await tx.objectStore(ROOM_STORE).put({ ...room, ...retained } as unknown as cache.StoredRoomMessage)
    await tx.objectStore(CHAT_STORE).put({ ...chat, cacheKey: 'live-chat', id: 'live', ids: ['live'], stanzaId: 'live-archive', identityKeys: [], attachment: { url: 'https://files.example.test/keep.png', name: 'keep.png' } } as unknown as cache.StoredMessage)
    await tx.done
    db.close()

    await cache.getMessages('chat', CHAT)

    const after = await openDB(DB_NAME)
    for (const [name, key] of [[CHAT_STORE, 'preserved-chat-key'], [ROOM_STORE, 'preserved-room-key']] as const) {
      const row = await after.get(name, key)
      expect(row).toMatchObject({ isRetracted: true, retractedAt: 2000, body: '' })
      for (const field of ['originalBody', 'correctionAlternatives', 'attachment', 'linkPreview', 'encryptedPayload', 'unsupportedEncryption']) {
        expect(row, field).not.toHaveProperty(field, expect.anything())
      }
    }
    expect((await after.get(CHAT_STORE, 'live-chat')).attachment).toEqual({ url: 'https://files.example.test/keep.png', name: 'keep.png' })
    after.close()
  })
})

describe('version-5 correction alias migration', () => {
  it('backfills a large archive with bounded reads and preserves rows across batch boundaries', async () => {
    const original = await seedManyV5(513, 512)
    let readRequests = 0
    const batchLengths: number[] = []
    const writes: string[] = []
    const openCursor = IDBObjectStore.prototype.openCursor
    vi.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = openCursor.apply(this, args)
      if (this.transaction.mode === 'versionchange') {
        // Observe cursor results without replacing continue(): idb recognizes it by identity.
        request.addEventListener('success', () => { readRequests++ })
      }
      return request
    })
    const getAll = IDBObjectStore.prototype.getAll
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = getAll.apply(this, args)
      if (this.transaction.mode === 'versionchange') {
        expect(args[1]).toBeGreaterThan(0)
        expect(args[1]).toBeLessThanOrEqual(256)
        readRequests++
        request.addEventListener('success', () => { batchLengths.push(request.result.length) })
      }
      return request
    })
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.transaction.mode === 'versionchange') writes.push(`${this.name}:${value.cacheKey}`)
      return put.call(this, value, key)
    })

    await cache.getMessages('chat', CHAT)
    const db = await openDB(DB_NAME)
    expect(db.version).toBe(13)
    const expectedWrites: string[] = []
    for (const [name, rows, scope] of [[CHAT_STORE, original.chat, CHAT_SCOPE], [ROOM_STORE, original.room, roomScope(ROOM)]] as const) {
      const expected = rows.map(row => {
        const aliases = correctionReferenceKeys(scope, row)
        const missing = aliases.some(key => !row.identityKeys.includes(key))
        if (!missing && name === CHAT_STORE) return row
        expectedWrites.push(`${name}:${row.cacheKey}`)
        return {
          ...row, ...(name === ROOM_STORE ? { correctionArchiveId: row.stanzaId } : {}),
          identityKeys: missing ? [...new Set([...row.identityKeys, ...aliases])].sort() : row.identityKeys,
        }
      })
      expect(await db.getAll(name)).toEqual(expected)
      // A correction beyond the first page must be findable through its index.
      const alias = correctionReferenceKeys(scope, rows[257])[0]
      expect(await db.getAllFromIndex(name, 'identityKeys', alias)).toEqual([expected[257]])
    }
    db.close()
    expect(readRequests).toBeLessThanOrEqual(10)
    expect(batchLengths.reduce((sum, count) => sum + count, 0)).toBe(1025)
    expect(writes).toEqual(expectedWrites)
  })

  it('reports real migration progress until commit, then stays idle on subsequent opens', async () => {
    await seedV5()
    const progress: Array<number | null | 'idle'> = []
    const unsubscribe = cacheMigrationStore.subscribe(({ progress: value }) => {
      progress.push(value ? value.percent : 'idle')
    })
    try {
      await cache.getMessages('chat', CHAT)
      expect(progress).toEqual([null, 0, 50, 99, 'idle'])
      const db = await openDB(DB_NAME)
      expect(db.version).toBe(13)
      db.close()
      progress.length = 0
      cache._resetDBForTesting()
      await cache.getMessages('room', ROOM)
      expect(progress).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it('does not announce migration when creating an empty cache', async () => {
    const states: unknown[] = []
    const unsubscribe = cacheMigrationStore.subscribe(state => { states.push(state.progress) })
    try {
      await cache.getMessages('chat', CHAT)
      expect(states).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it('backfills room batches when the chat archive is empty', async () => {
    const rows = await seedManyV5(0, 258)
    const alias = rows.room[257].correctionStanzaIds![0]
    expect((await cache.findRetractionTargets('room', ROOM, alias))?.candidates).toHaveLength(1)
    const db = await openDB(DB_NAME)
    expect(db.version).toBe(13)
    expect(await db.count(CHAT_STORE)).toBe(0)
    expect(await db.count(ROOM_STORE)).toBe(258)
    db.close()
    expect(cacheMigrationStore.getState().progress).toBeNull()
  })

  it('stops publishing an old account migration after the storage scope changes', async () => {
    await seedV5()
    const progress: Array<number | null | 'idle'> = []
    const unsubscribe = cacheMigrationStore.subscribe(({ progress: value }) => {
      progress.push(value ? value.percent : 'idle')
      if (value?.percent === 0) setStorageScopeJid('other@example.test')
    })
    try {
      await cache.getMessages('chat', CHAT)
      expect(progress).toEqual([null, 0, 'idle'])
      expect(cacheMigrationStore.getState().progress).toBeNull()
    } finally {
      unsubscribe()
    }
  })

  it('preserves every row and key, then resolves and retracts cached correction aliases', async () => {
    const rows = await seedV5()
    expect((await cache.findRetractionTargets('chat', CHAT, 'older-alias'))?.candidates).toHaveLength(1)
    expect((await cache.findRetractionTargets('room', ROOM, 'older-alias'))?.candidates).toHaveLength(1)
    expect(await cache.findRetractionTargets('chat', 'other@example.test', 'older-alias')).toBeUndefined()
    expect(await cache.findRetractionTargets('room', 'other@conference.example.test', 'older-alias')).toBeUndefined()
    const db = await openDB(DB_NAME)
    expect(db.version).toBe(13)
    for (const [store, row, scope] of [[CHAT_STORE, rows.chat, CHAT_SCOPE], [ROOM_STORE, rows.room, roomScope(ROOM)]] as const) {
      const saved = await db.getAll(store)
      expect(saved).toEqual([{
        ...row, ...(store === ROOM_STORE ? { correctionArchiveId: row.stanzaId } : {}),
        identityKeys: [...new Set([...row.identityKeys, ...correctionReferenceKeys(scope, row)])].sort(),
      }])
    }
    db.close()
    await retractUnresidentChatTarget(CHAT, { targetId: 'older-alias', actorJid: 'other@example.test', retractedAt: 2000 })
    await retractUnresidentRoomTarget(ROOM, { targetId: 'older-alias', actorJid: rows.room.from, actorOccupantId: 'other-occupant', retractedAt: 2000 })
    expect((await cache.getMessages('chat', CHAT))[0].body).toBe(rows.chat.body)
    expect((await cache.getMessages('room', ROOM))[0].body).toBe(rows.room.body)
    await retractUnresidentChatTarget(CHAT, { targetId: 'older-alias', actorJid: rows.chat.from, retractedAt: 2000 })
    await retractUnresidentRoomTarget(ROOM, { targetId: 'older-alias', actorJid: rows.room.from, actorOccupantId: rows.room.occupantId, retractedAt: 2000 })
    expect((await cache.getMessages('chat', CHAT))[0]).toMatchObject({ isRetracted: true, body: '' })
    expect((await cache.getMessages('room', ROOM))[0]).toMatchObject({ isRetracted: true, body: '' })
  })

  it('performs ordinary correction lookups without reading whole histories after upgrading', async () => {
    const rows = await seedV5()
    await cache.findRetractionTargets('chat', CHAT, 'older-alias')
    const getAll = IDBIndex.prototype.getAll
    vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, ...args) {
      if (this.name === 'conversationId' || this.name === 'roomJid') throw new Error('whole history read')
      return getAll.apply(this, args)
    })
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(() => { throw new Error('whole store read') })
    const updates = { isEdited: true, body: 'new correction', correctionRevision: { ids: ['stanza:new-alias'], supersedes: [], archiveTimestamp: 3000 }, correctionStanzaIds: ['new-alias'] }
    expect(await cache.applyCorrection('chat', CHAT, 'original', updates, { actorJid: rows.chat.from })).toMatchObject({ body: 'new correction' })
    expect(await cache.applyCorrection('room', ROOM, 'original', updates, { actorJid: rows.room.from, actorOccupantId: rows.room.occupantId })).toMatchObject({ body: 'new correction' })
    expect((await cache.findRetractionTargets('chat', CHAT, 'older-alias'))?.candidates[0].body).toBe('new correction')
    expect((await cache.findRetractionTargets('room', ROOM, 'older-alias'))?.candidates[0].body).toBe('new correction')
  })

  it('rolls back completed batches in both stores when a write request fails', async () => {
    const rows = await seedManyV5(258, 258)
    const progress: unknown[] = []
    const unsubscribe = cacheMigrationStore.subscribe(state => { progress.push(state.progress) })
    const put = IDBObjectStore.prototype.put
    let updates = 0
    const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      // 86 chat updates span two batches; fail after one room update too.
      // add() on an existing key produces a real asynchronous ConstraintError.
      if (++updates === 88) return this.add(value, key)
      return put.call(this, value, key)
    })
    await cache.findRetractionTargets('chat', CHAT, 'older-alias')
    unsubscribe()
    expect(progress).toContainEqual({ percent: 0 })
    expect(progress.at(-1)).toBeNull()
    expect(cacheMigrationStore.getState().progress).toBeNull()
    fault.mockRestore()
    const db = await openDB(DB_NAME)
    expect(db.version).toBe(5)
    expect(updates).toBe(88)
    expect(await db.getAll(CHAT_STORE)).toEqual(rows.chat)
    expect(await db.getAll(ROOM_STORE)).toEqual(rows.room)
    db.close()
  })

  it('rolls back prior batches and retries when a later batch cannot be read', async () => {
    const rows = await seedManyV5(258, 0)
    const getAll = IDBObjectStore.prototype.getAll
    let reads = 0
    const fault = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.transaction.mode === 'versionchange' && ++reads === 2) throw new Error('batch read interrupted')
      return getAll.apply(this, args)
    })
    expect(await cache.getMessages('chat', CHAT)).toEqual([])
    fault.mockRestore()
    expect(cacheMigrationStore.getState().progress).toBeNull()
    const db = await openDB(DB_NAME)
    expect(db.version).toBe(5)
    expect(await db.getAll(CHAT_STORE)).toEqual(rows.chat)
    expect(await db.count(ROOM_STORE)).toBe(0)
    db.close()
    // The final partial batch contains a correction needing backfill.
    const alias = rows.chat[257].correctionStanzaIds![0]
    expect((await cache.findRetractionTargets('chat', CHAT, alias))?.candidates).toHaveLength(1)
  })

  it('retries an interrupted upgrade on the next cache read without reloading the app', async () => {
    const rows = await seedV5()
    const put = IDBObjectStore.prototype.put
    const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new Error('backfill interrupted')
    })

    expect(await cache.getMessages('chat', CHAT)).toEqual([])
    fault.mockRestore()
    expect(IDBObjectStore.prototype.put).toBe(put)

    expect(await cache.getMessages('chat', CHAT)).toMatchObject([{ body: rows.chat.body }])
    expect(await cache.getMessages('room', ROOM)).toMatchObject([{ body: rows.room.body }])
  })
})

describe('version-11 index cleanup', () => {
  // The compound conv_timestamp / room_timestamp indexes serve every time-ordered
  // read, so a bare timestamp index only costs a write per stored message.
  async function indexNames(): Promise<Record<string, string[]>> {
    const db = await openDB(DB_NAME)
    try {
      const tx = db.transaction([CHAT_STORE, ROOM_STORE])
      return Object.fromEntries([CHAT_STORE, ROOM_STORE].map(name =>
        [name, [...tx.objectStore(name).indexNames].sort()]))
    } finally { db.close() }
  }

  const expected = {
    [CHAT_STORE]: ['conv_timestamp', 'conversationId', 'encryptedPayload', 'identityKeys', 'ids', 'ownArchive'],
    [ROOM_STORE]: ['identityKeys', 'ids', 'roomCorrections', 'roomJid', 'room_timestamp', 'room_ts_from_id', 'uncoveredRoom'],
  }

  it('drops the timestamp index from both message stores of an existing cache, keeping its rows', async () => {
    const rows = await seedV5()
    await cache.getMessages('chat', CHAT)
    expect(await indexNames()).toEqual(expected)
    expect((await cache.getMessages('chat', CHAT)).map(m => m.body)).toEqual([rows.chat.body])
    expect((await cache.getMessages('room', ROOM)).map(m => m.body)).toEqual([rows.room.body])
  })

  it('creates no timestamp index on a fresh cache', async () => {
    await cache.getMessages('chat', CHAT)
    expect(await indexNames()).toEqual(expected)
  })
})

describe('room archive coverage index migration', () => {
  it('indexes a legacy retraction across batches without reading chats or rewriting archived rows', async () => {
    const { room } = await seedManyV5(10, 300)
    const old = await openDB(DB_NAME, 11)
    const tx = old.transaction(ROOM_STORE, 'readwrite')
    await Promise.all(room.map(row => tx.store.put({ ...row, isEdited: false, originalBody: undefined, correctionStanzaIds: [] })))
    await tx.done
    const latest = room[299]
    const legacy = {
      ...latest, cacheKey: 'zz-legacy', body: '', isRetracted: true, retractedAt: 5000,
      stanzaId: undefined, identityKeys: latest.identityKeys.slice(1), ids: ['different-client-id'],
    }
    await old.put(ROOM_STORE, legacy)
    old.close()

    const reads = vi.spyOn(IDBObjectStore.prototype, 'getAll')
    const writes = vi.spyOn(IDBObjectStore.prototype, 'put')
    const page = (await cache.getMessages('room', ROOM, { limit: 101, latest: true }))
      .filter(row => !row.isRetracted)
    expect(reads.mock.contexts.some(store => store instanceof IDBObjectStore && store.name === CHAT_STORE)).toBe(false)
    expect(writes).toHaveBeenCalledTimes(1)
    const db = await openDB(DB_NAME)
    expect(await db.getAllKeysFromIndex(ROOM_STORE, 'uncoveredRoom', ROOM)).toEqual(['zz-legacy'])
    db.close()

    expect(page).toHaveLength(100)
    expect(page[99].id).toBe(latest.id)
    await cache.reconcileHistoryMessages('room', page, () => [])
    const result = await cache.reconcileHistoryMessages('room', page, () => [])
    expect(result[99]).toMatchObject({ isRetracted: true, body: '' })
  })

  it('atomically backfills v12 corrections, retries after abort and leaves ordinary rows untouched', async () => {
    const { room } = await seedManyV5(1, 300)
    const old = await openDB(DB_NAME, 12, {
      upgrade(_db, _old, _next, tx) {
        tx.objectStore(ROOM_STORE).createIndex('uncoveredRoom', 'uncoveredRoom')
      },
    })
    const plain = { ...room[0], isEdited: false, originalBody: undefined }
    const legacy = { ...room[299], stanzaId: undefined, isRetracted: true, body: '', uncoveredRoom: ROOM }
    await old.put(ROOM_STORE, plain)
    await old.put(ROOM_STORE, legacy)
    old.close()
    const put = IDBObjectStore.prototype.put
    const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (args[0].cacheKey === legacy.cacheKey) throw new Error('interrupted correction backfill')
      return put.apply(this, args)
    })
    await cache.getMessages('room', ROOM)
    fault.mockRestore()
    const previous = await openDB(DB_NAME)
    expect(previous.version).toBe(12)
    expect(previous.transaction(ROOM_STORE).store.indexNames.contains('roomCorrections')).toBe(false)
    expect(await previous.get(ROOM_STORE, room[1].cacheKey)).toEqual(room[1])
    previous.close()
    const writes = vi.spyOn(IDBObjectStore.prototype, 'put')
    const page = await cache.getMessages('room', ROOM)
    expect(writes).toHaveBeenCalledTimes(299)
    expect(page.every(row => !('correctionArchiveId' in row))).toBe(true)
    const db = await openDB(DB_NAME)
    expect(db.version).toBe(13)
    expect(await db.countFromIndex(ROOM_STORE, 'roomCorrections')).toBe(299)
    expect(await db.getKeyFromIndex(ROOM_STORE, 'roomCorrections', [ROOM, ''])).toBe(legacy.cacheKey)
    expect(await db.get(ROOM_STORE, plain.cacheKey)).toEqual(plain)
    db.close()
  })

  it('rolls back a failed v11 backfill and indexes only uncovered rows on retry', async () => {
    const { room } = await seedV5()
    const old = await openDB(DB_NAME, 11)
    const unarchived = { ...room, cacheKey: 'local', stanzaId: undefined, correctionStanzaIds: [], identityKeys: room.identityKeys.slice(1) }
    const missingKey = { ...unarchived, cacheKey: 'missing', stanzaId: 'not-indexed' }
    await old.put(ROOM_STORE, unarchived)
    await old.put(ROOM_STORE, missingKey)
    old.close()

    const put = IDBObjectStore.prototype.put
    const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === ROOM_STORE && args[0].cacheKey === 'missing') throw new Error('backfill interrupted')
      return put.apply(this, args)
    })
    await cache.getMessages('room', ROOM)
    fault.mockRestore()
    const previous = await openDB(DB_NAME)
    expect(previous.version).toBe(11)
    expect(await previous.get(ROOM_STORE, 'local')).toEqual(unarchived)
    expect(previous.transaction(ROOM_STORE).store.indexNames.contains('uncoveredRoom')).toBe(false)
    previous.close()

    const messages = await cache.getMessages('room', ROOM)
    expect(messages).toHaveLength(3)
    for (const message of messages) expect(message).not.toHaveProperty('uncoveredRoom')
    const db = await openDB(DB_NAME)
    expect(db.version).toBe(13)
    expect(await db.getAllKeysFromIndex(ROOM_STORE, 'uncoveredRoom', ROOM)).toEqual(['local', 'missing'])
    expect(await db.get(ROOM_STORE, 'local')).toMatchObject(unarchived)
    db.close()
  })
})
