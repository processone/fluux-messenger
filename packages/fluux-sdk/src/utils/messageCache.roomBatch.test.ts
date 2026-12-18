import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RoomMessage } from '../core/types'
import * as cache from './messageCache'
import { _clearRetractedIdentitiesForTesting, noteRetractedIdentity, roomRetractionAliases } from './retractedIdentities'
import { setStorageScopeJid } from './storageScope'

const room = 'room@conference.example.com'
const account = 'reader@example.com'

function row(id: string, roomJid = room): RoomMessage {
  return {
    id, roomJid, originId: undefined, stanzaId: undefined, occupantId: undefined,
    type: 'groupchat', from: roomJid + '/Peer', nick: 'Peer',
    body: id, timestamp: new Date(1000), isOutgoing: false,
  }
}

const save = (message: RoomMessage) => cache.saveMessageWithResult('room', message)
const count = () => cache.getMessageCount('room', room)

beforeEach(async () => {
  cache._resetDBForTesting()
  globalThis.indexedDB = new IDBFactory()
  setStorageScopeJid(account)
  await count()
})

afterEach(() => {
  vi.restoreAllMocks()
  _clearRetractedIdentitiesForTesting()
  cache._resetDBForTesting()
  setStorageScopeJid(null)
})

it('commits a synchronous burst in bounded transactions, including its tail', async () => {
  const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction')
  const results = await Promise.all(Array.from({ length: 101 }, (_, i) => save(row(String(i)))))
  expect(results.every(Boolean)).toBe(true)
  expect(transactions.mock.calls.filter(([, mode]) => mode === 'readwrite')).toHaveLength(3)
  expect(await count()).toBe(101)
})

it('preserves order across reads and merges reflections without collapsing distinct archive ids', async () => {
  const a = row('a')
  const first = save(a)
  const reflection = save({ ...a, stanzaId: 'one' })
  const snapshot = count()
  const other = save({ ...a, stanzaId: 'two' })
  expect(await Promise.all([first, reflection, snapshot, other])).toEqual([true, true, 1, true])
  expect(await count()).toBe(2)
})

it('keeps rooms and accounts separate', async () => {
  const first = save(row('a'))
  const other = save(row('b', 'other@conference.example.com'))
  setStorageScopeJid('other@example.com')
  const last = save(row('c'))
  expect(await Promise.all([first, other, last])).toEqual([true, true, true])
  expect(await count()).toBe(1)
  expect(await cache.getMessage('room', room, 'c')).toBeTruthy()
  setStorageScopeJid(account)
  expect(await count()).toBe(1)
  expect(await cache.getMessage('room', room, 'a')).toBeTruthy()
})

it('rolls back earlier puts and reports failure to every caller if a later put throws', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value) {
    if (value.id === 'bad') throw new Error('injected failure')
    return put.call(this, value)
  })
  expect(await Promise.all([save(row('a')), save(row('bad'))])).toEqual([false, false])
  expect(await count()).toBe(0)
  expect(await save(row('retry'))).toBe(true)
})

it('seals a batch at the microtask boundary even with an outstanding write', async () => {
  const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction')
  const first = save(row('a'))
  await Promise.resolve()
  const second = save(row('b'))
  expect(await Promise.all([first, second])).toEqual([true, true])
  expect(transactions.mock.calls.filter(([, mode]) => mode === 'readwrite')).toHaveLength(2)
})

it('does not acknowledge successful requests when IndexedDB aborts before commit', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value) {
    const request = put.call(this, value)
    if (value.id === 'b') request.addEventListener('success', () => this.transaction.abort())
    return request
  })
  expect(await Promise.all([save(row('a')), save(row('b'))])).toEqual([false, false])
  expect(await count()).toBe(0)
})

it('issues all independent identity and primary key probes before the first result', async () => {
  const probes = vi.spyOn(IDBIndex.prototype, 'getKey')
  const primary = vi.spyOn(IDBObjectStore.prototype, 'getKey')
  const rows = ['a', 'b', 'c'].map(id => ({ ...row(id), stanzaId: 'sid-' + id }))
  const writes = rows.map(save)
  await Promise.resolve()
  const pending = [...probes.mock.results, ...primary.mock.results].map(result => result.value.readyState)
  expect(await Promise.all(writes)).toEqual([true, true, true])
  expect(pending).toEqual(Array(9).fill('pending'))
  expect(await count()).toBe(3)
})

it('merges a cached optimistic row by origin ID alongside an independent arrival', async () => {
  const local = { ...row('local'), originId: 'origin' }
  await save(local)
  const reflection = { ...local, id: 'reflected', stanzaId: 'archive' }
  expect(await Promise.all([save(row('new')), save(reflection)])).toEqual([true, true])
  expect(await count()).toBe(2)
  for (const id of ['local', 'reflected']) {
    expect(await cache.getMessage('room', room, id)).toMatchObject({ stanzaId: 'archive' })
  }
})

it('fails the whole transaction on a probe error and allows a later retry', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const probe = vi.spyOn(IDBIndex.prototype, 'getKey').mockImplementationOnce(() => {
    throw new Error('injected probe failure')
  })
  expect(await Promise.all([save(row('one')), save(row('two'))])).toEqual([false, false])
  expect(await count()).toBe(0)
  probe.mockRestore()
  expect(await Promise.all([save(row('one')), save(row('two'))])).toEqual([true, true])
  expect(await count()).toBe(2)
})

it('scrubs an already retracted message on the fresh insert path', async () => {
  const deleted = { ...row('deleted'), stanzaId: 'gone', receivedAt: new Date(1000) }
  noteRetractedIdentity({ kind: 'room', entityId: room, accountScope: account },
    roomRetractionAliases(deleted), deleted, 1500)
  const puts = vi.spyOn(IDBObjectStore.prototype, 'put')
  expect(await Promise.all([save(deleted), save(row('kept'))])).toEqual([true, true])
  expect(puts.mock.calls.filter(([value]) => value.roomJid === room).map(([value]) => value.body)).toEqual(['', 'kept'])
  expect(await cache.getMessage('room', room, 'deleted')).toMatchObject({ isRetracted: true, body: '' })
})

it('aborts outstanding probes without committing or retrying as a miss', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const getKey = IDBIndex.prototype.getKey
  vi.spyOn(IDBIndex.prototype, 'getKey').mockImplementationOnce(function (this: IDBIndex, key) {
    const request = getKey.call(this, key)
    request.addEventListener('success', () => this.objectStore.transaction.abort())
    return request
  })
  const puts = vi.spyOn(IDBObjectStore.prototype, 'put')
  expect(await Promise.all([save(row('a')), save(row('b'))])).toEqual([false, false])
  expect(puts).not.toHaveBeenCalled()
  expect(await count()).toBe(0)
})
