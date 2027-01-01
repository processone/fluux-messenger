import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { xml } from '@xmpp/client'
import { SmPersistence, type SmPersistenceDeps } from './smPersistence'
import type { StorageAdapter, SessionState } from '../types'
import { sessionStorageAdapter } from '../../utils/sessionStorageAdapter'
import { ACCOUNT_STORAGE_WAIT_MS, AccountStorageWrites } from './accountStorageWrites'

/** Create a mock StorageAdapter for testing. */
function createMockStorage() {
  const store = new Map<string, SessionState>()
  return {
    store,
    adapter: {
      getSessionState: vi.fn(async (jid: string) => store.get(jid) ?? null),
      setSessionState: vi.fn(async (jid: string, state: SessionState) => { store.set(jid, state) }),
      clearSessionState: vi.fn(async (jid: string) => { store.delete(jid) }),
      getCredentials: vi.fn(async () => null),
      setCredentials: vi.fn(async () => {}),
      clearCredentials: vi.fn(async () => {}),
    } satisfies StorageAdapter,
  }
}

function createDeps(overrides?: Partial<SmPersistenceDeps>): SmPersistenceDeps {
  return {
    storageAdapter: undefined,
    getJoinedRooms: () => [],
    console: { addEvent: vi.fn() },
    ...overrides,
  }
}

describe('SmPersistence', () => {
  let mockStorage: ReturnType<typeof createMockStorage>

  beforeEach(() => {
    mockStorage = createMockStorage()
  })

  describe('cache operations', () => {
    it('should start with null cache', () => {
      const sm = new SmPersistence(createDeps())
      expect(sm.getCache()).toBeNull()
    })

    it('should update and read cache', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('sm-123', 42, 7)
      const cache = sm.getCache()
      expect(cache).toMatchObject({ id: 'sm-123', inbound: 42, outbound: 7 })
      expect(cache!.timestamp).toEqual(expect.any(Number))
    })

    it('should clear cache', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('sm-123', 42, 7)
      sm.clearCache()
      expect(sm.getCache()).toBeNull()
    })

    it('should return null from getCache when cache is stale (> SM timeout)', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('sm-123', 42, 7)

      vi.useFakeTimers()
      vi.advanceTimersByTime(11 * 60 * 1000)

      expect(sm.getCache()).toBeNull()

      vi.useRealTimers()
    })

    it('should return cache from getCache when within SM timeout', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('sm-123', 42, 7)

      vi.useFakeTimers()
      vi.advanceTimersByTime(5 * 60 * 1000) // 5 minutes — within timeout

      expect(sm.getCache()).toMatchObject({ id: 'sm-123', inbound: 42, outbound: 7 })

      vi.useRealTimers()
    })
  })

  describe('getState', () => {
    it('should return live state from xmpp client when available', () => {
      const sm = new SmPersistence(createDeps())
      const xmpp = { streamManagement: { id: 'live-id', inbound: 10, outbound: 4, outbound_q: [] } }

      const result = sm.getState(xmpp)
      expect(result).toMatchObject({ id: 'live-id', inbound: 10, outbound: 4 })
      expect(result!.timestamp).toEqual(expect.any(Number))
    })

    it('should fold pending outbound_q items into outbound count', () => {
      const sm = new SmPersistence(createDeps())
      const xmpp = {
        streamManagement: {
          id: 'live-id',
          inbound: 10,
          outbound: 4,
          // 3 stanzas sent but not yet acked by server
          outbound_q: [{ stanza: {} }, { stanza: {} }, { stanza: {} }],
        },
      }

      // Server will report h = 7 (= 4 acked + 3 pending) on resume; we must hydrate
      // sm.outbound to 7 so ackQueue's loop runs 0 iterations against the empty
      // fresh-client queue.
      expect(sm.getState(xmpp)).toMatchObject({ outbound: 7 })
    })

    it('should update cache from live state', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('old-id', 5, 2)

      const xmpp = { streamManagement: { id: 'live-id', inbound: 10, outbound: 4, outbound_q: [] } }
      sm.getState(xmpp)

      expect(sm.getCache()).toMatchObject({ id: 'live-id', inbound: 10, outbound: 4 })
    })

    it('should fall back to cache when xmpp is null', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('cached-id', 7, 2)

      expect(sm.getState(null)).toMatchObject({ id: 'cached-id', inbound: 7, outbound: 2 })
    })

    it('should fall back to cache when SM has no id', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('cached-id', 3, 1)

      const xmpp = { streamManagement: { id: '', inbound: 0, outbound: 0, outbound_q: [] } }
      expect(sm.getState(xmpp)).toMatchObject({ id: 'cached-id', inbound: 3, outbound: 1 })
    })

    it('should return null when no cache and no live state', () => {
      const sm = new SmPersistence(createDeps())
      expect(sm.getState(null)).toBeNull()
    })

    it('should return null when cache is stale (> SM timeout)', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('old-id', 5, 1)

      // Simulate time passing beyond SM timeout (10 minutes)
      vi.useFakeTimers()
      vi.advanceTimersByTime(11 * 60 * 1000)

      expect(sm.getState(null)).toBeNull()

      vi.useRealTimers()
    })

    it('should return live state even when cache is stale', () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('old-id', 5, 1)

      // Advance past SM timeout
      vi.useFakeTimers()
      vi.advanceTimersByTime(11 * 60 * 1000)

      // Live client state should always be returned (it refreshes the cache)
      const xmpp = { streamManagement: { id: 'live-id', inbound: 20, outbound: 8, outbound_q: [] } }
      const result = sm.getState(xmpp)
      expect(result).toMatchObject({ id: 'live-id', inbound: 20, outbound: 8 })

      vi.useRealTimers()
    })
  })

  describe('persist', () => {
    it.each(['logout', 'switch back'] as const)('does not publish an older save after %s', async action => {
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      const jid = 'morgan@alpha.test'
      let release!: (saved: SessionState | null) => void
      mockStorage.adapter.getSessionState.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      sm.updateCache('alpha-before-loss', 14, 8)
      const oldSave = sm.persist(jid, 'web')

      if (action === 'logout') {
        sm.clearCache()
        await sm.clear(jid)
      } else {
        sm.retireAccount(jid)
        sm.updateCache('beta-online', 5, 3)
        await sm.persist('jamie@beta.test', 'web')
        sm.retireAccount('jamie@beta.test')
        sm.updateCache('alpha-new-sign-in', 4, 2)
        await sm.persist(jid, 'web')
      }
      release(null)
      await oldSave

      if (action === 'logout') expect(mockStorage.store.has(jid)).toBe(false)
      else expect(mockStorage.store.get(jid)).toMatchObject({ smId: 'alpha-new-sign-in', smInbound: 4, smOutbound: 2 })
    })

    it('clears storage after an already dispatched write', async () => {
      const jid = 'morgan@alpha.test'
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      mockStorage.adapter.setSessionState.mockImplementationOnce(async (owner, state) => {
        await held
        mockStorage.store.set(owner, state)
      })
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter, getJoinedRooms: () => [
        { jid: 'planning@conference.alpha.test', nickname: 'Morgan' },
      ] }))
      sm.updateCache('alpha-during-logout', 18, 12)
      const saving = sm.persist(jid, 'web')
      sm.clearCache()
      const clearing = sm.clear(jid)
      release()
      await Promise.all([saving, clearing])

      expect(mockStorage.store.has(jid)).toBe(false)
    })

    it('saves the original stream when the account changes during an adapter read', async () => {
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      const previous = 'morgan@alpha.test'
      const next = 'jamie@beta.test'
      let release!: (saved: SessionState | null) => void
      mockStorage.adapter.getSessionState.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      const stream = (jid: string, id: string, inbound: number, outbound: number) => ({
        jid: { toString: () => jid }, streamManagement: { id, inbound, outbound, outbound_q: [] },
      })
      sm.getState(stream(`${previous}/web`, 'alpha-sm-72', 24, 12))
      const pending = sm.persist(previous, 'web')
      sm.retireAccount(previous)
      sm.getState(stream(`${next}/web`, 'beta-sm-13', 7, 4))
      await sm.persist(next, 'web')
      release(null)
      await pending

      expect(mockStorage.store.get(previous)).toMatchObject({ smId: 'alpha-sm-72', boundJid: `${previous}/web`, smInbound: 24, smOutbound: 12 })
      expect(mockStorage.store.get(next)).toMatchObject({ smId: 'beta-sm-13', boundJid: `${next}/web`, smInbound: 7, smOutbound: 4 })
    })

    it('should persist SM state and joined rooms to storage', async () => {
      const rooms = [{ jid: 'room@conf.example.com', nickname: 'me' }]
      const sm = new SmPersistence(createDeps({
        storageAdapter: mockStorage.adapter,
        getJoinedRooms: () => rooms,
      }))
      sm.updateCache('sm-abc', 15, 8)

      await sm.persist('user@example.com', 'res1')

      expect(mockStorage.adapter.setSessionState).toHaveBeenCalledWith('user@example.com', {
        smId: 'sm-abc',
        smInbound: 15,
        smOutbound: 8,
        smWindowMs: 600_000,
        smInterruptedAt: undefined,
        resource: 'res1',
        timestamp: expect.any(Number),
        joinedRooms: rooms,
      })
    })

    it('should no-op when no storage adapter', async () => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('sm-abc', 15, 8)
      await sm.persist('user@example.com', 'res1')
      // No error thrown
    })

    it('should no-op when no cache', async () => {
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      await sm.persist('user@example.com', 'res1')
      expect(mockStorage.adapter.setSessionState).not.toHaveBeenCalled()
    })

    it('should swallow storage errors', async () => {
      mockStorage.adapter.setSessionState.mockRejectedValue(new Error('quota exceeded'))
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      sm.updateCache('sm-abc', 15, 8)

      await expect(sm.persist('user@example.com', 'res1')).resolves.toBeUndefined()
    })

    it('should preserve existing rooms when current joinedRooms is empty', async () => {
      const existingRooms = [
        { jid: 'room1@conf.example.com', nickname: 'me' },
        { jid: 'room2@conf.example.com', nickname: 'me' },
      ]
      // Pre-populate storage with rooms from a previous session
      mockStorage.store.set('user@example.com', {
        smId: 'old-sm',
        smInbound: 10,
        smOutbound: 5,
        resource: 'res1',
        timestamp: Date.now() - 5000,
        joinedRooms: existingRooms,
      })

      // Current store returns no rooms (e.g. SM enabled before rooms joined)
      const sm = new SmPersistence(createDeps({
        storageAdapter: mockStorage.adapter,
        getJoinedRooms: () => [],
      }))
      sm.updateCache('new-sm', 0, 0)

      await sm.persist('user@example.com', 'res1')

      // Should update SM state but preserve the existing rooms
      expect(mockStorage.adapter.setSessionState).toHaveBeenCalledWith('user@example.com', {
        smId: 'new-sm',
        smInbound: 0,
        smOutbound: 0,
        smWindowMs: 600_000,
        smInterruptedAt: undefined,
        resource: 'res1',
        timestamp: expect.any(Number),
        joinedRooms: existingRooms,
      })
    })

    it.each(['profile write', 'session read'] as const)('keeps saved rejoin rooms during a stalled %s', async stalled => {
      vi.useFakeTimers()
      const writes = new AccountStorageWrites()
      const jid = 'morgan@alpha.test'
      const rooms = [{ jid: 'planning@conference.alpha.test', nickname: 'Morgan' }]
      const stored: SessionState = { smId: 'after-pagehide', smInbound: 12, smOutbound: 8,
        resource: 'web', timestamp: Date.now(), joinedRooms: rooms }
      mockStorage.store.set(jid, stored)
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      const unrelated = stalled === 'profile write' ? writes.enqueue(jid, 'profile', () => held) : undefined
      if (!unrelated) mockStorage.adapter.getSessionState.mockImplementationOnce(async () => { await held; return stored })
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }), writes)
      sm.updateCache('fresh-sign-in', 5, 2)
      try {
        const saving = sm.persist(jid, 'web')
        await vi.advanceTimersByTimeAsync(ACCOUNT_STORAGE_WAIT_MS)
        await saving
        expect(mockStorage.store.get(jid)).toMatchObject({
          smId: stalled === 'profile write' ? 'fresh-sign-in' : 'after-pagehide', joinedRooms: rooms,
        })
      } finally {
        release()
        await unrelated
        vi.useRealTimers()
      }
    })

    it('should overwrite rooms when current joinedRooms is non-empty', async () => {
      const existingRooms = [
        { jid: 'room1@conf.example.com', nickname: 'me' },
        { jid: 'room2@conf.example.com', nickname: 'me' },
      ]
      mockStorage.store.set('user@example.com', {
        smId: 'old-sm',
        smInbound: 10,
        smOutbound: 5,
        resource: 'res1',
        timestamp: Date.now() - 5000,
        joinedRooms: existingRooms,
      })

      const currentRooms = [{ jid: 'room3@conf.example.com', nickname: 'me' }]
      const sm = new SmPersistence(createDeps({
        storageAdapter: mockStorage.adapter,
        getJoinedRooms: () => currentRooms,
      }))
      sm.updateCache('new-sm', 0, 0)

      await sm.persist('user@example.com', 'res1')

      // Should use current rooms, not preserved ones
      expect(mockStorage.adapter.setSessionState).toHaveBeenCalledWith('user@example.com', expect.objectContaining({
        joinedRooms: currentRooms,
      }))
    })

    it('should save empty rooms when no existing state in storage', async () => {
      // No pre-existing state in storage
      const sm = new SmPersistence(createDeps({
        storageAdapter: mockStorage.adapter,
        getJoinedRooms: () => [],
      }))
      sm.updateCache('new-sm', 0, 0)

      await sm.persist('user@example.com', 'res1')

      expect(mockStorage.adapter.setSessionState).toHaveBeenCalledWith('user@example.com', expect.objectContaining({
        joinedRooms: [],
      }))
    })
  })

  describe('persistNow', () => {
    const sessionKey = 'fluux:session:user@example.com'

    afterEach(() => {
      sessionStorage.removeItem(sessionKey)
    })

    it('should write to sessionStorage synchronously', () => {
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      sm.updateCache('sm-sync', 20, 11)

      sm.persistNow('user@example.com', 'res1')

      const stored = sessionStorage.getItem(sessionKey)
      expect(stored).toBeTruthy()
      const parsed = JSON.parse(stored!)
      expect(parsed.smId).toBe('sm-sync')
      expect(parsed.smInbound).toBe(20)
      expect(parsed.smOutbound).toBe(11)
      expect(parsed.resource).toBe('res1')
      expect(parsed.timestamp).toEqual(expect.any(Number))
    })

    it('keeps the synchronous checkpoint ahead of a dispatched async save', async () => {
      const jid = 'user@example.com'
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      const sm = new SmPersistence(createDeps({
        storageAdapter: {
          ...sessionStorageAdapter,
          setSessionState: async (account, state) => {
            await held
            await sessionStorageAdapter.setSessionState(account, state)
          },
        },
        getJoinedRooms: () => [{ jid: 'planning@conference.example.com', nickname: 'Morgan' }],
      }))
      sm.updateCache('web-session', 20, 11)
      const saving = sm.persist(jid, 'web')
      sm.updateCache('web-session', 21, 12)
      sm.persistNow(jid, 'web')
      const immediate = await sessionStorageAdapter.getSessionState(jid)
      release()
      await saving
      const final = await sm.load(jid)

      expect(immediate).toMatchObject({ smInbound: 21, smOutbound: 12 })
      expect(final.smState).toMatchObject({ inbound: 21, outbound: 12 })
    })

    it('should no-op when no cache', () => {
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))

      sm.persistNow('user@example.com', 'res1')

      expect(sessionStorage.getItem(sessionKey)).toBeNull()
    })
  })

  describe('messages the server did not confirm', () => {
    const JID = 'user@example.com'
    const KEY = `fluux:session-unconfirmed:${JID}`
    const chat = (id: string, text = 'private words') => ({
      stanza: xml('message', { to: 'bob@example.com', type: 'chat', id },
        xml('body', {}, text),
        xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id })),
      stamp: '2026-11-22T10:00:00.000Z',
    })
    const client = (id: string, outbound: number, outbound_q: unknown[]) =>
      ({ streamManagement: { id, inbound: 0, outbound, outbound_q } })
    const tracking = (id: string, outbound: number, outbound_q: unknown[]) =>
      ({ streamManagement: { ...client(id, outbound, outbound_q).streamManagement, enabled: true } })
    const taken = (sm: SmPersistence) => sm.takeUnconfirmed(JID).map(message => message.id)
    /** A page that saved `items` as unacknowledged, then reloaded. */
    const reloaded = (acked: number, items: unknown[]) => {
      new SmPersistence(createDeps()).saveUnconfirmed(JID, client('session-1', acked, items))
      const sm = new SmPersistence(createDeps())
      sm.restoreUnconfirmed(JID)
      return sm
    }

    afterEach(() => sessionStorage.removeItem(KEY))

    it('saves the id, address and position of a message, and never its text', () => {
      new SmPersistence(createDeps()).saveUnconfirmed(JID, client('session-1', 4, [chat('m1')]))

      const stored = sessionStorage.getItem(KEY)!
      expect(JSON.parse(stored)).toEqual([{ id: 'm1', to: 'bob@example.com', session: 'session-1', sequence: 5 }])
      expect(stored).not.toContain('private words')
    })

    it('saves only conversation messages', () => {
      const request = { stanza: xml('iq', { type: 'get', id: 'q1' }) }
      const room = { stanza: xml('message', { to: 'room@conference.example.com', type: 'groupchat', id: 'r1' }, xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id: 'r1' })) }
      const typing = { stanza: xml('message', { to: 'bob@example.com', type: 'chat', id: 't1' }, xml('composing', { xmlns: 'http://jabber.org/protocol/chatstates' })) }
      new SmPersistence(createDeps()).saveUnconfirmed(JID, client('session-1', 0, [request, room, typing, chat('m1')]))

      expect(JSON.parse(sessionStorage.getItem(KEY)!)).toEqual([{ id: 'm1', to: 'bob@example.com', session: 'session-1', sequence: 4 }])
    })

    it('after a reload, reports only the messages past the count of the resumed session', () => {
      const sm = reloaded(4, [chat('received'), chat('lost')])

      sm.settleResumed('session-1', 5)

      const [record] = sm.takeUnconfirmed(JID)
      expect(record.id).toBe('lost')
      sm.settleUnconfirmed(JID, record, true)
      expect(sessionStorage.getItem(KEY)).toBeNull()
    })

    it('keeps a reported message until its mark is saved, so a second reload reports it again', () => {
      const first = reloaded(4, [chat('lost')])
      first.settleNewSession()
      expect(taken(first)).toEqual(['lost'])

      const second = new SmPersistence(createDeps())
      second.restoreUnconfirmed(JID)

      expect(taken(second)).toEqual(['lost'])
    })

    it('reports a message again on the next connection when its mark could not be saved', () => {
      const sm = reloaded(4, [chat('lost')])
      sm.settleNewSession()
      const [first] = sm.takeUnconfirmed(JID)

      sm.settleUnconfirmed(JID, first, false)

      const [second] = sm.takeUnconfirmed(JID)
      expect(second.id).toBe('lost')
      sm.settleUnconfirmed(JID, second, true)
      expect(taken(sm)).toEqual([])
      expect(sessionStorage.getItem(KEY)).toBeNull()
    })

    it('keeps the latest attempt of a retried message, so a count covering the first one does not clear it', () => {
      const sm = reloaded(4, [chat('retried'), chat('retried')])

      sm.settleResumed('session-1', 5)

      expect(taken(sm)).toEqual(['retried'])
    })

    it('reports nothing when the count covers the latest attempt of a retried message', () => {
      const sm = reloaded(4, [chat('retried'), chat('retried')])

      sm.settleResumed('session-1', 6)

      expect(taken(sm)).toEqual([])
    })

    it('replaces a known-lost record with the position of its retry', () => {
      const sm = reloaded(4, [chat('retried')])
      sm.settleNewSession()
      sm.beginRetry(JID, 'retried', 'bob@example.com')
      const stream = tracking('session-2', 0, [chat('retried')])
      sm.endRetry(JID, 'retried', true, stream)

      sm.saveUnconfirmed(JID, stream)

      expect(JSON.parse(sessionStorage.getItem(KEY)!)).toEqual([
        { id: 'retried', to: 'bob@example.com', session: 'session-2', sequence: 1 },
      ])
    })

    it('forgets a message once its Retry is in the stream', () => {
      const sm = reloaded(4, [chat('retried')])
      sm.settleNewSession()
      sm.beginRetry(JID, 'retried', 'bob@example.com')

      sm.endRetry(JID, 'retried', true, tracking('session-2', 0, [chat('retried')]))

      expect(taken(sm)).toEqual([])
      expect(sessionStorage.getItem(KEY)).toBeNull()
    })

    it('keeps the record when a Retry was written on a session without Stream Management', () => {
      const sm = reloaded(4, [chat('retried')])
      sm.settleNewSession()
      sm.beginRetry(JID, 'retried', 'bob@example.com')

      sm.endRetry(JID, 'retried', true, { streamManagement: { id: '', enabled: false, outbound: 0, outbound_q: [] } })
      sm.saveUnconfirmed(JID, null)

      const next = new SmPersistence(createDeps())
      next.restoreUnconfirmed(JID)
      next.settleNewSession()
      expect(taken(next)).toEqual(['retried'])
    })

    it.each([
      ['the live stream', (sm: SmPersistence) => sm.saveUnconfirmed(JID, client('session-1', 4, [chat('retried')]))],
      ['the queue kept from the previous client', (sm: SmPersistence) => {
        sm.keepUnacknowledged(client('session-1', 4, [chat('retried')]) as never)
        sm.saveUnconfirmed(JID, null)
      }],
    ])('after a refused Retry, an older attempt in %s does not replace its record', (_where, unload) => {
      const sm = new SmPersistence(createDeps())
      sm.beginRetry(JID, 'retried', 'bob@example.com')
      sm.endRetry(JID, 'retried', false, tracking('session-1', 4, [chat('retried')]))

      unload(sm)

      const next = new SmPersistence(createDeps())
      next.restoreUnconfirmed(JID)
      next.settleResumed('session-1', 5)
      expect(taken(next)).toEqual(['retried'])
    })

    it('a new session keeps a reported record, so its pending mark can still settle it', () => {
      const sm = reloaded(4, [chat('retried')])
      sm.settleNewSession()
      const [reported] = sm.takeUnconfirmed(JID)
      sm.keepUnacknowledged(client('session-1', 4, [chat('retried')]) as never)

      sm.settleNewSession()
      sm.settleUnconfirmed(JID, reported, true)

      expect(taken(sm)).toEqual([])
      expect(sessionStorage.getItem(KEY)).toBeNull()
    })

    it('saves a record for a Retry of a message that had none, so a reload before it is sent still reports it', () => {
      const sm = new SmPersistence(createDeps())

      sm.beginRetry(JID, 'retried', 'bob@example.com')
      sm.saveUnconfirmed(JID, null)

      const next = new SmPersistence(createDeps())
      next.restoreUnconfirmed(JID)
      next.settleNewSession()
      expect(taken(next)).toEqual(['retried'])
    })

    it('does not report a message on this page while its Retry is being prepared', () => {
      const sm = reloaded(4, [chat('retried')])
      sm.settleNewSession()

      sm.beginRetry(JID, 'retried', 'bob@example.com')

      expect(taken(sm)).toEqual([])
    })

    it('keeps the record when a Retry could not be sent, and reports it again', () => {
      const sm = new SmPersistence(createDeps())
      sm.beginRetry(JID, 'retried', 'bob@example.com')

      sm.endRetry(JID, 'retried', false, null)

      expect(JSON.parse(sessionStorage.getItem(KEY)!)).toEqual([{ id: 'retried', to: 'bob@example.com' }])
      expect(taken(sm)).toEqual(['retried'])
    })

    it('an attempt still queued from before a Retry does not replace its record', () => {
      const sm = new SmPersistence(createDeps())
      sm.beginRetry(JID, 'retried', 'bob@example.com')

      sm.saveUnconfirmed(JID, client('session-1', 4, [chat('retried')]))

      const next = new SmPersistence(createDeps())
      next.restoreUnconfirmed(JID)
      next.settleResumed('session-1', 5)
      expect(taken(next)).toEqual(['retried'])
    })

    it('a mark that finishes during a Retry does not remove the record', () => {
      const sm = reloaded(4, [chat('retried')])
      sm.settleNewSession()
      const [stale] = sm.takeUnconfirmed(JID)
      sm.beginRetry(JID, 'retried', 'bob@example.com')

      sm.settleUnconfirmed(JID, stale, true)

      sm.endRetry(JID, 'retried', false, null)
      expect(taken(sm)).toEqual(['retried'])
    })

    it('reports nothing when the resumed session received everything, and forgets the saved list', () => {
      const sm = reloaded(4, [chat('m1')])

      sm.settleResumed('session-1', 5)

      expect(taken(sm)).toEqual([])
      expect(sessionStorage.getItem(KEY)).toBeNull()
    })

    it('does not compare positions with a different session', () => {
      const sm = reloaded(4, [chat('m1')])

      sm.settleResumed('session-2', 99)

      expect(taken(sm)).toEqual(['m1'])
    })

    it('after a reload, reports every message when a new session starts', () => {
      const sm = reloaded(4, [chat('m1'), chat('m2')])

      sm.settleNewSession()

      expect(taken(sm)).toEqual(['m1', 'm2'])
    })

    it('keeps the list until the connection settles, so a second reload does not lose it', () => {
      const sm = reloaded(4, [chat('m1')])
      sm.saveUnconfirmed(JID, null)

      const again = new SmPersistence(createDeps())
      again.restoreUnconfirmed(JID)
      again.settleResumed('session-1', 4)

      expect(taken(again)).toEqual(['m1'])
    })

    it('saves what a discarded client left, for a reload during the reconnect', () => {
      const sm = new SmPersistence(createDeps())
      sm.keepUnacknowledged(client('session-1', 2, [chat('m1')]) as never)

      sm.saveUnconfirmed(JID, null)

      expect(JSON.parse(sessionStorage.getItem(KEY)!)).toEqual([{ id: 'm1', to: 'bob@example.com', session: 'session-1', sequence: 3 }])
    })

    it('does not report stanzas kept in memory when the session resumes: they are being resent', () => {
      const sm = new SmPersistence(createDeps())
      sm.keepUnacknowledged(client('session-1', 2, [chat('m1')]) as never)

      sm.settleResumed('session-1', 2)
      sm.updateCache('session-1', 0, 2)

      expect(taken(sm)).toEqual([])
    })

    it.each([
      ['a refused resumption', (sm: SmPersistence) => sm.beginSession('session-2', 0, undefined)],
      ['a new session without Stream Management', (sm: SmPersistence) => sm.settleNewSession()],
      ['a resumption window that ran out', (sm: SmPersistence) => { sm.abandonResumption(); sm.settleNewSession() }],
    ])('reports stanzas kept in memory after %s', (_case, endSession) => {
      const sm = new SmPersistence(createDeps())
      sm.updateCache('session-1', 0, 2)
      sm.keepUnacknowledged(client('session-1', 2, [chat('m1')]) as never)

      endSession(sm)

      expect(taken(sm)).toEqual(['m1'])
    })

    // Review finding: an encrypted room message is never resent as it was, so a new session offers it back.
    it.each([
      ['a refused resumption', (sm: SmPersistence) => sm.beginSession('session-2', 0, undefined)],
      ['a new session without Stream Management', (sm: SmPersistence) => sm.settleNewSession()],
    ])('offers back an encrypted room message kept in memory after %s', (_case, endSession) => {
      const onRoomRetry = vi.fn()
      const sm = new SmPersistence(createDeps({ onRoomRetry }))
      const sealed = xml('message', { to: 'team@conference.example.com', type: 'groupchat', id: 'r1' },
        xml('origin-id', { xmlns: 'urn:xmpp:sid:0', id: 'r1' }),
        xml('encrypted', { xmlns: 'urn:xmpp:omemo:2' }))
      sm.updateCache('session-1', 0, 2)
      sm.keepUnacknowledged(client('session-1', 2, [chat('m1'), { stanza: sealed, stamp: '2026-11-22T10:00:00.000Z' }]) as never)

      endSession(sm)

      expect(onRoomRetry).toHaveBeenCalledOnce()
      expect(onRoomRetry).toHaveBeenCalledWith(sealed)
      expect(taken(sm)).toEqual(['m1'])
    })

    it('reports a message once', () => {
      const sm = reloaded(4, [chat('m1')])
      sm.settleNewSession()

      expect(taken(sm)).toEqual(['m1'])
      expect(taken(sm)).toEqual([])
    })

    it('a sign-out forgets everything, in memory and in storage', async () => {
      const sm = reloaded(4, [chat('m1')])
      sm.keepUnacknowledged(client('session-1', 2, [chat('m2')]) as never)

      sm.clearCache()
      await sm.clear(JID)
      sm.settleNewSession()

      expect(taken(sm)).toEqual([])
      expect(sessionStorage.getItem(KEY)).toBeNull()
    })

    it.each(['not json', '{"id":"m1"}', '[{"id":"m1"}]', '[{"id":"m1","to":"bob@example.com","session":"s"}]'])(
      'ignores a saved list it cannot read: %s',
      (stored) => {
        sessionStorage.setItem(KEY, stored)
        const sm = new SmPersistence(createDeps())

        sm.restoreUnconfirmed(JID)
        sm.settleNewSession()

        expect(taken(sm)).toEqual([])
      },
    )
  })

  describe('load', () => {
    it('should load SM state from storage', async () => {
      mockStorage.store.set('user@example.com', {
        smId: 'stored-id',
        smInbound: 30,
        smOutbound: 12,
        resource: 'res1',
        timestamp: Date.now(),
        joinedRooms: [{ jid: 'room@conf.example.com', nickname: 'me' }],
      })

      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      const result = await sm.load('user@example.com')

      expect(result.smState).toMatchObject({ id: 'stored-id', inbound: 30, outbound: 12 })
      expect(result.joinedRooms).toHaveLength(1)
    })

    it('should return null SM state for stale sessions', async () => {
      mockStorage.store.set('user@example.com', {
        smId: 'old-id',
        smInbound: 10,
        smOutbound: 4,
        resource: 'res1',
        timestamp: Date.now() - 15 * 60 * 1000, // 15 minutes ago
        joinedRooms: [{ jid: 'room@conf.example.com', nickname: 'me' }],
      })

      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      const result = await sm.load('user@example.com')

      expect(result.smState).toBeNull()
      // Joined rooms should still be returned even if SM state is stale
      expect(result.joinedRooms).toHaveLength(1)
    })

    it('should preserve stale state in storage (not clear it)', async () => {
      // Stale SM state is useless for resume, but the joinedRooms alongside it
      // are still valid for rejoin. Clearing here would force the next persist()
      // to overwrite with an empty room list during fresh-session <enabled/>.
      mockStorage.store.set('user@example.com', {
        smId: 'old-id',
        smInbound: 10,
        smOutbound: 4,
        resource: 'res1',
        timestamp: Date.now() - 15 * 60 * 1000,
        joinedRooms: [{ jid: 'room@conf.example.com', nickname: 'me' }],
      })

      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      await sm.load('user@example.com')

      expect(mockStorage.adapter.clearSessionState).not.toHaveBeenCalled()
      expect(mockStorage.store.get('user@example.com')?.joinedRooms).toHaveLength(1)
    })

    it('should drop SM state when smOutbound is missing (pre-outbound persistence format)', async () => {
      // Legacy entries from before smOutbound was persisted — can't safely resume
      // because we have no idea what sm.outbound should be hydrated to. xmpp.js's
      // ackQueue would then crash on the first <resumed h=N/> where N > 0.
      mockStorage.store.set('user@example.com', {
        smId: 'legacy-id',
        smInbound: 7,
        resource: 'res1',
        timestamp: Date.now(),
        joinedRooms: [{ jid: 'room@conf.example.com', nickname: 'me' }],
      } as unknown as import('../types').SessionState)

      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      const result = await sm.load('user@example.com')

      expect(result.smState).toBeNull()
      // Rooms still returned so the app can rejoin after fresh bind
      expect(result.joinedRooms).toHaveLength(1)
    })

    it('should return empty result when no storage adapter', async () => {
      const sm = new SmPersistence(createDeps())
      const result = await sm.load('user@example.com')

      expect(result).toEqual({ smState: null, joinedRooms: [] })
    })

    it('should return empty result when no stored state', async () => {
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      const result = await sm.load('unknown@example.com')

      expect(result).toEqual({ smState: null, joinedRooms: [] })
    })

    it('reports an unavailable checkpoint when its read rejects', async () => {
      mockStorage.adapter.getSessionState.mockRejectedValue(new Error('Checkpoint store is unavailable'))
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))

      const result = await sm.load('user@example.com')
      expect(result).toEqual({ smState: null, joinedRooms: [], unavailable: true })
    })
  })

  describe('clear', () => {
    it('should clear SM state from storage', async () => {
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      await sm.clear('user@example.com')

      expect(mockStorage.adapter.clearSessionState).toHaveBeenCalledWith('user@example.com')
    })

    it('should no-op when no storage adapter', async () => {
      const sm = new SmPersistence(createDeps())
      await expect(sm.clear('user@example.com')).resolves.toBeUndefined()
    })

    it('should swallow storage errors', async () => {
      mockStorage.adapter.clearSessionState.mockRejectedValue(new Error('io error'))
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))

      await expect(sm.clear('user@example.com')).resolves.toBeUndefined()
    })
  })

  /**
   * End-to-end contract test for the post-reload SM resume flow.
   *
   * This is the scenario the old `patchSmAckQueue` workaround was defending:
   *   1. Client persists SM state (including total outbound count) before reload.
   *   2. Page reloads → fresh xmpp.js client, outbound_q starts empty.
   *   3. Client sends `<resume h=IN previd=.../>` and server replies `<resumed h=N/>`
   *      where N = what server saw us send.
   *   4. xmpp.js internally calls `ackQueue(N)` which does:
   *        for (let i = 0; i < +n - oldOutbound; i++) {
   *          const item = sm.outbound_q.shift(); // undefined if queue empty
   *          sm.outbound++;
   *          sm.emit('ack', item.stanza);        // TypeError on undefined
   *        }
   *
   * If we correctly hydrate `sm.outbound = N` from persisted state, the loop
   * runs zero iterations and the empty queue is never touched → no crash,
   * no sentinel required.
   */
  describe('post-reload resume hydration (no sentinel needed)', () => {
    /** Simulate xmpp.js's ackQueue(n) verbatim. */
    function simulateAckQueue(sm: { outbound: number; outbound_q: Array<{ stanza: unknown }> }, n: number): void {
      const oldOutbound = sm.outbound
      for (let i = 0; i < +n - oldOutbound; i++) {
        const item = sm.outbound_q.shift()
        sm.outbound++
        // ackQueue would emit 'ack' with item.stanza here; the crash is on `item.stanza`
        // when item is undefined. We just read .stanza to reproduce the exact access.
        void (item as { stanza: unknown }).stanza
      }
    }

    it('hydrates sm.outbound so ackQueue runs 0 iterations against empty queue', async () => {
      // 1. Pre-reload: a session where we sent 17 stanzas. Server acked 12;
      //    5 were still pending in outbound_q at the moment we captured state.
      const preReloadSm = {
        id: 'sid-abc',
        inbound: 9,
        outbound: 12,
        outbound_q: Array.from({ length: 5 }, () => ({ stanza: { name: 'message' } })),
      }
      const sm = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      sm.getState({ streamManagement: preReloadSm })
      await sm.persist('user@example.com', 'res1')

      // 2. Reload: spin up a brand-new persistence instance + fresh xmpp.js client.
      const sm2 = new SmPersistence(createDeps({ storageAdapter: mockStorage.adapter }))
      const loaded = await sm2.load('user@example.com')
      expect(loaded.smState).toMatchObject({ id: 'sid-abc', inbound: 9, outbound: 17 })

      const freshSm = { outbound: 0, outbound_q: [] as Array<{ stanza: unknown }> }

      // 3. Hydrate (mirrors Connection.hydrateStreamManagement's behavior).
      freshSm.outbound = loaded.smState!.outbound

      // 4. Server replies <resumed h=17/> — xmpp.js calls ackQueue(17).
      //    Without hydration, `17 - 0 = 17` iterations on an empty queue → crash.
      //    With hydration, `17 - 17 = 0` iterations → nothing touches the queue.
      expect(() => simulateAckQueue(freshSm, 17)).not.toThrow()
      expect(freshSm.outbound).toBe(17)
      expect(freshSm.outbound_q).toHaveLength(0)
    })

    it('handles server h lower than hydrated outbound (no-op loop)', async () => {
      // Defensive case: if server reports fewer stanzas than we persisted (e.g.
      // server lost state but we still try to resume), the loop runs 0 iterations
      // because `n - oldOutbound` is negative.
      const freshSm = { outbound: 17, outbound_q: [] as Array<{ stanza: unknown }> }
      expect(() => simulateAckQueue(freshSm, 5)).not.toThrow()
      expect(freshSm.outbound).toBe(17)
    })
  })
})
