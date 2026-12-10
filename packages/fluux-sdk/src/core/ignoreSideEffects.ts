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
import { isItemNotFoundError } from '../hooks/shared/mamCursor'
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
}

// Kept per client: rebinding a running client must not read its rooms again.
const syncs = new WeakMap<SideEffectHost['internal'], IgnoreSync>()

export function setupIgnoreSideEffects(
  client: SideEffectHost,
  _options: SideEffectsOptions = {},
): () => void {
  const sync: IgnoreSync = syncs.get(client.internal) ?? { rooms: new Map(), carried: new Map() }
  syncs.set(client.internal, sync)
  const { rooms, carried } = sync
  // Bumped when work in progress no longer applies: its answer is discarded.
  let epoch = 0

  const online = () => connectionStore.getState().status === 'online'
  const listOf = (roomJid: string) => ignoreStore.getState().getIgnoredForRoom(roomJid)
  const serialize = (roomJid: string) => JSON.stringify(listOf(roomJid))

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
    if (!room?.read || room.publishing || !online()) return
    const users = listOf(roomJid)
    const sent = JSON.stringify(users)
    if (sent === room.baseline || sent === room.refused) return
    const mine = epoch
    const previous = room.baseline
    room.publishing = true
    // Until the server answers, it may hold either list.
    room.baseline = ''
    try {
      if (users.length > 0) await client.ignore.setIgnoredUsers(roomJid, users)
      // Removing an item that was never stored leaves what was asked for.
      else await client.ignore.removeIgnoredUsers(roomJid).catch((error: unknown) => {
        if (!isItemNotFoundError(error)) throw error
      })
      if (mine !== epoch) return
      room.failures = 0
      room.baseline = sent
    } catch (error) {
      if (mine !== epoch) return
      logWarn(`IgnoredUsers: publish failed: ${error instanceof Error ? error.message : String(error)}`)
      if (isDefinitiveRejection(error)) {
        room.baseline = previous
        room.refused = sent
      } else if (++room.failures <= MAX_PUBLISH_RETRIES && !room.timer) {
        schedule(roomJid, PUBLISH_RETRY_MS)
      }
    } finally {
      if (mine === epoch) {
        room.publishing = false
        // An edit made while this publish was in flight needs its own.
        if (!room.timer && serialize(roomJid) !== sent) schedule(roomJid)
      }
    }
  }

  async function load(roomJid: string): Promise<void> {
    const kept = carried.get(roomJid)
    carried.delete(roomJid)
    // A carried edit counts as one made during this read.
    const room: RoomSync = { baseline: serialize(roomJid), ...kept, read: false, publishing: false, failures: 0 }
    rooms.set(roomJid, room)
    const mine = epoch
    let server: IgnoredUser[] = []
    try {
      server = await client.ignore.fetchIgnoredUsersForRoom(roomJid)
    } catch (error) {
      logWarn(`IgnoredUsers: read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (mine !== epoch) return
    // An edit made while the read was in flight is newer than the server list.
    const adopt = server.length > 0 && serialize(roomJid) === room.baseline
    // A local list the server does not hold stays local until it changes.
    // The baseline comes before the adoption, which notifies the store subscriber.
    if (server.length > 0) room.baseline = JSON.stringify(server)
    room.read = true
    if (adopt) ignoreStore.getState().setIgnoredForRoom(roomJid, server)
    await publish(roomJid)
  }

  function loadActiveRoom(): void {
    const roomJid = roomStore.getState().activeRoomJid
    if (roomJid && online() && !rooms.has(roomJid)) void load(roomJid)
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
    epoch += 1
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
    if (phase.kind === 'fresh') {
      epoch += 1
      for (const [roomJid, room] of rooms) carry(roomJid, room)
      loadActiveRoom()
    } else {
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
      if (online()) schedule(roomJid)
    }
  })

  // `online` is acted on at the session phase, which says whether the session is the same one.
  let status = connectionStore.getState().status
  const unsubscribeConnection = connectionStore.subscribe((next) => {
    followAccount(next.jid)
    if (next.status === status) return
    status = next.status
    if (status === 'disconnected' || status === 'error') endSession()
    else if (status !== 'online') rooms.forEach(clearTimer)
  })

  // Set up on a client that is already running, no phase or status change will arrive.
  followAccount(connectionStore.getState().jid)
  if (status === 'disconnected' || status === 'error') endSession()
  else if (online()) carryOn()

  return () => {
    epoch += 1
    for (const [roomJid, room] of rooms) {
      // An unsettled read is discarded, so its room is read again.
      if (!room.read) carry(roomJid, room)
      clearTimer(room)
      room.publishing = false
    }
    unsubscribePhase(); unsubscribeRoom(); unsubscribeStore(); unsubscribeConnection()
  }
}
