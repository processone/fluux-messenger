import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { openDB, type IDBPDatabase } from 'idb'
import type { Message } from '../core/types'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'
import { _resetDBForTesting as resetMessageCache, chatCacheKey, saveMessages } from './messageCache'
import {
  _resetDBForTesting, clearSearchIndex, closeSearchIndex, indexMessage, initSearchIndex,
  removeConversation, removeMessage, search,
} from './searchIndex'

// Intent (FLM-470 step 1): every write keeps the time-sorted rows in step with the
// documents. The dedicated upgrade now completes the historical copy before opening search.

const SCOPE = 'postings@example.test'
const DB_NAME = `fluux-search-index:${SCOPE}`

function chat(id: string, body: string, minute: number, conversationId = 'alice@example.test'): Message {
  return {
    type: 'chat', id, conversationId, from: conversationId, body,
    timestamp: new Date(Date.UTC(2024, 0, 1, 0, minute)), isOutgoing: false,
    stanzaId: undefined, originId: undefined,
  } as Message
}

/** A document as the version 4 code stored it: no docNo. */
function legacyDoc(n: number, body: string, conversationId = 'alice@example.test') {
  const id = `m${String(n).padStart(5, '0')}`
  return {
    indexId: `chat:${chatCacheKey(chat(id, body, n, conversationId))}`, messageId: id, conversationId,
    from: conversationId, timestamp: Date.UTC(2024, 0, 1, 0, n), isRoom: false, body,
    tokens: [...new Set(body.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 2))],
  }
}

async function seedV4(docs: ReturnType<typeof legacyDoc>[]) {
  const db = await openDB(DB_NAME, 4, {
    upgrade(db) {
      db.createObjectStore('search-tokens', { keyPath: 'token' })
      const store = db.createObjectStore('search-docs', { keyPath: 'indexId' })
      store.createIndex('conversationId', 'conversationId')
      store.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
      db.createObjectStore('search-meta', { keyPath: 'key' })
    },
  })
  const lists = new Map<string, string[]>()
  const tx = db.transaction(['search-docs', 'search-tokens', 'search-meta'], 'readwrite')
  for (const doc of docs) {
    await tx.objectStore('search-docs').put(doc)
    for (const token of doc.tokens) lists.set(token, [...(lists.get(token) ?? []), doc.indexId])
  }
  for (const [token, postings] of lists) await tx.objectStore('search-tokens').put({ token, postings })
  await tx.objectStore('search-meta').put({ key: 'backfill-complete', value: 'chat-cache-key' })
  await tx.done
  db.close()
}

/** The rows the documents say should exist, against the rows that do. */
async function expectRowsMatchDocuments(db: IDBPDatabase<any>, options: { allNumbered: boolean }) {
  const docs = await db.getAll('search-docs')
  const numbers = docs.filter(d => d.docNo !== undefined).map(d => d.docNo)
  expect(new Set(numbers).size).toBe(numbers.length)
  if (options.allNumbered) expect(numbers).toHaveLength(docs.length)
  const expected = docs.flatMap(d => d.docNo === undefined ? [] : [...d.tokens, ...d.filterTokens ?? []].map((t: string) => [t, -(Number.isFinite(d.timestamp) ? d.timestamp : 0), d.docNo]))
  const actual = (await db.getAllKeys('search-postings')) as unknown as [string, number, number][]
  expect(actual).toHaveLength(expected.length)
  expect(new Set(actual.map(k => JSON.stringify(k)))).toEqual(new Set(expected.map(k => JSON.stringify(k))))
}

async function openRaw() { return openDB(DB_NAME) }

describe('time-sorted search index', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    _resetStorageScopeForTesting()
    _resetDBForTesting()
    resetMessageCache()
    setStorageScopeJid(SCOPE)
  })
  afterEach(async () => {
    await closeSearchIndex()
    vi.restoreAllMocks()
  })

  it('starts a brand-new database ready, with rows for every write', async () => {
    await initSearchIndex(SCOPE)
    await indexMessage(chat('a', 'hello brave world', 1), SCOPE)
    await indexMessage(chat('b', 'hello again', 2), SCOPE)
    const db = await openRaw()
    await expectRowsMatchDocuments(db, { allNumbered: true })
    expect(((await db.getAllKeys('search-postings')) as unknown as [string, number, number][]).filter(k => k[0] === 'hello')).toEqual([
      ['hello', -Date.UTC(2024, 0, 1, 0, 2), 2], ['hello', -Date.UTC(2024, 0, 1, 0, 1), 1],
    ])
    db.close()
  })

  it('removes rows with a removed message and with a removed conversation', async () => {
    await initSearchIndex(SCOPE)
    await indexMessage(chat('a', 'keep this one', 1), SCOPE)
    await indexMessage(chat('b', 'drop this one', 2), SCOPE)
    await indexMessage(chat('c', 'other chat text', 3, 'bob@example.test'), SCOPE)
    await removeMessage(chat('b', 'drop this one', 2), SCOPE)
    let db = await openRaw()
    await expectRowsMatchDocuments(db, { allNumbered: true })
    expect(((await db.getAllKeys('search-postings')) as unknown as [string, number, number][]).some(k => k[0] === 'drop')).toBe(false)
    db.close()
    await removeConversation('chat', 'bob@example.test', SCOPE)
    db = await openRaw()
    await expectRowsMatchDocuments(db, { allNumbered: true })
    expect(((await db.getAllKeys('search-postings')) as unknown as [string, number, number][]).some(k => k[0] === 'other')).toBe(false)
    expect(await db.count('search-docs')).toBe(1)
    db.close()
  })

  it('does not rewrite rows when the same message is indexed again', async () => {
    await initSearchIndex(SCOPE)
    await indexMessage(chat('a', 'stable words', 1), SCOPE)
    await indexMessage(chat('a', 'stable words', 1), SCOPE)
    const db = await openRaw()
    expect((await db.getAll('search-docs'))[0].docNo).toBe(1)
    expect(await db.get('search-meta', 'next-doc-no')).toEqual({ key: 'next-doc-no', value: '2' })
    await expectRowsMatchDocuments(db, { allNumbered: true })
    db.close()
  })

  describe('upgrading a version 4 database', () => {
    it('opens directly with rows for documents written before native postings existed', async () => {
      await seedV4([legacyDoc(1, 'Shared notes from the discussion')])
      await initSearchIndex(SCOPE)
      expect((await search('notes')).map(row => row.messageId)).toEqual(['m00001'])
      const db = await openRaw()
      try { await expectRowsMatchDocuments(db, { allNumbered: true }) } finally { db.close() }
    })

    it('copies all stored documents across more than one read batch', async () => {
      const docs = Array.from({ length: 450 }, (_, i) => legacyDoc(i + 1, 'Shared notes from the discussion'))
      await seedV4(docs)
      await initSearchIndex(SCOPE)
      const db = await openRaw()
      try {
        expect(await db.count('search-docs')).toBe(450)
        await expectRowsMatchDocuments(db, { allNumbered: true })
      } finally { db.close() }
      expect((await search('shared', { limit: 500 })).map(row => row.messageId)).toEqual(docs.map(doc => doc.messageId).reverse())
    })

    it('keeps the in-flight upgrade bound to the original account', async () => {
      await seedV4([legacyDoc(1, 'Comments on the final review')])
      const first = initSearchIndex(SCOPE)
      const other = 'someone-else@example.test'
      setStorageScopeJid(other)
      await initSearchIndex(other)
      expect(await search('comments')).toEqual([])
      await first
      setStorageScopeJid(SCOPE)
      expect((await search('comments')).map(row => row.messageId)).toEqual(['m00001'])
    })

    it('does not expose a stored document already retracted in the cache', async () => {
      const doc = legacyDoc(1, 'The launch notes are ready to review')
      await seedV4([doc])
      await saveMessages('chat', [{ ...chat(doc.messageId, '', 1), isRetracted: true }])
      await initSearchIndex(SCOPE)
      expect(await search('launch')).toEqual([])
      const db = await openRaw()
      try {
        expect(await db.count('search-docs')).toBe(0)
        expect(await db.count('search-postings')).toBe(0)
      } finally { db.close() }
    })

    it('keeps an upgraded conversation gone across a reopen after deletion', async () => {
      await seedV4([legacyDoc(1, 'Shared notes on the project'), legacyDoc(2, 'Shared calendar invite', 'zed@example.test')])
      await initSearchIndex(SCOPE)
      await removeConversation('chat', 'zed@example.test', SCOPE)
      await closeSearchIndex()
      await initSearchIndex(SCOPE)
      expect((await search('shared')).map(row => row.messageId)).toEqual(['m00001'])
      const db = await openRaw()
      try { await expectRowsMatchDocuments(db, { allNumbered: true }) } finally { db.close() }
    })

    it('keeps the previous schema and lists if storage fills before the copy completes', async () => {
      await seedV4([legacyDoc(1, 'Shared agenda and meeting details')])
      const put = IDBObjectStore.prototype.put
      const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === 'search-postings') throw new DOMException('full', 'QuotaExceededError')
        return put.apply(this, args)
      })
      await expect(initSearchIndex(SCOPE)).rejects.toMatchObject({ name: 'AbortError' })
      fault.mockRestore()
      const old = await openDB(DB_NAME, 4)
      try {
        expect((await old.get('search-tokens', 'shared')).postings).toEqual([legacyDoc(1, 'Shared agenda and meeting details').indexId])
        expect(await old.count('search-docs')).toBe(1)
      } finally { old.close() }
      await initSearchIndex(SCOPE)
      expect((await search('shared')).map(row => row.messageId)).toEqual(['m00001'])
    })

    it('copies a stored document whose timestamp is not a number and still finds it', async () => {
      const bad = { ...legacyDoc(2, 'shared malformed stamp'), timestamp: Number.NaN }
      await seedV4([legacyDoc(1, 'shared fine'), bad, legacyDoc(3, 'shared also fine')])
      await initSearchIndex(SCOPE)
        const db = await openRaw()
      expect((await db.getAll('search-docs')).every(d => d.docNo !== undefined)).toBe(true)
      expect(await db.count('search-docs')).toBe(3)
      expect(((await db.getAllKeys('search-postings')) as unknown as [string, number, number][]).filter(k => k[0] === 'malformed')).toHaveLength(1)
      db.close()
      expect(await search('malformed')).toHaveLength(1)
    })

    it('indexes a batch that mixes valid and invalid timestamps', async () => {
      await initSearchIndex(SCOPE)
      await indexMessage(chat('good', 'mixed batch good', 1), SCOPE)
      await indexMessage({ ...chat('bad', 'mixed batch bad', 2), timestamp: new Date(Number.NaN) }, SCOPE)
      const db = await openRaw()
      expect(await db.count('search-docs')).toBe(2)
      await expectRowsMatchDocuments(db, { allNumbered: true })
      db.close()
    })

    it('preserves the rows when a room identity collision relocates an upgraded document', async () => {
      const ROOM = 'team@conference.example.test'
      const legacy = {
        indexId: 'room:archive-5', messageId: 'r5', conversationId: ROOM, from: `${ROOM}/alice`, nick: 'alice',
        timestamp: Date.UTC(2024, 0, 1, 0, 5), isRoom: true, body: 'Shared notes from the discussion',
        tokens: ['shared', 'notes', 'from', 'the', 'discussion'], identityKeys: [],
      }
      await seedV4([legacy])
      await initSearchIndex(SCOPE)
      // A colliding message makes the writer relocate the legacy document.
      const colliding = {
        type: 'groupchat', id: 'other', roomJid: ROOM, from: `${ROOM}/bob`, nick: 'bob', occupantId: 'bob-one',
        stanzaId: 'archive-5', originId: undefined, body: 'collision fresh', timestamp: new Date(Date.UTC(2024, 0, 2)),
        isOutgoing: false,
      } as never
      await indexMessage(colliding, SCOPE)
      const db = await openRaw()
      const docs = await db.getAll('search-docs')
      const moved = docs.find(d => d.messageId === 'r5' && d.indexId !== 'room:archive-5')
      expect(moved?.docNo).toBe(1)
      await expectRowsMatchDocuments(db, { allNumbered: true })
      expect(((await db.getAllKeys('search-postings')) as unknown as [string, number, number][]).filter(k => k[2] === moved?.docNo)).toHaveLength(5)
      db.close()
    })

    it('finishes one correct index when two opens race', async () => {
      await seedV4(Array.from({ length: 450 }, (_, i) => legacyDoc(i + 1, `shared word number${i}`)))
      await Promise.all([initSearchIndex(SCOPE), initSearchIndex(SCOPE)])
      const db = await openRaw()
      await expectRowsMatchDocuments(db, { allNumbered: true })
      db.close()
    })

    it('numbers a write waiting for the upgraded database without reusing a historical number', async () => {
      await seedV4([legacyDoc(1, 'Shared plans for the next release')])
      await Promise.all([initSearchIndex(SCOPE), indexMessage(chat('live', 'Shared draft release notes', 99), SCOPE)])
      const db = await openRaw()
      try {
        expect((await db.getAll('search-docs')).map(row => row.docNo).sort()).toEqual([1, 2])
        await expectRowsMatchDocuments(db, { allNumbered: true })
      } finally { db.close() }
    })
  })

  it('keeps cleared search empty across restart and accepts new writes after logout', async () => {
    await seedV4([legacyDoc(1, 'Shared meeting notes')])
    await initSearchIndex(SCOPE)
    await clearSearchIndex()
    await closeSearchIndex()
    expect(await search('shared')).toEqual([])
    await indexMessage(chat('new', 'Shared release notes', 2), SCOPE)
    expect((await search('shared')).map(row => row.messageId)).toEqual(['new'])
  })
})
