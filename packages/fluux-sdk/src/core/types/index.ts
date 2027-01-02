/**
 * Core type definitions for the Fluux SDK.
 *
 * This module re-exports all public types and interfaces used throughout the SDK,
 * organized by domain for better maintainability.
 *
 * @packageDocumentation
 * @module Types
 */

// The SDK's library-independent element shape (see ./stanza)
export type { XMLElementData } from './stanza'

// Connection types
export type { ConnectionStatus, ConnectionMethod, ConnectOptions, SmResumptionState, DiscoveryFailure, SystemState, ClientState } from './connection'

// Base message type (shared between chat and room messages)
export type { BaseMessage, ForwardedCopy, MessageSecurityContext, UnsupportedEncryptionInfo, PollData, PollOption, PollSettings, PollClosedData } from './message-base'

// Chat types
export type {
  ChatStateNotification,
  ReplyInfo,
  ForwardMessageOptions,
  ForwardedCopyInput,
  MentionReference,
  DataReference,
  MessageReference,
  Message,
  ChatMessageTarget,
  ConversationEntity,
  ConversationMetadata,
  Conversation,
} from './chat'
export type { ReplyTarget, QuotedMessage, SendMessageOptions } from './outgoing'

// Roster types
export type {
  PresenceStatus,
  PresenceShow,
  ResourcePresence,
  Contact,
  ProfileDetails,
} from './roster'

// Room/MUC types
export type {
  RoomAffiliation,
  RoomRole,
  Hat,
  RoomOccupant,
  RoomMember,
  OmemoRoomRecipients,
  OmemoRoomDevice,
  OmemoRoomDeviceIssue,
  OmemoRoomDevices,
  OmemoRoomBlockReason,
  RoomMessage,
  RoomMessageTarget,
  RoomSystemEvent,
  RoomEntity,
  RoomMetadata,
  RoomRuntime,
  Room,
  RoomFeatures,
} from './room'

// Event types
export type {
  SubscriptionRequest,
  StrangerMessage,
  RoomInvitation,
  RoomVoiceRequest,
  VoiceRequestStatus,
  SystemNotificationType,
  SystemNotification,
} from './events'

// Console types
export type {
  ConsoleEntryType,
  XmppPacket,
} from './console'

// Discovery types
export type {
  ServerIdentity,
  ServerInfo,
} from './discovery'

// Push types (XEP-0357)
export type {
  PushDeviceRegistrationRequest,
  PushDeviceUnregistrationRequest,
  PushAppServerRegistration,
  PushStatus,
} from './push'

// Web Push types
export type {
  WebPushService,
  WebPushRegistration,
  WebPushStatus,
} from './webpush'

// Upload/attachment types
export type {
  HttpUploadService,
  UploadSlot,
  ThumbnailInfo,
  OobInfo,
  FileAttachment,
  FileEncryption,
} from './upload'

// Media types
export type { LinkPreview } from './media'

// Pagination types
export type {
  PageRequest,
  PageInfo,
  HistoryQueryOptions,
  HistoryResult,
  HistoryQueryState,
  HistoryQueryDirection,
  CoverageRecord,
  GapInterval,
  MergeArchiveExtras,
  RoomHistoryQueryOptions,
  RoomHistoryResult,
  HistorySearchOptions,
  RoomHistorySearchOptions,
  HistoryPagingSearchOptions,
} from './pagination'

// Archive preference types (XEP-0313)
export type { ArchivingDefault, ArchivingPreferences } from './archive'

// Read-state types (cache order and read pointer)
export type {
  CacheOrderKey,
  ExactPosition,
  FloorPosition,
  PointerOrder,
  PointerIdentity,
  ReadPointer,
} from './readState'

// Admin types
export type {
  AdminCommandCategory,
  AdminCommand,
  DataFormFieldType,
  DataFormFieldOption,
  DataFormField,
  DataFormType,
  DataForm,
  AdminSessionStatus,
  AdminNoteType,
  AdminNote,
  AdminSession,
  AdminUser,
  AdminRoom,
  EntityListState,
  AdminCategory,
  ServerStats,
  LastActivityResult,
  LastActivityEntry,
} from './admin'

// Client types.
//
// Construction options are exported beside XMPPClient rather than from this
// barrel of shared domain values.
export type {
  StoreBindings,
  XMPPClientEvents,
  InternalClientEvents,
  SessionPhase,
  ClientEvents,
  PresenceOptions,
  PrivacyOptions,
} from './client'

// The store-binding port, declared in domain terms (see `./storeBindings`).
export type {
  ConnectionBindings,
  ChatBindings,
  RosterBindings,
  ConsoleBindings,
  EventsBindings,
  RoomBindings,
  AdminBindings,
  BlockingBindings,
} from './storeBindings'

// Storage types
export type {
  JoinedRoomInfo,
  SessionState,
  StoredCredentials,
  StorageAdapter,
} from './storage'

// Proxy types
export type {
  ConnectionSecurity,
  TlsAlgorithm,
  ProxyTlsSnapshot,
  ProxyStartResult,
  ProxyAdapter,
} from './proxy'

// SDK Events (for event-based decoupling)
export type {
  SDKEvents,
  SDKEventPayload,
  SDKEventHandler,
  ConnectionEvents,
  ChatEvents,
  RoomEvents,
  ContactsEvents,
  NotificationEvents,
  BlockingEvents,
  AdminEvents,
  ConsoleEvents,
  StorageEvents,
  StanzaEvents,
} from './sdk-events'

// ----- Discriminated Union Types -----

import type { Message } from './chat'
import type { RoomMessage } from './room'

/**
 * Union type for any message (1:1 chat or MUC room).
 *
 * Use the `type` discriminator to narrow:
 * - `'chat'` - {@link Message} (1:1 conversation)
 * - `'groupchat'` - {@link RoomMessage} (MUC room)
 *
 * @example
 * ```typescript
 * function getMessageContext(msg: AnyMessage): string {
 *   if (isChatMessage(msg)) {
 *     return `Chat with ${msg.conversationId}`
 *   } else {
 *     return `Room ${msg.roomJid} by ${msg.nick}`
 *   }
 * }
 * ```
 *
 * @category Chat
 */
export type AnyMessage = Message | RoomMessage

/**
 * Type guard for 1:1 chat messages.
 *
 * @param msg - Message to check
 * @returns True if message is a 1:1 chat message
 *
 * @example
 * ```typescript
 * declare const msg: AnyMessage
 *
 * if (isChatMessage(msg)) {
 *   console.log('Conversation:', msg.conversationId)
 * }
 * ```
 *
 * @category Chat
 */
export function isChatMessage(msg: AnyMessage): msg is Message {
  return msg.type === 'chat'
}

/**
 * Type guard for MUC room messages.
 *
 * @param msg - Message to check
 * @returns True if message is a MUC room message
 *
 * @example
 * ```typescript
 * declare const msg: AnyMessage
 *
 * if (isRoomMessage(msg)) {
 *   console.log('Room:', msg.roomJid, 'Nick:', msg.nick)
 * }
 * ```
 *
 * @category MUC
 */
export function isRoomMessage(msg: AnyMessage): msg is RoomMessage {
  return msg.type === 'groupchat'
}
export type { SavedMessage, SavedPendingOp } from './saved'
