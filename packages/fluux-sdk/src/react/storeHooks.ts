/**
 * React hook wrappers for Zustand vanilla stores.
 *
 * These hooks bind the vanilla stores to React's render cycle using zustand's useStore.
 *
 * @packageDocumentation
 * @module React/StoreHooks
 */

import { useStore } from 'zustand'
import { cacheMigrationStore, type CacheMigrationState } from '../stores/cacheMigrationStore'
import { connectionStore } from '../stores/connectionStore'
import { chatStore } from '../stores/chatStore'
import { rosterStore } from '../stores/rosterStore'
import { consoleStore } from '../stores/consoleStore'
import { eventsStore } from '../stores/eventsStore'
import { roomStore } from '../stores/roomStore'
import { adminStore } from '../stores/adminStore'
import { blockingStore } from '../stores/blockingStore'
import { ignoreStore } from '../stores/ignoreStore'
import { savedStore, type SavedState } from '../stores/savedStore'
import { pinnedStore, type PinnedState } from '../stores/pinnedStore'
import { searchStore } from '../stores/searchStore'
import type { ConnectionState } from '../stores/connectionStore'
import type { ChatState } from '../stores/chatStore'
import type { RosterState } from '../stores/rosterStore'
import type { ConsoleState } from '../stores/consoleStore'
import type { EventsState } from '../stores/eventsStore'
import type { RoomState } from '../stores/roomStore'
import type { AdminState } from '../stores/adminStore'
import type { BlockingState } from '../stores/blockingStore'
import type { IgnoreState } from '../stores/ignoreStore'
import type { SearchState } from '../stores/searchStore'

const selectCacheMigration = (state: CacheMigrationState) => state.progress

/** Active local history upgrade, or null during ordinary cache reads. */
export function useCacheMigration() {
  return useStore(cacheMigrationStore, selectCacheMigration)
}

/**
 * React hook for the connection store.
 * @param selector - Optional selector function to pick specific state
 */
export function useConnectionStore<T = ConnectionState>(
  selector: (state: ConnectionState) => T = (state) => state as unknown as T
): T {
  return useStore(connectionStore, selector)
}

/**
 * React hook for the chat store.
 * @param selector - Optional selector function to pick specific state
 */
export function useChatStore<T = ChatState>(
  selector: (state: ChatState) => T = (state) => state as unknown as T
): T {
  return useStore(chatStore, selector)
}

/**
 * React hook for the roster store.
 * @param selector - Optional selector function to pick specific state
 */
export function useRosterStore<T = RosterState>(
  selector: (state: RosterState) => T = (state) => state as unknown as T
): T {
  return useStore(rosterStore, selector)
}

/**
 * React hook for the console store.
 * @param selector - Optional selector function to pick specific state
 */
export function useConsoleStore<T = ConsoleState>(
  selector: (state: ConsoleState) => T = (state) => state as unknown as T
): T {
  return useStore(consoleStore, selector)
}

/**
 * React hook for the events store.
 * @param selector - Optional selector function to pick specific state
 */
export function useEventsStore<T = EventsState>(
  selector: (state: EventsState) => T = (state) => state as unknown as T
): T {
  return useStore(eventsStore, selector)
}

/**
 * React hook for the room store.
 * @param selector - Optional selector function to pick specific state
 */
export function useRoomStore<T = RoomState>(
  selector: (state: RoomState) => T = (state) => state as unknown as T
): T {
  return useStore(roomStore, selector)
}

/**
 * React hook for the admin store.
 * @param selector - Optional selector function to pick specific state
 */
export function useAdminStore<T = AdminState>(
  selector: (state: AdminState) => T = (state) => state as unknown as T
): T {
  return useStore(adminStore, selector)
}

/**
 * React hook for the blocking store.
 * @param selector - Optional selector function to pick specific state
 */
export function useBlockingStore<T = BlockingState>(
  selector: (state: BlockingState) => T = (state) => state as unknown as T
): T {
  return useStore(blockingStore, selector)
}

/**
 * React hook for the saved messages store.
 *
 * @category Hooks
 */
export function useSavedStore<T = SavedState>(
  selector: (state: SavedState) => T = (state) => state as unknown as T
): T {
  return useStore(savedStore, selector)
}

/**
 * React hook for the pinned conversations store.
 *
 * @category Hooks
 */
export function usePinnedStore<T = PinnedState>(
  selector: (state: PinnedState) => T = (state) => state as unknown as T
): T {
  return useStore(pinnedStore, selector)
}

/**
 * React hook for the ignore store.
 * @param selector - Optional selector function to pick specific state
 */
export function useIgnoreStore<T = IgnoreState>(
  selector: (state: IgnoreState) => T = (state) => state as unknown as T
): T {
  return useStore(ignoreStore, selector)
}

/**
 * React hook for the search store.
 * @param selector - Optional selector function to pick specific state
 */
export function useSearchStore<T = SearchState>(
  selector: (state: SearchState) => T = (state) => state as unknown as T
): T {
  return useStore(searchStore, selector)
}
