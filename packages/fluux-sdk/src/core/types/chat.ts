/**
 * Chat and messaging type definitions.
 *
 * @packageDocumentation
 * @module Types/Chat
 */

import type { BaseMessage } from './message-base'
import type { ReadPointer } from './readState'
import type { FileAttachment } from './upload'

/**
 * Chat state notification types (XEP-0085).
 *
 * Used to indicate typing status in conversations.
 *
 * @remarks
 * - `active` - User is actively participating
 * - `composing` - User is currently typing
 * - `paused` - User was typing but has stopped
 * - `inactive` - User has not interacted recently
 * - `gone` - User has left the conversation
 *
 * @category Chat
 */
export type ChatStateNotification = 'active' | 'composing' | 'paused' | 'inactive' | 'gone'

/**
 * Reply information for threaded messages (XEP-0461).
 *
 * Contains metadata about which message is being replied to.
 *
 * @category Chat
 */
export interface ReplyInfo {
  /** ID of the message being replied to */
  id: string
  /** JID of the original message author (for MUC context) */
  to?: string
  /** XEP-0428: Fallback text to display when original message is not available */
  fallbackBody?: string
}

/**
 * Mention reference for \@mentions in messages (XEP-0372).
 *
 * Identifies a mention within the message body by character position.
 *
 * @category Chat
 */
export interface MentionReference {
  /** Start index (inclusive, Unicode code points) */
  begin: number
  /** End index (exclusive, Unicode code points) */
  end: number
  /** Reference type (always 'mention' for mentions) */
  type: 'mention'
  /** XMPP URI: 'xmpp:room@conf/nick' for user, 'xmpp:room@conf' for \@all */
  uri: string
}

/** A non-embedded resource reference (XEP-0372). Offsets are optional. */
export interface DataReference {
  type: 'data'
  uri: string
  begin?: number
  end?: number
  /**
   * XEP-0428: the generated quote and link a forward adds for clients that cannot
   * show it. UTF-16 offsets in the body; a reader hides them only when it can show
   * the source itself.
   */
  forwardFallback?: { begin: number; end: number }
}

/** XEP-0372 references accepted by the messaging API. */
export type MessageReference = MentionReference | DataReference

/**
 * What the SDK reads from a message to quote it in a reply.
 *
 * @category Chat
 */
export type QuotedMessage = Pick<
  BaseMessage,
  'type' | 'id' | 'from' | 'body' | 'isOutgoing' | 'stanzaId' | 'securityContext' | 'encryptedPayload' | 'unsupportedEncryption'
>

/**
 * The message an outgoing one replies to (XEP-0461).
 *
 * Distinct from {@link ReplyInfo}, which records a reply that already exists:
 * this is what the SDK needs in order to build one.
 *
 * @category Chat
 */
export type ReplyTarget =
  | {
    /**
     * The message being replied to. For clients that cannot render a reply, the
     * SDK quotes it above the body, under the name its author published, and
     * marks the range per XEP-0428 so that clients that can render the reply
     * strip the quote instead of showing it twice.
     */
    message: QuotedMessage
  }
  | {
    message?: never
    /** Selected room row's archive ID; overrides ID lookup for groupchat replies only. */
    stanzaId?: string
    /** Client ID of the message being replied to, even when `stanzaId` is supplied. */
    id: string
    /** Author of that message, when the reply has to address them (MUC). */
    to?: string
  }

/**
 * Everything optional about a forward.
 *
 * @category Chat
 */
export interface ForwardMessageOptions {
  /** Written above the quoted source. */
  comment?: string
  /** The room message link of the source; a one-to-one message has none. */
  link?: string
  /** The source's file, sent again as a file. */
  attachment?: FileAttachment
}

/**
 * Everything optional about an outgoing message.
 *
 * @category Chat
 */
export interface SendMessageOptions {
  /** Reply to an earlier message (XEP-0461). */
  replyTo?: ReplyTarget
  /** Mention or resource references (XEP-0372); pasted room links are added automatically. */
  references?: MessageReference[]
  /** File to attach (XEP-0066, XEP-0363). */
  attachment?: FileAttachment
  /**
   * Send a structured forwarded copy (XEP-0297) of one message beside the body. Only for a
   * 1:1 chat; a room gets the quoted body alone. No device is asked: a reader that cannot show
   * the copy shows the body, and `fallback` marks the part of it a copy-reader may hide.
   */
  forwarded?: ForwardedCopyInput
}

/** What a forward names about the message it copies. */
export interface ForwardedCopyInput {
  /** Address of the claimed original author, for a room message the occupant address. */
  from: string
  /** Plain text of the original body. */
  text: string
  /** Original timestamp (ms since epoch). */
  timestamp?: number
  /**
   * The source was read from an end-to-end encrypted chat. Such a copy may only leave
   * inside encrypted protection: a send that would go out unencrypted is refused.
   */
  fromEncrypted?: boolean
  /** The source message's type; a copy without one is sent as a room message, as before. */
  type?: 'chat' | 'groupchat'
  /** The original's own id (origin id or message id), so a reader can find it in local history. */
  id?: string
  /** The original's archive id and the archive that assigned it. */
  stanzaId?: string
  stanzaIdBy?: string
  /**
   * The quote and link in the sent body that stand for this copy (UTF-16 offsets in that body).
   * They go out as a XEP-0428 fallback for the copy, so a reader that shows the copy hides them.
   */
  fallback?: { begin: number; end: number }
}

/**
 * A chat message in a 1:1 conversation.
 *
 * Extends {@link BaseMessage} with 1:1 chat specific fields.
 * Use the `type: 'chat'` discriminator to distinguish from {@link RoomMessage}.
 *
 * @category Chat
 */
export interface Message extends Omit<BaseMessage, 'type'> {
  /** Message type discriminator - always 'chat' for 1:1 messages */
  type: 'chat'
  /** Bare JID of the conversation partner */
  conversationId: string
}

/**
 * Stable conversation identity - rarely changes after creation.
 *
 * Entity data is separated from metadata to enable fine-grained subscriptions.
 * Components that only need identity info can subscribe to entities without
 * re-rendering when metadata (unreadCount, lastMessage) changes.
 *
 * @category Chat
 */
export interface ConversationEntity {
  /** Conversation ID (bare JID for 1:1, room JID for MUC) */
  id: string
  /** Display name for the conversation */
  name: string
  /** Conversation type */
  type: 'chat' | 'groupchat'
}

/**
 * Frequently-changing conversation state.
 *
 * Metadata is separated from entity data to enable fine-grained subscriptions.
 * The sidebar can subscribe to metadata without re-rendering when entity
 * data changes, and vice versa.
 *
 * @category Chat
 */
export interface ConversationMetadata {
  /** Number of unread messages */
  unreadCount: number
  /** Most recent message in the conversation */
  lastMessage?: Message
  /**
   * Where the user has read to — the read position, and the only
   * representation of it.
   *
   * Replaced the `lastSeenMessageId` + `lastReadAt` pair, two independently
   * writable fields describing one fact that drifted apart in practice and
   * silently corrupted unread counts (issue #1081). Persisted; only ever
   * advances forward.
   */
  readPointer?: ReadPointer
  /**
   * When this conversation entered our world. NOT a read position — it is the
   * floor that stops history predating the conversation from counting as
   * unread. Written once, at creation.
   */
  historyFloor?: Date
  /**
   * Set while the conversation is archived: an incoming message timestamped
   * after this moment brings it back to the active list. Never earlier than
   * the newest message known when it was archived, so a re-delivered message
   * the user had already seen does not unarchive it.
   */
  archivedAt?: Date
  /**
   * XEP-0490: a remote device reported reading up to this stanza-id, but the
   * message is not yet in the local cache. Folded into `readPointer` once the
   * message arrives (see mergeMAMMessages).
   */
  pendingRemoteDisplayedStanzaId?: string
}

/**
 * A chat conversation (1:1 or group).
 *
 * Represents a conversation entry in the inbox/conversation list.
 * This is the combined type that includes both entity and metadata fields.
 *
 * @remarks
 * Internally, the store separates entity and metadata into different maps
 * for performance optimization. This combined type is provided for convenience
 * and backward compatibility.
 *
 * @category Chat
 */
export interface Conversation extends ConversationEntity, ConversationMetadata {}

/**
 * A chat reference string or the identity of a selected message.
 *
 * Pass the held {@link Message} when a sender can reuse a client ID. The object
 * form preserves its archive/origin discriminators through local lookups and
 * updates; it does not change the operation's outgoing wire-reference policy.
 * String callers retain the operation's existing reference-resolution policy.
 *
 * @category Chat
 */
export type ChatMessageTarget = string | Pick<Message, 'id' | 'stanzaId' | 'originId'>
