/**
 * MUC room type definitions (XEP-0045).
 *
 * @packageDocumentation
 * @module Types/Room
 */

import type { IdentityDecisionReason } from './identity'
import type { PresenceShow } from './roster'
import type { MentionReference } from './chat'
import type { BaseMessage } from './message-base'
import type { ReadPointer } from './readState'
import type { JoinHistoryOrder } from './roomHistoryOrder'

/**
 * Room affiliation level (XEP-0045).
 *
 * Affiliations are persistent and determine long-term permissions:
 * - `owner` - Full control, can destroy room
 * - `admin` - Can manage members, kick users
 * - `member` - Can enter members-only rooms
 * - `outcast` - Banned from room
 * - `none` - No special affiliation
 *
 * @category MUC
 */
export type RoomAffiliation = 'owner' | 'admin' | 'member' | 'outcast' | 'none'

/**
 * Room role (XEP-0045).
 *
 * Roles are temporary and determine current session permissions:
 * - `moderator` - Can kick visitors, grant voice
 * - `participant` - Can send messages (has "voice")
 * - `visitor` - Can only read messages (no voice)
 * - `none` - Not in room
 *
 * @category MUC
 */
export type RoomRole = 'moderator' | 'participant' | 'visitor' | 'none'

/**
 * Hat definition for room occupants (XEP-0317).
 *
 * Hats are custom role tags that can be assigned to users in a room,
 * like "Staff", "VIP", or "Bot".
 *
 * @category MUC
 */
export interface Hat {
  /** Unique URI identifier for this hat */
  uri: string
  /** Human-readable display name */
  title: string
  /** Optional color hue (0-360) for UI styling */
  hue?: number
}

/**
 * A room occupant (participant in a MUC room).
 *
 * @category MUC
 */
export interface RoomOccupant {
  /** Occupant's nickname in the room */
  nick: string
  /** Real JID (if room is non-anonymous and user has permission to see) */
  jid?: string
  /** Persistent affiliation level */
  affiliation: RoomAffiliation
  /** Current session role */
  role: RoomRole
  /** Presence show state (undefined = online) */
  show?: PresenceShow
  /** XEP-0317: Custom role tags */
  hats?: Hat[]
  /**
   * XEP-0398: Avatar URL (blob URL from cache or data URL).
   * Fetched via XEP-0054 vCard-temp using the avatarHash from presence.
   */
  avatar?: string
  /**
   * XEP-0398: Avatar hash from XEP-0153 vcard-temp:x:update in presence.
   * Used to detect avatar changes and for cache lookup.
   */
  avatarHash?: string
  /**
   * XEP-0421: Stable anonymous occupant identifier.
   * Survives nick changes and works in anonymous rooms.
   */
  occupantId?: string
}

/**
 * An affiliated room member discovered via XEP-0045 affiliation query.
 *
 * Unlike {@link RoomOccupant}, members may be offline (not currently in the room).
 * Used to populate nick-to-JID caches for avatar resolution and mention autocomplete.
 *
 * @category MUC
 */
export interface RoomMember {
  /** Member's bare JID */
  jid: string
  /** Member's nickname in the room (optional — server may not include it) */
  nick?: string
  /** Member's affiliation level */
  affiliation: RoomAffiliation
}

/**
 * A client-synthesized, non-persisted timeline notice describing a room
 * occurrence rather than user-authored content. Rendered as a centered system
 * line (not a message bubble) and never written to the local cache or search
 * index — it is live-session-scoped and reconstructed from the presence stream,
 * so it does not survive a reload (MAM does not archive presence).
 *
 * @category MUC
 */
export type RoomSystemEvent = {
  /** XEP-0045 §7.6 occupant nick change. */
  kind: 'nick-changed'
  oldNick: string
  newNick: string
}

/**
 * A message in a MUC room.
 *
 * Extends {@link BaseMessage} with MUC-specific fields like
 * nickname and mention tracking.
 * Use the `type: 'groupchat'` discriminator to distinguish from {@link Message}.
 *
 * @category MUC
 */
export interface RoomMessage extends Omit<BaseMessage, 'type'> {
  /** Message type discriminator - always 'groupchat' for MUC messages */
  type: 'groupchat'
  /** Room JID */
  roomJid: string
  /** Sender's nickname in the room */
  nick: string
  /** True if this message mentions our nickname or \@all */
  isMention?: boolean
  /** True if this message contains \@all mention */
  isMentionAll?: boolean
  /** XEP-0372: Parsed mention references */
  mentions?: MentionReference[]
  /**
   * XEP-0421: Stable anonymous occupant identifier of the sender.
   * Survives nick changes and works in anonymous rooms.
   */
  occupantId: string | undefined
  /**
   * The instant this copy reached the client, on the client's own clock. Set at
   * parse time for every room stanza, live or delayed. `timestamp` is the
   * stamp when the copy carries one, so it cannot serve as a receipt instant;
   * the `from+id` identity rung reads this field to tell a message the room is
   * broadcasting now from a copy of one it already delivered
   * (`docs/MESSAGE_IDENTIFIERS.md` §3). Absent on rows written before the
   * field existed, which leaves that rung as permissive as it always was.
   */
  receivedAt?: Date
  /** XEP-0045 discussion history order within the message's displayed millisecond. */
  joinHistoryOrder?: JoinHistoryOrder
  /**
   * XEP-0045 §7.5: true if this is a private message ("whisper") exchanged
   * with a single room occupant rather than a public room message.
   */
  isPrivate?: boolean
  /**
   * Nick of the whisper counterpart: the recipient if outgoing, the sender
   * if incoming. Always identifies the *remote* occupant.
   */
  whisperWith?: string
  /**
   * XEP-0421 occupant-id of the whisper counterpart (the remote occupant named
   * in {@link whisperWith}). Lets a persisted whisper thread re-bind to the same
   * person across rejoins/nick changes, and gates replying so a recycled nick
   * can't be mis-addressed. Absent in rooms without occupant-id support.
   */
  whisperWithOccupantId?: string
  /**
   * When present, this is a synthetic system notice (e.g. an occupant nick
   * change) rather than user-authored content. The app renders a localized,
   * centered line from this structured payload; `body` is empty so the entry is
   * never surfaced as a sidebar preview. Always paired with `noLocalStore`.
   */
  systemEvent?: RoomSystemEvent
}

/**
 * A room reference string or the identity of a selected room message.
 *
 * Pass the held {@link RoomMessage} when acting on a row someone chose: one client ID can name
 * several rows, for example after a sender reuses an ID or a nick passes to another occupant. The
 * object form keeps that row, its author and its private audience through routing, the outgoing
 * reference and the local update. A string keeps the operation's existing reference resolution,
 * and a reaction or retraction is refused when another resident or saved row answers to it as given:
 * for a retraction, a row of the same author or one answering to it at a better rung than the named
 * row, such as another occupant's message with that archive ID.
 *
 * @category MUC
 */
export type RoomMessageTarget = string | Pick<RoomMessage,
  'id' | 'from' | 'stanzaId' | 'originId' | 'occupantId' | 'isPrivate' | 'whisperWith' | 'whisperWithOccupantId'>

/** Who a room message is shared with: the room, or one whisper counterpart (XEP-0045 §7.5). */
export type RoomAudience = Partial<Pick<RoomMessage, 'isPrivate' | 'whisperWith' | 'whisperWithOccupantId'>>

/** A saved room row a reference reaches, and each identity tier the cache's indexes matched it at. */
export interface SavedRoomReference {
  row: RoomMessage
  tiers: Array<'stanzaId' | 'correctionStanzaId' | 'originId' | 'fallback'>
}

/**
 * Stable room identity - changes on bookmark/join operations.
 *
 * Entity data is separated from metadata to enable fine-grained subscriptions.
 * Components that only need room identity can subscribe to entities without
 * re-rendering when metadata (unreadCount, mentionsCount) changes.
 *
 * @category MUC
 */
export interface RoomEntity {
  /** Room JID (e.g., 'room@conference.example.com') */
  jid: string
  /** Display name */
  name: string
  /**
   * Our nickname in this room. While Fluux is in the room or joining it, this
   * is the nickname the room knows Fluux by, and a bookmark change never
   * alters it (see {@link bookmarkNick}). Otherwise it is the nickname Fluux
   * joins with, which a bookmark read or saved then sets.
   */
  nickname: string
  /** Whether we're currently joined to the room */
  joined: boolean
  /** True while a join is queued, discovering the room, or awaiting self-presence */
  isJoining?: boolean
  /** Room subject/topic */
  subject?: string
  /** Room avatar URL for display */
  avatar?: string
  /** Avatar hash for cache lookup */
  avatarHash?: string
  /** Legacy avatar information received via room presence, in the absence of discovery. */
  avatarFromPresence?: boolean
  avatarDiscovery?: {
    /** Current membership's advertised candidates; empty after a confirmed withdrawal. */
    hashes?: readonly string[]
    /** Displayed content adopted by discovery, independent of the current advertisement. */
    verifiedHash?: string
  }

  // XEP-0402 bookmark fields
  /** Whether this room is saved as a bookmark */
  isBookmarked: boolean
  /** Auto-join on connect (from bookmark) */
  autojoin?: boolean
  /** Room password, from the bookmark or a successful join. Re-sent automatically
   *  by joinRoom() so a password-protected room rejoins without re-prompting. */
  password?: string
  /**
   * The `<nick>` the room's bookmark stores, as Fluux last read or saved it:
   * `undefined` when the bookmark has none. Kept apart from {@link nickname},
   * which stays the nickname Fluux is in the room under when the bookmark's
   * changes. `client.rooms.setBookmark()` publishes it again when its caller
   * leaves the nickname as Fluux shows it.
   */
  bookmarkNick?: string
  /**
   * The children of the bookmark's `<extensions>` element that Fluux does not
   * own, serialized as XML, such as another client's settings for the room.
   * `client.rooms.setBookmark()` publishes them again unchanged: XEP-0402 requires
   * clients to preserve elements they do not understand, and a publish
   * replaces the whole stored bookmark. Empty when the bookmark has none;
   * `undefined` until Fluux has read the bookmark (for example a room restored
   * from a snapshot an older version wrote). `setBookmark()` publishes this
   * copy only when the current connection's bookmark refresh returned the room
   * or Fluux saved it on that connection; otherwise it reads the stored
   * bookmark from the server before publishing.
   */
  bookmarkExtensions?: string[]

  // Quick Chat (transient room)
  /** True for temporary rooms that auto-destroy when empty */
  isQuickChat?: boolean

  // Room capabilities (from disco#info)
  /** True if room supports MAM (XEP-0313) for message archiving */
  supportsMAM?: boolean
  /** True if room provides stable occupant identity for reliable reactions.
   *  False for open semi-anonymous rooms without XEP-0421 occupant-id support,
   *  where nicks can change freely making reaction attribution unreliable. */
  supportsReactions?: boolean
  /** True if room supports XEP-0317 Hats management */
  supportsHats?: boolean
  /** True if the room is non-anonymous (`muc_nonanonymous`): every occupant can
   *  see every other occupant's real JID. Drives the real-JID-exposure warning. */
  isNonAnonymous?: boolean
  /** Last discovery confirmed a hidden, non-anonymous, members-only room. */
  omemoEligible?: boolean
  /** True if the room is deliberately private — members-only or hidden
   *  (`muc_membersonly`/`muc_hidden`). Used to suppress the exposure warning. */
  isPrivate?: boolean
  /** True if the room is an IRC gateway channel (Biboumi et al.), detected via a
   *  conference/irc disco#info identity. IRC has no concept of reactions
   *  (XEP-0444), retractions (XEP-0424) or corrections (XEP-0308), so the UI
   *  hides those affordances for these rooms. See issue #228. */
  isIrcGateway?: boolean
  /** True if the room supports XEP-0425 moderated message retraction
   *  (`urn:xmpp:message-moderate:1` on the room's disco#info). `undefined` until
   *  room disco resolves; the moderation affordance shows unless this is `false`. */
  supportsModeration?: boolean

  // Mute control
  /** When true, the room won't bubble up in the sidebar on new messages.
   *  Only updates its position when the user explicitly opens it. */
  muted?: boolean
}

/**
 * Frequently-changing room state.
 *
 * Metadata is separated from entity data to enable fine-grained subscriptions.
 * The sidebar can subscribe to metadata without re-rendering when entity
 * data or messages change.
 *
 * @category MUC
 */
export interface RoomMetadata {
  /** Number of unread messages */
  unreadCount: number
  /** Number of messages mentioning our nickname */
  mentionsCount: number
  /** Nicknames of users currently typing */
  typingUsers: Set<string>
  /** Notify for all messages, not just mentions (session-only) */
  notifyAll?: boolean
  /** Notify for all messages (persisted in bookmark) */
  notifyAllPersistent?: boolean
  /** Off for this session only (see {@link resolveNotifyLevel}) */
  notifyOff?: boolean
  /** Off, saved in the bookmark */
  notifyOffPersistent?: boolean
  /**
   * Where the user has read to — the read position, and the only
   * representation of it.
   *
   * Replaced the `lastSeenMessageId` + `lastReadAt` pair, two independently
   * writable fields describing one fact that drifted apart in practice and
   * silently corrupted unread counts (issue #1081). Only ever advances forward.
   * Durable across restarts via `shared/readStateStorage` — roomStore itself has
   * no persist middleware.
   */
  readPointer?: ReadPointer
  /**
   * When this room entered our world (join). NOT a read position — it is the
   * floor that stops history predating the join from counting as unread.
   * Written once, at creation.
   */
  historyFloor?: Date
  /**
   * XEP-0490: a remote device reported reading up to this stanza-id, but the
   * message is not yet in the loaded room cache. Folded into `readPointer` once
   * the message arrives (see mergeRoomMAMMessages).
   */
  pendingRemoteDisplayedStanzaId?: string
  /** Most recent message for sidebar preview */
  lastMessage?: RoomMessage
  /**
   * Timestamp used for sorting rooms in the sidebar.
   * For non-muted rooms, updates on every new message so the room bubbles up.
   * For muted rooms, only updates when the user explicitly opens the room.
   */
  lastInteractedAt?: Date
}

/**
 * Runtime room data - not persisted, rebuilt on join.
 *
 * This includes occupants, messages, and caches that are populated
 * when joining a room and cleared when leaving.
 *
 * @category MUC
 */
export interface RoomRuntime {
  /** Map of nickname to occupant info */
  occupants: Map<string, RoomOccupant>
  /** Cache of nick→bareJid for users who have left (non-anonymous rooms only) */
  nickToJidCache?: Map<string, string>
  /**
   * Session cache of XEP-0421 occupant-id→bareJid aliases.
   * Unlike nickToJidCache, this remains safe when a nickname is recycled.
   */
  occupantIdToJidCache?: Map<string, string>
  /**
   * Live XEP-0421 occupant-id→nick index.
   * This only contains current occupants and makes stable-identity resolution
   * an O(1) lookup on message render paths.
   */
  occupantIdToNick?: Map<string, string>
  /** Cache of nick→avatar URL for users who have left (preserves avatars across leave/join) */
  nickToAvatarCache?: Map<string, string>
  /**
   * Cache of room-scoped XEP-0421 occupant-id→avatar URL.
   * Hydrated from IndexedDB on join so anonymous occupants keep their avatars
   * across reconnects, nick changes, and application restarts.
   */
  occupantIdToAvatarCache?: Map<string, string>
  /** Affiliated members discovered via XEP-0045 admin query (includes offline members) */
  affiliatedMembers?: RoomMember[]
  /** Our own occupant info (when joined) */
  selfOccupant?: RoomOccupant
}

/**
 * A MUC room (group chat): occupants, bookmark settings and the rest of the
 * room's own state. Not its messages — the resident message window is keyed by
 * room JID in `roomStore.messages`, so a subscriber to occupancy does not
 * re-render when a message lands.
 *
 * @remarks
 * Internally, the store separates entity, metadata, and runtime into different
 * maps for performance optimization. This combined type is provided for
 * convenience and backward compatibility.
 *
 * @category MUC
 */
export interface Room extends RoomEntity, RoomMetadata, RoomRuntime {}

/**
 * Room capabilities discovered via disco#info (XEP-0030/XEP-0045 §6.4).
 *
 * Returned by a pre-join room inspection and reused when
 * joining to avoid a second disco query.
 *
 * @category MUC
 */
export interface RoomFeatures {
  /** Room supports MAM (XEP-0313) message archiving */
  supportsMAM: boolean
  /** Room provides stable occupant identity for reliable reactions */
  supportsReactions: boolean
  /** Room supports XEP-0317 Hats management */
  supportsHats: boolean
  /** Room is non-anonymous (`muc_nonanonymous`): real JIDs visible to all occupants */
  isNonAnonymous: boolean
  omemoEligible?: boolean
  /** Room is deliberately private — members-only or hidden (`muc_membersonly`/`muc_hidden`) */
  isPrivate: boolean
  /** Room is an IRC gateway channel (Biboumi et al.), detected via a conference/irc
   *  disco#info identity. IRC has no reactions/retractions/corrections concept (see #228) */
  isIrcGateway: boolean
  /** Room supports XEP-0425 moderated message retraction, advertised as
   *  `urn:xmpp:message-moderate:1` on the room's own disco#info. */
  supportsModeration: boolean
  /** XEP-0486 hashes; undefined for absent or invalid room info, empty when a valid form omits the field. */
  avatarHashes?: readonly string[]
  /** Display name from the conference identity, if advertised */
  name?: string
}

/** A failed membership check never carries partial recipient data. */
export type OmemoRoomBlockReason =
  | 'not-joined' | 'ineligible' | 'forbidden' | 'unavailable'
  | 'invalid-response' | 'incomplete' | 'not-affiliated' | 'stale'

/** Account-level recipients, including our own account for sibling devices. */
export type OmemoRoomRecipients =
  | { readonly status: 'blocked'; readonly reason: OmemoRoomBlockReason }
  | {
      readonly status: 'ready'
      readonly roomJid: string
      readonly account: string
      readonly jids: readonly string[]
      /** Recheck after asynchronous work and immediately before the stream write. */
      readonly isCurrent: () => boolean
    }

/** One allowed destination. Discovery alone does not record first use as trust. */
export interface OmemoRoomDevice {
  readonly jid: string
  readonly deviceId: number
  readonly version: 'omemo2' | 'legacy'
  readonly trust: 'first-use' | 'tofu' | 'verified'
}

export interface OmemoRoomDeviceIssue {
  /** The same explanation as in the contact's device list for trust-required issues. */
  readonly decisionReason?: IdentityDecisionReason
  readonly jid: string
  readonly deviceId?: number
  readonly code: 'list-unavailable' | 'no-devices' | 'all-refused' | 'trust-required'
    | 'downgrade' | 'unreachable' | 'device-limit' | 'legacy-id-collision' | 'protocol-mismatch'
}

/** A discovery result, never permission to bypass the final trust check at encryption. */
export type OmemoRoomDevices =
  | { readonly status: 'blocked'; readonly reason: OmemoRoomBlockReason | 'disabled' | 'no-identity' | 'no-recipients' }
  | { readonly status: 'blocked'; readonly reason: 'coverage'; readonly issues: readonly OmemoRoomDeviceIssue[] }
  | {
      readonly status: 'ready'
      readonly roomJid: string
      readonly account: string
      readonly devices: readonly OmemoRoomDevice[]
      readonly excluded: readonly Pick<OmemoRoomDevice, 'jid' | 'deviceId'>[]
      readonly isCurrent: () => boolean
    }
