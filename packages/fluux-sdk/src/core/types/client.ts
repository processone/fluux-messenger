/**
 * XMPP client type definitions including store bindings and events.
 *
 * @packageDocumentation
 * @module Types/Client
 */

import type { Element } from '@xmpp/client'
import type { Message } from './chat'
import type { SDKEvents } from './sdk-events'
import type { PresenceStatus, Contact } from './roster'

// ============================================================================
// Store Bindings (Internal)
// ============================================================================

// The port itself lives in `./storeBindings`, declared in domain terms with no
// dependency on a store. Re-exported here so the historical import path — and
// the `core/types` barrel — keep working unchanged.
export type {
  StoreBindings,
  ConnectionBindings,
  ChatBindings,
  RosterBindings,
  ConsoleBindings,
  EventsBindings,
  RoomBindings,
  AdminBindings,
  BlockingBindings,
} from './storeBindings'

// ============================================================================
// XMPP Client Events
// ============================================================================

/**
 * The shape of the client's lifecycle and raw-stanza signal bus.
 *
 * Anything the SDK emits purely to talk to itself belongs in
 * {@link InternalClientEvents} instead, so the two are not mistaken for each
 * other.
 * @category Internal
 */
export interface XMPPClientEvents {
  /** Raw XMPP stanza received */
  stanza: (stanza: Element) => void
  /** New chat message received */
  message: (message: Message) => void
  /** Contact presence changed */
  presence: (jid: string, presence: PresenceStatus, statusMessage?: string) => void
  /** Roster (contact list) updated */
  roster: (contacts: Contact[]) => void
  /** Client is now online and ready */
  online: () => void
  /** Client disconnected */
  offline: () => void
  /** Stream Management session resumed */
  resumed: () => void
  /** Attempting to reconnect */
  reconnecting: (attempt: number, delayMs: number) => void
  /** Error occurred */
  error: (error: Error) => void
}

/**
 * What the session lifecycle engine decided about a session that came up.
 *
 * - `fresh`: a new session, full setup. `afterResume` is true when the engine
 *   upgraded a resumed stream to full setup because the local cache was
 *   cleared; that `fresh` phase follows the `resumed` phase of the same stream.
 * - `resumed`: the server resumed the stream and replays what was queued.
 *
 * `generation` identifies the session: it grows with every phase, so work
 * started under an older generation can tell it was superseded.
 *
 * @internal
 */
export type SessionPhase =
  | { kind: 'fresh'; generation: number; afterResume: boolean }
  | { kind: 'resumed'; generation: number }

/**
 * Signals a module raises for the client itself, not for consumers.
 *
 * Every one of these exists so a module can report something without reaching
 * into `Profile` directly, or so the session lifecycle can pace a side effect.
 * `XMPPClient` and the SDK's own side effects are the only subscribers. They
 * are deliberately absent from {@link XMPPClientEvents}: `client.on` does not
 * accept them, so they carry no promise to anyone outside the SDK and can
 * change freely.
 *
 * This is not an unfinished migration to the {@link SDKEvents} bus. That bus
 * carries state for the store bindings, and nothing binds these to a store.
 *
 * @internal
 */
export interface InternalClientEvents {
  /** Avatar metadata update received (XEP-0084) - hash is null when avatar removed */
  avatarMetadataUpdate: (jid: string, hash: string | null, ownPresence?: boolean) => void
  /** Contact presence has empty XEP-0153 photo - may use XEP-0084 instead */
  contactMissingXep0153Avatar: (jid: string) => void
  /** Successfully joined a MUC room */
  mucJoined: (roomJid: string, nickname: string, avatarHashes?: readonly string[]) => void
  roomAvatarDiscovered: (roomJid: string, avatarHashes: readonly string[]) => void
  roomAvatarJoining: (roomJid: string) => void
  roomAvatarUpdate: (roomJid: string, photoHash: string | null) => void
  /** MUC occupant avatar hash received (XEP-0398) */
  occupantAvatarUpdate: (roomJid: string, nick: string, hash: string, realJid?: string, occupantId?: string, invalidationJid?: string) => void
  /** Roster (contact list) fully loaded from server */
  rosterLoaded: () => void
  /** A session phase began; see {@link SessionPhase}. Raised by the session lifecycle engine alone. */
  sessionPhase: (phase: SessionPhase) => void
  /** The fresh session of `generation` has its roster and conversation list. */
  freshSessionInputsReady: (generation: number) => void
  /** The server discovery of the session of `generation` settled; capability data may remain unknown. */
  freshSessionDiscoverySettled: (generation: number) => void
  conversationListReady: (conversations: SDKEvents['conversation:list-synced']['conversations'], source?: 'reconnect' | 'readback') => void
}

/**
 * Everything the client's private legacy bus can carry. Modules emit against
 * this while consumers observe domain events through `subscribe` or raw
 * stanzas through `onStanza`.
 *
 * @internal
 */
export type ClientEvents = XMPPClientEvents & InternalClientEvents

/**
 * Options for integrating an external presence state machine.
 *
 * When using XState for presence management (like in React apps with XMPPProvider),
 * provide these getters and setters to integrate the presence machine with XMPP.
 *
 * @category Core
 */
export interface PresenceOptions {
  /** Get current presence status from the state machine */
  getPresenceShow?: () => 'online' | 'away' | 'dnd' | 'offline'
  /** Get current status message */
  getStatusMessage?: () => string | null
  /** Check if currently in auto-away state */
  getIsAutoAway?: () => boolean
  /** Get the state before auto-away was triggered */
  getPreAutoAwayState?: () => 'online' | 'away' | 'dnd' | 'offline' | null
  /** Get the status message before auto-away */
  getPreAutoAwayStatusMessage?: () => string | null
  /** Set presence state (sends event to state machine) */
  setPresenceState?: (show: 'online' | 'away' | 'dnd' | 'offline', message?: string | null) => void
  /** Set auto-away flag */
  setAutoAway?: (isAuto: boolean) => void
  /** Clear pre-auto-away state */
  clearPreAutoAwayState?: () => void
}

/**
 * Privacy options for the XMPP client.
 *
 * These options control privacy-sensitive behaviors that users may want to disable
 * in certain contexts, such as semi-anonymous MUC rooms.
 *
 * @category Core
 */
export interface PrivacyOptions {
  /**
   * Disable automatic avatar fetching for MUC occupants in semi-anonymous rooms.
   *
   * In semi-anonymous MUC rooms, the user's real JID is not exposed. Fetching
   * avatars via the occupant's room JID (room@conf/nick) reveals to the server
   * that you're interested in that user's vCard, which may be a privacy concern.
   *
   * When enabled:
   * - Avatars are still fetched for non-anonymous rooms (where real JIDs are visible)
   * - Avatars are still fetched from roster contacts
   * - Only avatar fetching via room occupant JIDs is disabled
   *
   * @default false
   */
  disableOccupantAvatarsInAnonymousRooms?: boolean
}
