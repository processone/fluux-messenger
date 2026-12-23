/**
 * Session-lifecycle engine.
 *
 * Owns everything that runs after a successful connection: routing to the
 * SM-resumption or fresh-session path, the monotonic session-generation guard
 * that lets a stale async chain bail when a newer connection supersedes it, and
 * the merge of the server-side conversation list. This is orchestration logic,
 * not part of the client facade — it coordinates the domain modules but does
 * not need to *be* the client.
 *
 * Its collaborators (the domain modules, the stores, the current identity, and
 * a few client-level operations) are injected. The modules are captured
 * directly because the engine is rebuilt whenever they are (in
 * `XMPPClient.initializeModules`); the churny pieces — stores, current JID,
 * transport — are getters so the engine always sees the live value.
 */
import { xml, Element, Client } from '@xmpp/client'
import type { ClientEvents } from './types/client'
import type { Discovery } from './modules/Discovery'
import type { Admin } from './modules/Admin'
import type { Roster } from './modules/Roster'
import type { MUC } from './modules/MUC'
import type { Profile } from './modules/Profile'
import type { Push } from './modules/Push'
import { type ConversationSync, type SyncedConversation } from './modules/ConversationSync'
import {
  FRESH_SESSION_IQ_TIMEOUT_MS,
  FRESH_SESSION_SETUP_TIMEOUT_MS,
} from './modules/connectionTimeouts'
import { NS_CARBONS, NS_P1_PUSH_WEBPUSH } from './namespaces'
import { getLocalPart } from './jid'
import { logInfo, logWarn } from './logger'
import { getCachedPlatform } from './platform'
import { SDK_VERSION } from '../version'
import { generateUUID } from '../utils/uuid'
import { raceDeadline } from '../utils/deadline'
import { bumpAvatarResumeCount } from '../utils/avatarCache'
import type { StoreBindings, SessionPhase } from './types'
import type { ModuleDependencies } from './modules/BaseModule'
import type { SnapshotRefresh } from './modules/stateSnapshot'

/**
 * Explicit collaborators for {@link SessionLifecycleEngine}. Module instances
 * are captured directly (the engine is reconstructed alongside them); stores /
 * JID / transport are getters so the engine reads the current value rather than
 * a snapshot. Client-level operations the engine cannot own itself are passed
 * as callbacks.
 */
export interface SessionLifecycleDeps {
  discovery: Discovery
  admin: Admin
  roster: Roster
  muc: MUC
  profile: Profile
  push: Push
  conversationSync: ConversationSync
  getStores: () => StoreBindings | null
  getCurrentJid: () => string | null
  getXmpp: () => Client | null
  /** Build/rebuild the E2EEManager for the now-known identity. */
  ensureE2EEManager: () => void
  sendStanza: (stanza: Element) => Promise<void>
  emitSDK: ModuleDependencies['emitSDK']
  /** Emit the public `online` event, for a resumed stream upgraded to a fresh session. */
  emitOnline: () => void
  /** Tell the side effects which phase the session entered. */
  emitSessionPhase: (phase: SessionPhase) => void
  emitFreshSessionInputsReady: (generation: number) => void
  /** Discovery finished, including failure or a response without capability data. */
  emitFreshSessionDiscoverySettled: (generation: number) => void
  emitConversationListReady: ClientEvents['conversationListReady']
  /** Transition the presence machine to connected (`CONNECT`). */
  connectPresence: () => void
}

export class SessionLifecycleEngine {
  /**
   * Monotonically increasing session generation counter. Incremented each time
   * {@link handleConnectionSuccess} runs. Used by the fresh/SM paths to detect
   * stale runs and abort early when a newer connection supersedes the current
   * one (e.g. system sleep during an async chain).
   */
  private sessionGeneration = 0
  private conversationListRevision = 0

  /**
   * Generation whose fresh-session setup exceeded its overall deadline. The
   * transport discards such a session, so the chain still running behind the
   * deadline is stale from that moment: it must not merge, join, emit or
   * write the cache marker. Folding it into {@link isSessionStale} gives the
   * deadline the same effect as a superseding connection, with no per-path
   * guard.
   */
  private abandonedGeneration = -1

  /**
   * Whether the current session was established via SM resumption. Consulted by
   * the client's mucJoined handler to skip the MAM preview fetch that SM replay
   * makes unnecessary.
   */
  private smResumedSession = false

  constructor(private readonly deps: SessionLifecycleDeps) {}

  /** Whether the current session was established via SM resumption. */
  isSmResumed(): boolean {
    return this.smResumedSession
  }

  /**
   * Handle successful connection — dispatches to SM resume or fresh session path.
   */
  async handleConnectionSuccess(
    isResumption: boolean,
    previouslyJoinedRooms?: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }>,
    disconnectDurationMs?: number,
    refresh?: SnapshotRefresh,
  ): Promise<void> {
    // Increment session generation to invalidate any in-progress handleFreshSession/handleSmResumption.
    // If the system sleeps during an await below and a reconnect fires, the new call increments
    // this counter again, causing the stale run to bail out at its next checkpoint.
    let generation = ++this.sessionGeneration

    // The side effects hear the phase before anything else runs, so each starts
    // from the same decision: resumed or fresh. A resumed stream whose local
    // cache was cleared is upgraded below, with a second phase.
    this.deps.emitSessionPhase(isResumption
      ? { kind: 'resumed', generation }
      : { kind: 'fresh', generation, afterResume: false })

    // Session-scoped discovery caches (e.g. the account PEP probe) must not
    // leak across sessions — server capabilities can change between logins.
    this.deps.discovery.resetSessionCache()

    const platform = getCachedPlatform() ?? 'unknown'
    logInfo(`SDK v${SDK_VERSION}, platform: ${platform}, session #${generation}`)

    // Transition presence machine to connected state
    this.deps.connectPresence()

    // Track session type for guards (e.g., skip MAM preview on mucJoined during SM replay)
    this.smResumedSession = isResumption

    // The E2EEManager is tied to a logged-in identity. Construct it the
    // first time we reach `online` (account JID now known), or rebuild it
    // if the previous manager was for a different identity. On a plain
    // SM-resume/reconnect with the same JID we reuse the existing manager
    // so registered plugins stay registered.
    this.deps.ensureE2EEManager()

    if (isResumption) {
      generation = await this.handleSmResumption(generation, previouslyJoinedRooms, disconnectDurationMs, refresh)
    } else {
      await this.handleFreshSession(previouslyJoinedRooms, generation, refresh)
    }

    // Only run post-session tasks if this generation is still current
    if (this.isSessionStale(generation)) return

    // Write cache integrity marker (used to detect cache clear during SM resumption).
    // Written on both fresh and resumed sessions so the marker is always refreshed.
    try {
      const jid = this.deps.getCurrentJid()
      if (jid) {
        localStorage.setItem(`fluux:cache-marker:${jid}`, Date.now().toString())
      }
    } catch { /* ignore storage errors */ }

    // Always re-discover admin commands (lightweight, no MAM)
    this.deps.admin.discoverAdminCommands().catch(() => {})
  }

  /**
   * The cache-integrity marker for `jid`, or a placeholder when storage cannot
   * be read (e.g. SSR): an unreadable store proves nothing about the cache,
   * so it must not trigger the full-sync upgrade.
   */
  private readCacheMarker(jid: string | null): string | null {
    try {
      return jid ? localStorage.getItem(`fluux:cache-marker:${jid}`) : null
    } catch {
      return 'unverifiable'
    }
  }

  /**
   * A setup chain is stale after a newer connection, an abandoned deadline,
   * or transport loss. All async checkpoints share this predicate so offline
   * completion cannot certify the cache or release background work.
   */
  private isSessionStale(generation: number): boolean {
    return this.sessionGeneration !== generation
      || this.abandonedGeneration === generation
      || this.deps.getStores()?.connection.getStatus() !== 'online'
  }

  /**
   * Guard: {@link isSessionStale} with a log line, for the async checkpoints
   * of a setup chain. Same predicate, so a chain abandoned at its deadline
   * bails here exactly like one superseded by a newer connection.
   */
  private isSessionSuperseded(gen: number, checkpoint: string): boolean {
    if (!this.isSessionStale(gen)) return false
    logInfo(`${checkpoint} (session superseded)`)
    return true
  }

  /**
   * SM Resumption path (XEP-0198).
   *
   * When SM resumes successfully, the server replays all undelivered stanzas.
   * No MAM queries, no roster fetch, no carbons enable needed.
   *
   * Send sequence:
   * 1) Send initial presence
   * 2) Send presence probes to refresh contact status
   *
   * Resolves to the generation the session finished under: a resumed stream
   * whose local cache was cleared is upgraded to a fresh session, which is a
   * new generation.
   */
  private async handleSmResumption(
    gen: number,
    previouslyJoinedRooms?: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }>,
    disconnectDurationMs?: number,
    refresh?: SnapshotRefresh,
  ): Promise<number> {
    const stores = this.deps.getStores()

    // Check if local cache was cleared (e.g., Ctrl-Shift+R on Linux clears WebKit cache).
    // If the sentinel marker is missing, localStorage was wiped — upgrade to full sync
    // while keeping the SM connection alive.
    const jid = this.deps.getCurrentJid()
    if (!this.readCacheMarker(jid)) {
      logInfo('SM resumption: cache marker missing — local storage was cleared, upgrading to full sync')
      stores?.console.addEvent('Cache cleared during SM session — performing full sync', 'sm')
      this.smResumedSession = false
      // The side effects heard 'resumed'; they need a fresh phase to run their
      // fresh-session path. Announcing it BEFORE setup makes this the plain
      // fresh path from here on: side effects reset on it and then see the same
      // setup sequence. A setup failure propagates like any fresh-session
      // failure, so the transport discards the session and no cache marker is
      // written; the next connection upgrades again.
      const upgraded = ++this.sessionGeneration
      this.deps.emitSessionPhase({ kind: 'fresh', generation: upgraded, afterResume: true })
      this.deps.emitOnline()
      await this.handleFreshSession(previouslyJoinedRooms, upgraded, refresh)
      return upgraded
    }

    // Replay patches the live stores; it does not refresh quarantined profile or discovery snapshots.
    const profileRefresh = this.snapshotProfileReads(gen, refresh)
    if (profileRefresh) this.deps.profile.fetchOwnProfile({ ...profileRefresh, pendingOnly: true }).catch(() => {})
    if (refresh?.discovery?.server) this.deps.discovery.fetchServerInfo(this.snapshotRead(gen, refresh, 'server')).catch(() => {})
    // Requests do not survive the connection that carried them: ask again for what the server never answered.
    if (refresh?.discovery?.upload || this.deps.discovery.isUnanswered('upload')) {
      this.deps.discovery.discoverHttpUploadService(this.snapshotRead(gen, refresh, 'upload')).catch(() => {})
    }
    if (this.deps.discovery.isUnanswered('search')) this.deps.discovery.discoverMAMSearchCapability().catch(() => {})

    // The resumed stream keeps the rooms the store already holds (see below),
    // so a link to a room can be checked against them now.
    stores?.room.markBookmarksLoaded()

    // Repopulate sidebar ordering from the durable cache. On a reload that resumes
    // via SM, the room list is rebuilt from persisted state where every non-active
    // room's messages were evicted before save, so it carries no lastMessage and
    // would sort at epoch-0 until opened. This mirrors the fresh-session hydration;
    // it is network-free, batched, and never downgrades a fresher preview, so it is
    // a cheap no-op for in-process resumes whose store is still intact.
    stores?.room.hydratePreviewsFromCache().catch(() => {})

    const SM_SHORT_DISCONNECT_MS = 120_000
    const isShortDisconnect = disconnectDurationMs != null
      && disconnectDurationMs < SM_SHORT_DISCONNECT_MS

    // Refresh avatar blob URLs — WebKit can reclaim them across an OS sleep, which
    // surfaces as a long/unknown-duration resumption. Skip on short network blips:
    // the URLs are still live there, so refreshing would re-read every avatar from
    // IndexedDB and re-create its blob URL on every reconnection for no benefit.
    if (!isShortDisconnect) {
      bumpAvatarResumeCount() // diagnostic: count refresh-triggering resumes (memory probe)
      this.deps.profile.refreshAllAvatarBlobUrls().catch(() => {})
    }

    await this.deps.roster.sendInitialPresence()
    if (this.isSessionSuperseded(gen, 'SM resumption aborted after sendInitialPresence')) return gen

    stores?.console.addEvent('Sending presence probes to refresh contact status', 'sm')
    this.deps.roster.sendPresenceProbes().catch(() => {})

    // SM resumption preserves MUC membership on the server side, so we do NOT
    // rejoin rooms or refresh presence here. The store's room list (whether
    // in-memory from the previous session or hydrated from storage on page
    // reload) is authoritative; any diff the server accumulated during the
    // disconnect — occupant leaves/joins, messages, presence changes — is
    // delivered via the SM replay queue and patched onto that state.
    //
    // Bookmarks are PEP items, not SM-queued stanzas, so they may have
    // changed on another client while disconnected. For long/unknown-duration
    // disconnects, refresh them and pick up any newly-autojoined rooms.
    if (isShortDisconnect) {
      const sec = Math.round(disconnectDurationMs / 1000)
      logInfo(`SM resumption: short disconnect (${sec}s) — skipping bookmark fetch`)
      stores?.console.addEvent(
        `SM resumption: short disconnect (${sec}s) — skipping bookmark fetch`,
        'sm'
      )
    } else {
      const sec = disconnectDurationMs != null ? Math.round(disconnectDurationMs / 1000) : 'unknown'
      logInfo(`SM resumption: disconnect ${sec}s — fetching bookmarks`)
      stores?.console.addEvent(
        `SM resumption: disconnect ${sec}s — fetching bookmarks`,
        'sm'
      )

      this.deps.muc.fetchBookmarks(FRESH_SESSION_IQ_TIMEOUT_MS).then(({ roomsToAutojoin }) => {
        if (this.isSessionStale(gen)) return
        for (const room of roomsToAutojoin) {
          if (!this.deps.getStores()?.room.getRoom(room.jid)?.joined) {
            // Same privacy gate as a fresh session: a bookmark added on another
            // client while we were away must not expose the real JID unasked.
            const release = this.deps.muc.queueRoomJoin(room.jid)
            void this.autojoinBookmark(room, gen, release, 'SM resumption aborted before autojoin')
          }
        }
      }).catch((err: unknown) => {
        // Bookmarks added on another client while away are joined on the next
        // fresh session instead.
        logWarn(`SM resumption: bookmark fetch failed, autojoin skipped: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    return gen
  }

  /**
   * Autojoin one bookmarked room behind the real-JID exposure gate (issue #37).
   *
   * Both session paths go through here, so a room that would expose the user's
   * real JID (non-anonymous and not private) is autojoined only once the user has
   * acknowledged it. Inspect via disco#info first; if it exposes the JID and isn't
   * acknowledged, leave it bookmarked-but-not-joined so the user joins it
   * deliberately from the UI, where the exposure warning is shown. Otherwise pass
   * the features straight to joinRoom() so it doesn't re-run disco.
   *
   * `release` frees the room's queued-join claim when no join follows (stale
   * session or privacy skip); an actual join takes the claim over itself.
   */
  private async autojoinBookmark(
    room: { jid: string; nick: string; password?: string },
    gen: number,
    release: () => void,
    staleCheckpoint: string
  ): Promise<void> {
    const features = await this.deps.muc.queryRoomFeatures(room.jid).catch(() => null)
    if (this.isSessionSuperseded(gen, staleCheckpoint)) {
      release()
      return
    }
    const exposesRealJid = features ? (features.isNonAnonymous && !features.isPrivate) : false
    if (exposesRealJid && !this.deps.getStores()?.room.isNonAnonymousRoomAcknowledged(room.jid)) {
      logInfo(`Skipping autojoin of non-anonymous room ${room.jid} (real-JID exposure not acknowledged)`)
      release()
      return
    }
    await this.deps.muc.autojoinRoom(room.jid, room.nick, {
      password: room.password,
      knownFeatures: features,
    })
  }

  private snapshotRead(gen: number, refresh: SnapshotRefresh | undefined, slice: Parameters<SnapshotRefresh['read']>[0]): (() => void) | undefined {
    const pending = slice === 'server' || slice === 'upload' ? refresh?.discovery?.[slice] : refresh?.profile?.[slice]
    if (!refresh || !pending) return
    const xmpp = this.deps.getXmpp()
    return () => {
      if (!this.isSessionStale(gen) && this.deps.getXmpp() === xmpp) refresh.read(slice)
    }
  }

  private snapshotProfileReads(gen: number, refresh?: SnapshotRefresh) {
    const avatar = this.snapshotRead(gen, refresh, 'avatar')
    const nickname = this.snapshotRead(gen, refresh, 'nickname')
    if (avatar || nickname) return { avatar, nickname }
  }

  /**
   * Fresh session path (new session or SM resume failed).
   *
   * Full initialization with explicit send sequence:
   * 1) Start server/upload/profile discovery (async)
   * 2) Settle roster and conversation-list fetches in parallel, then merge
   *    the available list and signal input readiness before propagating errors
   * 3) Enable carbons and send initial presence
   * 4) Fetch bookmarks
   * 5) Discover MUC service (async)
   * 6) Rejoin previously active rooms and autojoin bookmarked rooms
   *
   * Background sync eligibility is owned by `backgroundSync.ts`; see
   * docs/MAM_CATCHUP.md for the readiness and transport boundary.
   */
  private async handleFreshSession(
    previouslyJoinedRooms: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }> | undefined,
    gen: number,
    refresh?: SnapshotRefresh,
  ): Promise<void> {
    const iqTimeout = FRESH_SESSION_IQ_TIMEOUT_MS

    // Race the entire setup against a safety timeout to prevent hanging
    // after sleep/wake when the connection is unstable.
    const setupWork = this.runFreshSessionSetup(previouslyJoinedRooms, gen, iqTimeout, refresh)
    const setupStart = Date.now()
    const result = await raceDeadline(
      setupWork.then(() => 'done' as const),
      FRESH_SESSION_SETUP_TIMEOUT_MS,
      () => 'timeout' as const,
    )
    if (result === 'timeout') {
      const elapsed = Date.now() - setupStart
      // If elapsed time far exceeds the requested delay, the system slept
      // through it.  Ignore this stale timeout — the wake handler will
      // trigger a fresh reconnect attempt.
      if (elapsed > FRESH_SESSION_SETUP_TIMEOUT_MS * 1.5) {
        logInfo(`Fresh session setup timeout fired stale (${Math.round(elapsed / 1000)}s elapsed) — ignoring`)
        return
      }
      logInfo(`Fresh session setup timed out after ${FRESH_SESSION_SETUP_TIMEOUT_MS / 1000}s`)
      this.deps.getStores()?.console.addEvent(
        `Fresh session setup timed out after ${FRESH_SESSION_SETUP_TIMEOUT_MS / 1000}s — will retry on next reconnect`,
        'error'
      )
      // The chain behind this deadline keeps running until its IQs settle; it
      // is stale from here, exactly as if a newer connection had superseded it.
      if (!this.isSessionStale(gen)) this.abandonedGeneration = gen
      throw new Error(`Fresh session setup timed out after ${FRESH_SESSION_SETUP_TIMEOUT_MS / 1000}s`)
    }
  }

  /**
   * Core fresh session setup logic, extracted so handleFreshSession can race it
   * against a safety timeout.
   */
  private async runFreshSessionSetup(
    previouslyJoinedRooms: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }> | undefined,
    gen: number,
    iqTimeout: number,
    refresh?: SnapshotRefresh,
  ): Promise<void> {
    const stores = this.deps.getStores()

    // Reset MAM states so background sync will re-fetch message history
    stores?.chat.resetMAMStates()
    stores?.room.resetRoomMAMStates()

    // Reset presence and resources for fresh session
    stores?.roster.resetAllPresence()
    stores?.connection.clearOwnResources()

    // NOTE: markAllRoomsNotJoined() is intentionally deferred to just before
    // rejoinActiveRooms() below. Clearing it here would leave the room store in
    // a "nothing joined" state for the duration of roster/bookmark fetches — if
    // the session is aborted in that window (slow server, socket death), a
    // subsequent SM-resumed reconnect lands on corrupted state with no way to
    // recover. Keeping the flags until the actual rejoin preserves the live
    // view; joinRoom()'s skip-guard gets lifted atomically with the rejoin.

    // Fire-and-forget discovery calls — start immediately, independent of the serial
    // session setup chain. These must not be blocked by slow IQ responses (roster,
    // bookmarks, conversation sync) or the overall session setup timeout.
    this.deps.discovery.fetchServerInfo(this.snapshotRead(gen, refresh, 'server')).then(() => {
      if (this.isSessionStale(gen)) return
      const serverInfo = this.deps.getStores()?.connection.getServerInfo?.()
      const hasWebPush = serverInfo?.features.includes(NS_P1_PUSH_WEBPUSH)
      const pushEnabled = this.deps.getStores()?.connection.getWebPushEnabled?.() ?? true
      console.log('[WebPush] Server disco: p1:push:webpush feature =', hasWebPush,
        '| pushEnabled =', pushEnabled, '| All features:', serverInfo?.features)
      if (hasWebPush && pushEnabled) {
        this.deps.push.queryServices().catch((err) => {
          console.warn('[WebPush] queryServices failed:', err)
        })
      }
    }).catch(() => {}).finally(() => {
      // Preparation can recover an unavailable discovery without treating it as synchronized state.
      if (!this.isSessionStale(gen)) this.deps.emitFreshSessionDiscoverySettled(gen)
    })
    this.deps.push.checkSupport(() => !this.isSessionStale(gen)).catch(() => {})
    this.deps.discovery.discoverHttpUploadService(this.snapshotRead(gen, refresh, 'upload')).catch(() => {})
    this.deps.profile.fetchOwnProfile(this.snapshotProfileReads(gen, refresh)).catch(() => {})

    await this.loadFreshSessionInputs(gen, iqTimeout)
    if (this.isSessionSuperseded(gen, 'Fresh session aborted after loading inputs')) return

    this.enableCarbons()
    logInfo('Fresh session: roster fetched, enabling carbons')
    await this.deps.roster.sendInitialPresence()
    if (this.isSessionSuperseded(gen, 'Fresh session aborted after sendInitialPresence')) return

    const { roomsToAutojoin } = await this.deps.muc.fetchBookmarks(iqTimeout)
    if (this.isSessionSuperseded(gen, 'Fresh session aborted after fetchBookmarks')) return

    // Rooms arrive with the bookmarks, after the roster: until now a room
    // missing from the store may still be on its way (a failed fetch settles
    // it too, with the rooms the store had).
    stores?.room.markBookmarksLoaded()

    stores?.room.hydratePreviewsFromCache().catch(() => {})

    // Discover MUC service and check service-level MAM support BEFORE joining rooms
    // This allows queryRoomFeatures() to fall back to service-level MAM detection
    // when room-level disco fails (e.g., XSF rooms that don't respond to disco)
    this.deps.muc.discoverMucService().catch(() => {})

    // Restore cached room avatars for bookmarked rooms
    this.deps.profile.restoreAllRoomAvatarHashes().catch(() => {})

    // Room joins do not await server discovery, which may be slow or unresponsive.
    // Two scenarios: reconnect (previouslyJoinedRooms provided) vs fresh connect
    //
    // On reconnect: rejoin non-autojoin rooms that were active, PLUS autojoin bookmarks
    // On fresh connect: just join autojoin bookmarks
    //
    // Filter previouslyJoinedRooms to exclude any rooms that are in roomsToAutojoin
    // (the autojoin state might have changed on another client since we captured it)
    const autojoinJids = new Set(roomsToAutojoin.map(r => r.jid))

    // Rejoin non-autojoin rooms that were previously joined (reconnect only)
    const rejoinCount = previouslyJoinedRooms?.filter(r => !autojoinJids.has(r.jid)).length ?? 0
    if (roomsToAutojoin.length > 0 || rejoinCount > 0) {
      logInfo(`Fresh session: ${roomsToAutojoin.length} rooms to autojoin, ${rejoinCount} to rejoin`)
    }

    const hasRoomsToRejoin =
      (previouslyJoinedRooms && previouslyJoinedRooms.length > 0) ||
      roomsToAutojoin.length > 0

    const queuedAutojoins = new Map<string, () => void>()
    if (hasRoomsToRejoin) {
      // Lift joinRoom()'s skip-guard just before actually rejoining. Doing this
      // here (vs at the top of runFreshSessionSetup) means the previous session's
      // room state stays visible through roster/bookmark fetches, so a socket
      // death in that window doesn't strand the store in "nothing joined".
      this.deps.getStores()?.room.markAllRoomsNotJoined()
      // FLM-269: autojoins are already queued while active-room rejoins and
      // their own privacy discovery run. Do not expose them as idle rooms.
      for (const room of roomsToAutojoin) {
        queuedAutojoins.set(room.jid, this.deps.muc.queueRoomJoin(room.jid))
      }
      this.deps.emitSDK('events:voice-requests-cleared', {})
    }

    // MUC owns queue claims: stale chains release only work they still own,
    // including after an SM resume advances the session generation.
    const clearQueuedAutojoin = (roomJid: string) => queuedAutojoins.get(roomJid)?.()

    if (previouslyJoinedRooms && previouslyJoinedRooms.length > 0) {
      const nonAutojoinRooms = previouslyJoinedRooms.filter(r => !autojoinJids.has(r.jid))
      if (nonAutojoinRooms.length > 0) {
        await this.deps.muc.rejoinActiveRooms(nonAutojoinRooms)
        if (this.isSessionSuperseded(gen, 'Fresh session aborted after rejoinActiveRooms')) {
          roomsToAutojoin.forEach(room => clearQueuedAutojoin(room.jid))
          return
        }
      }
    }

    // Always join autojoin bookmarks (both fresh connect and reconnect), behind
    // the real-JID exposure gate (issue #37).
    for (const room of roomsToAutojoin) {
      void this.autojoinBookmark(room, gen, () => clearQueuedAutojoin(room.jid), 'Fresh session aborted before autojoin')
    }
  }

  private async loadFreshSessionInputs(gen: number, iqTimeout: number): Promise<void> {
    const revision = this.conversationListRevision
    const capture = this.deps.getStores()?.chat.beginReconnectArchiveCapture?.()
    try {
      const [roster, list] = await Promise.allSettled([
        this.deps.roster.fetchRoster(iqTimeout),
        this.deps.conversationSync.fetchConversations(iqTimeout),
      ])
      if (this.isSessionSuperseded(gen, 'Fresh session aborted after loading inputs')) return

      if (list.status === 'fulfilled' && list.value !== null && (!capture || capture.isCurrent())) {
        this.mergeServerConversations(list.value, { revision })
      }
      this.deps.emitFreshSessionInputsReady(gen)
      if (roster.status === 'rejected') throw roster.reason
    } finally {
      capture?.finish()
    }
  }

  /** Return whether the fetch established a current baseline. */
  async refreshConversationList(reason?: 'readback', timeoutMs = FRESH_SESSION_IQ_TIMEOUT_MS): Promise<boolean> {
    const gen = this.sessionGeneration
    const revision = this.conversationListRevision
    const capture = this.deps.getStores()?.chat.beginReconnectArchiveCapture?.()
    try {
      const list = await this.deps.conversationSync.fetchConversations(timeoutMs)
      if (list !== null && !this.isSessionStale(gen) && (!capture || capture.isCurrent())) {
        return this.mergeServerConversations(list, { revision, reason })
      }
      return false
    } finally {
      capture?.finish()
    }
  }

  /**
   * Merge server-side conversation list into the local chatStore.
   *
   * Reconciliation rules live in docs/XEP-CONVERSATION_SYNC.md. A fetched
   * snapshot carries the revision from before its request so it cannot
   * overwrite a newer live list. The store protects pending local choices
   * against both kinds of list.
   */
  mergeServerConversations(
    serverConvs: SyncedConversation[],
    fetch?: { revision: number; reason?: 'readback' },
  ): boolean {
    if (fetch && fetch.revision !== this.conversationListRevision) return false
    this.conversationListRevision += 1
    const stores = this.deps.getStores()
    const chat = stores?.chat
    const roster = stores?.roster
    if (!chat) return false

    // Build batch: resolve names upfront, then apply all in a single store update
    const batch = serverConvs.map((serverConv) => {
      const contact = roster?.getContact(serverConv.jid)
      const name = contact?.name || getLocalPart(serverConv.jid)
      return {
        id: serverConv.jid,
        name,
        type: 'chat' as const,
        archived: serverConv.archived,
      }
    })

    if (fetch?.reason === 'readback') chat.mergeServerConversations(batch, true)
    else chat.mergeServerConversations(batch)
    if (fetch) {
      this.deps.emitConversationListReady(serverConvs, fetch.reason ?? 'reconnect')
    } else {
      this.deps.emitConversationListReady(serverConvs)
    }
    logInfo(`Conversation sync: merged ${serverConvs.length} conversations from ${fetch?.reason ?? (fetch ? 'reconnect fetch' : 'live notification')}`)
    return true
  }

  private enableCarbons(): void {
    const xmpp = this.deps.getXmpp()
    if (!xmpp) return

    const enableCarbons = xml(
      'iq',
      { type: 'set', id: `carbons_${generateUUID()}` },
      xml('enable', { xmlns: NS_CARBONS })
    )

    void this.deps.sendStanza(enableCarbons)
    this.deps.getStores()?.console.addEvent('Message Carbons enabled', 'connection')
  }
}
