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

// On iPhone, Tauri runs each command in its own task, so two names writes submitted together can reach the App Group in
// the opposite order and let a stale snapshot restore filtering or clear the logout marker. Every names write
// therefore starts only after the previous one was acknowledged, which the native side does as soon as the
// names are published, never after the share-suggestion work.
let namesTail: Promise<unknown> = Promise.resolve()
function sendInOrder<T>(send: () => Promise<T>): Promise<T> {
  const run = namesTail.then(send, send)
  namesTail = run.catch(() => {})
  return run
}

// A command sent by a page that is then reloaded still runs, and can reach the native side after the new page's
// revocation or logout. On iPhone each page therefore registers its identity at load through the web view's own
// message channel, which WebKit delivers in page-lifecycle order (a Tauri command has no such order), and the
// native side refuses a names write from any page that is not the last to register. A write without an identity
// is applied only while no page has ever registered, so a page whose registration failed keeps trying: a failure
// is never remembered, and the next write registers again before it is sent.
interface DocumentChannel { postMessage(message: string): Promise<unknown> }
const documentId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
let registration: Promise<boolean> | undefined
function ensureRegistered(): Promise<boolean> {
  if (registration) return registration
  const channel = (globalThis as { webkit?: { messageHandlers?: { fluuxDocument?: DocumentChannel } } })
    .webkit?.messageHandlers?.fluuxDocument
  if (!channel) return Promise.resolve(false)
  const attempt = channel.postMessage(documentId).then(() => true, () => false)
  registration = attempt
  void attempt.then(done => { if (!done && registration === attempt) registration = undefined })
  return attempt
}
void ensureRegistered()

async function submitNames(
  names: Record<string, unknown>,
  isCurrent?: () => boolean,
): Promise<WidgetWriteResult | undefined> {
  const { invoke } = await import('@tauri-apps/api/core')
  const send = async () => {
    const tagged = platform().os === 'ios' && await ensureRegistered()
    if (isCurrent && !isCurrent()) return undefined
    return invoke<WidgetWriteResult | undefined>(mirrorCommand('set_sender_names'), {
      names: tagged ? { ...names, document: documentId } : names,
    })
  }
  // The macOS widget bridge acknowledges only after its own work, so queueing behind it would hold a logout
  // wipe behind a stalled write; only the iPhone acknowledges at the save.
  return platform().os === 'ios' ? sendInOrder(send) : send()
}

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
    // Only the iPhone extension reads the marker; the macOS widget bridge rejects unknown fields.
    const result = await submitNames({ account: null, contacts: {}, rooms: {}, avatars: {}, ...(platform().os === 'ios' ? { signedOut: true } : {}) })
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
    // For names, the owner is checked when the send starts, so a write queued behind another cannot publish a
    // stopped session's snapshot after logout or an account change.
    let result: WidgetWriteResult | undefined
    if (command === mirrorCommand('set_sender_names')) {
      result = await submitNames(args.names as Record<string, unknown>, isCurrent)
    } else {
      const { invoke: nativeInvoke } = await import('@tauri-apps/api/core')
      if (isCurrent && !isCurrent()) return undefined
      result = await nativeInvoke<WidgetWriteResult | undefined>(command, args)
    }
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
    await invoke(mirrorCommand('set_sender_names'), { names: payload }, current)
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
        names: { account: null, contacts: {}, rooms: {}, avatars: {} },
      })
    })
    if (account) schedule()
  })
  const unsubscribeRoster = rosterStore.subscribe(schedule)
  // A room leaving Mentions only (the user chose All messages or Off) must stop being filtered at once: the
  // extension may run seconds later with the phone locked. This sends the last names with that room removed,
  // ahead of the delayed write and of avatar work, and abandons the avatar reads still running for the old level.
  // A names write already sent finishes first: writes are submitted one at a time, so the revocation follows it.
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
    void invoke(mirrorCommand('set_sender_names'), { names: payload }, () => account === owner && !stopped)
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
