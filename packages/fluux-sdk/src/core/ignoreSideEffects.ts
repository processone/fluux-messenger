/**
 * Ignored users sync (docs/XEP-IGNORED_USERS.md).
 *
 * Reads a room's list the first time the room is active in a session and
 * publishes that room's local edits whole after a short debounce. A session
 * runs until the connection is `disconnected` or the account changes. Nothing
 * is published for a room before its read has settled.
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

export function setupIgnoreSideEffects(
  client: SideEffectHost,
  _options: SideEffectsOptions = {},
): () => void {
  let account: string | undefined
  // Bumped when the session ends or on teardown: older work must not touch the store or send.
  let epoch = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  const requested = new Set<string>()
  // The list last known to match the server, serialized, for each room whose read has settled.
  const baselines = new Map<string, string>()
  const publishing = new Set<string>()

  const online = () => connectionStore.getState().status === 'online'
  const listOf = (roomJid: string) => ignoreStore.getState().getIgnoredForRoom(roomJid)
  const serialize = (roomJid: string) => JSON.stringify(listOf(roomJid))

  function clearTimer(): void {
    if (timer) clearTimeout(timer)
    timer = undefined
  }

  function schedule(delayMs = PUBLISH_DEBOUNCE_MS): void {
    clearTimer()
    timer = setTimeout(() => {
      timer = undefined
      for (const roomJid of baselines.keys()) void publish(roomJid)
    }, delayMs)
  }

  async function publish(roomJid: string): Promise<void> {
    const baseline = baselines.get(roomJid)
    if (baseline === undefined || publishing.has(roomJid) || !online()) return
    const users = listOf(roomJid)
    const sent = JSON.stringify(users)
    if (sent === baseline) return
    const mine = epoch
    publishing.add(roomJid)
    try {
      if (users.length === 0) await client.ignore.removeIgnoredUsers(roomJid)
      else await client.ignore.setIgnoredUsers(roomJid, users)
      if (mine !== epoch) return
      failures = 0
      baselines.set(roomJid, sent)
    } catch (error) {
      if (mine !== epoch) return
      logWarn(`IgnoredUsers: publish failed: ${error instanceof Error ? error.message : String(error)}`)
      // A refusal would only be repeated: it waits for the next change.
      if (!isDefinitiveRejection(error) && ++failures <= MAX_PUBLISH_RETRIES && !timer) schedule(PUBLISH_RETRY_MS)
    } finally {
      if (mine === epoch) {
        publishing.delete(roomJid)
        // An edit made while this publish was in flight needs its own.
        if (!timer && serialize(roomJid) !== sent) schedule()
      }
    }
  }

  async function load(roomJid: string): Promise<void> {
    requested.add(roomJid)
    const mine = epoch
    const localAtFetch = serialize(roomJid)
    let server: IgnoredUser[] = []
    try {
      server = await client.ignore.fetchIgnoredUsersForRoom(roomJid)
    } catch (error) {
      logWarn(`IgnoredUsers: read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (mine !== epoch) return
    // An edit made while the read was in flight is newer than the server list.
    const adopt = server.length > 0 && serialize(roomJid) === localAtFetch
    // The baseline comes first: adopting the server list notifies the store subscriber.
    // A local list the server does not hold stays local until it changes.
    baselines.set(roomJid, server.length > 0 ? JSON.stringify(server) : localAtFetch)
    if (adopt) ignoreStore.getState().setIgnoredForRoom(roomJid, server)
    await publish(roomJid)
  }

  function loadActiveRoom(): void {
    const roomJid = roomStore.getState().activeRoomJid
    if (roomJid && online() && !requested.has(roomJid)) void load(roomJid)
  }

  function endSession(): void {
    epoch += 1
    clearTimer()
    failures = 0
    requested.clear()
    baselines.clear()
    publishing.clear()
  }

  const unsubscribeRoom = roomStore.subscribe((next, previous) => {
    if (next.activeRoomJid !== previous.activeRoomJid) loadActiveRoom()
  })

  const unsubscribeStore = ignoreStore.subscribe((next, previous) => {
    if (next.ignoredUsers === previous.ignoredUsers) return
    failures = 0
    if (online()) schedule()
  })

  let status = connectionStore.getState().status
  const unsubscribeConnection = connectionStore.subscribe((next) => {
    const jid = getBareJid(next.jid ?? '')
    if (jid) {
      if (account && account !== jid) endSession()
      account = jid
    }
    if (next.status === status) return
    status = next.status
    if (status === 'disconnected') endSession()
    else if (status !== 'online') clearTimer()
    else {
      loadActiveRoom()
      // Edits made while the connection was away are still unsent.
      schedule(0)
    }
  })

  return () => {
    endSession()
    unsubscribeRoom(); unsubscribeStore(); unsubscribeConnection()
  }
}
