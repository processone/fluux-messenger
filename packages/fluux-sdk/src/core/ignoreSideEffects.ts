/**
 * Ignored users sync (docs/XEP-IGNORED_USERS.md).
 *
 * Reads a room's list the first time the room is active in a session and
 * publishes that room's local edits whole after a short debounce. A fresh
 * session reads again and keeps the edits the server may not have; a resumed
 * one carries on. Disconnecting, a terminal error or another account forgets
 * everything. Nothing is published for a room before its read has settled.
 *
 * @module Core/IgnoreSideEffects
 */

import type { SideEffectHost } from './sideEffectHost'
import type { SideEffectsOptions } from './chatSideEffects'
import { connectionStore } from '../stores/connectionStore'
import { ignoreStore, type IgnoredUser } from '../stores/ignoreStore'
import { roomStore } from '../stores/roomStore'
import { getBareJid } from './jid'
import { logWarn } from './logger'

const PUBLISH_DEBOUNCE_MS = 1_000
const PUBLISH_RETRY_MS = 30_000
const MAX_PUBLISH_RETRIES = 3

/** A definitive server answer, as opposed to silence or a transport failure. */
function isDefinitiveRejection(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'StanzaError'
}

/** What a room's local list is held against. Lists are compared serialized. */
interface RoomBaseline {
  /**
   * The local list when the read began, replaced by the server's if the read
   * returns one, then by each list the server accepts. Empty, which matches no
   * list, after a write that may or may not have arrived.
   */
  baseline: string
  /** The list the server refused, not to be sent again as it is. */
  refused?: string
}

interface RoomSync extends RoomBaseline {
  /** The server read has settled. */
  read: boolean
  publishing: boolean
  failures: number
  timer?: ReturnType<typeof setTimeout>
}

interface IgnoreSync {
  account?: string
  rooms: Map<string, RoomSync>
  /** Rooms with edits the server may not have, waiting to be read again. */
  carried: Map<string, RoomBaseline>
  /** The session has been announced and not lost since. The status turns online first. */
  live: boolean
  attached: boolean
}

// Kept per client: a rebind must not repeat a read or a request still in flight.
const syncs = new WeakMap<SideEffectHost['internal'], IgnoreSync>()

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
  const listOf = (roomJid: string) => ignoreStore.getState().getIgnoredForRoom(roomJid)
  const serialize = (roomJid: string) => JSON.stringify(listOf(roomJid))

  // An answer for a record no longer held belongs to work that was given up.
  const current = (roomJid: string, room: RoomSync) => sync.attached && rooms.get(roomJid) === room

  function clearTimer(room: RoomSync): void {
    if (room.timer) clearTimeout(room.timer)
    room.timer = undefined
  }

  function schedule(roomJid: string, delayMs = PUBLISH_DEBOUNCE_MS): void {
    const room = rooms.get(roomJid)
    if (!room) return
    clearTimer(room)
    room.timer = setTimeout(() => {
      room.timer = undefined
      void publish(roomJid)
    }, delayMs)
  }

  async function publish(roomJid: string): Promise<void> {
    const room = rooms.get(roomJid)
    if (!room?.read || room.publishing || !sync.live || !sync.attached) return
    const users = listOf(roomJid)
    const sent = JSON.stringify(users)
    if (sent === room.baseline || sent === room.refused) return
    const previous = room.baseline
    room.publishing = true
    // Until the server answers, it may hold either list.
    room.baseline = ''
    try {
      if (users.length > 0) await client.ignore.setIgnoredUsers(roomJid, users)
      // Removing an item that was never stored leaves what was asked for.
      else await client.ignore.removeIgnoredUsers(roomJid).catch((error: unknown) => {
        // The condition alone: an error that only mentions it is another answer.
        if ((error as { condition?: string }).condition !== 'item-not-found') throw error
      })
      if (!current(roomJid, room)) return
      room.failures = 0
      room.baseline = sent
    } catch (error) {
      if (!current(roomJid, room)) return
      logWarn(`IgnoredUsers: publish failed: ${error instanceof Error ? error.message : String(error)}`)
      if (isDefinitiveRejection(error)) {
        room.baseline = previous
        room.refused = sent
      } else if (++room.failures <= MAX_PUBLISH_RETRIES && !room.timer) {
        schedule(roomJid, PUBLISH_RETRY_MS)
      }
    } finally {
      if (current(roomJid, room)) {
        room.publishing = false
        // An edit made while this publish was in flight needs its own.
        if (!room.timer && serialize(roomJid) !== sent) schedule(roomJid)
      }
    }
  }

  async function load(roomJid: string): Promise<void> {
    const kept = carried.get(roomJid)
    carried.delete(roomJid)
    const atRead = serialize(roomJid)
    // A carried edit counts as one made during this read.
    const room: RoomSync = { baseline: atRead, ...kept, read: false, publishing: false, failures: 0 }
    rooms.set(roomJid, room)
    const result = await client.ignore.readIgnoredUsersForRoom(roomJid)
    // With the connection lost, the phase that follows it reads the room again.
    if (!current(roomJid, room) || !sync.live) return
    if (result.status === 'refused' || result.status === 'unavailable') {
      logWarn(`IgnoredUsers: read ${result.status}`)
      // Only a change made from here on may be written over a list nobody read.
      room.baseline = atRead
      room.read = true
    } else {
      const server = (result.status === 'ok' && result.items[0]) || []
      // An edit made while the read was in flight is newer than the server list.
      const adopt = server.length > 0 && serialize(roomJid) === room.baseline
      // A local list the server does not hold stays local until it changes.
      // The baseline comes before the adoption, which notifies the store subscriber.
      if (server.length > 0) room.baseline = JSON.stringify(server)
      room.read = true
      if (adopt) ignoreStore.getState().setIgnoredForRoom(roomJid, server)
    }
    await publish(roomJid)
  }

  function loadActiveRoom(): void {
    const roomJid = roomStore.getState().activeRoomJid
    if (roomJid && sync.live && !rooms.has(roomJid)) void load(roomJid)
  }

  /** Reads the active room if it is new to this session, and sends what is unsent. */
  function carryOn(): void {
    loadActiveRoom()
    for (const roomJid of rooms.keys()) schedule(roomJid, 0)
  }

  /** Forgets a room's read and writes, keeping an edit the server may not have. */
  function carry(roomJid: string, room: RoomSync): void {
    clearTimer(room)
    if (serialize(roomJid) !== room.baseline) carried.set(roomJid, { baseline: room.baseline, refused: room.refused })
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
        if (room.read) continue
        carry(roomJid, room)
        void load(roomJid)
      }
      carryOn()
    }
  })

  const unsubscribeRoom = roomStore.subscribe((next, previous) => {
    if (next.activeRoomJid !== previous.activeRoomJid) loadActiveRoom()
  })

  const unsubscribeStore = ignoreStore.subscribe((next, previous) => {
    for (const [roomJid, room] of rooms) {
      if (next.ignoredUsers[roomJid] === previous.ignoredUsers[roomJid]) continue
      room.failures = 0
      room.refused = undefined
      if (sync.live) schedule(roomJid)
    }
  })

  // `online` is acted on at the session phase, which says whether the session is the same one.
  let status = connectionStore.getState().status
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
    unsubscribePhase(); unsubscribeRoom(); unsubscribeStore(); unsubscribeConnection()
    // A rebind attaches again at once and keeps its requests and timers; a teardown ends the session.
    queueMicrotask(() => {
      if (sync.attached) return
      endSession()
      syncs.delete(client.internal)
    })
  }
}
