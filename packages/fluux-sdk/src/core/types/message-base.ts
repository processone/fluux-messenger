/**
 * Base message type definitions shared between chat and room messages.
 *
 * @packageDocumentation
 * @module Types/MessageBase
 */

import type { FileAttachment } from './upload'
import type { LinkPreview } from './media'
import type { ReplyInfo, MessageReference } from './chat'
import type { XMPPStanzaError } from '../../utils/xmppError'
import type { MessageRowRef } from './messageRow'

/** Why encrypted content is unavailable in the message or its preview. */
export type DecryptFailureReason =
  | 'key-unavailable' // No usable local key.
  | 'signature-invalid' // Authentication was absent or failed.
  | 'not-addressed' // The OMEMO 2 envelope omitted this device.
  | 'unreadable' // No more specific cause was established for display.

/**
 * A single option within a poll.
 * @category Poll
 */
export interface PollOption {
  /** The numbered emoji for this option (e.g., "1️⃣", "2️⃣") */
  emoji: string
  /** The option text */
  label: string
}

/**
 * Poll voting settings.
 * @category Poll
 */
export interface PollSettings {
  /** Whether voters can select multiple options (default: false = single vote) */
  allowMultiple: boolean
  /** Whether results are hidden until the user has voted (default: false) */
  hideResultsBeforeVote: boolean
}

/**
 * Poll data embedded in a message.
 *
 * When present on a message, indicates this message is a poll.
 * Voting is done via XEP-0444 reactions — each option maps to a numbered emoji.
 *
 * @category Poll
 */
export interface PollData {
  /** The poll title (typically a question) */
  title: string
  /** Optional longer description providing context for the poll */
  description?: string
  /** 2-9 options, each mapped to a numbered emoji */
  options: PollOption[]
  /** Voting settings */
  settings: PollSettings
  /** Optional deadline as ISO 8601 string — voting is blocked after this time */
  deadline?: string
  /** Occupant ID or nick of the poll creator (for MUC rooms) */
  creatorId?: string
}

/**
 * Frozen results published when a poll is closed by its creator.
 * This is embedded in a separate `poll-closed` message, referencing the original poll.
 *
 * @category Poll
 */
export interface PollClosedData {
  /** The poll title (for display without needing the original message) */
  title: string
  /** Optional description (for display without needing the original message) */
  description?: string
  /** The original poll message ID */
  pollMessageId: string
  /** Frozen results: emoji + label → vote count + optional voter nicks */
  results: { emoji: string; label: string; count: number; voters?: string[] }[]
}

/**
 * Base interface for all message types.
 *
 * Contains fields shared between 1:1 chat messages ({@link Message}) and
 * MUC room messages ({@link RoomMessage}). This allows shared utilities
 * to work with both message types using a single interface.
 *
 * @remarks
 * Use the `type` discriminator field to determine the specific message type:
 * - `'chat'` - 1:1 chat message with `conversationId`
 * - `'groupchat'` - MUC room message with `roomJid` and `nick`
 *
 * @example
 * ```typescript
 * function isEditable(message: BaseMessage): boolean {
 *   return message.isOutgoing && !message.isRetracted
 * }
 * ```
 *
 * @category Chat
 */
export interface BaseMessage {
  /** XEP-0297: a structured copy of another message, shown beside the forwarder's own comment. */
  forwarded?: ForwardedCopy
  /** XEP-0372 references, retained for live delivery and archived history. */
  references?: MessageReference[]
  /** Validated local alias retained after room identity confirmation; never a wire reference. */
  localRowRef?: MessageRowRef
  /** Message type discriminator */
  type: 'chat' | 'groupchat'
  /** Client-generated message ID */
  id: string
  /** XEP-0359: Server-assigned unique ID (for MAM deduplication and cross-client references) */
  stanzaId: string | undefined
  ownArchiveId?: string
  ownArchiveBy?: string
  /** XEP-0359: Sender-assigned stable ID (for echo deduplication before server assigns stanzaId) */
  originId: string | undefined
  /** Sender's JID (bare JID for chat, full occupant JID for groupchat) */
  from: string
  /** Message text content */
  body: string
  /** When the message was sent/received */
  timestamp: Date
  /** True if this message was sent by the current user */
  isOutgoing: boolean
  /** XEP-0203: Message was delivered with delay (historical/offline) */
  isDelayed?: boolean
  /** XEP-0393: Sender requested no message styling */
  noStyling?: boolean
  /** XEP-0444: Reactions - emoji to list of reactors (JIDs for chat, nicks for groupchat) */
  reactions?: Record<string, string[]>
  /** XEP-0461: Information about message this replies to */
  replyTo?: ReplyInfo
  /** XEP-0308: Message has been edited/corrected */
  isEdited?: boolean
  /** XEP-0308: Original body before correction */
  originalBody?: string
  /** XEP-0424: Message has been retracted (deleted) */
  isRetracted?: boolean
  /** XEP-0424: When the message was retracted */
  retractedAt?: Date
  /** XEP-0425: Message was retracted by a moderator (not the sender) */
  isModerated?: boolean
  /** XEP-0425: Nick of the moderator who retracted the message */
  moderatedBy?: string
  /** XEP-0425: Reason provided by the moderator for the retraction */
  moderationReason?: string
  /** XEP-0066/XEP-0264: File attachment with optional thumbnail */
  attachment?: FileAttachment
  /** XEP-0422 + OGP: Link preview metadata for URLs in message */
  linkPreview?: LinkPreview
  /**
   * Delivery error received from the server for this message.
   * Set when the server returns a `<message type="error">` stanza,
   * indicating the message could not be delivered to the recipient.
   */
  deliveryError?: XMPPStanzaError
  /**
   * Poll data — when present, this message is a poll.
   * Voting is done via XEP-0444 reactions mapped to option emojis.
   */
  poll?: PollData
  /**
   * Poll closed data — when present, this message announces frozen poll results.
   * Sent by the poll creator when they close the poll.
   */
  pollClosed?: PollClosedData
  /**
   * Timestamp when this poll was closed. Set on the original poll message
   * when a poll-closed announcement referencing it is received.
   * When set, voting is disabled on this poll.
   */
  pollClosedAt?: Date
  /**
   * End-to-end encryption context for this message.
   * - Present on incoming messages that a plugin successfully decrypted;
   *   carries the protocol id and the trust evaluation the plugin returned.
   * - Present on outgoing messages that were encrypted; the host synthesizes
   *   it from the plugin descriptor at send time.
   * - Absent when the message was handled as cleartext.
   *
   * The UI uses this to render per-message indicators (lock icon, trust
   * state, protocol badge).
   */
  securityContext?: MessageSecurityContext
  /**
   * Serialized encrypted stanza element XML for deferred decryption.
   *
   * Present when an E2EE-tagged message could not be decrypted at receive
   * time — either because no plugin was registered yet (race at startup)
   * or because the private key was locked (web passphrase not entered).
   *
   * {@link XMPPClient.retryPendingDecrypts} iterates messages carrying this
   * field, reconstructs a minimal stanza, and re-attempts decryption.  On
   * success the field is cleared and `body` / `securityContext` are updated.
   *
   * Persisted in IndexedDB so deferred decrypt survives page navigations
   * within the same session.
   */
  encryptedPayload?: string
  /** Settled content availability, independent of signature trust. Missing on legacy ciphertext means waiting. Active work is never persisted. */
  contentAvailability?:
    | { state: 'waiting' | 'ready' | 'verification' }
    | { state: 'failed'; reason: DecryptFailureReason }
  /**
   * Set when an incoming message used an end-to-end encryption protocol this
   * client has no plugin for (e.g. OMEMO when only OpenPGP is wired). Unlike
   * {@link encryptedPayload} there is nothing to retry — we will never decrypt
   * it — so the SDK surfaces the sender's XEP-0380 fallback `<body>` verbatim
   * and tags the message with the protocol it couldn't handle, letting the UI
   * show a muted "unsupported method" hint. Mutually exclusive with
   * `encryptedPayload` in practice.
   */
  unsupportedEncryption?: UnsupportedEncryptionInfo
}

/**
 * Identity of an E2EE protocol this client cannot decrypt. `name` is a
 * human-readable label (e.g. "OMEMO"); `namespace` is the XEP-0380 EME
 * namespace (e.g. `eu.siacs.conversations.axolotl`).
 */
export interface UnsupportedEncryptionInfo {
  namespace: string
  name: string
}

/**
 * Per-message E2EE context surfaced to the UI. Mirrors the `SecurityContext`
 * returned by E2EE plugins but is redeclared here to avoid an import cycle
 * between message types and the e2ee module.
 */
export interface MessageSecurityContext {
  /** Plugin identifier, e.g. `openpgp`, `omemo:2`. */
  protocolId: string
  /** Trust evaluation from the plugin. */
  trust: 'verified' | 'introduced' | 'tofu' | 'untrusted' | 'rejected'
  /** Optional display notes (e.g. "subkey 3 days old"). */
  notes?: string[]
  /**
   * Set only when the message could not be shown: why, bucketed for display.
   * `not-addressed` means the OMEMO 2 envelope did not include this device.
   */
  failureReason?: DecryptFailureReason
  /**
   * Fingerprint of the key that signed this message, when the protocol exposes
   * one (OpenPGP). Lets the UI confirm the verified lock against the ACTUAL
   * signing key rather than "some key for this JID was verified once" — a
   * rotated or server-substituted key must not inherit a stale verification.
   */
  fingerprint?: string
  /** The original device identity that authenticated the stored content, if known. */
  authenticatedDevice?: { jid: string; deviceId: string; fingerprint: string }
  /**
   * Local delivery identity, set only after authenticating the ciphertext. Both OMEMO versions set
   * it; the name says legacy because stored rows and their index already use it.
   */
  legacyReplayKey?: string
  /**
   * Bare JIDs, in lower case, of the participants who have a device that encrypts text only.
   * Their reactions and retractions arrive in cleartext, so an unauthenticated one is still accepted.
   */
  cleartextSignalsFrom?: string[]
}

/**
 * A message forwarded on its own (XEP-0297). The author and text are the forwarder's
 * claim, never verified history: the stored copy is not the original signed stanza.
 *
 * @category Chat
 */
export interface ForwardedCopy {
  /** Display name of the claimed original author (a room nickname or bare address). */
  author: string
  /** Address the copy named as its sender, kept so a retry sends the same claim. */
  from?: string
  /** Plain text of the original body, bounded and stripped of control characters. */
  text: string
  /** Original timestamp (ms since epoch) when the copy named one. */
  timestamp?: number
  /**
   * Outgoing only: the copy's source arrived encrypted, in a chat or a room. A retry or an edit of
   * this message is refused unless it is encrypted again; never set on a received copy.
   */
  fromEncrypted?: true
  /** The type of the source message the copy names (`chat` for a private message, `groupchat` for a room one); a retry sends the same. */
  type?: 'chat' | 'groupchat'
  /** The id the original's sender gave it (its origin id or message id), for an exact match in local history. */
  id?: string
  /** The archive id the original has in `stanzaIdBy`'s archive (a room, or the forwarder's own account). */
  stanzaId?: string
  /** The archive that assigned `stanzaId`. */
  stanzaIdBy?: string
  /**
   * The text of the message body that only stands in for the copy (a quote of it), as a
   * XEP-0428 fallback for the copy. A reader that shows the copy hides it; any other reader
   * or a message without a readable copy shows it. UTF-16 offsets in `body`; `text` is the marked
   * text, so a later edit of the body leaves the marker unused.
   */
  fallback?: { begin: number; end: number; text: string }
}
