import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { Message } from '../core/types'
import { seedVersion5SearchHistory } from './fixtures/searchHistory'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'
import * as cache from './messageCache'
import {
  _resetDBForTesting, closeSearchIndex, indexMessage, initSearchIndex, isPostingsReady,
  migrateSearchPostings, removeConversation, removeMessage, search, updateMessage,
} from './searchIndex'

// The approved search-index retirement requires prefix discovery from rows even
// while stale legacy keys remain, and atomic cleanup only after readiness.
const SCOPE = 'retirement@example.test'
const NAME = `fluux-search-index:${SCOPE}`
// Conversation text from the application's Emma demo; fixed timestamps make order explicit.
const original: Message = {
  type: 'chat', id: 'review', stanzaId: undefined, originId: undefined,
  conversationId: 'emma@example.test', from: 'emma@example.test',
  body: "Perfect, let me know when it's ready for review", timestamp: new Date('2024-01-01T10:00:00Z'), isOutgoing: false,
}
const added: Message = {
  ...original, id: 'motion', body: 'Smart. We should also add a reduced-motion media query fallback for accessibility',
  timestamp: new Date('2024-01-01T10:01:00Z'),
}
const resultIds = async () => (await search('re')).map(row => row.messageId)

async function snapshot() {
  const db = await openDB(NAME)
  try {
    return { version: db.version, stores: [...db.objectStoreNames],
      tokens: await db.getAll('search-tokens'), docs: await db.getAll('search-docs'), rows: await db.getAllKeys('search-postings') }
  } finally { db.close() }
}

async function seed(ready = true) {
  await seedVersion5SearchHistory(SCOPE, [original])
  await initSearchIndex(SCOPE)
  if (!ready) {
    const db = await openDB(NAME)
    try { await db.delete('search-meta', 'postings-ready') } finally { db.close() }
  }
}

describe('retiring legacy search lists', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    _resetStorageScopeForTesting()
    _resetDBForTesting()
    cache._resetDBForTesting()
    setStorageScopeJid(SCOPE)
  })
  afterEach(async () => { vi.restoreAllMocks(); await closeSearchIndex() })

  it('finds a new prefix word beside stale matching keys without updating the old lists', async () => {
    await seed()
    const before = await snapshot()
    await indexMessage(added)
    expect(await resultIds()).toEqual(['motion', 'review'])
    expect((await snapshot()).tokens).toEqual(before.tokens)
  })

  it('keeps old lists current before ready, then clears them without changing documents or rows', async () => {
    await seed(false)
    await indexMessage(added)
    const before = await snapshot()
    expect(before.tokens.find(row => row.token === 'reduced')?.postings).toHaveLength(1)
    expect(await isPostingsReady()).toBe(false)
    expect(await resultIds()).toEqual(['motion', 'review'])
    await migrateSearchPostings()
    expect(await isPostingsReady()).toBe(true)
    const after = await snapshot()
    expect(after.tokens).toEqual([])
    expect(after.docs).toEqual(before.docs)
    expect(after.rows).toEqual(before.rows)
    expect(after.version).toBe(before.version)
    expect(after.stores).toEqual(before.stores)
    expect(await resultIds()).toEqual(['motion', 'review'])
  })

  it('rolls back interrupted cleanup and completes it after reopening', async () => {
    await seed()
    const before = await snapshot()
    const clear = IDBObjectStore.prototype.clear
    const interrupted = vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      const request = clear.call(this)
      if (this.name === 'search-tokens') this.transaction.abort()
      return request
    })
    await expect(migrateSearchPostings()).rejects.toMatchObject({ name: 'AbortError' })
    interrupted.mockRestore()
    await closeSearchIndex()
    expect(await snapshot()).toEqual(before)
    expect(await resultIds()).toEqual(['review'])
    await migrateSearchPostings()
    const after = await snapshot()
    expect(after.tokens).toEqual([])
    expect(after.docs).toEqual(before.docs)
    expect(after.rows).toEqual(before.rows)
    expect(await resultIds()).toEqual(['review'])
  })

  it('cancels cleanup if the account changes while its readiness read is pending', async () => {
    await seed()
    const before = await snapshot()
    const get = IDBObjectStore.prototype.get
    const switched = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      const request = get.call(this, key)
      if (this.name === 'search-meta' && key === 'postings-ready' &&
        this.transaction.objectStoreNames.length === 2 && this.transaction.objectStoreNames.contains('search-tokens')) {
        request.addEventListener('success', () => { setStorageScopeJid('other@example.test') })
      }
      return request
    })
    await expect(migrateSearchPostings()).rejects.toMatchObject({ name: 'AbortError' })
    switched.mockRestore()
    expect(await snapshot()).toEqual(before)
    setStorageScopeJid(SCOPE)
    await migrateSearchPostings()
    expect((await snapshot()).tokens).toEqual([])
  })

  it('does not refill retired lists after insert, correction or deletion', async () => {
    await seed()
    await migrateSearchPostings()
    await indexMessage(added)
    expect((await snapshot()).tokens).toEqual([])
    await updateMessage({ ...added, body: original.body })
    expect((await snapshot()).tokens).toEqual([])
    expect(await resultIds()).toEqual(['motion', 'review'])
    await removeMessage(original)
    expect((await snapshot()).tokens).toEqual([])
    expect(await resultIds()).toEqual(['motion'])
    await removeConversation('chat', added.conversationId)
    const after = await snapshot()
    expect(after.tokens).toEqual([])
    expect(after.docs).toEqual([])
    expect(after.rows).toEqual([])
  })

  it('leaves legacy rows unchanged on ready deletion paths until maintenance clears them', async () => {
    await seedVersion5SearchHistory(SCOPE, [original, added])
    await initSearchIndex(SCOPE)
    const before = await snapshot()
    await removeMessage(original)
    expect((await snapshot()).tokens).toEqual(before.tokens)
    expect(await resultIds()).toEqual(['motion'])
    await removeConversation('chat', original.conversationId)
    expect(await resultIds()).toEqual([])
    expect((await snapshot()).tokens).toEqual(before.tokens)
    await migrateSearchPostings()
    expect((await snapshot()).tokens).toEqual([])
  })
})
