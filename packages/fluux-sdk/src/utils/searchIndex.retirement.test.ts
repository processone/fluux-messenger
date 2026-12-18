import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBDatabase, IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { Message } from '../core/types'
import { seedVersion5SearchHistory } from './fixtures/searchHistory'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'
import * as cache from './messageCache'
import {
  _resetDBForTesting, closeSearchIndex, indexMessage, initSearchIndex,
  backfillFromMessageCache, migrateSearchFilters, search, updateMessage,
} from './searchIndex'

// The dedicated upgrade must retain all search documents and fence version-6 tabs.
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

async function seedVersion6(partial = false) {
  await seedVersion5SearchHistory(SCOPE, [added, original])
  const db = await openDB(NAME, 6)
  if (!partial) return db
  const tx = db.transaction(['search-docs', 'search-meta', 'search-postings'], 'readwrite')
  const docs = tx.objectStore('search-docs')
  const meta = tx.objectStore('search-meta')
  const [copied, pending] = await docs.getAll()
  await meta.delete('postings-ready')
  await meta.put({ key: 'postings-cursor', value: copied.indexId })
  for (const token of pending.tokens) {
    await tx.objectStore('search-postings').delete([token, -pending.timestamp, pending.docNo])
  }
  delete pending.docNo
  await docs.put(pending)
  await tx.done
  return db
}

describe('retiring the version-6 search lists', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    _resetStorageScopeForTesting()
    _resetDBForTesting()
    cache._resetDBForTesting()
    setStorageScopeJid(SCOPE)
  })
  afterEach(async () => { vi.restoreAllMocks(); await closeSearchIndex() })

  it('discards the populated lists without losing prefix results or using the old store for corrections', async () => {
    const old = await seedVersion6()
    try { expect(await old.count('search-tokens')).toBeGreaterThan(0) } finally { old.close() }
    await initSearchIndex(SCOPE)
    expect(await resultIds()).toEqual(['motion', 'review'])
    const next = { ...added, id: 'release', body: 'Ready to release the update', timestamp: new Date('2024-01-01T10:02:00Z') }
    await indexMessage(next)
    await updateMessage({ ...next, body: 'Published the update' })
    expect(await resultIds()).toEqual(['motion', 'review'])
    expect((await search('published')).map(row => row.messageId)).toEqual(['release'])
    const db = await openDB(NAME)
    try { expect([...db.objectStoreNames]).not.toContain('search-tokens') } finally { db.close() }
  })

  it('finishes an interrupted copy from stored documents even if the old lists are empty', async () => {
    const old = await seedVersion6(true)
    try { await old.clear('search-tokens') } finally { old.close() }
    await initSearchIndex(SCOPE)
    await backfillFromMessageCache()
    expect(await resultIds()).toEqual(['motion', 'review'])
    const db = await openDB(NAME)
    try {
      const docs = await db.getAll('search-docs')
      expect(docs.map(doc => doc.docNo)).toEqual([1, 3])
      expect(await db.get('search-meta', 'postings-cursor')).toBeUndefined()
      expect([...db.objectStoreNames]).not.toContain('search-tokens')
    } finally { db.close() }
  })

  it('rolls back both the copy and the store deletion if the upgrade aborts', async () => {
    const seeded = await seedVersion6(true)
    const before = await Promise.all(['search-tokens', 'search-docs', 'search-postings', 'search-meta'].map(store => seeded.getAll(store)))
    seeded.close()
    const removeStore = IDBDatabase.prototype.deleteObjectStore
    const fault = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore').mockImplementation(function (this: IDBDatabase, name) {
      removeStore.call(this, name)
      if (name === 'search-tokens') throw new Error('Abort after deletion')
    })
    await expect(initSearchIndex(SCOPE)).rejects.toMatchObject({ name: 'AbortError' })
    fault.mockRestore()
    const old = await openDB(NAME, 6)
    try {
      expect(await Promise.all(['search-tokens', 'search-docs', 'search-postings', 'search-meta'].map(store => old.getAll(store)))).toEqual(before)
    } finally { old.close() }
    await initSearchIndex(SCOPE)
    expect(await resultIds()).toEqual(['motion', 'review'])
  })

  it('waits for an older connection to close and will not let it reopen at version 6', async () => {
    const old = await seedVersion6()
    let release!: (version: number | null) => void
    const versionChange = new Promise<number | null>(resolve => { release = resolve })
    old.addEventListener('versionchange', event => release(event.newVersion), { once: true })
    const opening = initSearchIndex(SCOPE)
    try {
      expect(await versionChange).toBe(7)
      expect(await old.count('search-tokens')).toBeGreaterThan(0)
    } finally { old.close() }
    await opening
    await expect(openDB(NAME, 6)).rejects.toMatchObject({ name: 'VersionError' })
    expect(await resultIds()).toEqual(['motion', 'review'])
  })

  it.each([false, true])('removes retracted words and facet rows after upgrade (interrupted=%s)', async partial => {
    const old = await seedVersion6(partial)
    old.close()
    const retracted = { ...original, body: '', isRetracted: true }
    await cache.saveMessages('chat', [retracted])
    await migrateSearchFilters()
    const db = await openDB(NAME)
    try {
      expect((await db.getAll('search-docs')).map(row => row.messageId)).toEqual(['motion'])
      expect((await db.getAllKeys('search-postings')).map(key => (key as IDBValidKey[])[0])).not.toContain('review')
    } finally { db.close() }
  })
})
