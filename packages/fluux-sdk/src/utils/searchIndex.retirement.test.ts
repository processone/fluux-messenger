import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { Message } from '../core/types'
import { seedVersion5SearchHistory } from './fixtures/searchHistory'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'
import * as cache from './messageCache'
import {
  _resetDBForTesting, closeSearchIndex, indexMessage, initSearchIndex,
  migrateSearchFilters, migrateSearchPostings, search, updateMessage,
} from './searchIndex'

// The deferred-retirement decision keeps version-6 lists complete for older
// tabs; the native reader must not depend on them, including across readiness.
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

describe('preparing safe search-list retirement', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    _resetStorageScopeForTesting()
    _resetDBForTesting()
    cache._resetDBForTesting()
    setStorageScopeJid(SCOPE)
  })
  afterEach(async () => { vi.restoreAllMocks(); await closeSearchIndex() })

  it('discovers ready prefix words from rows even if matching legacy keys are incomplete', async () => {
    await seed()
    const before = await snapshot()
    await indexMessage(added)
    const db = await openDB(NAME)
    try {
      const tx = db.transaction('search-tokens', 'readwrite')
      await tx.store.clear()
      for (const token of before.tokens) await tx.store.put(token)
      await tx.done
    } finally { db.close() }
    expect(await resultIds()).toEqual(['motion', 'review'])
  })

  it('keeps the complete legacy dictionary across ready maintenance, insertion and correction until a schema upgrade', async () => {
    await seed()
    const before = await snapshot()
    await migrateSearchPostings()
    expect((await snapshot()).tokens).toEqual(before.tokens)
    await indexMessage(added)
    let state = await snapshot()
    expect(state.tokens.find(row => row.token === 'reduced')?.postings).toEqual([`chat:${cache.chatCacheKey(added)}`])
    await updateMessage({ ...added, body: original.body })
    state = await snapshot()
    expect(state.tokens.some(row => row.token === 'reduced')).toBe(false)
    expect(state.tokens.find(row => row.token === 'review')?.postings).toEqual([`chat:${cache.chatCacheKey(original)}`, `chat:${cache.chatCacheKey(added)}`])
    expect(await resultIds()).toEqual(['motion', 'review'])
    expect(state.version).toBe(before.version)
    expect(state.stores).toEqual(before.stores)
  })

  it('rechecks readiness before reading legacy lists when a correction wins the transaction ordering', async () => {
    await seed(false)
    const db = await openDB(NAME)
    const doc = (await db.getAll('search-docs'))[0]
    const get = IDBObjectStore.prototype.get
    let corrected: Promise<void> | undefined
    let raced = false
    const read = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      const request = get.call(this, key)
      if (!raced && this.name === 'search-meta' && key === 'postings-ready' && this.transaction.objectStoreNames.length === 1) {
        raced = true
        request.addEventListener('success', () => {
          const tx = db.transaction(['search-docs', 'search-postings', 'search-meta'], 'readwrite')
          corrected = (async () => {
            for (const token of doc.tokens) await tx.objectStore('search-postings').delete([token, -doc.timestamp, doc.docNo])
            const tokens = ['smart', 'we', 'should', 'also', 'add', 'reduced', 'motion', 'media', 'query', 'fallback', 'for', 'accessibility']
            await tx.objectStore('search-docs').put({ ...doc, body: added.body, tokens })
            for (const token of tokens) await tx.objectStore('search-postings').put(1, [token, -doc.timestamp, doc.docNo])
            await tx.objectStore('search-meta').put({ key: 'postings-ready', value: '1' })
            await tx.done
          })()
        })
      }
      return request
    })
    try {
      expect(await search('review')).toEqual([])
      expect(raced).toBe(true)
      await corrected
      expect((await search('reduced')).map(row => row.messageId)).toEqual(['review'])
    } finally { read.mockRestore(); await corrected; db.close() }
  })

  it.each([false, true])('facet-copy deletion maintains legacy compatibility with ready=%s', async ready => {
    await seed(ready)
    await cache.saveMessages('chat', [{ ...original, body: '', isRetracted: true }])
    const before = await snapshot()
    await migrateSearchFilters()
    const after = await snapshot()
    expect(after.docs).toEqual([])
    expect(after.rows).toEqual([])
    expect(before.tokens.length).toBeGreaterThan(0)
    expect(after.tokens).toEqual([])
  })

})
