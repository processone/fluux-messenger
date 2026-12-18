import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBDatabase, IDBFactory, IDBIndex, IDBObjectStore } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { Message, RoomMessage } from '../core/types'
import { seedVersion5SearchHistory } from './fixtures/searchHistory'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'
import * as cache from './messageCache'
import { filterToken } from './searchFilters'
import { _setBlockedOpenTimeoutForTesting } from './idbConnection'
import {
  _resetDBForTesting, closeSearchIndex, indexMessage, initSearchIndex,
  backfillFromMessageCache, clearSearchIndex, migrateSearchFilters, migrateSearchPostings, prepareSearchLogout, removeConversation, resumeSearchErasures, search, updateMessage,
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

async function seedVersion6(partial = false, facet = false) {
  await seedVersion5SearchHistory(SCOPE, [added, original])
  const db = await openDB(NAME, 6)
  if (!partial && !facet) return db
  const tx = db.transaction(['search-docs', 'search-meta', 'search-postings'], 'readwrite')
  const docs = tx.objectStore('search-docs')
  const meta = tx.objectStore('search-meta')
  const [copied, pending] = await docs.getAll()
  if (partial) {
    await meta.delete('postings-ready')
    await meta.put({ key: 'postings-cursor', value: copied.indexId })
    for (const token of pending.tokens) {
      await tx.objectStore('search-postings').delete([token, -pending.timestamp, pending.docNo])
    }
    delete pending.docNo
    await docs.put(pending)
  }
  if (facet) {
    const target = [copied, pending].find(doc => doc.messageId === original.id)!
    const sender = filterToken.from(original.from)
    target.filterTokens = [sender]
    await docs.put(target)
    if (target.docNo !== undefined) await tx.objectStore('search-postings').put(1, [sender, -target.timestamp, target.docNo])
  }
  await tx.done
  return db
}

describe('retiring the version-6 search lists', () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    localStorage.clear()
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
    await migrateSearchPostings()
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
    await migrateSearchPostings()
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

  it('keeps the completed copy and restores the legacy store if cutover aborts', async () => {
    const seeded = await seedVersion6(true)
    const before = await seeded.getAll('search-tokens')
    seeded.close()
    const removeStore = IDBDatabase.prototype.deleteObjectStore
    const fault = vi.spyOn(IDBDatabase.prototype, 'deleteObjectStore').mockImplementation(function (this: IDBDatabase, name) {
      removeStore.call(this, name)
      if (name === 'search-tokens') throw new Error('Abort after deletion')
    })
    await expect(migrateSearchPostings()).rejects.toMatchObject({ name: 'AbortError' })
    fault.mockRestore()
    const old = await openDB(NAME, 6)
    try {
      expect(await old.getAll('search-tokens')).toEqual(before)
      expect((await old.get('search-meta', 'postings-ready'))?.value).toBe('1')
    } finally { old.close() }
    await initSearchIndex(SCOPE)
    await migrateSearchPostings()
    expect(await resultIds()).toEqual(['motion', 'review'])
  })

  it('waits for an older connection to close and will not let it reopen at version 6', async () => {
    const old = await seedVersion6()
    let release!: (version: number | null) => void
    const versionChange = new Promise<number | null>(resolve => { release = resolve })
    old.addEventListener('versionchange', event => release(event.newVersion), { once: true })
    const opening = migrateSearchPostings()
    try {
      expect(await versionChange).toBe(7)
      expect(await old.count('search-tokens')).toBeGreaterThan(0)
    } finally { old.close() }
    await opening
    await expect(openDB(NAME, 6)).rejects.toMatchObject({ name: 'VersionError' })
    expect(await resultIds()).toEqual(['motion', 'review'])
  })

  it('does not cut over an account that changed while an older tab was closing', async () => {
    const old = await seedVersion6()
    let waiting!: () => void
    const blockedOnOld = new Promise<void>(resolve => { waiting = resolve })
    old.addEventListener('versionchange', waiting, { once: true })
    const cutover = migrateSearchPostings()
    try {
      await blockedOnOld
      setStorageScopeJid('different@example.test')
    } finally { old.close() }
    await expect(cutover).rejects.toMatchObject({ name: 'AbortError' })
    const db = await openDB(NAME, 6)
    try { expect(await db.count('search-tokens')).toBeGreaterThan(0) } finally { db.close() }
  })

  it('keeps indexing, deletion and logout usable after a copy hits quota', async () => {
    const old = await seedVersion6(true)
    old.close()
    const put = IDBObjectStore.prototype.put
    const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'search-postings') throw new DOMException('Search copy quota', 'QuotaExceededError')
      return put.apply(this, args)
    })
    try { await migrateSearchPostings() } finally { fault.mockRestore() }
    expect(await resultIds()).toEqual(['motion', 'review'])
    const next = { ...added, id: 'release', conversationId: 'liam@example.test', from: 'liam@example.test',
      body: 'Ready to release the update', timestamp: new Date('2024-01-01T10:02:00Z') }
    await indexMessage(next)
    expect(await resultIds()).toEqual(['release', 'motion', 'review'])
    await removeConversation('chat', original.conversationId)
    expect(await resultIds()).toEqual(['release'])
    await clearSearchIndex()
    const db = await openDB(NAME, 6)
    try {
      expect(await db.count('search-docs')).toBe(0)
      expect(await db.count('search-tokens')).toBe(0)
      expect(await db.count('search-postings')).toBe(0)
    } finally { db.close() }
    await migrateSearchPostings()
    expect(await resultIds()).toEqual([])
  })

  it('clears the legacy store on logout without waiting for a running copy to cut over', async () => {
    const old = await seedVersion6(true)
    old.close()
    let cleared: Promise<void> | undefined
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = put.apply(this, args)
      if (this.name === 'search-meta' && args[0]?.key === 'postings-cursor') {
        this.transaction.addEventListener('complete', () => { cleared = clearSearchIndex() }, { once: true })
      }
      return request
    })
    const storesCleared: string[] = []
    const clear = IDBObjectStore.prototype.clear
    vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      storesCleared.push(this.name)
      return clear.call(this)
    })
    await migrateSearchPostings()
    await cleared
    expect(storesCleared).toContain('search-tokens')
    expect(await resultIds()).toEqual([])
  })

  it.each(['logout', 'chat', 'room'] as const)('commits %s erasure after a blocked cutover exceeds the open deadline', async kind => {
    const old = await seedVersion6()
    const room: RoomMessage = { type: 'groupchat', roomJid: original.conversationId, nick: 'Emma',
      from: `${original.conversationId}/Emma`, id: 'room-review', stanzaId: 'room-review-archive', occupantId: undefined, originId: undefined,
      body: original.body, timestamp: added.timestamp, isOutgoing: false }
    let cleanup: Promise<void> | undefined
    try {
      await indexMessage(room)
      _setBlockedOpenTimeoutForTesting(25)
      await expect(migrateSearchPostings()).rejects.toMatchObject({ name: 'StorageBlockedError' })
      cleanup = kind === 'logout' ? clearSearchIndex() : removeConversation(kind, original.conversationId)
      await cleanup
      expect(await resultIds()).toEqual([])
      await expect(updateMessage({ ...original, body: 'A new indexable correction' }))
        .rejects.toMatchObject({ name: 'StorageBlockedError' })
      setStorageScopeJid('new-account@example.test')
    } finally {
      old.close()
      _setBlockedOpenTimeoutForTesting(null)
      await cleanup
      await resumeSearchErasures()
    }
    const stored = await openDB(NAME, 6)
    try {
      const expected = { logout: [], chat: [room.id], room: [added.id, original.id] }
      expect((await stored.getAll('search-docs')).map(doc => doc.messageId).sort()).toEqual(expected[kind].sort())
      if (kind === 'logout') {
        expect(await stored.count('search-postings')).toBe(0)
        expect(await stored.count('search-tokens')).toBe(0)
      }
    } finally { stored.close() }
  })

  it.each([false, true])('removes retracted words and facet rows after upgrade (interrupted=%s)', async partial => {
    const old = await seedVersion6(partial, true)
    old.close()
    await migrateSearchPostings()
    const current = await openDB(NAME)
    const target = (await current.getAll('search-docs')).find(doc => doc.messageId === original.id)
    const before = await current.getAllKeys('search-postings') as [string, number, number][]
    current.close()
    expect(before).toContainEqual([filterToken.from(original.from), -original.timestamp.getTime(), target.docNo])
    const retracted = { ...original, body: '', isRetracted: true }
    await cache.saveMessages('chat', [retracted])
    await migrateSearchFilters()
    const db = await openDB(NAME)
    try {
      expect((await db.getAll('search-docs')).map(row => row.messageId)).toEqual(['motion'])
      const rows = await db.getAllKeys('search-postings') as [string, number, number][]
      expect(rows.every(([, , docNo]) => docNo !== target.docNo)).toBe(true)
    } finally { db.close() }
  })

  it('does not restore erased text during same-account startup or a manual rebuild after logout', async () => {
    const another = 'other@example.test'
    setStorageScopeJid(another)
    expect(await cache.saveMessages('chat', [added])).toBe(true)
    setStorageScopeJid(SCOPE)
    expect(await cache.saveMessages('chat', [original])).toBe(true)
    await initSearchIndex(SCOPE)
    await backfillFromMessageCache()
    expect(await resultIds()).toEqual([original.id])
    await prepareSearchLogout(SCOPE)
    expect(await cache.saveMessages('chat', [added])).toBe(false)
    await resumeSearchErasures()
    await closeSearchIndex()
    vi.resetModules()
    const freshIndex = await import('./searchIndex')
    const freshCache = await import('./messageCache')
    const freshScope = await import('./storageScope')
    freshScope.setStorageScopeJid(SCOPE)
    try {
      expect(await freshCache.getTotalMessageCount('chat')).toBe(0)
      await freshIndex.initSearchIndex(SCOPE)
      await freshIndex.backfillFromMessageCache()
      await freshIndex.migrateSearchPostings()
      expect(await freshIndex.search('review')).toEqual([])
      expect(await freshIndex.rebuildSearchIndex()).toBe(0)
      expect(await freshIndex.search('review')).toEqual([])
      expect(await freshCache.saveMessages('chat', [added])).toBe(true)
      freshScope.setStorageScopeJid(another)
      expect(await freshCache.getTotalMessageCount('chat')).toBe(1)
    } finally { await freshIndex.closeSearchIndex() }
  })

  it('continues v6 search and indexing when first creating the cleanup journal exceeds quota', async () => {
    const old = await seedVersion6(true)
    old.close()
    const create = IDBDatabase.prototype.createObjectStore
    const fault = vi.spyOn(IDBDatabase.prototype, 'createObjectStore').mockImplementation(function (this: IDBDatabase, name, options) {
      if (this.name === 'fluux-search-cleanup') throw new DOMException('Quota exhausted', 'QuotaExceededError')
      return create.call(this, name, options)
    })
    try {
      await initSearchIndex(SCOPE)
      expect(await resultIds()).toEqual([added.id, original.id])
      const correction = { ...original, body: 'Ready to publish the update' }
      await updateMessage(correction)
      expect((await search('publish')).map(row => row.messageId)).toEqual([original.id])
      expect(await search('review')).toEqual([])
    } finally { fault.mockRestore() }
  })

  it('does not treat an unreadable existing cleanup journal as empty', async () => {
    const old = await seedVersion6()
    old.close()
    await initSearchIndex(SCOPE)
    const count = IDBIndex.prototype.count
    vi.spyOn(IDBIndex.prototype, 'count').mockImplementation(function (this: IDBIndex, query) {
      if (this.objectStore.transaction.db.name === 'fluux-search-cleanup') throw new DOMException('Cleanup storage unreadable', 'InvalidStateError')
      return count.call(this, query)
    })
    await expect(search('review')).rejects.toMatchObject({ name: 'InvalidStateError' })
  })

  it('discards a query that read a document before direct erasure committed', async () => {
    const old = await seedVersion6()
    old.close()
    await initSearchIndex(SCOPE)
    let notify!: () => void
    const queryRead = new Promise<void>(resolve => { notify = resolve })
    let release!: () => void
    const checkpoint = new Promise<void>(resolve => { release = resolve })
    const readRetractions = cache.areRetractedInCache
    vi.spyOn(cache, 'areRetractedInCache').mockImplementationOnce(async (messages, scope) => {
      notify()
      await checkpoint
      return readRetractions(messages, scope)
    })
    const results = search('review')
    await queryRead
    const add = IDBObjectStore.prototype.add
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.transaction.db.name === 'fluux-search-cleanup') throw new DOMException('Quota exhausted', 'QuotaExceededError')
      return add.call(this, value, key)
    })
    try { await clearSearchIndex() } finally { release() }
    expect(await results).toEqual([])
  })

  it('keeps a room deletion between earlier and later batched arrivals', async () => {
    const roomJid = original.conversationId
    const first: RoomMessage = { type: 'groupchat', roomJid, nick: 'Emma', from: `${roomJid}/Emma`,
      id: original.id, stanzaId: original.id, occupantId: undefined, originId: undefined,
      body: original.body, timestamp: original.timestamp, isOutgoing: false }
    const second = { ...first, id: added.id, stanzaId: added.id, body: added.body, timestamp: added.timestamp }
    await initSearchIndex(SCOPE)
    await Promise.all([indexMessage(first), removeConversation('room', roomJid), indexMessage(second)])
    expect(await resultIds()).toEqual([second.id])
  })

  it('does not erase later writes when an already-committed purge is replayed', async () => {
    const old = await seedVersion6()
    const [later] = await old.getAll('search-docs')
    const remove = IDBObjectStore.prototype.delete
    const fault = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
      if (this.transaction.db.name === 'fluux-search-cleanup') throw new DOMException('Acknowledgement failed', 'AbortError')
      return remove.call(this, key)
    })
    try {
      try { await expect(clearSearchIndex()).rejects.toMatchObject({ name: 'AbortError' }) } finally { fault.mockRestore() }
      expect(await old.count('search-docs')).toBe(0)
      // A released tab has no access to the pending journal when it writes a v6 document.
      await old.put('search-docs', later)
      await resumeSearchErasures()
      expect((await old.getAll('search-docs')).map(row => row.messageId)).toEqual([later.messageId])
    } finally { old.close() }
  })

  it('replays a recorded conversation erasure in a fresh module while another account is active', async () => {
    const older = await seedVersion6()
    older.close()
    const open = indexedDB.open.bind(indexedDB)
    const unavailable = vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
      if (name === NAME) throw new DOMException('The initiating connection was lost', 'AbortError')
      return open(name, version)
    })
    try {
      await expect(removeConversation('chat', original.conversationId)).rejects.toMatchObject({ name: 'AbortError' })
    } finally { unavailable.mockRestore() }
    await closeSearchIndex()
    vi.resetModules()
    const freshIndex = await import('./searchIndex')
    const freshScope = await import('./storageScope')
    const next = 'new-account@example.test'
    freshScope.setStorageScopeJid(next)
    try {
      await freshIndex.initSearchIndex(next)
      await freshIndex.indexMessage(original)
      await freshIndex.resumeSearchErasures()
      expect((await freshIndex.search('review')).map(row => row.messageId)).toEqual([original.id])
      const stored = await openDB(NAME, 6)
      try {
        expect(await stored.count('search-docs')).toBe(0)
        expect(await stored.count('search-postings')).toBe(0)
        expect(await stored.count('search-tokens')).toBe(0)
      } finally { stored.close() }
    } finally { await freshIndex.closeSearchIndex() }
  })

})
