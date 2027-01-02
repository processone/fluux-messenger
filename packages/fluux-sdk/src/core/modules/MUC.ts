import { attachmentElements } from './attachmentElements'
import { captureOccupantAvatar } from '../../utils/avatarState'
import { xml, Element, type Client } from '@xmpp/client'
import { BaseModule, type ModuleDependencies } from './BaseModule'
import { OmemoRoomResolver } from './OmemoRoomRecipients'
import { MUCVoice } from './MUCVoice'
import type { RoomVoiceRequest } from '../types/events'
import type { MAM } from './MAM'
import { getBareJid, getLocalPart, getResource, getDomain } from '../jid'
import { stripNickWhitespace } from '../nick'
import { generateUUID } from '../../utils/uuid'
import { getStorageScopeJid } from '../../utils/storageScope'
import { generateQuickChatSlug } from '../wordlist'
import { hasStableOccupantIdentity, isNonAnonymousRoom, isPrivateRoom, supportsOmemoRoom } from '../roomCapabilities'
import { buildForeignExtensions, parseBookmarkItem } from '../bookmarkItem'
import { notifyLevelUpdates, savedNotifyLevel, type NotifyLevel, type NotifyLevelFields } from '../notifyLevel'
import { createOriginIdElement } from './messagingUtils'
import { PRESENCE_PRIORITY } from '../config'
import {
  NS_MUC,
  NS_MUC_USER,
  NS_MUC_OWNER,
  NS_MUC_ADMIN,
  NS_BOOKMARKS,
  NS_PUBSUB,
  NS_HATS,
  NS_DISCO_ITEMS,
  NS_DISCO_INFO,
  NS_RSM,
  NS_DATA_FORMS,
  NS_FLUUX,
  NS_MAM,
  NS_NICK,
  NS_VCARD_UPDATE,
  NS_OCCUPANT_ID,
  NS_COMMANDS,
  NS_RETRACT,
  NS_MESSAGE_MODERATE,
  NS_CHATSTATES,
  NS_HINTS,
} from '../namespaces'
import type {
  Room,
  RoomOccupant,
  RoomAffiliation,
  OmemoRoomDevices,
  RoomRole,
  Hat,
  PresenceShow,
  PageRequest,
  PageInfo,
  AdminRoom,
  RoomFeatures,
  RoomMessage,
  FileAttachment,
  ChatStateNotification,
} from '../types'
import type { StoredRoomMessage } from '../types/message-internal'
import { parseXMPPError, formatXMPPError, hasErrorCondition } from '../../utils/xmppError'
import { RoomJoinError } from '../errors'
import { toHatCommandError } from '../../utils/hatCommandError'
import { buildDataFormSubmit, parseDataForm } from '../../utils/dataForm'
import { logInfo, logWarn, logError as logErr } from '../logger'
import type { StanzaClaim } from '../stanzaRouting'

/**
 * Multi-User Chat (MUC) module for group chat functionality.
 *
 * Implements XEP-0045 Multi-User Chat for joining, managing, and interacting
 * with group chat rooms. Also handles XEP-0402 PEP Native Bookmarks for
 * persistent room bookmarks.
 *
 * @remarks
 * This module is accessed via `client.rooms` on the XMPPClient instance.
 *
 * @example Joining a room
 * ```typescript
 * await client.rooms.joinRoom('room@conference.example.com', 'MyNickname')
 * ```
 *
 * @example Creating a quick chat (temporary room)
 * ```typescript
 * const roomJid = await client.rooms.createQuickChat('MyNick', 'Discussion topic', [
 *   'alice@example.com',
 *   'bob@example.com'
 * ])
 * ```
 *
 * @example Managing bookmarks
 * ```typescript
 * // Fetch all bookmarks
 * const { roomsToAutojoin } = await client.rooms.fetchBookmarks()
 *
 * // Add a bookmark with autojoin
 * await client.rooms.setBookmark('room@conference.example.com', {
 *   name: 'Team Chat',
 *   nick: 'Me',
 *   autojoin: true
 * })
 *
 * // Remove a bookmark
 * await client.rooms.removeBookmark('room@conference.example.com')
 * ```
 *
 * @example Inviting users
 * ```typescript
 * await client.rooms.inviteToRoom('room@conference.example.com', 'user@example.com', 'Join us!')
 * ```
 *
 * @category Core
 */
/** Default timeout for room join (in milliseconds) */
const JOIN_TIMEOUT_MS = 30000

/** Maximum number of join retry attempts */
const MAX_JOIN_RETRIES = 1

/** Timeout for disco#info queries to rooms (in milliseconds) */
const DISCO_QUERY_TIMEOUT_MS = 10000

/**
 * Pending join info for timeout tracking
 */
interface PendingJoin {
  timeoutId: ReturnType<typeof setTimeout>
  retryCount: number
  nickname: string
  avatarHashes?: readonly string[]
  options?: { maxHistory?: number; password?: string; isQuickChat?: boolean }
}

/**
 * Awaitable outcome of an in-flight join, returned by {@link MUC.joinResult}.
 * Settled exactly once: resolved on self-presence (110), rejected on a terminal
 * error or after the retry budget is exhausted. Reused across timeout retries.
 */
interface JoinDeferred {
  promise: Promise<void>
  resolve: () => void
  reject: (err: RoomJoinError) => void
  settled: boolean
}

/** What a caller of MUC.setBookmark gives (the same shape as its options). */
interface BookmarkSaveOptions {
  name: string
  nick: string
  autojoin?: boolean
  password?: string
  notifyLevel?: NotifyLevel
  notifyAll?: boolean
}

/**
 * The bookmark fields a caller of MUC.setBookmark must give. `nick` is
 * `undefined` for a bookmark that stores none.
 */
interface BookmarkDetails {
  name: string
  nick: string | undefined
  autojoin: boolean
}

/**
 * What a bookmark save carries over when its caller leaves it out: a publish
 * replaces the whole stored item (see MUC.setBookmark).
 */
interface SavedBookmarkFields {
  password?: string
  notifyLevel: NotifyLevel
  /** The `<extensions>` children Fluux does not own, serialized. */
  extensions: string[]
  /**
   * The bookmark's name, nickname and autojoin, which a save keeps where its
   * caller left them unchanged (see MUC.setBookmark). Absent when no bookmark
   * is stored.
   */
  details?: BookmarkDetails
}

/** A room's session-only notification choice; both fields absent when it has none. */
type SessionNotifyChoice = Pick<NotifyLevelFields, 'notifyAll' | 'notifyOff'>

/** No session-only choice: the level saved in the bookmark applies. */
const NO_SESSION_CHOICE: SessionNotifyChoice = { notifyAll: undefined, notifyOff: undefined }

function sessionNotifyChoiceOf(room: NotifyLevelFields): SessionNotifyChoice {
  return { notifyAll: room.notifyAll, notifyOff: room.notifyOff }
}

function sameSessionNotifyChoice(room: NotifyLevelFields, choice: SessionNotifyChoice): boolean {
  return room.notifyAll === choice.notifyAll && !!room.notifyOff === !!choice.notifyOff
}

/**
 * The notification choices of a room while at least one saved choice waits
 * for its bookmark publish (see MUC.setRoomNotifyLevel). Choices are numbered
 * in the order they are made.
 */
interface PendingNotifyChoices {
  /** Whether the account the choices were made on is still the current one. */
  isAccountCurrent: () => boolean
  /** The room's latest choice, saved or for the session: the one the room shows. */
  latest: number
  /** Saved choices whose bookmark write has not finished. */
  saving: number
  /**
   * The session choice the room returns to when the saved choices still
   * waiting fail: the one it had before the first of them, or what the latest
   * choice that took effect since left: a session-only choice, or none once
   * the bookmark stored a saved one.
   */
  fallback: SessionNotifyChoice
  /** The choice `fallback` comes from; 0 for the room's state before the first saved choice. */
  fallbackFrom: number
}

/**
 * The name, nickname and autojoin a save publishes. The caller gives them as
 * Fluux showed them when the save was asked for (`startedFrom`). A field it
 * changed is published as given; one it left takes the bookmark's value when
 * the save's turn comes (`latest`), so a change made meanwhile or elsewhere is
 * kept, a nickname removed there included. Everything is as given when either
 * is unknown: a room Fluux did not hold as bookmarked, or no bookmark stored.
 */
function mergeBookmarkDetails(
  options: BookmarkSaveOptions,
  startedFrom: BookmarkDetails | undefined,
  latest: BookmarkDetails | undefined,
): BookmarkDetails {
  const given: BookmarkDetails = { name: options.name, nick: options.nick, autojoin: !!options.autojoin }
  if (!startedFrom || !latest) return given
  return {
    name: given.name === startedFrom.name ? latest.name : given.name,
    nick: given.nick === startedFrom.nick ? latest.nick : given.nick,
    autojoin: given.autojoin === startedFrom.autojoin ? latest.autojoin : given.autojoin,
  }
}

/**
 * Cancel a bookmark write whose account or connection changed since it was
 * asked for (see MUC.queueBookmarkWrite).
 */
function assertBookmarkWriteCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new DOMException('Bookmark write cancelled: the account or connection changed', 'AbortError')
}

/**
 * Awaitable outcome of an in-flight nick change (XEP-0045 §7.6), returned by
 * {@link MUC.changeNick}. Distinct from {@link JoinDeferred} because a *failed*
 * nick change (e.g. the new nick is taken) leaves the occupant still in the room
 * under the old nick — it must never touch the room's `joined` state.
 */
interface NickChangeDeferred {
  newNick: string
  promise: Promise<void>
  resolve: () => void
  reject: (err: RoomJoinError) => void
  settled: boolean
  timeoutId: ReturnType<typeof setTimeout>
}

/** Stanza shapes this module may handle. Exported so the routing test
 * checks the real claims rather than a copy of them. */
export const MUC_CLAIMS: readonly StanzaClaim[] = [
    { kind: 'presence', child: { name: 'x', ns: NS_MUC_USER } },
    { kind: 'presence', type: 'error' },
    { kind: 'message', child: { name: 'x', ns: NS_DATA_FORMS } },
    // ejabberd sends offline affiliation changes as normal messages without a type.
    { kind: 'message', child: { name: 'x', ns: NS_MUC_USER } },
    { kind: 'message', type: 'error' },
  ]

function readRoomAvatarHashes(query: Element): readonly string[] | undefined {
  const forms = query.getChildren('x', NS_DATA_FORMS).filter(form => {
    const types = form.getChildren('field').filter(field => field.attrs.var === 'FORM_TYPE')
    return form.attrs.type === 'result' && types.length === 1 && types[0].attrs.type === 'hidden' &&
      types[0].getChildren('value').length === 1 &&
      types[0].getChildText('value') === 'http://jabber.org/protocol/muc#roominfo'
  })
  if (forms.length !== 1) return
  const fields = forms[0].getChildren('field').filter(field => field.attrs.var === 'muc#roominfo_avatarhash')
  if (fields.length === 0) return []
  if (fields.length !== 1) return
  const hashes = fields[0].getChildren('value').map(value => value.getText().trim().toLowerCase())
    .filter(hash => /^[0-9a-f]{40}$/.test(hash))
  if (hashes.length) return [...new Set(hashes)]
}

export class MUC extends BaseModule {
  private readonly recipients: OmemoRoomResolver
  private readonly voice: MUCVoice
  /** Track pending room joins for timeout handling */
  private pendingJoins = new Map<string, PendingJoin>()
  private joinedRoomDiscovery = new Map<string, { issued: number; applied: number }>()

  /** Queue claims are separate from joins that have actually started. */
  private queuedJoins = new Map<string, symbol>()

  /** Track the awaitable outcome of in-flight joins (see joinResult). */
  private joinDeferreds = new Map<string, JoinDeferred>()

  /** Track in-flight nick changes (see changeNick), keyed by room JID. */
  private pendingNickChanges = new Map<string, NickChangeDeferred>()

  /**
   * Buffer for occupant presences during room join.
   * Occupants are accumulated here while isJoining is true,
   * then flushed in a single batch when join completes.
   * This reduces store updates from ~50 to ~1 for large rooms.
   */
  private pendingOccupants = new Map<string, RoomOccupant[]>()

  /**
   * The archive, for the one room concern that needs it: catching a room's
   * history back up on demand. MUC owns the verb because a user asks to
   * resync ROOMS; MAM owns how that is fetched.
   */
  private readonly mam: MAM

  constructor(deps: ModuleDependencies, mam: MAM) {
    super(deps)
    this.mam = mam
    this.voice = new MUCVoice(deps)
    this.recipients = new OmemoRoomResolver(deps)
  }

  /**
   * Rooms whose affiliation lists the server refused to share (forbidden).
   * Remembered for the client's lifetime so member discovery isn't retried
   * (3 IQs + warnings) on every reconnect. A restart — or a permission change
   * followed by a restart — clears it. Keyed by account as well as room: one
   * client serves every account it switches to, and a refusal for one account
   * says nothing about another.
   */
  private membersForbiddenRooms = new Set<string>()

  private membersForbiddenKey(roomJid: string): string {
    return JSON.stringify([getStorageScopeJid(), roomJid])
  }

  /**
   * The rooms whose bookmark, as Fluux holds it, is known to match the stored
   * one, and the connection that showed it: the connection's bookmark refresh
   * returned them, or Fluux saved them on that connection. A save takes what it
   * carries over (other clients' extensions, the saved password and
   * notification level) from Fluux's copy only for these rooms, and reads the
   * stored bookmark first for any other.
   *
   * Every new connection starts with none. After a page reload, a resumed
   * stream or a new session, Fluux's copy can be older than the stored one:
   * the snapshot predates changes made elsewhere, and a resumed stream
   * delivers again events Fluux already handled, older bookmark versions
   * included, because the resume counter leaves out the answers to Fluux's
   * own requests. The copy stays unconfirmed while the connection's refresh
   * has not answered, and after it fails.
   */
  private confirmedBookmarks: { connection: Client | null; rooms: Set<string> } = { connection: null, rooms: new Set() }

  /**
   * The last bookmark write (save or removal) of each room that has one in
   * progress. A save decides what to carry over, from Fluux's copy or a read
   * of the stored bookmark, then publishes and updates the store. A second
   * write of the same room started meanwhile would decide from the state
   * before the first publish and undo it: an autojoin toggle republishing the
   * level a notification change just replaced, for example. Each write of a
   * room therefore starts once the previous one has finished, whatever its
   * outcome.
   */
  private bookmarkWrites = new Map<string, Promise<unknown>>()

  /** Numbers the notification choices made with setRoomNotifyLevel, in order. */
  private notifyChoiceCount = 0

  /**
   * The rooms with a saved notification choice waiting for its bookmark
   * publish, and what each shows if that publish fails (see setRoomNotifyLevel).
   */
  private pendingNotifyChoices = new Map<string, PendingNotifyChoices>()

  /**
   * Room presence, voice data forms, and correlated message errors.
   *
   * The second claim is deliberately wider than what MUC consumes: a join or
   * nick-change error echoes `<x muc/>` (or nothing) rather than `muc#user`, so
   * it is indistinguishable from a contact presence error by shape alone.
   * `handle()` consumes it only when a request is in flight for that room and
   * otherwise declines, and Roster's broader presence claim picks it up.
   */
  readonly claims = MUC_CLAIMS

  handle(stanza: Element): boolean | void {
    if (stanza.is('message')) {
      const from = stanza.attrs.from
      if (from && !getResource(from) && stanza.attrs.type !== 'error') {
        const user = stanza.getChild('x', NS_MUC_USER)
        const codes = user?.getChildren('status').map(s => s.attrs.code) ?? []
        if (user?.getChild('item') || codes.some(code => ['104', '172', '173', '174'].includes(code))) {
          this.recipients.invalidate(from)
        }
        if (stanza.attrs.type === 'groupchat' && codes.includes('104') && this.deps.stores?.room.getRoom(from)?.joined) {
          void this.refreshJoinedRoomFeatures(from)
        }
      }
      return this.voice.handle(stanza)
    }
    if (stanza.is('presence')) {
      const mucUser = stanza.getChild('x', NS_MUC_USER)
      if (mucUser) {
        this.handleMUCPresence(stanza, mucUser)
        return true
      }
      // Join- and nick-change-error presences echo <x muc> (or nothing), not
      // muc#user, so they miss the gate above. Route them to fail whichever
      // request is in flight for the room.
      if (stanza.attrs.type === 'error') {
        const roomJid = getBareJid(stanza.attrs.from ?? '')
        if (roomJid && this.pendingJoins.has(roomJid)) {
          this.failJoin(stanza, roomJid)
          return true
        }
        if (roomJid && this.pendingNickChanges.has(roomJid)) {
          this.failNickChange(roomJid, stanza)
          return true
        }
      }
    }
    return false
  }

  private handleMUCPresence(stanza: Element, mucUser: Element): void {
    const from = stanza.attrs.from
    if (!from) return

    const roomJid = getBareJid(from)
    const nick = getResource(from)
    const type = stanza.attrs.type

    if (!nick) {
      // Room-level presence (e.g. a join error). Only fail the join when one is
      // actually in flight — a stray room-level error must not reset an
      // already-joined room's state. (Mirrors the nick-level branch below.)
      if (type === 'error' && this.pendingJoins.has(roomJid)) {
        this.failJoin(stanza, roomJid)
      }
      return
    }

    if (type === 'error') {
      if (this.pendingJoins.has(roomJid)) {
        this.failJoin(stanza, roomJid)
      } else if (this.pendingNickChanges.has(roomJid)) {
        // A rejected nick change (e.g. conflict) — we stay in the room under the
        // old nick, so only settle the changeNick() outcome; leave room state alone.
        this.failNickChange(roomJid, stanza)
      } else {
        console.error(`[MUC] Presence error for ${from}`)
      }
      return
    }

    // Parse MUC user info
    const item = mucUser.getChild('item')
    const affiliation = item?.attrs.affiliation as RoomAffiliation
    const role = item?.attrs.role as RoomRole
    const realJid = item?.attrs.jid

    // Check for status codes
    const statuses = mucUser.getChildren('status').map(s => s.attrs.code)
    const isSelf = statuses.includes('110')
    if (this.recipients.isTracking(roomJid)) {
      // Membership follows affiliations, not online presence or temporary roles.
      const previous = this.deps.stores?.room.getRoom(roomJid)?.occupants.get(nick)
      const changed = affiliation && (previous?.affiliation !== affiliation ||
        getBareJid(previous.jid ?? '') !== getBareJid(realJid ?? ''))
      if (changed || (isSelf && type === 'unavailable' && !statuses.includes('303')) ||
          statuses.some(code => ['301', '321', '322', '332'].includes(code))) {
        this.recipients.invalidate(roomJid)
      }
    }
    this.voice.handlePresence(roomJid, nick, role, isSelf, type === 'unavailable')

    if (type === 'unavailable') {
      // XEP-0045 §7.6: a nick change is signalled by <status code="303"/> on the
      // OLD nick's unavailable presence (the new nick rides in <item nick="…"/>).
      // Drop the old-nick occupant; the paired available presence for the new nick
      // re-adds it. This is NOT a room-leave — even for self, whose 303 presence
      // also carries status 110 and must not flip the room to "not joined".
      if (statuses.includes('303')) {
        this.deps.emitSDK('room:occupant-left', { roomJid, nick })
        const newNick = item?.attrs.nick
        if (newNick && newNick !== nick) {
          // Transient, session-scoped timeline notice ("<old> is now known as
          // <new>"). Empty body → never a sidebar preview; noLocalStore → not
          // persisted or indexed (presence isn't archived, so it can't be
          // reconstructed on reload anyway).
          const nickChangeMessage: StoredRoomMessage = {
            type: 'groupchat',
            id: generateUUID(),
            stanzaId: undefined,
            originId: undefined,
            roomJid,
            from: `${roomJid}/${nick}`,
            nick,
            occupantId: undefined,
            body: '',
            timestamp: new Date(),
            receivedAt: new Date(),
            isOutgoing: isSelf,
            noLocalStore: true,
            systemEvent: { kind: 'nick-changed', oldNick: nick, newNick },
          }
          this.deps.emitSDK('room:message', {
            roomJid,
            message: nickChangeMessage,
            isLiveArrival: true,
            incrementUnread: false,
            incrementMentions: false,
          })
        }
        return
      }
      if (isSelf) {
        // SDK event only - binding calls store.setRoomJoined
        this.joinedRoomDiscovery.delete(roomJid)
        this.deps.emitSDK('room:joined', { roomJid, joined: false })
      } else {
        // SDK event only - binding calls store.removeOccupant
        this.deps.emitSDK('room:occupant-left', { roomJid, nick })
      }
      return
    }

    // Parse presence details (show)
    const show = stanza.getChildText('show') as PresenceShow | undefined

    // XEP-0317: Hats
    const hats: Hat[] = []
    const hatsEl = stanza.getChild('hats', NS_HATS)
    if (hatsEl) {
      for (const hatEl of hatsEl.getChildren('hat')) {
        if (hatEl.attrs.uri && hatEl.attrs.title) {
          hats.push({
            uri: hatEl.attrs.uri,
            title: hatEl.attrs.title,
            hue: hatEl.attrs.hue ? parseFloat(hatEl.attrs.hue) : undefined,
          })
        }
      }
    }

    // XEP-0398: User Avatar to vCard-Based Avatars Conversion
    // Parse avatar hash from XEP-0153 vcard-temp:x:update in presence
    const xUpdate = stanza.getChild('x', NS_VCARD_UPDATE)
    const avatarHash = xUpdate?.getChildText('photo') || undefined

    // XEP-0421: Anonymous Unique Occupant Identifiers
    const occupantIdEl = stanza.getChild('occupant-id', NS_OCCUPANT_ID)
    const occupantId = occupantIdEl?.attrs.id

    captureOccupantAvatar(this.avatarState, roomJid, nick, avatarHash, realJid, occupantId)

    const occupant: RoomOccupant = {
      nick,
      jid: realJid,
      affiliation: affiliation || 'none',
      role: role || 'none',
      show: show || undefined,
      hats: hats.length > 0 ? hats : undefined,
      avatarHash,
      ...(occupantId && { occupantId }),
    }

    if (isSelf) {
      const invalidationJid = realJid ?? this.deps.getCurrentJid() ?? undefined
      // Nick change confirmed (XEP-0045 §7.6): the server echoes our new nick as a
      // self-presence. We never left the room, so update our occupant + nickname and
      // add the renamed occupant WITHOUT the full join completion (no MAM refetch,
      // re-bookmark, or room:joined toggle).
      const pendingNick = this.pendingNickChanges.get(roomJid)
      if (pendingNick && pendingNick.newNick === nick) {
        this.clearPendingNickChange(roomJid, 'resolve')
        this.deps.emitSDK('room:self-occupant', { roomJid, occupant })
        this.deps.emitSDK('room:occupant-joined', { roomJid, occupant })
        if (avatarHash) {
          this.deps.emit('occupantAvatarUpdate', roomJid, nick, avatarHash, realJid, occupantId, invalidationJid)
        }
        return
      }

      // Our own status change (or any later self-presence) in a room we are already in:
      // the server echoes it in every joined room. It is not a join, so skip the join
      // completion (room:joined toggle, avatar restore, MAM preview, bookmark and
      // capability checks) and only refresh our occupant.
      if (!this.pendingJoins.has(roomJid)) {
        const joinedRoom = this.deps.stores?.room.getRoom(roomJid)
        if (joinedRoom?.joined && !joinedRoom.isJoining) {
          this.deps.emitSDK('room:self-occupant', { roomJid, occupant })
          this.deps.emitSDK('room:occupant-joined', { roomJid, occupant })
          if (avatarHash) {
            this.deps.emit('occupantAvatarUpdate', roomJid, nick, avatarHash, realJid, occupantId, invalidationJid)
          }
          return
        }
      }

      // The password this join actually got in with — read before clearPendingJoin
      // drops the pending entry. Only recorded on success, so a wrong password is
      // never persisted (and never re-sent on the next join).
      const pendingJoin = this.pendingJoins.get(roomJid)
      const acceptedPassword = pendingJoin?.options?.password

      // Clear the join timeout - we successfully joined
      this.clearPendingJoin(roomJid)
      this.settleJoinSuccess(roomJid)

      // Capture occupant count before flushing (flush deletes the buffer)
      const pendingCount = this.pendingOccupants.get(roomJid)?.length ?? 0

      // Flush any buffered occupants before processing self
      // This reduces store updates from ~N to 1 for large rooms
      this.flushPendingOccupants(roomJid)

      // SDK events only - bindings call store methods
      this.deps.emitSDK('room:joined', { roomJid, joined: true })
      this.deps.emitSDK('room:self-occupant', { roomJid, occupant })
      const target = { kind: 'muc' as const, room: roomJid, participants: [] }
      const manager = this.deps.getE2EEManager?.()
      if (manager && (manager.getPinnedStrategy(target) === 'omemo:2' || this.deps.requiresRoomOmemo?.(roomJid)) && !manager.isForcedPlaintext(target)) {
        void this.resolveOmemoRecipients(roomJid)
      }

      logInfo(`Room joined: ${roomJid} (${affiliation}/${role}, ${pendingCount + 1} occupants)`)

      if (pendingJoin?.avatarHashes) this.deps.emit('mucJoined', roomJid, nick, pendingJoin.avatarHashes)
      else this.deps.emit('mucJoined', roomJid, nick)

      // Remember a working room password (skip quick chats - they're transient) so
      // later sessions can rejoin unattended: keep it in the store for this session
      // and in the bookmark's XEP-0402 <password/> across restarts (issue #1126).
      const room = this.deps.stores?.room.getRoom(roomJid)
      if (room && !room.isQuickChat) {
        const passwordIsNew = !!acceptedPassword && acceptedPassword !== room.password
        if (passwordIsNew) {
          // SDK event only - binding calls store.updateRoom
          this.deps.emitSDK('room:updated', { roomJid, updates: { password: acceptedPassword } })
        }

        // Auto-bookmark the room if not already bookmarked; if it IS bookmarked,
        // only re-publish when we learned a new password. The notification
        // level and other fields are left out so the save keeps the saved ones.
        if (!room.isBookmarked) {
          this.setBookmark(roomJid, {
            name: room.name,
            nick: nick,
            autojoin: false,
            password: acceptedPassword,
          }).catch(() => {
            // Ignore bookmark errors - room join was still successful
          })
        } else if (passwordIsNew) {
          this.updateBookmark(roomJid, {
            nick: nick,
            password: acceptedPassword,
          }).catch(() => {
            // Ignore bookmark errors - room join was still successful
          })
        }
      }

      // Re-query room capabilities if initial disco#info failed before join.
      // Now that we've joined, the room definitely exists and should respond.
      // This recovers from transient disco failures (e.g. IRC gateways that
      // only respond after join) while keeping genuinely unsupported rooms disabled.
      if (room && room.supportsReactions === false) {
        this.refreshJoinedRoomFeatures(roomJid).then(features => {
          if (features) {
            const updates: Partial<Room> = {}
            if (features.supportsReactions === true) updates.supportsReactions = true
            if (features.supportsMAM === true && !room.supportsMAM) updates.supportsMAM = true
            if (features.supportsHats === true && !room.supportsHats) updates.supportsHats = true
            // Recover anonymity flags too: if the pre-join disco failed we defaulted
            // these to false; the post-join re-query is authoritative.
            if (features.isNonAnonymous !== room.isNonAnonymous) updates.isNonAnonymous = features.isNonAnonymous
            if (features.isPrivate !== room.isPrivate) updates.isPrivate = features.isPrivate
            if (features.isIrcGateway === true && !room.isIrcGateway) updates.isIrcGateway = true
            if (Object.keys(updates).length > 0) {
              this.deps.emitSDK('room:updated', { roomJid, updates })
            }
          }
        }).catch(() => {
          // Ignore re-query errors - room was already joined with conservative defaults
        })
      }

      // SDK event only - binding calls store.addOccupant
      this.deps.emitSDK('room:occupant-joined', { roomJid, occupant })

      // XEP-0398: Trigger avatar fetch if occupant has avatar hash (skip self - we use own avatar)
      if (avatarHash) {
        this.deps.emit('occupantAvatarUpdate', roomJid, nick, avatarHash, realJid, occupantId, invalidationJid)
      }
    } else {
      // Check if room is in joining state - buffer occupants to reduce re-renders
      const room = this.deps.stores?.room.getRoom(roomJid)
      if (room?.isJoining) {
        // Buffer the occupant for batch processing
        const buffer = this.pendingOccupants.get(roomJid) || []
        buffer.push(occupant)
        this.pendingOccupants.set(roomJid, buffer)
      } else {
        // Post-join store update timing is owned by createStoreBindings.
        this.deps.emitSDK('room:occupant-joined', { roomJid, occupant })

        if (avatarHash) {
          this.deps.emit('occupantAvatarUpdate', roomJid, nick, avatarHash, realJid, occupantId)
        }
      }
    }
  }

  /**
   * Clear a pending join timeout for a room.
   * Called when join succeeds, fails with error, or is manually cancelled.
   */
  private clearPendingJoin(roomJid: string): void {
    const pending = this.pendingJoins.get(roomJid)
    if (pending) {
      clearTimeout(pending.timeoutId)
      this.pendingJoins.delete(roomJid)
    }
  }


  /**
   * Get the in-flight join's outcome deferred, creating one if none is pending.
   * A retry (handleJoinTimeout re-invoking joinRoom) sees a still-pending
   * deferred and reuses it; a fresh join after a settled one replaces it.
   */
  private getOrCreateJoinDeferred(roomJid: string): JoinDeferred {
    const existing = this.joinDeferreds.get(roomJid)
    if (existing && !existing.settled) return existing

    let resolve!: () => void
    let reject!: (err: RoomJoinError) => void
    const promise = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
    // Swallow rejection when nobody awaits joinResult (e.g. SDK-internal joins);
    // independent consumers still observe it via the returned promise.
    promise.catch(() => {})

    const deferred: JoinDeferred = { promise, resolve, reject, settled: false }
    this.joinDeferreds.set(roomJid, deferred)
    return deferred
  }

  private settleJoinSuccess(roomJid: string): void {
    const deferred = this.joinDeferreds.get(roomJid)
    if (deferred && !deferred.settled) {
      deferred.settled = true
      deferred.resolve()
    }
  }

  private settleJoinError(roomJid: string, error: RoomJoinError): void {
    const deferred = this.joinDeferreds.get(roomJid)
    if (deferred && !deferred.settled) {
      deferred.settled = true
      deferred.reject(error)
    }
  }

  /**
   * Handle a presence error that fails an in-flight join: log, clear timers,
   * emit the room state cleanup, and reject the joinResult() outcome.
   */
  private failJoin(stanza: Element, roomJid: string): void {
    const error = parseXMPPError(stanza)
    const summary = error ? formatXMPPError(error) : 'unknown'
    console.error(`[MUC] Room error for ${roomJid}: ${summary}`)
    // Read before clearPendingJoin drops it: whether the refused join carried a
    // password is what separates "asks for one" from "that one was wrong".
    const passwordSent = Boolean(this.pendingJoins.get(roomJid)?.options?.password)
    // Surface in the exportable XMPP console as an at-a-glance error event
    // (the raw error stanza is already logged, this is the readable summary).
    this.deps.emitSDK('console:event', { message: `Failed to join ${roomJid}: ${summary}`, category: 'error' })
    this.clearFailedJoin(
      roomJid,
      new RoomJoinError(roomJid, error?.condition ?? 'undefined-condition', error?.type, error?.text, { passwordSent })
    )
  }

  /** Release the membership attempt on every terminal failure, including a failed send. */
  private clearFailedJoin(roomJid: string, error: RoomJoinError): void {
    this.clearPendingJoin(roomJid)
    this.pendingOccupants.delete(roomJid)
    this.deps.emitSDK('room:updated', { roomJid, updates: { joined: false, isJoining: false } })
    this.settleJoinError(roomJid, error)
  }

  /**
   * Mark scheduled membership work and return its owner-scoped release.
   *
   * @internal Session orchestration may release an abandoned queue even after
   * SM resumes. A newer queue claim or an actual join consumes that authority.
   */
  queueRoomJoin(roomJid: string): () => void {
    if (this.deps.stores?.room.getRoom(roomJid)?.joined) return () => {}
    const owner = Symbol(roomJid)
    this.queuedJoins.set(roomJid, owner)
    this.deps.emitSDK('room:updated', { roomJid, updates: { isJoining: true } })
    return () => {
      if (this.queuedJoins.get(roomJid) !== owner) return
      this.queuedJoins.delete(roomJid)
      if (!this.deps.stores?.room.getRoom(roomJid)?.joined) {
        this.deps.emitSDK('room:updated', { roomJid, updates: { isJoining: false } })
      }
    }
  }

  /**
   * Join a room on the user's behalf, without anyone awaiting the outcome.
   *
   * Used by the reconnect paths, which walk the bookmarks and rejoin what the
   * user had open. A failure there has no caller to reject to and no dialog to
   * show it in: the room would simply sit in the list, not joined, with no
   * stated reason. So the failure is announced instead, and the rejection is
   * absorbed here rather than surfacing as an unhandled rejection.
   *
   * @param roomJid - Bare JID of the room to rejoin.
   * @param nickname - Nickname to rejoin under.
   * @param options - Same join options as {@link joinRoom}.
   */
  async autojoinRoom(
    roomJid: string,
    nickname: string,
    options?: { password?: string; knownFeatures?: RoomFeatures | null }
  ): Promise<void> {
    try {
      await this.joinRoom(roomJid, nickname, options)
    } catch (err) {
      const joinError = err instanceof RoomJoinError ? err : null
      this.deps.emitSDK('room:autojoin-error', {
        roomJid,
        reason: joinError?.reason ?? 'unknown',
        error: err instanceof Error ? err.message : String(err),
        condition: joinError?.condition ?? 'undefined-condition',
        errorType: joinError?.errorType,
      })
    }
  }

  /**
   * Await the outcome of an in-flight {@link joinRoom}.
   *
   * Resolves when the room confirms the join (self-presence, status 110) and
   * rejects with a {@link RoomJoinError} on a terminal error (password required,
   * nickname conflict, members-only, banned, …) or after the join times out.
   * Resolves immediately when there is no registered deferred for the room.
   *
   * @param roomJid - The room JID passed to joinRoom.
   */
  joinResult(roomJid: string): Promise<void> {
    return this.joinDeferreds.get(roomJid)?.promise ?? Promise.resolve()
  }

  /**
   * Settle an in-flight join as succeeded without a real self-presence.
   *
   * @internal Used by DemoClient, which simulates the server by emitting join
   * events directly instead of routing a status-110 self-presence through
   * {@link handle}; without this the joinResult() deferred would never settle
   * and awaiting callers (e.g. the Join Room modal) would hang. Production code
   * must not call this — real joins settle via the self-presence path.
   */
  confirmSimulatedJoin(roomJid: string): void {
    this.settleJoinSuccess(roomJid)
  }

  /**
   * Release pending joins, nickname changes, and voice state on client teardown.
   * A resumable transport interruption preserves the room session and must not
   * call this cleanup.
   */
  cleanup(): void {
    this.invalidateOmemoRecipients()
    this.voice.cleanup()
    // Clear all pending join timeouts
    for (const pending of Array.from(this.pendingJoins.values())) {
      clearTimeout(pending.timeoutId)
    }
    this.pendingJoins.clear()
    this.joinedRoomDiscovery.clear()
    for (const roomJid of this.queuedJoins.keys()) {
      this.deps.emitSDK('room:updated', { roomJid, updates: { isJoining: false } })
    }
    this.queuedJoins.clear()
    this.pendingOccupants.clear()
    // Reject any unresolved join outcomes so joinResult() awaiters don't hang.
    for (const [roomJid, deferred] of Array.from(this.joinDeferreds.entries())) {
      if (!deferred.settled) {
        deferred.settled = true
        deferred.reject(new RoomJoinError(roomJid, 'disconnected'))
      }
    }
    this.joinDeferreds.clear()
    // Reject any unresolved nick changes so changeNick() awaiters don't hang.
    for (const roomJid of Array.from(this.pendingNickChanges.keys())) {
      this.clearPendingNickChange(roomJid, new RoomJoinError(roomJid, 'timeout'))
    }
  }

  /**
   * Flush buffered occupants for a room in a single batch update.
   * This reduces store updates from ~N to 1 for large rooms during join.
   */
  private flushPendingOccupants(roomJid: string): void {
    const occupants = this.pendingOccupants.get(roomJid)
    if (occupants && occupants.length > 0) {
      // SDK event only - binding calls store.batchAddOccupants
      this.deps.emitSDK('room:occupants-batch', { roomJid, occupants })

      // XEP-0398: Trigger avatar fetch for all occupants with avatar hashes
      for (const occupant of occupants) {
        if (occupant.avatarHash) {
          this.deps.emit('occupantAvatarUpdate',
            roomJid,
            occupant.nick,
            occupant.avatarHash,
            occupant.jid,
            occupant.occupantId,
          )
        }
      }
    }
    this.pendingOccupants.delete(roomJid)
  }

  /**
   * Handle join timeout - called when no self-presence is received within timeout period.
   * Will retry once before giving up.
   */
  private handleJoinTimeout(roomJid: string): void {
    const pending = this.pendingJoins.get(roomJid)
    if (!pending) return

    const room = this.deps.stores?.room.getRoom(roomJid)
    if (!room || room.joined) {
      // Room already joined or removed, clean up
      this.pendingJoins.delete(roomJid)
      return
    }

    if (pending.retryCount < MAX_JOIN_RETRIES) {
      // Retry joining - DON'T delete the pending entry yet,
      // so startJoinTimeout can read the retry count
      logWarn(`Room join timeout: ${roomJid}, retrying (attempt ${pending.retryCount + 1}/${MAX_JOIN_RETRIES})`)
      // Re-call joinRoom which will set up a new timeout with incremented retry count
      this.joinRoom(roomJid, pending.nickname, pending.options).catch(err => {
        console.error(`[MUC] Retry join failed for ${roomJid}:`, err)
      })
    } else {
      // Max retries reached, give up
      logErr(`Room join timeout: ${roomJid} after ${MAX_JOIN_RETRIES} retries, giving up`)
      this.clearFailedJoin(roomJid, new RoomJoinError(roomJid, 'timeout'))
    }
  }

  /**
   * Start a join timeout for a room.
   * If no self-presence is received within the timeout, will retry or give up.
   */
  private startJoinTimeout(roomJid: string, nickname: string, options?: PendingJoin['options'], avatarHashes?: readonly string[]): void {
    // Get current retry count BEFORE clearing (to preserve count across retries)
    const existingPending = this.pendingJoins.get(roomJid)
    const retryCount = existingPending ? existingPending.retryCount + 1 : 0

    // Clear any existing timeout for this room
    this.clearPendingJoin(roomJid)

    const timeoutId = setTimeout(() => {
      this.handleJoinTimeout(roomJid)
    }, JOIN_TIMEOUT_MS)

    this.pendingJoins.set(roomJid, {
      timeoutId,
      retryCount,
      nickname,
      options,
      avatarHashes,
    })
  }

  /**
   * Join a MUC room.
   *
   * Sends presence to the room to join as an occupant. Creates the room
   * in the local store if it doesn't exist, and requests message history.
   *
   * @param roomJid - The room JID to join (e.g., 'room@conference.example.com')
   * @param nickname - Your nickname in the room
   * @param options - Optional join settings
   * @param options.maxHistory - Number of history messages to request (default: 50, use 0 for none)
   * @param options.password - Room password. Defaults to the password already
   *   known for the room (from its bookmark or an earlier successful join), so
   *   callers only pass one the user just typed. A password that works is saved
   *   to the room's bookmark.
   * @param options.isQuickChat - Mark this as a temporary quick chat room
   *
   * @example
   * ```typescript
   * // Basic join
   * await client.rooms.joinRoom('room@conference.example.com', 'MyNick')
   *
   * // Join with password and limited history
   * await client.rooms.joinRoom('private@conference.example.com', 'MyNick', {
   *   password: 'secret',
   *   maxHistory: 10
   * })
   * ```
   *
   * @remarks
   * - Emits 'mucJoined' event when successfully joined
   * - Automatically bookmarks the room (unless it's a quick chat)
   * - Includes current presence status in the join presence
   */
  async joinRoom(
    roomJid: string,
    rawNickname: string,
    options?: { maxHistory?: number; password?: string; isQuickChat?: boolean; knownFeatures?: RoomFeatures | null }
  ): Promise<void> {
    // Normalize our OWN nick before it goes on the wire. Every self-nick path —
    // the join modal, programmatic joins, the `/nick` command, and reconnection
    // rejoin — routes through here, so this single choke point strips edge
    // whitespace and invisible/bidi characters that MUC services (e.g. ejabberd)
    // would otherwise accept, keeping our users from becoming impersonators.
    // Fall back to the raw value if stripping empties it, so an all-whitespace
    // input still produces a presence the server rejects meaningfully rather
    // than a silently-changed one (the `/nick` handler already blocks empty).
    const nickname = stripNickWhitespace(rawNickname) || rawNickname

    const existingRoom = this.deps.stores?.room.getRoom(roomJid)

    // If already joined, don't send another presence (avoids leave/rejoin issues)
    if (existingRoom?.joined) {
      console.log('[MUC] Already in room, skipping join:', roomJid)
      return
    }

    this.recipients.invalidate(roomJid)
    this.joinedRoomDiscovery.delete(roomJid)
    // Starting the actual join transfers ownership out of any scheduling queue.
    this.queuedJoins.delete(roomJid)
    // Register (or reuse, on retry) the awaitable outcome for joinResult().
    this.getOrCreateJoinDeferred(roomJid)

    // Fall back to the password we already know for this room (XEP-0402
    // <password/>, kept in the store by fetchBookmarks and by a successful
    // password join). Without this only the connect-time autojoin could enter a
    // password-protected room: every other entry point — sidebar double-click,
    // the room-view join prompt, /join, deep links — passes no options and would
    // be refused with 401 after a restart (issue #1126).
    const password = options?.password ?? existingRoom?.password

    const isQuickChat = options?.isQuickChat ?? existingRoom?.isQuickChat

    // FLM-269: discovery is part of joining, not an idle bookmarked-room state.
    // Publish the intent before its first await, including for a newly opened room.
    if (existingRoom) {
      this.deps.emitSDK('room:updated', { roomJid, updates: { isJoining: true } })
    } else {
      this.deps.emitSDK('room:added', { room: {
        jid: roomJid, name: getLocalPart(roomJid), nickname,
        joined: false, isJoining: true, isBookmarked: false,
        isQuickChat: options?.isQuickChat,
        occupants: new Map(), typingUsers: new Set(), unreadCount: 0, mentionsCount: 0,
      } })
    }

    // Query room features to get room name and detect MAM support.
    // Callers that already inspected the room before joining (e.g. the pre-join
    // exposure check) can pass knownFeatures to skip a redundant disco#info query.
    // For quickchats, we still query to get the room name (set by creator)
    // but skip MAM since quickchats are transient
    const roomFeatures = options?.knownFeatures ?? await this.queryRoomFeatures(roomJid)
    const supportsMAM = isQuickChat ? false : (roomFeatures?.supportsMAM ?? false)
    const supportsReactions = roomFeatures?.supportsReactions ?? false
    const supportsHats = roomFeatures?.supportsHats ?? false
    const isNonAnonymous = roomFeatures?.isNonAnonymous ?? false
    const isPrivate = roomFeatures?.isPrivate ?? false
    const isIrcGateway = roomFeatures?.isIrcGateway ?? false
    // Tri-state (F3): deliberately NOT `?? false` like the flags above. Keep
    // `undefined` when disco didn't resolve so the moderation affordance stays
    // optimistic, and preserve a previously-resolved value rather than clobbering
    // it to unknown on a failed re-disco.
    const supportsModeration = roomFeatures ? roomFeatures.supportsModeration : existingRoom?.supportsModeration
    const roomName = roomFeatures?.name || existingRoom?.name || getLocalPart(roomJid)

    const updates: Partial<Room> = {
      nickname,
      isJoining: true,
      supportsMAM,
      supportsReactions,
      supportsHats,
      isNonAnonymous,
      omemoEligible: roomFeatures?.omemoEligible,
      isPrivate,
      isIrcGateway,
      supportsModeration,
      occupants: new Map() as Map<string, RoomOccupant>,
      selfOccupant: undefined,
      typingUsers: new Set() as Set<string>,
      ...(options?.isQuickChat !== undefined && { isQuickChat: options.isQuickChat }),
    }
    if (!existingRoom || (roomFeatures?.name && existingRoom.name === getLocalPart(roomJid))) {
      updates.name = roomName
    }
    this.deps.emit('roomAvatarJoining', roomJid)
    this.deps.emitSDK('room:updated', { roomJid, updates })

    const xChildren: (Element | undefined)[] = []

    // Request history based on MAM support:
    // - Room supports MAM: request 0 (MAM provides full history via archive queries)
    // - No MAM: request 50 (default, or custom maxHistory) - get history from MUC
    const maxHistory = supportsMAM ? 0 : (options?.maxHistory ?? 50)
    xChildren.push(xml('history', { maxstanzas: maxHistory.toString() }))

    if (password) {
      xChildren.push(xml('password', {}, password))
    }

    const presenceChildren: Element[] = [
      xml('x', { xmlns: NS_MUC }, ...xChildren.filter(Boolean) as Element[])
    ]

    // Include current presence show (away, dnd, xa) if not online
    const currentPresence = this.deps.presence.getPresenceShow()
    const currentStatus = this.deps.presence.getStatusMessage()
    if (currentPresence && currentPresence !== 'online' && currentPresence !== 'offline') {
      const showValue = currentPresence === 'away' ? 'away' : currentPresence === 'dnd' ? 'dnd' : undefined
      if (showValue) {
        presenceChildren.push(xml('show', {}, showValue))
      }
    }
    if (currentStatus) {
      presenceChildren.push(xml('status', {}, currentStatus))
    }
    presenceChildren.push(xml('priority', {}, PRESENCE_PRIORITY))

    const presence = xml(
      'presence',
      { to: `${roomJid}/${nickname}` },
      ...presenceChildren
    )

    logInfo(`Joining room: ${roomJid}`)
    try {
      await this.deps.sendStanza(presence)
    } catch (error) {
      // No timeout is armed when the transport rejects the initial send. The
      // same cleanup also ends timeout retries and unattended reconnect joins.
      this.clearFailedJoin(roomJid, error instanceof RoomJoinError ? error : new RoomJoinError(
        roomJid, 'undefined-condition', undefined, error instanceof Error ? error.message : String(error),
      ))
      throw error
    }

    // Start timeout - if no self-presence received within timeout, will retry or give up.
    // Remember the RESOLVED password so a retry re-sends it and the success path
    // knows which password actually got us in.
    this.startJoinTimeout(roomJid, nickname, { ...options, password }, roomFeatures?.avatarHashes)
  }

  /**
   * Leave a MUC room.
   *
   * Sends an unavailable presence to gracefully leave the room.
   *
   * @param roomJid - The room JID to leave
   *
   * @example
   * ```typescript
   * await client.rooms.leaveRoom('room@conference.example.com')
   * ```
   *
   * @remarks
   * - Updates the local room state to `joined: false`
   * - Does not remove the room from the store or bookmarks
   */
  async leaveRoom(roomJid: string): Promise<void> {
    const room = this.deps.stores?.room.getRoom(roomJid)
    if (!room) return

    const finish = this.recipients.beginChange(roomJid)
    this.joinedRoomDiscovery.delete(roomJid)
    // Clear any pending queue claim or join timeout.
    this.queuedJoins.delete(roomJid)
    this.clearPendingJoin(roomJid)

    const presence = xml('presence', {
      to: `${roomJid}/${room.nickname}`,
      type: 'unavailable',
    })

    try {
      await this.deps.sendStanza(presence)
      logInfo(`Room left: ${roomJid}`)
      // SDK event only - binding calls store.updateRoom
      this.deps.emitSDK('room:updated', { roomJid, updates: { joined: false, isJoining: false } })
    } finally {
      finish()
    }
  }

  /**
   * Change your nickname in a room you're already in (XEP-0045 §7.6).
   *
   * Sends a directed presence to `room@service/newNick`. Unlike {@link joinRoom},
   * this does NOT re-join, clear the occupant list, or request history — the room
   * membership is preserved and the server reconciles the change via a status-303
   * unavailable presence (old nick) followed by the new self-presence.
   *
   * @param roomJid - The room JID
   * @param newNick - The desired new nickname
   * @returns Resolves when the server confirms the new nick, rejects with a
   *   {@link RoomJoinError} (condition `'conflict'` when the nick is taken, or
   *   `'timeout'` if the server never responds).
   *
   * @remarks
   * - No-op (resolves immediately) when `newNick` is empty or equals the current nick.
   * - Rejects immediately if the room isn't currently joined.
   */
  async changeNick(roomJid: string, newNick: string): Promise<void> {
    // Same hardening as joinRoom: strip edge whitespace + invisible/bidi chars so
    // `/nick` can't set an impersonating nick. An all-whitespace input strips to
    // '' and is treated as a no-op below.
    const trimmed = stripNickWhitespace(newNick)
    const room = this.deps.stores?.room.getRoom(roomJid)
    if (!room || !room.joined) {
      throw new RoomJoinError(roomJid, 'not-joined', 'cancel', 'Not in room')
    }
    if (!trimmed || trimmed === room.nickname) return

    // Replace any in-flight nick change for this room (last request wins).
    this.clearPendingNickChange(roomJid)

    let resolve!: () => void
    let reject!: (err: RoomJoinError) => void
    const promise = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
    // Swallow the rejection so an unawaited changeNick() doesn't surface as an
    // unhandled promise rejection; direct callers still observe it via the return.
    promise.catch(() => {})

    const timeoutId = setTimeout(() => {
      this.failNickChangeTimeout(roomJid)
    }, JOIN_TIMEOUT_MS)

    this.pendingNickChanges.set(roomJid, {
      newNick: trimmed,
      promise,
      resolve,
      reject,
      settled: false,
      timeoutId,
    })

    // Preserve current presence show/status on the directed presence.
    const currentPresence = this.deps.presence.getPresenceShow()
    const currentStatus = this.deps.presence.getStatusMessage()
    const children: Element[] = []
    if (currentPresence && currentPresence !== 'online' && currentPresence !== 'offline') {
      const showValue = currentPresence === 'away' ? 'away' : currentPresence === 'dnd' ? 'dnd' : undefined
      if (showValue) children.push(xml('show', {}, showValue))
    }
    if (currentStatus) children.push(xml('status', {}, currentStatus))
    children.push(xml('priority', {}, PRESENCE_PRIORITY))

    const presence = xml('presence', { to: `${roomJid}/${trimmed}` }, ...children)
    logInfo(`Changing nick in ${roomJid} to ${trimmed}`)
    await this.deps.sendStanza(presence)

    return promise
  }

  /** Clear a pending nick change, optionally settling its deferred first. */
  private clearPendingNickChange(roomJid: string, settle?: 'resolve' | RoomJoinError): void {
    const pending = this.pendingNickChanges.get(roomJid)
    if (!pending) return
    clearTimeout(pending.timeoutId)
    if (settle && !pending.settled) {
      pending.settled = true
      if (settle === 'resolve') pending.resolve()
      else pending.reject(settle)
    }
    this.pendingNickChanges.delete(roomJid)
  }

  /** Reject an in-flight nick change from a server error presence (e.g. conflict). */
  private failNickChange(roomJid: string, stanza: Element): void {
    const error = parseXMPPError(stanza)
    this.clearPendingNickChange(
      roomJid,
      new RoomJoinError(roomJid, error?.condition ?? 'undefined-condition', error?.type, error?.text)
    )
  }

  /** Reject an in-flight nick change that the server never acknowledged. */
  private failNickChangeTimeout(roomJid: string): void {
    this.clearPendingNickChange(roomJid, new RoomJoinError(roomJid, 'timeout'))
  }

  /**
   * Send directed presence to all joined MUC rooms.
   *
   * Called when the user's presence status changes (e.g., online → away → dnd)
   * to update their presence in all currently joined rooms. XMPP servers do
   * not forward broadcast presence to MUC rooms — directed presence must be
   * sent to each room individually.
   *
   * @param show - The presence show value ('online', 'away', 'dnd', 'xa')
   * @param status - Optional status message
   */
  async sendPresenceToRooms(show: PresenceShow | 'online', status?: string): Promise<void> {
    const joinedRooms = this.deps.stores?.room.joinedRooms() ?? []

    for (const room of joinedRooms) {
      // Skip rooms still in the process of joining
      if (room.isJoining || !room.nickname) continue

      const children: Element[] = []
      if (show !== 'online') {
        children.push(xml('show', {}, show))
      }
      if (status) {
        children.push(xml('status', {}, status))
      }
      children.push(xml('priority', {}, PRESENCE_PRIORITY))

      const presence = xml(
        'presence',
        { to: `${room.jid}/${room.nickname}` },
        ...children
      )

      await this.deps.sendStanza(presence)
    }

    if (joinedRooms.length > 0) {
      logInfo(`Sent presence update to ${joinedRooms.filter(r => !r.isJoining && r.nickname).length} joined room(s)`)
    }
  }

  /**
   * Send a mediated invitation to a MUC room (XEP-0045).
   *
   * The invitation is sent through the room server, which forwards it
   * to the invitee. This is the standard way to invite users to a room.
   *
   * @param roomJid - The room JID
   * @param jid - The JID of the user to invite
   * @param reason - Optional invitation message
   * @param password - Room password to include in the invitation
   *
   * @example
   * ```typescript
   * // Simple invitation
   * await client.rooms.inviteToRoom('room@conference.example.com', 'user@example.com')
   *
   * // Invitation with reason and password
   * await client.rooms.inviteToRoom('private@conference.example.com', 'user@example.com',
   *   'Join our meeting!', 'room-password')
   * ```
   */
  async inviteToRoom(roomJid: string, jid: string, reason?: string, password?: string): Promise<void> {
    const invite = xml('message', { to: roomJid },
      xml('x', { xmlns: NS_MUC_USER },
        xml('invite', { to: jid },
          reason ? xml('reason', {}, reason) : undefined
        ),
        password ? xml('password', {}, password) : undefined
      )
    )
    await this.deps.sendStanza(invite)
  }

  /**
   * Send a mediated invitation with quick chat support.
   *
   * Similar to {@link inviteToRoom} but with support for marking the
   * invitation as a quick chat, which tells the recipient's client
   * to treat the room as temporary.
   *
   * @param roomJid - The room JID
   * @param inviteeJid - The JID of the user to invite
   * @param reason - Optional invitation message
   * @param isQuickChat - If true, includes a marker so recipient treats this as a quick chat
   *
   * @example
   * ```typescript
   * await client.rooms.sendMediatedInvitation(
   *   'quickchat-xyz@conference.example.com',
   *   'user@example.com',
   *   'Quick discussion',
   *   true
   * )
   * ```
   */
  async sendMediatedInvitation(roomJid: string, inviteeJid: string, reason?: string, isQuickChat?: boolean): Promise<void> {
    // Build invite element children
    const inviteChildren: Element[] = []
    if (reason) {
      inviteChildren.push(xml('reason', {}, reason))
    }
    // Add quickchat marker INSIDE the invite element so it gets forwarded by the MUC server
    if (isQuickChat) {
      inviteChildren.push(xml('quickchat', { xmlns: NS_FLUUX }))
    }

    const inviteElement = xml('invite', { to: inviteeJid }, ...inviteChildren)

    const message = xml(
      'message',
      { to: roomJid },
      xml('x', { xmlns: NS_MUC_USER }, inviteElement)
    )

    await this.deps.sendStanza(message)
  }

  /**
   * Send mediated invitations to multiple users.
   *
   * Convenience method to invite multiple users at once. Invitations
   * are sent in parallel for efficiency.
   *
   * @param roomJid - The room JID
   * @param inviteeJids - Array of JIDs to invite
   * @param reason - Optional invitation message for all invitees
   * @param isQuickChat - If true, marks invitations as quick chat
   *
   * @example
   * ```typescript
   * await client.rooms.sendMediatedInvitations(
   *   'room@conference.example.com',
   *   ['alice@example.com', 'bob@example.com', 'carol@example.com'],
   *   'Team meeting'
   * )
   * ```
   */
  async sendMediatedInvitations(roomJid: string, inviteeJids: string[], reason?: string, isQuickChat?: boolean): Promise<void> {
    await Promise.all(
      inviteeJids.map(jid => this.sendMediatedInvitation(roomJid, jid, reason, isQuickChat))
    )
  }

  /**
   * Discover the MUC service JID for the current server.
   *
   * Uses service discovery (XEP-0030) to find the conference component
   * on the connected server.
   *
   * @returns The MUC service JID (e.g., 'conference.example.com'), or null if not found
   *
   * @example
   * ```typescript
   * const mucService = await client.rooms.discoverMucService()
   * if (mucService) {
   *   console.log(`MUC service available at: ${mucService}`)
   * }
   * ```
   *
   * @remarks
   * - Queries the server's disco#items and checks each for conference identity
   * - Result can be cached; typically only needs to be called once per session
   */
  async discoverMucService(): Promise<string | null> {
    const domain = getDomain(this.deps.getCurrentJid() ?? '')
    if (!domain) return null
    const { isAccountCurrent } = this.captureQuery()

    try {
      const iq = xml('iq', { type: 'get', to: domain, id: `disco_items_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_ITEMS })
      )

      const response = await this.deps.sendIQ(iq)
      if (!isAccountCurrent()) return null
      const query = response.getChild('query', NS_DISCO_ITEMS)
      if (!query) return null

      for (const item of query.getChildren('item')) {
        const jid = item.attrs.jid
        if (!jid) continue

        // Query each item for its features
        const infoIq = xml('iq', { type: 'get', to: jid, id: `disco_info_${generateUUID()}` },
          xml('query', { xmlns: NS_DISCO_INFO })
        )

        const infoResponse = await this.deps.sendIQ(infoIq)
        if (!isAccountCurrent()) return null
        const infoQuery = infoResponse.getChild('query', NS_DISCO_INFO)
        const identity = infoQuery?.getChildren('identity').find(
          (id: Element) => id.attrs.category === 'conference'
        )

        if (identity) {
          logInfo(`MUC service: ${jid}`)

          // Emit MUC service JID so the admin store can populate it
          this.deps.emitSDK('admin:room-service', { mucServiceJid: jid })

          return jid
        }
      }
    } catch (err) {
      if (!isAccountCurrent()) return null
      logErr(`MUC service discovery failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    return null
  }

  /**
   * Query room features via disco#info (XEP-0030).
   *
   * Discovers capabilities of a MUC room, including MAM support.
   * When MAM is supported, the room archives messages which can be
   * retrieved via XEP-0313 queries.
   *
   * @param roomJid - The room JID to query
   * @returns Object with room capabilities, or null if query failed
   *
   * @example
   * ```typescript
   * const features = await client.rooms.queryRoomFeatures('room@conference.example.com')
   * if (features?.supportsMAM) {
   *   console.log('Room archives messages via MAM')
   * }
   * ```
   *
   * @remarks
   * - Called automatically by joinRoom() to determine history strategy
   * - If MAM is supported, joinRoom() requests 0 MUC history messages
   *   since MAM provides a more reliable and complete archive
   * - Has a 10-second timeout to prevent hanging if remote server doesn't respond
   */
  async queryRoomFeatures(roomJid: string): Promise<RoomFeatures | null> {
    try {
      const iq = xml(
        'iq',
        { type: 'get', to: roomJid, id: `disco_room_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_INFO })
      )

      // A remote room server may never answer.
      const response = await this.deps.sendIQ(iq, DISCO_QUERY_TIMEOUT_MS)

      const query = response.getChild('query', NS_DISCO_INFO)
      if (!query) return null

      // Parse features
      const features = query.getChildren('feature')
        .map((f: Element) => f.attrs.var as string)
        .filter(Boolean)

      // Parse the room identity (XEP-0030):
      // <identity category="conference" type="text" name="Room Name"/>
      // IRC gateways (Biboumi et al.) advertise type="irc" instead of "text".
      const identity = query.getChildren('identity')
        .find((i: Element) => i.attrs.category === 'conference')
      const name = identity?.attrs.name as string | undefined
      const isIrcGateway = identity?.attrs.type === 'irc'

      const supportsMAM = features.includes(NS_MAM)
      // IRC has no reactions concept (XEP-0444); on a gateway a reaction would
      // degrade to a junk fallback line, so disable it even when the channel
      // otherwise has stable occupant identity (muc_nonanonymous). See #228.
      const supportsReactions = hasStableOccupantIdentity(features) && !isIrcGateway
      const supportsHats = features.includes(NS_HATS)
      // Anonymity (XEP-0045 §6.4): muc_nonanonymous exposes every occupant's real
      // JID. isPrivate (members-only/hidden) marks deliberately-private rooms so the
      // real-JID-exposure warning (issue #37) can stay fail-safe.
      const isNonAnonymous = isNonAnonymousRoom(features)
      const isPrivate = isPrivateRoom(features)
      // XEP-0425 §2: a MUC that supports moderated retraction MUST advertise this
      // on its own disco#info. Gate the moderation affordance on it (F3) so we
      // never offer a moderator an action the room will reject.
      const supportsModeration = features.includes(NS_MESSAGE_MODERATE)

      logInfo(`Room features: ${roomJid} MAM=${supportsMAM} reactions=${supportsReactions} hats=${supportsHats} nonAnon=${isNonAnonymous} private=${isPrivate} moderation=${supportsModeration} irc=${isIrcGateway}`)

      const avatarHashes = response.attrs.from === roomJid ? readRoomAvatarHashes(query) : undefined
      return { supportsMAM, supportsReactions, supportsHats, isNonAnonymous, isPrivate,
        ...(supportsOmemoRoom(features) && { omemoEligible: true }), isIrcGateway, supportsModeration, name, ...(avatarHashes && { avatarHashes }) }
    } catch (err) {
      // Room disco#info not available - that's fine, room may not exist yet
      // or may not support disco queries, or the query timed out
      logWarn(`Room disco failed: ${roomJid}: ${err instanceof Error ? err.message : String(err)}`)

      // Don't fallback to service-level MAM - if we can't confirm room-level MAM,
      // assume it's not supported. This is safer because:
      // 1. ejabberd has per-room MAM that can be disabled individually
      // 2. Some rooms may explicitly have MAM disabled even if the service supports it
      // 3. Wrongly assuming MAM support causes UI issues (load more button when there's no MAM)
      return null
    }
  }

  private async refreshJoinedRoomFeatures(roomJid: string): Promise<RoomFeatures | null> {
    const room = this.deps.stores?.room.getRoom(roomJid)
    if (!room?.joined || room.isJoining) return null
    let refresh = this.joinedRoomDiscovery.get(roomJid)
    if (!refresh) {
      refresh = { issued: 0, applied: 0 }
      this.joinedRoomDiscovery.set(roomJid, refresh)
    }
    const request = ++refresh.issued
    const features = await this.queryRoomFeatures(roomJid)
    const current = this.deps.stores?.room.getRoom(roomJid)
    // A timeout or malformed form cannot supersede an earlier usable result.
    if (features?.avatarHashes && this.joinedRoomDiscovery.get(roomJid) === refresh && request > refresh.applied &&
        current?.joined && !current.isJoining) {
      refresh.applied = request
      if (!!current.omemoEligible !== !!features.omemoEligible) {
        this.deps.emitSDK('room:updated', { roomJid, updates: { omemoEligible: !!features.omemoEligible } })
      }
      this.deps.emit('roomAvatarDiscovered', roomJid, features.avatarHashes)
    }
    return features
  }

  /**
   * Check if a MUC room already exists by sending a disco#info query.
   *
   * Returns true if the room responds with a conference identity,
   * false if the room returns an error (e.g. item-not-found) or times out.
   *
   * @param roomJid - The full room JID to check
   */
  async roomExists(roomJid: string): Promise<boolean> {
    try {
      const iq = xml(
        'iq',
        { type: 'get', to: roomJid, id: `disco_exists_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_INFO })
      )

      const response = await this.deps.sendIQ(iq, DISCO_QUERY_TIMEOUT_MS)

      const query = response.getChild('query', NS_DISCO_INFO)
      if (!query) return false

      const identity = query.getChildren('identity')
        .find((i: Element) => i.attrs.category === 'conference')

      return !!identity
    } catch {
      return false
    }
  }

  /**
   * Ask a domain whether it hosts rooms (disco#info on the domain itself).
   *
   * Returns true when it answers with a conference identity, false when it
   * answers with any other identity, and null when it gives no usable answer
   * (error or timeout), so the caller can fall back to a guess.
   */
  async domainHostsRooms(domain: string): Promise<boolean | null> {
    try {
      const iq = xml(
        'iq',
        { type: 'get', to: domain, id: `disco_domain_${generateUUID()}` },
        xml('query', { xmlns: NS_DISCO_INFO })
      )
      const response = await this.deps.sendIQ(iq, DISCO_QUERY_TIMEOUT_MS)
      const query = response.getChild('query', NS_DISCO_INFO)
      const identities = query?.getChildren('identity') ?? []
      if (identities.length === 0) return null
      return identities.some((i: Element) => i.attrs.category === 'conference')
    } catch {
      return null
    }
  }

  /**
   * Create a new quick chat (temporary MUC room).
   *
   * Quick chats are non-persistent rooms designed for ad-hoc conversations.
   * They are automatically configured as private, non-persistent rooms
   * and are not bookmarked.
   *
   * @param nickname - Your nickname in the room
   * @param topic - Optional room topic/description
   * @param invitees - Optional array of JIDs to invite immediately
   * @returns The room JID of the created quick chat
   * @throws Error if not connected or MUC service is unavailable
   *
   * @example
   * ```typescript
   * // Create a quick chat with some contacts
   * const roomJid = await client.rooms.createQuickChat('Me', 'Project discussion', [
   *   'alice@example.com',
   *   'bob@example.com'
   * ])
   *
   * // Create a solo quick chat (invite others later)
   * const soloRoomJid = await client.rooms.createQuickChat('Me', 'Notes')
   * ```
   *
   * @remarks
   * - Room is configured as non-persistent (destroyed when last occupant leaves)
   * - Room is private (not listed in public room directory)
   * - Invitations are sent automatically with quick chat marker
   * - Room name is auto-generated from invitee names and date
   */
  async createQuickChat(nickname: string, topic?: string, invitees?: string[]): Promise<string> {
    const currentJid = this.deps.getCurrentJid()
    if (!currentJid) throw new Error('Not connected')

    // 1. Get MUC service domain
    const mucJid = await this.discoverMucService()
    if (!mucJid) throw new Error('MUC service not available')

    // 2. Generate unique room JID
    const username = getLocalPart(currentJid)
    const slug = generateQuickChatSlug()
    const roomJid = `quickchat-${username}-${slug}@${mucJid}`

    // 3. Generate room name based on all participants (creator + invitees)
    // Try to fetch XEP-0172 nicknames, fall back to JID local parts
    const roomName = await this.generateQuickChatName(currentJid, invitees)

    // 4. Create room in store with isQuickChat flag
    const room: Room = {
      jid: roomJid,
      name: roomName,
      nickname,
      joined: false,
      isBookmarked: false,
      isQuickChat: true,
      occupants: new Map(),
      unreadCount: 0,
      mentionsCount: 0,
      typingUsers: new Set(),
    }
    // SDK event only - binding calls store.addRoom
    this.deps.emitSDK('room:added', { room })

    // 5. Join room (sends presence, room auto-creates on first occupant)
    await this.joinRoom(roomJid, nickname, { maxHistory: 0 })

    // 6. Configure room as non-persistent (with optional topic as description)
    await this.configureQuickChat(roomJid, roomName, topic?.trim())

    // 7. Send invitations to specified contacts (with quick chat marker)
    if (invitees && invitees.length > 0) {
      await this.sendMediatedInvitations(roomJid, invitees, topic ? `Join quick chat: ${topic}` : undefined, true)
    }

    return roomJid
  }

  /**
   * Generate a descriptive name for a quick chat room.
   * Includes all participants (creator + invitees) using XEP-0172 nicknames
   * when available, falling back to JID local parts.
   *
   * Note: We intentionally avoid using roster names (contact.name) to prevent
   * leaking private labels the user may have assigned to contacts.
   */
  private async generateQuickChatName(creatorJid: string, invitees?: string[]): Promise<string> {
    const now = new Date()
    const dateStr = now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    const timeStr = now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

    // Build list of all participants (creator + invitees)
    const names: string[] = []

    // Add creator's name (use stored XEP-0172 nickname or JID local part)
    const ownNickname = this.deps.stores?.connection.getOwnNickname?.()
    const creatorName = ownNickname || getLocalPart(creatorJid)
    if (creatorName) names.push(creatorName)

    // Add invitees' names
    if (invitees && invitees.length > 0) {
      for (const jid of invitees) {
        // Try XEP-0172 nickname first, fall back to JID local part
        const nickname = await this.fetchContactNickname(jid)
        const name = nickname || getLocalPart(jid)
        if (name) names.push(name)
      }
    }

    if (names.length > 0) {
      // Format: "Me, Alice, Bob - Jan 1" or "Me, Alice +2 - Jan 1"
      const nameList = names.length <= 3
        ? names.join(', ')
        : `${names.slice(0, 2).join(', ')} +${names.length - 2}`
      return `${nameList} - ${dateStr}`
    }

    // Fallback: "Quick Chat - Jan 1, 2:30 PM"
    return `Quick Chat - ${dateStr}, ${timeStr}`
  }

  /**
   * Fetch a contact's XEP-0172 User Nickname from their PEP.
   * Returns null if not available or on error.
   */
  private async fetchContactNickname(jid: string): Promise<string | null> {
    const bareJid = getBareJid(jid)
    const iq = xml('iq', { type: 'get', to: bareJid, id: `nick_${generateUUID()}` },
      xml('pubsub', { xmlns: NS_PUBSUB },
        xml('items', { node: NS_NICK, max_items: '1' })
      )
    )

    try {
      const result = await this.deps.sendIQ(iq)
      const nick = result.getChild('pubsub', NS_PUBSUB)?.getChild('items')?.getChild('item')?.getChild('nick', NS_NICK)?.text()
      return nick || null
    } catch {
      // Contact may not have a nickname set or PEP may not be available
      return null
    }
  }

  /**
   * Submit room configuration (XEP-0045 room configuration).
   *
   * Sends a configuration form to the room. Only room owners can
   * typically submit configuration changes.
   *
   * @param roomJid - The room JID
   * @param values - Configuration field values as key-value pairs
   *
   * @example
   * ```typescript
   * await client.rooms.submitRoomConfig('room@conference.example.com', {
   *   'muc#roomconfig_roomname': 'New Room Name',
   *   'muc#roomconfig_persistentroom': '1',
   *   'muc#roomconfig_publicroom': '0',
   * })
   * ```
   */
  async submitRoomConfig(
    roomJid: string,
    values: Record<string, string | string[]>
  ): Promise<void> {
    const formEl = buildDataFormSubmit(values, 'http://jabber.org/protocol/muc#roomconfig')

    const iq = xml(
      'iq',
      { type: 'set', to: roomJid, id: `config_${generateUUID()}` },
      xml('query', { xmlns: NS_MUC_OWNER }, formEl)
    )

    await this.sendMembershipChange(roomJid, iq)

    // Update room state from submitted config values
    const updates: Partial<Room> = {}

    const name = typeof values['muc#roomconfig_roomname'] === 'string'
      ? values['muc#roomconfig_roomname']
      : undefined
    if (name) {
      updates.name = name
    }

    // Update hats support from the enable_hats config field
    if ('enable_hats' in values) {
      updates.supportsHats = values['enable_hats'] === '1'
    }

    if (Object.keys(updates).length > 0) {
      this.deps.emitSDK('room:updated', { roomJid, updates })
    }
  }

  /**
   * XEP-0045 §7.5: send a private message ("whisper") to a single room
   * occupant. Unlike `messages.sendMessage`, this preserves the `/nick`
   * resource (sending to a person strips it) and emits `room:whisper`
   * instead of `chat:message` so the message is tracked as a private room
   * message rather than a 1:1 conversation. The XEP-0334 `<no-store>` hint
   * keeps it off the server archive; it is still persisted locally.
   *
   * @param roomJid bare room JID, e.g. 'room@conference.example.com'
   * @param nick    target occupant's nickname
   * @param body    message text
   * @param options optional uploaded file attachment
   * @returns the generated message id
   */
  async sendWhisper(roomJid: string, nick: string, body: string, options?: { attachment?: FileAttachment }): Promise<string> {
    const attachment = options?.attachment
    if (attachment?.encryption || attachment?.thumbnail?.encryption) {
      throw new Error('Encrypted attachments require an encrypted conversation')
    }
    const fullBody = attachment ? (!body || body === attachment.url ? attachment.url : `${body}\n${attachment.url}`) : body
    const fallbackStart = attachment && body && body !== attachment.url ? body.length + 1 : 0
    const id = generateUUID()
    const to = `${roomJid}/${nick}`

    const message = xml('message', { to, type: 'chat', id },
      xml('body', {}, fullBody),
      ...(attachment ? attachmentElements(attachment, fullBody, fallbackStart, fullBody.length) : []),
      xml('active', { xmlns: NS_CHATSTATES }),
      xml('x', { xmlns: NS_MUC_USER }),
      createOriginIdElement(id),
      xml('no-store', { xmlns: NS_HINTS }),
    )
    await this.deps.sendStanza(message)

    const room = this.getRoomWithOccupants(roomJid)
    if (!room) logWarn(`sendWhisper: room ${roomJid} not found in store — sender nick will be empty`)
    const ourNick = room?.nickname || ''
    // Counterpart's stable occupant-id (XEP-0421), resolved from the live occupant
    // list, so a persisted thread can be re-bound to the same person later.
    const targetOccupantId = room?.occupants.get(nick)?.occupantId
    const whisper: RoomMessage = {
      type: 'groupchat',
      id,
      stanzaId: undefined,
      originId: id,
      roomJid,
      from: `${roomJid}/${ourNick}`,
      nick: ourNick,
      occupantId: undefined,
      body: body === attachment?.url ? '' : body,
      ...(attachment && { attachment }),
      timestamp: new Date(),
      isOutgoing: true,
      isPrivate: true,
      whisperWith: nick,
      ...(targetOccupantId && { whisperWithOccupantId: targetOccupantId }),
    }
    this.deps.emitSDK('room:whisper', {
      roomJid,
      message: whisper,
      incrementUnread: false,
      incrementMentions: false,
    })
    return id
  }

  /**
   * Send a chat state (XEP-0085) privately to a single room occupant — the typing
   * indicator for a whisper (XEP-0045 §7.5). Unlike sendChatState on the room,
   * which broadcasts to the room, this addresses room/nick with the muc#user marker
   * and a no-store hint, so the room never sees that you are whispering.
   */
  async sendWhisperChatState(roomJid: string, nick: string, state: ChatStateNotification): Promise<void> {
    const message = xml('message', { to: `${roomJid}/${nick}`, type: 'chat' },
      xml(state, { xmlns: NS_CHATSTATES }),
      xml('x', { xmlns: NS_MUC_USER }),
      xml('no-store', { xmlns: NS_HINTS }),
    )
    await this.deps.sendStanza(message)
  }

  /**
   * Re-fetch recent history for every joined room that supports archiving.
   *
   * For when a user believes they are missing messages: it re-runs the
   * catch-up the SDK does on connect, over a wider window.
   *
   * @param options - `days` of history to cover (default 45) and how many
   *   rooms to query at once.
   *
   * @example
   * ```typescript
   * await client.rooms.resync()
   * ```
   */
  async resync(options: { days?: number; concurrency?: number } = {}): Promise<void> {
    await this.mam.forceCatchUpAllRooms(options)
  }

  /**
   * Set the room subject/topic (XEP-0045).
   *
   * Sends a groupchat message with a `<subject>` element.
   * The server will echo this back as a room subject change.
   *
   * @param roomJid - The room JID
   * @param subject - The new subject text
   *
   * @example
   * ```typescript
   * await client.rooms.setSubject('room@conference.example.com', 'New topic for discussion')
   * ```
   */
  async setSubject(roomJid: string, subject: string): Promise<void> {
    const msg = xml(
      'message',
      { to: roomJid, type: 'groupchat', id: `subject_${generateUUID()}` },
      xml('subject', {}, subject)
    )
    await this.deps.sendStanza(msg)
  }

  /**
   * Create a new persistent room with configuration.
   *
   * Orchestrates the full room creation flow: adds room to store,
   * joins the room, submits configuration, sets a bookmark, and
   * optionally sends invitations.
   *
   * @param roomJid - The full room JID (e.g., 'myroom@conference.example.com')
   * @param nickname - Nickname to use in the room
   * @param config - Room configuration options
   * @param config.name - Display name for the room (required)
   * @param config.description - Optional room description
   * @param config.isPublic - Whether the room is publicly listed (default: false)
   * @param config.membersOnly - Whether only members can join (default: false)
   * @param config.extraFields - Additional configuration fields
   * @param options - Optional parameters
   * @param options.invitees - Array of JIDs to invite after creation
   *
   * @example
   * ```typescript
   * await client.rooms.createRoom(
   *   'team@conference.example.com',
   *   'MyNick',
   *   { name: 'Team Chat', description: 'Our team room', membersOnly: true },
   *   { invitees: ['alice@example.com', 'bob@example.com'] }
   * )
   * ```
   */
  async createRoom(
    roomJid: string,
    nickname: string,
    config: {
      name: string
      description?: string
      isPublic?: boolean
      membersOnly?: boolean
      extraFields?: Record<string, string | string[]>
    },
    options?: { invitees?: string[] }
  ): Promise<void> {
    // 1. Add room to store
    const room: Room = {
      jid: roomJid,
      name: config.name,
      nickname,
      joined: false,
      isBookmarked: false,
      occupants: new Map(),
      unreadCount: 0,
      mentionsCount: 0,
      typingUsers: new Set(),
    }
    this.deps.emitSDK('room:added', { room })

    // 2. Join room (sends presence, room auto-creates on first occupant)
    await this.joinRoom(roomJid, nickname, { maxHistory: 0 })

    // 3. Submit configuration
    const configValues: Record<string, string | string[]> = {
      'muc#roomconfig_roomname': config.name,
      'muc#roomconfig_persistentroom': '1',
      'muc#roomconfig_publicroom': config.isPublic ? '1' : '0',
      ...(config.description ? { 'muc#roomconfig_roomdesc': config.description } : {}),
      ...(config.membersOnly !== undefined ? { 'muc#roomconfig_membersonly': config.membersOnly ? '1' : '0' } : {}),
      ...config.extraFields,
    }
    await this.submitRoomConfig(roomJid, configValues)

    // 4. Set bookmark with autojoin
    await this.setBookmark(roomJid, {
      name: config.name,
      nick: nickname,
      autojoin: true,
    })

    // 5. Send invitations if any
    if (options?.invitees && options.invitees.length > 0) {
      await this.sendMediatedInvitations(roomJid, options.invitees)
    }
  }

  /**
   * Destroy a room (XEP-0045).
   *
   * Sends an IQ set with a `<destroy>` element to permanently remove
   * the room. Only room owners can destroy rooms.
   *
   * @param roomJid - The room JID to destroy
   * @param reason - Optional reason for destruction
   * @param alternateRoomJid - Optional alternate room JID to redirect users to
   *
   * @example
   * ```typescript
   * await client.rooms.destroyRoom('old-room@conference.example.com', 'Moving to new room')
   * ```
   */
  async destroyRoom(roomJid: string, reason?: string, alternateRoomJid?: string): Promise<void> {
    const destroyAttrs: Record<string, string> = {}
    if (alternateRoomJid) {
      destroyAttrs.jid = alternateRoomJid
    }

    const destroyChildren: Element[] = []
    if (reason) {
      destroyChildren.push(xml('reason', {}, reason))
    }

    const iq = xml(
      'iq',
      { type: 'set', to: roomJid, id: `destroy_${generateUUID()}` },
      xml('query', { xmlns: NS_MUC_OWNER },
        xml('destroy', destroyAttrs, ...destroyChildren)
      )
    )

    await this.sendMembershipChange(roomJid, iq)

    // Remove bookmark if exists
    try {
      await this.removeBookmark(roomJid)
    } catch {
      // Bookmark may not exist, ignore
    }

    // Emit room:removed
    this.deps.emitSDK('room:removed', { roomJid })
  }

  /**
   * Matches the MUC config-form field that lets occupants invite others.
   * The var is not standardized across servers, so we match by local name
   * (after stripping any Clark-notation `{namespace}` prefix) rather than a
   * fixed string:
   *   - ejabberd / XEP-0045: `muc#roomconfig_allowinvites`
   *   - Prosody: `{http://prosody.im/protocol/muc}roomconfig_allowmemberinvites`
   */
  private static readonly ALLOW_INVITE_FIELD_RE = /^(?:muc#)?roomconfig_allow(?:member)?invites$/

  /**
   * Configure a room as a temporary quick chat (non-persistent, private).
   *
   * The freshly created room is locked until its initial configuration is
   * submitted (XEP-0045 §10.1.3). Submitting a field the server doesn't
   * advertise makes the whole form fail, which leaves the room locked and
   * unusable. We therefore fetch the config form first and only enable the
   * "allow invites" field the server actually offers, using the exact var
   * name it advertised.
   */
  private async configureQuickChat(roomJid: string, roomName: string, description?: string): Promise<void> {
    const values: Record<string, string | string[]> = {
      'muc#roomconfig_persistentroom': '0',
      'muc#roomconfig_roomname': roomName,
      'muc#roomconfig_publicroom': '0',
    }
    if (description) {
      values['muc#roomconfig_roomdesc'] = description
    }

    // Enable occupant invites, but only if the server's config form advertises
    // such a field. We match by local name and submit the exact var the server
    // used. If the form can't be read, omit it so the config submit still
    // succeeds and unlocks the room.
    const options = await this.fetchRoomOptions(roomJid)
    if (options) {
      for (const varName of Object.keys(options)) {
        const localName = varName.replace(/^\{[^}]*\}/, '')
        if (MUC.ALLOW_INVITE_FIELD_RE.test(localName)) {
          values[varName] = '1'
        }
      }
    }

    try {
      await this.submitRoomConfig(roomJid, values)
    } catch (err) {
      // Room configuration failed - log but don't throw
      // The room will still work, just won't be configured as temporary
      console.error('[MUC] Quick chat configuration failed:', err)
    }
  }

  /**
   * Set the notification level of a room.
   *
   * - `mentions` (default): notify for mentions, @all and replies
   * - `all`: notify for every message
   * - `none`: Off, no notification, sound or app-icon badge
   *
   * @param roomJid - The room JID
   * @param level - The notification level
   * @param persistent - If true and the room has a bookmark, saves the level to
   *   it and replaces any session-only choice once the bookmark stores it.
   *   Until then the room shows the level as a session-only choice. If the save
   *   fails, the room returns to the choice it had before and the promise
   *   rejects. Without a bookmark, or if false, the choice lasts until the room
   *   is left.
   *
   * @example
   * ```typescript
   * // Silence a room, saved to its bookmark
   * await client.rooms.setRoomNotifyLevel('room@conference.example.com', 'none', true)
   * ```
   */
  async setRoomNotifyLevel(roomJid: string, level: NotifyLevel, persistent: boolean = false): Promise<void> {
    // A level can only be saved in a bookmark. Without one the choice lasts for
    // the session, so it must not be written to the saved fields: those outlive
    // leaving the room and would be published by the next automatic bookmark.
    const room = this.deps.stores?.room.getRoom(roomJid)
    const saved = persistent && !!room?.isBookmarked
    const choice = ++this.notifyChoiceCount

    // The saved fields hold only what the bookmark stores, since every later
    // save of the bookmark publishes them again (see publishBookmark): a level
    // the server refused must never reach them. A saved choice is therefore
    // shown as a session choice until its publish succeeds.
    const shown = notifyLevelUpdates(level, false)
    let pending = this.pendingNotifyChoices.get(roomJid)
    if (pending && !pending.isAccountCurrent()) pending = undefined
    if (saved && !pending && room) {
      pending = {
        isAccountCurrent: this.captureQuery().isAccountCurrent,
        latest: choice,
        saving: 0,
        fallback: sessionNotifyChoiceOf(room),
        fallbackFrom: 0,
      }
      this.pendingNotifyChoices.set(roomJid, pending)
    }
    if (pending) {
      pending.latest = choice
      if (!saved) {
        pending.fallback = shown
        pending.fallbackFrom = choice
      }
    }

    // SDK event only - binding calls store.updateRoom
    this.deps.emitSDK('room:updated', { roomJid, updates: shown })

    if (!saved || !pending) return
    pending.saving++
    try {
      // Only the level changes: the password and other fields are those the
      // bookmark has when this save's turn comes.
      const published = await this.updateBookmark(roomJid, { notifyLevel: level })
      // Published: publishBookmark wrote the stored level to the saved fields,
      // and it replaces the session choice. Not published: a removal queued
      // before this save won, and without a bookmark the choice lasts for the
      // session.
      const after = published ? NO_SESSION_CHOICE : shown
      if (pending.fallbackFrom < choice) {
        pending.fallback = after
        pending.fallbackFrom = choice
      }
      if (pending.latest === choice) this.replaceShownNotifyChoice(roomJid, pending, shown, after)
    } catch (err) {
      // The bookmark keeps the level it had: unless a later choice replaced
      // this one, the room shows again what it showed before.
      if (pending.latest === choice) this.replaceShownNotifyChoice(roomJid, pending, shown, pending.fallback)
      throw err
    } finally {
      pending.saving--
      if (pending.saving === 0 && this.pendingNotifyChoices.get(roomJid) === pending) {
        this.pendingNotifyChoices.delete(roomJid)
      }
    }
  }

  /**
   * Replace the session choice a saved choice showed with `next`, on the
   * account it was made on, unless something else changed the room's session
   * choice since (leaving the room ends it).
   */
  private replaceShownNotifyChoice(
    roomJid: string,
    pending: PendingNotifyChoices,
    shown: SessionNotifyChoice,
    next: SessionNotifyChoice,
  ): void {
    if (!pending.isAccountCurrent()) return
    const room = this.deps.stores?.room.getRoom(roomJid)
    if (!room || !sameSessionNotifyChoice(room, shown) || sameSessionNotifyChoice(room, next)) return
    // SDK event only - binding calls store.updateRoom
    this.deps.emitSDK('room:updated', { roomJid, updates: { notifyAll: next.notifyAll, notifyOff: next.notifyOff } })
  }

  /**
   * Set whether to notify for all messages in a room.
   *
   * Wrapper over {@link setRoomNotifyLevel}: `true` is `all`, `false` is `mentions`.
   */
  async setRoomNotifyAll(roomJid: string, notifyAll: boolean, persistent: boolean = false): Promise<void> {
    await this.setRoomNotifyLevel(roomJid, notifyAll ? 'all' : 'mentions', persistent)
  }

  /**
   * Fetch bookmarks from the server (XEP-0402).
   *
   * Retrieves all saved room bookmarks from the user's PEP storage.
   * Bookmarked rooms are added to the room store.
   *
   * @returns Object containing rooms to autojoin and all bookmarked room JIDs
   *
   * @example
   * ```typescript
   * const { roomsToAutojoin, allRoomJids } = await client.rooms.fetchBookmarks()
   *
   * // Auto-join bookmarked rooms
   * for (const room of roomsToAutojoin) {
   *   await client.rooms.joinRoom(room.jid, room.nick, { password: room.password })
   * }
   *
   * console.log(`Loaded ${allRoomJids.length} bookmarked rooms`)
   * ```
   *
   * @remarks
   * - Called automatically during connection setup
   * - Rooms with autojoin=true are returned in roomsToAutojoin
   * - Supports custom notify-all extension in bookmark extensions
   */
  async fetchBookmarks(timeoutMs?: number): Promise<{ roomsToAutojoin: Array<{ jid: string; nick: string; password?: string }>; allRoomJids: string[] }> {
    const roomsToAutojoin: Array<{ jid: string; nick: string; password?: string }> = []
    const allRoomJids: string[] = []

    // Until this refresh answers, no room's copy counts as confirmed, and a
    // refresh that fails leaves it so (see confirmedBookmarks).
    const connection = this.currentConnection()
    this.confirmedBookmarks = { connection: null, rooms: new Set() }

    try {
      const iq = xml('iq', { type: 'get', id: `bookmarks_${generateUUID()}` },
        xml('pubsub', { xmlns: NS_PUBSUB },
          xml('items', { node: NS_BOOKMARKS })
        )
      )

      const response = await this.deps.sendIQ(iq, timeoutMs)
      const items = response.getChild('pubsub', NS_PUBSUB)?.getChild('items')
      if (!items) return { roomsToAutojoin, allRoomJids }

      // Fallback nick for bookmarks that carry no explicit <nick>. Resolved
      // once — it's the same for every bookmark in this fetch.
      const defaultNick = this.defaultMucNick()

      for (const item of items.getChildren('item')) {
        const parsed = parseBookmarkItem(item)
        if (!parsed) continue
        const { jid, name, autojoin, nick, password, notifyLevel, extensions } = parsed

        allRoomJids.push(jid)
        const resolvedNick = nick || defaultNick

        const existingRoom = this.deps.stores?.room.getRoom(jid)
        if (existingRoom) {
          // Update bookmark fields only — preserves runtime (messages, occupants).
          // Using room:added here would wipe messages loaded by MAM catch-up
          // that races with fetchBookmarks during fresh session reconnect.
          this.deps.emitSDK('room:bookmark', {
            roomJid: jid,
            bookmark: { name, nick: resolvedNick, bookmarkNick: nick, autojoin, password, notifyLevel, extensions },
          })
        } else {
          const room: Room = {
            jid,
            name,
            nickname: resolvedNick,
            joined: false,
            isBookmarked: true,
            autojoin,
            password,
            notifyAllPersistent: notifyLevel === 'all',
            notifyOffPersistent: notifyLevel === 'none',
            bookmarkNick: nick,
            bookmarkExtensions: extensions,
            occupants: new Map(),
            unreadCount: 0,
            mentionsCount: 0,
            typingUsers: new Set(),
          }
          // SDK event only - binding calls store.addRoom
          this.deps.emitSDK('room:added', { room })
        }

        // Autojoin with the resolved nick (explicit <nick>, else profile default)
        // so an autojoin bookmark that omits <nick> still rejoins on reconnect.
        if (autojoin && resolvedNick) {
          roomsToAutojoin.push({ jid, nick: resolvedNick, password })
        }
      }

      // Fluux's copy of every bookmark the server returned now matches it, on
      // the connection that asked.
      if (connection && this.currentConnection() === connection) {
        this.confirmedBookmarks = { connection, rooms: new Set(allRoomJids) }
      }
    } catch (err) {
      logErr(`Bookmarks fetch failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    const autojoinCount = roomsToAutojoin.length
    logInfo(`Bookmarks: ${allRoomJids.length} total, ${autojoinCount} autojoin`)

    return { roomsToAutojoin, allRoomJids }
  }

  /**
   * Add or update a room bookmark (XEP-0402).
   *
   * Saves a room bookmark to the user's PEP storage. The bookmark
   * persists across sessions and can be used for auto-joining.
   *
   * The children of the bookmark's `<extensions>` element that Fluux does not
   * own (another client's settings, for example) are published again
   * unchanged, as XEP-0402 requires. Those children, and the password and
   * notification level when omitted, come from Fluux's copy of the bookmark
   * only when the current connection has confirmed it: its bookmark refresh
   * returned the room, or Fluux saved the room on it. Otherwise (after a page
   * reload or a reconnection, while that refresh has not answered, after it
   * failed, or for a room not bookmarked yet) the stored bookmark is read from
   * the server first, and the save rejects without publishing if that read
   * fails.
   *
   * Saves and removals of one room's bookmark run one after another, in the
   * order they are called, so each keeps the change made before it.
   *
   * For a room Fluux holds as bookmarked, a name, nickname or autojoin equal
   * to what Fluux shows when the save is asked for (`name`, `nickname` and
   * `autojoin` of the room) counts as left unchanged: the save publishes the
   * bookmark's value when its turn comes instead, from the stored bookmark
   * read above or from Fluux's confirmed copy (`bookmarkNick` for the
   * nickname). A rename or nickname another client stored while Fluux's copy
   * was older, a nickname it removed, or one a save queued before this one
   * published, is therefore kept. A field the caller changed is published as
   * given. A save never changes the nickname Fluux is in the room under, or
   * joining it with (see Room.bookmarkNick).
   *
   * @param roomJid - The room JID to bookmark
   * @param options - Bookmark settings
   * @param options.name - Display name for the room
   * @param options.nick - Nickname to use when joining
   * @param options.autojoin - If true, automatically join on connect
   * @param options.password - Room password. Omit to keep the password already
   *   known for the room (a publish replaces the whole bookmark, so omitting it
   *   would otherwise erase it); pass an empty string to clear it.
   * @param options.notifyLevel - Notification level to save. Omit to keep the
   *   level already saved for the room (a publish replaces the whole bookmark,
   *   so omitting it would otherwise reset it to Mentions only).
   * @param options.notifyAll - Deprecated: `true` is `all`, `false` is `mentions`
   *
   * @example
   * ```typescript
   * // Bookmark with autojoin
   * await client.rooms.setBookmark('team@conference.example.com', {
   *   name: 'Team Chat',
   *   nick: 'Me',
   *   autojoin: true
   * })
   *
   * // Bookmark a private room
   * await client.rooms.setBookmark('private@conference.example.com', {
   *   name: 'Private Room',
   *   nick: 'Me',
   *   password: 'secret',
   *   autojoin: false
   * })
   * ```
   */
  async setBookmark(
    roomJid: string,
    options: { name: string; nick: string; autojoin?: boolean; password?: string; notifyLevel?: NotifyLevel; notifyAll?: boolean }
  ): Promise<void> {
    // What the caller saw, to tell the fields it changed from those it repeats.
    const startedFrom = this.shownBookmarkDetails(roomJid)
    return this.queueBookmarkWrite(roomJid, (isCurrent) => this.publishBookmark(roomJid, options, startedFrom, isCurrent))
  }

  /**
   * Save the room's existing bookmark with `changes` over the name, nickname
   * and autojoin it has when this write's turn comes (see bookmarkWrites), so
   * a save Fluux makes on its own keeps a change queued before it. Publishes
   * nothing if the room is no longer bookmarked by then, and resolves to
   * whether it published.
   */
  private updateBookmark(roomJid: string, changes: Partial<BookmarkSaveOptions>): Promise<boolean> {
    return this.queueBookmarkWrite(roomJid, async (isCurrent) => {
      const room = this.deps.stores?.room.getRoom(roomJid)
      if (!room?.isBookmarked) return false
      await this.publishBookmark(
        roomJid,
        { name: room.name, nick: room.nickname, autojoin: room.autojoin, ...changes },
        this.shownBookmarkDetails(roomJid),
        isCurrent,
      )
      return true
    })
  }

  /**
   * The name, nickname and autojoin Fluux shows for a room it holds as
   * bookmarked, as callers of setBookmark give them back: the nickname is the
   * room's own, the one Fluux is in the room under or joins with.
   */
  private shownBookmarkDetails(roomJid: string): BookmarkDetails | undefined {
    const room = this.deps.stores?.room.getRoom(roomJid)
    if (!room?.isBookmarked) return undefined
    return { name: room.name, nick: room.nickname, autojoin: !!room.autojoin }
  }

  /** The name, nickname and autojoin of the room's bookmark as Fluux holds it, if it holds one. */
  private heldBookmarkDetails(roomJid: string): BookmarkDetails | undefined {
    const room = this.deps.stores?.room.getRoom(roomJid)
    if (!room?.isBookmarked) return undefined
    return { name: room.name, nick: room.bookmarkNick, autojoin: !!room.autojoin }
  }

  /**
   * Run `write` once the room's previous bookmark write has finished, or at
   * once when there is none (see bookmarkWrites).
   *
   * The write belongs to the account and connection current when it was asked
   * for (captureQuery). It is cancelled with an `AbortError`, sending nothing,
   * if they changed before its turn: run on another account's connection, it
   * would publish this room's details, password included, into that account,
   * or remove that account's bookmark. `write` receives the same check for the
   * points where it resumes after a request.
   */
  private queueBookmarkWrite<T>(roomJid: string, write: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    const { isCurrent } = this.captureQuery()
    const run = async (): Promise<T> => {
      assertBookmarkWriteCurrent(isCurrent)
      return write(isCurrent)
    }
    const previous = this.bookmarkWrites.get(roomJid)
    const current = previous ? previous.then(run, run) : run()
    this.bookmarkWrites.set(roomJid, current)
    const forget = () => {
      if (this.bookmarkWrites.get(roomJid) === current) this.bookmarkWrites.delete(roomJid)
    }
    current.then(forget, forget)
    return current
  }

  /**
   * @param startedFrom - The name, nickname and autojoin Fluux showed when the
   *   save was asked for; a field of `options` equal to it is one the caller
   *   left unchanged (see setBookmark).
   */
  private async publishBookmark(
    roomJid: string,
    options: BookmarkSaveOptions,
    startedFrom: BookmarkDetails | undefined,
    isCurrent: () => boolean,
  ): Promise<void> {
    // A bookmark publish REPLACES the stored item, so an unrelated write (renaming
    // the bookmark, toggling autojoin) would drop what the caller leaves out: the
    // room password, ours or one another client stored (issue #1126; pass an
    // empty string to deliberately clear it), the saved notification level, and
    // the <extensions> children Fluux does not own, which XEP-0402 requires a
    // publish to keep. They are carried over from Fluux's copy only when this
    // connection has confirmed it; otherwise from the stored bookmark, read now,
    // so a copy older than the server's is never published (confirmedBookmarks).
    const connection = this.currentConnection()
    const room = this.deps.stores?.room.getRoom(roomJid)
    const saved: SavedBookmarkFields = room?.bookmarkExtensions !== undefined && this.isBookmarkConfirmed(roomJid)
      ? {
          password: room.password,
          notifyLevel: savedNotifyLevel(room),
          extensions: room.bookmarkExtensions,
          details: this.heldBookmarkDetails(roomJid),
        }
      : await this.readSavedBookmarkFields(roomJid)
    assertBookmarkWriteCurrent(isCurrent)

    const password = options.password ?? saved.password
    const notifyLevel: NotifyLevel = options.notifyLevel
      ?? (options.notifyAll === undefined ? saved.notifyLevel : options.notifyAll ? 'all' : 'mentions')
    const extensions = saved.extensions
    // The caller gives the name, nickname and autojoin as it sees them. One it
    // did not change keeps the bookmark's value now: from a copy older than the
    // stored one (a refresh that failed), or from before a save queued ahead of
    // this one published, it would undo a rename or nickname made since. A
    // bookmark that stores no nickname keeps storing none.
    const { name, nick, autojoin } = mergeBookmarkDetails(options, startedFrom, saved.details)

    // Build conference element children
    const confChildren: Element[] = nick === undefined ? [] : [xml('nick', {}, nick)]
    if (password) {
      confChildren.push(xml('password', {}, password))
    }

    const extensionChildren = buildForeignExtensions(extensions)
    // Mentions only is the default and is stored as no element at all
    if (notifyLevel !== 'mentions') {
      extensionChildren.unshift(xml('notify', { xmlns: NS_FLUUX }, notifyLevel))
    }
    if (extensionChildren.length > 0) {
      confChildren.push(xml('extensions', {}, ...extensionChildren))
    }

    const iq = xml(
      'iq',
      { type: 'set', id: `bookmark_set_${generateUUID()}` },
      xml('pubsub', { xmlns: NS_PUBSUB },
        xml('publish', { node: NS_BOOKMARKS },
          xml('item', { id: roomJid },
            xml('conference', {
              xmlns: NS_BOOKMARKS,
              name,
              autojoin: autojoin ? 'true' : 'false',
            }, ...confChildren)
          )
        )
      )
    )

    await this.deps.sendIQ(iq)
    assertBookmarkWriteCurrent(isCurrent)
    this.confirmBookmark(roomJid, connection)

    // SDK event only - binding calls store.setBookmark
    this.deps.emitSDK('room:bookmark', {
      roomJid,
      bookmark: {
        name,
        // Joins with the account's default nickname when the bookmark stores
        // none, as a refresh or the server's notification of this publish
        // would. The store applies it only to a room Fluux is neither in nor
        // joining.
        nick: nick ?? this.defaultMucNick(),
        bookmarkNick: nick,
        autojoin,
        password: password || undefined,
        notifyLevel,
        extensions,
      },
    })
  }

  /** The connection Fluux is on now; each connection attempt has its own. */
  private currentConnection(): Client | null {
    return this.deps.getXmpp?.() ?? null
  }

  /** Whether the current connection has confirmed Fluux's copy of the room's bookmark. */
  private isBookmarkConfirmed(roomJid: string): boolean {
    const connection = this.currentConnection()
    return connection !== null
      && this.confirmedBookmarks.connection === connection
      && this.confirmedBookmarks.rooms.has(roomJid)
  }

  /**
   * Record that Fluux's copy of the room's bookmark matches the stored one,
   * after Fluux published it on `connection`. Ignored when Fluux has since
   * moved to another connection.
   */
  private confirmBookmark(roomJid: string, connection: Client | null): void {
    if (!connection || this.currentConnection() !== connection) return
    if (this.confirmedBookmarks.connection !== connection) {
      this.confirmedBookmarks = { connection, rooms: new Set() }
    }
    this.confirmedBookmarks.rooms.add(roomJid)
  }

  /**
   * Read what a save carries over from the room's stored bookmark: the
   * password, the notification level, the `<extensions>` children Fluux
   * does not own, and the name, nickname and autojoin a caller may have left
   * unchanged. Used when the current connection has not confirmed Fluux's
   * copy (see confirmedBookmarks). A room with no stored bookmark keeps the
   * password and level Fluux knows, with no extensions. Rejects when the
   * server does not answer, so the publish that follows cannot replace what it
   * did not see.
   */
  private async readSavedBookmarkFields(roomJid: string): Promise<SavedBookmarkFields> {
    const iq = xml('iq', { type: 'get', id: `bookmark_get_${generateUUID()}` },
      xml('pubsub', { xmlns: NS_PUBSUB },
        xml('items', { node: NS_BOOKMARKS },
          xml('item', { id: roomJid })
        )
      )
    )

    const notStored = (): SavedBookmarkFields => {
      const room = this.deps.stores?.room.getRoom(roomJid)
      return { password: room?.password, notifyLevel: savedNotifyLevel(room), extensions: [] }
    }

    let response: Element
    try {
      response = await this.deps.sendIQ(iq)
    } catch (err) {
      // No bookmark stored under that id, or no bookmarks node at all.
      if (hasErrorCondition(err, 'item-not-found')) return notStored()
      throw err
    }

    const items = response.getChild('pubsub', NS_PUBSUB)?.getChild('items')
    if (!items) throw new Error(`Bookmark read for ${roomJid} returned no items`)
    const item = items.getChildren('item').find((i) => i.attrs.id === roomJid)
    const stored = item ? parseBookmarkItem(item) : null
    if (!stored) return notStored()
    return {
      password: stored.password,
      notifyLevel: stored.notifyLevel,
      extensions: stored.extensions,
      details: { name: stored.name, nick: stored.nick, autojoin: stored.autojoin },
    }
  }

  /**
   * Remove a room bookmark (XEP-0402).
   *
   * Deletes a room bookmark from the user's PEP storage.
   * The room will no longer appear in bookmarks or auto-join.
   *
   * @param roomJid - The room JID to remove from bookmarks
   *
   * @example
   * ```typescript
   * await client.rooms.removeBookmark('room@conference.example.com')
   * ```
   *
   * @remarks
   * - Does not leave the room if currently joined
   * - Does not remove the room from the local store
   */
  async removeBookmark(roomJid: string): Promise<void> {
    // After any save of the room in progress, so that save cannot publish the
    // bookmark again once it is removed (see bookmarkWrites).
    return this.queueBookmarkWrite(roomJid, async (isCurrent) => {
      const iq = xml(
        'iq',
        { type: 'set', id: `bookmark_remove_${generateUUID()}` },
        xml('pubsub', { xmlns: NS_PUBSUB },
          xml('retract', { node: NS_BOOKMARKS },
            xml('item', { id: roomJid })
          )
        )
      )

      await this.deps.sendIQ(iq)
      assertBookmarkWriteCurrent(isCurrent)

      // SDK event only - binding calls store.removeBookmark
      this.deps.emitSDK('room:bookmark-removed', { roomJid })
    })
  }

  /**
   * Rejoin rooms that were previously active but don't have autojoin enabled.
   *
   * Used during session restoration to rejoin rooms that were joined
   * in the previous session but aren't set to autojoin.
   *
   * @param previouslyJoinedRooms - Array of room info from previous session
   *
   * @example
   * ```typescript
   * // Typically called during reconnection
   * await client.rooms.rejoinActiveRooms([
   *   { jid: 'room1@conference.example.com', nickname: 'Me' },
   *   { jid: 'room2@conference.example.com', nickname: 'Me', password: 'pass' }
   * ])
   * ```
   *
   * @remarks
   * - Skips rooms that have autojoin enabled (they're joined automatically)
   * - Errors for individual rooms are logged but don't stop other rejoins
   */
  async rejoinActiveRooms(previouslyJoinedRooms: Array<{ jid: string; nickname: string; password?: string; autojoin?: boolean }>): Promise<void> {
    const roomsToRejoin = previouslyJoinedRooms.filter(room => !room.autojoin)
    if (roomsToRejoin.length === 0) return

    // All scheduled rooms are pending, including those behind a slow disco.
    const queue = roomsToRejoin.map(room => ({ room, release: this.queueRoomJoin(room.jid) }))
    for (const { room, release } of queue) {
      try {
        await this.joinRoom(room.jid, room.nickname, { password: room.password })
      } catch (err) {
        console.error(`[MUC] Failed to rejoin ${room.jid}:`, err)
      } finally {
        release()
      }
    }
  }

  /**
   * Fetch public room list from a MUC service.
   *
   * Uses service discovery to get a list of public rooms available
   * on the specified MUC service. Supports pagination via RSM.
   *
   * @param mucServiceJid - The MUC service JID (e.g., 'conference.example.com')
   * @param page - Optional pagination parameters
   * @returns List of rooms and pagination info
   *
   * @example
   * ```typescript
   * // Fetch first page of rooms
   * const { rooms, pagination } = await client.rooms.fetchRoomList('conference.example.com', { max: 20 })
   *
   * // Fetch next page
   * if (pagination?.last) {
   *   const nextPage = await client.rooms.fetchRoomList('conference.example.com', {
   *     max: 20,
   *     after: pagination.last
   *   })
   * }
   * ```
   */
  async fetchRoomList(mucServiceJid: string, page?: PageRequest): Promise<{ rooms: AdminRoom[]; pagination?: PageInfo }> {
    const iq = xml('iq', { type: 'get', to: mucServiceJid, id: `disco_items_${generateUUID()}` },
      xml('query', { xmlns: NS_DISCO_ITEMS },
        page ? xml('set', { xmlns: NS_RSM },
          page.max ? xml('max', {}, String(page.max)) : undefined,
          page.after ? xml('after', {}, page.after) : undefined,
          page.before ? xml('before', {}, page.before) : undefined
        ) : undefined
      )
    )

    const response = await this.deps.sendIQ(iq)
    const query = response.getChild('query', NS_DISCO_ITEMS)
    const rooms: AdminRoom[] = []

    if (query) {
      for (const item of query.getChildren('item')) {
        rooms.push({
          jid: item.attrs.jid,
          name: item.attrs.name || getLocalPart(item.attrs.jid),
        })
      }
    }

    const rsmEl = query?.getChild('set', NS_RSM)
    const pagination: PageInfo | undefined = rsmEl ? {
      first: rsmEl.getChildText('first') || undefined,
      last: rsmEl.getChildText('last') || undefined,
      count: rsmEl.getChildText('count') ? parseInt(rsmEl.getChildText('count')!, 10) : undefined,
    } : undefined

    return { rooms, pagination }
  }

  /**
   * Fetch room configuration options (XEP-0045 room configuration).
   *
   * Retrieves the current configuration form for a room. Only room
   * owners can typically access this information.
   *
   * @param roomJid - The room JID
   * @returns Configuration key-value pairs, or null if unavailable
   *
   * @example
   * ```typescript
   * const options = await client.rooms.fetchRoomOptions('room@conference.example.com')
   * if (options) {
   *   console.log('Room name:', options['muc#roomconfig_roomname'])
   *   console.log('Persistent:', options['muc#roomconfig_persistentroom'])
   * }
   * ```
   *
   * @remarks
   * - Requires owner affiliation to access
   * - Returns data form fields as key-value pairs
   * - Multi-value fields are returned as arrays
   */
  async fetchRoomOptions(roomJid: string): Promise<Record<string, string | string[]> | null> {
    try {
      const iq = xml('iq', { type: 'get', to: roomJid, id: `room_config_${generateUUID()}` },
        xml('query', { xmlns: NS_MUC_OWNER })
      )

      const response = await this.deps.sendIQ(iq)
      const x = response.getChild('query', NS_MUC_OWNER)?.getChild('x', NS_DATA_FORMS)
      if (!x) return null

      const options: Record<string, string | string[]> = {}
      for (const field of x.getChildren('field')) {
        const name = field.attrs.var
        if (!name) continue
        const values = field.getChildren('value').map(v => v.getText())
        options[name] = values.length > 1 ? values : (values[0] || '')
      }

      return options
    } catch (err) {
      console.error(`[MUC] Failed to fetch room options for ${roomJid}:`, err)
      return null
    }
  }

  /** Resolve the complete account list anew for each encrypted send or retry. */
  resolveOmemoRecipients(roomJid: string) {
    return this.recipients.resolve(roomJid, this.captureQuery().isConnectionCurrent)
  }

  /** Resolve fresh room affiliations and eligible devices without sending a message. */
  async resolveOmemoDevices(roomJid: string): Promise<OmemoRoomDevices> {
    const manager = this.deps.getE2EEManager?.()
    if (!manager) return { status: 'blocked', reason: 'disabled' }
    const session = this.captureQuery()
    const members = await this.resolveOmemoRecipients(roomJid)
    if (!session.isCurrent()) return { status: 'blocked', reason: 'stale' }
    return manager.resolveOmemoRoomDevices(members)
  }

  /** Discard membership evidence even when the next stream resumes this session. */
  invalidateOmemoRecipients(): void {
    this.recipients.reset()
  }

  private async sendMembershipChange(roomJid: string, iq: Element): Promise<void> {
    const finish = this.recipients.beginChange(roomJid)
    try {
      await this.deps.sendIQ(iq)
    } finally {
      finish()
    }
  }

  /**
   * Query room member affiliations via XEP-0045 admin queries.
   *
   * Queries owner, admin, and member affiliation lists to discover
   * all affiliated members including those currently offline. Results
   * are emitted as a `room:members` SDK event and used to populate
   * nick-to-JID caches for avatar resolution and mention autocomplete.
   *
   * @param roomJid - The room JID to query
   * @returns Array of members with JIDs, optional nicks, and affiliations
   *
   * @example
   * ```typescript
   * const members = await client.rooms.queryRoomMembers('room@conference.example.com')
   * for (const member of members) {
   *   console.log(`${member.nick || member.jid}: ${member.affiliation}`)
   * }
   * ```
   *
   * @remarks
   * - Requires at least member affiliation to query in most room configurations
   * - Nick attribute is optional in the response; some items may only have JID
   * - `member` is queried first (lowest privilege): a `forbidden` on it means
   *   this client cannot read affiliation lists at all, so the remaining queries
   *   are skipped and the room is remembered for the client's lifetime (no
   *   re-query on every reconnect). A `forbidden` on a HIGHER tier (admin/owner)
   *   after `member` succeeded only means we are not an owner — querying stops
   *   but the room is NOT cached, so an admin keeps its member list each session.
   *   Other failures (e.g. timeouts) don't block the remaining affiliations.
   */
  async queryRoomMembers(
    roomJid: string
  ): Promise<Array<{ jid: string; nick?: string; affiliation: RoomAffiliation }>> {
    if (this.membersForbiddenRooms.has(this.membersForbiddenKey(roomJid))) return []

    const allMembers: Array<{ jid: string; nick?: string; affiliation: RoomAffiliation }> = []

    const affiliations: RoomAffiliation[] = ['member', 'admin', 'owner']

    for (const affiliation of affiliations) {
      try {
        const iq = xml(
          'iq',
          { type: 'get', to: roomJid, id: `members_${affiliation}_${generateUUID()}` },
          xml('query', { xmlns: NS_MUC_ADMIN },
            xml('item', { affiliation })
          )
        )

        const response = await this.deps.sendIQ(iq)
        const query = response.getChild('query', NS_MUC_ADMIN)
        if (!query) continue

        for (const item of query.getChildren('item')) {
          const jid = item.attrs.jid
          if (!jid) continue

          allMembers.push({
            jid: getBareJid(jid),
            nick: item.attrs.nick || undefined,
            affiliation,
          })
        }
      } catch (err) {
        if (hasErrorCondition(err, 'forbidden')) {
          // A `forbidden` on the lowest-privilege `member` query means this
          // client may not retrieve affiliation lists at all — remember it so we
          // don't re-query on every reconnect. But a `forbidden` on a HIGHER
          // tier (admin/owner) after `member` succeeded just means we're not an
          // owner: stop querying, yet do NOT poison the cache, or an admin/member
          // would lose the member list they ARE entitled to see on every later
          // session (#519).
          if (affiliation === 'member') {
            this.membersForbiddenRooms.add(this.membersForbiddenKey(roomJid))
            logWarn(`Member discovery forbidden for ${roomJid} — skipping for this session`)
          } else {
            logWarn(`Affiliation '${affiliation}' list forbidden for ${roomJid} — stopping at the accessible tiers`)
          }
          break
        }
        // Transient failure (timeout, server hiccup): continue with the others.
        logWarn(`Member query failed for ${roomJid} (${affiliation}): ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (allMembers.length > 0) {
      logInfo(`Room members: ${roomJid} — ${allMembers.length} affiliated members`)
      this.deps.emitSDK('room:members', { roomJid, members: allMembers })
    }

    return allMembers
  }

  /**
   * Set a user's affiliation in a MUC room (XEP-0045).
   *
   * Affiliations are persistent and determine long-term permissions.
   * The server will broadcast updated presence to all occupants after a successful change.
   *
   * @param roomJid - Room JID
   * @param userJid - Bare JID of the user to modify
   * @param affiliation - New affiliation level
   * @param reason - Optional reason for the change
   *
   * @throws If the server rejects the request (insufficient permissions, etc.)
   */
  async setAffiliation(
    roomJid: string,
    userJid: string,
    affiliation: RoomAffiliation,
    reason?: string
  ): Promise<void> {
    const itemChildren = reason ? [xml('reason', {}, reason)] : []
    const iq = xml(
      'iq',
      { type: 'set', to: roomJid, id: `set_aff_${generateUUID()}` },
      xml('query', { xmlns: NS_MUC_ADMIN },
        xml('item', { affiliation, jid: userJid }, ...itemChildren)
      )
    )
    await this.sendMembershipChange(roomJid, iq)
    logInfo(`Affiliation set: ${userJid} → ${affiliation} in ${roomJid}`)
    this.deps.emitSDK('room:affiliation-changed', { roomJid, userJid, affiliation })
  }

  /** Ask the room moderators for participant voice (XEP-0045 §7.13). */
  async requestVoice(roomJid: string): Promise<void> {
    await this.voice.requestVoice(roomJid)
  }

  /** Submit a service-generated voice approval form (XEP-0045 §8.6). */
  async approveVoiceRequest(request: RoomVoiceRequest): Promise<void> {
    await this.voice.approveVoiceRequest(request)
  }

  /** Dismiss a request locally without granting voice. */
  dismissVoiceRequest(roomJid: string, id: string): void {
    this.deps.emitSDK('events:voice-request-removed', { roomJid, id })
  }

  /**
   * Set an occupant's role in a MUC room (XEP-0045).
   *
   * Roles are session-based and addressed by nickname, not JID.
   * Setting role to 'none' kicks the occupant from the room.
   *
   * @param roomJid - Room JID
   * @param nick - Occupant's nickname in the room
   * @param role - New role
   * @param reason - Optional reason for the change
   *
   * @throws If the server rejects the request (insufficient permissions, etc.)
   */
  async setRole(
    roomJid: string,
    nick: string,
    role: RoomRole,
    reason?: string
  ): Promise<void> {
    const itemChildren = reason ? [xml('reason', {}, reason)] : []
    const iq = xml(
      'iq',
      { type: 'set', to: roomJid, id: `set_role_${generateUUID()}` },
      xml('query', { xmlns: NS_MUC_ADMIN },
        xml('item', { role, nick }, ...itemChildren)
      )
    )
    await this.deps.sendIQ(iq)
    logInfo(`Role set: ${nick} → ${role} in ${roomJid}`)
    this.deps.emitSDK('room:role-changed', { roomJid, nick, role })
  }

  /**
   * Moderate (retract) another user's message in a MUC room (XEP-0425).
   *
   * Sends a moderation IQ to the room service. The server will broadcast
   * a `<moderated>` notification to all occupants if successful.
   *
   * @param roomJid - Room JID
   * @param stanzaId - The stanza ID (XEP-0359) of the message to retract
   * @param reason - Optional reason for the moderation
   *
   * @throws If the server rejects the moderation request (e.g., insufficient permissions)
   */
  async moderateMessage(
    roomJid: string,
    stanzaId: string,
    reason?: string
  ): Promise<void> {
    const moderateChildren = [
      xml('retract', { xmlns: NS_RETRACT }),
    ]
    if (reason) {
      moderateChildren.push(xml('reason', {}, reason))
    }
    const iq = xml(
      'iq',
      { type: 'set', to: roomJid, id: `moderate_${generateUUID()}` },
      xml('moderate', { xmlns: NS_MESSAGE_MODERATE, id: stanzaId }, ...moderateChildren)
    )
    await this.deps.sendIQ(iq)
    logInfo(`Message moderated: ${stanzaId} in ${roomJid}`)

    // Optimistic update: mark message as retracted + moderated in the store
    this.deps.emitSDK('room:message-updated', {
      roomJid,
      messageId: stanzaId,
      updates: {
        isRetracted: true,
        retractedAt: new Date(),
        isModerated: true,
        ...(reason && { moderationReason: reason }),
      },
    })
  }

  /**
   * Query the list of users with a specific affiliation in a MUC room.
   *
   * Unlike {@link queryRoomMembers} which queries owner/admin/member together,
   * this queries a single affiliation level. Useful for loading the outcast (ban)
   * list or refreshing a specific tab in the members modal.
   *
   * @param roomJid - Room JID
   * @param affiliation - Affiliation level to query
   * @returns Array of room members with the given affiliation
   *
   * @throws If the server rejects the query
   */
  async queryAffiliationList(
    roomJid: string,
    affiliation: RoomAffiliation
  ): Promise<Array<{ jid: string; nick?: string; affiliation: RoomAffiliation }>> {
    const iq = xml(
      'iq',
      { type: 'get', to: roomJid, id: `afflist_${affiliation}_${generateUUID()}` },
      xml('query', { xmlns: NS_MUC_ADMIN },
        xml('item', { affiliation })
      )
    )
    const response = await this.deps.sendIQ(iq)
    const query = response.getChild('query', NS_MUC_ADMIN)
    if (!query) return []

    const members: Array<{ jid: string; nick?: string; affiliation: RoomAffiliation }> = []
    for (const item of query.getChildren('item')) {
      const jid = item.attrs.jid
      if (!jid) continue
      members.push({
        jid: getBareJid(jid),
        nick: item.attrs.nick || undefined,
        affiliation,
      })
    }
    return members
  }

  // ---------------------------------------------------------------------------
  // XEP-0317: Hats — Management via XEP-0050 Ad-Hoc Commands
  // ---------------------------------------------------------------------------

  /** FORM_TYPE for hat management commands */
  private static readonly HATS_FORM_TYPE = 'urn:xmpp:hats:commands'

  /**
   * Deadline for a *whole* hat ad-hoc command, spanning both round trips of a
   * two-step XEP-0050 exchange.
   *
   * Hat commands are handled by the room process on the MUC service the client
   * is already connected to: no federation hop and no archive scan. A healthy
   * server should answer quickly, while 8s still leaves ample room for a poor
   * mobile RTT plus server queuing and stays under the ~10s at which a user
   * watching a spinner concludes the UI is stuck. Applying it as a deadline
   * rather than a per-request timeout means a two-step command cannot quietly
   * cost twice as much.
   *
   * Without it these requests have no caller-defined SDK deadline, so a server
   * that never answers leaves the user staring at a spinner until the
   * transport's 30s ceiling before an unexplained failure.
   */
  private static readonly HAT_COMMAND_TIMEOUT_MS = 8_000

  /**
   * Execute an XEP-0050 ad-hoc command targeted at a MUC room for hat management.
   *
   * @param roomJid - Room JID to send the command to
   * @param node - Command node URI
   * @param fields - Optional form fields to submit (excluding FORM_TYPE)
   * @returns The IQ response element
   */
  private async executeHatCommand(
    roomJid: string,
    node: string,
    fields?: Record<string, string>,
  ): Promise<Element> {
    // One deadline shared by both round trips of a two-step command.
    const deadline = Date.now() + MUC.HAT_COMMAND_TIMEOUT_MS
    const remainingBudget = () => Math.max(1, deadline - Date.now())

    try {
      return await this.runHatCommand(roomJid, node, fields, remainingBudget)
    } catch (err) {
      throw toHatCommandError(err, roomJid, node)
    }
  }

  /** Ad-hoc command exchange itself; failures are classified by the caller. */
  private async runHatCommand(
    roomJid: string,
    node: string,
    fields: Record<string, string> | undefined,
    remainingBudget: () => number,
  ): Promise<Element> {
    const commandChildren: Element[] = []

    if (fields && Object.keys(fields).length > 0) {
      commandChildren.push(
        buildDataFormSubmit(fields, MUC.HATS_FORM_TYPE)
      )
    }

    const iq = xml(
      'iq',
      { type: 'set', to: roomJid, id: `hat_${generateUUID()}` },
      xml('command', { xmlns: NS_COMMANDS, action: 'execute', node },
        ...commandChildren
      )
    )
    const response = await this.deps.sendIQ(iq, remainingBudget())

    // Handle multi-step ad-hoc commands (XEP-0050):
    // Some servers return status="executing" with a sessionid, expecting a
    // second round-trip with action="complete" to finalize the command.
    // The server's response form may use different field names than our initial
    // request (e.g. "hat" instead of "hats#uri"), so we must parse the server
    // form and populate it using the values we originally provided.
    const command = response.getChild('command', NS_COMMANDS)
    if (command?.attrs.status === 'executing' && command.attrs.sessionid) {
      const completeFields = this.buildCompletionFields(command, fields)
      const completeChildren: Element[] = []
      if (Object.keys(completeFields).length > 0) {
        completeChildren.push(
          buildDataFormSubmit(completeFields, MUC.HATS_FORM_TYPE)
        )
      }
      const completeIq = xml(
        'iq',
        { type: 'set', to: roomJid, id: `hat_${generateUUID()}` },
        xml('command', {
          xmlns: NS_COMMANDS,
          action: 'complete',
          node,
          sessionid: command.attrs.sessionid,
        },
          ...completeChildren
        )
      )
      return this.deps.sendIQ(completeIq, remainingBudget())
    }

    return response
  }

  /**
   * Build completion fields for a multi-step ad-hoc command by reading the
   * server's response form and populating it with values from our original
   * fields.
   *
   * The server may use different field names than the ones we sent in the
   * initial request (e.g. `hat` as a `list-single` instead of `hats#uri`).
   * For each server field, we try to match it by:
   * 1. Exact match with an original field var name
   * 2. For list-single/list-multi fields: find an original value among the
   *    field's options
   * 3. For jid-single fields: use a jid value from the original fields
   *
   * A renamed plain `text-single` matches none of those and would submit an
   * empty form, which is what the positional rule below exists to prevent.
   */
  private buildCompletionFields(
    command: Element,
    originalFields?: Record<string, string>,
  ): Record<string, string> {
    if (!originalFields || Object.keys(originalFields).length === 0) {
      return {}
    }

    const formEl = command.getChild('x', NS_DATA_FORMS)
    if (!formEl) {
      // No server form — fall back to sending original fields as-is
      return { ...originalFields }
    }

    const serverForm = parseDataForm(formEl)
    const result: Record<string, string> = {}
    const originalValues = Object.values(originalFields)

    for (const field of serverForm.fields) {
      if (!field.var || field.var === 'FORM_TYPE') continue

      // 1. Exact match with original field name
      if (originalFields[field.var] !== undefined) {
        result[field.var] = originalFields[field.var]
        continue
      }

      // 2. For list fields, check if any original value matches an option
      if (field.options && field.options.length > 0) {
        const matchingOption = field.options.find(opt =>
          originalValues.includes(opt.value)
        )
        if (matchingOption) {
          result[field.var] = matchingOption.value
          continue
        }
      }

      // 3. For jid-single fields, look for a JID value in original fields
      if (field.type === 'jid-single') {
        const jidValue = originalFields['hats#jid']
        if (jidValue) {
          result[field.var] = jidValue
          continue
        }
      }

      // 4. If the server provided a default value, use it
      if (field.value && !Array.isArray(field.value)) {
        result[field.var] = field.value
      }
    }

    // 5. Last resort: a renamed field carrying neither options nor a default
    // (ejabberd 26.01-26.04 answer the destroy command with a bare
    // `text-single` named `hat`). Pair it up only when the mapping is
    // unambiguous — exactly one field left to fill and exactly one value left
    // to place. Anything else stays unfilled rather than guessed.
    const unmatched = serverForm.fields.filter(
      field => field.var && field.var !== 'FORM_TYPE' && result[field.var] === undefined
    )
    const usedValues = Object.values(result)
    const unusedValues = originalValues.filter(value => !usedValues.includes(value))
    if (unmatched.length === 1 && unusedValues.length === 1) {
      result[unmatched[0].var] = unusedValues[0]
    }

    return result
  }

  /**
   * Parse a hat list response from an ad-hoc command result.
   *
   * The server returns a data form with `type="result"` containing `<reported>`
   * field definitions and `<item>` rows. Each row has `hats#uri`, `hats#title`,
   * and optionally `hats#hue` and `hats#jid` fields.
   *
   * @param response - IQ response element
   * @returns Array of parsed hat entries
   */
  private parseHatListResponse(response: Element): Array<{
    jid?: string
    uri: string
    title: string
    hue?: number
  }> {
    const command = response.getChild('command', NS_COMMANDS)
    if (!command) return []

    const form = command.getChild('x', NS_DATA_FORMS)
    if (!form) return []

    const results: Array<{ jid?: string; uri: string; title: string; hue?: number }> = []

    for (const item of form.getChildren('item')) {
      let uri = ''
      let title = ''
      let hue: number | undefined
      let jid: string | undefined

      for (const field of item.getChildren('field')) {
        const varName = field.attrs.var
        const value = field.getChildText('value') ?? ''
        switch (varName) {
          case 'hats#uri': uri = value; break
          case 'hats#title': title = value; break
          case 'hats#hue': hue = value ? parseFloat(value) : undefined; break
          case 'hats#jid': jid = value || undefined; break
        }
      }

      if (uri && title) {
        results.push({ uri, title, hue, jid })
      }
    }

    return results
  }

  /**
   * List all hat definitions for a room (XEP-0317).
   *
   * Sends an ad-hoc command to retrieve the room's configured hats.
   *
   * @param roomJid - Room JID
   * @returns Array of hat definitions
   */
  async listHats(roomJid: string): Promise<Hat[]> {
    const response = await this.executeHatCommand(roomJid, 'urn:xmpp:hats:commands:list')
    return this.parseHatListResponse(response).map(({ uri, title, hue }) => ({
      uri,
      title,
      hue,
    }))
  }

  /**
   * Create a new hat definition for a room (XEP-0317).
   *
   * @param roomJid - Room JID
   * @param title - Human-readable hat title
   * @param uri - Unique URI identifying the hat
   * @param hue - Optional color hue (0-360) for UI styling
   */
  async createHat(roomJid: string, title: string, uri: string, hue?: number): Promise<void> {
    const fields: Record<string, string> = {
      'hats#title': title,
      'hats#uri': uri,
    }
    if (hue !== undefined) {
      fields['hats#hue'] = String(hue)
    }
    await this.executeHatCommand(roomJid, 'urn:xmpp:hats:commands:create', fields)
    logInfo(`Hat created: "${title}" (${uri}) in ${roomJid}`)
  }

  /**
   * Destroy a hat definition for a room (XEP-0317).
   *
   * Removing a hat definition also removes it from all assigned users.
   *
   * @param roomJid - Room JID
   * @param uri - URI of the hat to destroy
   */
  async destroyHat(roomJid: string, uri: string): Promise<void> {
    await this.executeHatCommand(roomJid, 'urn:xmpp:hats:commands:destroy', {
      'hats#uri': uri,
    })
    logInfo(`Hat destroyed: ${uri} in ${roomJid}`)
  }

  /**
   * List all hat assignments in a room (XEP-0317).
   *
   * Returns which users have which hats assigned.
   *
   * @param roomJid - Room JID
   * @returns Array of hat assignment entries (jid + hat info)
   */
  async listHatAssignments(roomJid: string): Promise<Array<{
    jid: string
    uri: string
    title: string
    hue?: number
  }>> {
    const response = await this.executeHatCommand(roomJid, 'urn:xmpp:hats:commands:list-assigned')
    return this.parseHatListResponse(response)
      .filter((entry): entry is { jid: string; uri: string; title: string; hue?: number } => !!entry.jid)
  }

  /**
   * Assign a hat to a user in a room (XEP-0317).
   *
   * @param roomJid - Room JID
   * @param userJid - Bare JID of the user to assign the hat to
   * @param hatUri - URI of the hat to assign
   */
  async assignHat(roomJid: string, userJid: string, hatUri: string): Promise<void> {
    await this.executeHatCommand(roomJid, 'urn:xmpp:hats:commands:assign', {
      'hats#jid': userJid,
      'hats#uri': hatUri,
    })
    logInfo(`Hat assigned: ${hatUri} → ${userJid} in ${roomJid}`)
  }

  /**
   * Remove a hat from a user in a room (XEP-0317).
   *
   * @param roomJid - Room JID
   * @param userJid - Bare JID of the user to unassign from
   * @param hatUri - URI of the hat to remove
   */
  async unassignHat(roomJid: string, userJid: string, hatUri: string): Promise<void> {
    await this.executeHatCommand(roomJid, 'urn:xmpp:hats:commands:unassign', {
      'hats#jid': userJid,
      'hats#uri': hatUri,
    })
    logInfo(`Hat unassigned: ${hatUri} from ${userJid} in ${roomJid}`)
  }
}
