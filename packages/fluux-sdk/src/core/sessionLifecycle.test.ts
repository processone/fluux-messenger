/**
 * SessionLifecycleEngine unit tests.
 *
 * The engine orchestrates everything that happens after a successful
 * connection: it routes to the SM-resumption or fresh-session path, owns the
 * monotonic session-generation guard, and merges the server conversation list.
 * It drives its collaborators (modules, stores) exclusively through injected
 * dependencies, so these tests pin the two behaviours most likely to break in
 * an extraction — the resume-vs-fresh dispatch and the server-conversation
 * merge mapping — using mock modules the global client never sees.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createMockClient, localStorageMock } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
})

import { SessionLifecycleEngine, type SessionLifecycleDeps } from './sessionLifecycle'
import { createMockClientWithSDKEvents, createMockElement, createMockRoom, createMockStoreRefs, createMockStores, type MockStoreBindings } from './test-utils'
import type { Contact, SessionPhase, StoreBindings } from './types'
import { createStoreBindings } from '../bindings/storeBindings'
import { createDefaultStoreBindings } from './defaultStoreBindings'
import { eventsStore } from '../stores/eventsStore'
import { roomStore } from '../stores/roomStore'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { setupBackgroundSyncSideEffects } from './backgroundSync'
import { setupConversationSyncSideEffects } from './conversationSyncSideEffects'
import { NS_DISCO_INFO, NS_DISCO_ITEMS, NS_FULLTEXT, NS_HTTP_UPLOAD, NS_MAM } from './namespaces'
import { Discovery } from './modules/Discovery'
import { MUC } from './modules/MUC'
import type { MAM } from './modules/MAM'
import type { ModuleDependencies } from './modules/BaseModule'

/** Minimal module mocks — only the methods the engine actually calls. */
function makeMockModules() {
  return {
    discovery: {
      resetSessionCache: vi.fn(),
      fetchServerInfo: vi.fn().mockResolvedValue(undefined),
      discoverHttpUploadService: vi.fn().mockResolvedValue(undefined),
      isUnanswered: vi.fn().mockReturnValue(false),
    },
    admin: { discoverAdminCommands: vi.fn().mockResolvedValue(undefined) },
    roster: {
      fetchRoster: vi.fn().mockResolvedValue(undefined),
      sendInitialPresence: vi.fn().mockResolvedValue(undefined),
      sendPresenceProbes: vi.fn().mockResolvedValue(undefined),
    },
    muc: {
      fetchBookmarks: vi.fn().mockResolvedValue({ roomsToAutojoin: [], allRoomJids: [] }),
      joinRoom: vi.fn().mockResolvedValue(undefined),
      autojoinRoom: vi.fn().mockResolvedValue(undefined),
      discoverMucService: vi.fn().mockResolvedValue(undefined),
      rejoinActiveRooms: vi.fn().mockResolvedValue(undefined),
      queryRoomFeatures: vi.fn().mockResolvedValue(null),
      queueRoomJoin: vi.fn(),
    },
    profile: {
      refreshAllAvatarBlobUrls: vi.fn().mockResolvedValue(undefined),
      fetchOwnProfile: vi.fn().mockResolvedValue(undefined),
      restoreAllRoomAvatarHashes: vi.fn().mockResolvedValue(undefined),
    },
    push: {
      queryServices: vi.fn().mockResolvedValue(undefined),
      checkSupport: vi.fn().mockResolvedValue(false),
    },
    conversationSync: { fetchConversations: vi.fn().mockResolvedValue([]) },
  }
}

describe('SessionLifecycleEngine', () => {
  let modules: ReturnType<typeof makeMockModules>
  let stores: MockStoreBindings
  let engine: SessionLifecycleEngine
  let ensureE2EEManager: ReturnType<typeof vi.fn>
  let emitOnline: ReturnType<typeof vi.fn>
  let emitSessionPhase: ReturnType<typeof vi.fn<(phase: SessionPhase) => void>>
  let emitFreshSessionInputsReady: ReturnType<typeof vi.fn>
  let emitFreshSessionDiscoverySettled: ReturnType<typeof vi.fn>
  let emitConversationListReady: ReturnType<typeof vi.fn<SessionLifecycleDeps['emitConversationListReady']>>
  let connectPresence: ReturnType<typeof vi.fn>
  let unsubscribe: () => void
  let queueOwner: MUC

  beforeEach(() => {
    localStorageMock.clear()
    eventsStore.getState().reset()
    roomStore.getState().reset()
    modules = makeMockModules()
    stores = createMockStores()
    stores.connection.getStatus.mockReturnValue('online')
    stores.room.getRoom.mockImplementation(jid => roomStore.getState().getRoom(jid))
    stores.room.markAllRoomsNotJoined.mockImplementation(() => roomStore.getState().markAllRoomsNotJoined())
    const client = createMockClientWithSDKEvents()
    const refs = createMockStoreRefs()
    unsubscribe = createStoreBindings(client, () => ({
      ...refs, room: roomStore.getState(), events: eventsStore.getState(),
    }))
    queueOwner = new MUC({ stores, emitSDK: client.emit } as unknown as ModuleDependencies, {} as MAM)
    modules.muc.queueRoomJoin.mockImplementation(jid => vi.fn(queueOwner.queueRoomJoin(jid)))
    ensureE2EEManager = vi.fn()
    emitOnline = vi.fn()
    emitSessionPhase = vi.fn<(phase: SessionPhase) => void>()
    emitFreshSessionInputsReady = vi.fn()
    emitFreshSessionDiscoverySettled = vi.fn()
    emitConversationListReady = vi.fn()
    connectPresence = vi.fn()
    const deps = {
      ...modules,
      getStores: () => stores as unknown as StoreBindings,
      getCurrentJid: () => 'me@example.com/web',
      getXmpp: () => null,
      ensureE2EEManager,
      sendStanza: vi.fn().mockResolvedValue(undefined),
      emitSDK: client.emit,
      emitOnline,
      emitSessionPhase,
      emitFreshSessionInputsReady,
      emitFreshSessionDiscoverySettled,
      emitConversationListReady,
      connectPresence,
    } as unknown as SessionLifecycleDeps
    engine = new SessionLifecycleEngine(deps)
  })

  afterEach(() => {
    queueOwner.cleanup()
    unsubscribe()
    eventsStore.getState().reset()
    roomStore.getState().reset()
  })

  it('routes a fresh connection through the fresh-session path (roster fetch, carbons)', async () => {
    await engine.handleConnectionSuccess(false)

    expect(connectPresence).toHaveBeenCalledTimes(1)
    expect(ensureE2EEManager).toHaveBeenCalledTimes(1)
    // Fresh session fetches the roster; SM resumption never does.
    expect(modules.roster.fetchRoster).toHaveBeenCalledTimes(1)
    // A fresh session has no push registration yet; the server keeps one across a resume.
    expect(modules.push.checkSupport).toHaveBeenCalledTimes(1)
    expect(engine.isSmResumed()).toBe(false)
  })

  it('routes an SM resumption without re-fetching the roster', async () => {
    // Cache marker present → normal resume path (no full-sync upgrade).
    localStorageMock.setItem('fluux:cache-marker:me@example.com/web', '123')

    await engine.handleConnectionSuccess(true)

    expect(modules.roster.fetchRoster).not.toHaveBeenCalled()
    expect(modules.roster.sendInitialPresence).toHaveBeenCalledTimes(1)
    expect(modules.push.checkSupport).not.toHaveBeenCalled()
    expect(engine.isSmResumed()).toBe(true)
  })

  // Legacy snapshot refresh must survive another loss, but not retry a slice that answered.
  it('retries only unanswered legacy details when the stream resumes again', async () => {
    localStorageMock.setItem('fluux:cache-marker:me@example.com/web', '123')
    const discovery = { server: true, upload: true }
    const profile = { avatar: true, nickname: true }
    const refresh = { discovery, profile, read: (check: keyof typeof discovery | keyof typeof profile) => {
      if (check === 'server' || check === 'upload') discovery[check] = false
      else profile[check] = false
    } }
    let replyFromFirstStream: (() => void) | undefined
    type ProfileReads = { avatar?: () => void; nickname?: () => void }
    modules.profile.fetchOwnProfile.mockImplementationOnce((read?: ProfileReads) => {
      replyFromFirstStream = read?.avatar
      read?.nickname?.()
      return Promise.resolve()
    }).mockImplementation(async (read?: ProfileReads) => { read?.avatar?.(); read?.nickname?.() })
    modules.discovery.fetchServerInfo.mockImplementation(async (read?: () => void) => { read?.() })
    modules.discovery.discoverHttpUploadService.mockImplementation(async (read?: () => void) => { read?.() })

    await engine.handleConnectionSuccess(true, undefined, 5_000, refresh)
    stores.connection.getStatus.mockReturnValue('disconnected')
    replyFromFirstStream?.()
    stores.connection.getStatus.mockReturnValue('online')
    await engine.handleConnectionSuccess(true, undefined, 5_000, refresh)
    await engine.handleConnectionSuccess(true, undefined, 5_000, refresh)

    expect(engine.isSmResumed()).toBe(true)
    expect(modules.roster.fetchRoster).not.toHaveBeenCalled()
    expect(modules.profile.fetchOwnProfile).toHaveBeenCalledTimes(2)
    expect(modules.profile.fetchOwnProfile).toHaveBeenLastCalledWith({ avatar: expect.any(Function), nickname: undefined, pendingOnly: true })
    expect(modules.discovery.fetchServerInfo).toHaveBeenCalledOnce()
    expect(modules.discovery.discoverHttpUploadService).toHaveBeenCalledOnce()
  })

  describe('server features the lost connection left unanswered', () => {
    const jid = 'me@example.com/web'
    const features = (...vars: string[]) => createMockElement('iq', { type: 'result' }, [
      { name: 'query', attrs: { xmlns: NS_DISCO_INFO }, children: vars.map(name => ({ name: 'feature', attrs: { var: name } })) },
      { name: 'query', attrs: { xmlns: NS_DISCO_ITEMS } },
    ])
    let xmpp: object
    let sendIQ: ReturnType<typeof vi.fn<ModuleDependencies['sendIQ']>>
    let emitSDK: ReturnType<typeof vi.fn>
    let discovery: Discovery
    const published = (name: string) => emitSDK.mock.calls.filter(([event]) => event === name).map(([, payload]) => payload)
    const resume = async () => {
      xmpp = {}
      await engine.handleConnectionSuccess(true, undefined, 5_000)
      await vi.waitFor(() => expect(sendIQ.mock.results.every(result => result.type === 'return')).toBe(true))
      await new Promise(resolve => setTimeout(resolve, 0))
    }

    beforeEach(() => {
      localStorageMock.setItem(`fluux:cache-marker:${jid}`, '123')
      xmpp = {}
      sendIQ = vi.fn()
      emitSDK = vi.fn((event: string, payload: { service: never }) => {
        if (event === 'connection:http-upload-service') stores.connection.getHttpUploadService.mockReturnValue(payload.service)
      })
      discovery = new Discovery({ stores, getCurrentJid: () => jid, getXmpp: () => xmpp, sendIQ, emitSDK } as unknown as ModuleDependencies)
      engine = new SessionLifecycleEngine({
        ...modules, discovery, getStores: () => stores, getCurrentJid: () => jid, getXmpp: () => xmpp,
        ensureE2EEManager, sendStanza: vi.fn().mockResolvedValue(undefined), emitSDK: vi.fn(), emitOnline, emitSessionPhase,
        emitFreshSessionInputsReady, emitFreshSessionDiscoverySettled, emitConversationListReady, connectPresence,
      } as unknown as SessionLifecycleDeps)
    })

    it('are asked for again when the stream resumes', async () => {
      sendIQ.mockReturnValue(new Promise(() => {}))
      void discovery.discoverHttpUploadService()
      void discovery.discoverMAMSearchCapability()
      sendIQ.mockResolvedValue(features(NS_HTTP_UPLOAD, NS_FULLTEXT))
      await resume()

      expect(published('connection:http-upload-service')).toEqual([{ service: expect.objectContaining({ jid: 'example.com' }) }])
      expect(published('connection:history-search')).toEqual([{ supported: true }])
    })

    it('are asked for after a reload that resumes the stream', async () => {
      sendIQ.mockResolvedValue(features(NS_HTTP_UPLOAD, NS_FULLTEXT))
      await resume()

      expect(published('connection:http-upload-service')).toHaveLength(1)
      expect(published('connection:history-search')).toEqual([{ supported: true }])
    })

    it.each([
      { name: 'offers them', vars: [NS_HTTP_UPLOAD, NS_FULLTEXT] },
      { name: 'does not offer them', vars: ['urn:xmpp:ping'] },
    ])('are not asked for again once the server answered that it $name', async ({ vars }) => {
      sendIQ.mockResolvedValue(features(...vars))
      await discovery.discoverHttpUploadService()
      await discovery.discoverMAMSearchCapability()
      sendIQ.mockClear()
      await resume()

      expect(sendIQ).not.toHaveBeenCalled()
    })

    it('are asked for again after a request timed out on the same connection', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      sendIQ.mockRejectedValue(Object.assign(new Error(''), { name: 'TimeoutError' }))
      await discovery.discoverHttpUploadService()
      await discovery.discoverMAMSearchCapability()
      sendIQ.mockResolvedValue(features(NS_HTTP_UPLOAD, NS_FULLTEXT))
      await resume()

      expect(published('connection:http-upload-service').at(-1)).toEqual({ service: expect.objectContaining({ jid: 'example.com' }) })
      expect(published('connection:history-search').at(-1)).toEqual({ supported: true })
    })
  })

  it('increments the session generation on each connection so a stale run can bail', async () => {
    await engine.handleConnectionSuccess(false)
    await engine.handleConnectionSuccess(false)
    // Two connections → generation advanced twice; roster fetched once per fresh pass.
    expect(modules.roster.fetchRoster).toHaveBeenCalledTimes(2)
  })

  describe('voice state at the session membership boundary', () => {
    const roomJid = 'room@conference.example.com'
    const request = { roomJid, id: 'voice-1', jid: 'visitor@example.com/mobile', nick: 'Visitor' }
    const previousRooms = [{ jid: roomJid, nickname: 'Mod', autojoin: true }]

    beforeEach(() => {
      roomStore.getState().addRoom(createMockRoom(roomJid, { joined: true, autojoin: true }))
      eventsStore.getState().addVoiceRequest(request)
      eventsStore.getState().setVoiceRequestStatus(roomJid, {
        status: 'error', error: 'Forbidden', requestId: request.id,
      })
      eventsStore.getState().setVoiceRequestStatus('other@conference.example.com', { status: 'sent' })
      modules.muc.fetchBookmarks.mockResolvedValue({
        roomsToAutojoin: [{ jid: roomJid, nick: 'Mod' }], allRoomJids: [roomJid],
      })
      modules.muc.queryRoomFeatures.mockResolvedValue({ isNonAnonymous: true, isPrivate: false })
    })

    it('clears voice state when a fresh session resets a room that privacy prevents rejoining', async () => {
      eventsStore.getState().addSubscriptionRequest('contact@example.com')
      const subscriptions = eventsStore.getState().subscriptionRequests

      await engine.handleConnectionSuccess(false, previousRooms)
      await vi.waitFor(() => expect(stores.room.isNonAnonymousRoomAcknowledged).toHaveBeenCalledWith(roomJid))

      expect(roomStore.getState().getRoom(roomJid)?.joined).toBe(false)
      expect(modules.muc.autojoinRoom).not.toHaveBeenCalled()
      expect(modules.muc.rejoinActiveRooms).not.toHaveBeenCalled()
      expect(eventsStore.getState()).toMatchObject({ voiceRequests: [], voiceRequestStatuses: {} })
      expect(eventsStore.getState().subscriptionRequests).toBe(subscriptions)
    })

    it.each([5_000, 180_000])('preserves voice state after successful resumption with a %i ms disconnect', async disconnectDurationMs => {
      localStorageMock.setItem('fluux:cache-marker:me@example.com/web', '123')
      const { voiceRequests, voiceRequestStatuses } = eventsStore.getState()

      await engine.handleConnectionSuccess(true, previousRooms, disconnectDurationMs)

      expect(engine.isSmResumed()).toBe(true)
      expect(roomStore.getState().getRoom(roomJid)?.joined).toBe(true)
      expect(eventsStore.getState().voiceRequests).toBe(voiceRequests)
      expect(eventsStore.getState().voiceRequestStatuses).toBe(voiceRequestStatuses)
    })
  })

  it('FLM-269 keeps autojoin pending behind active rejoins and privacy discovery, then clears a skipped join', async () => {
    const active = createMockRoom('active@conference.example.com', { joined: true })
    const bookmark = createMockRoom('bookmarked@conference.example.com', { joined: false, autojoin: true })
    roomStore.getState().addRoom(active)
    roomStore.getState().addRoom(bookmark)
    modules.muc.fetchBookmarks.mockResolvedValue({
      roomsToAutojoin: [{ jid: bookmark.jid, nick: bookmark.nickname }], allRoomJids: [bookmark.jid],
    })
    let finishRejoin!: () => void
    modules.muc.rejoinActiveRooms.mockImplementationOnce(() => new Promise<void>(resolve => { finishRejoin = resolve }))
    let finishDiscovery!: (value: unknown) => void
    modules.muc.queryRoomFeatures.mockImplementationOnce(() => new Promise(resolve => { finishDiscovery = resolve }))
    const setup = engine.handleConnectionSuccess(false, [active])
    await vi.waitFor(() => expect(modules.muc.rejoinActiveRooms).toHaveBeenCalled())
    expect(roomStore.getState().getRoom(bookmark.jid)?.isJoining).toBe(true)
    expect(modules.muc.queryRoomFeatures).not.toHaveBeenCalled()
    finishRejoin()
    await setup
    expect(roomStore.getState().getRoom(bookmark.jid)?.isJoining).toBe(true)
    finishDiscovery({ isNonAnonymous: true, isPrivate: false })
    await vi.waitFor(() => expect(roomStore.getState().getRoom(bookmark.jid)?.isJoining).toBe(false))
    expect(modules.muc.autojoinRoom).not.toHaveBeenCalled()
  })

  // FLM-354 G1: the old fresh chain must release work it still owns after
  // either abort checkpoint, even when a short SM resume changes generation.
  it.each([
    ['active-rejoin', 'disconnect'], ['active-rejoin', 'sm-resume'],
    ['discovery', 'disconnect'], ['discovery', 'sm-resume'],
  ] as const)('G1 releases an abandoned queue at %s after %s', async (checkpoint, interruption) => {
    const active = createMockRoom('active@conference.example.com', { joined: true })
    const bookmark = createMockRoom('bookmarked@conference.example.com', { joined: false, autojoin: true })
    roomStore.getState().addRoom(active)
    roomStore.getState().addRoom(bookmark)
    modules.muc.fetchBookmarks.mockResolvedValue({
      roomsToAutojoin: [{ jid: bookmark.jid, nick: bookmark.nickname }], allRoomJids: [bookmark.jid],
    })
    let release!: () => void
    if (checkpoint === 'active-rejoin') {
      modules.muc.rejoinActiveRooms.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
    } else {
      modules.muc.queryRoomFeatures.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(null) }))
    }
    const setup = engine.handleConnectionSuccess(false, [active])
    await vi.waitFor(() => expect(checkpoint === 'active-rejoin' ? modules.muc.rejoinActiveRooms : modules.muc.queryRoomFeatures).toHaveBeenCalled())
    const before = roomStore.getState().getRoom(bookmark.jid)?.isJoining
    expect(before).toBe(true)
    if (interruption === 'sm-resume') {
      localStorageMock.setItem('fluux:cache-marker:me@example.com/web', '123')
      await engine.handleConnectionSuccess(true, undefined, 5_000)
      expect(engine.isSmResumed()).toBe(true)
    } else {
      stores.connection.getStatus.mockReturnValue('disconnected')
    }
    release()
    await setup
    await vi.waitFor(() => expect(roomStore.getState().getRoom(bookmark.jid)?.isJoining).toBe(false))
    expect(modules.muc.autojoinRoom).not.toHaveBeenCalled()
    console.info('G1 queue state', JSON.stringify({ checkpoint, interruption, before, after: roomStore.getState().getRoom(bookmark.jid)?.isJoining, autojoinCalls: modules.muc.autojoinRoom.mock.calls.length }))
  })

  it('G1 leaves a newer fresh-session queue intact when the old discovery completes', async () => {
    const bookmark = createMockRoom('bookmarked@conference.example.com', { joined: false, autojoin: true })
    roomStore.getState().addRoom(bookmark)
    modules.muc.fetchBookmarks.mockResolvedValue({
      roomsToAutojoin: [{ jid: bookmark.jid, nick: bookmark.nickname }], allRoomJids: [bookmark.jid],
    })
    let oldDiscovery!: (value: unknown) => void
    let newDiscovery!: (value: unknown) => void
    modules.muc.queryRoomFeatures
      .mockImplementationOnce(() => new Promise(resolve => { oldDiscovery = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { newDiscovery = resolve }))
    await engine.handleConnectionSuccess(false)
    const oldRelease = modules.muc.queueRoomJoin.mock.results[0].value
    await engine.handleConnectionSuccess(false)
    oldDiscovery(null)
    await vi.waitFor(() => expect(oldRelease).toHaveBeenCalled())
    expect(roomStore.getState().getRoom(bookmark.jid)?.isJoining).toBe(true)
    // A deliberate privacy skip releases the new owner's queue, not the old one.
    newDiscovery({ isNonAnonymous: true, isPrivate: false })
    await vi.waitFor(() => expect(roomStore.getState().getRoom(bookmark.jid)?.isJoining).toBe(false))
    expect(modules.muc.autojoinRoom).not.toHaveBeenCalled()
  })

  // Issue #37: a bookmark discovered after a resumed session (added on another
  // client while away) passes the same real-JID exposure gate as a fresh session.
  describe('real-JID exposure gate on bookmark autojoin', () => {
    const bookmark = { jid: 'exposed@conference.localhost', nick: 'alice' }
    // disco#info readings from an ejabberd room with anonymous=false / true.
    const nonAnonymousPublic = {
      supportsMAM: true, supportsReactions: true, supportsHats: true, isNonAnonymous: true,
      isPrivate: false, isIrcGateway: false, supportsModeration: true, name: 'Exposed room',
    }
    const semiAnonymousPublic = { ...nonAnonymousPublic, isNonAnonymous: false, name: 'Safe room' }

    const connect = async (session: 'fresh' | 'resumed') => {
      if (session === 'fresh') return engine.handleConnectionSuccess(false)
      localStorageMock.setItem('fluux:cache-marker:me@example.com/web', '123')
      // A long disconnect refreshes bookmarks on resumption.
      await engine.handleConnectionSuccess(true, undefined, 180_000)
      expect(engine.isSmResumed()).toBe(true)
    }

    beforeEach(() => {
      roomStore.getState().addRoom(createMockRoom(bookmark.jid, { joined: false, autojoin: true, nickname: bookmark.nick }))
      modules.muc.fetchBookmarks.mockResolvedValue({ roomsToAutojoin: [bookmark], allRoomJids: [bookmark.jid] })
    })

    it.each(['fresh', 'resumed'] as const)('%s session leaves an unacknowledged non-anonymous public room unjoined', async session => {
      modules.muc.queryRoomFeatures.mockResolvedValue(nonAnonymousPublic)

      await connect(session)
      await vi.waitFor(() => expect(stores.room.isNonAnonymousRoomAcknowledged).toHaveBeenCalledWith(bookmark.jid))

      expect(modules.muc.autojoinRoom).not.toHaveBeenCalled()
      expect(roomStore.getState().getRoom(bookmark.jid)).toMatchObject({ joined: false, isJoining: false })
    })

    it.each([
      ['fresh', 'acknowledged non-anonymous', nonAnonymousPublic, true],
      ['resumed', 'acknowledged non-anonymous', nonAnonymousPublic, true],
      ['fresh', 'semi-anonymous', semiAnonymousPublic, false],
      ['resumed', 'semi-anonymous', semiAnonymousPublic, false],
    ] as const)('%s session autojoins a public room that is %s, with its discovered features', async (session, _kind, features, acknowledged) => {
      modules.muc.queryRoomFeatures.mockResolvedValue(features)
      stores.room.isNonAnonymousRoomAcknowledged.mockReturnValue(acknowledged)

      await connect(session)
      await vi.waitFor(() => expect(modules.muc.autojoinRoom).toHaveBeenCalled())

      expect(modules.muc.autojoinRoom).toHaveBeenCalledWith(bookmark.jid, bookmark.nick, { password: undefined, knownFeatures: features })
    })
  })

  // Issue #1126: unattended rejoining of a password-protected room depends on
  // the bookmark's password reaching the join on connect.
  it('autojoins a bookmarked room with its stored password', async () => {
    modules.muc.fetchBookmarks.mockResolvedValue({
      roomsToAutojoin: [{ jid: 'secret@conference.example.com', nick: 'mynick', password: 'from-bookmark' }],
      allRoomJids: ['secret@conference.example.com'],
    })

    await engine.handleConnectionSuccess(false)
    // The autojoin runs in a detached async task after a disco#info probe.
    await vi.waitFor(() => expect(modules.muc.autojoinRoom).toHaveBeenCalled())

    expect(modules.muc.autojoinRoom).toHaveBeenCalledWith(
      'secret@conference.example.com',
      'mynick',
      expect.objectContaining({ password: 'from-bookmark' })
    )
  })

  // Source: a room's Siri suggestion tapped on a closed iOS app opened the
  // conversation list: the app checked it once the roster had loaded, before
  // the bookmarks brought the room. The app waits for this flag instead.
  describe('bookmarksLoaded', () => {
    beforeEach(() => {
      stores.room.markBookmarksLoaded.mockImplementation(() => roomStore.getState().markBookmarksLoaded())
    })

    it('is set by a fresh session once its bookmark fetch has answered, not before', async () => {
      let answer!: (value: { roomsToAutojoin: never[]; allRoomJids: string[] }) => void
      modules.muc.fetchBookmarks.mockReturnValue(new Promise((resolve) => { answer = resolve }))

      const done = engine.handleConnectionSuccess(false)
      await vi.waitFor(() => expect(modules.muc.fetchBookmarks).toHaveBeenCalled())
      expect(modules.roster.fetchRoster).toHaveBeenCalled()
      expect(roomStore.getState().bookmarksLoaded).toBe(false)

      answer({ roomsToAutojoin: [], allRoomJids: ['team@conference.example.com'] })
      await done
      expect(roomStore.getState().bookmarksLoaded).toBe(true)
    })

    it('is set by a stream resume that keeps its rooms without fetching bookmarks', async () => {
      localStorageMock.setItem('fluux:cache-marker:me@example.com/web', '123')

      await engine.handleConnectionSuccess(true, undefined, 5_000)

      expect(modules.muc.fetchBookmarks).not.toHaveBeenCalled()
      expect(roomStore.getState().bookmarksLoaded).toBe(true)
    })
  })

  describe('refreshConversationList', () => {
    it.each(['reconnect', 'readback'] as const)('merges the current %s list and reports its source', async source => {
      const list = [{ jid: 'alice@example.com', archived: true }]
      modules.conversationSync.fetchConversations.mockResolvedValue(list)

      expect(await engine.refreshConversationList(source === 'readback' ? source : undefined)).toBe(true)

      const batch = [{ id: 'alice@example.com', name: 'alice', type: 'chat', archived: true }]
      if (source === 'readback') expect(stores.chat.mergeServerConversations).toHaveBeenCalledExactlyOnceWith(batch, true)
      else expect(stores.chat.mergeServerConversations).toHaveBeenCalledExactlyOnceWith(batch)
      expect(emitConversationListReady).toHaveBeenCalledExactlyOnceWith(list, source)
    })

    it('keeps a live list that arrived while the fetch was pending', async () => {
      let answer!: (list: Array<{ jid: string; archived: boolean }>) => void
      modules.conversationSync.fetchConversations.mockReturnValue(new Promise((resolve) => { answer = resolve }))

      const refresh = engine.refreshConversationList()
      engine.mergeServerConversations([{ jid: 'alice@example.com', archived: false }])
      answer([{ jid: 'alice@example.com', archived: true }])
      expect(await refresh).toBe(false)

      expect(stores.chat.mergeServerConversations).toHaveBeenCalledTimes(1)
      expect(stores.chat.mergeServerConversations).toHaveBeenCalledWith([
        { id: 'alice@example.com', name: 'alice', type: 'chat', archived: false },
      ])
    })

    it('merges nothing when the server gives no list', async () => {
      modules.conversationSync.fetchConversations.mockResolvedValue(null)

      expect(await engine.refreshConversationList()).toBe(false)

      expect(stores.chat.mergeServerConversations).not.toHaveBeenCalled()
    })
  })

  it.each(['resumed refresh', 'fresh setup', 'live overlap'] as const)('publishes Unarchive made during %s without dropping untouched server flags', async (path) => {
    vi.useFakeTimers()
    chatStore.getState().reset()
    connectionStore.getState().setStatus('online')
    const client = createMockClient()
    const publish = vi.fn().mockResolvedValue(undefined)
    Object.assign(client.internal, { conversationSync: { publishConversations: publish } })
    const cleanupSync = setupConversationSyncSideEffects(client)
    const bob = 'bob@example.com'
    const carol = 'carol@example.com'
    const serverList = [{ jid: bob, archived: true }, { jid: carol, archived: true }]
    try {
      chatStore.getState().addConversation({ id: bob, name: 'Bob', type: 'chat', unreadCount: 0 })
      chatStore.getState().archiveConversation(bob)
      chatStore.getState().addConversation({ id: carol, name: 'Carol', type: 'chat', unreadCount: 0 })
      const bindings = createDefaultStoreBindings()
      stores.chat.beginReconnectArchiveCapture.mockImplementation(bindings.chat.beginReconnectArchiveCapture!)
      stores.chat.mergeServerConversations.mockImplementation(bindings.chat.mergeServerConversations)
      emitConversationListReady.mockImplementation((list, fromFetch) => client._emit('conversationListReady', list, fromFetch))
      emitSessionPhase.mockImplementation(phase => client._emit('sessionPhase', phase))
      let finish!: () => void
      const delayed = new Promise<void>(resolve => { finish = resolve })
      let setup: Promise<void | boolean>
      if (path === 'fresh setup') {
        modules.roster.fetchRoster.mockReturnValue(delayed)
        modules.conversationSync.fetchConversations.mockResolvedValue(serverList)
        setup = engine.handleConnectionSuccess(false)
      } else {
        const fetched = path === 'live overlap' ? [{ jid: bob, archived: true }, { jid: carol, archived: false }] : serverList
        modules.conversationSync.fetchConversations.mockReturnValue(delayed.then(() => fetched))
        setup = engine.refreshConversationList()
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(modules.conversationSync.fetchConversations).toHaveBeenCalledTimes(1)

      if (path === 'resumed refresh') {
        chatStore.getState().addMessage({
          type: 'chat', id: 'new-message', stanzaId: undefined, originId: undefined, conversationId: bob, from: bob,
          body: 'New message', timestamp: new Date(Date.now() + 1_000), isOutgoing: false,
        })
        expect(chatStore.getState().conversationSidebarIds()).toContain(bob)
      }
      chatStore.getState().unarchiveConversation(bob)
      expect(chatStore.getState().conversationSidebarIds()).toContain(bob)
      if (path === 'live overlap') {
        engine.mergeServerConversations(serverList)
        expect(chatStore.getState().conversationSidebarIds()).toEqual([bob])
        expect(chatStore.getState().archivedConversationSidebarIds()).toEqual([carol])
      }
      finish()
      await setup
      if (path === 'live overlap') {
        expect(emitConversationListReady).toHaveBeenCalledExactlyOnceWith(serverList)
        engine.mergeServerConversations(serverList)
      } else {
        expect(emitConversationListReady).toHaveBeenCalledExactlyOnceWith(serverList, 'reconnect')
      }

      expect(chatStore.getState().conversationSidebarIds()).toEqual([bob])
      expect(chatStore.getState().archivedConversationSidebarIds()).toEqual([carol])
      expect(chatStore.getState().conversationMeta.get(bob)?.archivedAt).toBeUndefined()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledExactlyOnceWith([
        { jid: bob, archived: false }, { jid: carol, archived: true },
      ])

      engine.mergeServerConversations(serverList)
      expect(chatStore.getState().archivedConversationSidebarIds()).toContain(bob)
    } finally {
      cleanupSync()
      chatStore.getState().reset()
      connectionStore.getState().reset()
      vi.useRealTimers()
    }
  })

  it.each(['fresh', 'resumed'] as const)('lets a current %s list read confirm a pending edit', async path => {
    const bob = 'bob@example.com'
    const active = [{ jid: bob, archived: false }]
    const archived = [{ jid: bob, archived: true }]
    const bindings = createDefaultStoreBindings()
    stores.chat.beginReconnectArchiveCapture.mockImplementation(bindings.chat.beginReconnectArchiveCapture!)
    stores.chat.mergeServerConversations.mockImplementation(bindings.chat.mergeServerConversations)
    chatStore.getState().reset()
    const client = createMockClient()
    const cleanupSync = setupConversationSyncSideEffects(client)
    emitConversationListReady.mockImplementation((...args) => client._emit('conversationListReady', ...args))
    try {
      engine.mergeServerConversations(archived)
      const originalCapture = chatStore.getState().beginReconnectArchiveCapture()
      chatStore.getState().unarchiveConversation(bob)
      let answer!: (list: typeof active) => void
      modules.conversationSync.fetchConversations.mockReturnValue(new Promise(resolve => { answer = resolve }))
      const setup = path === 'fresh' ? engine.handleConnectionSuccess(false) : engine.refreshConversationList()
      await vi.waitFor(() => expect(modules.conversationSync.fetchConversations).toHaveBeenCalledOnce())
      chatStore.getState().archiveConversation(bob)
      chatStore.getState().unarchiveConversation(bob)
      answer(active)
      await setup
      originalCapture.finish()

      engine.mergeServerConversations(archived)
      expect(chatStore.getState().archivedConversationSidebarIds()).toEqual([bob])
    } finally {
      cleanupSync()
      chatStore.getState().reset()
    }
  })

  describe('freshSessionDiscoverySettled', () => {
    const pending = () => {
      let resolve!: () => void
      const promise = new Promise<void>(done => { resolve = done })
      return { promise, resolve }
    }
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('does not announce pending discovery and announces it once after completion', async () => {
      const reply = pending()
      modules.discovery.fetchServerInfo.mockReturnValue(reply.promise)
      await engine.handleConnectionSuccess(false)
      expect(emitFreshSessionDiscoverySettled).not.toHaveBeenCalled()
      reply.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(emitFreshSessionDiscoverySettled).toHaveBeenCalledTimes(1)
    })

    it('announces failed discovery without preventing input readiness', async () => {
      modules.discovery.fetchServerInfo.mockRejectedValue(new Error('fixture discovery failed'))
      await engine.handleConnectionSuccess(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(emitFreshSessionDiscoverySettled).toHaveBeenCalledTimes(1)
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
    })

    it('ignores an older session completion while the current discovery is still pending', async () => {
      const old = pending()
      const current = pending()
      modules.discovery.fetchServerInfo.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
      await engine.handleConnectionSuccess(false)
      await engine.handleConnectionSuccess(false)
      old.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(emitFreshSessionDiscoverySettled).not.toHaveBeenCalled()
      current.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(emitFreshSessionDiscoverySettled).toHaveBeenCalledTimes(1)
    })

    it('ignores discovery that finishes after transport loss', async () => {
      const reply = pending()
      modules.discovery.fetchServerInfo.mockReturnValue(reply.promise)
      await engine.handleConnectionSuccess(false)
      stores.connection.getStatus.mockReturnValue('reconnecting')
      reply.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(emitFreshSessionDiscoverySettled).not.toHaveBeenCalled()
    })
  })

  describe('freshSessionInputsReady', () => {
    // Background archive sync waits on this signal. Every path below uses
    // fetches that are genuinely slow or genuinely failing under fake timers:
    // an immediate mock reply cannot tell a signal that waited for its inputs
    // from one that fired regardless.
    const MARKER = 'fluux:cache-marker:me@example.com/web'
    const order = (fn: ReturnType<typeof vi.fn>) => fn.mock.invocationCallOrder[0]
    const after = <T,>(ms: number, value: T) =>
      () => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms))
    const failAfter = (ms: number, message: string) =>
      () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms))

    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('fires after the server list is merged, and merges it with roster names even when the list answers first', async () => {
      let rosterLoaded = false
      modules.roster.fetchRoster.mockImplementation(() =>
        new Promise<void>((resolve) => setTimeout(() => { rosterLoaded = true; resolve() }, 10_000)))
      modules.conversationSync.fetchConversations.mockImplementation(after(1_000, [
        { jid: 'alice@example.com', archived: false },
      ]))
      stores.roster.getContact.mockImplementation((jid: string) =>
        rosterLoaded && jid === 'alice@example.com'
          ? { jid, name: 'Alice Smith', presence: 'online', subscription: 'both' } as Contact
          : undefined)

      const done = engine.handleConnectionSuccess(false)
      await vi.advanceTimersByTimeAsync(5_000)
      // The list is in, the roster is not: nothing merged yet.
      expect(stores.chat.mergeServerConversations).not.toHaveBeenCalled()
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(6_000)
      await done

      expect(stores.chat.mergeServerConversations).toHaveBeenCalledWith([
        { id: 'alice@example.com', name: 'Alice Smith', type: 'chat', archived: false },
      ])
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      expect(order(stores.chat.mergeServerConversations)).toBeLessThan(order(emitFreshSessionInputsReady))
      expect(order(modules.discovery.fetchServerInfo)).toBeLessThan(order(emitFreshSessionInputsReady))
      expect(localStorageMock.getItem(MARKER)).toEqual(expect.any(String))
    })

    it('fires once when the conversation-list fetch times out, and setup carries on', async () => {
      modules.conversationSync.fetchConversations.mockImplementation(failAfter(15_000, 'list timeout'))

      const done = engine.handleConnectionSuccess(false)
      await vi.advanceTimersByTimeAsync(14_000)
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)
      await done

      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      expect(stores.chat.mergeServerConversations).not.toHaveBeenCalled()
      expect(modules.muc.discoverMucService).toHaveBeenCalledTimes(1)
    })

    it('signals settled inputs before rejecting a roster timeout without a cache marker', async () => {
      modules.roster.fetchRoster.mockImplementation(failAfter(15_000, 'roster timeout'))
      modules.conversationSync.fetchConversations.mockImplementation(after(2_000, [
        { jid: 'alice@example.com', archived: true },
      ]))

      const done = engine.handleConnectionSuccess(false)
      const outcome = done.then(() => 'resolved', (e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(14_000)
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)

      expect(await outcome).toBe('roster timeout')
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      expect(localStorageMock.getItem(MARKER)).toBeNull()
      expect(stores.chat.mergeServerConversations).toHaveBeenCalledWith([
        { id: 'alice@example.com', name: 'alice', type: 'chat', archived: true },
      ])
      expect(modules.muc.discoverMucService).not.toHaveBeenCalled()
    })

    it('starts archive sync with the merged list before a timed-out roster rejects the session', async () => {
      const client = createMockClient()
      chatStore.getState().reset()
      connectionStore.getState().reset()
      const cleanup = setupBackgroundSyncSideEffects(client)
      try {
        connectionStore.getState().setStatus('online')
        emitSessionPhase.mockImplementation((phase) => client._emit('sessionPhase', phase))
        connectionStore.getState().setServerInfo({ identities: [], domain: 'example.com', features: [NS_MAM] })
        const seen = vi.fn()
        client.internal.mam.catchUpAllConversations.mockImplementation(async () => {
          seen([...chatStore.getState().conversationEntities.keys()])
        })
        stores.chat.mergeServerConversations.mockImplementation(batch => chatStore.getState().mergeServerConversations(batch))
        emitFreshSessionInputsReady.mockImplementation((generation) => client._emit('freshSessionInputsReady', generation))
        modules.roster.fetchRoster.mockImplementation(failAfter(15_000, 'roster timeout'))
        modules.conversationSync.fetchConversations.mockImplementation(after(2_000, [
          { jid: 'alice@example.com', archived: false },
        ]))
        const done = engine.handleConnectionSuccess(false).catch((error: Error) => error.message)
        await vi.advanceTimersByTimeAsync(14_000)
        expect(client.internal.mam.catchUpAllConversations).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(2_000)
        expect(await done).toBe('roster timeout')
        expect(seen).toHaveBeenCalledExactlyOnceWith(['alice@example.com'])
        expect(localStorageMock.getItem(MARKER)).toBeNull()
      } finally {
        cleanup()
        chatStore.getState().reset()
        connectionStore.getState().reset()
      }
    })

    it('abandons remaining setup at its deadline after signalling inputs while live', async () => {
      // Each fetch stays within its own IQ timeout; together they pass 30 s.
      modules.roster.fetchRoster.mockImplementation(after(14_000, undefined))
      modules.roster.sendInitialPresence.mockImplementation(after(4_000, undefined))
      modules.muc.fetchBookmarks.mockImplementation(after(14_000, {
        roomsToAutojoin: [{ jid: 'room@conference.example.com', nick: 'me' }], allRoomJids: [],
      }))
      modules.conversationSync.fetchConversations.mockImplementation(after(1_000, [
        { jid: 'alice@example.com', archived: false },
      ]))

      const done = engine.handleConnectionSuccess(false)
      const outcome = done.then(() => 'resolved', (e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      emitFreshSessionInputsReady.mockClear()
      await vi.advanceTimersByTimeAsync(15_500)
      expect(await outcome).toMatch(/timed out after 30s/)
      expect(localStorageMock.getItem(MARKER)).toBeNull()

      await vi.advanceTimersByTimeAsync(5_000)
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      expect(modules.muc.autojoinRoom).not.toHaveBeenCalled()
      expect(modules.muc.queryRoomFeatures).not.toHaveBeenCalled()
      expect(modules.muc.discoverMucService).not.toHaveBeenCalled()
      // The list had arrived while the session was still current.
      expect(stores.chat.mergeServerConversations).toHaveBeenCalledTimes(1)
    })

    it('on a cache-cleared SM resume, emits online before setup and ready after it', async () => {
      localStorageMock.removeItem(MARKER)
      modules.roster.fetchRoster.mockImplementation(after(3_000, undefined))

      const done = engine.handleConnectionSuccess(true)
      await vi.advanceTimersByTimeAsync(100)
      expect(emitOnline).toHaveBeenCalledTimes(1)
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(3_000)
      await done

      expect(modules.roster.fetchRoster).toHaveBeenCalledTimes(1)
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      expect(order(emitOnline)).toBeLessThan(order(emitFreshSessionInputsReady))
      expect(localStorageMock.getItem(MARKER)).toEqual(expect.any(String))
    })

    it('on a cache-cleared SM resume whose roster times out, fails the session and writes no marker', async () => {
      localStorageMock.removeItem(MARKER)
      modules.roster.fetchRoster.mockImplementation(failAfter(15_000, 'roster timeout'))

      const done = engine.handleConnectionSuccess(true)
      const outcome = done.then(() => 'resolved', (e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(14_000)
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_000)

      expect(await outcome).toBe('roster timeout')
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      // No marker: the next connection, resumed or not, repeats fresh setup.
      expect(localStorageMock.getItem(MARKER)).toBeNull()
    })

    it('does not certify offline bookmark completion and upgrades the next SM resume', async () => {
      modules.roster.fetchRoster.mockImplementation(after(1_000, undefined))
      modules.conversationSync.fetchConversations.mockImplementation(after(1_000, [
        { jid: 'alice@example.com', archived: true },
      ]))
      modules.muc.fetchBookmarks.mockImplementationOnce(() =>
        failAfter(15_000, 'bookmark timeout')().catch(() => ({ roomsToAutojoin: [], allRoomJids: [] })))

      const done = engine.handleConnectionSuccess(false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(modules.muc.fetchBookmarks).toHaveBeenCalledTimes(1)
      stores.connection.getStatus.mockReturnValue('reconnecting')
      emitFreshSessionInputsReady.mockClear()
      await vi.advanceTimersByTimeAsync(15_000)
      await done

      expect(localStorageMock.getItem(MARKER)).toBeNull()
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      expect(modules.muc.discoverMucService).not.toHaveBeenCalled()

      stores.connection.getStatus.mockReturnValue('online')
      const resumed = engine.handleConnectionSuccess(true)
      await vi.advanceTimersByTimeAsync(2_000)
      await resumed
      expect(emitOnline).toHaveBeenCalledTimes(1)
      expect(modules.roster.fetchRoster).toHaveBeenCalledTimes(2)
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      expect(localStorageMock.getItem(MARKER)).toEqual(expect.any(String))
    })

    it('does not emit readiness when inputs settle after transport loss', async () => {
      modules.roster.fetchRoster.mockImplementation(after(10_000, undefined))
      modules.conversationSync.fetchConversations.mockImplementation(after(1_000, [
        { jid: 'alice@example.com', archived: true },
      ]))
      const done = engine.handleConnectionSuccess(false)
      await vi.advanceTimersByTimeAsync(2_000)
      stores.connection.getStatus.mockReturnValue('reconnecting')
      await vi.advanceTimersByTimeAsync(9_000)
      await done
      expect(stores.chat.mergeServerConversations).not.toHaveBeenCalled()
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      expect(localStorageMock.getItem(MARKER)).toBeNull()
    })

    it('waits for a slower list after the roster fails before signalling or rejecting', async () => {
      modules.roster.fetchRoster.mockImplementation(failAfter(5_000, 'roster failed'))
      modules.conversationSync.fetchConversations.mockImplementation(after(10_000, [
        { jid: 'alice@example.com', archived: true },
      ]))
      const outcome = vi.fn()
      const done = engine.handleConnectionSuccess(false).then(outcome, outcome)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(outcome).not.toHaveBeenCalled()
      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5_000)
      await done
      expect(stores.chat.mergeServerConversations).toHaveBeenCalledWith([
        { id: 'alice@example.com', name: 'alice', type: 'chat', archived: true },
      ])
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
      expect(order(stores.chat.mergeServerConversations)).toBeLessThan(order(emitFreshSessionInputsReady))
      expect(order(emitFreshSessionInputsReady)).toBeLessThan(order(outcome))
      expect(outcome).toHaveBeenCalledWith(new Error('roster failed'))
      expect(localStorageMock.getItem(MARKER)).toBeNull()
    })

    it('does not fire on a plain SM resume', async () => {
      localStorageMock.setItem(MARKER, '123')

      const done = engine.handleConnectionSuccess(true)
      await vi.advanceTimersByTimeAsync(100)
      await done

      expect(emitFreshSessionInputsReady).not.toHaveBeenCalled()
      expect(modules.roster.fetchRoster).not.toHaveBeenCalled()
    })

    it('does not fire for a session superseded mid-chain', async () => {
      modules.roster.fetchRoster.mockImplementationOnce(after(10_000, undefined))
      const first = engine.handleConnectionSuccess(false)
      await vi.advanceTimersByTimeAsync(1_000)

      // A second connection supersedes the first while its roster is in flight.
      const second = engine.handleConnectionSuccess(false)
      await vi.advanceTimersByTimeAsync(100)
      await second
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(10_000)
      await first
      expect(emitFreshSessionInputsReady).toHaveBeenCalledTimes(1)
    })
  })

  it('merges the server conversation list through the injected chat binding', () => {
    stores.roster.getContact.mockReturnValue(undefined)

    engine.mergeServerConversations([
      { jid: 'alice@example.com', archived: true },
      { jid: 'bob@example.com', archived: false },
    ])

    expect(stores.chat.mergeServerConversations).toHaveBeenCalledTimes(1)
    const batch = stores.chat.mergeServerConversations.mock.calls[0][0]
    expect(batch).toEqual([
      { id: 'alice@example.com', name: 'alice', type: 'chat', archived: true },
      { id: 'bob@example.com', name: 'bob', type: 'chat', archived: false },
    ])
  })
})
