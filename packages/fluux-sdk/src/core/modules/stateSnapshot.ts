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
import { ACCOUNT_STORAGE_WAIT_MS, AccountStorageWrites, type SnapshotBucket } from './accountStorageWrites'
import { raceDeadline } from '../../utils/deadline'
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
  avatarDiscovery?: Room['avatarDiscovery']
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

type ServerPending = { server: boolean; upload: boolean }
type ProfilePending = { avatar: boolean; nickname: boolean }
type RefreshCheck = keyof ServerPending | keyof ProfilePending

interface SerializedServerSnapshot {
  accountJid: string
  serverInfo: ServerInfo | null
  httpUploadService: HttpUploadService | null
  pending?: ServerPending
}

interface SerializedProfile {
  accountJid: string
  avatarHash: string | null
  nickname: string | null
  ownResources?: [string, SerializedResource][]
  pending?: ProfilePending
}

export interface SnapshotRefresh {
  discovery?: ServerPending
  profile?: ProfilePending
  read: (check: RefreshCheck) => void
}

function serializeServerSnapshot(accountJid: string, pending?: ServerPending): SerializedServerSnapshot {
  const { serverInfo, httpUploadService } = connectionStore.getState()
  return { accountJid, serverInfo, httpUploadService, pending: pending && { ...pending } }
}

function serializeProfile(accountJid: string, pending?: ProfilePending): SerializedProfile {
  const { ownAvatarHash, ownNickname, ownResources } = connectionStore.getState()
  return {
    accountJid,
    avatarHash: ownAvatarHash,
    nickname: ownNickname,
    ownResources: ownResources.size > 0
      ? Array.from(ownResources, ([id, resource]) => [id, serializeResource(resource)])
      : undefined,
    pending: pending && { ...pending },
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
    avatarDiscovery: r.joined ? r.avatarDiscovery : r.avatarDiscovery?.verifiedHash
      ? { verifiedHash: r.avatarDiscovery.verifiedHash } : undefined,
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
  const hashes = r.avatarDiscovery?.hashes
  const verified = r.avatarDiscovery?.verifiedHash
  const isHash = (hash: unknown): hash is string => typeof hash === 'string' && /^[0-9a-f]{40}$/.test(hash)
  const advertised = r.joined && Array.isArray(hashes) && hashes.every(isHash) ? hashes : undefined
  const verifiedHash = isHash(verified) && verified === r.avatarHash ? verified : undefined
  return {
    ...r,
    avatarDiscovery: advertised || verifiedHash ? { hashes: advertised, verifiedHash } : undefined,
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

export class StateSnapshot {
  private unsubscribers: Array<() => void> = []
  private pendingWrites = new Map<SnapshotBucket, ReturnType<typeof setTimeout>>()

  private hydrating?: { jid: string }

  constructor(private deps: StateSnapshotDeps, private readonly writes = new AccountStorageWrites()) {}

  /**
   * Load persisted snapshot into the live stores.
   *
   * Callers MUST invoke this before handing the socket to xmpp.js: SM replay
   * stanzas are patches on existing state, not full snapshots, so any occupant
   * leave / presence change / message for a non-populated room is lost.
   *
   * A stalled snapshot read or save leaves no safe snapshot for SM replay, so the caller starts fresh.
   */
  async hydrate(jid: string): Promise<{ refresh?: SnapshotRefresh; unavailable?: true } | undefined> {
    const adapter = this.deps.storageAdapter
    if (!adapter) return
    let { discovery, profile } = this.deps.getRefresh?.() ?? {}
    const hydration = this.hydrating = { jid }
    const scope = captureStorageScope()
    let expired = false
    const owns = () => scope.isCurrent() && this.deps.getJid() === jid
    const current = () => !expired && this.hydrating === hydration && owns()

    const result = (unavailable?: true) => {
      if (!owns()) return
      if (!discovery && !profile) return unavailable ? { unavailable } : undefined
      return { unavailable, refresh: { discovery, profile, read: (check: RefreshCheck) => {
        if (!owns()) return
        // An authoritative absence can leave the store unchanged; its completion still needs saving.
        if (check === 'server' || check === 'upload') {
          if (!discovery?.[check]) return
          discovery[check] = false
          this.schedule('serverInfo')
        } else {
          if (!profile?.[check]) return
          profile[check] = false
          this.schedule('profile')
        }
      } } }
    }

    const hydrate = async () => {
      if (!await this.writes.ready(jid)) return false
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
          discovery ??= saved.pending ? { ...saved.pending } : saved.serverInfo ? undefined : { server: true, upload: true }
        } else {
          discovery ??= { server: true, upload: true }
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
          profile ??= saved.pending ? { ...saved.pending } : (saved.nickname || saved.avatarHash ? undefined : { avatar: true, nickname: true })
        } else {
          profile ??= { avatar: true, nickname: true }
        }
      }
    }

    let ready: boolean | undefined
    try {
      ready = await raceDeadline(hydrate(), ACCOUNT_STORAGE_WAIT_MS, () => {
        expired = true
        return false
      })
    } catch (err) {
      logInfo(`StateSnapshot: hydrate failed: ${err instanceof Error ? err.message : String(err)}`)
      ready = false
    } finally {
      if (this.hydrating === hydration) this.hydrating = undefined
    }
    if (ready === false) {
      if (adapter.getServerInfo) discovery ??= { server: true, upload: true }
      if (adapter.getProfile) profile ??= { avatar: true, nickname: true }
      return result(true)
    }
    return result()
  }

  /**
   * Subscribe to store changes and persist debounced.
   * Must be called after stores are initialized; safe to call multiple times
   * (idempotent — `stop()` first if re-binding).
   */
  start(): void {
    const adapter = this.deps.storageAdapter
    if (!adapter || this.unsubscribers.length > 0) return

    if (adapter.setRoster) {
      let prevContacts = rosterStore.getState().contacts
      this.unsubscribers.push(rosterStore.subscribe(state => {
        if (state.contacts === prevContacts) return
        prevContacts = state.contacts
        if (state.isLoaded && state.accountJid === this.deps.getJid()) this.schedule('roster')
      }))
    }
    if (adapter.setRooms) this.unsubscribers.push(roomStore.subscribe(s => s.rooms, () => this.schedule('rooms')))
    if (adapter.setServerInfo) {
      const save = () => this.schedule('serverInfo')
      this.unsubscribers.push(connectionStore.subscribe(s => s.serverInfo, save),
        connectionStore.subscribe(s => s.httpUploadService, save))
    }
    if (adapter.setProfile) {
      const save = () => this.schedule('profile')
      this.unsubscribers.push(connectionStore.subscribe(s => s.ownAvatarHash, save),
        connectionStore.subscribe(s => s.ownNickname, save), connectionStore.subscribe(s => s.ownResources, save))
    }
  }

  /** Tear down subscriptions and cancel any pending debounced writes. */
  stop(): void {
    for (const u of this.unsubscribers) u()
    this.unsubscribers.length = 0
    this.cancelPendingWrites()
  }

  drainPendingWrites(): void {
    const jid = this.deps.getJid()
    const pending = [...this.pendingWrites.keys()]
    this.cancelPendingWrites()
    if (jid) for (const bucket of pending) void this.save(jid, bucket)
  }

  private cancelPendingWrites(): void {
    for (const timer of this.pendingWrites.values()) clearTimeout(timer)
    this.pendingWrites.clear()
  }

  /**
   * Flush pending debounced writes immediately. Async — callers that need
   * synchronous persistence (beforeunload) should use `persistSmStateNow`
   * instead, which writes the critical SM counters synchronously.
   */
  async flush(): Promise<void> {
    const jid = this.deps.getJid()
    // A flush while the account is still reading its snapshot would save empty stores as owned data.
    if (!jid || this.hydrating?.jid === jid) return
    this.cancelPendingWrites()
    const buckets = ['roster', 'rooms', 'serverInfo', 'profile'] as const
    await Promise.all(buckets.map(bucket => this.save(jid, bucket)))
  }

  /** Clear all snapshot data for a JID. Used on logout. */
  async clear(jid: string): Promise<void> {
    const adapter = this.deps.storageAdapter
    if (!adapter) return
    const jobs: Array<Promise<unknown>> = []
    if (adapter.clearRoster) jobs.push(this.writes.enqueue(jid, 'roster', () => adapter.clearRoster!(jid)))
    if (adapter.clearRooms) jobs.push(this.writes.enqueue(jid, 'rooms', () => adapter.clearRooms!(jid)))
    if (adapter.clearServerInfo) jobs.push(this.writes.enqueue(jid, 'serverInfo', () => adapter.clearServerInfo!(jid)))
    if (adapter.clearProfile) jobs.push(this.writes.enqueue(jid, 'profile', () => adapter.clearProfile!(jid)))
    await Promise.allSettled(jobs)
  }

  private async save(jid: string, bucket: SnapshotBucket): Promise<void> {
    const adapter = this.deps.storageAdapter
    if (!adapter) return
    try {
      const refresh = this.deps.getRefresh?.()
      let write: (() => Promise<unknown>) | undefined
      if (bucket === 'roster' && adapter.setRoster) {
        const { contacts, isLoaded, accountJid } = rosterStore.getState()
        if (!isLoaded || accountJid !== jid) return
        const snapshot = Array.from(contacts.values()).map(serializeContact)
        write = () => adapter.setRoster!(jid, snapshot)
      } else if (bucket === 'rooms' && adapter.setRooms) {
        const { rooms, messages } = roomStore.getState()
        const snapshot = Array.from(rooms.values()).filter(r => !r.isQuickChat).map(r => serializeRoom(r, messages.get(r.jid) ?? []))
        write = () => adapter.setRooms!(jid, snapshot)
      } else if (bucket === 'serverInfo' && adapter.setServerInfo) {
        const snapshot = serializeServerSnapshot(jid, refresh?.discovery)
        write = () => adapter.setServerInfo!(jid, snapshot)
      } else if (bucket === 'profile' && adapter.setProfile) {
        const snapshot = serializeProfile(jid, refresh?.profile)
        write = () => adapter.setProfile!(jid, snapshot)
      }
      if (write) await this.writes.enqueue(jid, bucket, write)
    } catch {
      // Bad snapshot data must not prevent the account switch.
    }
  }

  private schedule(bucket: SnapshotBucket): void {
    const jid = this.deps.getJid()
    if (!jid || (this.hydrating?.jid === jid && (bucket === 'serverInfo' || bucket === 'profile'))) return
    const scope = captureStorageScope()
    clearTimeout(this.pendingWrites.get(bucket))
    this.pendingWrites.set(bucket, setTimeout(() => {
      this.pendingWrites.delete(bucket)
      if (scope.isCurrent() && this.deps.getJid() === jid) void this.save(jid, bucket)
    }, PERSIST_DEBOUNCE_MS))
  }
}
