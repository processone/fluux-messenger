/**
 * What a store-based side effect needs from the client that drives it.
 *
 * Deliberately not `XMPPClient` itself. That single type import is enough to
 * tie the two together: the client constructs the side effects, the side
 * effects name the client, and everything reachable from either lands in one
 * strongly connected component that no part can be read or typechecked
 * without.
 *
 * Nothing about a side effect actually needs the whole client. Each one reacts
 * to a bus and calls a handful of protocol methods, and that is what is declared
 * here — narrowed per concern, so a reader can see the blast radius of a side
 * effect from its signature. `XMPPClient` satisfies this structurally; the
 * assertion in `sideEffectHostConformance.ts` fails to compile if it stops.
 *
 * This lives beside the client rather than in `core/types` because it names
 * module-level result shapes (MDS markers, synced conversations) that are not
 * part of the SDK's public vocabulary.
 *
 * @packageDocumentation
 * @module Core
 */

import type { SDKEventSource } from './types/eventSource'
import type { ClientEvents } from './types/client'
import type { RoomAffiliation } from './types/room'
import type { ConversationTarget } from './e2ee/types'
import type { DisplayedMarkerFetchResult } from './modules/Mds'
import type { SyncedConversation } from './modules/ConversationSync'
import type { PinnedFetch } from './modules/PinnedConversations'
import type { PinnedConversation } from './types/pinned'
import type { PepFetch } from './modules/PepNode'
import type { IgnoreListRead } from './modules/Ignore'
import type { SavedMessage } from './types/saved'

/** A message as the catch-up entry points read it: position, not content. */
export interface ArchivePosition {
  timestamp?: Date
  stanzaId?: string
}

/** Options shared by the two history catch-up entry points. */
export interface CatchUpHistoryOptions {
  sessionStartTime?: number
  stitchReadPointer?: boolean
}

export interface ChatReadContextControls {
  trace?: import('../diagnostics/chatOpen').ChatOpenTrace
  /** Keep the existing walk and its cursor; only a user opening may take another page. */
  nextPage(): Promise<boolean>
}

export type ApplyChatReadContext = (current: () => boolean) => void | Promise<void>
export type ChatReadContextResult = ApplyChatReadContext | 'unavailable' | void

/** The archive operations background sync and the history side effects drive. */
export interface MamSideEffectHost {
  resumeInterruptedCatchUps?(): Promise<void> | undefined
  captureRoomReplay?(): () => boolean
  shareChatReadContext?(enqueue: (id: string) => void): () => void
  catchUpAllConversations(options?: {
    concurrency?: number
    exclude?: string | null
    sessionStartTime?: number
  }): Promise<void>
  catchUpConversationHistory(
    conversationId: string,
    messages: ArchivePosition[],
    options?: CatchUpHistoryOptions
  ): Promise<void>
  loadConversationReadContext?(
    conversationId: string, marker: string, isCurrent: () => boolean, connectionCurrent?: () => boolean, deadline?: AbortSignal,
    controls?: ChatReadContextControls,
  ): Promise<ChatReadContextResult>
  catchUpRoom(roomJid: string, sessionStartTime?: number): Promise<void>
  catchUpRoomHistory(
    roomJid: string,
    messages: ArchivePosition[],
    options?: CatchUpHistoryOptions & { replayCurrent?: () => boolean }
  ): Promise<void>
  /**
   * Completion contract: see MAM.discoverNewConversationsFromRoster.
   */
  discoverNewConversationsFromRoster(options?: { concurrency?: number }): Promise<boolean>
  fetchPreviewForRoom(roomJid: string): Promise<void>
  refreshArchivedConversationPreviews(options?: { concurrency?: number }): Promise<void>
}

/** The MUC operation background sync drives. */
export interface MucSideEffectHost {
  queryRoomMembers(
    roomJid: string
  ): Promise<Array<{ jid: string; nick?: string; affiliation: RoomAffiliation }>>
}

/** The XEP-0490 operations the read-marker side effect drives. */
export interface MdsSideEffectHost {
  fetchAllDisplayedResult(timeoutMs?: number): Promise<DisplayedMarkerFetchResult>
  publishDisplayed(conversationJid: string, stanzaId: string, stanzaIdBy: string): Promise<void>
  retractDisplayed(conversationJid: string): Promise<void>
}

/** The saved-messages node operations the sync side effect drives. */
export interface SavedMessagesSideEffectHost {
  fetchAll(timeoutMs?: number): Promise<PepFetch<SavedMessage>>
  publish(entry: SavedMessage, options?: { create?: boolean }): Promise<void>
  retract(itemId: string): Promise<void>
  fetchMaxItems(): Promise<number | undefined>
  /** Whether entries are sealed to the account's own OpenPGP key. */
  sealState(): 'unavailable' | 'locked' | 'ready'
  /** Open what a read or notification carried: sealed items are verified and decrypted, plain ones flagged. */
  open(items: SavedMessage[]): Promise<{ entries: SavedMessage[]; locked: string[]; rejected: string[]; sealedSeen: number }>
}

/** The pinned-conversations node operations the sync side effect drives. */
export interface PinnedConversationsSideEffectHost {
  fetch(timeoutMs?: number): Promise<PinnedFetch>
  publish(pins: PinnedConversation[]): Promise<void>
}

/** The per-room ignore list operations the sync side effect drives. */
export interface IgnoreSideEffectHost {
  readIgnoredUsersForRoom(roomJid: string): Promise<IgnoreListRead>
}

/** Capability discovery and search probes owned by background session preparation. */
export interface DiscoverySideEffectHost {
  fetchServerInfo(): Promise<void>
  discoverMAMSearchCapability(): Promise<void>
}

/** The XEP-0489 publish the conversation-sync side effect drives. */
export interface ConversationSyncSideEffectHost {
  publishConversations(conversations: SyncedConversation[]): Promise<void>
}

/**
 * The encryption capability probe background sync warms.
 *
 * Deliberately one method rather than the whole `E2EEManager`: the warm-up is
 * the only thing a side effect does with encryption, and widening this would
 * hand every side effect the key material surface.
 */
export interface E2EEWarmupHost {
  canEncryptTo(target: ConversationTarget): Promise<boolean>
}

/**
 * The client surface every store-based side effect is written against.
 *
 * @category Internal
 */
export interface SideEffectHost extends SDKEventSource {
  isConnected(): boolean
  getJid?(): string | null
  /** Re-runs decryption for payloads stashed while the key was unavailable. */
  retryPendingDecrypts(): Promise<number>
  /** Null until an identity is logged in — every caller must handle that. */
  readonly e2ee: E2EEWarmupHost | null
  readonly rooms: MucSideEffectHost
  readonly server: DiscoverySideEffectHost
  readonly ignore: IgnoreSideEffectHost
  /**
   * The modules the SDK drives rather than offers. Grouped so the client can
   * keep them off its public surface: a consumer has no reason to name MAM,
   * MDS or conversation sync, and the domain verbs that do belong to them are
   * exposed elsewhere.
   */
  readonly internal: {
    /**
     * The client's own signal bus: the public connection events plus the
     * internal signals the session lifecycle raises for side effects.
     */
    readonly on: <K extends keyof ClientEvents>(event: K, handler: ClientEvents[K]) => () => void
    readonly mam: MamSideEffectHost
    readonly mds: MdsSideEffectHost
    readonly conversationSync: ConversationSyncSideEffectHost
    readonly savedMessages: SavedMessagesSideEffectHost
    readonly pinnedConversations: PinnedConversationsSideEffectHost
    /**
     * Fetches the conversation list and merges it, which raises
     * `conversationListReady`. Returns false if no current list could be merged.
     */
    readonly refreshConversationList: (reason?: 'readback') => Promise<boolean>
    /**
     * Resolves once the server has answered a request sent now and the
     * encrypted messages received before the answer are decrypted, or after
     * `timeoutMs`. On a resumed stream the server replays its queued stanzas
     * before it reads anything new, so the answer comes after the replay.
     * Never rejects.
     */
    readonly waitForReplayIngested: (timeoutMs: number) => Promise<void>
  }
}
