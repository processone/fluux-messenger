/**
 * Side effects orchestrator.
 *
 * Wires up all store-based side effects (chat, room, background sync) for
 * XMPPClient.
 *
 * @packageDocumentation
 * @module Core/SideEffects
 */

import type { SideEffectHost } from './sideEffectHost'
import { setupChatSideEffects } from './chatSideEffects'
import { setupRoomSideEffects } from './roomSideEffects'
import { setupBackgroundSyncSideEffects } from './backgroundSync'
import { setupConversationSyncSideEffects } from './conversationSyncSideEffects'
import { setupMdsSideEffects } from './mdsSideEffects'
import { setupSavedMessagesSideEffects } from './savedMessagesSideEffects'
import { setupPinnedConversationsSideEffects } from './pinnedConversationsSideEffects'
import { setupIgnoreSideEffects } from './ignoreSideEffects'

// Re-export individual setup functions and types
export { setupChatSideEffects } from './chatSideEffects'
export type { SideEffectsOptions } from './chatSideEffects'
export { setupRoomSideEffects } from './roomSideEffects'
export { setupConversationSyncSideEffects } from './conversationSyncSideEffects'
export { setupMdsSideEffects } from './mdsSideEffects'
export { setupSavedMessagesSideEffects } from './savedMessagesSideEffects'
export { setupPinnedConversationsSideEffects } from './pinnedConversationsSideEffects'
export { setupIgnoreSideEffects } from './ignoreSideEffects'

/**
 * Sets up all store-based side effects for the SDK.
 *
 * This should be called once when the XMPPClient is created. It sets up
 * subscriptions that respond to state changes and trigger appropriate
 * side effects (loading cache, fetching history, etc.).
 *
 * @param client - The client driving these side effects
 * @param options - Configuration options
 * @returns Unsubscribe function to clean up all subscriptions
 *
 * @internal
 */
export function setupStoreSideEffects(
  client: SideEffectHost,
  options: { debug?: boolean } = {}
): () => void {
  const readContext: { onReady?: () => void } = {}
  const unsubscribeChat = setupChatSideEffects(client, options, readContext)
  const unsubscribeRoom = setupRoomSideEffects(client, options)
  const unsubscribeSync = setupBackgroundSyncSideEffects(client, options)
  const unsubscribeConversationSync = setupConversationSyncSideEffects(client, options)
  const unsubscribeMds = setupMdsSideEffects(client, options, readContext.onReady)
  const unsubscribeSaved = setupSavedMessagesSideEffects(client, options)
  const unsubscribePinned = setupPinnedConversationsSideEffects(client, options)
  const unsubscribeIgnore = setupIgnoreSideEffects(client, options)

  return () => {
    unsubscribeChat()
    unsubscribeRoom()
    unsubscribeSync()
    unsubscribeConversationSync()
    unsubscribeMds()
    unsubscribeSaved()
    unsubscribePinned()
    unsubscribeIgnore()
  }
}
