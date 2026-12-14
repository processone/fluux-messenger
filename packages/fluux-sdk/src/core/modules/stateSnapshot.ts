/**
 * SDK-owned snapshot of SM-resumable state.
 *
 * Everything the XMPP server preserves across a Stream Management resume
 * (joined rooms with occupants, roster with per-resource presence, server
 * discovery, own profile) is mirrored here. The snapshot has three jobs:
 *
 *  1. **Auto-persist** store updates to `StorageAdapter` — debounced, one
 *     bucket per domain, so routine state churn doesn't hammer storage.
 *  2. **Hydrate** stores from storage before the socket is started, so any
 *     stanza the server replays on resume lands on a populated state
 *     instead of silently patching empty Maps.
 *  3. **Flush** pending writes on demand (e.g. `beforeunload`).
 *
 * Design rule: the *live* store is the source of truth at runtime. Storage
 * exists only to survive page context loss (reload, crash, tab switch).
 */
import type { StorageAdapter } from '../types/storage'
import type {
  Contact,
  Room,
  RoomOccupant,
  RoomMessage,
  ResourcePresence,
  ServerInfo,
  HttpUploadService,
} from '../types'
import { rosterStore } from '../../stores/rosterStore'
import { roomStore } from '../../stores/roomStore'
import { connectionStore } from '../../stores/connectionStore'
import { captureStorageScope } from '../../utils/storageScope'
import {
  deserializeReadPointer,
  serializeReadPointer,
  type SerializedReadPointer,
} from '../../stores/shared/readPointer'
import { logInfo } from '../logger'

const PERSIST_DEBOUNCE_MS = 500

/**
 * Keep the most recent N messages per room in the snapshot so the UI has
 * context when hydrating on reload. Matches ejabberd's default join history.
 */
const MAX_MESSAGES_PER_ROOM = 50

// ── Serialized shapes ──────────────────────────────────────────────────────

interface SerializedResource extends Omit<ResourcePresence, 'lastInteraction'> {
  lastInteraction?: string
}

interface SerializedContact extends Omit<Contact, 'resources' | 'lastInteraction' | 'lastSeen' | 'avatar'> {
  resources?: [string, SerializedResource][]
  lastInteraction?: string
  lastSeen?: string
}

interface SerializedRoomMessage extends Omit<RoomMessage, 'timestamp' | 'retractedAt'> {
  timestamp: string
  retractedAt?: string
}

interface SerializedRoom {
  jid: string
  name: string
  nickname: string
  joined: boolean
  subject?: string
  avatarHash?: string
  occupants: [string, RoomOccupant][]
  selfOccupant?: RoomOccupant
  unreadCount: number
  mentionsCount: number
  isBookmarked: boolean
  autojoin?: boolean
  password?: string
  bookmarkNick?: string
  bookmarkExtensions?: string[]
  notifyAll?: boolean
  notifyAllPersistent?: boolean
  notifyOff?: boolean
  notifyOffPersistent?: boolean
  isQuickChat?: boolean
  muted?: boolean
  supportsMAM?: boolean
  supportsReactions?: boolean
  supportsHats?: boolean
  isIrcGateway?: boolean
  /**
   * Where the user has read to (#1081). A snapshot without it restores rooms
   * with no read position at all, and a pointerless room then counts from its
   * `historyFloor` creation
   * watermark instead — so history older than the restore is silently treated as
   * read. The pointer is forward-only, so that is permanent.
   */
  readPointer?: SerializedReadPointer
  messages: SerializedRoomMessage[]
}

type RefreshFlags = { server: boolean; upload: boolean; avatar: boolean; nickname: boolean }

interface SerializedServerSnapshot {
  accountJid: string
  serverInfo: ServerInfo | null
  httpUploadService: HttpUploadService | null
  pending?: Pick<RefreshFlags, 'server' | 'upload'>
}

interface SerializedProfile {
  accountJid: string
  avatarHash: string | null
  nickname: string | null
  ownResources?: [string, SerializedResource][]
  pending?: Pick<RefreshFlags, 'avatar' | 'nickname'>
}

export interface SnapshotRefresh {
  pending: RefreshFlags
  read: (slice: keyof RefreshFlags) => void
}

function serializeServerSnapshot(accountJid: string, pending?: RefreshFlags): SerializedServerSnapshot {
  const { serverInfo, httpUploadService } = connectionStore.getState()
  return {
    accountJid, serverInfo, httpUploadService,
    ...(pending && { pending: { server: pending.server, upload: pending.upload } }),
  }
}

function serializeProfile(accountJid: string, pending?: RefreshFlags): SerializedProfile {
  const { ownAvatarHash, ownNickname, ownResources } = connectionStore.getState()
  return {
    accountJid,
    avatarHash: ownAvatarHash,
    nickname: ownNickname,
    ownResources: ownResources.size > 0
      ? Array.from(ownResources, ([id, resource]) => [id, serializeResource(resource)])
      : undefined,
    ...(pending && { pending: { avatar: pending.avatar, nickname: pending.nickname } }),
  }
}

// ── Serializers ────────────────────────────────────────────────────────────

function serializeResource(r: ResourcePresence): SerializedResource {
  return {
    ...r,
    lastInteraction: r.lastInteraction?.toISOString(),
  }
}

function deserializeResource(r: SerializedResource): ResourcePresence {
  return {
    ...r,
    lastInteraction: r.lastInteraction ? new Date(r.lastInteraction) : undefined,
  }
}

function serializeContact(c: Contact): SerializedContact {
  // Avatar blob URLs are per-page and will be rebuilt from the cache using
  // avatarHash; don't persist them.
  const { avatar: _avatar, ...rest } = c
  return {
    ...rest,
    resources: c.resources
      ? Array.from(c.resources.entries()).map(([k, r]) => [k, serializeResource(r)])
      : undefined,
    lastInteraction: c.lastInteraction?.toISOString(),
    lastSeen: c.lastSeen?.toISOString(),
  }
}

function deserializeContact(c: SerializedContact): Contact {
  return {
    ...c,
    resources: c.resources
      ? new Map(c.resources.map(([k, r]) => [k, deserializeResource(r)]))
      : undefined,
    lastInteraction: c.lastInteraction ? new Date(c.lastInteraction) : undefined,
    lastSeen: c.lastSeen ? new Date(c.lastSeen) : undefined,
  } as Contact
}

function serializeRoomMessage(m: RoomMessage): SerializedRoomMessage {
  return {
    ...m,
    timestamp: m.timestamp.toISOString(),
    retractedAt: m.retractedAt?.toISOString(),
  }
}

function deserializeRoomMessage(m: SerializedRoomMessage): RoomMessage {
  return {
    ...m,
    timestamp: new Date(m.timestamp),
    retractedAt: m.retractedAt ? new Date(m.retractedAt) : undefined,
  }
}

/**
 * @param window - the room's resident messages. Passed in rather than read off
 *   `r`: the window lives in its own store map, and the combined entry's copy is
 *   a mirror this must not come to depend on.
 */
function serializeRoom(r: Room, window: RoomMessage[]): SerializedRoom {
  return {
    jid: r.jid,
    name: r.name,
    nickname: r.nickname,
    joined: r.joined,
    subject: r.subject,
    avatarHash: r.avatarHash,
    occupants: Array.from(r.occupants.entries()),
    selfOccupant: r.selfOccupant,
    unreadCount: r.unreadCount,
    mentionsCount: r.mentionsCount,
    isBookmarked: r.isBookmarked,
    autojoin: r.autojoin,
    password: r.password,
    bookmarkNick: r.bookmarkNick,
    bookmarkExtensions: r.bookmarkExtensions,
    notifyAll: r.notifyAll,
    notifyAllPersistent: r.notifyAllPersistent,
    notifyOff: r.notifyOff,
    notifyOffPersistent: r.notifyOffPersistent,
    isQuickChat: r.isQuickChat,
    muted: r.muted,
    supportsMAM: r.supportsMAM,
    supportsReactions: r.supportsReactions,
    supportsHats: r.supportsHats,
    isIrcGateway: r.isIrcGateway,
    readPointer: r.readPointer ? serializeReadPointer(r.readPointer) : undefined,
    messages: window.slice(-MAX_MESSAGES_PER_ROOM).map(serializeRoomMessage),
  }
}

function deserializeRoom(r: SerializedRoom): Room {
  return {
    ...r,
    occupants: new Map(r.occupants),
    typingUsers: new Set<string>(),
    messages: (r.messages || []).map(deserializeRoomMessage),
    // Rebuilt rather than carried by the spread: the persisted `timestamp` is a
    // number, and a pointer holding one would compare false against every
    // message Date it met instead of throwing. `deserializeReadPointer` yields
    // `undefined` for anything malformed, which `addRoom` then resolves from the
    // durable read state rather than trusting the snapshot.
    readPointer: deserializeReadPointer(r.readPointer),
    avatar: undefined,
  } as Room
}

/**
 * Cold-start recount trigger: a room restored from the snapshot may
 * carry a stale `unreadCount` — trusted at the moment this device wrote it,
 * but potentially stale by however much arrived while the app was closed.
 * Schedule an archive-derived recompute for every restored room so the badge
 * reconciles once this session's MAM catch-up establishes coverage; until
 * then `recomputeUnreadForRoom` defers (coverage isn't proven yet at this
 * point), which is exactly why the restored value paints immediately instead
 * of flashing to zero. Mirrors chatStore's `scheduleColdStartRecounts`.
 *
 * Fire-and-forget: `hydrate()` must not block the caller (it runs before the
 * socket is started) on an archive read. Yields a task first so the restored
 * rooms have actually landed in the store; re-checks the target jid against
 * `getJid()` before each recompute so an account switch mid-pass cannot
 * recompute into the new account's rooms.
 */
function scheduleRoomColdStartRecounts(roomJids: string[], jid: string, getJid: () => string | null): void {
  if (roomJids.length === 0) return
  void (async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const roomJid of roomJids) {
      if (getJid() !== jid) return
      try {
        await roomStore.getState().recomputeUnreadForRoom(roomJid)
      } catch (error) {
        // Isolated per room: one failure must not cancel the recount for
        // every room still queued.
        logInfo(`StateSnapshot: cold-start unread recount failed for a room: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  })()
}

// ── Module ─────────────────────────────────────────────────────────────────

export interface StateSnapshotDeps {
  storageAdapter?: StorageAdapter
  getJid: () => string | null
  getRefresh?: () => SnapshotRefresh | undefined
}

type Bucket = 'roster' | 'rooms' | 'serverInfo' | 'profile'

export class StateSnapshot {
  private unsubscribers: Array<() => void> = []
  private pendingWrites = new Map<Bucket, { timer: ReturnType<typeof setTimeout>; write: () => Promise<void> }>()

  private writes = new Map<string, Map<Bucket, Promise<void>>>()
  private hydrating?: { jid: string }

  constructor(private deps: StateSnapshotDeps) {}

  /**
   * Load persisted snapshot into the live stores.
   *
   * Callers MUST invoke this before handing the socket to xmpp.js: SM replay
   * stanzas are patches on existing state, not full snapshots, so any occupant
   * leave / presence change / message for a non-populated room is lost.
   *
   * @returns Saved slices that need a server refresh, even if the stream resumes.
   */
  async hydrate(jid: string): Promise<SnapshotRefresh | undefined> {
    const adapter = this.deps.storageAdapter
    if (!adapter) return
    const previous = this.deps.getRefresh?.()
    const pending = previous?.pending ?? { server: false, upload: false, avatar: false, nickname: false }
    let track = previous !== undefined
    const hydration = this.hydrating = { jid }
    const scope = captureStorageScope()
    const current = () => scope.isCurrent() && this.deps.getJid() === jid

    try {
      const writes = this.writes.get(jid)
      if (writes) await Promise.all(writes.values())
      if (!current()) return

      if (adapter.getRoster && !rosterStore.getState().isLoaded) {
        const saved = (await adapter.getRoster(jid)) as SerializedContact[] | null
        if (!current()) return
        const roster = rosterStore.getState()
        if (Array.isArray(saved) && roster.accountJid === jid && !roster.isLoaded) {
          roster.setContacts(saved.map(deserializeContact), jid)
          logInfo(`StateSnapshot: hydrated ${saved.length} contact(s)`)
        }
      }

      if (adapter.getRooms && roomStore.getState().rooms.size === 0) {
        const saved = (await adapter.getRooms(jid)) as SerializedRoom[] | null
        if (!current()) return
        if (Array.isArray(saved) && saved.length > 0) {
          const addRoom = roomStore.getState().addRoom
          for (const s of saved) {
            addRoom(deserializeRoom(s))
          }
          logInfo(`StateSnapshot: hydrated ${saved.length} room(s)`)
          scheduleRoomColdStartRecounts(saved.map((s) => s.jid), jid, this.deps.getJid)
        }
      }

      const conn = connectionStore.getState()
      if (adapter.getServerInfo && !conn.serverInfo) {
        const saved = (await adapter.getServerInfo(jid)) as SerializedServerSnapshot | null
        if (!current()) return
        // The key alone cannot prove ownership: earlier clients could write through a switch.
        if (saved?.accountJid === jid) {
          if (saved.serverInfo) conn.setServerInfo(saved.serverInfo)
          if (saved.httpUploadService) conn.setHttpUploadService(saved.httpUploadService)
          if (!previous) {
            if (saved.pending) {
              track = true
              pending.server = saved.pending.server === true
              pending.upload = saved.pending.upload === true
            } else if (!saved.serverInfo) {
              track = true
              pending.server = pending.upload = true
            }
          }
        } else if (saved != null && !previous) {
          track = true
          pending.server = pending.upload = true
        }
      }

      if (adapter.getProfile && !conn.ownNickname && !conn.ownAvatarHash) {
        const saved = (await adapter.getProfile(jid)) as SerializedProfile | null
        if (!current()) return
        if (saved?.accountJid === jid) {
          if (saved.nickname) conn.setOwnNickname(saved.nickname)
          if (saved.avatarHash) {
            // A blob URL belongs to the old page; the avatar cache must rebuild it.
            conn.setOwnAvatar(null, saved.avatarHash)
          }
          if (saved.ownResources) {
            for (const [resource, r] of saved.ownResources) {
              const p = deserializeResource(r)
              conn.updateOwnResource(resource, p.show, p.priority, p.status, p.lastInteraction, p.client)
            }
          }
          if (!previous) {
            if (saved.pending) {
              track = true
              pending.avatar = saved.pending.avatar === true
              pending.nickname = saved.pending.nickname === true
            } else if (!saved.nickname && !saved.avatarHash) {
              track = true
              pending.avatar = pending.nickname = true
            }
          }
        } else if (saved != null && !previous) {
          track = true
          pending.avatar = pending.nickname = true
        }
      }
    } catch (err) {
      logInfo(`StateSnapshot: hydrate failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (this.hydrating === hydration) this.hydrating = undefined
    }
    if (!track || !current()) return
    return {
      pending,
      read: slice => {
        if (!current() || !pending[slice]) return
        pending[slice] = false
        // An authoritative absence can leave the store unchanged; its completion still needs saving.
        if (slice === 'server' || slice === 'upload') this.scheduleServerInfo()
        else this.scheduleProfile()
      },
    }
  }

  /**
   * Subscribe to store changes and persist debounced.
   * Must be called after stores are initialized; safe to call multiple times
   * (idempotent — `stop()` first if re-binding).
   */
  start(): void {
    const adapter = this.deps.storageAdapter
    if (!adapter || this.unsubscribers.length > 0) return

    // Roster contacts — includes per-resource presence.
    // rosterStore doesn't use subscribeWithSelector middleware, so we diff manually.
    if (adapter.setRoster) {
      let prevContacts = rosterStore.getState().contacts
      this.unsubscribers.push(
        rosterStore.subscribe((state) => {
          if (state.contacts === prevContacts) return
          prevContacts = state.contacts
          const jid = this.deps.getJid()
          if (!jid || !state.isLoaded || state.accountJid !== jid) return
          this.schedule('roster', () => {
            if (rosterStore.getState().accountJid !== jid || !adapter.setRoster) return
            const serialized = Array.from(state.contacts.values()).map(serializeContact)
            return () => adapter.setRoster!(jid, serialized)
          })
        })
      )
    }

    // Rooms — full room state minus runtime-only caches
    if (adapter.setRooms) {
      this.unsubscribers.push(
        roomStore.subscribe(
          (s) => s.rooms,
          (rooms) => this.schedule('rooms', (jid) => {
            if (!adapter.setRooms) return
            const windows = roomStore.getState().messages
            const serialized = Array.from(rooms.values())
              .filter((r) => !r.isQuickChat)
              .map((r) => serializeRoom(r, windows.get(r.jid) ?? []))
            return () => adapter.setRooms!(jid, serialized)
          })
        )
      )
    }

    if (adapter.setServerInfo) {
      const save = () => this.scheduleServerInfo()
      this.unsubscribers.push(connectionStore.subscribe((s) => s.serverInfo, save))
      this.unsubscribers.push(connectionStore.subscribe((s) => s.httpUploadService, save))
    }
    if (adapter.setProfile) {
      const save = () => this.scheduleProfile()
      this.unsubscribers.push(connectionStore.subscribe((s) => s.ownAvatarHash, save))
      this.unsubscribers.push(connectionStore.subscribe((s) => s.ownNickname, save))
      this.unsubscribers.push(connectionStore.subscribe((s) => s.ownResources, save))
    }
  }

  private scheduleServerInfo(): void {
    const adapter = this.deps.storageAdapter
    if (!adapter?.setServerInfo) return
    this.schedule('serverInfo', jid => {
      const data = serializeServerSnapshot(jid, this.deps.getRefresh?.()?.pending)
      return () => adapter.setServerInfo!(jid, data)
    })
  }

  private scheduleProfile(): void {
    const adapter = this.deps.storageAdapter
    if (!adapter?.setProfile) return
    this.schedule('profile', jid => {
      const data = serializeProfile(jid, this.deps.getRefresh?.()?.pending)
      return () => adapter.setProfile!(jid, data)
    })
  }

  /** Tear down subscriptions and cancel any pending debounced writes. */
  stop(): void {
    for (const u of this.unsubscribers) u()
    this.unsubscribers.length = 0
    this.cancelPendingWrites()
  }

  drainPendingWrites(): void {
    const pending = Array.from(this.pendingWrites.values())
    this.cancelPendingWrites()
    // Each write reads its payload before the outgoing account's stores are reset.
    for (const { write } of pending) void write()
  }

  private cancelPendingWrites(): void {
    for (const { timer } of this.pendingWrites.values()) clearTimeout(timer)
    this.pendingWrites.clear()
  }

  /**
   * Flush pending debounced writes immediately. Async — callers that need
   * synchronous persistence (beforeunload) should use `persistSmStateNow`
   * instead, which writes the critical SM counters synchronously.
   */
  async flush(): Promise<void> {
    const adapter = this.deps.storageAdapter
    const jid = this.deps.getJid()
    // A flush while the account is still reading its snapshot would save empty stores as owned data.
    if (!adapter || !jid || this.hydrating?.jid === jid) return
    this.cancelPendingWrites()

    const jobs: Array<Promise<unknown>> = []

    const roster = rosterStore.getState()
    if (adapter.setRoster && roster.isLoaded && roster.accountJid === jid) {
      const serialized = Array.from(roster.contacts.values()).map(serializeContact)
      jobs.push(this.enqueueWrite(jid, 'roster', () => adapter.setRoster!(jid, serialized)))
    }
    if (adapter.setRooms) {
      const windows = roomStore.getState().messages
      const serialized = Array.from(roomStore.getState().rooms.values())
        .filter((r) => !r.isQuickChat)
        .map((r) => serializeRoom(r, windows.get(r.jid) ?? []))
      jobs.push(this.enqueueWrite(jid, 'rooms', () => adapter.setRooms!(jid, serialized)))
    }
    if (adapter.setServerInfo) {
      const data = serializeServerSnapshot(jid, this.deps.getRefresh?.()?.pending)
      jobs.push(this.enqueueWrite(jid, 'serverInfo', () => adapter.setServerInfo!(jid, data)))
    }
    if (adapter.setProfile) {
      const data = serializeProfile(jid, this.deps.getRefresh?.()?.pending)
      jobs.push(this.enqueueWrite(jid, 'profile', () => adapter.setProfile!(jid, data)))
    }

    await Promise.allSettled(jobs)
  }

  /** Clear all snapshot data for a JID. Used on logout. */
  async clear(jid: string): Promise<void> {
    const adapter = this.deps.storageAdapter
    if (!adapter) return
    const jobs: Array<Promise<unknown>> = []
    if (adapter.clearRoster) jobs.push(this.enqueueWrite(jid, 'roster', () => adapter.clearRoster!(jid)))
    if (adapter.clearRooms) jobs.push(this.enqueueWrite(jid, 'rooms', () => adapter.clearRooms!(jid)))
    if (adapter.clearServerInfo) jobs.push(this.enqueueWrite(jid, 'serverInfo', () => adapter.clearServerInfo!(jid)))
    if (adapter.clearProfile) jobs.push(this.enqueueWrite(jid, 'profile', () => adapter.clearProfile!(jid)))
    await Promise.allSettled(jobs)
  }

  private enqueueWrite(jid: string, bucket: Bucket, write: () => Promise<unknown>): Promise<void> {
    let writes = this.writes.get(jid)
    if (!writes) this.writes.set(jid, writes = new Map())
    const run = async () => { await write() }
    const previous = writes.get(bucket)
    const pending = (previous ? previous.then(run) : run()).catch(() => {
      // A failed save must not block later writes or sign-in.
    })
    writes.set(bucket, pending)
    void pending.then(() => {
      if (writes.get(bucket) === pending) writes.delete(bucket)
      if (writes.size === 0) this.writes.delete(jid)
    })
    return pending
  }

  private schedule(bucket: Bucket, capture: (jid: string) => (() => Promise<unknown>) | undefined): void {
    const jid = this.deps.getJid()
    if (!jid || (this.hydrating?.jid === jid && (bucket === 'serverInfo' || bucket === 'profile'))) return
    const scope = captureStorageScope()
    const existing = this.pendingWrites.get(bucket)
    if (existing) clearTimeout(existing.timer)
    const write = async () => {
      if (!scope.isCurrent() || this.deps.getJid() !== jid) return
      try {
        const payload = capture(jid)
        if (payload) await this.enqueueWrite(jid, bucket, payload)
      } catch {
        // Bad snapshot data must not prevent the account switch.
      }
    }
    const timer = setTimeout(() => {
      this.pendingWrites.delete(bucket)
      void write()
    }, PERSIST_DEBOUNCE_MS)
    this.pendingWrites.set(bucket, { timer, write })
  }
}
