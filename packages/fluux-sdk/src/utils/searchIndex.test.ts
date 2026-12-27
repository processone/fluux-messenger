import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi, expectTypeOf } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory, IDBObjectStore, IDBIndex, IDBCursor } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { RoomMessage } from '../core/types'
import type { StoredMessage } from '../core/types/message-internal'
import { setStorageScopeJid, _resetStorageScopeForTesting } from './storageScope'
import { backfillRoomStanzaId } from './roomStanzaId'
import { identityKeys, roomScope } from './messageIdentity'
import { _clearRetractedIdentitiesForTesting, noteRetractedIdentity, roomRetractionAliases } from './retractedIdentities'

// Must import after fake-indexeddb/auto
import {
  initSearchIndex,
  migrateSearchPostings,
  indexMessage,
  indexMessages,
  removeMessage,
  removeConversation,
  updateMessage,
  search,
  backfillFromMessageCache,
  rebuildSearchIndex,
  clearSearchIndex,
  closeSearchIndex,
  isFilterIndexReady,
  tokenize,
  parseSearchQuery,
  _resetDBForTesting,
} from './searchIndex'
import { _resetDBForTesting as _resetMessageCacheDB } from './messageCache'
import * as messageCache from './messageCache'
import { retractChatMessageInStorage } from '../stores/shared/retractionStorage'
import { cachedDeletions } from './savedLatestCopy'
import { buildSavedMessage } from './savedMessageBuilder'
import type { SearchIndexResult } from './searchIndex'

// =============================================================================
// Test helpers
// =============================================================================

function createChatMessage(conversationId: string, overrides: Partial<StoredMessage> = {}): StoredMessage {
  return {
    stanzaId: undefined, originId: undefined,
    type: 'chat',
    id: `msg-${Math.random().toString(36).slice(2)}`,
    conversationId,
    from: 'user@example.com',
    body: 'Test message',
    timestamp: new Date(),
    isOutgoing: false,
    ...overrides,
  }
}

function createRoomMessage(roomJid: string, overrides: Partial<RoomMessage> = {}): RoomMessage {
  return {
    stanzaId: undefined, originId: undefined, occupantId: undefined,
    type: 'groupchat',
    id: `room-msg-${Math.random().toString(36).slice(2)}`,
    roomJid,
    from: `${roomJid}/user`,
    body: 'Test room message',
    timestamp: new Date(),
    isOutgoing: false,
    nick: 'user',
    ...overrides,
  }
}

async function openVersion4Search(scope = 'test@example.com') {
  return openDB(`fluux-search-index:${scope}`, 4, {
    upgrade(db) {
      db.createObjectStore('search-tokens', { keyPath: 'token' })
      const docs = db.createObjectStore('search-docs', { keyPath: 'indexId' })
      docs.createIndex('conversationId', 'conversationId')
      docs.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
      db.createObjectStore('search-meta', { keyPath: 'key' })
    },
  })
}

async function seedUnfinishedSearch() {
  const db = await openVersion4Search()
  const archived = createChatMessage('emma@example.com', {
    id: 'archive-review', from: 'emma@example.com', body: 'Ready for review', timestamp: new Date('2024-01-01T10:00:00Z'),
  })
  try {
    const tx = db.transaction(['search-docs', 'search-tokens'], 'readwrite')
    const indexId = `chat:${messageCache.chatCacheKey(archived)}`
    const tokens = ['ready', 'for', 'review']
    await tx.objectStore('search-docs').put({ indexId, messageId: archived.id, conversationId: archived.conversationId,
      from: archived.from, body: archived.body, tokens, timestamp: archived.timestamp.getTime(), isRoom: false })
    for (const token of tokens) await tx.objectStore('search-tokens').put({ token, postings: [indexId] })
    await tx.done
  } finally { db.close() }
}

// Observing a no-op or initialization must not create the database being checked.
async function readIndexState(scope = 'test@example.com') {
  const name = `fluux-search-index:${scope}`
  expect((await indexedDB.databases()).map(db => db.name)).toContain(name)
  const db = await openDB(name)
  try {
    const stores = [...db.objectStoreNames]
    const tx = db.transaction(stores)
    const entries = await Promise.all(stores.map(async store => [store, {
      keys: await tx.objectStore(store).getAllKeys(),
      values: await tx.objectStore(store).getAll(),
    }] as const))
    await tx.done
    return Object.fromEntries(entries)
  } finally { db.close() }
}

// =============================================================================
// Tests
// =============================================================================

/** The row a correction wrote; fails when it was refused or matched nothing. */
function written(result: StoredMessage | 'refused' | null | undefined): StoredMessage {
  if (!result || result === 'refused') throw new Error(`Correction not written: ${result}`)
  return result
}

describe('searchIndex', () => {
  beforeEach(() => {
    _resetStorageScopeForTesting()
    globalThis.indexedDB = new IDBFactory()
    _resetDBForTesting()
    _resetMessageCacheDB()
    setStorageScopeJid('test@example.com')
  })

  afterEach(async () => {
    await closeSearchIndex()
  })

  // ===========================================================================
  // tokenize
  // ===========================================================================

  it('batches room arrival probes and writes while keeping every matching document searchable', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => createRoomMessage('burst@example.com', {
      id: String(i), stanzaId: 'sid-' + i, body: 'shared needle ' + i,
    }))
    await messageCache.saveMessages('room', rows)
    await initSearchIndex('test@example.com')
    const probes = vi.spyOn(messageCache, 'areRetractedInCache')
    const resolves = vi.spyOn(messageCache, 'resolveMessagesForIndex')
    onTestFinished(() => { vi.restoreAllMocks() })
    await Promise.all(rows.map(row => indexMessage(row)))
    expect(probes.mock.calls.map(([batch]) => batch.length)).toEqual([50, 50, 1])
    expect(resolves.mock.calls.map(([batch]) => batch.length)).toEqual([50, 50, 1])
    const hits = await search('"shared needle"', { limit: 110, conversationId: rows[0].roomJid })
    expect(hits.map(hit => hit.body).sort()).toEqual(rows.map(row => row.body).sort())
  })

  it('orders a removal between bursts and excludes private and tombstoned arrivals', async () => {
    const room = 'burst@example.com'
    const a = createRoomMessage(room, { stanzaId: 'old', body: 'needle obsolete' })
    const b = createRoomMessage(room, { body: 'needle survivor' })
    const secret = { ...createRoomMessage(room, { body: 'needle secret' }), noLocalStore: true }
    const gone = createRoomMessage(room, { body: 'needle deleted', stanzaId: 'deleted' })
    await messageCache.saveMessages('room', [{ ...gone, isRetracted: true }])
    await Promise.all([
      indexMessage(a), removeMessage(a), indexMessage(b), indexMessage(gone),
      indexMessage(secret),
    ])
    expect((await search('needle')).map(hit => hit.body)).toEqual([b.body])
  })

  it('isolates a failed posting without losing neighboring arrivals or overtaking later removals', async () => {
    const rows = ['first', 'broken', 'last'].map(word => createRoomMessage('burst@example.com', { stanzaId: word, body: 'needle ' + word }))
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'search-tokens' && args[0].token === 'broken') throw new Error('failed posting')
      return put.apply(this, args)
    })
    onTestFinished(() => { vi.restoreAllMocks() })
    const indexing = rows.map(row => indexMessage(row))
    const removal = removeMessage(rows[0])
    expect((await Promise.allSettled(indexing)).map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    await removal
    expect((await search('needle')).map(hit => hit.body)).toEqual([rows[2].body])
  })

  it('keeps archive identities apart through duplicate deliveries and a correction', async () => {
    const first = createRoomMessage('burst@example.com', { id: 'shared', stanzaId: 'one', body: 'needle old' })
    const other = { ...first, stanzaId: 'two', body: 'needle other' }
    await Promise.all([indexMessage(first), indexMessage(other), indexMessage(first)])
    expect((await search('needle')).map(hit => hit.body).sort()).toEqual([first.body, other.body])
    await updateMessage({ ...first, body: 'needle revised' })
    expect(await search('old')).toEqual([])
    expect((await search('needle')).map(hit => hit.body).sort()).toEqual([other.body, 'needle revised'])
  })

  it('keeps the original account when the scope changes during a burst', async () => {
    const first = createRoomMessage('burst@example.com', { stanzaId: 'same', body: 'needle first' })
    const pending = indexMessage(first)
    setStorageScopeJid('other@example.com')
    await Promise.all([pending, indexMessage({ ...first, body: 'needle second' })])
    expect((await search('needle')).map(hit => hit.body)).toEqual(['needle second'])
    setStorageScopeJid('test@example.com')
    expect((await search('needle')).map(hit => hit.body)).toEqual([first.body])
  })

  // FLM-1236: deleting one archived occurrence must not discard another with the same bare ID.
  it('keeps the other archived chat searchable after deleting a selected message with a shared stanza ID', async () => {
    const peer = 'travel@example.com'
    const earlier = createChatMessage(peer, { from: peer, id: 'rail-directions', stanzaId: 'desk-37',
      ownArchiveId: 'platform-directions', ownArchiveBy: 'test@example.com', body: 'Use the platform entrance' })
    const later = { ...earlier, ownArchiveId: 'north-directions', body: 'Use the north entrance' }
    onTestFinished(_clearRetractedIdentitiesForTesting)
    expect(await messageCache.saveMessages('chat', [earlier, later])).toBe(true)
    await indexMessages([earlier, later])
    expect((await search('entrance')).map(row => row.body).sort()).toEqual([later.body, earlier.body])

    expect(await retractChatMessageInStorage(peer, earlier, {}, 'test@example.com', earlier.stanzaId, true)).toBe(true)
    expect(await messageCache.getMessage('chat', peer, earlier.id, earlier)).toMatchObject({ isRetracted: true, body: '' })
    expect(await messageCache.getMessage('chat', peer, later.id, later)).toMatchObject({ body: later.body })
    expect((await search('entrance')).map(row => row.body)).toEqual([later.body])
    const saved = [earlier, later].map(row => buildSavedMessage(row, 'test@example.com'))
    expect(await cachedDeletions(saved, 'test@example.com')).toEqual(new Set([saved[0].id]))
  })

  it.each([undefined, 'archive'])('deduplicates a cached search document with prior stanza %s', async stanzaId => {
    const legacy = createRoomMessage('room@conference.example.com', {
      id: 'reused', stanzaId, occupantId: 'peer', body: 'Searchable legacy content', timestamp: new Date(1000),
    })
    const replay = { ...legacy, stanzaId: 'archive' }
    const confirmed = { ...replay }
    await messageCache.saveMessage('room', legacy)
    await indexMessage(legacy)
    expect(await search('Searchable')).toHaveLength(1)
    await messageCache.saveMessage('room', confirmed)
    await indexMessage(confirmed)
    const results = await search('Searchable')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ stanzaId: 'archive', body: legacy.body })
    await removeMessage(confirmed)
    expect(await search('Searchable')).toEqual([])
  })

  it.each(['body', 'timestamp'])('retains distinct archive entries when %s differs despite a reused client ID', async difference => {
    const legacy = createRoomMessage('room@conference.example.com', {
      id: 'reused', stanzaId: 'archive', occupantId: 'peer', body: 'Searchable legacy content', timestamp: new Date(1000),
    })
    const later = { ...legacy, stanzaId: 'later-archive', ...(difference === 'body' ? { body: 'Searchable later content' } : { timestamp: new Date(2000) }) }
    const confirmed = { ...later }
    await messageCache.saveMessage('room', legacy)
    await indexMessage(legacy)
    await messageCache.saveMessage('room', confirmed)
    await indexMessage(confirmed)
    expect(await search('Searchable')).toHaveLength(2)
    await removeMessage(confirmed)
    expect(await search('Searchable')).toEqual([expect.objectContaining({ body: legacy.body, timestamp: legacy.timestamp.getTime() })])
  })

  describe('tokenize', () => {
    it('should split text into lowercase tokens', () => {
      expect(tokenize('Hello World')).toEqual(['hello', 'world'])
    })

    it('should drop single-character tokens', () => {
      expect(tokenize('I am a test')).toEqual(['am', 'test'])
    })

    it('should handle punctuation', () => {
      expect(tokenize('hello, world! how are you?')).toEqual(['hello', 'world', 'how', 'are', 'you'])
    })

    it('should handle empty string', () => {
      expect(tokenize('')).toEqual([])
    })

    it('should handle unicode text', () => {
      expect(tokenize('café résumé')).toEqual(['café', 'résumé'])
    })

    it('should split on hyphens and underscores', () => {
      expect(tokenize('well-known under_score')).toEqual(['well', 'known', 'under', 'score'])
    })
  })

  // ===========================================================================
  // indexMessage + search
  // ===========================================================================

  describe('indexMessage and search', () => {
    it('should index a chat message and find it by keyword', async () => {
      const msg = createChatMessage('alice@example.com', {
        id: 'chat-msg-42',
        body: 'Hello world from Alice',
      })

      await indexMessage(msg)

      const results = await search('hello')
      expect(results).toHaveLength(1)
      expect(results[0].body).toBe('Hello world from Alice')
      expect(results[0].conversationId).toBe('alice@example.com')
      expect(results[0].messageId).toBe('chat-msg-42')
      expect(results[0].isRoom).toBe(false)
    })

    it('should index a room message and find it', async () => {
      const msg = createRoomMessage('room@conference.example.com', {
        id: 'room-msg-77',
        body: 'Meeting notes for today',
        stanzaId: 'stanza-123',
        originId: 'origin-123',
        occupantId: 'occupant-123',
      })

      await indexMessage(msg)

      const results = await search('meeting')
      expect(results).toHaveLength(1)
      expect(results[0].conversationId).toBe('room@conference.example.com')
      expect(results[0].isRoom).toBe(true)
      expect(results[0].messageId).toBe('room-msg-77')
      expect(results[0]).toMatchObject({
        stanzaId: 'stanza-123',
        originId: 'origin-123',
        occupantId: 'occupant-123',
      })
    })

    it('should read a legacy document without optional identity fields', async () => {
      const db = await openVersion4Search()
      const tx = db.transaction(['search-tokens', 'search-docs'], 'readwrite')
      await tx.objectStore('search-docs').put({
        indexId: 'room:legacy-archive',
        messageId: 'legacy-message',
        tokens: ['legacy'],
        conversationId: 'legacy@conference.example.com',
        from: 'legacy@conference.example.com/alice',
        timestamp: 1_700_000_000_000,
        isRoom: true,
        body: 'legacy searchable body',
      })
      await tx.objectStore('search-tokens').put({
        token: 'legacy',
        postings: ['room:legacy-archive'],
      })
      await tx.done
      db.close()

      expect(await search('legacy')).toEqual([
        expect.objectContaining({
          messageId: 'legacy-message',
          body: 'legacy searchable body',
        }),
      ])
    })

    it('should include nick in room message search results', async () => {
      await indexMessage(createRoomMessage('room@conference.example.com', {
        body: 'Hello from the room',
        nick: 'Alice',
        stanzaId: 'stanza-nick-1',
      }))

      const results = await search('hello')
      expect(results).toHaveLength(1)
      expect(results[0].nick).toBe('Alice')
      expect(results[0].isRoom).toBe(true)
    })

    it('should fall back to nick from occupant JID when nick field is not stored', async () => {
      // Simulate old indexed data: room message with from=room@server/Holger
      await indexMessage(createRoomMessage('room@conference.example.com', {
        body: 'Fallback nick test',
        from: 'room@conference.example.com/Holger',
        nick: 'Holger',
        stanzaId: 'stanza-fallback-nick',
      }))

      const results = await search('fallback')
      expect(results).toHaveLength(1)
      // Even if nick wasn't stored in the index (old data), the from JID resource is used
      expect(results[0].nick).toBe('Holger')
    })

    it('should not include nick in chat message search results', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'Hello from DM',
      }))

      const results = await search('hello')
      expect(results).toHaveLength(1)
      expect(results[0].nick).toBeUndefined()
      expect(results[0].isRoom).toBe(false)
    })

    it('should find messages matching ALL query terms (AND logic)', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'The quick brown fox',
      }))
      await indexMessage(createChatMessage('bob@example.com', {
        body: 'The quick red car',
      }))

      const results = await search('quick brown')
      expect(results).toHaveLength(1)
      expect(results[0].body).toBe('The quick brown fox')
    })

    it('should support prefix matching on the last query term', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'conversation about coffee',
      }))

      const results = await search('coff')
      expect(results).toHaveLength(1)
      expect(results[0].body).toBe('conversation about coffee')
    })

    it('should support prefix matching with multi-word queries', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'quarterly report deadline approaching',
      }))
      await indexMessage(createChatMessage('bob@example.com', {
        body: 'quarterly earnings report',
      }))

      // 'quarterly' exact, 'rep' prefix → matches both
      const results = await search('quarterly rep')
      expect(results).toHaveLength(2)
    })

    it('should return empty for non-matching query', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'Hello world',
      }))

      const results = await search('nonexistent')
      expect(results).toHaveLength(0)
    })

    it('should return empty for empty query', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'Hello world',
      }))

      const results = await search('')
      expect(results).toHaveLength(0)
    })

    it('should return empty for single-char query', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'Hello world',
      }))

      // Single char tokens are filtered out
      const results = await search('h')
      expect(results).toHaveLength(0)
    })

    it('should be case-insensitive', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'HELLO World',
      }))

      const results = await search('hello')
      expect(results).toHaveLength(1)
    })
  })

  // ===========================================================================
  // Result ordering and limits
  // ===========================================================================

  describe('result ordering and limits', () => {
    it('should sort results by timestamp descending (newest first)', async () => {
      const older = new Date('2024-01-01T10:00:00Z')
      const newer = new Date('2024-06-01T10:00:00Z')

      await indexMessage(createChatMessage('alice@example.com', {
        id: 'old-msg',
        body: 'hello from the past',
        timestamp: older,
      }))
      await indexMessage(createChatMessage('alice@example.com', {
        id: 'new-msg',
        body: 'hello from the future',
        timestamp: newer,
      }))

      const results = await search('hello')
      expect(results).toHaveLength(2)
      expect(results[0].timestamp).toBe(newer.getTime())
      expect(results[1].timestamp).toBe(older.getTime())
    })

    it('should respect limit option', async () => {
      for (let i = 0; i < 10; i++) {
        await indexMessage(createChatMessage('alice@example.com', {
          id: `msg-${i}`,
          body: `test message number ${i}`,
          timestamp: new Date(Date.now() - i * 1000),
        }))
      }

      const results = await search('test', { limit: 3 })
      expect(results).toHaveLength(3)
    })
  })

  describe.each(['fresh-v7', 'upgraded-v7', 'unfinished-v6'] as const)('scoped searches (%s)', layout => {
    const legacy = layout === 'unfinished-v6'
    beforeEach(async () => {
      if (layout !== 'fresh-v7') await seedUnfinishedSearch()
      if (!legacy) await migrateSearchPostings()
    })

    async function seed() {
      for (let i = 0; i < 60; i++) {
        await indexMessage(createChatMessage(i % 2 ? 'alice@example.com' : 'bob@example.com', {
          id: `scoped-${i}`,
          body: `common word ${i}`,
          timestamp: new Date(1_700_000_000_000 + i * 1000),
        }))
      }
      await indexMessage(createRoomMessage('dev@conference.example.com', {
        body: 'common word in a room',
        stanzaId: 'scoped-room',
        timestamp: new Date(1_700_000_000_000 + 99_000),
      }))
    }

    it('returns the newest matches of the scope, newest first', async () => {
      await seed()
      const results = await search('common', { conversationId: 'alice@example.com', limit: 3 })
      expect(results.map((r) => r.messageId)).toEqual(['scoped-59', 'scoped-57', 'scoped-55'])
      const chats = await search('common', { isRoom: false, limit: 2 })
      expect(chats.map((r) => r.messageId)).toEqual(['scoped-59', 'scoped-58'])
      const rooms = await search('common', { isRoom: true })
      expect(rooms).toHaveLength(1)
      expect(rooms[0].isRoom).toBe(true)
    })

    it.skipIf(legacy)('uses the conversation lookup for a small scoped search', async () => {
      await seed()
      const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
      try {
        expect((await search('common', { conversationId: 'alice@example.com', limit: 3 })).map(row => row.messageId))
          .toEqual(['scoped-59', 'scoped-57', 'scoped-55'])
        const ranges = reads.mock.calls.flatMap(([query], i) =>
          (reads.mock.instances[i] as IDBIndex).name === 'conversationId' ? [query] : [])
        expect(ranges).toEqual([expect.objectContaining({ lower: 'alice@example.com', upper: 'alice@example.com' })])
      } finally { reads.mockRestore() }
    })

    it('matches an unscoped search filtered afterwards, ties and phrases included', async () => {
      for (let i = 0; i < 40; i++) {
        await indexMessage(createChatMessage(i % 3 ? 'alice@example.com' : 'bob@example.com', {
          id: `tie-${i}`,
          body: i % 4 ? `common word ${i}` : `common phrase here ${i}`,
          timestamp: new Date(1_700_000_000_000 + Math.floor(i / 4) * 1000),
        }))
      }
      await indexMessage(createRoomMessage('dev@conference.example.com', {
        body: 'common phrase here in a room', stanzaId: 'tie-room',
        timestamp: new Date(1_700_000_000_000 + 3000),
      }))
      const all = await search('common', { limit: 1000 })
      const phraseAll = await search('"common phrase"', { limit: 1000 })
      const cases: Array<[string, { conversationId?: string; isRoom?: boolean }, (r: SearchIndexResult) => boolean]> = [
        ['common', { conversationId: 'alice@example.com' }, (r) => r.conversationId === 'alice@example.com'],
        ['common', { isRoom: false }, (r) => !r.isRoom],
        ['common', { conversationId: 'dev@conference.example.com', isRoom: true }, (r) => r.isRoom && r.conversationId === 'dev@conference.example.com'],
        ['common', { conversationId: 'nobody@example.com' }, () => false],
        ['"common phrase"', { conversationId: 'bob@example.com' }, (r) => r.conversationId === 'bob@example.com'],
      ]
      for (const [query, scope, keep] of cases) {
        const base = query.startsWith('"') ? phraseAll : all
        for (const limit of [1, 5, 1000]) {
          const got = await search(query, { ...scope, limit })
          expect(got.map((r) => r.indexId)).toEqual(base.filter(keep).slice(0, limit).map((r) => r.indexId))
        }
      }
    })

    it('fetches no excluded document when the limit truncates or a retraction is skipped', async () => {
      await seed()
      vi.spyOn(messageCache, 'areRetractedInCache').mockImplementation(async (messages) =>
        messages.map((m) => m.id === 'scoped-59'))
      const indexedRows: string[][] = []
      const fetched: string[] = []
      const get = IDBObjectStore.prototype.get
      const trace = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = get.apply(this, args)
        if (this.name === 'search-docs') request.addEventListener('success', () => {
          if (request.result) fetched.push(request.result.indexId)
        }, { once: true })
        return request
      })
      const getAll = IDBIndex.prototype.getAll
      const read = vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, ...args) {
        const request = getAll.apply(this, args)
        if (this.name === 'conversationId' && this.objectStore.name === 'search-docs') {
          request.addEventListener('success', () => indexedRows.push(request.result.map(row => row.conversationId)), { once: true })
        }
        return request
      })
      try {
        const results = await search('common', { conversationId: 'alice@example.com', limit: 2 })
        expect(results.map(r => r.messageId)).toEqual(['scoped-57', 'scoped-55'])
        if (legacy) {
          expect(new Set(fetched).size).toBe(30)
          expect(fetched.every(id => id.startsWith('chat:alice@example.com'))).toBe(true)
          expect(indexedRows).toEqual([])
        } else expect(indexedRows).toEqual([Array(30).fill('alice@example.com')])
      } finally { trace.mockRestore(); read.mockRestore(); vi.restoreAllMocks() }
    })

    it.skipIf(legacy)('reads only one document for a rare match in a global search', async () => {
      for (let i = 0; i < 80; i++) {
        await indexMessage(createChatMessage('alice@example.com', {
          id: `busy-${i}`, body: `ordinary chatter ${i}`,
          timestamp: new Date(1_700_000_000_000 + i * 1000),
        }))
      }
      await indexMessage(createChatMessage('alice@example.com', {
        id: 'rare-1', body: 'ordinary zebrafish sighting',
        timestamp: new Date(1_700_000_100_000),
      }))
      const reads = vi.spyOn(IDBIndex.prototype, 'get')
      try {
        expect((await search('zebrafish')).map(r => r.messageId)).toEqual(['rare-1'])
        expect(reads.mock.instances.filter(index => (index as IDBIndex).name === 'docNo')).toHaveLength(1)
      } finally { reads.mockRestore() }
    })

    it.runIf(legacy)('probes a rare scoped match without enumerating the conversation', async () => {
      await seed()
      await indexMessage(createChatMessage('alice@example.com', { id: 'rare-scoped', body: 'A zebrafish sighting' }))
      const reads = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
      const steps = vi.spyOn(IDBCursor.prototype, 'continue')
      try {
        expect((await search('zebrafish', { conversationId: 'alice@example.com' })).map(row => row.messageId)).toEqual(['rare-scoped'])
        expect(reads).not.toHaveBeenCalled()
        expect(steps.mock.calls.length).toBeLessThan(5)
      } finally { vi.restoreAllMocks() }
    })

    it('judges retractions only for the documents it walks, not every match', async () => {
      await seed()
      const spy = vi.spyOn(messageCache, 'areRetractedInCache')
      const results = await search('common', { limit: 3 })
      expect(results.map(r => r.stanzaId ?? r.messageId)).toEqual(['scoped-room', 'scoped-59', 'scoped-58'])
      const judged = spy.mock.calls.reduce((n, [messages]) => n + messages.length, 0)
      expect(judged).toBeGreaterThan(0)
      expect(judged).toBeLessThan(30)
      spy.mockRestore()
    })

    it('fills the limit past a retracted newest match', async () => {
      await seed()
      vi.spyOn(messageCache, 'areRetractedInCache').mockImplementation(async (messages) =>
        messages.map((m) => m.id === 'scoped-59'))
      const results = await search('common', { isRoom: false, limit: 2 })
      expect(results.map((r) => r.messageId)).toEqual(['scoped-58', 'scoped-57'])
      vi.restoreAllMocks()
    })
  })

  // ===========================================================================
  // Conversation filtering
  // ===========================================================================

  describe('conversation filtering', () => {
    it('should filter results by conversationId', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'secret plans for lunch',
      }))
      await indexMessage(createChatMessage('bob@example.com', {
        body: 'secret meeting agenda',
      }))

      const results = await search('secret', { conversationId: 'alice@example.com' })
      expect(results).toHaveLength(1)
      expect(results[0].conversationId).toBe('alice@example.com')
    })

    it('should filter room messages by roomJid', async () => {
      await indexMessage(createRoomMessage('dev@conference.example.com', {
        body: 'deploy the feature branch',
        stanzaId: 'stanza-1',
      }))
      await indexMessage(createRoomMessage('general@conference.example.com', {
        body: 'deploy to production',
        stanzaId: 'stanza-2',
      }))

      const results = await search('deploy', { conversationId: 'dev@conference.example.com' })
      expect(results).toHaveLength(1)
      expect(results[0].conversationId).toBe('dev@conference.example.com')
    })
  })

  describe('removeConversation', () => {
    async function storedWordCounts(): Promise<Map<string, number>> {
      const db = await openDB('fluux-search-index:test@example.com')
      try {
        const keys = await db.getAllKeys('search-postings') as [string, number, number][]
        const counts = new Map<string, number>()
        for (const [word] of keys) counts.set(word, (counts.get(word) ?? 0) + 1)
        return counts
      } finally { db.close() }
    }

    it('drops every document and posting of a deleted chat, and nothing else', async () => {
      await indexMessage(createChatMessage('alice@example.com', { id: 'a1', body: 'secret alpaca plans' }))
      await indexMessage(createChatMessage('alice@example.com', { id: 'a2', body: 'secret second note' }))
      await indexMessage(createChatMessage('bob@example.com', { id: 'b1', body: 'secret meeting' }))
      await indexMessage(createRoomMessage('alice@example.com', { stanzaId: 's1', body: 'secret room talk' }))

      await removeConversation('chat', 'alice@example.com')

      const results = await search('secret')
      expect(results.map(r => [r.conversationId, r.isRoom]).sort()).toEqual([
        ['alice@example.com', true], ['bob@example.com', false],
      ])
      expect(await search('alpaca')).toEqual([])
      const tokens = await storedWordCounts()
      // A token only the deleted chat used is gone, not left with an empty list.
      expect(tokens.has('alpaca')).toBe(false)
      expect(tokens.get('secret')).toBe(2)
    })

    it('drops a deleted room without touching a chat sharing its JID', async () => {
      await indexMessage(createRoomMessage('dev@conference.example.com', { stanzaId: 's1', body: 'deploy tonight' }))
      await indexMessage(createRoomMessage('dev@conference.example.com', { stanzaId: 's2', body: 'deploy tomorrow' }))
      await indexMessage(createChatMessage('dev@conference.example.com', { id: 'c1', body: 'deploy privately' }))

      await removeConversation('room', 'dev@conference.example.com')

      expect(await search('deploy')).toEqual([expect.objectContaining({ isRoom: false, body: 'deploy privately' })])
      expect((await storedWordCounts()).has('tonight')).toBe(false)
    })

    it('is a no-op for a conversation with no documents', async () => {
      await indexMessage(createChatMessage('bob@example.com', { body: 'still here' }))
      await removeConversation('chat', 'nobody@example.com')
      expect(await search('still')).toHaveLength(1)
    })

    it('purges only the named account scope', async () => {
      await indexMessage(createChatMessage('alice@example.com', { body: 'scoped secret' }))
      setStorageScopeJid('other@example.com')
      await indexMessage(createChatMessage('alice@example.com', { body: 'scoped secret' }))
      await removeConversation('chat', 'alice@example.com', 'test@example.com')
      expect(await search('scoped')).toHaveLength(1)
      setStorageScopeJid('test@example.com')
      expect(await search('scoped')).toEqual([])
    })
  })

  describe('schema upgrade', () => {
    it('opens a database whose docs store already has the identityKeys index', async () => {
      // A version bump must not re-create an index an earlier upgrade made:
      // IndexedDB throws ConstraintError and the whole index stops opening.
      await closeSearchIndex()
      const legacy = await openDB('fluux-search-index:test@example.com', 2, {
        upgrade(db) {
          db.createObjectStore('search-tokens', { keyPath: 'token' })
          const docs = db.createObjectStore('search-docs', { keyPath: 'indexId' })
          docs.createIndex('timestamp', 'timestamp')
          docs.createIndex('conversationId', 'conversationId')
          docs.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
          db.createObjectStore('search-meta', { keyPath: 'key' })
        },
      })
      legacy.close()
      _resetDBForTesting()

      await expect(initSearchIndex('test@example.com')).resolves.toBeUndefined()
      await indexMessage(createChatMessage('alice@example.com', { body: 'upgraded fine' }))
      expect(await search('upgraded')).toHaveLength(1)
    })

    async function docIndexNames(): Promise<string[]> {
      const db = await openDB('fluux-search-index:test@example.com')
      try { return [...db.transaction('search-docs').store.indexNames].sort() } finally { db.close() }
    }

    it('drops the unused timestamp index from an existing docs store', async () => {
      // Results are sorted in memory, so nothing reads a timestamp index.
      await closeSearchIndex()
      const legacy = await openDB('fluux-search-index:test@example.com', 3, {
        upgrade(db) {
          db.createObjectStore('search-tokens', { keyPath: 'token' })
          const docs = db.createObjectStore('search-docs', { keyPath: 'indexId' })
          docs.createIndex('timestamp', 'timestamp')
          docs.createIndex('conversationId', 'conversationId')
          docs.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
          db.createObjectStore('search-meta', { keyPath: 'key' })
        },
      })
      legacy.close()
      _resetDBForTesting()

      await initSearchIndex('test@example.com')
      expect(await docIndexNames()).toEqual(['conversationId', 'docNo', 'identityKeys'])
    })

    it('creates no timestamp index on a fresh docs store', async () => {
      await initSearchIndex('test@example.com')
      expect(await docIndexNames()).toEqual(['conversationId', 'docNo', 'identityKeys'])
    })
  })

  // ===========================================================================
  // Idempotency and deduplication
  // ===========================================================================

  describe('idempotency', () => {
    it('should not duplicate when indexing the same message twice', async () => {
      const msg = createChatMessage('alice@example.com', {
        id: 'same-id',
        body: 'Hello world',
      })

      await indexMessage(msg)
      await indexMessage(msg)

      const results = await search('hello')
      expect(results).toHaveLength(1)
    })
  })

  // ===========================================================================
  // Skipped messages
  // ===========================================================================

  describe('message filtering', () => {
    it('should skip messages with no body', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: '',
      }))

      const results = await search('')
      expect(results).toHaveLength(0)
    })

    it('should skip retracted messages', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'This was retracted',
        isRetracted: true,
      }))

      const results = await search('retracted')
      expect(results).toHaveLength(0)
    })

    it('should skip noLocalStore messages', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'Ephemeral message',
        noLocalStore: true,
      }))

      const results = await search('ephemeral')
      expect(results).toHaveLength(0)
    })
  })

  // ===========================================================================
  // removeMessage
  // ===========================================================================

  describe('removeMessage', () => {
    it('should remove a message from the index', async () => {
      const msg = createChatMessage('alice@example.com', {
        body: 'Temporary message',
      })

      await indexMessage(msg)
      expect(await search('temporary')).toHaveLength(1)

      await removeMessage(msg)
      expect(await search('temporary')).toHaveLength(0)
    })

    it('should not affect other messages when removing one', async () => {
      const msg1 = createChatMessage('alice@example.com', {
        body: 'Keep this hello',
      })
      const msg2 = createChatMessage('bob@example.com', {
        body: 'Remove this hello',
      })

      await indexMessage(msg1)
      await indexMessage(msg2)
      expect(await search('hello')).toHaveLength(2)

      await removeMessage(msg2)
      const results = await search('hello')
      expect(results).toHaveLength(1)
      expect(results[0].conversationId).toBe('alice@example.com')
    })

    it('leaves stored data unchanged when removing a missing message', async () => {
      await indexMessage(createChatMessage('alice@example.com', { id: 'kept', body: 'Existing review' }))
      const before = await readIndexState()
      await removeMessage(createChatMessage('alice@example.com', { id: 'missing', body: 'Never indexed' }))
      expect(await readIndexState()).toEqual(before)
      expect((await search('existing')).map(r => r.messageId)).toEqual(['kept'])
    })

    // The end of the window a remote search used to open: the projection now
    // files a room result under its archive id with its occupant id, so the
    // document the retraction verifies through the archive id is the one it
    // removes, and the body of a deleted message does not survive in search.
    it('removes an archive-keyed room document a retraction names', async () => {
      const roomJid = 'team@conference.example.com'
      const remote = createRoomMessage(roomJid, {
        id: 'm1',
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        stanzaId: 'ARCHIVE-1',
        originId: 'ORIGIN-1',
        occupantId: 'occupant-alice',
        body: 'launchcode',
      })
      await indexMessages([remote])
      expect(await search('launchcode')).toHaveLength(1)

      await removeMessage(remote)
      expect(await search('launchcode')).toHaveLength(0)
    })

    // A reused nick in a room with neither occupant ids nor archive ids: the
    // session ledger holds the departed occupant's retraction under from+id, and
    // only the delivery channel tells the newcomer's first delivery from a
    // re-delivery of the deleted message (docs/MESSAGE_IDENTIFIERS.md §3).
    describe('after a retraction recorded under a reused nick\'s from+id', () => {
      const roomJid = 'team@conference.example.com'
      const shared = { id: 'reused', from: `${roomJid}/Alice`, nick: 'Alice' }

      beforeEach(async () => {
        await initSearchIndex('test@example.com')
        const deleted = createRoomMessage(roomJid, { ...shared, body: 'deleted secret', timestamp: new Date(1_000), receivedAt: new Date(1_000) })
        noteRetractedIdentity({ kind: 'room', entityId: roomJid }, roomRetractionAliases(deleted), deleted, 1_500)
      })

      afterEach(() => { _clearRetractedIdentitiesForTesting() })

      it('indexes a first delivery received after the retraction', async () => {
        await indexMessage(createRoomMessage(roomJid, { ...shared, body: 'newcomer hello', timestamp: new Date(2_000), receivedAt: new Date(2_000) }))

        expect(await search('newcomer')).toEqual([expect.objectContaining({ body: 'newcomer hello', receivedAt: 2_000 })])
      })

      it('still rejects a re-delivery of the deleted message, and records delivery state', async () => {
        await indexMessage(createRoomMessage(roomJid, { ...shared, body: 'deleted secret', timestamp: new Date(1_000), receivedAt: new Date(3_000), isDelayed: true }))
        await indexMessage(createRoomMessage(roomJid, { id: 'other', from: `${roomJid}/Carol`, nick: 'Carol', body: 'archived note', timestamp: new Date(900), receivedAt: new Date(3_000), isDelayed: true }))

        expect(await search('secret')).toEqual([])
        expect(await search('archived')).toEqual([expect.objectContaining({ isDelayed: true })])
      })
    })

    it('projects the delivery evidence into index results', () => {
      expectTypeOf<SearchIndexResult>().toHaveProperty('receivedAt')
      expectTypeOf<SearchIndexResult>().toHaveProperty('isDelayed')
      expectTypeOf<SearchIndexResult>().toHaveProperty('isOutgoing')
    })

    // Two first deliveries sharing a client id, neither with an occupant nor an
    // archive id, are two documents: the later one takes a receipt-qualified id
    // instead of colliding with the earlier one (docs/MESSAGE_IDENTIFIERS.md §3).
    it.each([{ stanzaId: 'S' }, { originId: 'O' }])('retains authoritative ownership across delayed and live copies: %o', async (identity) => {
      const roomJid = 'team@conference.example.com'
      const delayed = createRoomMessage(roomJid, {
        ...identity, id: 'reused', from: `${roomJid}/Alice`, nick: 'Alice',
        body: 'authoritative ownership', timestamp: new Date(1_000), receivedAt: new Date(1_000), isDelayed: true,
      })
      const live = { ...delayed, isDelayed: false, receivedAt: new Date(2_000) }
      await indexMessage(delayed)
      await indexMessage(live)
      expect(await search('ownership')).toHaveLength(1)
      await removeMessage(live)
      expect(await search('ownership')).toEqual([])
    })

    it('indexes a first delivery beside the earlier document sharing its client id', async () => {
      const roomJid = 'team@conference.example.com'
      const shared = { id: 'reused', from: `${roomJid}/Alice`, nick: 'Alice' }
      await initSearchIndex('test@example.com')
      await indexMessage(createRoomMessage(roomJid, { ...shared, body: 'first alice hello', timestamp: new Date(1_000), receivedAt: new Date(1_000) }))
      await indexMessage(createRoomMessage(roomJid, { ...shared, body: 'second alice hello', timestamp: new Date(2_000), receivedAt: new Date(2_000) }))

      expect((await search('hello')).map((hit) => hit.body).sort()).toEqual(['first alice hello', 'second alice hello'])
    })

    // The ownership half: a colliding message from a DIFFERENT occupant of the
    // same reused nick must not delete this document.
    it('keeps a room document a different occupant does not own', async () => {
      const roomJid = 'team@conference.example.com'
      const indexed = createRoomMessage(roomJid, {
        id: 'collide',
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        occupantId: 'occupant-departed',
        body: 'ownership marker',
      })
      const colliding = createRoomMessage(roomJid, {
        id: 'collide',
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        occupantId: 'occupant-newcomer',
        body: 'other body',
      })
      await indexMessage(indexed)

      await removeMessage(colliding)
      expect(await search('ownership')).toHaveLength(1)
    })

    it('keeps a strong-tier closure document across an occupant conflict', async () => {
      const roomJid = 'team@conference.example.com'
      const indexed = createRoomMessage(roomJid, {
        id: 'departed-id',
        from: `${roomJid}/Alice`,
        stanzaId: 'COLLIDING-ARCHIVE-ID',
        occupantId: 'occupant-departed',
        body: 'strong ownership marker',
      })
      const newcomer = createRoomMessage(roomJid, {
        id: 'newcomer-id',
        from: indexed.from,
        stanzaId: indexed.stanzaId,
        occupantId: 'occupant-newcomer',
      })
      await indexMessage(indexed)

      await removeMessage(newcomer, 'test@example.com', {
        identityKeys: identityKeys(roomScope(roomJid), indexed),
        ids: [indexed.id],
      })

      expect(await search('strong ownership')).toHaveLength(1)
    })

    it('bounds room identity-closure candidates to matching aliases', async () => {
      const roomJid = 'team@conference.example.com'
      const target = createRoomMessage(roomJid, {
        id: 'target-id',
        stanzaId: 'TARGET-ARCHIVE',
        occupantId: 'occupant-target',
        body: 'bounded target',
      })
      await indexMessages([
        target,
        createRoomMessage(roomJid, {
          id: 'same-room-other-id',
          stanzaId: 'SAME-ROOM-OTHER-ARCHIVE',
          body: 'unrelated same-room document',
        }),
        createRoomMessage('other@conference.example.com', {
          id: 'other-id',
          stanzaId: 'OTHER-ARCHIVE',
          occupantId: 'occupant-other',
          body: 'unrelated room document',
        }),
        createChatMessage('alice@example.com', { body: 'unrelated chat document' }),
      ])

      const storeGetAll = vi.spyOn(IDBObjectStore.prototype, 'getAll')
      const indexGetAll = vi.spyOn(IDBIndex.prototype, 'getAll')
      await removeMessage(target, 'test@example.com', {
        identityKeys: identityKeys(roomScope(roomJid), target),
        ids: [target.id],
      })

      expect(storeGetAll).not.toHaveBeenCalled()
      expect(indexGetAll).not.toHaveBeenCalledWith(roomJid)
      expect(await search('bounded target')).toEqual([])
      expect(await search('unrelated')).toHaveLength(3)
    })

    it('should keep a chat document owned by another conversation', async () => {
      const indexed = createChatMessage('alice@example.com', {
        id: 'shared-chat-id',
        from: 'alice@example.com',
        body: 'ownership marker',
      })
      const colliding = createChatMessage('bob@example.com', {
        id: indexed.id,
        from: 'bob@example.com',
        body: 'other body',
      })
      await indexMessage(indexed)

      await removeMessage(colliding)

      expect(await search('ownership')).toHaveLength(1)
    })

    it('should keep a composite room document owned by another occupant', async () => {
      const indexed = createRoomMessage('room@conference.example.com', {
        id: 'shared-room-id',
        occupantId: 'occupant-one',
        body: 'occupant ownership marker',
      })
      const colliding = createRoomMessage(indexed.roomJid, {
        id: indexed.id,
        from: indexed.from,
        occupantId: 'occupant-two',
        body: 'other body',
      })
      await indexMessage(indexed)

      await removeMessage(colliding)

      expect(await search('ownership')).toHaveLength(1)
    })

    it('should remove a composite room document after an index restart', async () => {
      const indexed = createRoomMessage('room@conference.example.com', {
        id: 'late-archive-id',
        occupantId: 'stable-occupant',
        body: 'durable ownership marker',
      })
      await indexMessage(indexed)
      await closeSearchIndex()
      _resetDBForTesting()

      await removeMessage({ ...indexed, stanzaId: 'archive-assigned-later' })

      expect(await search('durable')).toEqual([])
    })
  })

  // ===========================================================================
  // updateMessage
  // ===========================================================================

  describe('chat messages sharing a client id', () => {
    const indexedIds = async (): Promise<string[]> => {
      const db = await openDB('fluux-search-index:test@example.com')
      const ids = (await db.getAllKeys('search-docs')) as string[]
      db.close()
      return ids
    }
    const twin = (conversationId: string, stanzaId: string, body: string, from = 'alice@example.com') =>
      createChatMessage(conversationId, { id: 'reused', from, stanzaId, body })

    it('promotes an indexed row even when its twin is cached in the same transaction', async () => {
      const bare = createChatMessage('alice@example.com', { id: 'reused', body: 'original first' })
      await messageCache.saveMessage('chat', bare)
      await indexMessage(bare)
      const first = { ...bare, stanzaId: 'archive-first' }
      const second = { ...bare, stanzaId: 'archive-second', body: 'untouched second' }

      await messageCache.saveMessages('chat', [first, second])
      await indexMessages([first, second])
      const corrected = written(await messageCache.applyCorrection('chat', first.conversationId, first.stanzaId, {
        body: 'corrected first', isEdited: true,
      }, { actorJid: first.from }))
      expect(corrected).toBeTruthy()
      await updateMessage(corrected)

      expect(await search('original')).toEqual([])
      expect(await search('corrected')).toHaveLength(1)
      expect(await search('untouched')).toHaveLength(1)
      expect(await indexedIds()).toHaveLength(2)
      const [copy] = await messageCache.findMessageCopies('chat', first.conversationId, corrected)
      await removeMessage(copy.message, undefined, copy)
      expect(await search('first')).toEqual([])
      expect(await search('untouched')).toHaveLength(1)
      expect(await indexedIds()).toHaveLength(1)
    })

    it.each(['stanzaId', 'originId'] as const)('rekeys a document before revoking its cached %s alias', async tier => {
      const original = createChatMessage('alice@example.com', { id: 'revoked', [tier]: 'rejected', body: 'obsolete content' })
      await messageCache.saveMessage('chat', original)
      await indexMessage(original)
      await messageCache.updateMessage('chat', original.conversationId, original.id, { [tier]: undefined }, original.from)
      const current = await messageCache.getMessage('chat', original.conversationId, original.id)
      expect(current?.[tier]).toBeUndefined()
      expect(await search('obsolete')).toEqual([expect.objectContaining({ [tier]: undefined })])
      await indexMessage(original)
      expect(await indexedIds()).toHaveLength(1)
      expect(await search('obsolete')).toEqual([expect.objectContaining({ [tier]: undefined })])
      const corrected = written(await messageCache.applyCorrection('chat', original.conversationId, original.id, {
        body: 'replacement content', isEdited: true,
      }, { actorJid: original.from }))
      await updateMessage(corrected)
      expect(await search('obsolete')).toEqual([])
      expect(await search('replacement')).toHaveLength(1)
      await removeMessage(corrected)
      expect(await indexedIds()).toEqual([])
    })

    it('finds both twins in one conversation', async () => {
      const first = twin('alice@example.com', 'archive-1', 'twin first')
      const second = twin('alice@example.com', 'archive-2', 'twin second')
      await messageCache.saveMessage('chat', first)
      await indexMessage(first)
      await messageCache.saveMessage('chat', second)
      await indexMessage(second)

      expect((await search('twin')).map(r => r.body).sort()).toEqual(['twin first', 'twin second'])
    })

    it('finds both twins across two conversations, even from one sender', async () => {
      const mine = 'me@example.com'
      await indexMessage(twin('alice@example.com', 'archive-1', 'outgoing alpha', mine))
      await indexMessage(twin('bob@example.com', 'archive-2', 'outgoing beta', mine))
      await indexMessage(createChatMessage('carol@example.com', { id: 'reused', from: 'carol@example.com', body: 'outgoing gamma' }))
      await indexMessage(createChatMessage('dave@example.com', { id: 'reused', from: 'dave@example.com', body: 'outgoing delta' }))

      expect(await search('outgoing')).toHaveLength(4)
      expect(await search('outgoing', { conversationId: 'bob@example.com' })).toEqual([
        expect.objectContaining({ body: 'outgoing beta' }),
      ])
    })

    it('removes one twin without touching the other or leaving an orphan', async () => {
      const first = twin('alice@example.com', 'archive-1', 'twin first')
      const second = twin('alice@example.com', 'archive-2', 'twin second')
      const elsewhere = twin('bob@example.com', 'archive-3', 'twin elsewhere')
      for (const message of [first, second, elsewhere]) {
        await messageCache.saveMessage('chat', message)
        await indexMessage(message)
      }
      expect(await indexedIds()).toHaveLength(3)

      await removeMessage(first)

      expect((await search('twin')).map(r => r.body).sort()).toEqual(['twin elsewhere', 'twin second'])
      expect(await search('first')).toEqual([])
      expect(await indexedIds()).toHaveLength(2)

      await removeMessage(second)
      await removeMessage(elsewhere)
      expect(await indexedIds()).toEqual([])
      expect(await search('twin')).toEqual([])
    })

    it('keeps one document for a message whose archive id arrives after it was indexed', async () => {
      const bare = createChatMessage('alice@example.com', { id: 'late-archive', body: 'late archive body' })
      await messageCache.saveMessage('chat', bare)
      await indexMessage(bare)
      const confirmed = { ...bare, stanzaId: 'archive-late' }
      await messageCache.saveMessage('chat', confirmed)
      await indexMessage(confirmed)

      expect(await search('late')).toHaveLength(1)
      expect(await indexedIds()).toHaveLength(1)

      await removeMessage(confirmed)
      expect(await indexedIds()).toEqual([])
    })

    it('removes a document keyed by a tier the surviving row absorbed', async () => {
      const bare = createChatMessage('alice@example.com', { id: 'absorbed', body: 'absorbed body' })
      await messageCache.saveMessage('chat', bare)
      await indexMessage(bare)
      const confirmed = { ...bare, stanzaId: 'archive-absorbed' }
      await messageCache.saveMessage('chat', confirmed)
      const [copy] = await messageCache.findMessageCopies('chat', 'alice@example.com', confirmed)

      await removeMessage(copy.message, undefined, { ids: copy.ids, identityKeys: copy.identityKeys })

      expect(await indexedIds()).toEqual([])
    })

    it('keeps another twin that holds a conflicting archive id when a lower rung is dropped', async () => {
      const other = twin('alice@example.com', 'archive-other', 'twin other')
      await messageCache.saveMessage('chat', other)
      await indexMessage(other)

      await removeMessage({ ...other, stanzaId: 'archive-mine', body: 'twin mine' })

      expect(await search('twin')).toHaveLength(1)
    })

    it.each([true, false])('rebuilds a legacy index with completion marker %s', async completed => {
      const first = twin('alice@example.com', 'archive-1', 'twin first')
      const second = twin('alice@example.com', 'archive-2', 'twin second')
      await messageCache.saveMessage('chat', first)
      await messageCache.saveMessage('chat', second)
      const db = await openVersion4Search()
      const tx = db.transaction(['search-tokens', 'search-docs', 'search-meta'], 'readwrite')
      await tx.objectStore('search-docs').put({
        indexId: 'chat:reused', messageId: 'reused', tokens: ['twin', 'first'],
        conversationId: 'alice@example.com', from: 'alice@example.com',
        timestamp: first.timestamp.getTime(), isRoom: false, body: 'twin first',
      })
      await tx.objectStore('search-tokens').put({ token: 'twin', postings: ['chat:reused'] })
      await tx.objectStore('search-tokens').put({ token: 'first', postings: ['chat:reused'] })
      if (completed) await tx.objectStore('search-meta').put({ key: 'backfill-complete', value: 'true' })
      await tx.done
      db.close()

      await backfillFromMessageCache()

      expect((await search('twin')).map(r => r.body).sort()).toEqual(['twin first', 'twin second'])
      expect(await indexedIds()).not.toContain('chat:reused')
      expect(await indexedIds()).toHaveLength(2)

      await removeMessage(first)
      expect(await search('first')).toEqual([])
      expect(await search('second')).toHaveLength(1)
    })

    it.each(['index', 'update', 'remove', 'closure'] as const)(
      'preserves an unpromoted fallback owned by another cached row during %s', async operation => {
        const bare = createChatMessage('alice@example.com', { id: 'reused', body: 'twin original' })
        await messageCache.saveMessage('chat', bare)
        await indexMessage(bare)
        await messageCache.saveMessage('chat', { ...bare, stanzaId: 'archive-original' })
        const other = { ...bare, stanzaId: 'archive-other', body: 'twin other' }
        await messageCache.saveMessage('chat', other)

        if (operation === 'index') await indexMessage(other)
        if (operation === 'update') await updateMessage({ ...other, body: 'twin corrected', isEdited: true })
        if (operation === 'remove') await removeMessage(other)
        if (operation === 'closure') {
          const [copy] = await messageCache.findMessageCopies('chat', other.conversationId, other)
          await removeMessage(copy.message, undefined, copy)
        }

        expect(await search('original')).toEqual([expect.objectContaining({ body: bare.body })])
        expect((await indexedIds()).length).toBe(operation === 'index' || operation === 'update' ? 2 : 1)
      },
    )

    it.each(['stanzaId', 'originId', 'promotedOrigin'] as const)('corrects a %s document after the cached client ID changes', async tier => {
      const original = createChatMessage('alice@example.com', {
        id: 'z', [tier === 'promotedOrigin' ? 'originId' : tier]: 'stable-identity', body: 'original text',
      })
      await messageCache.saveMessage('chat', original)
      await indexMessage(original)
      await messageCache.saveMessage('chat', { ...original, id: 'a', ...(tier === 'promotedOrigin' ? { stanzaId: 'archive' } : {}) })
      const corrected = written(await messageCache.applyCorrection('chat', original.conversationId, 'a', {
        body: 'corrected text', isEdited: true,
      }, { actorJid: original.from }))
      expect(corrected.id).toBe('a')

      await updateMessage(corrected)

      expect(await search('original')).toEqual([])
      expect(await search('corrected')).toEqual([expect.objectContaining({ messageId: 'a' })])
      expect(await indexedIds()).toHaveLength(1)
    })
  })

  describe('updateMessage', () => {
    it('should update the body of a corrected message', async () => {
      const msg = createChatMessage('alice@example.com', {
        id: 'correctable',
        body: 'Original text',
      })

      await indexMessage(msg)
      expect(await search('original')).toHaveLength(1)

      const corrected = { ...msg, body: 'Corrected text', isEdited: true }
      await updateMessage(corrected)

      expect(await search('original')).toHaveLength(0)
      expect(await search('corrected')).toHaveLength(1)
    })
  })

  // ===========================================================================
  // indexMessages (batch)
  // ===========================================================================

  describe('indexMessages (batch)', () => {
    it('should index multiple messages in one call', async () => {
      const messages = [
        createChatMessage('alice@example.com', { body: 'Batch message one' }),
        createChatMessage('alice@example.com', { body: 'Batch message two' }),
        createChatMessage('bob@example.com', { body: 'Batch message three' }),
      ]

      await indexMessages(messages)

      const results = await search('batch')
      expect(results).toHaveLength(3)
    })

    it('should preserve nick for room messages in batch', async () => {
      const messages = [
        createChatMessage('alice@example.com', { body: 'Batch chat hello' }),
        createRoomMessage('dev@conference.example.com', {
          body: 'Batch room hello',
          nick: 'Bob',
          stanzaId: 'stanza-batch-nick',
        }),
      ]

      await indexMessages(messages)

      const results = await search('batch')
      expect(results).toHaveLength(2)

      const roomResult = results.find((r) => r.isRoom)
      const chatResult = results.find((r) => !r.isRoom)
      expect(roomResult?.nick).toBe('Bob')
      expect(chatResult?.nick).toBeUndefined()
    })

    it('should skip non-indexable messages in batch', async () => {
      const messages = [
        createChatMessage('alice@example.com', { body: 'Valid message' }),
        createChatMessage('alice@example.com', { body: '', }), // empty body
        createChatMessage('alice@example.com', { body: 'Retracted', isRetracted: true }),
        createChatMessage('alice@example.com', { body: 'No store', noLocalStore: true }),
      ]

      await indexMessages(messages)

      const results = await search('message')
      expect(results).toHaveLength(1)
    })

    it('leaves stored data unchanged for an empty batch', async () => {
      await indexMessage(createChatMessage('alice@example.com', { id: 'kept', body: 'Existing review' }))
      const before = await readIndexState()
      await indexMessages([])
      expect(await readIndexState()).toEqual(before)
      expect((await search('existing')).map(r => r.messageId)).toEqual(['kept'])
    })
  })

  // ===========================================================================
  // Multi-account isolation
  // ===========================================================================

  describe('multi-account isolation', () => {
    it('should isolate search indexes per account', async () => {
      // Index as alice
      setStorageScopeJid('alice@example.com')
      _resetDBForTesting()
      await indexMessage(createChatMessage('friend@example.com', {
        body: 'Alice private message',
      }))

      // Switch to bob
      await closeSearchIndex()
      setStorageScopeJid('bob@example.com')
      _resetDBForTesting()
      await indexMessage(createChatMessage('friend@example.com', {
        body: 'Bob private message',
      }))

      // Search as bob should only find bob's message
      const bobResults = await search('private')
      expect(bobResults).toHaveLength(1)
      expect(bobResults[0].body).toBe('Bob private message')

      // Switch back to alice
      await closeSearchIndex()
      setStorageScopeJid('alice@example.com')
      _resetDBForTesting()
      const aliceResults = await search('private')
      expect(aliceResults).toHaveLength(1)
      expect(aliceResults[0].body).toBe('Alice private message')
    })
  })

  // ===========================================================================
  // Mixed chat and room messages
  // ===========================================================================

  describe('mixed message types', () => {
    it('should search across both chat and room messages', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'project update from DM',
      }))
      await indexMessage(createRoomMessage('dev@conference.example.com', {
        body: 'project update from room',
        stanzaId: 'stanza-room-1',
      }))

      const results = await search('project update')
      expect(results).toHaveLength(2)

      const roomResult = results.find((r) => r.isRoom)
      const chatResult = results.find((r) => !r.isRoom)
      expect(roomResult).toBeDefined()
      expect(chatResult).toBeDefined()
    })
  })

  // ===========================================================================
  // initSearchIndex
  // ===========================================================================

  describe('initSearchIndex', () => {
    it('initializes the search store layout', async () => {
      await closeSearchIndex()
      _resetDBForTesting()
      setStorageScopeJid('user@example.com')
      await initSearchIndex('user@example.com')
      await migrateSearchPostings()
      expect(Object.keys(await readIndexState('user@example.com'))).toEqual([
        'search-docs', 'search-meta', 'search-postings',
      ])
    })
  })

  // ===========================================================================
  // backfillFromMessageCache
  // ===========================================================================

  describe.each(['chat', 'room'] as const)('%s coalesced posting mutations', kind => {
    it.each(['unfinished-v6', 'v7'] as const)('bounds IDB writes for insertion, replay and replacement (%s)', async layout => {
      const legacy = layout === 'unfinished-v6'
      if (legacy) await seedUnfinishedSearch()
      else await migrateSearchPostings()
      // Shared terms expose redundant legacy posting-list writes with just a few documents.
      const rows = Array.from({ length: 3 }, (_, i) => kind === 'chat'
        ? createChatMessage('peer@example.com', { id: `m-${i}`, body: 'shared original', timestamp: new Date(i) })
        : createRoomMessage('room@example.com', { id: `m-${i}`, stanzaId: `archive-${i}`, body: 'shared original', timestamp: new Date(i) }))
      const saveRows = async (messages: typeof rows) => {
        const saved = kind === 'chat'
          ? await messageCache.saveMessages('chat', messages as StoredMessage[])
          : await messageCache.saveMessages('room', messages as RoomMessage[])
        expect(saved).toBe(true)
      }
      await saveRows(rows)
      const get = IDBObjectStore.prototype.get, put = IDBObjectStore.prototype.put, remove = IDBObjectStore.prototype.delete
      let failToken: string | undefined
      const operations: Array<{ store: string; kind: string; key: unknown }> = []
      const reads = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args) {
        operations.push({ store: this.name, kind: 'get', key: args[0] })
        return get.apply(this, args)
      })
      const writes = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        operations.push({ store: this.name, kind: 'put', key: this.name === 'search-tokens' ? args[0].token : args[1] })
        if (this.name === 'search-postings' && failToken && Array.isArray(args[1]) && args[1][0] === failToken) throw new Error('posting write failed')
        return put.apply(this, args)
      })
      const deletes = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) {
        operations.push({ store: this.name, kind: 'delete', key: args[0] })
        return remove.apply(this, args)
      })
      onTestFinished(() => { reads.mockRestore(); writes.mockRestore(); deletes.mockRestore() })
      await indexMessages(rows)
      const postings = (kind: string, word: string) => operations.filter(op => op.store === 'search-postings' && op.kind === kind && Array.isArray(op.key) && op.key[0] === word)
      const lists = (kind: string) => operations.filter(op => op.store === 'search-tokens' && op.kind === kind).map(op => op.key).sort()
      expect(lists('get')).toEqual(legacy ? ['original', 'shared'] : [])
      expect(lists('put')).toEqual(legacy ? ['original', 'shared'] : [])
      expect(postings('put', 'shared')).toHaveLength(rows.length)
      expect(postings('put', 'original')).toHaveLength(rows.length)
      expect(await search('original')).toHaveLength(rows.length)
      operations.length = 0
      await indexMessages(rows); await indexMessages(rows)
      expect(operations.filter(op => op.store.startsWith('search-') && op.kind !== 'get')).toEqual([])
      const edited = rows.map(row => ({ ...row, body: 'shared replacement', isEdited: true }))
      await saveRows(edited)
      operations.length = 0
      await indexMessages(edited)
      expect(lists('get')).toEqual(legacy ? ['original', 'replacement', 'shared'] : [])
      expect(lists('delete')).toEqual(legacy ? ['original'] : [])
      expect(lists('put')).toEqual(legacy ? ['replacement'] : [])
      expect(postings('delete', 'original')).toHaveLength(rows.length)
      expect(postings('put', 'replacement')).toHaveLength(rows.length)
      expect(await search('original')).toEqual([])
      expect(await search('replacement')).toHaveLength(rows.length)
      const failedRows = edited.map(row => ({ ...row, body: 'shared failure' }))
      await saveRows(failedRows)
      failToken = 'failure'
      await expect(indexMessages(failedRows)).rejects.toThrow('posting write failed')
      expect(await search('replacement')).toHaveLength(rows.length)
      expect(await search('failure')).toEqual([])
      failToken = undefined
      await indexMessages(failedRows)
      expect(await search('replacement')).toEqual([])
      expect(await search('failure')).toHaveLength(rows.length)
    })
  })

  it.each([false, true])('removes an obsolete fallback while retaining an unchanged enriched document (upgraded=%s)', async upgraded => {
    if (upgraded) (await openVersion4Search()).close()
    await migrateSearchPostings()
    const original = createRoomMessage('room@example.com', { id: 'original', originId: 'origin', occupantId: 'occupant', body: 'obsolete caption' })
    const current = { ...backfillRoomStanzaId(original, { ...original, stanzaId: 'archive-original' }), body: '', isEdited: true }
    await indexMessage(original)
    await indexMessage(current)
    expect(await search('obsolete')).toHaveLength(1)
    await messageCache.saveMessages('room', [current])
    const put = vi.spyOn(IDBObjectStore.prototype, 'put')
    try {
      await indexMessages([original, current])
      expect(put.mock.instances.filter(store => (store as IDBObjectStore).name === 'search-docs')).toHaveLength(0)
      expect(await search('obsolete')).toEqual([])
      const db = await openDB('fluux-search-index:test@example.com')
      try {
        expect(await db.getAll('search-docs')).toMatchObject([{ stanzaId: current.stanzaId, body: '', tokens: [] }])
        const keys = await db.getAllKeys('search-postings') as [string, number, number][]
        expect(keys.map(([word]) => word)).not.toContain('obsolete')
      } finally { db.close() }
    } finally { put.mockRestore() }
  })

  describe.each(['chat', 'room'] as const)('%s failed search resolution', kind => {
    let pending: Promise<void> | undefined
    // A test timeout does not stop its body; drain it before the next case resets shared storage.
    // Vitest's existing hook timeout bounds the wait and reports a body that never settles.
    afterEach(async () => { await pending?.catch(() => {}) })

    it.each(['backfill', 'rebuild'].flatMap(mode => [1, 2].map(failAt => ({ mode, failAt }))))('backfills after $mode lookup fails on cache page $failAt', ({ mode, failAt }) => {
      pending = (async () => {
        const rows = ['Workshop slides are ready', 'Workshop moved to Friday', 'Workshop room confirmed'].map((body, i) => ({
          id: `workshop-${i + 1}`, body, timestamp: new Date(Date.UTC(2026, 0, 12, 9, i)),
        }))
        const saved = kind === 'chat'
          ? await messageCache.saveMessages('chat', rows.map(row => createChatMessage('peer@example.com', row)))
          : await messageCache.saveMessages('room', rows.map(row => createRoomMessage('room@example.com', row)))
        expect(saved).toBe(true)

        // Read two real IndexedDB pages without indexing a full production-size page just to reach the next lookup.
        const pageSize = 2
        const iterate = messageCache.iterateAllMessages
        const withShortPages: typeof iterate = (archiveKind, ...page) => {
          page[0] = pageSize
          return iterate(archiveKind, ...page)
        }
        const paging = vi.spyOn(messageCache, 'iterateAllMessages').mockImplementation(withShortPages)
        const resolve = messageCache.resolveMessagesForIndex
        let failOnId: string | undefined = rows[(failAt - 1) * pageSize].id
        const fault = vi.spyOn(messageCache, 'resolveMessagesForIndex').mockImplementation(async (messages, scope) => {
          if (messages.some(message => message.id === failOnId)) {
            failOnId = undefined
            throw new Error('transient lookup failure')
          }
          return resolve(messages, scope)
        })
        try {
          const progress: number[] = []
          const operation = mode === 'backfill' ? backfillFromMessageCache() : rebuildSearchIndex(p => progress.push(p.indexed))
          await expect(operation).rejects.toThrow('transient lookup failure')
          expect(progress).toEqual(mode === 'rebuild' && failAt === 2 ? [pageSize] : [])
          const db = await openDB('fluux-search-index:test@example.com')
          try { expect(await db.get('search-meta', 'backfill-complete')).toBeUndefined() }
          finally { db.close() }
          const indexedIds = async () => (await search('workshop')).map(hit => hit.messageId).sort()
          const ids = rows.map(row => row.id)
          expect(await indexedIds()).toEqual(failAt === 2 ? ids.slice(0, pageSize) : [])
          await closeSearchIndex()
          _resetMessageCacheDB()
          await backfillFromMessageCache()
          expect(await indexedIds()).toEqual(ids)
          setStorageScopeJid('other@example.com')
          expect(await indexedIds()).toEqual([])
        } finally {
          fault.mockRestore()
          paging.mockRestore()
        }
      })()
      return pending
    })
  })

  describe('backfillFromMessageCache', () => {
    it.each([
      ['backfill', 'backfill'], ['backfill', 'rebuild'], ['rebuild', 'backfill'], ['rebuild', 'rebuild'],
    ] as const)('serializes %s with overlapping %s until the index is complete', async (first, second) => {
      const rows = [
        createChatMessage('alice@example.com', { id: 'first', body: 'searchable first' }),
        createChatMessage('alice@example.com', { id: 'second', body: 'searchable second' }),
      ]
      await messageCache.saveMessages('chat', rows)
      let start!: () => void
      let release!: () => void
      const started = new Promise<void>(resolve => { start = resolve })
      const released = new Promise<void>(resolve => { release = resolve })
      const iterate = messageCache.iterateAllMessages
      let scans = 0
      const pause = vi.spyOn(messageCache, 'iterateAllMessages').mockImplementation(async (kind, size, batch) => {
        if (kind === 'chat' && ++scans === 1) {
          await batch([rows[0]] as never)
          start()
          await released
          await batch([rows[1]] as never)
        } else {
          await iterate(kind, size, batch as never)
        }
      })
      const run = (kind: string) => kind === 'backfill' ? backfillFromMessageCache() : rebuildSearchIndex()
      const a = run(first)
      await started
      const b = run(second)
      try {
        await new Promise(resolve => setTimeout(resolve, 25))
        expect(scans).toBe(1)
        expect(await search('first')).toHaveLength(1)
        const db = await openDB('fluux-search-index:test@example.com')
        try { expect(await db.get('search-meta', 'backfill-complete')).toBeUndefined() } finally { db.close() }
      } finally {
        release()
        await Promise.allSettled([a, b])
        pause.mockRestore()
      }
      await Promise.all([a, b])
      expect(await search('searchable')).toHaveLength(2)
      await closeSearchIndex()
      await backfillFromMessageCache()
      expect(await search('searchable')).toHaveLength(2)
    })

    // We need to populate the messageCache IDB directly, then call backfill.
    // Import messageCache after fake-indexeddb is set up.
    let messageCache: typeof import('./messageCache')

    beforeEach(async () => {
      messageCache = await import('./messageCache')
    })

    it('should index existing chat messages from messageCache', async () => {
      // Seed messageCache with some messages
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'old-chat-1',
        body: 'Historical chat message one',
      }))
      await messageCache.saveMessage('chat', createChatMessage('bob@example.com', {
        id: 'old-chat-2',
        body: 'Historical chat message two',
      }))

      await backfillFromMessageCache()

      const results = await search('historical')
      expect(results).toHaveLength(2)
    })

    it('should index existing room messages from messageCache', async () => {
      await messageCache.saveMessage('room', createRoomMessage('dev@conference.example.com', {
        id: 'old-room-1',
        stanzaId: 'stanza-old-1',
        body: 'Historical room discussion',
      }))

      await backfillFromMessageCache()

      const results = await search('discussion')
      expect(results).toHaveLength(1)
      expect(results[0].isRoom).toBe(true)
    })

    it('should not run twice (idempotent)', async () => {
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'backfill-msg',
        body: 'Backfill test message',
      }))

      await backfillFromMessageCache()
      expect(await search('backfill')).toHaveLength(1)

      // Add another message to messageCache after backfill
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'post-backfill-msg',
        body: 'Post backfill only message',
      }))

      // Second backfill should be a no-op (flag is set)
      await backfillFromMessageCache()

      // The post-backfill message should NOT be in the index
      // (it was added to messageCache after backfill, and backfill didn't re-run)
      expect(await search('post backfill only')).toHaveLength(0)
    })

    it('should handle mixed chat and room messages', async () => {
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'mixed-chat',
        body: 'Searchable content in chat',
      }))
      await messageCache.saveMessage('room', createRoomMessage('room@conference.example.com', {
        id: 'mixed-room',
        stanzaId: 'stanza-mixed',
        body: 'Searchable content in room',
      }))

      await backfillFromMessageCache()

      const results = await search('searchable content')
      expect(results).toHaveLength(2)
    })

    it('should handle empty messageCache gracefully', async () => {
      await backfillFromMessageCache()

      const results = await search('anything')
      expect(results).toHaveLength(0)
    })
  })

  // ===========================================================================
  // rebuildSearchIndex
  // ===========================================================================

  describe('rebuildSearchIndex', () => {
    let messageCache: typeof import('./messageCache')

    beforeEach(async () => {
      messageCache = await import('./messageCache')
    })

    it('should clear existing index and re-index from messageCache', async () => {
      // Index a message directly
      await indexMessage(createChatMessage('alice@example.com', {
        id: 'direct-indexed',
        body: 'Directly indexed message',
      }))
      expect(await search('directly')).toHaveLength(1)

      // Seed messageCache with different messages
      await messageCache.saveMessage('chat', createChatMessage('bob@example.com', {
        id: 'cache-msg',
        body: 'Message from cache only',
      }))

      // Rebuild: should clear the direct-indexed message and only have cache messages
      const count = await rebuildSearchIndex()

      // The directly indexed message is NOT in messageCache, so it's gone
      expect(await search('directly')).toHaveLength(0)
      // The cache message should now be indexed
      expect(await search('cache')).toHaveLength(1)
      expect(count).toBe(1)
    })

    it('should return total count of messages indexed', async () => {
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'count-1', body: 'First message',
      }))
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'count-2', body: 'Second message',
      }))
      await messageCache.saveMessage('room', createRoomMessage('room@conference.example.com', {
        id: 'count-3', stanzaId: 'stanza-count-3', body: 'Third message',
      }))

      const count = await rebuildSearchIndex()
      expect(count).toBe(3)
    })

    it('should allow backfill to run again after rebuild', async () => {
      // First backfill
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'phase1', body: 'Phase one message',
      }))
      await backfillFromMessageCache()
      expect(await search('phase')).toHaveLength(1)

      // Add more messages
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'phase2', body: 'Phase two message',
      }))

      // Rebuild clears everything and re-indexes all
      await rebuildSearchIndex()

      // Both messages should be found (rebuild re-indexed everything)
      expect(await search('phase')).toHaveLength(2)
    })

    it('should handle empty messageCache', async () => {
      // Index something first
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'Will be cleared',
      }))

      const count = await rebuildSearchIndex()
      expect(count).toBe(0)
      expect(await search('cleared')).toHaveLength(0)
    })

    it('should complete when message count exceeds batch size', async () => {
      // Populate messageCache with more messages than BACKFILL_BATCH_SIZE (500).
      // This exercises the batch-flush path in iterateAllMessages: the IDB
      // read transaction must not expire while onBatch writes to the search
      // index database.
      const totalMessages = 520
      for (let i = 0; i < totalMessages; i++) {
        await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
          id: `bulk-${i}`,
          body: `Searchable bulk message number ${i}`,
          timestamp: new Date(Date.now() - i * 1000),
        }))
      }

      const count = await rebuildSearchIndex()

      expect(count).toBe(totalMessages)
      // Verify messages are actually searchable
      const results = await search('searchable bulk', { limit: totalMessages })
      expect(results.length).toBeGreaterThan(0)
    })

    it('should complete when room message count exceeds batch size', async () => {
      const totalMessages = 520
      for (let i = 0; i < totalMessages; i++) {
        await messageCache.saveMessage('room', createRoomMessage('dev@conference.example.com', {
          id: `bulk-room-${i}`,
          stanzaId: `stanza-bulk-${i}`,
          body: `Searchable bulk room message ${i}`,
          timestamp: new Date(Date.now() - i * 1000),
        }))
      }

      const count = await rebuildSearchIndex()

      expect(count).toBe(totalMessages)
      const results = await search('searchable bulk room', { limit: totalMessages })
      expect(results.length).toBeGreaterThan(0)
    })

    it('should invoke onProgress callback with indexed count and total', async () => {
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'prog-1', body: 'First progress message',
      }))
      await messageCache.saveMessage('chat', createChatMessage('bob@example.com', {
        id: 'prog-2', body: 'Second progress message',
      }))
      await messageCache.saveMessage('room', createRoomMessage('room@conference.example.com', {
        id: 'prog-3', stanzaId: 'stanza-prog-3', body: 'Third progress message',
      }))

      const progressUpdates: Array<{ indexed: number; total: number }> = []
      await rebuildSearchIndex((p) => progressUpdates.push({ ...p }))

      // Should have received at least one progress update per batch (chat + room)
      expect(progressUpdates.length).toBeGreaterThanOrEqual(2)
      // All updates should report the same total
      expect(progressUpdates.every((p) => p.total === 3)).toBe(true)
      // Last update should have indexed all messages
      expect(progressUpdates[progressUpdates.length - 1].indexed).toBe(3)
      // Indexed should be monotonically increasing
      for (let i = 1; i < progressUpdates.length; i++) {
        expect(progressUpdates[i].indexed).toBeGreaterThanOrEqual(progressUpdates[i - 1].indexed)
      }
    })

    it('should not fail when onProgress is not provided', async () => {
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'no-prog', body: 'No progress callback',
      }))

      // Should work without onProgress (backward compat)
      const count = await rebuildSearchIndex()
      expect(count).toBe(1)
    })
  })

  // ===========================================================================
  // clearSearchIndex
  // ===========================================================================

  describe('clearSearchIndex', () => {
    it('should wipe all indexed data', async () => {
      await indexMessage(createChatMessage('alice@example.com', {
        body: 'Message to be wiped',
      }))
      await indexMessage(createRoomMessage('room@conference.example.com', {
        body: 'Room message to be wiped',
        stanzaId: 'stanza-wipe',
      }))
      expect(await search('wiped')).toHaveLength(2)

      await clearSearchIndex()

      expect(await search('wiped')).toHaveLength(0)
    })

    it('should reset the backfill flag so backfill can run again', async () => {
      // Run backfill to set the flag
      await backfillFromMessageCache()

      await clearSearchIndex()

      // Seed messageCache with a message after clear
      const messageCache = await import('./messageCache')
      await messageCache.saveMessage('chat', createChatMessage('alice@example.com', {
        id: 'post-clear',
        body: 'Post clear backfill message',
      }))

      // Backfill should run again since flag was cleared
      await backfillFromMessageCache()
      expect(await search('post clear')).toHaveLength(1)
    })

    it('restores empty ready storage when clearing an empty index', async () => {
      await initSearchIndex('test@example.com')
      const db = await openDB('fluux-search-index:test@example.com')
      try { await db.clear('search-meta') } finally { db.close() }
      await clearSearchIndex()
      const state = await readIndexState()
      for (const [store, rows] of Object.entries(state)) {
        if (store !== 'search-meta') expect(rows).toEqual({ keys: [], values: [] })
      }
      expect(state['search-meta'].keys).toContain('postings-ready')
      expect(await isFilterIndexReady()).toBe(true)
    })
  })

  // ===========================================================================
  // parseSearchQuery
  // ===========================================================================

  describe('parseSearchQuery', () => {
    it('should parse a simple unquoted query', () => {
      const result = parseSearchQuery('hello world')
      expect(result.phrases).toEqual([])
      expect(result.terms).toEqual(['hello', 'world'])
      expect(result.lastTermPrefix).toBe(true)
    })

    it('should extract a single quoted phrase', () => {
      const result = parseSearchQuery('"quarterly report"')
      expect(result.phrases).toEqual(['quarterly report'])
      expect(result.terms).toEqual([])
      expect(result.lastTermPrefix).toBe(false)
    })

    it('should handle mixed quoted and unquoted terms', () => {
      const result = parseSearchQuery('meeting "quarterly report"')
      expect(result.phrases).toEqual(['quarterly report'])
      expect(result.terms).toEqual(['meeting'])
      expect(result.lastTermPrefix).toBe(false)
    })

    it('should enable prefix matching when query ends with unquoted term', () => {
      const result = parseSearchQuery('"hello world" foo')
      expect(result.phrases).toEqual(['hello world'])
      expect(result.terms).toEqual(['foo'])
      expect(result.lastTermPrefix).toBe(true)
    })

    it('should handle multiple phrases', () => {
      const result = parseSearchQuery('"foo bar" "baz qux"')
      expect(result.phrases).toEqual(['foo bar', 'baz qux'])
      expect(result.terms).toEqual([])
      expect(result.lastTermPrefix).toBe(false)
    })

    it('should ignore empty quotes', () => {
      const result = parseSearchQuery('"" hello')
      expect(result.phrases).toEqual([])
      expect(result.terms).toEqual(['hello'])
      expect(result.lastTermPrefix).toBe(true)
    })

    it('should treat unmatched quote as regular text', () => {
      const result = parseSearchQuery('"hello world')
      // No matched pair, so everything is unquoted terms
      expect(result.phrases).toEqual([])
      expect(result.terms).toEqual(['hello', 'world'])
      expect(result.lastTermPrefix).toBe(true)
    })

    it('should handle phrase with surrounding unquoted terms', () => {
      const result = parseSearchQuery('before "exact phrase" after')
      expect(result.phrases).toEqual(['exact phrase'])
      expect(result.terms).toEqual(['before', 'after'])
      expect(result.lastTermPrefix).toBe(true)
    })

    it('should lowercase phrases', () => {
      const result = parseSearchQuery('"Hello World"')
      expect(result.phrases).toEqual(['hello world'])
    })
  })

  // ===========================================================================
  // Phrase search (search with quoted phrases)
  // ===========================================================================

  describe('phrase search', () => {
    beforeEach(async () => {
      await initSearchIndex('alice@example.com')
    })

    afterEach(async () => {
      await closeSearchIndex()
      _resetDBForTesting()
    })

    it('should match exact phrase in message body', async () => {
      const msg = createChatMessage('bob@example.com', {
        body: 'The quarterly report is ready for review',
      })
      await indexMessage(msg)

      const results = await search('"quarterly report"')
      expect(results).toHaveLength(1)
      expect(results[0].body).toBe('The quarterly report is ready for review')
    })

    it('should NOT match when words appear but not as a contiguous phrase', async () => {
      const msg = createChatMessage('bob@example.com', {
        body: 'The report for Q3 quarterly earnings is ready',
      })
      await indexMessage(msg)

      const results = await search('"quarterly report"')
      expect(results).toHaveLength(0)
    })

    it('should match mixed phrase and unquoted terms', async () => {
      const msgMatch = createChatMessage('bob@example.com', {
        body: 'The meeting about quarterly report was productive',
      })
      const msgNoPhrase = createChatMessage('bob@example.com', {
        body: 'The meeting about quarterly earnings was productive',
      })
      await indexMessages([msgMatch, msgNoPhrase])

      const results = await search('meeting "quarterly report"')
      expect(results).toHaveLength(1)
      expect(results[0].body).toBe('The meeting about quarterly report was productive')
    })

    it('should still support prefix matching for unquoted trailing terms', async () => {
      const msg = createChatMessage('bob@example.com', {
        body: 'The quarterly report and coffee break',
      })
      await indexMessage(msg)

      // "quarterly report" as phrase, "coff" as prefix
      const results = await search('"quarterly report" coff')
      expect(results).toHaveLength(1)
    })

    it('should handle single-word phrase like unquoted word', async () => {
      const msg = createChatMessage('bob@example.com', {
        body: 'Hello world',
      })
      await indexMessage(msg)

      const results = await search('"hello"')
      expect(results).toHaveLength(1)
    })

    it('should handle case-insensitive phrase matching', async () => {
      const msg = createChatMessage('bob@example.com', {
        body: 'The Quarterly Report is ready',
      })
      await indexMessage(msg)

      const results = await search('"quarterly report"')
      expect(results).toHaveLength(1)
    })

    it('should handle multiple phrases', async () => {
      const msg = createChatMessage('bob@example.com', {
        body: 'The quarterly report and annual review are ready',
      })
      const msgPartial = createChatMessage('bob@example.com', {
        body: 'The quarterly report is ready but annual summary pending',
      })
      await indexMessages([msg, msgPartial])

      const results = await search('"quarterly report" "annual review"')
      expect(results).toHaveLength(1)
      expect(results[0].body).toBe('The quarterly report and annual review are ready')
    })
  })
})
