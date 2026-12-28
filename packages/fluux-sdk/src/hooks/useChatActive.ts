import { captureStorageScope } from '../utils/storageScope'
import { rowRefOfPointer } from '../stores/shared/readPointer'
import { getMessageIngressVersion } from '../stores/shared/messageIngress'
import { sameJumpTarget } from './shared/sameJumpTarget'
import type { MessageRowRef } from '../utils/messageIdentity'
import { useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { logWarn } from '../core/logger'
import { chatSelectors } from '../stores/chatSelectors'
import { useChatStore, useConnectionStore } from '../react/storeHooks'
import { useXMPPContext } from '../provider'
import type { Conversation, HistoryQueryState, Message } from '../core'
import { connectionSelectors } from '../stores/connectionSelectors'
import { useChatActions } from './useChatActions'
import { createContinueCatchUp } from './shared'
import { getGapList } from '../stores/shared/mamGap'

/**
 * Stable empty array references to prevent infinite re-renders.
 * These are returned instead of creating new [] instances each time.
 */
const EMPTY_MESSAGE_ARRAY: Message[] = []
const EMPTY_TYPING_ARRAY: string[] = []

/**
 * Lightweight hook for components that display the active conversation.
 *
 * Unlike `useChat()`, this hook does NOT subscribe to the conversation list
 * (`conversationsRaw`), which prevents re-renders when background MAM sync
 * updates other conversations. Use this in ChatView, MessageComposer, and
 * other components that only need active conversation state + actions.
 *
 * For sidebar/conversation list rendering, use `useChat()` which provides
 * the full `conversations` array.
 *
 * @returns Active conversation state and all chat actions
 *
 * @example
 * ```tsx
 * function ChatView() {
 *   const { activeConversation, activeMessages, sendMessage } = useChatActive()
 *   // Only re-renders when active conversation changes, not on background sync
 * }
 * ```
 *
 * @category Hooks
 */
export function useChatActive() {
  const { client } = useXMPPContext()

  // Shared actions sourced from useChatActions (which subscribes to no store,
  // so it adds no re-render triggers). The active-specific actions
  // (retryMessage, scroll-window helpers, catch-up)
  // stay defined below.
  const {
    sendMessage,
    setActiveConversation,
    addConversation,
    deleteConversation,
    markAsRead,
    archiveConversation,
    unarchiveConversation,
    isArchived,
    sendChatState,
    sendReaction,
    sendCorrection,
    retractMessage,
    sendEasterEgg,
    clearAnimation,
    setDraft,
    getDraft,
    clearDraft,
    clearFirstNewMessageId,
    resyncDividerToReadPointer,
    advanceReadPointer,
    fetchHistory,
    fetchOlderHistory,
  } = useChatActions()

  // --- Active conversation state (focused selectors) ---

  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const openingReadAnchor = useChatStore((s) => s.openingReadAnchor?.conversationId === s.activeConversationId ? s.openingReadAnchor : undefined)
  const activeMessageIngressVersion = useChatStore((s) => getMessageIngressVersion('chat', s.activeConversationId))

  // Use focused selectors from separated entity/meta maps to avoid re-renders
  // when unrelated conversations change. Entity fields (id, name, type) are stable;
  // the new-message divider comes from the session-only firstNewMessageMarkers map.
  const activeConvName = useChatStore((s) => {
    if (!s.activeConversationId) return null
    return s.conversationEntities.get(s.activeConversationId)?.name ?? null
  })
  const activeConvType = useChatStore((s) => {
    if (!s.activeConversationId) return null
    return s.conversationEntities.get(s.activeConversationId)?.type ?? null
  })
  const activeFirstNewMessageRow = useChatStore((s) => {
    if (!s.activeConversationId) return undefined
    return s.firstNewMessageMarkers.get(s.activeConversationId)
  })
  // Persisted read pointer (XEP-0490 sync marker) for the active conversation. Entry arbitration
  // and saved viewport snapshots use it to distinguish stale positions from the current read state.
  // The pointer object itself, not a value derived inside the selector: a selector
  // must return something referentially stable, and the ROW ref this feeds is built
  // fresh each call. Zustand re-renders on the object identity the store already owns.
  const activeReadPointer = useChatStore((s) => {
    if (!s.activeConversationId) return undefined
    return s.conversationMeta.get(s.activeConversationId)?.readPointer
  })
  const activeReadPointerRow = useMemo(
    () => rowRefOfPointer(activeReadPointer),
    [activeReadPointer]
  )
  // Provisional divider: derived from the local pointer while a synced XEP-0490
  // read position is still unresolved — rendered muted until confirmed.
  const activeFirstNewMessageIsProvisional = useChatStore((s) => {
    if (!s.activeConversationId) return false
    return chatSelectors.firstNewMessageIsProvisionalFor(s.activeConversationId)(s)
  })
  // The canonical, pointer-derived unread count for the active
  // conversation — used to feed the ONE shared count into every UI surface (sidebar,
  // divider, floating pill, FAB badge) via ChatView. The active conversation is
  // deliberately NOT force-zeroed here: the pointer/derivation already produces
  // the right number (see chatStore's recount + on-arrival paths).
  const activeConvUnreadCount = useChatStore((s) => {
    if (!s.activeConversationId) return 0
    return s.conversationMeta.get(s.activeConversationId)?.unreadCount ?? 0
  })

  // Reconstruct a stable activeConversation object from individual primitive fields.
  // Only changes when the specific fields change, not when lastMessage change on
  // background sync of other conversations.
  const activeConversation = useMemo((): Conversation | null => {
    if (!activeConversationId || activeConvName === null || !activeConvType) return null
    return {
      id: activeConversationId,
      name: activeConvName,
      type: activeConvType,
      unreadCount: activeConvUnreadCount,
      lastMessage: undefined,
      readPointer: undefined,
    }
  }, [activeConversationId, activeConvName, activeConvType, activeConvUnreadCount])

  // Don't use useShallow for messages - when messages are prepended, we need React to re-render
  const activeMessages = useChatStore((s) => {
    if (!s.activeConversationId) return EMPTY_MESSAGE_ARRAY
    return s.messages.get(s.activeConversationId) || EMPTY_MESSAGE_ARRAY
  })

  // The divider's own label: the messages under it (notifState.DividerCount), which reading does
  // not change, unlike the canonical count.
  const activeFirstNewMessageCount = useChatStore((s) => {
    if (!s.activeConversationId) return undefined
    return s.firstNewMessageCounts.get(s.activeConversationId)?.counted.length
  })

  // Get typing users for active conversation
  const activeTypingUsers = useChatStore(useShallow((s) => {
    if (!s.activeConversationId) return EMPTY_TYPING_ARRAY
    const typingSet = s.typingStates.get(s.activeConversationId)
    if (!typingSet || typingSet.size === 0) return EMPTY_TYPING_ARRAY
    return Array.from(typingSet)
  }))

  // Easter egg animation state
  const activeAnimation = useChatStore((s) => s.activeAnimation)

  // Target message for scroll-to (from activity log click, etc.)
  const targetMessageId = useChatStore((s) => s.targetMessageId)

  // XEP-0313: MAM support
  const supportsMAM = useConnectionStore(connectionSelectors.archiveSupport) ?? false

  // Get MAM query state for active conversation (individual fields for granularity)
  const mamIsLoading = useChatStore((s) => {
    if (!s.activeConversationId) return false
    return s.mamQueryStates.get(s.activeConversationId)?.isLoading ?? false
  })
  const mamHasQueried = useChatStore((s) => {
    if (!s.activeConversationId) return false
    return s.mamQueryStates.get(s.activeConversationId)?.hasQueried ?? false
  })
  const mamIsHistoryComplete = useChatStore((s) => {
    if (!s.activeConversationId) return false
    return s.mamQueryStates.get(s.activeConversationId)?.isHistoryComplete ?? false
  })
  const mamIsCaughtUpToLive = useChatStore((s) => {
    if (!s.activeConversationId) return false
    return s.mamQueryStates.get(s.activeConversationId)?.isCaughtUpToLive ?? false
  })
  const mamOldestFetchedId = useChatStore((s) => {
    if (!s.activeConversationId) return undefined
    return s.mamQueryStates.get(s.activeConversationId)?.oldestFetchedId
  })
  const mamError = useChatStore((s) => {
    if (!s.activeConversationId) return null
    return s.mamQueryStates.get(s.activeConversationId)?.error ?? null
  })
  // Gap markers come from the PERSISTED conversationGaps (survives reload), parity
  // with rooms. The selector returns the stored list itself, a stable reference.
  const activeConversationGaps = useChatStore((s) => {
    if (!s.activeConversationId) return undefined
    return s.conversationGaps.get(s.activeConversationId)
  })

  const activeHistoryState = useMemo((): HistoryQueryState | null => {
    if (!activeConversationId) return null
    return {
      isLoading: mamIsLoading,
      hasQueried: mamHasQueried,
      isHistoryComplete: mamIsHistoryComplete,
      isCaughtUpToLive: mamIsCaughtUpToLive,
      oldestFetchedId: mamOldestFetchedId,
      forwardGapTimestamp: activeConversationGaps?.at(-1)?.start,
      gaps: activeConversationGaps,
      error: mamError,
    }
  }, [activeConversationId, mamIsLoading, mamHasQueried, mamIsHistoryComplete, mamIsCaughtUpToLive, mamOldestFetchedId, activeConversationGaps, mamError])

  // --- Active-specific actions (not in useChatActions) ---

  const retryMessage = useCallback(
    async (conversationId: string, messageId: string) => {
      const message = chatStore.getState().getMessage(conversationId, messageId)
      if (!message || !message.deliveryError) return

      const scope = captureStorageScope()
      // Clear the error before resending
      chatStore.getState().updateMessage(conversationId, messageId, { deliveryError: undefined })

      try {
        await client.messages.resendMessage(conversationId, message.body, messageId, message.attachment, message.references, message.forwarded, !!message.securityContext)
      } catch (err) {
        // A refused retry (such as an encrypted forward with no encryption) sent nothing: it stays failed.
        if (scope.isCurrent()) {
          chatStore.getState().updateMessage(conversationId, messageId, { deliveryError: message.deliveryError })
        }
        throw err
      }
    },
    [client]
  )

  // "Load missing messages": continue a forward catch-up from the recorded gap
  // boundary (parity with rooms' continueRoomCatchUp). Paginates oldest-first to
  // completion via the manual cap. Cursor policy in createContinueCatchUp.
  const continueChatCatchUp = useMemo(
    () =>
      createContinueCatchUp({
        getActiveId: () => chatStore.getState().activeConversationId,
        getMAMState: (id) => chatStore.getState().getMAMQueryState(id),
        setMAMLoading: (id, loading) => chatStore.getState().setMAMLoading(id, loading),
        loadFromCache: (id, limit) => chatStore.getState().loadMessagesFromCache(id, { limit }),
        getMessages: (id) => chatStore.getState().messages.get(id) || [],
        isAtLiveEdge: (id) => chatStore.getState().windowAtLiveEdge.get(id) !== false,
        getGaps: (id) => getGapList(chatStore.getState().conversationGaps, id),
        queryMAM: async (id, options) => {
          await client.messages.queryMAM({ with: id, ...options })
        },
      }),
    [client]
  )

  // Hydrate the resident array with the cache slice CONTAINING a specific message, used by scroll
  // restore / search navigation when the target/anchor isn't in the latest-N slice. Bound to the
  // currently-active conversation (the one being viewed when restore runs).
  const loadMessagesAround = useCallback(
    (anchorRow: MessageRowRef, signal?: AbortSignal) => {
      const id = chatStore.getState().activeConversationId
      if (!id) return Promise.resolve([])
      return chatStore.getState().loadMessagesAroundFromCache(id, anchorRow, undefined, signal)
    },
    []
  )

  // Sliding window: load the next-newer cache slice for the active conversation and append it
  // (evicting the oldest). Driven by the load-newer scroll trigger when scrolled back down.
  const loadNewer = useCallback(() => {
    const id = chatStore.getState().activeConversationId
    if (!id) return Promise.resolve([])
    return chatStore.getState().loadNewerMessagesFromCache(id)
  }, [])

  // Sliding window: reset the resident window to the newest slice (jump-to-latest affordance).
  // Without a readable cache, the newest messages are only in the archive.
  const recenterToLatest = useCallback(async () => {
    const id = chatStore.getState().activeConversationId
    if (!id) return
    const fromCache = await chatStore.getState().recenterToLatest(id)
    if (fromCache || connectionStore.getState().status !== 'online') return
    try {
      await client.messages.queryMAM({ with: id })
    } catch (error) {
      logWarn(`Chat: fetching the latest messages without a cache failed: ${String(error)}`)
    }
  }, [client])

  // Sliding window: whether the resident window includes the newest message. The chat flag is a
  // Map keyed by conversation; absent ⇒ at edge. `false` = slid up (load-newer trigger + jump-to-latest on).
  const activeWindowAtLiveEdge = useChatStore((s) => {
    if (!s.activeConversationId) return true
    return s.windowAtLiveEdge.get(s.activeConversationId) !== false
  })

  // --- Return ---

  const actions = useMemo(
    () => ({
      sendMessage,
      setActiveConversation,
      addConversation,
      deleteConversation,
      markAsRead,
      archiveConversation,
      unarchiveConversation,
      isArchived,
      sendChatState,
      sendReaction,
      sendCorrection,
      retractMessage,
      retryMessage,
      sendEasterEgg,
      clearAnimation,
      setDraft,
      getDraft,
      clearDraft,
      clearFirstNewMessageId,
      resyncDividerToReadPointer,
      advanceReadPointer,
      fetchHistory,
      fetchOlderHistory,
      loadMessagesAround,
      loadNewer,
      recenterToLatest,
      continueChatCatchUp,
    }),
    [
      sendMessage, setActiveConversation, addConversation, deleteConversation,
      markAsRead, archiveConversation, unarchiveConversation, isArchived,
      sendChatState, sendReaction, sendCorrection, retractMessage, retryMessage,
      sendEasterEgg, clearAnimation, setDraft, getDraft, clearDraft,
      clearFirstNewMessageId, resyncDividerToReadPointer, advanceReadPointer, fetchHistory, fetchOlderHistory,
      loadMessagesAround, loadNewer, recenterToLatest, continueChatCatchUp,
    ]
  )

  // The store can advance before React commits the next list target.
  const clearTargetMessageId = useCallback(() => {
    const state = chatStore.getState()
    if (state.activeConversationId === activeConversationId && sameJumpTarget(targetMessageId, state.targetMessageId)) {
      state.setTargetMessageId(null)
    }
  }, [activeConversationId, targetMessageId])

  return useMemo(
    () => ({
      activeConversationId,
      activeConversation,
      firstNewMessageRow: activeFirstNewMessageRow,
      firstNewMessageIsProvisional: activeFirstNewMessageIsProvisional,
      firstNewMessageCount: activeFirstNewMessageCount,
      readPointerRow: activeReadPointerRow,
      openingReadAnchor,
      activeMessages,
      activeMessageIngressVersion,
      activeTypingUsers,
      activeAnimation,
      targetMessageId,
      clearTargetMessageId,
      supportsMAM,
      activeHistoryState,
      windowAtLiveEdge: activeWindowAtLiveEdge,
      ...actions,
    }),
    [
      activeConversationId, activeConversation, activeFirstNewMessageRow, activeFirstNewMessageIsProvisional,
      activeFirstNewMessageCount, activeReadPointerRow, openingReadAnchor, activeMessages, activeMessageIngressVersion,
      activeTypingUsers, activeAnimation, targetMessageId, clearTargetMessageId, supportsMAM, activeHistoryState,
      activeWindowAtLiveEdge, actions,
    ]
  )
}
