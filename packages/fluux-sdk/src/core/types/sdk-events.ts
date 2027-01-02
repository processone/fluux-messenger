import type { ConnectionErrorKind } from '../modules/transportErrors'
import type { ChatMessageTarget } from './chat'
import type { DiscoveryFailure } from './connection'
import type { MessageActor } from '../../utils/messageIdentity'
/**
 * Comprehensive SDK event types for event-based decoupling.
 *
 * These events are emitted by XMPPClient modules and can be subscribed to
 * for store updates (React-SDK) or custom handling (bots, other frameworks).
 *
 * @packageDocumentation
 * @module Types/SDKEvents
 */

import type { Element } from '@xmpp/client'
import type { NotifyLevel } from '../notifyLevel'
import type { Message, Conversation } from './chat'
import type { StoredMessage, StoredRoomMessage } from './message-internal'
import type { Contact, PresenceShow, ProfileDetails } from './roster'
import type { Room, RoomOccupant, RoomMember, OmemoRoomBlockReason, RoomMessage, RoomMessageTarget, RoomAffiliation, RoomRole } from './room'
import type { RoomJoinReason } from '../errors'
import type { ServerInfo } from './discovery'
import type { SavedMessage } from './saved'
import type { HttpUploadService } from './upload'
import type { WebPushService, WebPushStatus } from './webpush'
import type { PushStatus } from './push'
import type { AdminCommand, AdminSession, ServerStats } from './admin'
import type { PageInfo } from './pagination'
import type { HistoryQueryDirection } from './pagination'
import type { SystemNotificationType, RoomVoiceRequest, VoiceRequestStatus } from './events'
import type { XMPPErrorType, XMPPStanzaError } from '../../utils/xmppError'

// ============================================================================
// Connection Events
// ============================================================================

export interface ConnectionEvents {
  /** Connection status changed */
  'connection:status': {
    status: 'connecting' | 'online' | 'offline' | 'error' | 'reconnecting'
    error?: string
    errorKind?: ConnectionErrorKind
    discoveryFailure?: DiscoveryFailure | null
  }

  /** The session has resumed or must run fresh discovery and setup. */
  'connection:session': { kind: 'fresh' | 'resumed' }

  /** Successfully authenticated */
  'connection:authenticated': {
    jid: string
    /** Verified SASL credentials; null if SASL was skipped or its credential method is unknown. */
    authentication?: { method: 'fast-token' | 'password'; mechanism: string } | null
  }

  /** Reconnection attempt */
  'connection:reconnecting': {
    attempt: number
    delayMs: number
  }

  /** Server info discovered */
  'connection:server-info': {
    info: ServerInfo | null
  }

  /** HTTP upload service discovered */
  'connection:http-upload-service': {
    service: HttpUploadService | null
  }

  /** MAM fulltext search capability discovered */
  'connection:history-search': {
    supported: boolean
  }

  /** Own avatar changed */
  'connection:own-avatar': {
    avatar: string | null
    hash?: string | null
  }

  /** Own nickname changed */
  'connection:own-nickname': {
    nickname: string | null
  }

  /** The descriptive fields of our own profile changed */
  'connection:own-profile': {
    details: ProfileDetails | null
  }

  /** Own resource presence updated */
  'connection:own-resource': {
    resource: string
    show: PresenceShow | null
    priority: number
    status?: string
    lastInteraction?: Date
    client?: string
  }

  /** Own resource went offline */
  'connection:own-resource-offline': {
    resource: string
  }

  /** Web Push services discovered from server */
  'connection:webpush-services': {
    services: WebPushService[]
  }

  /** Web Push registration status changed */
  'connection:webpush-status': {
    status: WebPushStatus
  }

  /** Push through an app server (XEP-0357) status changed */
  'connection:push-status': {
    status: PushStatus
    /** A current disco result lacked XEP-0357, rather than discovery failing. */
    confirmedUnsupported?: true
  }
}

// ============================================================================
// Chat Events (1:1 Messaging)
// ============================================================================

export interface ChatEvents {
  /** New message received or sent */
  'chat:message': {
    message: Message
    isLiveArrival: boolean
    /**
     * The delayed message arrived during a resumed stream's replay and only the
     * account's own server stamped its delay, as servers do when they resend
     * unacknowledged messages, so the client may already hold a copy of it.
     */
    resentAfterResume?: boolean
  }

  /** New conversation created */
  'chat:conversation': {
    conversation: Conversation
  }

  /** Conversation name updated */
  'chat:conversation-name': {
    conversationId: string
    name: string
  }

  /** Typing indicator changed */
  'chat:typing': {
    conversationId: string
    jid: string
    isTyping: boolean
  }

  /** Reactions updated on a message */
  'chat:reactions': {
    conversationId: string
    messageId: string
    target?: Exclude<ChatMessageTarget, string>
    reactorJid: string
    emojis: string[]
    /** Encryption did not prove who reacted; an encrypted message ignores such a reaction (see `refusesUnauthenticatedSignal`). */
    unauthenticated?: true
    /** true = live delivery or own-echo; false = MAM history replay */
    isLive: boolean
    /** When the reaction was sent (from XEP-0203 delay tag if present) */
    timestamp?: Date
  }

  /** Message updated (correction, retraction, link preview) */
  'chat:message-updated': {
    conversationId: string
    messageId: string
    target?: Exclude<ChatMessageTarget, string>
    // Partial<StoredMessage>, not Partial<Message>: a correction update carries
    // internal impl-state (correctionStanzaIds) alongside the public fields.
    correctionActor?: MessageActor
    onCorrectionMissing?: (reason?: 'refused') => void
    onCorrectionResolved?: (message: StoredMessage, isCurrent: () => boolean) => void
    /** Encryption did not prove who sent this link preview; an encrypted message ignores it. */
    unauthenticated?: true
    updates: Partial<StoredMessage>
  }

  /**
   * XEP-0424: a retraction arrived for a message that is not in the resident
   * window (backgrounded conversation, or older than the loaded slice). The
   * store records it and replays it once the target loads — dropping it would
   * lose the tombstone, and letting the stanza through would surface its
   * XEP-0428 fallback body as a message.
   */
  'chat:retraction-pending': {
    conversationId: string
    /** The `<retract id="…">` reference — any id tier of the target. */
    targetId: string
    /** Bare JID the retraction came from; must match the target's author. */
    actorJid: string
    /** Encryption did not prove who retracted; an encrypted target stays as it is. */
    unauthenticated?: true
  }

  /** XEP-0424: room twin of `chat:retraction-pending`. */
  'room:retraction-pending': {
    roomJid: string
    targetId: string
    /** Full room JID (room@service/nick) the retraction came from. */
    actorJid: string
    /** XEP-0421 occupant-id, when the sender advertises one — the stable author identity. */
    actorOccupantId?: string
    /** The retraction came as a whisper (XEP-0045 §7.5), so it names one of the author's whispers. */
    isPrivate?: true
  }

  /** XEP-0490: a device synced its last-displayed (read) position for a conversation (1:1 or room) */
  'read:displayed-synced': {
    /** Conversation bare JID (1:1 contact or MUC room). */
    conversationId: string
    /** XEP-0359 stanza-id of the last displayed message on the publishing device. */
    stanzaId: string
  }

  /**
   * Fluux private PEP: another device of the same account published an
   * updated conversation list (archive/unarchive/add). Carries the full
   * list; consumers reconcile local archive state against it.
   */
  'conversation:list-synced': {
    conversations: Array<{ jid: string; archived: boolean }>
  }

  /**
   * Fluux private PEP: another device of the same account saved, rewrote or
   * removed saved messages. Carries only what the notification named.
   */
  'saved:synced': {
    upserts: SavedMessage[]
    removedIds: string[]
  }

  /**
   * Fluux private PEP: another device of the same account published its
   * pinned conversations. Carries the whole ordered list.
   */
  'pinned:synced': {
    pins: Array<{ jid: string; kind: 'chat' | 'room' }>
  }

  /** Message delivery error received from server */
  'chat:message-error': {
    conversationId: string
    messageId: string
    error: XMPPStanzaError
  }

  /**
   * A sent message the server can no longer confirm. The handler records it as
   * not delivered and calls `onSettled`: with false, it is reported again later.
   */
  'chat:message-unconfirmed': {
    conversationId: string
    messageId: string
    onSettled: (settled: boolean) => void
  }

  /** Animation triggered (easter egg) */
  'chat:animation': {
    conversationId: string
    animation: string
    senderJid: string
  }

  /** MAM loading state changed */
  'chat:history-loading': {
    requestId?: string
    conversationId: string
    isLoading: boolean
  }

  /** MAM error occurred */
  'chat:history-error': {
    requestId?: string
    conversationId: string
    error: string | null
  }

  /** MAM messages loaded */
  'chat:history-messages': {
    conversationId: string
    messages: Message[]
    page: PageInfo
    complete: boolean
    direction: HistoryQueryDirection
    /** When true, leave the gap marker untouched (bounded windowed context queries). */
    preserveGapMarker?: boolean
    /** The query was a `before:''` fetch-latest (seam formation candidate). */
    isFetchLatest?: boolean
    /** The `before` cursor the query started from ('' = fetch-latest) — anchors
     *  the persisted coverage-record extension (mamCoverage.ts). */
    initialBefore?: string
    /** page.last of the FIRST page of a backward walk (newest covered entry) —
     *  the coverage record's `topId`. */
    fetchLatestTopId?: string
    /** The walk contained the existing coverage record's top entry (id-exact
     *  contiguity proof). */
    sawCoverageTop?: boolean
    /** The walk carried corrections/retractions/reactions/fastenings — their
     *  cache effects are fire-and-forget, so coverage must not certify over
     *  them. */
    walkCarriedModifications?: boolean
    /** FORWARD only: the `after` cursor the catch-up resumed from. With
     *  `complete`, it anchors the coverage bottom (mamCoverage.ts). */
    initialAfter?: string
    /** FORWARD only: the oldest persistable archive id carried by the whole walk. */
    walkOldestId?: string
    /** FORWARD only: epoch ms the walk started from; its pages heal the gaps at
     *  or above it. Absent for walks that are no evidence about gaps. */
    walkOriginTs?: number
    /** FORWARD only: the walk may close gaps but not open one. */
    healGapsOnly?: boolean
    /** Gaps update as usual from the held edge named here; the coverage record stays as it was. */
    keepCoverage?: { seamFloorTs: number; seamFloorId?: string }
    /** Store every fetched row again after a failed earlier write of the same rows. */
    resaveFetched?: boolean
  }

  /**
   * The id-exact catch-up anchor (`after:` cursor) was purged from the
   * archive (item-not-found) and the query degraded to a fetch-latest.
   * Bindings strip the matching `startId` from the persisted GapInterval so
   * the next resume — including "Load missing messages" — uses the timestamp
   * fallback and progresses, instead of re-degrading on the purged id forever.
   */
  'chat:history-anchor-purged': {
    conversationId: string
    /** The purged archive id the query was anchored on. */
    after: string
  }

  /**
   * A coverage-seeded `before:` anchor (CoverageRecord.bottomId) was purged
   * from the archive (item-not-found) and the query degraded to a
   * fetch-latest. Bindings drop the matching coverage record so later
   * resumes don't re-anchor on the dead id forever.
   */
  'chat:history-coverage-purged': {
    conversationId: string
    /** The purged archive id the query was anchored on. */
    before: string
  }

  /**
   * Plugin-driven upgrade of a previously-delivered message's security
   * context. Emitted after an E2EE plugin re-evaluates a buffered
   * message — typically when the sender's public key arrived moments
   * after the message was surfaced as `untrusted`. The SDK binding
   * patches `message.securityContext` so the lock icon re-renders.
   */
  'message:security-updated': {
    conversationId: string
    messageId: string
    securityContext: import('./message-base').MessageSecurityContext
    body?: string
  }

  /**
   * Fired after the account's E2EE manager is created or rebuilt and its
   * callbacks are wired. Hosts can register plugins from this signal;
   * connection status may already be online while SASL is still completing.
   * Consumers subscribing later must also check the client's current manager.
   */
  'e2ee:manager-ready': { accountJid: string }

  /**
   * Fired when an E2EE plugin is successfully registered on the manager.
   * Used by background sync to trigger deferred decryption of messages
   * that arrived before the plugin was available.
   */
  'e2ee:plugin-registered': { pluginId: string }

  /**
   * Fired when the E2EE private key is unlocked (e.g. web passphrase
   * entered). Triggers deferred decryption of messages that failed because
   * the key was locked at receive time.
   */
  'e2ee:key-unlocked': undefined
}

// ============================================================================
// Room Events (MUC)
// ============================================================================

export interface RoomEvents {
  /**
   * An encrypted room message was left unsent or unconfirmed by an interrupted
   * connection. It is never resent as it was: a retry needs fresh room membership
   * and encryption. `body` is its text, for the person to send again; it is absent
   * when this session did not write the message.
   */
  'room:omemo-retry-required': { roomJid: string; id: string; body?: string }

  /** Room added or updated from bookmarks */
  'room:added': {
    room: Room
  }

  /** Room properties updated */
  'room:updated': {
    roomJid: string
    updates: Partial<Room>
  }

  /** Room removed */
  'room:removed': {
    roomJid: string
  }

  /** Room join status changed */
  'room:joined': {
    roomJid: string
    joined: boolean
  }

  /** Occupant joined room */
  'room:occupant-joined': {
    roomJid: string
    occupant: RoomOccupant
  }

  /** Batch of occupants joined (initial presence flood) */
  'room:occupants-batch': {
    roomJid: string
    occupants: RoomOccupant[]
  }

  /** Occupant left room */
  'room:occupant-left': {
    roomJid: string
    nick: string
  }

  /** Occupant avatar updated (XEP-0398) */
  'room:occupant-avatar': {
    roomJid: string
    /** Present for a live occupant; omitted when restoring an offline occupant-id binding. */
    nick?: string
    /** XEP-0421 identity, scoped to roomJid. */
    occupantId?: string
    avatar: string | null
    avatarHash: string | null
  }

  /** Self occupant set (own presence in room) */
  'room:self-occupant': {
    roomJid: string
    occupant: RoomOccupant
  }

  /** Room message received */
  'room:message': {
    roomJid: string
    message: RoomMessage
    isLiveArrival: boolean
    incrementUnread?: boolean
    incrementMentions?: boolean
    /**
     * The message is delayed but is a live message this client missed, not the
     * room's join-time history, so it counts unread. Set when it arrived during
     * a resumed stream's replay and only the account's own server stamped its
     * delay, as servers do when they resend unacknowledged messages.
     */
    treatDelayedAsNew?: boolean
  }

  /**
   * Private message ("whisper") received or sent in a room (XEP-0045 §7.5).
   * Separate from `room:message` so the UI can badge it as private. The carried
   * message has `isPrivate: true` and `whisperWith` set to the counterpart nick.
   */
  'room:whisper': {
    roomJid: string
    message: RoomMessage
    incrementUnread?: boolean
    incrementMentions?: boolean
  }

  /** Room message updated */
  'room:message-updated': {
    roomJid: string
    messageId: string
    /**
     * The row the update applies to, as the sender resolved it; the store then updates that row
     * instead of resolving messageId. For our own correction it is the whole original row; for a
     * reaction or deletion, the selected row (see {@link RoomMessageTarget}).
     */
    target?: RoomMessage | Exclude<RoomMessageTarget, string>
    correctionActor?: MessageActor
    onCorrectionMissing?: (reason?: 'refused') => void
    onCorrectionResolved?: (message: StoredRoomMessage, isCurrent: () => boolean) => void
    updates: Partial<StoredRoomMessage>
  }

  /** Reactions updated on room message */
  'room:reactions': {
    roomJid: string
    messageId: string
    /** The selected row the reactions apply to; see {@link RoomMessageTarget}. */
    target?: Exclude<RoomMessageTarget, string>
    /** The reaction came as a whisper from this counterpart, so it names a whisper shared with them. */
    whisper?: { whisperWith: string; whisperWithOccupantId?: string }
    reactorNick: string
    emojis: string[]
    /** true = live delivery or own-echo; false = MAM history replay */
    isLive: boolean
    /** When the reaction was sent (from XEP-0203 delay tag if present) */
    timestamp?: Date
  }

  /**
   * Local poll vote reactions successfully sent, including vote removal.
   * This acknowledges the local send, not server delivery. Store bindings use
   * the resulting reactions to persist poll banner acknowledgement.
   */
  'room:poll-vote': {
    roomJid: string
    messageId: string
    emojis: string[]
  }

  /** Room subject changed */
  'room:subject': {
    roomJid: string
    subject: string
  }

  /** Typing indicator in room */
  'room:typing': {
    roomJid: string
    nick: string
    isTyping: boolean
  }

  /** Bookmark set/updated */
  'room:bookmark': {
    roomJid: string
    bookmark: {
      name: string
      /** The nickname to join with: the bookmark's, or the account's default nickname when it has none. */
      nick: string
      /** The `<nick>` the bookmark stores, `undefined` when it has none; see {@link Room.bookmarkNick} */
      bookmarkNick: string | undefined
      autojoin?: boolean
      password?: string
      notifyLevel?: NotifyLevel
      /** Serialized `<extensions>` children Fluux does not own; see {@link Room.bookmarkExtensions} */
      extensions?: string[]
    }
  }

  /** Bookmark removed */
  'room:bookmark-removed': {
    roomJid: string
  }

  /** Room animation triggered */
  'room:animation': {
    roomJid: string
    animation: string
    senderNick: string
  }

  /** Room MAM loading state */
  'room:history-loading': {
    requestId?: string
    roomJid: string
    isLoading: boolean
  }

  /** Room MAM error */
  'room:history-error': {
    requestId?: string
    roomJid: string
    error: string | null
  }

  /** MUC invitation rejected by server (e.g., forbidden in members-only room) */
  'room:invite-error': {
    roomJid: string
    /** Human-readable error message (prefers server text, falls back to formatted condition) */
    error: string
    /** RFC 6120 error condition (e.g. 'forbidden', 'not-allowed') */
    condition: string
    /** RFC 6120 error type category (cancel, auth, modify, wait, continue) */
    errorType: XMPPErrorType
  }

  /**
   * An automatic rejoin failed.
   *
   * Emitted only for joins the user did not ask for and is not waiting on:
   * reconnecting to a bookmarked room. A join started from the interface
   * reports through the rejected {@link MUC.joinResult} promise instead, so
   * consuming both would report the same failure twice.
   */
  'room:autojoin-error': {
    roomJid: string
    /** What the caller can act on, already resolved from the wire condition */
    reason: RoomJoinReason
    /** Human-readable error message (prefers server text, falls back to the condition) */
    error: string
    /** RFC 6120 error condition, or the synthetic 'timeout' (e.g. 'conflict', 'forbidden') */
    condition: string
    /** RFC 6120 error type category, when the server supplied one */
    errorType?: XMPPErrorType
  }

  /** Room MAM messages loaded */
  'room:history-messages': {
    /** The whole positive-sized, unbounded fetch-latest was empty before filtering. */
    emptyRoomArchive?: boolean
    roomJid: string
    messages: RoomMessage[]
    page: PageInfo
    complete: boolean
    direction: HistoryQueryDirection
    /** When true, leave the recorded gaps untouched (windowed context queries). */
    preserveGapMarker?: boolean
    /** The query was a `before:''` fetch-latest (seam formation candidate). */
    isFetchLatest?: boolean
    /** The `before` cursor the query started from ('' = fetch-latest) — anchors
     *  the persisted coverage-record extension (mamCoverage.ts). */
    initialBefore?: string
    /** page.last of the FIRST page of a backward walk (newest covered entry) —
     *  the coverage record's `topId`. */
    fetchLatestTopId?: string
    /** The walk contained the existing coverage record's top entry (id-exact
     *  contiguity proof). */
    sawCoverageTop?: boolean
    /** The walk carried corrections/retractions/reactions/fastenings — their
     *  cache effects are fire-and-forget, so coverage must not certify over
     *  them. */
    walkCarriedModifications?: boolean
    /** FORWARD only: the `after` cursor the catch-up resumed from. With
     *  `complete`, it anchors the coverage bottom (mamCoverage.ts). */
    initialAfter?: string
    /** FORWARD only: the oldest persistable archive id carried by the whole walk. */
    walkOldestId?: string
    /** FORWARD only: epoch ms the walk started from; its pages heal the gaps at
     *  or above it. Absent for walks that are no evidence about gaps. */
    walkOriginTs?: number
    /** FORWARD only: the walk may close gaps but not open one. */
    healGapsOnly?: boolean
    /** Gaps update as usual from the held edge named here; the coverage record stays as it was. */
    keepCoverage?: { seamFloorTs: number; seamFloorId?: string }
    /** Store every fetched row again after a failed earlier write of the same rows. */
    resaveFetched?: boolean
  }

  /**
   * Room twin of `chat:mam-anchor-purged`: the id-exact catch-up anchor was
   * purged from the room archive (item-not-found) and the query degraded to
   * a fetch-latest. Bindings strip the matching `startId` from the persisted
   * GapInterval so the timestamp fallback can progress.
   */
  'room:history-anchor-purged': {
    roomJid: string
    /** The purged archive id the query was anchored on. */
    after: string
  }

  /** Room twin of `chat:mam-coverage-purged`. */
  'room:history-coverage-purged': {
    roomJid: string
    /** The purged archive id the query was anchored on. */
    before: string
  }

  /** Membership resolution only. Device coverage is checked separately. */
  'room:omemo-recipients': { roomJid: string } & (
    | { status: 'pending' }
    | { status: 'ready'; count: number }
    | { status: 'blocked'; reason: OmemoRoomBlockReason }
  )

  /** Room member affiliations discovered (XEP-0045 admin query) */
  'room:members': {
    roomJid: string
    members: RoomMember[]
  }

  /** Room affiliation changed for a user (XEP-0045 admin set) */
  'room:affiliation-changed': {
    roomJid: string
    userJid: string
    affiliation: RoomAffiliation
  }

  /** Room role changed for an occupant (XEP-0045 admin set) */
  'room:role-changed': {
    roomJid: string
    nick: string
    role: RoomRole
  }
}

// ============================================================================
// Roster Events
// ============================================================================

export interface ContactsEvents {
  /** Full roster loaded */
  'contacts:loaded': {
    contacts: Contact[]
  }

  /** Contact added or updated */
  'contacts:contact': {
    contact: Contact
  }

  /** Contact properties updated */
  'contacts:contact-updated': {
    jid: string
    updates: Partial<Contact>
  }

  /** Contact removed */
  'contacts:contact-removed': {
    jid: string
  }

  /** Contact presence updated */
  'contacts:presence': {
    fullJid: string
    show: PresenceShow | null
    priority: number
    statusMessage?: string
    lastInteraction?: Date
    client?: string
  }

  /** Contact went offline */
  'contacts:presence-offline': {
    fullJid: string
  }

  /** Presence error for contact */
  'contacts:presence-error': {
    jid: string
    error: string
  }

  /** Contact avatar updated */
  'contacts:avatar': {
    jid: string
    avatar: string | null
    avatarHash?: string
  }
}

// ============================================================================
// Events Store Events (Notifications)
// ============================================================================

export interface NotificationEvents {
  /** Subscription request received */
  'events:subscription-request': {
    from: string
  }

  /** Subscription request handled */
  'events:subscription-request-removed': {
    from: string
  }

  /** Message from non-contact (stranger) */
  'events:stranger-message': {
    from: string
    body: string
  }

  /** Stranger messages cleared */
  'events:stranger-messages-removed': {
    from: string
  }

  /** Service-generated voice approval form. */
  'events:voice-request': RoomVoiceRequest
  /** Local dismissal of a pending approval form. */
  'events:voice-request-removed': { roomJid: string; id: string }
  /** Submission status or a correlated server error. */
  'events:voice-request-status': { roomJid: string } & VoiceRequestStatus
  /** Voice requests are session-scoped. */
  'events:voice-requests-cleared': Record<string, never>

  /** MUC invitation received */
  'events:room-invitation': {
    roomJid: string
    from: string
    reason?: string
    password?: string
    isDirect?: boolean
    isQuickChat?: boolean
  }

  /** MUC invitation handled */
  'events:room-invitation-removed': {
    roomJid: string
  }

  /** System notification */
  'events:system-notification': {
    type: SystemNotificationType
    title: string
    message: string
  }
}

// ============================================================================
// Blocking Events
// ============================================================================

export interface BlockingEvents {
  /** Full blocklist loaded */
  'blocking:list': {
    jids: string[]
  }

  /** JIDs added to blocklist */
  'blocking:added': {
    jids: string[]
  }

  /** JIDs removed from blocklist */
  'blocking:removed': {
    jids: string[]
  }

  /** Blocklist cleared */
  'blocking:cleared': Record<string, never>
}

// ============================================================================
// Admin Events
// ============================================================================

export interface AdminEvents {
  /** Admin status changed */
  'admin:is-admin': {
    isAdmin: boolean
  }

  /** Admin commands discovered */
  'admin:commands': {
    commands: AdminCommand[]
  }

  /** Admin session changed */
  'admin:session': {
    session: AdminSession | null
  }

  /** Discovering admin commands */
  'admin:discovering': {
    isDiscovering: boolean
  }

  /** Executing admin command */
  'admin:executing': {
    isExecuting: boolean
  }

  /** Server vital-signs snapshot updated */
  'admin:server-stats': {
    stats: ServerStats
  }

  /** Virtual hosts discovered */
  'admin:vhosts': {
    vhosts: string[]
  }

  /** Selected virtual host changed */
  'admin:selected-vhost': {
    vhost: string
  }

  /** MUC service discovered */
  'admin:room-service': {
    mucServiceJid: string
  }
}

// ============================================================================
// Console/Debug Events
// ============================================================================

export interface ConsoleEvents {
  /** Debug event logged */
  'console:event': {
    message: string
    category?: 'connection' | 'error' | 'sm' | 'presence'
  }

  /** Raw packet logged */
  'console:packet': {
    direction: 'incoming' | 'outgoing'
    xml: string
  }
}

// ============================================================================
// Storage Events
// ============================================================================

export interface StorageEvents {
  /**
   * A newer version of the client, typically open in another tab, upgraded a
   * local cache database. This client released its connection so the upgrade
   * could run, and keeps working without that cache until it reloads.
   *
   * Emitted once per database. Deleting a database (clearing local data) does
   * not emit it.
   */
  'storage:outdated': {
    /** The IndexedDB database the newer client upgraded. */
    database: string
  }
}

// ============================================================================
// Raw Stanza Events (for advanced usage)
// ============================================================================

export interface StanzaEvents {
  /** Raw XMPP stanza received */
  'stanza': {
    stanza: Element
  }
}

// ============================================================================
// Combined SDK Events
// ============================================================================

/**
 * All SDK events combined.
 *
 * This interface defines all events that can be emitted by the SDK.
 * Use with `client.on(event, handler)` to subscribe.
 *
 * @example
 * ```typescript
 * // Bot listening to messages
 * client.subscribe('chat:message', ({ message }) => {
 *   console.log(`${message.from}: ${message.body}`)
 * })
 *
 * // React-SDK wiring events to stores
 * client.subscribe('chat:message', ({ message }) => {
 *   chatStore.getState().addMessage(message)
 * })
 * ```
 */
/** Events emitted by {@link DemoClient} for app-level extensibility. */
export interface DemoEvents {
  /**
   * Generic custom event for demo-mode features like tutorial tooltips
   * and upload progress simulation. Apps subscribe to this event and
   * dispatch based on the `type` discriminator.
   */
  'demo:custom': { type: string; [key: string]: unknown }
}

export interface SDKEvents
  extends ConnectionEvents,
    ChatEvents,
    RoomEvents,
    ContactsEvents,
    NotificationEvents,
    BlockingEvents,
    AdminEvents,
    ConsoleEvents,
    StorageEvents,
    StanzaEvents,
    DemoEvents {}

/**
 * Helper type to get event payload by event name.
 */
export type SDKEventPayload<K extends keyof SDKEvents> = SDKEvents[K]

/**
 * Helper type for event handler function.
 */
export type SDKEventHandler<K extends keyof SDKEvents> = (payload: SDKEvents[K]) => void
