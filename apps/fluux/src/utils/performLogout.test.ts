import 'fake-indexeddb/auto'
import { IDBFactory, IDBObjectStore, IDBTransaction } from 'fake-indexeddb'
import * as messageCache from '../../../../packages/fluux-sdk/src/utils/messageCache'
import * as searchIndex from '../../../../packages/fluux-sdk/src/utils/searchIndex'
import { setStorageScopeJid } from '../../../../packages/fluux-sdk/src/utils/storageScope'
import type { Message } from '@fluux/sdk'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chatStore, roomStore, hasFastToken, ROOM_READ_MARKERS_STORAGE_KEY } from '@fluux/sdk'
import roomFixture from '../../../../packages/fluux-sdk/src/core/modules/fixtures/roomReadMarkers.json'
import { OmemoLogoutError, PartialLogoutCleanupError, performLogout } from './performLogout'
import { deleteCredentials, markCredentialErasePending } from '@/utils/keychain'
import { setPlatformForTesting } from '@/platform'
import { AndroidPushInvalidationError, endAndroidPushAccount } from '@/platform/android/push'
import { getReconnectIntent, logoutPreparation, markConnectActive } from './reconnectIntent'
import { saveSession, getSession } from '@/utils/sessionStorage'
import { useRoomRetryStore, roomRetryKey } from '@/stores/roomRetryStore'

// Keep real reconnectIntent / clearAutoReconnectCredentials / clearSession (the
// behaviours under test). Only stub the heavy/native edges.
const previewCleanup = vi.hoisted(() => ({ purge: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/platform/ios/notificationPreviews', () => ({ purgeIOSNotificationPreviews: previewCleanup.purge }))
const mockReset = vi.fn()
const connection = vi.hoisted(() => ({ status: 'online' }))
vi.mock('@fluux/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk')>()
  const { prepareSearchLogout } = await import('../../../../packages/fluux-sdk/src/utils/searchIndex')
  return {
    ...actual,
    prepareSearchLogout,
    getStorageScopeJid: (await import('../../../../packages/fluux-sdk/src/utils/storageScope')).getStorageScopeJid,
    connectionStore: { getState: () => ({ reset: mockReset, status: connection.status, webPushEnabled: true }), subscribe: vi.fn(() => vi.fn()) },
  }
})
vi.mock('@/platform/android/push', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/platform/android/push')>(),
  endAndroidPushAccount: vi.fn(),
}))
vi.mock('@/utils/keychain', () => ({
  deleteCredentials: vi.fn().mockResolvedValue(undefined),
  markCredentialErasePending: vi.fn().mockResolvedValue(undefined),
}))
// The native bridge the real keychain module calls, for tests that use it.
const nativeInvoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => nativeInvoke(...args) }))

const JID = 'user@example.com'
const SERVER = 'example.com'

const reviewMessage: Message = {
  type: 'chat', id: 'release-review', stanzaId: undefined, originId: undefined,
  conversationId: 'emma@example.com', from: 'emma@example.com', isOutgoing: false,
  body: "Perfect, let me know when it's ready for review", timestamp: new Date('2024-01-01T10:00:00Z'),
}

function seedFastToken(): void {
  const expiry = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  localStorage.setItem(
    `fluux:fast-token:${JID}`,
    JSON.stringify({ mechanism: 'HT-SHA-256-NONE', token: 'tok', expiry })
  )
}

describe('performLogout', () => {
  it.each([false, true])('disables push before disconnect (clear local data: %s)', async shouldCleanLocalData => {
    const registration = { jid: 'push.example.test', node: 'fixture-node' }
    localStorage.setItem('fluux-push-registration', JSON.stringify(registration))
    const push = { registerDevice: vi.fn(), enable: vi.fn(), disable: vi.fn().mockResolvedValue(undefined), unregisterDevice: vi.fn() }
    let nodeAtDisconnect: string | null | undefined
    const disconnect = vi.fn(async () => { nodeAtDisconnect = localStorage.getItem('fluux-push-registration') })
    await performLogout({ disconnect, push, jid: JID, shouldCleanLocalData })
    expect(disconnect).toHaveBeenCalledOnce()
    expect(push.disable).toHaveBeenCalledWith(registration, expect.any(Number))
    expect(push.disable.mock.invocationCallOrder[0]).toBeLessThan(disconnect.mock.invocationCallOrder[0])
    expect(nodeAtDisconnect).toBeNull()
  })

  it.each(['error', 'timeout'])('completes logout and clears push state on %s', async mode => {
    vi.useFakeTimers()
    try {
      localStorage.setItem('fluux-push-registration', JSON.stringify({ jid: 'push.example.test', node: 'fixture-node' }))
      localStorage.setItem('fluux-push-token', 'fixture-token')
      const push = { registerDevice: vi.fn(), enable: vi.fn(), unregisterDevice: vi.fn(),
        disable: vi.fn(() => mode === 'timeout' ? new Promise<void>(() => {}) : Promise.reject(new Error(mode))) }
      const disconnect = vi.fn().mockResolvedValue(undefined)
      const logout = performLogout({ disconnect, push, jid: JID, shouldCleanLocalData: false })
      await vi.advanceTimersByTimeAsync(1500)
      await logout
      expect(disconnect).toHaveBeenCalledOnce()
      expect(localStorage.getItem('fluux-push-registration')).toBeNull()
      expect(localStorage.getItem('fluux-push-token')).toBeNull()
      expect(getReconnectIntent()).toBe('logged-out')
    } finally { vi.useRealTimers() }
  })

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    searchIndex._resetDBForTesting()
    messageCache._resetDBForTesting()
    setStorageScopeJid(JID)
    localStorage.clear()
    sessionStorage.clear()
    mockReset.mockClear()
    vi.mocked(markCredentialErasePending).mockClear()
    connection.status = 'online'
    previewCleanup.purge.mockReset().mockResolvedValue(undefined)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await searchIndex.resumeSearchErasures()
    await searchIndex.closeSearchIndex()
    vi.unstubAllGlobals()
  })

  it.each(['none', 'consent', 'migration'] as const)('clears the captured logout account without erasing another account (conversion refused: %s)', async failure => {
    const other = 'other@example.com'
    const packet = new DOMParser().parseFromString(roomFixture.message, 'application/xml')
    const archiveId = packet.getElementsByTagNameNS('urn:xmpp:sid:0', 'stanza-id')[0].getAttribute('id')!
    const watermark = JSON.stringify({ sent: { [roomFixture.room]: { archiveId, row: { id: packet.documentElement.getAttribute('id')!, stanzaId: archiveId } } } })
    const key = (account: string, kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([account, kind])}`
    for (const account of [JID, other]) {
      localStorage.setItem(key(account, 'consent'), JSON.stringify(account === JID ? { version: 2, rooms: [roomFixture.room] } : { enabled: true, rooms: [roomFixture.room] }))
      if (account === JID) localStorage.setItem(key(account, 'migration'), '2')
      localStorage.setItem(key(account, 'watermarks'), watermark)
    }
    if (failure !== 'none') {
      const storage = localStorage
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, property) => property === 'setItem'
        ? (name: string, value: string) => { if (name === key(other, failure)) throw new DOMException('Quota exhausted', 'QuotaExceededError'); target.setItem(name, value) }
        : Reflect.get(target, property, target) }))
    }
    saveSession(JID, 'secret', SERVER)
    await performLogout({ disconnect: vi.fn().mockResolvedValue(undefined), jid: JID, shouldCleanLocalData: true })
    expect(getSession()).toBeNull()
    for (const kind of ['consent', 'migration', 'watermarks']) expect(localStorage.getItem(key(JID, kind))).toBeNull()
    expect(JSON.parse(localStorage.getItem(key(other, 'consent'))!).rooms).toEqual([roomFixture.room])
    expect(localStorage.getItem(key(other, 'watermarks'))).toBe(watermark)
  })

  // ★ The ordering invariant: the intent must flip BEFORE any await, so a
  // disconnect that hangs (or a webview reload mid-logout) can't leave the app
  // in a reconnectable state.
  it('marks logged-out synchronously, before awaiting disconnect', () => {
    vi.useFakeTimers()
    try {
      const neverResolves = () => new Promise<void>(() => {})

      // Intentionally not awaited: assert the synchronous prefix already ran.
      void performLogout({ disconnect: neverResolves, jid: JID, shouldCleanLocalData: false })

      expect(getReconnectIntent()).toBe('logged-out')
    } finally {
      vi.useRealTimers()
    }
  })

  it('erases late search writes across logout without touching the next login', async () => {
    const other = 'next@example.com'
    saveSession(JID, 'first-fixture', SERVER)
    await searchIndex.indexMessage(reviewMessage)
    expect((await searchIndex.search('review')).map(row => row.messageId)).toEqual([reviewMessage.id])
    let lateWrite: { intent: string; results: string[] } | undefined
    previewCleanup.purge.mockImplementationOnce(async () => {
      await searchIndex.indexMessage({ ...reviewMessage, id: 'during-push' })
      lateWrite = { intent: getReconnectIntent(), results: (await searchIndex.search('review')).map(row => row.messageId) }
    })
    const disconnect = vi.fn(async () => {
      // A server-search result that arrives after the logout fence cannot repopulate the index.
      await searchIndex.indexMessage({ ...reviewMessage, id: 'late-review' })
      markConnectActive()
      saveSession(other, 'second-fixture', SERVER)
      localStorage.setItem('xmpp-last-jid', other)
      setStorageScopeJid(other)
      await searchIndex.indexMessage(reviewMessage)
    })
    await performLogout({ jid: JID, shouldCleanLocalData: true, disconnect })
    expect(lateWrite?.intent).toBe('logged-out')
    expect(lateWrite?.results).not.toContain('during-push')
    await searchIndex.resumeSearchErasures()
    expect((await searchIndex.search('review')).map(row => row.messageId)).toEqual([reviewMessage.id])
    setStorageScopeJid(JID)
    expect(await searchIndex.search('review')).toEqual([])
    expect(getSession()?.jid).toBe(other)
    expect(localStorage.getItem('xmpp-last-jid')).toBe(other)
    expect(mockReset).not.toHaveBeenCalled()
  })

  it('does not disconnect until IndexedDB confirms the erasure intent transaction', async () => {
    const dispatch = IDBTransaction.prototype.dispatchEvent
    let release!: () => void
    const awaitingCommit = new Promise<void>(resolve => { release = resolve })
    let deliver!: () => void
    vi.spyOn(IDBTransaction.prototype, 'dispatchEvent').mockImplementation(function (this: IDBTransaction, event) {
      if (event.type === 'complete' && this.db.name === 'fluux-search-cleanup' && this.mode === 'readwrite' && !deliver) {
        expect(this.durability).toBe('strict')
        deliver = () => { dispatch.call(this, event) }
        release()
        return true
      }
      return dispatch.call(this, event)
    })
    const disconnect = vi.fn(async () => {})
    const logout = performLogout({ jid: JID, shouldCleanLocalData: true, disconnect })
    await awaitingCommit
    try { expect(disconnect).not.toHaveBeenCalled() } finally { deliver() }
    await logout
    expect(disconnect).toHaveBeenCalledOnce()
    await searchIndex.resumeSearchErasures()
  })

  it.each([false, true])('attempts a direct purge if intent persistence fails (purge blocked: %s)', async blocked => {
    await searchIndex.indexMessage(reviewMessage)
    expect(await messageCache.saveMessages('chat', [reviewMessage])).toBe(true)
    if (blocked) {
      chatStore.setState({ conversationCoverage: new Map([[reviewMessage.conversationId, { bottomId: reviewMessage.id }]]) })
      roomStore.setState({ roomCoverage: new Map([[roomFixture.room, { bottomId: 'stanza-1' }]]) })
    }
    const add = IDBObjectStore.prototype.add
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.transaction.db.name === 'fluux-search-cleanup') throw new DOMException('Quota exhausted', 'QuotaExceededError')
      return add.call(this, value, key)
    })
    if (blocked) {
      const open = indexedDB.open.bind(indexedDB)
      vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
        if (name === `fluux-search-index:${JID}`) throw new DOMException('Database unavailable', 'AbortError')
        return open(name, version)
      })
    }
    const registration = JSON.stringify({ jid: 'push.example.test', node: 'fixture-node' })
    localStorage.setItem('fluux-push-registration', registration)
    const push = { registerDevice: vi.fn(), enable: vi.fn(), disable: vi.fn(), unregisterDevice: vi.fn() }
    const disconnect = vi.fn(async () => {})
    const logout = performLogout({ jid: JID, shouldCleanLocalData: true, disconnect, push })
    if (blocked) {
      await expect(logout).rejects.toBeInstanceOf(PartialLogoutCleanupError)
      expect(await messageCache.getTotalMessageCount('chat')).toBe(0)
      expect(chatStore.getState().getConversationCoverage(reviewMessage.conversationId)).toBeUndefined()
      expect(roomStore.getState().getRoomCoverage(roomFixture.room)).toBeUndefined()
      expect(disconnect).not.toHaveBeenCalled()
      expect(getReconnectIntent()).toBe('active')
      expect(push.disable).not.toHaveBeenCalled()
      expect(previewCleanup.purge).not.toHaveBeenCalled()
      expect(localStorage.getItem('fluux-push-registration')).toBe(registration)
    } else {
      await logout
      expect(disconnect).toHaveBeenCalledOnce()
      expect(await searchIndex.search('review')).toEqual([])
    }
  })

  // FLM-2207 review: on a desktop keychain a keep-data logout holds the
  // login form too, since the reload it makes would end the page before the
  // logout hands its erase to the app.
  it.each([
    ['web', undefined, true],
    ['desktop', 'linux', false],
  ] as const)('keeps terminal login gated through delayed notification cleanup and synchronous disconnect on %s/%s (clear local data: %s)', async (shell, os, shouldCleanLocalData) => {
    const restore = setPlatformForTesting({ shell, os })
    const keychain = await vi.importActual<typeof import('@/utils/keychain')>('@/utils/keychain')
    keychain.resetKeychainLaunchStateForTesting()
    vi.mocked(markCredentialErasePending).mockImplementationOnce(keychain.markCredentialErasePending)
    let guardedAtRecord: boolean | undefined
    nativeInvoke.mockImplementation(async (command: string) => {
      if (command === 'record_credential_erase') guardedAtRecord = logoutPreparation.getState()
    })
    expect(await messageCache.saveMessages('chat', [reviewMessage])).toBe(true)
    let entered!: () => void
    const notificationCleanup = new Promise<void>(resolve => { entered = resolve })
    let release!: () => void
    previewCleanup.purge.mockImplementationOnce(() => {
      connection.status = 'error'
      entered()
      return new Promise<void>(resolve => { release = resolve })
    })
    let guardedAtDisconnect: boolean | undefined
    let releaseTransport!: () => void
    const transportSettled = new Promise<void>(resolve => { releaseTransport = resolve })
    let enteredDisconnect!: () => void
    const disconnectStartedSignal = new Promise<void>(resolve => { enteredDisconnect = resolve })
    const disconnect = vi.fn(() => {
      guardedAtDisconnect = logoutPreparation.getState()
      enteredDisconnect()
      return transportSettled
    })
    try {
      const logout = performLogout({ jid: JID, shouldCleanLocalData, disconnect })
      await notificationCleanup
      const guardedDuringNotifications = logoutPreparation.getState()
      const disconnectStarted = disconnect.mock.calls.length
      release()
      await disconnectStartedSignal
      const guardedAfterDisconnect = logoutPreparation.getState()
      releaseTransport()
      await logout
      expect(disconnectStarted).toBe(0)
      expect(guardedDuringNotifications).toBe(true)
      expect(guardedAtRecord).toBe(shell === 'web' ? undefined : true)
      expect(guardedAtDisconnect).toBe(true)
      expect(guardedAfterDisconnect).toBe(false)
    } finally { restore(); nativeInvoke.mockReset() }
  })

  // FLM-2207 review: when the app refuses the erase record, keep-data logout
  // still releases the login form, whose erase then answers that a password
  // may remain, which it shows as a warning. keychain.test.ts owns the same
  // answer after the desktop reload.
  it('releases the login form and leaves a warning when the app refuses the erase record', async () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const keychain = await vi.importActual<typeof import('@/utils/keychain')>('@/utils/keychain')
      keychain.resetKeychainLaunchStateForTesting()
      vi.mocked(markCredentialErasePending).mockImplementationOnce(keychain.markCredentialErasePending)
      nativeInvoke.mockImplementation(async (command: string) => {
        if (command === 'record_credential_erase') throw new Error('The app could not keep the erase record')
      })
      let guardedAtDisconnect: boolean | undefined
      const disconnect = vi.fn(async () => {
        connection.status = 'error'
        guardedAtDisconnect = logoutPreparation.getState()
      })

      await performLogout({ jid: JID, shouldCleanLocalData: false, disconnect })

      expect(guardedAtDisconnect).toBe(true)
      expect(logoutPreparation.getState()).toBe(false)
      await expect(keychain.deleteCredentials({ purpose: 'logout' })).resolves.toBe(false)
    } finally { restore(); error.mockRestore(); nativeInvoke.mockReset() }
  })

  it('keeps terminal-login preparation pending while a populated cache wipe can still abort', async () => {
    expect(await messageCache.saveMessages('chat', [reviewMessage])).toBe(true)
    const clear = IDBObjectStore.prototype.clear
    let pending!: IDBTransaction
    let observed!: () => void
    const cacheClearing = new Promise<void>(resolve => { observed = resolve })
    vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      const request = clear.call(this)
      if (this.transaction.db.name === `fluux-message-cache:${JID}`) {
        pending = this.transaction
        observed()
      }
      return request
    })
    const disconnect = vi.fn(async () => {})
    const logout = performLogout({ jid: JID, shouldCleanLocalData: true, disconnect })
    await cacheClearing
    connection.status = 'error'
    try {
      expect(logoutPreparation.getState()).toBe(true)
      expect(disconnect).not.toHaveBeenCalled()
    } finally { pending.abort() }
    await expect(logout).rejects.toMatchObject({ name: 'AbortError' })
    expect(logoutPreparation.getState()).toBe(false)
    expect(getReconnectIntent()).toBe('logged-out')
    expect(await messageCache.getTotalMessageCount('chat')).toBe(1)
  })

  it('only forgets room protection for the departing account after full removal', async () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const omemo = await import('@/e2ee/registerOmemo')
    const { setRoomOmemo, roomProtocol } = await import('@/e2ee/roomOmemoPolicy')
    const remove = vi.spyOn(omemo, 'eraseOmemoForLogout').mockResolvedValue(undefined)
    const client = {} as Parameters<typeof omemo.eraseOmemoForLogout>[0]
    const other = 'other@example.com'
    const room = 'group@conference.example.com'
    try {
      setRoomOmemo(JID, room, true, 'legacy')
      setRoomOmemo(other, room, true, 'omemo2')
      // performLogout carries on after a failed disconnect, so the reading is asserted after it returns.
      let protocolAtDisconnect: string | undefined
      const disconnect = vi.fn(async () => { protocolAtDisconnect = roomProtocol(JID, room) })
      await performLogout({ jid: JID, shouldCleanLocalData: true, disconnect, removeOmemoDevice: client })
      expect(protocolAtDisconnect).toBe('legacy')
      expect(remove).toHaveBeenCalledBefore(disconnect)
      expect(roomProtocol(JID, room)).toBeUndefined()
      expect(roomProtocol(other, room)).toBe('omemo2')
    } finally { restore() }
  })

  it('leaves messages and the connection intact when OMEMO withdrawal fails', async () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const disconnect = vi.fn(async () => {})
    const omemo = await import('@/e2ee/registerOmemo')
    const remove = vi.spyOn(omemo, 'eraseOmemoForLogout').mockRejectedValueOnce(new Error('withdrawal failed'))
    const client = {} as Parameters<typeof omemo.eraseOmemoForLogout>[0]
    try {
      await messageCache.saveMessages('chat', [reviewMessage])
      await expect(performLogout({
        jid: JID, shouldCleanLocalData: true, disconnect, removeOmemoDevice: client,
      })).rejects.toBeInstanceOf(OmemoLogoutError)
      expect(remove).toHaveBeenCalledWith(client, JID, expect.any(Function))
      expect(disconnect).not.toHaveBeenCalled()
      expect(getReconnectIntent()).toBe('active')
      expect(logoutPreparation.getState()).toBe(false)
      expect(await messageCache.getTotalMessageCount('chat')).toBe(1)
    } finally { restore() }
  })

  it('keeps cached messages and search when Android refuses logout', async () => {
    const restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    const disconnect = vi.fn(async () => {})
    try {
      expect(await messageCache.saveMessages('chat', [reviewMessage])).toBe(true)
      await searchIndex.indexMessage(reviewMessage)
      vi.mocked(endAndroidPushAccount).mockRejectedValueOnce(new AndroidPushInvalidationError('Could not confirm Android push logout'))
      await expect(performLogout({ jid: JID, shouldCleanLocalData: true, disconnect })).rejects.toBeInstanceOf(AndroidPushInvalidationError)
      expect(disconnect).not.toHaveBeenCalled()
      expect(await messageCache.getTotalMessageCount('chat')).toBe(1)
      expect((await searchIndex.search('review')).map(hit => hit.messageId)).toEqual([reviewMessage.id])
    } finally { restore() }
  })

  it('keeps the session and push when the account cache cannot be cleared', async () => {
    await messageCache.saveMessages('chat', [reviewMessage])
    const clear = IDBObjectStore.prototype.clear
    const fault = vi.spyOn(IDBObjectStore.prototype, 'clear').mockImplementation(function (this: IDBObjectStore) {
      if (this.transaction.db.name === `fluux-message-cache:${JID}`) throw new DOMException('Cache could not be cleared', 'AbortError')
      return clear.call(this)
    })
    const disconnect = vi.fn(async () => {})
    try {
      await expect(performLogout({ jid: JID, shouldCleanLocalData: true, disconnect })).rejects.toMatchObject({ name: 'AbortError' })
      expect(disconnect).not.toHaveBeenCalled()
      expect(markCredentialErasePending).not.toHaveBeenCalled()
      expect(previewCleanup.purge).not.toHaveBeenCalled()
      expect(getReconnectIntent()).toBe('active')
      expect(await messageCache.getTotalMessageCount('chat')).toBe(1)
    } finally { fault.mockRestore() }
  })

  it('purges notification secrets before disconnect and bounds stalled native cleanup', async () => {
    vi.useFakeTimers()
    try {
      previewCleanup.purge.mockImplementationOnce(() => new Promise<void>(() => {}))
      const disconnect = vi.fn().mockResolvedValue(undefined)
      const logout = performLogout({ disconnect, jid: JID, shouldCleanLocalData: false })
      await vi.advanceTimersByTimeAsync(0)
      expect(previewCleanup.purge).toHaveBeenCalledOnce()
      expect(disconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2500)
      await logout
      expect(disconnect).toHaveBeenCalledOnce()
      expect(mockReset).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  // The encryption guide says kept room text is lost when you sign out; another account's stays.
  it('forgets the departing account\'s kept room text for a retry', async () => {
    const room = 'team@conference.example.com'
    useRoomRetryStore.getState().add(JID, room, { id: 'lost-1', body: 'private words' })
    useRoomRetryStore.getState().add('other@example.com', room, { id: 'lost-2', body: 'other words' })
    try {
      await performLogout({ disconnect: vi.fn().mockResolvedValue(undefined), jid: `${JID}/desktop`, shouldCleanLocalData: false })
      expect(useRoomRetryStore.getState().retries).toEqual({ [roomRetryKey('other@example.com', room)]: [{ id: 'lost-2', body: 'other words' }] })
    } finally {
      useRoomRetryStore.setState({ retries: {} })
    }
  })

  it('requests FAST-token invalidation on disconnect', async () => {
    const disconnect = vi.fn().mockResolvedValue(undefined)

    await performLogout({ disconnect, jid: JID, shouldCleanLocalData: false })

    expect(disconnect).toHaveBeenCalledWith({ invalidateFastToken: true })
  })

  it('warns when disconnect reports that the FAST token could not be removed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await performLogout({
      disconnect: vi.fn().mockRejectedValue(new Error('FAST token removal failed')),
      jid: JID,
      shouldCleanLocalData: false,
    })

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('disconnect failed'))
  })

  // Post-condition (keep-data logout): every local re-auth vector is gone AND
  // the intent is logged-out. "One credential survived" becomes a test failure.
  it('clears all local credential vectors and sets logged-out intent (keep-data path)', async () => {
    seedFastToken()
    saveSession(JID, 'secret', SERVER)
    expect(hasFastToken(JID)).toBe(true)
    expect(getSession()).not.toBeNull()

    await performLogout({
      disconnect: vi.fn().mockResolvedValue(undefined),
      jid: JID,
      shouldCleanLocalData: false,
    })

    expect(hasFastToken(JID)).toBe(false)
    expect(getSession()).toBeNull()
    expect(getReconnectIntent()).toBe('logged-out')
    expect(mockReset).toHaveBeenCalled()
  })
  // FLM-2197 review: on desktop the login form's reload can end this page
  // before its keychain erase. Disconnect, which opens the login form, waits
  // until the app answers the erase record, which starts the erase in the
  // app itself.
  it.each([
    ['desktop', 'linux', false],
    ['mobile', 'ios', true],
  ] as const)('waits for the app to keep the erase record before disconnect on %s/%s (clear local data: %s)', async (shell, os, shouldCleanLocalData) => {
    const restore = setPlatformForTesting({ shell, os })
    try {
      const keychain = await vi.importActual<typeof import('@/utils/keychain')>('@/utils/keychain')
      vi.mocked(markCredentialErasePending).mockImplementationOnce(keychain.markCredentialErasePending)
      let kept!: () => void
      nativeInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
        ? new Promise<void>(resolve => { kept = resolve })
        : Promise.resolve())
      const disconnect = vi.fn().mockResolvedValue(undefined)

      const logout = performLogout({ disconnect, jid: JID, shouldCleanLocalData })
      await vi.waitFor(() => expect(nativeInvoke).toHaveBeenCalledWith('record_credential_erase', expect.objectContaining({ explicit: shouldCleanLocalData })))
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(disconnect).not.toHaveBeenCalled()
      kept()
      await logout
      expect(disconnect).toHaveBeenCalledOnce()
    } finally { restore(); nativeInvoke.mockReset() }
  })

  // FLM-2206: a Windows logout, keeping local data or clearing it, asks the
  // app for the one sweep of the passwords earlier versions left.
  it.each([false, true])('asks the app to sweep earlier passwords at a Windows logout (clear local data: %s)', async (shouldCleanLocalData) => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
    try {
      const keychain = await vi.importActual<typeof import('@/utils/keychain')>('@/utils/keychain')
      vi.mocked(markCredentialErasePending).mockImplementationOnce(keychain.markCredentialErasePending)
      nativeInvoke.mockResolvedValue(undefined)

      await performLogout({ disconnect: vi.fn().mockResolvedValue(undefined), jid: JID, shouldCleanLocalData })

      const records = nativeInvoke.mock.calls.filter(([command]) => command === 'record_credential_erase')
      expect(records.map(([, args]) => [args.explicit, args.sweep])).toEqual([[shouldCleanLocalData, true]])
    } finally { restore(); nativeInvoke.mockReset() }
  })

  // FLM-2197 review: the app's answer to the erase record may never come.
  // Logout still disconnects within the keychain deadline.
  it('disconnects within the keychain deadline when the app never answers the erase record', async () => {
    const restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const keychain = await vi.importActual<typeof import('@/utils/keychain')>('@/utils/keychain')
      keychain.resetKeychainLaunchStateForTesting()
      vi.mocked(markCredentialErasePending).mockImplementationOnce(keychain.markCredentialErasePending)
      nativeInvoke.mockImplementation((command: string) => command === 'record_credential_erase'
        ? new Promise<never>(() => {})
        : Promise.resolve())
      const disconnect = vi.fn().mockResolvedValue(undefined)

      const logout = performLogout({ disconnect, jid: JID, shouldCleanLocalData: false })
      await vi.advanceTimersByTimeAsync(2499)
      expect(disconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expect(disconnect).toHaveBeenCalledOnce()
      await logout
      expect(nativeInvoke).toHaveBeenCalledWith('record_credential_erase', expect.objectContaining({ explicit: false, seq: 1 }))
    } finally { vi.useRealTimers(); restore(); nativeInvoke.mockReset() }
  })

  // FLM-2197 review: disconnect opens the login form, whose own erase can
  // run before the logout's (on iPhone). The logout's erase, not the form's,
  // takes off its deadline the time the logout's record took.
  it.each([
    ['mobile', 'ios', false, {}],
    ['desktop', 'macos', false, { purpose: 'logout' }],
    ['desktop', 'linux', true, {}],
  ] as const)('gives the time its record took to the logout\'s own erase on %s/%s (clear local data: %s)', async (shell, os, shouldCleanLocalData, options) => {
    const restore = setPlatformForTesting({ shell, os })
    try {
      const recorded = { kept: true, waitedMs: 2000 }
      vi.mocked(markCredentialErasePending).mockResolvedValueOnce(recorded)
      vi.mocked(deleteCredentials).mockClear()
      const disconnect = vi.fn(async () => { void deleteCredentials() })

      await performLogout({ disconnect, jid: JID, shouldCleanLocalData })

      expect(vi.mocked(deleteCredentials).mock.calls).toEqual([[], [expect.objectContaining({ ...options, recorded })]])
    } finally { restore() }
  })

  // FLM-79 S2: do not abandon the longer keychain authorization window.
  it('lets credential authorization finish after the session has left ChatLayout', async () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    vi.useFakeTimers()
    try {
      saveSession(JID, 'secret', SERVER)
      let answer!: () => void
      vi.mocked(deleteCredentials).mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = () => resolve(true) }))
      let completed = false
      const logout = performLogout({ disconnect: vi.fn().mockResolvedValue(undefined), jid: JID, shouldCleanLocalData: false })
        .then(() => { completed = true })
      await vi.advanceTimersByTimeAsync(6000)
      expect(getSession()).toBeNull()
      expect(getReconnectIntent()).toBe('logged-out')
      expect(completed).toBe(false)
      answer()
      await logout
      expect(completed).toBe(true)
    } finally { vi.useRealTimers(); restore() }
  })

  // FLM-2167 review: clearing local data waits for the erase logout started
  // instead of erasing again, which could remove a sign-in saved since.
  it('asks Android to erase once when a logout clearing local data stays current', async () => {
    const restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    try {
      saveSession(JID, 'secret', SERVER)
      vi.mocked(deleteCredentials).mockClear()

      await performLogout({ disconnect: vi.fn().mockResolvedValue(undefined), jid: JID, shouldCleanLocalData: true })

      expect(deleteCredentials).toHaveBeenCalledOnce()
      expect(getSession()).toBeNull()
    } finally { restore() }
  })

  // FLM-2167 review: logout opens the sign-in form when it disconnects, and a
  // sign-in made there must neither cancel Android's erase nor be erased by it.
  it.each([false, true])('asks Android to erase once, before disconnecting, even when a new sign-in starts meanwhile (clear local data: %s)', async shouldCleanLocalData => {
    const restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
    try {
      saveSession(JID, 'secret', SERVER)
      vi.mocked(deleteCredentials).mockClear()
      const disconnect = vi.fn(async () => {
        markConnectActive()
        saveSession('other@example.com', 'second-fixture', SERVER)
      })

      await performLogout({ disconnect, jid: JID, shouldCleanLocalData })

      expect(deleteCredentials).toHaveBeenCalledOnce()
      expect(vi.mocked(deleteCredentials).mock.invocationCallOrder[0]).toBeLessThan(disconnect.mock.invocationCallOrder[0])
      expect(getSession()?.jid).toBe('other@example.com')
    } finally { restore() }
  })

  it('keeps the previous outer logout bound on Windows', async () => {
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
    vi.useFakeTimers()
    try {
      vi.mocked(deleteCredentials).mockImplementationOnce(() => new Promise<boolean>(() => {}))
      const logout = performLogout({ disconnect: vi.fn().mockResolvedValue(undefined), jid: JID, shouldCleanLocalData: false })
      await vi.advanceTimersByTimeAsync(2500)
      await logout
      expect(getReconnectIntent()).toBe('logged-out')
    } finally { vi.useRealTimers(); restore() }
  })

})
