import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory, IDBIndex } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { StoredMessage, StoredRoomMessage } from '../core/types/message-internal'
import { reconcileCachedCorrections, refreshCachedCorrections } from '../stores/shared/correctionHandoff'
import * as cache from './messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'

type Kind = 'chat' | 'room'
type Row = StoredMessage | StoredRoomMessage
const ROOM = 'refresh@conference.example.test'

function message(kind: Kind, index = 0): Row {
  const common = {
    id: `client-${index}`, stanzaId: `archive-${index}`, body: 'original',
    timestamp: new Date(1700000000000 + index), isOutgoing: false,
  }
  return kind === 'chat'
    ? { originId: undefined, ...common, type: 'chat', conversationId: 'peer@example.test', from: 'peer@example.test' }
    : { originId: undefined, ...common, type: 'groupchat', roomJid: ROOM, from: `${ROOM}/sender`, nick: 'sender', occupantId: 'sender' }
}

async function save(kind: Kind, rows: Row[]) {
  if (kind === 'chat') await cache.saveMessages('chat', rows as StoredMessage[])
  else await cache.saveMessages('room', rows as StoredRoomMessage[])
}

async function reconcile(kind: Kind, rows: Row[], resident: () => Row[] = () => []) {
  return kind === 'chat'
    ? cache.reconcileHistoryMessages('chat', rows as StoredMessage[], resident as () => StoredMessage[])
    : cache.reconcileHistoryMessages('room', rows as StoredRoomMessage[], resident as () => StoredRoomMessage[])
}

beforeEach(() => {
  _resetStorageScopeForTesting()
  cache._resetDBForTesting()
  globalThis.indexedDB = new IDBFactory()
})

afterEach(() => {
  vi.restoreAllMocks()
  cache._resetDBForTesting()
})

describe.each<Kind>(['chat', 'room'])('%s correction refresh', kind => {
  it('compares corrected rows only with identity candidates', () => {
    const rows = Array.from({ length: 256 }, (_, index) => message(kind, index))
    const tombstones = rows.map(row => ({ ...row, body: '', isRetracted: true }))
    let rowVisits = 0
    for (const row of rows) {
      const type = row.type
      Object.defineProperty(row, 'type', { enumerable: true, get() { rowVisits++; return type } })
    }

    const result = reconcileCachedCorrections(rows, tombstones, null)
    expect(result.map(row => [row.id, row.body, row.isRetracted])).toEqual(
      rows.map(row => [row.id, '', true]),
    )
    expect(rowVisits).toBeLessThanOrEqual(rows.length * 16)
  })

  it('overlaps bounded identity reads and preserves row order across batches', async () => {
    const rows = Array.from({ length: 130 }, (_, index) => message(kind, index))
    await save(kind, rows.map(row => ({ ...row, body: '', isRetracted: true })))
    const getAll = IDBIndex.prototype.getAll
    let pending = 0, peak = 0
    vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, ...args) {
      const request = getAll.apply(this, args)
      if (this.name === 'identityKeys') {
        peak = Math.max(peak, ++pending)
        request.addEventListener('success', () => { pending-- })
        request.addEventListener('error', () => { pending-- })
      }
      return request
    })

    const result = await reconcile(kind, rows)
    expect(result.map(row => [row.id, row.body, row.isRetracted])).toEqual(
      rows.map(row => [row.id, '', true]),
    )
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(64)
    expect(pending).toBe(0)
  })

  it('keeps unchanged arrays, rows and resident reactions after repeated refresh', async () => {
    const original = message(kind)
    await save(kind, [{ ...original, body: '', isRetracted: true }])
    const reactions = { '👍': ['viewer'] }
    const initial = [{ ...original, reactions }, message(kind, 1)]
    const first = await refreshCachedCorrections(initial, () => true)
    expect(first).not.toBe(initial)
    expect(first[0]).toMatchObject({ body: '', isRetracted: true })
    expect(first[0].reactions).toBe(reactions)
    expect(first[1]).toBe(initial[1])
    const settled = await refreshCachedCorrections(first, () => true)
    expect(await refreshCachedCorrections(settled, () => true)).toBe(settled)
    expect(settled[0].reactions).toBe(reactions)
  })

  it('rejects conflicting archive identities, authors and conversations sharing aliases', () => {
    const target = message(kind)
    const wrongArchive = { ...target, stanzaId: 'another-archive' }
    const wrongAuthor = target.type === 'chat'
      ? { ...target, from: 'another@example.test' }
      : { ...target, occupantId: 'another-occupant' }
    const wrongConversation = target.type === 'chat'
      ? { ...target, conversationId: 'another@example.test' }
      : { ...target, roomJid: 'another@conference.example.test' }
    const rows = [wrongArchive, wrongAuthor, wrongConversation, target]
    const result = reconcileCachedCorrections(rows, [{ ...target, body: '', isRetracted: true }], null)
    expect(result.slice(0, 3)).toEqual(rows.slice(0, 3))
    for (let i = 0; i < 3; i++) expect(result[i]).toBe(rows[i])
    expect(result[3]).toMatchObject({ body: '', isRetracted: true })
  })

  it.each(['stanzaId', 'originId', 'fallback'] as const)('matches all resident copies through the %s identity tier', tier => {
    const base = { ...message(kind), stanzaId: undefined, originId: undefined }
    const first = { ...base, ...(tier !== 'fallback' && { [tier]: 'shared' }) }
    const second = { ...first, ...(tier !== 'fallback' && { id: 'another-client-id' }) }
    const unrelated = { ...message(kind, 1), correctionStanzaIds: ['shared'] }
    const result = reconcileCachedCorrections([first, second, unrelated], [{ ...second, isRetracted: true }], null)
    expect(result.slice(0, 2).map(row => row.isRetracted)).toEqual([true, true])
    expect(result[2]).toBe(unrelated)
  })

  it('samples resident corrections after cache reads finish', async () => {
    const base = message(kind)
    await save(kind, [base])
    const getAll = IDBIndex.prototype.getAll
    let current = [base]
    vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, ...args) {
      const request = getAll.apply(this, args)
      request.addEventListener('success', () => { current = [{ ...base, body: '', isRetracted: true }] })
      return request
    })
    expect((await reconcile(kind, [base], () => current))[0]).toMatchObject({ body: '', isRetracted: true })
  })
})

describe('adaptive room reconciliation', () => {
  const page = () => Array.from({ length: 100 }, (_, i) => ({
    ...message('room', i), originId: `origin-${i}`,
  }))

  it('reads one fresh room snapshot and preserves the exact identity rules', async () => {
    const rows = page()
    await save('room', rows)
    expect(await reconcile('room', rows)).toHaveLength(100)
    await save('room', rows.map((row, i) => {
      if (i === 17) return { ...row, body: 'edited', isEdited: true, correctionTimestamp: 1800000000000 }
      return i % 3 === 0 ? { ...row, body: '', isRetracted: true } : row
    }))
    const incoming = rows.map((row, i) => {
      if (i === 0) return { ...row, occupantId: 'different' }
      if (i === 3) return { ...row, stanzaId: 'conflict' }
      if (i === 6) return { ...row, stanzaId: undefined, id: 'alias' }
      return row
    })
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    const result = await reconcile('room', incoming)
    expect(result[0].isRetracted).not.toBe(true)
    expect(result[3].isRetracted).not.toBe(true)
    expect(result[6].isRetracted).toBe(true)
    expect(result[17].body).toBe('edited')
    expect(result[99].isRetracted).toBe(true)
    expect(reads).toHaveBeenCalledExactlyOnceWith(ROOM, 200)
    reads.mockRestore()

    // Single-row requests always use the exact identity index.
    const exact = []
    for (const row of incoming) exact.push(...await reconcile('room', [row]))
    expect(result).toEqual(exact)
  })

  it('keeps exact lookups for mixed rooms and small pages', async () => {
    const rows = page().map((row, i) => i === 99 ? { ...row, roomJid: 'other@conference.example.test' } : row)
    await save('room', rows.map(row => ({ ...row, body: '', isRetracted: true })))
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    for (const batch of [rows, rows.slice(0, 10)]) {
      const result = await reconcile('room', batch)
      expect(result.map(row => row.isRetracted)).toEqual(batch.map(() => true))
    }
    expect(probes).not.toHaveBeenCalled()
  })

  it('falls back on overflow and skips future size probes for a large room', async () => {
    const rows = page()
    await save('room', rows)
    await reconcile('room', rows)
    await save('room', [
      ...Array.from({ length: 101 }, (_, i) => message('room', i + 100)),
      { ...rows[99], body: '', isRetracted: true },
    ])
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    for (let visit = 0; visit < 2; visit++) {
      expect((await reconcile('room', rows))[99].isRetracted).toBe(true)
      expect(reads.mock.contexts.some(index => index instanceof IDBIndex && index.name === 'roomJid')).toBe(false)
      expect(probes.mock.calls.filter(([key]) => key === ROOM)).toEqual([[ROOM, 201]])
    }
  })

  async function seedLargeRoom() {
    const history = Array.from({ length: 240 }, (_, i) => ({
      ...message('room', i) as StoredRoomMessage, stanzaId: 'archive-' + String(i).padStart(3, '0'),
    }))
    await save('room', history)
    await reconcile('room', history.slice(-100))
    return history
  }

  it('probes only keys on a warm latest page and falls back for concurrent corrections', async () => {
    const history = await seedLargeRoom()
    const rows = history.slice(-100)
    await save('room', history.slice(0, 9).map(row => ({ ...row, isEdited: true, body: 'old edit' })))
    const probes = vi.spyOn(IDBIndex.prototype, 'getKey')
    const bodies = vi.spyOn(IDBIndex.prototype, 'getAll')
    const refresh = () => refreshCachedCorrections(rows, () => true, ROOM)
    expect(await refresh()).toBe(rows)
    expect(probes).toHaveBeenCalledTimes(2)
    expect(bodies).not.toHaveBeenCalled()
    await save('room', [
      { ...rows[2], isEdited: true, body: 'updated', correctionTimestamp: 1800000000000 },
      { ...rows[3], body: '', isRetracted: true },
    ])
    bodies.mockClear()
    const fresh = await refresh()
    expect(fresh[2].body).toBe('updated')
    expect(fresh[3].isRetracted).toBe(true)
    expect(bodies).toHaveBeenCalledTimes(2)
    expect(fresh[2]).not.toHaveProperty('correctionArchiveId')
  })

  it('keeps the first large-room read, other windows and ambiguous pages on normal reconciliation', async () => {
    const history = Array.from({ length: 240 }, (_, i) => message('room', i) as StoredRoomMessage)
    await save('room', history)
    const rows = history.slice(-100)
    const probes = vi.spyOn(IDBIndex.prototype, 'getKey')
    await refreshCachedCorrections(rows, () => true, ROOM)
    await refreshCachedCorrections(rows, () => true)
    await refreshCachedCorrections(rows.slice(1), () => true, ROOM)
    for (const patch of [{ stanzaId: undefined }, { roomJid: 'elsewhere' }, { isEdited: true },
      { correctionStanzaIds: ['alias'] }, { isRetracted: true }]) {
      await refreshCachedCorrections([{ ...rows[0], ...patch }, ...rows.slice(1)], () => true, ROOM)
    }
    expect(probes).not.toHaveBeenCalled()
    await refreshCachedCorrections(rows, () => true, ROOM)
    expect(probes).toHaveBeenCalledTimes(2)
  })

  it('keeps the sparse index scoped and current through reactions, rekeying and deletion', async () => {
    const rows = (await seedLargeRoom()).slice(-100)
    const row = rows[0]
    const other = 'other@conference.example.test'
    await save('room', [{ ...row, roomJid: other, from: other + '/sender', isEdited: true }])
    const db = await openDB('fluux-message-cache')
    const count = (id: string) => db.countFromIndex('room-messages-canonical', 'roomCorrections', [ROOM, id])
    try {
      expect(await db.countFromIndex('room-messages-canonical', 'roomCorrections')).toBe(1)
      expect(await refreshCachedCorrections(rows, () => true, ROOM)).toBe(rows)
      await cache.updateMessage('room', ROOM, row.id, { correctionStanzaIds: ['alias'] })
      await cache.updateMessageReactions('room', ROOM, row.id, ROOM + '/other', ['👍'])
      expect(await count(row.stanzaId!)).toBe(1)
      await cache.updateMessage('room', ROOM, row.id, { stanzaId: undefined })
      expect(await count(row.stanzaId!)).toBe(0)
      expect(await count('')).toBe(1)
      await cache.updateMessage('room', ROOM, row.id, { stanzaId: 'new-archive' })
      expect(await count('')).toBe(0)
      expect(await count('new-archive')).toBe(1)
      await cache.deleteMessage('room', ROOM, row.id)
      expect(await count('new-archive')).toBe(0)
    } finally {
      db.close()
    }
  })

  it('falls back for an unrelated correction inside a scattered range without applying it', async () => {
    const history = await seedLargeRoom()
    const rows = [history[0], ...history.slice(-99)]
    await save('room', [{ ...history[50], isEdited: true, body: 'unrelated' }])
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    expect(await refreshCachedCorrections(rows, () => true, ROOM)).toEqual(rows)
    expect(reads).toHaveBeenCalled()
  })

  it('preserves legacy tombstones and retries an aborted probe without publishing stale rows', async () => {
    const rows = (await seedLargeRoom()).slice(-100)
    await cache.updateMessage('room', ROOM, rows[5].id, { stanzaId: undefined, isRetracted: true })
    const db = await openDB('fluux-message-cache')
    expect(await db.countFromIndex('room-messages-canonical', 'roomCorrections', [ROOM, ''])).toBe(1)
    db.close()
    const refresh = () => refreshCachedCorrections(rows, () => true, ROOM)
    expect((await refresh())[5].isRetracted).toBe(true)
    const getKey = IDBIndex.prototype.getKey
    const probes = vi.spyOn(IDBIndex.prototype, 'getKey').mockImplementationOnce(function (this: IDBIndex, key) {
      const request = getKey.call(this, key)
      this.objectStore.transaction.abort()
      return request
    })
    expect((await refresh())[5].isRetracted).toBe(true)
    expect(probes).toHaveBeenCalled()
    let current = true
    probes.mockImplementationOnce(function (this: IDBIndex, key) {
      current = false
      return getKey.call(this, key)
    })
    expect(await refreshCachedCorrections(rows, () => current, ROOM)).toEqual([])
  })

  it.each([100, 150])('reads one bounded range of %i archive entries and batches secondary checks', async span => {
    const history = await seedLargeRoom()
    const rows = [history[history.length - span], ...history.slice(-99)]
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    const result = await reconcile('room', rows)
    expect(result.map(r => r.id)).toEqual(rows.map(r => r.id))
    expect(reads).toHaveBeenCalledWith(expect.any(IDBKeyRange), 150)
    expect(reads).toHaveBeenCalledWith(ROOM, 17)
    expect(reads).toHaveBeenCalledTimes(2)
    expect(probes).toHaveBeenCalledWith(expect.any(IDBKeyRange), 151)
    expect(probes).toHaveBeenCalledTimes(1)
    vi.restoreAllMocks()

    await save('room', [
      { ...rows[2], isEdited: true, body: 'corrected', correctionTimestamp: 1800000000000 },
      { ...rows[3], body: '', isRetracted: true },
    ])
    const fresh = await refreshCachedCorrections(rows, () => true)
    expect(fresh[2].body).toBe('corrected')
    expect(fresh[3].isRetracted).toBe(true)
  })

  it('matches exact resolution for outside copies, aliases and conflicting occupants', async () => {
    const rows = (await seedLargeRoom()).slice(-100)
    // Write separate copies directly so write-side merging cannot hide a missed lookup.
    const db = await openDB('fluux-message-cache')
    try {
      const tx = db.transaction('room-messages-canonical', 'readwrite')
      const stored: cache.StoredRoomMessage[] = await tx.store.index('roomJid').getAll(ROOM)
      const pick = (i: number) => stored.find(row => row.id === rows[i].id)!
      const tombstone = { body: '', isRetracted: true, retractedAt: 1800000000000 }
      for (const i of [0, 1]) {
        const original = pick(i)
        if (i === 1) await tx.store.delete(original.cacheKey)
        await tx.store.put({
          ...original, ...tombstone, cacheKey: 'legacy-' + i, stanzaId: undefined, timestamp: 1, uncoveredRoom: ROOM,
          ids: ['different-client-id'],
          occupantId: undefined, identityKeys: original.identityKeys.slice(1),
        })
      }
      await tx.store.put({ ...pick(2), ...tombstone, cacheKey: 'other-occupant', occupantId: 'other' })
      await tx.store.put({ ...pick(3), ...tombstone, cacheKey: 'other-author', from: ROOM + '/other', occupantId: undefined })
      await tx.store.put({
        ...pick(4), ...tombstone, cacheKey: 'alias',
        identityKeys: [...pick(4).identityKeys, pick(5).identityKeys[0]],
      })
      await tx.done
    } finally {
      db.close()
    }

    const result = await reconcile('room', rows)
    const exact = []
    for (const row of rows) exact.push(...await reconcile('room', [row]))
    expect(result).toEqual(exact)
    expect(result.slice(0, 6).map(row => !!row.isRetracted)).toEqual([true, true, false, false, true, false])
  })

  it('leaves mixed, incomplete and unarchived pages on exact lookups in a known large room', async () => {
    const rows = (await seedLargeRoom()).slice(-100)
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    await reconcile('room', rows.slice(1))
    await reconcile('room', [{ ...rows[0], stanzaId: undefined }, ...rows.slice(1)])
    await reconcile('room', [{ ...rows[0], roomJid: 'other@example.org' }, ...rows.slice(1)])
    expect(probes).not.toHaveBeenCalled()
  })

  it('probes scattered archive IDs only once, without fetching an incomplete range', async () => {
    const history = await seedLargeRoom()
    const rows = [history[history.length - 151], ...history.slice(-99)]
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    for (let visit = 0; visit < 2; visit++) {
      expect((await reconcile('room', rows)).map(r => r.id)).toEqual(rows.map(r => r.id))
      expect(probes).toHaveBeenCalledExactlyOnceWith(expect.any(IDBKeyRange), 151)
      expect(reads).toHaveBeenCalledTimes(200)
      expect(reads.mock.calls.every(([key]) => typeof key === 'string')).toBe(true)
      reads.mockClear()
    }
  })

  async function addUnarchived(count: number) {
    await save('room', Array.from({ length: count }, (_, i) => ({
      ...message('room', 500 + i), stanzaId: undefined,
    })))
  }

  it('uses the complete set at the limit and resumes secondary checks on overflow', async () => {
    const rows = (await seedLargeRoom()).slice(-100)
    await addUnarchived(16)
    const keys = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    await reconcile('room', rows)
    expect(keys).toHaveBeenCalledTimes(1)
    await addUnarchived(17)
    keys.mockClear()
    await reconcile('room', rows)
    expect(keys.mock.calls.filter(([, count]) => count === 2)).toHaveLength(100)
  })

  it('tracks archive assignment, revocation, reactions and deletion without exposing the marker', async () => {
    const row = { ...message('room', 1) as StoredRoomMessage, stanzaId: undefined }
    await save('room', [row])
    const db = await openDB('fluux-message-cache')
    const count = () => db.countFromIndex('room-messages-canonical', 'uncoveredRoom', ROOM)
    try {
      expect(await count()).toBe(1)
      expect(await cache.getMessage('room', ROOM, row.id)).not.toHaveProperty('uncoveredRoom')
      await cache.updateMessage('room', ROOM, row.id, { stanzaId: 'assigned' })
      expect(await count()).toBe(0)
      await cache.updateMessage('room', ROOM, row.id, { stanzaId: undefined })
      expect(await count()).toBe(1)
      expect(await cache.updateMessageReactions('room', ROOM, row.id, 'bob', ['👍'])).toBe(true)
      expect(await count()).toBe(1)
      await cache.deleteConversationMessages('room', ROOM)
      expect(await count()).toBe(0)
    } finally { db.close() }
  })

  it('retries from a fresh snapshot when the sparse read aborts', async () => {
    const rows = (await seedLargeRoom()).slice(-100)
    await save('room', [{ ...rows[2], body: '', isRetracted: true }])
    const original = IDBIndex.prototype.getAll
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, ...args) {
      const request = original.apply(this, args)
      if (this.name === 'uncoveredRoom') this.objectStore.transaction.abort()
      return request
    })
    expect((await reconcile('room', rows))[2].isRetracted).toBe(true)
    expect(reads).toHaveBeenCalledWith(ROOM, 17)
    expect(reads.mock.calls.filter(([key]) => typeof key === 'string' && key !== ROOM)).toHaveLength(200)
  })

  it('restarts with exact lookups if the second batch aborts, including earlier edits', async () => {
    const rows = (await seedLargeRoom()).slice(-100)
    await save('room', [rows[1], rows[95]].map(row => ({ ...row, body: '', isRetracted: true })))
    await addUnarchived(17)
    let secondary = 0
    const original = IDBIndex.prototype.getAllKeys
    vi.spyOn(IDBIndex.prototype, 'getAllKeys').mockImplementation(function (this: IDBIndex, ...args) {
      const request = original.apply(this, args)
      if (args[1] === 2 && ++secondary === 65) this.objectStore.transaction.abort()
      return request
    })
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    const result = await reconcile('room', rows)
    expect(secondary).toBeGreaterThanOrEqual(65)
    expect(reads.mock.calls.filter(([key]) => typeof key === 'string' && key !== ROOM)).toHaveLength(200)
    expect(result[1].isRetracted).toBe(true)
    expect(result[95].isRetracted).toBe(true)
  })
})

describe('adaptive chat archive reconciliation', () => {
  const account = 'me@example.test'
  const page = (count = 100): StoredMessage[] => Array.from({ length: count }, (_, i) => ({
    ...(message('chat', i) as StoredMessage), ownArchiveId: 'id-' + (1000 + i), ownArchiveBy: account,
  }))
  beforeEach(() => { setStorageScopeJid(account) })

  it('reads a complete interval once at the limit and sees subsequent retractions', async () => {
    const history = page(150)
    await save('chat', history)
    const rows = [history[0], ...history.slice(-99)]
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    const result = await reconcile('chat', rows)
    expect(result.map(r => r.id)).toEqual(rows.map(r => r.id))
    expect(probes).toHaveBeenCalledExactlyOnceWith(expect.any(IDBKeyRange), 151)
    const range = probes.mock.calls[0][0] as IDBKeyRange
    expect(range.lower).toEqual([rows[0].conversationId, rows[0].ownArchiveId])
    expect(range.upper).toEqual([rows[99].conversationId, rows[99].ownArchiveId])
    expect(reads).toHaveBeenCalledWith(range, 150)
    expect(reads).toHaveBeenCalledTimes(2) // archive interval + pending signals
    await save('chat', [{ ...rows[0], body: '', isRetracted: true }])
    expect((await reconcile('chat', rows))[0]).toMatchObject({ isRetracted: true, body: '' })
  })
  it('probes overflow once per conversation and database and never reads a partial range', async () => {
    const history = page(151)
    await save('chat', history)
    const rows = [history[0], ...history.slice(-99)]
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll')
    for (let visit = 0; visit < 2; visit++) {
      expect((await reconcile('chat', rows)).map(r => r.id)).toEqual(rows.map(r => r.id))
      expect(probes).toHaveBeenCalledTimes(1)
      expect(reads).toHaveBeenCalledTimes(101)
      expect(reads.mock.calls.every(([key]) => Array.isArray(key))).toBe(true)
      reads.mockClear()
    }
    await reconcile('chat', rows.map(row => ({ ...row, conversationId: 'other@example.test' })))
    expect(probes).toHaveBeenCalledTimes(2)
    setStorageScopeJid('second@example.test')
    await reconcile('chat', rows.map(row => ({ ...row, ownArchiveBy: 'second@example.test' })))
    expect(probes).toHaveBeenCalledTimes(3)
  })

  it('keeps partial, mixed, unverified and unscoped pages on exact reads', async () => {
    const rows = page()
    await save('chat', rows)
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    await reconcile('chat', rows.slice(1))
    await reconcile('chat', page(101))
    for (const change of [{ conversationId: 'other@example.test' }, { ownArchiveId: undefined },
      { ownArchiveBy: undefined }, { ownArchiveBy: 'other@example.test' }]) {
      await reconcile('chat', [{ ...rows[0], ...change }, ...rows.slice(1)])
    }
    setStorageScopeJid(null)
    await reconcile('chat', rows)
    expect(probes).not.toHaveBeenCalled()
  })

  it('matches exact reconciliation for encryption recovery, conflicting copies and legacy aliases', async () => {
    const rows = page()
    const held = rows.map(row => ({ ...row }))
    rows[0].encryptedPayload = 'sealed'
    rows[0].body = ''
    held[1].encryptedPayload = 'late replay'
    held[1].body = ''
    rows[2].body = ''
    rows[2].unsupportedEncryption = { namespace: 'test', name: 'unsupported' }
    Object.assign(held[2], rows[2])
    Object.assign(held[3], { ownArchiveBy: 'foreign@example.test', isRetracted: true, body: '' })
    Object.assign(held[4], { from: 'another@example.test', isRetracted: true, body: '' })
    Object.assign(held[5], { ownArchiveId: undefined, ownArchiveBy: undefined, isRetracted: true, body: '' })
    await save('chat', [...held, { ...held[6], ownArchiveBy: 'foreign@example.test', isRetracted: true, body: '' }])
    const exact = [...await reconcile('chat', rows.slice(0, 50)), ...await reconcile('chat', rows.slice(50))]
    const probes = vi.spyOn(IDBIndex.prototype, 'getAllKeys')
    const result = await reconcile('chat', rows)
    expect(probes).toHaveBeenCalledTimes(1)
    expect(result).toEqual(exact)
    for (const row of result.slice(0, 2)) {
      expect(row.body).toBe('original')
      expect(row.encryptedPayload).toBeUndefined()
    }
    expect(result[2].unsupportedEncryption).toEqual(rows[2].unsupportedEncryption)
    expect(result.slice(3, 7).map(row => !!row.isRetracted)).toEqual([false, false, true, false])
  })

  it('applies pending reactions and a fresh edit while leaving unrelated link previews intact', async () => {
    const rows = page()
    const target = rows[0]
    rows[2].linkPreview = { title: 'Preview', url: 'https://example.test/' }
    await cache.rememberArchiveSignal({
      conversationId: target.conversationId, archiveId: 'signal', id: 'signal', from: target.from,
      timestamp: +target.timestamp + 1000, stanza: '<message/>',
      effect: { type: 'reactions', targetId: target.id, emojis: ['👍'] },
    })
    await save('chat', [{ ...rows[1], isEdited: true, body: 'edited' }, ...rows.slice(2)])
    const result = await reconcile('chat', rows)
    expect(result[0].reactions).toEqual({ '👍': [target.from] })
    expect(result[1].body).toBe('edited')
    expect(result[2].linkPreview).toEqual(rows[2].linkPreview)
    const refreshed = await refreshCachedCorrections(rows, () => true)
    expect(refreshed[1].body).toBe('edited')
    expect(refreshed[2]).toBe(rows[2])
  })

  it('discards an interrupted refresh and reads the latest preview on re-entry', async () => {
    const rows = page()
    await save('chat', rows)
    const { conversationId, id, from } = rows[99]
    let current = true
    const probe = IDBIndex.prototype.getAllKeys
    vi.spyOn(IDBIndex.prototype, 'getAllKeys').mockImplementationOnce(function (this: IDBIndex, ...args) {
      current = false
      return probe.apply(this, args)
    })
    expect(await refreshCachedCorrections(rows, () => current)).toEqual([])
    const linkPreview = { title: 'New preview', url: 'https://example.test/' }
    await cache.updateMessage('chat', conversationId, id, { linkPreview }, from)
    const latest = await cache.getMessages('chat', conversationId, { limit: 100, latest: true })
    const refreshed = await refreshCachedCorrections(latest, () => true)
    expect(refreshed[99].linkPreview).toEqual(linkPreview)
  })

  it.each(['ownArchive', 'pendingConversation'])('restarts with exact reads after %s aborts', async index => {
    const rows = page()
    await save('chat', rows.map(row => ({ ...row, isRetracted: true, body: '' })))
    const original = IDBIndex.prototype.getAll
    let aborted = false
    const reads = vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementation(function (this: IDBIndex, ...args) {
      const request = original.apply(this, args)
      if (!aborted && this.name === index) {
        aborted = true
        this.objectStore.transaction.abort()
      }
      return request
    })
    const result = await reconcile('chat', rows)
    expect(aborted).toBe(true)
    expect(reads.mock.calls.filter(([key]) => Array.isArray(key) && typeof key[1] === 'string')).toHaveLength(100)
    expect(result.every(row => row.isRetracted && !row.body)).toBe(true)
  })
})
