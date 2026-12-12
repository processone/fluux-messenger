/**
 * Ignored users sync (docs/XEP-IGNORED_USERS.md).
 *
 * A room is read on first activation. A successful read, or confirmed absence,
 * lets the client replay local edits by identifier without replacing unedited
 * server entries. Fresh sessions read again; resumed ones keep their reads.
 *
 * @module Core/IgnoreSideEffects
 */

import type { SideEffectHost } from './sideEffectHost'
import type { SideEffectsOptions } from './chatSideEffects'
import { connectionStore } from '../stores/connectionStore'
import { ignoreStore, subscribeIgnoreEdits, type IgnoreEdit, type IgnoredUser } from '../stores/ignoreStore'
import { roomStore } from '../stores/roomStore'
import { getBareJid } from './jid'
import { logWarn } from './logger'
import { hasStanzaErrorCondition } from '../utils/xmppError'

const PUBLISH_DEBOUNCE_MS = 1_000
const PUBLISH_RETRY_MS = 30_000
const MAX_PUBLISH_RETRIES = 3

/** A definitive server answer, as opposed to silence or a transport failure. */
function isDefinitiveRejection(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'StanzaError'
}

interface RoomEdits {
  edits: Map<string, IgnoreEdit>
  /** The list the server refused, not to be sent again as it is. */
  refused?: string
}

interface RoomSync extends RoomEdits {
  /** Only a successful read can initialize this; an empty list is authoritative too. */
  server?: { users: IgnoredUser[]; replace: (users: IgnoredUser[] | null) => Promise<void> }
  reading: boolean
  publishing: boolean
  /** A write may have arrived without an answer, so even an undo may need sending. */
  uncertain: boolean
  failures: number
  timer?: ReturnType<typeof setTimeout>
}

interface IgnoreSync {
  account?: string
  rooms: Map<string, RoomSync>
  /** Local edits for rooms not yet read in this session. */
  carried: Map<string, RoomEdits>
  /** The session has been announced and not lost since. The status turns online first. */
  live: boolean
  attached: boolean
}

// Kept per client: a rebind must not repeat a read or a request still in flight.
const syncs = new WeakMap<SideEffectHost['internal'], IgnoreSync>()

function applyEdits(server: IgnoredUser[], edits: ReadonlyMap<string, IgnoreEdit>): IgnoredUser[] {
  if (!edits.size) return server
  const users = new Map(server.map(user => [user.identifier, user]))
  for (const [identifier, edit] of edits) {
    if (!edit.user) users.delete(identifier)
    else if (!users.has(identifier)) users.set(identifier, edit.user)
  }
  return [...users.values()]
}

export function setupIgnoreSideEffects(
  client: SideEffectHost,
  _options: SideEffectsOptions = {},
): () => void {
  const sync: IgnoreSync = syncs.get(client.internal) ?? {
    rooms: new Map(),
    carried: new Map(),
    // A client that is already online has announced its session.
    live: connectionStore.getState().status === 'online',
    attached: true,
  }
  syncs.set(client.internal, sync)
  sync.attached = true
  const { rooms, carried } = sync
  let status = connectionStore.getState().status

  // An answer for a record no longer held belongs to work that was given up.
  const current = (roomJid: string, room: RoomSync) => sync.attached && rooms.get(roomJid) === room

  function clearTimer(room: RoomSync): void {
    if (room.timer) clearTimeout(room.timer)
    room.timer = undefined
  }

  function schedule(roomJid: string, room: RoomSync, delayMs = PUBLISH_DEBOUNCE_MS): void {
    clearTimer(room)
    room.timer = setTimeout(() => {
      room.timer = undefined
      if (!current(roomJid, room) || !sync.live) return
      if (room.server !== undefined) void publish(roomJid, room)
      else if (room.edits.size) void read(roomJid, room)
    }, delayMs)
  }

  async function publish(roomJid: string, room: RoomSync): Promise<void> {
    const server = room.server
    if (!server || room.publishing || !room.edits.size || !sync.live || !current(roomJid, room)) return
    const edits = new Map(room.edits)
    const users = applyEdits(server.users, edits)
    const sent = JSON.stringify(users)
    if (!room.uncertain && sent === JSON.stringify(server.users)) {
      room.edits.clear()
      return
    }
    if (sent === room.refused) return
    const wasUncertain = room.uncertain
    room.publishing = true
    room.uncertain = true
    try {
      if (users.length > 0) await server.replace(users)
      else await server.replace(null).catch((error: unknown) => {
        // Removing a missing item already achieved the intended result.
        if (!hasStanzaErrorCondition(error, 'item-not-found')) throw error
      })
      if (!current(roomJid, room)) return
      room.failures = 0
      server.users = users
      room.uncertain = false
      // An acknowledgement must not consume a newer edit to the same identifier.
      for (const [id, edit] of edits) {
        if (room.edits.get(id) === edit) room.edits.delete(id)
      }
    } catch (error) {
      if (!current(roomJid, room)) return
      logWarn(`IgnoredUsers: publish failed: ${error instanceof Error ? error.message : String(error)}`)
      if (isDefinitiveRejection(error)) {
        room.uncertain = wasUncertain
        room.refused = sent
      } else if (++room.failures <= MAX_PUBLISH_RETRIES && !room.timer && sync.live) {
        schedule(roomJid, room, PUBLISH_RETRY_MS)
      }
    } finally {
      if (current(roomJid, room)) {
        room.publishing = false
        if (!room.timer && sync.live && [...room.edits].some(([id, edit]) => edits.get(id) !== edit)) {
          schedule(roomJid, room)
        }
      }
    }
  }

  async function read(roomJid: string, room: RoomSync): Promise<void> {
    if (room.reading || room.server !== undefined) return
    room.reading = true
    const result = await client.ignore.readIgnoredUsersForRoom(roomJid)
    // Resumption reissues reads from a transport that can no longer answer them.
    if (!current(roomJid, room) || !sync.live) return
    room.reading = false
    if (result.status === 'refused' || result.status === 'unavailable') {
      logWarn(`IgnoredUsers: read ${result.status}`)
      return
    }
    const server = result.status === 'ok' ? result.items[0] ?? [] : []
    room.server = { users: server, replace: result.replace }
    // An empty server may never have received this device's ignores; keep them local only.
    if (server.length > 0) {
      const users = applyEdits(server, room.edits)
      const store = ignoreStore.getState()
      if (JSON.stringify(store.getIgnoredForRoom(roomJid)) !== JSON.stringify(users)) {
        store.setIgnoredForRoom(roomJid, users)
      }
    }
    await publish(roomJid, room)
  }

  function load(roomJid: string): void {
    let room = rooms.get(roomJid)
    if (!room) {
      const kept = carried.get(roomJid)
      carried.delete(roomJid)
      room = { edits: new Map(), ...kept, reading: false, publishing: false, uncertain: false, failures: 0 }
      rooms.set(roomJid, room)
    }
    void read(roomJid, room)
  }

  function loadActiveRoom(): void {
    const roomJid = roomStore.getState().activeRoomJid
    if (roomJid && sync.live) load(roomJid)
  }

  function carry(roomJid: string, room: RoomSync): void {
    clearTimer(room)
    if (room.edits.size) carried.set(roomJid, { edits: room.edits, refused: room.refused })
    rooms.delete(roomJid)
  }

  function endSession(): void {
    sync.live = false
    rooms.forEach(clearTimer)
    rooms.clear()
    carried.clear()
  }

  function followAccount(jid: string | null): void {
    const account = getBareJid(jid ?? '')
    if (!account) return
    if (sync.account && sync.account !== account) endSession()
    sync.account = account
  }

  const unsubscribePhase = client.internal.on('sessionPhase', (phase) => {
    sync.live = true
    if (phase.kind === 'fresh') {
      for (const [roomJid, room] of rooms) carry(roomJid, room)
      loadActiveRoom()
    } else {
      // A new transport never answers a request made on the old one.
      for (const [roomJid, room] of [...rooms]) {
        if (!room.reading) continue
        carry(roomJid, room)
        load(roomJid)
      }
      loadActiveRoom()
      for (const [roomJid, room] of rooms) {
        if (!room.reading && room.edits.size) schedule(roomJid, room, 0)
      }
    }
  })

  const unsubscribeRoom = roomStore.subscribe((next, previous) => {
    if (next.activeRoomJid !== previous.activeRoomJid) loadActiveRoom()
  })

  const unsubscribeEdits = subscribeIgnoreEdits((roomJid, identifier, edit) => {
    if (!sync.account || status === 'disconnected' || status === 'error') return
    const room = rooms.get(roomJid)
    const kept = room ?? carried.get(roomJid)
    // Before session announcement, take edits only for rooms already tracked by this account.
    if (!sync.live && !kept) return
    const local: RoomEdits = kept ?? { edits: new Map() }
    local.edits.set(identifier, edit)
    local.refused = undefined
    if (!room) {
      carried.set(roomJid, local)
      return
    }
    room.failures = 0
    if (sync.live && !room.reading) schedule(roomJid, room)
  })

  // `online` is acted on at the session phase, which says whether the session is the same one.
  const unsubscribeConnection = connectionStore.subscribe((next) => {
    followAccount(next.jid)
    if (next.status === status) return
    status = next.status
    if (status === 'disconnected' || status === 'error') endSession()
    else if (status !== 'online') {
      sync.live = false
      rooms.forEach(clearTimer)
    }
  })

  // Set up on a client that is already running, no phase or status change will arrive.
  followAccount(connectionStore.getState().jid)
  if (status === 'disconnected' || status === 'error') endSession()
  else if (status !== 'online') sync.live = false
  else loadActiveRoom()

  return () => {
    sync.attached = false
    unsubscribePhase(); unsubscribeRoom(); unsubscribeEdits(); unsubscribeConnection()
    // A rebind attaches again at once and keeps its requests and timers; a teardown ends the session.
    queueMicrotask(() => {
      if (sync.attached) return
      endSession()
      syncs.delete(client.internal)
    })
  }
}
