/**
 * # Fluux SDK Stores
 *
 * Framework-agnostic state management using Zustand vanilla stores.
 * The standalone entry point has its own store instances. When using the
 * headless client, import its exposed stores from `@fluux/sdk/core` instead.
 *
 * ## Usage Patterns
 *
 * ### Vue/Svelte/Vanilla JS (Direct Store Access)
 * ```ts
 * import { connectionStore, chatStore } from '@fluux/sdk/stores'
 *
 * // Subscribe to changes
 * connectionStore.subscribe((state) => console.log(state.status))
 *
 * // Get current state
 * const status = connectionStore.getState().status
 *
 * // Update state
 * connectionStore.getState().setStatus('online')
 * ```
 *
 * ### React Applications
 * ```tsx
 * import { useConnectionStore, useChatStore } from '@fluux/sdk/react'
 *
 * function Component() {
 *   const status = useConnectionStore((state) => state.status)
 *   const conversations = useChatStore((state) => state.conversations)
 *   return <p>{status}: {conversations.size} conversations</p>
 * }
 * ```
 *
 * @packageDocumentation
 * @module Stores
 */

// =============================================================================
// VANILLA STORES (framework-agnostic)
// =============================================================================

export { connectionStore } from './connectionStore'
export type { ConnectionState } from './connectionStore'
export { connectionSelectors } from './connectionSelectors'

export { cacheMigrationStore } from './cacheMigrationStore'
export type { CacheMigrationProgress, CacheMigrationState } from './cacheMigrationStore'

export { chatStore } from './chatStore'
export type { ChatState } from './chatStore'
export { chatSelectors } from './chatSelectors'

export { rosterStore } from './rosterStore'
export type { RosterState } from './rosterStore'
export { rosterSelectors } from './rosterSelectors'

export { consoleStore } from './consoleStore'
export type { ConsoleState } from './consoleStore'

export { eventsStore } from './eventsStore'
export type { EventsState } from './eventsStore'
// Re-exported from the concrete module, not the '../core/types' barrel: that barrel
// pulls in core/types/client.ts, which would put this barrel back inside a cycle.
export type { SubscriptionRequest, StrangerMessage, RoomInvitation } from '../core/types/events'

export { roomStore } from './roomStore'
export type { RoomState } from './roomStore'
export { roomSelectors, roomActivityTone } from './roomSelectors'
export type { RoomActivityTone } from './roomSelectors'

export { adminStore } from './adminStore'
export type { AdminState, AdminCommand, AdminSession, DataForm, DataFormField, AdminNote } from './adminStore'

export { blockingStore } from './blockingStore'
export type { BlockingState } from './blockingStore'

export { ignoreStore, isMessageFromIgnoredUser, isReplyToIgnoredUser, improvesQuotedAuthor } from './ignoreStore'
export type { IgnoreState, IgnoredUser, QuotedAuthor } from './ignoreStore'

export { savedStore, findSavedEntry, selectSavedInConversation, clearSavedLocalData } from './savedStore'
export type { SavedState } from './savedStore'

export { searchStore, setSearchClient, getSearchClient, setSearchLocale, findQuotedAuthors } from './searchStore'
export type { SearchState, SearchResult, ContextMessage, SearchResultContext, SearchFilterType, InPrefixSuggestion } from './searchStore'

// =============================================================================
// UTILITIES
// =============================================================================

export { buildScopedStorageKey } from '../utils/storageScope'

// Flush throttled localStorage writes. Re-exported here (not just from the main
// entry) because `splitting: false` gives each subpath bundle its OWN copy of
// throttledStorage — a consumer who imports stores from here but flush from
// '@fluux/sdk' would be flushing a different module instance, a silent no-op.
export { flush as flushPersistentStorage } from './shared/throttledStorage'
