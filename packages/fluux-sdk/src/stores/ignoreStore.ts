import { createStore } from 'zustand/vanilla'
import { persist } from 'zustand/middleware'
import { getResource } from '../core/jid'
import { buildScopedStorageKey } from '../utils/storageScope'
import { isValidIgnoreEntry } from '../utils/ignoredUsers'

const STORAGE_KEY_BASE = 'fluux-ignored-users'
const EMPTY_IGNORED_ARRAY: IgnoredUser[] = []

function getScopedStorageKey(): string {
  return buildScopedStorageKey(STORAGE_KEY_BASE)
}

/**
 * Persisted payload for a scope with nothing stored. `persist` keeps the
 * in-memory state when `getItem` returns null, so returning null after an
 * account switch would leave the previous account's list in place.
 */
function emptyPersistedIgnoreState() {
  return { state: { ignoredUsers: {} }, version: 0 }
}

/**
 * An ignored user entry, stored per room.
 *
 * @category Stores
 */
export interface IgnoredUser {
  /**
   * Stable identifier for matching messages.
   * Priority: occupantId (XEP-0421) > bareJid > nick.
   */
  identifier: string
  /** Display name for the UI */
  displayName: string
  /** Real JID if known (for display purposes) */
  jid?: string
}

export interface IgnoreEdit {
  /** No user means remove this identifier. */
  user?: IgnoredUser
}

type IgnoreEditListener = (roomJid: string, identifier: string, edit: IgnoreEdit) => void
const ignoreEditListeners = new Set<IgnoreEditListener>()

/** @internal Listen for explicit edits, not changes caused by hydration or server reads. */
export function subscribeIgnoreEdits(listener: IgnoreEditListener): () => void {
  ignoreEditListeners.add(listener)
  return () => { ignoreEditListeners.delete(listener) }
}

/**
 * Ignore state for managing per-room ignored users.
 *
 * Ignored users' messages are hidden client-side in the room view and in search.
 * State is persisted to localStorage so it survives page reloads.
 *
 * @category Stores
 */
interface IgnoreState {
  /** Map of roomJid → list of ignored users */
  ignoredUsers: Record<string, IgnoredUser[]>

  addIgnored: (roomJid: string, user: IgnoredUser) => void
  removeIgnored: (roomJid: string, identifier: string) => void
  /** Replace the full ignore list for a single room (used for server sync) */
  setIgnoredForRoom: (roomJid: string, users: IgnoredUser[]) => void
  isIgnored: (roomJid: string, identifier: string) => boolean
  getIgnoredForRoom: (roomJid: string) => IgnoredUser[]
  rehydrate: () => void
  reset: () => void
}

export const ignoreStore = createStore<IgnoreState>()(
  persist(
    (set, get) => ({
      ignoredUsers: {},

      addIgnored: (roomJid, user) => {
        if (!isValidIgnoreEntry(user)) return
        const { ignoredUsers } = get()
        const existing = ignoredUsers[roomJid] ?? EMPTY_IGNORED_ARRAY
        const cached = existing.find(entry => entry.identifier === user.identifier)
        const retained = cached && isValidIgnoreEntry(cached) ? cached : undefined
        // Record intent before synchronous subscribers can make a newer edit.
        ignoreEditListeners.forEach(listener => listener(roomJid, user.identifier, { user: retained ?? user }))
        if (retained) return
        const users = cached ? existing.map(entry => entry === cached ? user : entry) : [...existing, user]
        set({ ignoredUsers: { ...ignoredUsers, [roomJid]: users } })
      },

      setIgnoredForRoom: (roomJid, users) => {
        set((state) => {
          const newIgnored = { ...state.ignoredUsers }
          if (users.length === 0) {
            delete newIgnored[roomJid]
          } else {
            newIgnored[roomJid] = users
          }
          return { ignoredUsers: newIgnored }
        })
      },

      removeIgnored: (roomJid, identifier) => {
        ignoreEditListeners.forEach(listener => listener(roomJid, identifier, {}))
        const { ignoredUsers } = get()
        const existing = ignoredUsers[roomJid]
        if (!existing) return
        const filtered = existing.filter(u => u.identifier !== identifier)
        if (filtered.length === existing.length) return
        const newIgnored = { ...ignoredUsers }
        if (filtered.length === 0) delete newIgnored[roomJid]
        else newIgnored[roomJid] = filtered
        set({ ignoredUsers: newIgnored })
      },

      isIgnored: (roomJid, identifier) => {
        const users = get().ignoredUsers[roomJid]
        return users?.some(u => u.identifier === identifier) ?? false
      },

      getIgnoredForRoom: (roomJid) => {
        return get().ignoredUsers[roomJid] ?? EMPTY_IGNORED_ARRAY
      },

      rehydrate: () => {
        ignoreStore.persist.rehydrate()
      },

      reset: () => {
        set({ ignoredUsers: {} })
        try {
          localStorage.removeItem(getScopedStorageKey())
        } catch {
          // Ignore storage errors
        }
      },
    }),
    {
      name: STORAGE_KEY_BASE,
      storage: {
        getItem: () => {
          const scopedKey = getScopedStorageKey()
          try {
            let str = localStorage.getItem(scopedKey)
            // Migration: copy from base key if scoped key is empty
            if (!str && scopedKey !== STORAGE_KEY_BASE) {
              const legacy = localStorage.getItem(STORAGE_KEY_BASE)
              if (legacy) {
                localStorage.setItem(scopedKey, legacy)
                localStorage.removeItem(STORAGE_KEY_BASE)
                str = legacy
              }
            }
            if (!str) return emptyPersistedIgnoreState()
            return JSON.parse(str)
          } catch {
            localStorage.removeItem(scopedKey)
            return emptyPersistedIgnoreState()
          }
        },
        setItem: (_, value) => {
          try {
            localStorage.setItem(getScopedStorageKey(), JSON.stringify(value))
          } catch {
            // Storage quota exceeded or other error, continue without persistence
          }
        },
        removeItem: () => {
          try {
            localStorage.removeItem(getScopedStorageKey())
          } catch {
            // Ignore storage errors
          }
        },
      },
    }
  )
)

/**
 * Check whether a room message was sent by an ignored user.
 *
 * Matching priority: occupantId (XEP-0421) > JID via nickToJidCache > nick.
 * Also cross-matches the stored `jid` field against `nickToJidCache` so that
 * messages without occupantId (e.g., MAM history) are still caught when the
 * identifier is an occupantId.
 */
export function isMessageFromIgnoredUser(
  ignoredUsers: IgnoredUser[],
  msg: { occupantId?: string; nick: string },
  nickToJidCache?: Map<string, string>,
): boolean {
  if (ignoredUsers.length === 0) return false
  const ignoredIds = new Set(ignoredUsers.map(u => u.identifier))
  const ignoredJids = new Set(ignoredUsers.map(u => u.jid).filter(Boolean))

  // Check occupantId first (XEP-0421, most reliable)
  if (msg.occupantId && ignoredIds.has(msg.occupantId)) return true
  // Check by JID via nickToJidCache (matches when identifier is bareJid OR occupantId with stored jid)
  if (nickToJidCache) {
    const jid = nickToJidCache.get(msg.nick)
    if (jid && (ignoredIds.has(jid) || ignoredJids.has(jid))) return true
  }
  // Check by nick (least reliable, last resort)
  if (ignoredIds.has(msg.nick)) return true
  return false
}

/**
 * Check whether a room message is a reply quoting an ignored user.
 *
 * When `replyTo.to` is present (XEP-0461), the value is the full occupant JID
 * (e.g. `room@conference/nick`).  We extract the nick and run the same
 * matching logic used for direct messages from ignored users.
 */
export function isReplyToIgnoredUser(
  ignoredUsers: IgnoredUser[],
  replyTo: { to?: string } | undefined,
  nickToJidCache?: Map<string, string>,
): boolean {
  if (!replyTo?.to || ignoredUsers.length === 0) return false

  const nick = getResource(replyTo.to)
  if (!nick) return false

  return isMessageFromIgnoredUser(ignoredUsers, { nick }, nickToJidCache)
}

/**
 * Strip reactions (XEP-0444) contributed by ignored users from a reactions map.
 *
 * Reactions are stored on the *target* message keyed by reactor nick. Because
 * the target is usually authored by a non-ignored user, the message survives
 * the message-level ignore filter — so an ignored user's emoji would still be
 * shown unless its reactor entry is removed here. Reactors are matched by nick
 * with the same logic used for messages (nick > JID via nickToJidCache).
 *
 * Returns the original `reactions` reference when nothing is removed, so
 * callers can rely on referential equality to skip re-renders. Returns
 * `undefined` when every reaction came from ignored users.
 */
export function filterIgnoredReactions(
  reactions: Record<string, string[]> | undefined,
  ignoredUsers: IgnoredUser[],
  nickToJidCache?: Map<string, string>,
): Record<string, string[]> | undefined {
  if (!reactions || ignoredUsers.length === 0) return reactions

  let changed = false
  const result: Record<string, string[]> = {}
  for (const [emoji, reactors] of Object.entries(reactions)) {
    const kept = reactors.filter(
      nick => !isMessageFromIgnoredUser(ignoredUsers, { nick }, nickToJidCache),
    )
    if (kept.length !== reactors.length) changed = true
    if (kept.length > 0) result[emoji] = kept
  }

  if (!changed) return reactions
  return Object.keys(result).length > 0 ? result : undefined
}

/** The author of a room message, as its row records them. */
export interface QuotedAuthor {
  occupantId?: string
  nick: string
  /**
   * The row holds the reference a reply names as a server archive id, its own or an
   * edit's, so it is the quoted message; a weaker id may belong to another message.
   */
  exact?: boolean
}

/**
 * Whether `next` names who wrote a quoted message on better evidence than `prev`:
 * a row matching the reply's reference as a server archive id outranks one matching
 * a weaker id, and among rows matched alike an occupant id outranks a nick. A lookup
 * that finds no better evidence leaves the earlier author in place.
 */
export function improvesQuotedAuthor(prev: QuotedAuthor | undefined, next: QuotedAuthor): boolean {
  if (!prev) return true
  if (!!next.exact !== !!prev.exact) return !!next.exact
  return !!next.occupantId && !prev.occupantId
}

/** One key per quoted message as the reply names it: a reference and the address it qualifies it with. */
export function quotedMessageKey(replyTo: { id: string; to?: string }): string {
  return JSON.stringify([replyTo.id, replyTo.to ?? null])
}

/**
 * Check whether an ignore list names the author of a room message as search
 * verifies authors. A message stamped with an occupant id is matched by that id
 * and by the JID the room tied to it (`occupantIdToJidCache`). A message without
 * one is matched only by a nick the list itself names: the room's nick-to-JID map
 * tells who holds a nick now, not who held it when the message was sent.
 */
export function isVerifiedAuthorIgnored(
  ignoredUsers: IgnoredUser[],
  author: QuotedAuthor,
  occupantIdToJidCache?: Map<string, string>,
): boolean {
  if (!author.occupantId) return ignoredUsers.some(user => user.identifier === author.nick)
  const jid = occupantIdToJidCache?.get(author.occupantId)
  return ignoredUsers.some(user =>
    user.identifier === author.occupantId || (!!jid && (user.identifier === jid || user.jid === jid)))
}

/**
 * Check whether a room reply quotes an ignored user, by the verified author of the
 * quoted message when it is known: that still names them after they leave or
 * another occupant takes their nick. Without the quoted message, only a nick the
 * list names matches the address the reply names.
 */
export function isReplyToIgnoredAuthor(
  ignoredUsers: IgnoredUser[],
  replyTo: { to?: string } | undefined,
  quoted: QuotedAuthor | undefined,
  occupantIdToJidCache?: Map<string, string>,
): boolean {
  return quoted
    ? isVerifiedAuthorIgnored(ignoredUsers, quoted, occupantIdToJidCache)
    : isReplyToIgnoredUser(ignoredUsers, replyTo)
}

/**
 * Room messages as search shows them under a room's ignore list: without the
 * messages ignored users sent or the replies quoting them, matched by verified
 * authors, and without their reactions on the rest. `quotedAuthors` holds the
 * authors of the quoted messages the caller found, by {@link quotedMessageKey}.
 * Reactions name only a nick, so only a nick the list names removes one.
 *
 * A message that loses no reaction is kept as the same object, so memoized rows
 * skip re-rendering.
 */
export function hideIgnoredRoomMessages<T extends {
  occupantId?: string
  nick: string
  replyTo?: { id: string; to?: string }
  reactions?: Record<string, string[]>
}>(
  messages: T[],
  ignoredUsers: IgnoredUser[],
  occupantIdToJidCache?: Map<string, string>,
  quotedAuthors?: ReadonlyMap<string, QuotedAuthor>,
): T[] {
  if (ignoredUsers.length === 0) return messages
  return messages
    .filter(message =>
      !isVerifiedAuthorIgnored(ignoredUsers, message, occupantIdToJidCache) &&
      !isReplyToIgnoredAuthor(ignoredUsers, message.replyTo,
        message.replyTo?.id ? quotedAuthors?.get(quotedMessageKey(message.replyTo)) : undefined, occupantIdToJidCache))
    .map(message => {
      const reactions = filterIgnoredReactions(message.reactions, ignoredUsers)
      return reactions === message.reactions ? message : { ...message, reactions }
    })
}

export type { IgnoreState }
