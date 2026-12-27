import { connectionStore, roomStore, rosterStore, chatStore } from '@fluux/sdk'
import { quietRoomJids, mentionsOnlyRoomJids } from '@/utils/quietRoomJids'
import { platform } from '@/platform'
import { shortcutConversations } from '@/utils/shortcutConversation'
import { observeWidgetSupport, widgetSessionSupported, type WidgetWriteResult } from './widgetSupport'

/** Display names by bare JID, which title the pushes their sender sends. */
export interface PushSenderNames {
  contacts: Record<string, string>
  rooms: Record<string, string>
}

function namesByJid(entries: Iterable<{ jid: string; name: string }>): Record<string, string> {
  const names: Record<string, string> = {}
  for (const { jid, name } of entries) {
    if (name.trim()) names[jid] = name
  }
  return names
}

export function pushSenderNames(
  contacts: Iterable<{ jid: string; name: string }>,
  rooms: Iterable<{ jid: string; name: string }>,
): PushSenderNames {
  return { contacts: namesByJid(contacts), rooms: namesByJid(rooms) }
}

function supportsMirror(): boolean {
  return (platform().usesNativePush && platform().os === 'ios') ||
    (platform().publishesUnreadWidget && platform().os === 'macos' && widgetSessionSupported())
}

function mirrorCommand(command: string): string {
  return `plugin:${platform().os === 'macos' ? 'widgets' : 'push'}|${command}`
}

const WRITE_DELAY_MS = 1000
const MAX_SOURCE_BYTES = 2 * 1024 * 1024

async function avatarBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer | null> {
  const response = await fetch(url, { signal })
  const blob = await response.blob()
  if (blob.size > MAX_SOURCE_BYTES) return null
  return blob.arrayBuffer()
}

// Tauri runs each command in its own task, so two writes can reach the App Group in the opposite order to
// the one they were made in. On iPhone every write is numbered within this WebView's lifetime, which has a
// generation that grows with each reload (kept in session storage, so the clock never matters; without storage it
// sends no numbers at all). The native side refuses a write older than one it already admitted, including any write of an older generation.
const KEY = 'fluux.mirror.generation'
/** Null when session storage cannot keep the count: writes then carry no numbers, which the native side always
 * applies, so a failing store can never make it refuse an All-messages change or a logout. */
export function nextMirrorGeneration(storage: Pick<Storage, 'getItem' | 'setItem'>): number | null {
  try {
    const next = Number(storage.getItem(KEY) ?? 0) + 1
    storage.setItem(KEY, String(next))
    return next
  } catch {
    return null
  }
}
const generation = (() => {
  try { return nextMirrorGeneration(globalThis.sessionStorage) } catch { return null }
})()
let lastSequence = 0
function ordered<T extends Record<string, unknown>>(names: T): T | (T & { sequence: number; generation: number }) {
  if (platform().os !== 'ios' || generation === null) return names
  return { ...names, sequence: ++lastSequence, generation }
}

/** Sends one at a time, each after the previous one's acknowledgement or after `waitMs`, so a stalled
 * acknowledgement delays the next write briefly but never blocks it. */
export function serializeWrites(waitMs = 3000): <T>(send: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(send: () => Promise<T>) => {
    const run = tail.then(send, send)
    tail = Promise.race([run.catch(() => {}), new Promise(resolve => setTimeout(resolve, waitMs))])
    return run
  }
}
// Without a generation the writes carry no numbers, and the native side then refuses any older numbered write
// but cannot order unnumbered ones, so this lifetime submits them one at a time instead.
const inOrder = generation === null ? serializeWrites() : <T>(send: () => Promise<T>) => send()

// Wipes and image writes remain ordered across session hook remounts.
let writeQueue = Promise.resolve()
let stopActive: (() => void) | undefined

export async function clearAppleConversationMirror(): Promise<void> {
  if (!supportsMirror()) return
  stopActive?.()
  // Native input writes are serialized before suggestion deletion; a stalled
  // system callback must not keep the signed-in account visible to the extension.
  const pending = writeQueue
  const revoke = async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    const result = await inOrder(() => invoke<WidgetWriteResult | undefined>(mirrorCommand('set_sender_names'), {
      // Only the iPhone extension reads the marker; the macOS widget bridge rejects unknown fields.
      names: ordered({ account: null, contacts: {}, rooms: {}, avatars: {}, ...(platform().os === 'ios' ? { signedOut: true } : {}) }),
    }))
    if (platform().os === 'macos') observeWidgetSupport(result)
  }
  const wipe = revoke()
  // Preserve prompt revocation even when a system acknowledgement stalls, then wipe again
  // after every in-flight write and the first wipe. A new session queues behind that barrier.
  writeQueue = Promise.all([pending, wipe.catch(() => {})]).then(revoke).catch(() => {})
  await wipe
}

/** Starts the Apple shared-conversation mirror for iOS notifications or the macOS widget. */
export function startAppleConversationMirror(): () => void {
  if (!supportsMirror()) return () => {}

  let account = connectionStore.getState().jid?.split('/')[0] ?? null
  let generation = 0
  let stopped = false
  let shared: string | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const sent = new Set<string>()
  let reads = new AbortController()
  // The own nick each room last confirmed by occupancy this session, and the last names sent. A room is
  // only listed for filtering while its current nick is the confirmed one, so a nick changed by a bookmark
  // never meets the previous occupancy the native side keeps for it.
  const confirmedNicks = new Map<string, string>()
  let lastSent: Record<string, unknown> | null = null
  const nickConfirmed = (room: { jid: string; nickname?: string }) =>
    room.nickname !== undefined && confirmedNicks.get(room.jid) === room.nickname

  const invoke = async (command: string, args: Record<string, unknown>, isCurrent?: () => boolean) => {
    const { invoke: nativeInvoke } = await import('@tauri-apps/api/core')
    if (isCurrent && !isCurrent()) return undefined
    const send = () => nativeInvoke<WidgetWriteResult | undefined>(command, args)
    const result = await (command === mirrorCommand('set_sender_names') ? inOrder(send) : send())
    if (platform().os === 'macos' && !observeWidgetSupport(result)) stopActive?.()
    return result
  }
  const enqueue = (work: () => Promise<void>) => {
    writeQueue = writeQueue.then(work).catch((err) => console.warn('[NativePush] Notification mirror not shared:', err))
  }

  const write = async () => {
    if (stopped || !account) return
    if (!supportsMirror()) { stop(); return }
    const version = generation
    const owner = account
    const roster = rosterStore.getState()
    const ownsRoster = roster.isLoaded && roster.accountJid === owner
    const contacts = ownsRoster ? [...roster.contacts.values()] : []
    const rooms = ownsRoster ? [...roomStore.getState().rooms.values()] : []
    const names = pushSenderNames(contacts, rooms)
    const roomParticipants: Record<string, { ownNick: string; nicks: string[] }> = {}
    for (const room of rooms) {
      if (!names.rooms[room.jid] || !room.joined || !room.occupants.has(room.nickname)) continue
      roomParticipants[room.jid] = { ownNick: room.nickname, nicks: [...room.occupants.keys()].sort() }
    }
    const quietRooms = ownsRoster && platform().os === 'ios'
      ? quietRoomJids(rooms.filter(room => names.rooms[room.jid]))
      : []
    for (const [jid, participants] of Object.entries(roomParticipants)) confirmedNicks.set(jid, participants.ownNick)
    const mentionsOnlyRooms = ownsRoster && platform().os === 'ios'
      ? mentionsOnlyRoomJids(rooms.filter(room => names.rooms[room.jid] && nickConfirmed(room)))
      : []
    const conversations = ownsRoster
      ? shortcutConversations(owner, chatStore.getState().conversations.values(), rooms)
      : []
    const entries = [...contacts, ...rooms].filter(entity =>
      entity.avatar?.startsWith('blob:') || entity.avatar?.startsWith('data:image/'))
    const preserveIfEmpty = !ownsRoster
    const signature = JSON.stringify({
      owner, names, roomParticipants, quietRooms, mentionsOnlyRooms, conversations, preserveIfEmpty,
      sources: entries.map(({ jid, avatarHash, avatar }) => [jid, avatarHash, avatar]),
    })
    if (signature === shared) return
    const current = () => !stopped && version === generation && owner === account &&
      (!ownsRoster || (rosterStore.getState().accountJid === owner && rosterStore.getState().isLoaded))
    const sources = new Map<string, string>()
    const avatars: Record<string, string> = {}
    for (const entity of entries) {
      const url = entity.avatar!
      if (url.startsWith('blob:') && entity.avatarHash && /^[a-f0-9]{40}$/i.test(entity.avatarHash)) {
        const hash = entity.avatarHash.toLowerCase()
        sources.set(hash, url)
        avatars[entity.jid] = hash
      } else {
        try {
          const bytes = await avatarBytes(url, reads.signal)
          if (!current()) return
          if (!bytes) continue
          const digest = await crypto.subtle.digest('SHA-1', bytes)
          if (!current()) return
          const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
          sources.set(hash, url)
          avatars[entity.jid] = hash
        } catch {
          if (!current()) return
        }
      }
    }
    // Establish account ownership before sending any bytes. Native code wipes a previous account.
    const payload = { ...names, account: owner, avatars, conversations,
      ...(Object.keys(roomParticipants).length ? { roomParticipants } : {}),
      ...(quietRooms.length ? { quietRooms } : {}),
      ...(mentionsOnlyRooms.length ? { mentionsOnlyRooms } : {}),
      ...(preserveIfEmpty ? { preserveIfEmpty: true } : {}) }
    // Recorded before the acknowledgement: a room leaving Mentions only while this write is pending must
    // still be revoked, and the native side may already hold these names.
    if (!current()) return
    lastSent = payload
    await invoke(mirrorCommand('set_sender_names'), { names: ordered(payload) }, current)
    if (!current()) return
    for (const [hash, url] of sources) {
      if (!current()) return
      if (sent.has(hash)) continue
      try {
        const buffer = await avatarBytes(url, reads.signal)
        if (!buffer) continue
        const bytes = new Uint8Array(buffer)
        if (!current()) return
        let binary = ''
        for (const byte of bytes) binary += String.fromCharCode(byte)
        const result = await invoke(mirrorCommand('set_notification_avatar'), {
          avatar: { account: owner, hash, data: btoa(binary) },
        }, current)
        if (!current()) return
        if (result?.written) sent.add(hash)
      } catch {
        // A missing or undecodable cache entry leaves the notification without an image.
      }
    }
    if (!current()) return
    for (const hash of sent) if (!sources.has(hash)) sent.delete(hash)
    shared = signature
  }

  const schedule = () => {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      enqueue(write)
    }, WRITE_DELAY_MS)
  }
  const unsubscribeConnection = connectionStore.subscribe(() => {
    const next = connectionStore.getState().jid?.split('/')[0] ?? null
    if (next === account) return
    account = next
    generation++
    shared = null
    lastSent = null
    confirmedNicks.clear()
    sent.clear()
    clearTimeout(timer)
    timer = undefined
    // Queue the wipe immediately, even if React unmounts this hook during logout.
    reads.abort()
    reads = new AbortController()
    enqueue(async () => {
      await invoke(mirrorCommand('set_sender_names'), {
        names: ordered({ account: null, contacts: {}, rooms: {}, avatars: {} }),
      })
    })
    if (account) schedule()
  })
  const unsubscribeRoster = rosterStore.subscribe(schedule)
  // A room leaving Mentions only (the user chose All messages or Off) must stop being filtered at once: the
  // extension may run seconds later with the phone locked. This sends the last names with that room removed,
  // ahead of the delayed write and of avatar work, and cancels any write still in flight with the old level.
  const revokeFiltering = () => {
    const listed = lastSent?.mentionsOnlyRooms
    if (!lastSent || !Array.isArray(listed) || !account || platform().os !== 'ios') return false
    const rooms = roomStore.getState().rooms
    const stillListed = (listed as string[]).filter(jid => {
      const room = rooms.get(jid)
      return room && nickConfirmed(room) && mentionsOnlyRoomJids([room]).length === 1
    })
    if (stillListed.length === listed.length) return false
    generation++
    reads.abort()
    reads = new AbortController()
    const payload: Record<string, unknown> = { ...lastSent }
    if (stillListed.length) payload.mentionsOnlyRooms = stillListed
    else delete payload.mentionsOnlyRooms
    lastSent = payload
    shared = null
    const owner = account
    void invoke(mirrorCommand('set_sender_names'), { names: ordered(payload) }, () => account === owner && !stopped)
      .catch((err) => console.warn('[NativePush] Notification mirror not shared:', err))
    schedule()
    return true
  }
  const unsubscribeRooms = roomStore.subscribe(() => { if (!revokeFiltering()) schedule() })
  const unsubscribeChats = chatStore.subscribe(schedule)
  schedule()

  const stop = () => {
    stopped = true
    reads.abort()
    generation++
    clearTimeout(timer)
    unsubscribeConnection()
    unsubscribeRoster()
    unsubscribeRooms()
    unsubscribeChats()
    if (stopActive === stop) stopActive = undefined
  }
  stopActive = stop
  return stop
}
