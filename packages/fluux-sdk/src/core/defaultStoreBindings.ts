/**
 * Default store bindings using global Zustand stores.
 *
 * This module provides the default StoreBindings implementation using
 * the SDK's global Zustand stores. XMPPClient uses it for its single supported
 * store topology.
 *
 * @packageDocumentation
 * @module Core
 */

import { getMessageByReference, getRoomReferenceCandidates, getArchiveSignal, rememberArchiveSignal, rememberArchiveSignalForRecovery } from '../utils/messageCache'
import type { MessageImplState } from './types/message-internal'
import type { ArchiveSignal } from '../utils/archiveSignal'
import { captureStorageScope } from '../utils/storageScope'
import { connectionStore } from '../stores/connectionStore'
import { chatStore } from '../stores/chatStore'
import { rosterStore } from '../stores/rosterStore'
import { consoleStore } from '../stores/consoleStore'
import { eventsStore } from '../stores/eventsStore'
import { roomStore } from '../stores/roomStore'
import { adminStore } from '../stores/adminStore'
import { blockingStore } from '../stores/blockingStore'
import { getGapList } from '../stores/shared/mamGap'
import type { StoreBindings } from './types/client'
import { refusesUnauthenticatedSignal } from '../utils/signalAuthentication'
import { archiveSignalActor } from '../utils/archiveSignal'
import type { Message } from './types/chat'
import {
  connectionBindingMethodKeys,
  chatBindingMethodKeys,
  rosterBindingMethodKeys,
  consoleBindingMethodKeys,
  eventsBindingMethodKeys,
  roomBindingMethodKeys,
  adminBindingMethodKeys,
  blockingBindingMethodKeys,
} from './storeBindingKeys'

async function syncArchiveReactions(signal: ArchiveSignal): Promise<void> {
  if (signal.effect.type !== 'reactions') return
  const scope = captureStorageScope()
  const recorded = await getArchiveSignal(signal.conversationId, signal.archiveId, signal.from)
  scope.assertCurrent()
  if (!recorded) return
  const message = await getMessageByReference('chat', signal.conversationId, signal.effect.targetId)
  scope.assertCurrent()
  if (message && !refusesUnauthenticatedSignal(message, archiveSignalActor(signal))) {
    const emojis = Object.entries(message.reactions ?? {})
      .filter(([, reactors]) => reactors.includes(signal.from)).map(([emoji]) => emoji)
    chatStore.getState().updateReactions(signal.conversationId, message, signal.from, emojis,
      (message as MessageImplState).reactionTimestamps?.[signal.from] ?? signal.timestamp)
  }
}

/**
 * Bind the listed store methods as late-bound delegates: each call reads the
 * CURRENT store state, so bindings stay valid across store resets. The key
 * lists live in storeBindingKeys.ts (single source of truth shared with the
 * StoreBindings interface and the test mock).
 */
function bindStoreMethods<S, K extends keyof S>(
  store: { getState(): S },
  keys: readonly K[]
): Pick<S, K> {
  const bound = {} as Record<K, unknown>
  for (const key of keys) {
    bound[key] = (...args: unknown[]) =>
      (store.getState()[key] as (...a: unknown[]) => unknown)(...args)
  }
  return bound as Pick<S, K>
}

/**
 * Create default StoreBindings using the global Zustand stores.
 *
 * This is the standard way to create store bindings for XMPPClient. Presence
 * is not part of the store bindings — it is a separate PresenceReader
 * dependency (see `presenceReader.ts`), since presence is machine state, not
 * connection-store state.
 *
 * @returns StoreBindings object for XMPPClient
 *
 * @example
 * ```typescript
 * const client = new XMPPClient()
 * // Uses createDefaultStoreBindings() internally
 * ```
 */
export function createDefaultStoreBindings(): StoreBindings {
  return {
    connection: {
      ...bindStoreMethods(connectionStore, connectionBindingMethodKeys),
      // State getters
      getStatus: () => connectionStore.getState().status,
      getOwnNickname: () => connectionStore.getState().ownNickname,
      getJid: () => connectionStore.getState().jid,
      getHttpUploadService: () => connectionStore.getState().httpUploadService,
      getWebPushServices: () => connectionStore.getState().webPushServices,
      getWebPushEnabled: () => connectionStore.getState().webPushEnabled,
      getServerInfo: () => connectionStore.getState().serverInfo,
    },
    chat: {
      resolveReactionTarget: (...args) => getMessageByReference('chat', ...args),
      getArchiveSignal: (...args) => getArchiveSignal(...args),
      rememberArchiveSignal: async (...args) => {
        const scope = captureStorageScope()
        await rememberArchiveSignal(...args)
        scope.assertCurrent()
        await syncArchiveReactions(args[0])
      },
      rememberArchiveSignalForRecovery: async (...args) => {
        const scope = captureStorageScope()
        if (!await rememberArchiveSignalForRecovery(...args)) return false
        scope.assertCurrent()
        await syncArchiveReactions(args[0])
        return true
      },
      ...bindStoreMethods(chatStore, chatBindingMethodKeys),
      // Composite getters
      getAllConversations: () => {
        const state = chatStore.getState()
        // Use activeConversations() which efficiently returns only non-archived
        return state.activeConversations().map(conv => ({
          id: conv.id,
          messages: state.messages.get(conv.id) || [],
        }))
      },
      getConversationGaps: (conversationId: string) => getGapList(chatStore.getState().conversationGaps, conversationId),
      getConversationCoverageUnproven: (conversationId: string) => chatStore.getState().getMAMQueryState(conversationId).coverageBottomUnproven,
      getConversationPendingStanzaId: (conversationId: string) => chatStore.getState().conversationMeta.get(conversationId)?.pendingRemoteDisplayedStanzaId,
      getActiveConversationId: () => chatStore.getState().activeConversationId,
      getArchivedConversations: () => {
        const state = chatStore.getState()
        const result = []
        for (const id of state.archivedConversations) {
          const conv = state.conversations.get(id)
          if (conv) {
            result.push({ id: conv.id, messages: state.messages.get(conv.id) || [] })
          }
        }
        return result
      },
      getLastMessage: (conversationId: string) => {
        const meta = chatStore.getState().conversationMeta.get(conversationId)
        return meta?.lastMessage
      },
      getAllStoredMessages: () =>
        Array.from(chatStore.getState().messages, ([id, messages]) => ({ id, messages })),
      getConversationMessages: (conversationId: string) =>
        chatStore.getState().messages.get(conversationId) ?? [],
      getEncryptedPreviews: () => {
        const result: Array<{ conversationId: string; lastMessage: Message }> = []
        for (const [conversationId, meta] of chatStore.getState().conversationMeta) {
          if (meta.lastMessage?.encryptedPayload) {
            result.push({ conversationId, lastMessage: meta.lastMessage })
          }
        }
        return result
      },
    },
    roster: bindStoreMethods(rosterStore, rosterBindingMethodKeys),
    console: bindStoreMethods(consoleStore, consoleBindingMethodKeys),
    events: bindStoreMethods(eventsStore, eventsBindingMethodKeys),
    room: {
      ...bindStoreMethods(roomStore, roomBindingMethodKeys),
      // Composite getter
      getRoomGaps: (roomJid: string) => getGapList(roomStore.getState().roomGaps, roomJid),
      getRoomCoverageUnproven: (roomJid: string) => roomStore.getState().getRoomMAMQueryState(roomJid).coverageBottomUnproven,
      getRoomPendingStanzaId: (roomJid: string) => roomStore.getState().roomMeta.get(roomJid)?.pendingRemoteDisplayedStanzaId,
      getAllRoomMessages: () =>
        Array.from(roomStore.getState().messages, ([jid, messages]) => ({ jid, messages })),
      getReferenceCandidates: (roomJid: string, reference: string) => getRoomReferenceCandidates(roomJid, reference),
    },
    admin: {
      ...bindStoreMethods(adminStore, adminBindingMethodKeys),
      // State getters
      getCommands: () => adminStore.getState().commands,
      getCurrentSession: () => adminStore.getState().currentSession,
      getMucServiceJid: () => adminStore.getState().mucServiceJid,
      get selectedVhost() { return adminStore.getState().selectedVhost },
    },
    blocking: bindStoreMethods(blockingStore, blockingBindingMethodKeys),
  }
}
