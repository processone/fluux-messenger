import { isSpamModerated } from '../utils/moderation'
import { rowRefOfPointer } from '../stores/shared/readPointer'
import { getMessageIngressVersion } from '../stores/shared/messageIngress'
import { sameJumpTarget } from './shared/sameJumpTarget'
import type { MessageRowRef } from '../utils/messageIdentity'
import { useCallback, useMemo } from 'react'
import { roomStore, roomReadStateGeneration } from '../stores/roomStore'
import { roomSelectors } from '../stores/roomSelectors'
import { useRoomStore } from '../react/storeHooks'
import { useXMPPContext } from '../provider'
import { logWarn } from '../core/logger'
import { connectionStore } from '../stores/connectionStore'
import type { Room, RoomMessage, RoomMessageTarget, ChatMessageTarget, ChatStateNotification, FileAttachment, HistoryQueryState, RoomFeatures, SendMessageOptions, ReplyTarget, QuotedMessage } from '../core/types'
import { createFetchOlderHistory, createContinueCatchUp, pickOldestArchiveId } from './shared'
import { getGapList } from '../stores/shared/mamGap'
import { usePolls } from './usePolls'
import { useRoomModeration } from './useRoomModeration'
import { useRoomManagement } from './useRoomManagement'

/**
 * Stable empty array references to prevent infinite re-renders.
 */
const EMPTY_MESSAGE_ARRAY: RoomMessage[] = []
const EMPTY_TYPING_ARRAY: string[] = []

/** {@link SendMessageOptions} with the room reply rule applied. */
type RoomSendMessageOptions = Omit<SendMessageOptions, 'replyTo'> & {
  replyTo?: ReplyTarget & ({ message: QuotedMessage } | { to: string })
}

/**
 * Lightweight hook for components that display the active room.
 *
 * Unlike `useRoom()`, this hook does NOT subscribe to list-level selectors
 * (`joinedRooms`, `bookmarkedRooms`, `allRooms`, `quickChatRooms`, etc.),
 * which prevents re-renders when background sync updates other rooms.
 * Use this in RoomView, MessageComposer, and other components that only
 * need active room state + actions.
 *
 * For sidebar/room list rendering, use `useRoom()` which provides
 * the full room lists and navigation actions.
 *
 * @returns Active room state and room actions
 *
 * @example
 * ```tsx
 * function RoomView() {
 *   const { activeRoom, activeMessages, sendMessage } = useRoomActive()
 *   // Only re-renders when active room changes, not on background sync
 * }
 * ```
 *
 * @category Hooks
 */
export function useRoomActive() {
  const { client } = useXMPPContext()

  // Slice actions sourced from the focused hooks (each subscribes to no store,
  // so they add no re-render triggers).
  const { sendPoll, votePoll, closePoll } = usePolls()
  const { moderateMessage, setAffiliation, setRole } = useRoomModeration()
  const {
    setRoomNotifyAll,
    setRoomNotifyLevel,
    submitRoomConfig,
    setSubject,
    destroyRoom,
    setRoomAvatar,
    clearRoomAvatar,
    restoreRoomAvatarFromCache,
  } = useRoomManagement()

  // --- Active room state (focused selectors) ---

  const activeRoomJid = useRoomStore((s) => s.activeRoomJid)
  const activeMessageIngressVersion = useRoomStore((s) => getMessageIngressVersion('room', s.activeRoomJid))

  // Use focused selectors from separated entity/meta/runtime maps to avoid
  // re-renders when unrelated rooms change. Each Map.get() returns the same
  // object reference for unchanged entries, so Zustand's Object.is check
  // prevents re-renders when other rooms are mutated.
  const activeRoomEntity = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.roomEntities.get(s.activeRoomJid)
  })

  const activeRoomMeta = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.roomMeta.get(s.activeRoomJid)
  })

  const activeFirstNewMessageRow = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.firstNewMessageMarkers.get(s.activeRoomJid)
  })

  // Persisted read pointer (XEP-0490 sync marker) for the active room. Entry arbitration and saved
  // viewport snapshots use it to distinguish stale positions from the current read state.
  // The pointer object itself, not a value derived inside the selector: a selector
  // must return something referentially stable, and the ROW ref this feeds is built
  // fresh each call. Zustand re-renders on the object identity the store already owns.
  const activeReadPointer = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.roomMeta.get(s.activeRoomJid)?.readPointer
  })
  const activeReadPointerRow = useMemo(
    () => rowRefOfPointer(activeReadPointer),
    [activeReadPointer]
  )

  // Provisional divider: derived from the local pointer while a synced XEP-0490
  // read position is still unresolved — rendered muted until confirmed.
  const activeFirstNewMessageIsProvisional = useRoomStore((s) => {
    if (!s.activeRoomJid) return false
    return roomSelectors.firstNewMessageIsProvisionalFor(s.activeRoomJid)(s)
  })

  const activeRoomRuntime = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.roomRuntime.get(s.activeRoomJid)
  })

  // Sliding window: whether the resident window includes the newest message. `false` = slid up
  // (the load-newer scroll trigger and the jump-to-latest affordance turn on). Absent ⇒ at edge.
  const activeWindowAtLiveEdge = useRoomStore((s) => {
    if (!s.activeRoomJid) return true
    return s.windowAtLiveEdge.get(s.activeRoomJid) ?? true
  })

  // The resident window, from its own map rather than the combined rooms Map.
  const activeMessages = useRoomStore((s) =>
    (s.activeRoomJid ? s.messages.get(s.activeRoomJid) : undefined) ?? EMPTY_MESSAGE_ARRAY
  )

  // The divider's own label: the messages under it (notifState.DividerCount), which reading does
  // not change, unlike the canonical count.
  const activeFirstNewMessageCount = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.firstNewMessageCounts.get(s.activeRoomJid)?.counted.length
  })

  // Reconstruct the full Room object from entity + meta + runtime + window.
  // Room extends all four — so spreading works.
  const activeRoom = useMemo((): Room | undefined => {
    if (!activeRoomEntity || !activeRoomMeta || !activeRoomRuntime) return undefined
    return {
      ...activeRoomEntity,
      ...activeRoomMeta,
      ...activeRoomRuntime,
    }
  }, [activeRoomEntity, activeRoomMeta, activeRoomRuntime])

  // Easter egg animation state
  const activeAnimation = useRoomStore((s) => s.activeAnimation)

  // Target message for scroll-to (from activity log click, etc.)
  const targetMessageId = useRoomStore((s) => s.targetMessageId)

  // Get MAM query state for active room (individual fields for granularity)
  const mamIsLoading = useRoomStore((s) => {
    if (!s.activeRoomJid) return false
    return s.mamQueryStates.get(s.activeRoomJid)?.isLoading ?? false
  })
  const mamIsHistoryComplete = useRoomStore((s) => {
    if (!s.activeRoomJid) return false
    return s.mamQueryStates.get(s.activeRoomJid)?.isHistoryComplete ?? false
  })
  const mamIsCaughtUpToLive = useRoomStore((s) => {
    if (!s.activeRoomJid) return false
    return s.mamQueryStates.get(s.activeRoomJid)?.isCaughtUpToLive ?? false
  })
  const mamOldestFetchedId = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.mamQueryStates.get(s.activeRoomJid)?.oldestFetchedId
  })
  const mamError = useRoomStore((s) => {
    if (!s.activeRoomJid) return null
    return s.mamQueryStates.get(s.activeRoomJid)?.error ?? null
  })
  // Gap markers come from the PERSISTED roomGaps (survives reload). The selector
  // returns the stored list itself, so its reference is stable between changes.
  const activeRoomGaps = useRoomStore((s) => {
    if (!s.activeRoomJid) return undefined
    return s.roomGaps.get(s.activeRoomJid)
  })

  // Memoize the MAM state object to maintain stable reference
  const activeHistoryState = useMemo((): HistoryQueryState | null => {
    if (!activeRoomJid) return null
    return {
      isLoading: mamIsLoading,
      hasQueried: true, // Rooms always have initial history from join
      isHistoryComplete: mamIsHistoryComplete,
      isCaughtUpToLive: mamIsCaughtUpToLive,
      oldestFetchedId: mamOldestFetchedId,
      forwardGapTimestamp: activeRoomGaps?.at(-1)?.start,
      gaps: activeRoomGaps,
      error: mamError,
    }
  }, [activeRoomJid, mamIsLoading, mamIsHistoryComplete, mamIsCaughtUpToLive, mamOldestFetchedId, activeRoomGaps, mamError])

  // Get typing users for the active room as an array
  const activeTypingUsers = useMemo(() => {
    if (!activeRoomMeta?.typingUsers || activeRoomMeta.typingUsers.size === 0) {
      return EMPTY_TYPING_ARRAY
    }
    return Array.from(activeRoomMeta.typingUsers)
  }, [activeRoomMeta?.typingUsers])

  // --- Actions (all stable callbacks) ---

  const markAsRead = useRoomStore((s) => s.markAsRead)
  const clearFirstNewMessageId = useRoomStore((s) => s.clearFirstNewMessageId)
  const resyncDividerToReadPointer = useRoomStore((s) => s.resyncDividerToReadPointer)
  const advanceReadPointer = useRoomStore((s) => s.advanceReadPointer)

  const joinRoom = useCallback(
    async (roomJid: string, nickname: string, options?: { maxHistory?: number; password?: string; knownFeatures?: RoomFeatures | null }) => {
      await client.rooms.joinRoom(roomJid, nickname, options)
    },
    [client]
  )

  const joinResult = useCallback(
    async (roomJid: string): Promise<void> => {
      await client.rooms.joinResult(roomJid)
    },
    [client],
  )

  const changeNick = useCallback(
    async (roomJid: string, newNick: string): Promise<void> => {
      await client.rooms.changeNick(roomJid, newNick)
    },
    [client],
  )

  // Pre-join room inspection + real-JID-exposure acknowledgement (issue #37)
  const getRoomInfo = useCallback(
    async (roomJid: string): Promise<RoomFeatures | null> => client.rooms.queryRoomFeatures(roomJid),
    [client]
  )
  const acknowledgeNonAnonymousRoom = useCallback((roomJid: string) => {
    roomStore.getState().acknowledgeNonAnonymousRoom(roomJid)
  }, [])
  const isNonAnonymousRoomAcknowledged = useCallback(
    (roomJid: string) => roomStore.getState().isNonAnonymousRoomAcknowledged(roomJid),
    []
  )

  const sendMessage = useCallback(
    async (
      roomJid: string,
      body: string,
      // XEP-0461 §4: a reply in a room names the occupant it answers, so `to`
      // is required here even though the protocol leaves it optional.
      options?: RoomSendMessageOptions
    ): Promise<string> => {
      return await client.messages.sendMessage(roomJid, body, options)
    },
    [client]
  )

  const sendWhisper = useCallback(
    async (roomJid: string, nick: string, body: string, options?: { attachment?: FileAttachment }): Promise<string> => {
      return options ? await client.rooms.sendWhisper(roomJid, nick, body, options) : await client.rooms.sendWhisper(roomJid, nick, body)
    },
    [client]
  )

  const sendReaction = useCallback(
    async (roomJid: string, target: RoomMessageTarget, emojis: string[]) => {
      await client.messages.sendReaction(roomJid, target, emojis)
    },
    [client]
  )

  const sendCorrection = useCallback(
    async (roomJid: string, target: ChatMessageTarget, newBody: string, attachment?: FileAttachment) => {
      await client.messages.sendCorrection(roomJid, target, newBody, attachment)
    },
    [client]
  )

  const retractMessage = useCallback(
    async (roomJid: string, target: RoomMessageTarget) => {
      await client.messages.sendRetraction(roomJid, target)
    },
    [client]
  )

  const sendChatState = useCallback(
    async (roomJid: string, state: ChatStateNotification, onWritten?: () => void) => {
      await client.messages.sendChatState(roomJid, state, onWritten)
    },
    [client]
  )

  const sendWhisperChatState = useCallback(
    async (roomJid: string, nick: string, state: ChatStateNotification) => {
      await client.rooms.sendWhisperChatState(roomJid, nick, state)
    },
    [client]
  )

  const sendEasterEgg = useCallback(
    async (roomJid: string, animation: string) => {
      await client.messages.sendEasterEgg(roomJid, animation)
    },
    [client]
  )

  const clearAnimation = useCallback(() => {
    roomStore.getState().clearAnimation()
  }, [])

  const setDraft = useCallback((roomJid: string, text: string) => {
    roomStore.getState().setDraft(roomJid, text)
  }, [])

  const getDraft = useCallback((roomJid: string) => {
    return roomStore.getState().getDraft(roomJid)
  }, [])

  const clearDraft = useCallback((roomJid: string) => {
    roomStore.getState().clearDraft(roomJid)
  }, [])

  /**
   * Fetch older room history (pagination) - for lazy loading on scroll up.
   */
  const fetchOlderHistory = useMemo(
    () =>
      createFetchOlderHistory({
        getActiveId: () => roomStore.getState().activeRoomJid,
        isValidTarget: (id) => {
          const room = roomStore.getState().rooms.get(id)
          return !!room && !room.isQuickChat
        },
        getTargetGeneration: id => {
          const { store, entity } = roomReadStateGeneration(id)
          return `${store}:${entity}`
        },
        getMAMState: (id) => roomStore.getState().getRoomMAMQueryState(id),
        setMAMLoading: (id, loading) => roomStore.getState().setRoomMAMLoading(id, loading),
        loadFromCache: (id, limit) => roomStore.getState().loadOlderMessagesFromCache(id, limit),
        isVisible: message => !isSpamModerated(message),
        getOldestTimestamp: id => roomStore.getState().messages.get(id)?.[0]?.timestamp,
        getOldestMessageId: (id) => pickOldestArchiveId(roomStore.getState().messages.get(id) ?? []),
        clearInvalidArchiveCursor: (id, cursor) => roomStore.getState().clearMessageStanzaId(id, cursor),
        queryMAM: async (id, beforeId) => {
          return client.messages.queryRoomMAM({ roomJid: id, before: beforeId })
        },
        errorLogPrefix: 'Failed to fetch older room history',
      }),
    [client]
  )

  /**
   * Continue forward MAM catch-up for the active room ("Load missing
   * messages"). Used when a previous catch-up was incomplete (gap marker
   * visible). Cursor policy in createContinueCatchUp.
   */
  const continueRoomCatchUp = useMemo(
    () =>
      createContinueCatchUp({
        getActiveId: () => roomStore.getState().activeRoomJid,
        getMAMState: (id) => roomStore.getState().getRoomMAMQueryState(id),
        setMAMLoading: (id, loading) => roomStore.getState().setRoomMAMLoading(id, loading),
        loadFromCache: (id, limit) => roomStore.getState().loadMessagesFromCache(id, { limit }),
        getMessages: (id) => roomStore.getState().messages.get(id) ?? [],
        isAtLiveEdge: (id) => roomStore.getState().windowAtLiveEdge.get(id) !== false,
        getGaps: (id) => getGapList(roomStore.getState().roomGaps, id),
        queryMAM: async (id, options) => {
          await client.messages.queryRoomMAM({ roomJid: id, ...options })
        },
      }),
    [client]
  )

  // Hydrate the resident array with the cache slice CONTAINING a specific message, used by scroll
  // restore / search navigation when the target/anchor isn't in the latest-N slice. Bound to the
  // currently-active room (the one being viewed when restore runs).
  const loadMessagesAround = useCallback(
    (anchorRow: MessageRowRef, signal?: AbortSignal) => {
      const id = roomStore.getState().activeRoomJid
      if (!id) return Promise.resolve([])
      return roomStore.getState().loadMessagesAroundFromCache(id, anchorRow, undefined, signal)
    },
    []
  )

  // Sliding window: load the next-newer cache slice for the active room and append it (evicting
  // the oldest). Driven by the load-newer scroll trigger when the reader scrolls back down.
  const loadNewer = useCallback(() => {
    const id = roomStore.getState().activeRoomJid
    if (!id) return Promise.resolve([])
    return roomStore.getState().loadNewerMessagesFromCache(id)
  }, [])

  // Sliding window: reset the resident window to the newest slice (jump-to-latest affordance).
  // Without a readable cache, the newest messages are only in the archive.
  const recenterToLatest = useCallback(async () => {
    const id = roomStore.getState().activeRoomJid
    if (!id) return
    const fromCache = await roomStore.getState().recenterToLatest(id)
    if (fromCache || connectionStore.getState().status !== 'online') return
    try {
      await client.messages.queryRoomMAM({ roomJid: id })
    } catch (error) {
      logWarn(`Room: fetching the latest messages without a cache failed: ${String(error)}`)
    }
  }, [client])

  // --- Return ---

  // Memoize actions object to prevent re-renders when only state changes
  const actions = useMemo(
    () => ({
      joinRoom,
      joinResult,
      changeNick,
      getRoomInfo,
      acknowledgeNonAnonymousRoom,
      isNonAnonymousRoomAcknowledged,
      markAsRead,
      sendMessage,
      sendWhisper,
      sendReaction,
      sendPoll,
      votePoll,
      closePoll,
      sendCorrection,
      retractMessage,
      moderateMessage,
      sendChatState,
      sendWhisperChatState,
      setRoomNotifyAll,
      setRoomNotifyLevel,
      sendEasterEgg,
      clearAnimation,
      restoreRoomAvatarFromCache,
      setRoomAvatar,
      clearRoomAvatar,
      setDraft,
      getDraft,
      clearDraft,
      clearFirstNewMessageId,
      resyncDividerToReadPointer,
      advanceReadPointer,
      fetchOlderHistory,
      loadMessagesAround,
      loadNewer,
      recenterToLatest,
      continueRoomCatchUp,
      submitRoomConfig,
      setSubject,
      destroyRoom,
      setAffiliation,
      setRole,
    }),
    [
      joinRoom,
      joinResult,
      changeNick,
      getRoomInfo,
      acknowledgeNonAnonymousRoom,
      isNonAnonymousRoomAcknowledged,
      markAsRead,
      sendMessage,
      sendWhisper,
      sendReaction,
      sendPoll,
      votePoll,
      closePoll,
      sendCorrection,
      retractMessage,
      moderateMessage,
      sendChatState,
      sendWhisperChatState,
      setRoomNotifyAll,
      setRoomNotifyLevel,
      sendEasterEgg,
      clearAnimation,
      restoreRoomAvatarFromCache,
      setRoomAvatar,
      clearRoomAvatar,
      setDraft,
      getDraft,
      clearDraft,
      clearFirstNewMessageId,
      resyncDividerToReadPointer,
      advanceReadPointer,
      fetchOlderHistory,
      loadMessagesAround,
      loadNewer,
      recenterToLatest,
      continueRoomCatchUp,
      submitRoomConfig,
      setSubject,
      destroyRoom,
      setAffiliation,
      setRole,
    ]
  )

  // The store can advance before React commits the next list target.
  const clearTargetMessageId = useCallback(() => {
    const state = roomStore.getState()
    if (state.activeRoomJid === activeRoomJid && sameJumpTarget(targetMessageId, state.targetMessageId)) {
      state.setTargetMessageId(null)
    }
  }, [activeRoomJid, targetMessageId])

  // Memoize the entire return value to prevent render loops
  return useMemo(
    () => ({
      // State
      activeRoomJid,
      activeRoom,
      activeMessages,
      activeMessageIngressVersion,
      activeTypingUsers,
      activeAnimation,
      targetMessageId,
      clearTargetMessageId,
      activeHistoryState,
      firstNewMessageRow: activeFirstNewMessageRow,
      firstNewMessageIsProvisional: activeFirstNewMessageIsProvisional,
      firstNewMessageCount: activeFirstNewMessageCount,
      readPointerRow: activeReadPointerRow,
      windowAtLiveEdge: activeWindowAtLiveEdge,

      // Peer positions have row-local subscriptions, not message-list state.
      peerReadMarkers: client.roomReadMarkers,
      // Actions (spread memoized actions)
      ...actions,
    }),
    [
      activeRoomJid,
      activeRoom,
      activeMessages,
      activeMessageIngressVersion,
      activeTypingUsers,
      activeAnimation,
      targetMessageId,
      clearTargetMessageId,
      activeHistoryState,
      activeFirstNewMessageRow,
      activeFirstNewMessageIsProvisional,
      activeFirstNewMessageCount,
      activeReadPointerRow,
      activeWindowAtLiveEdge,
      actions,
      client.roomReadMarkers,
    ]
  )
}
