/**
 * Chat-related side effects for lazy MAM loading.
 *
 * Subscribes to active conversation changes and triggers:
 * 1. IndexedDB cache loading (immediate)
 * 2. Background MAM fetch for catch-up (when connected)
 *
 * Uses the session phase (`fresh`) so SM resumptions
 * skip MAM queries entirely — no guard needed.
 *
 * @module Core/ChatSideEffects
 */

import type { SideEffectHost } from './sideEffectHost'
import type { SessionPhase } from './types'
import { chatStore, registerChatReadContextLoader } from '../stores/chatStore'
import { captureStorageScope } from '../utils/storageScope'
import { isMessageCacheAvailable, readChatMessageByArchiveId } from '../utils/messageCache'
import { createChatReadContextQueue } from './chatReadContextQueue'
import { catchUpSeed } from '../stores/shared/messageTimeline'
import { connectionStore } from '../stores/connectionStore'
import { NS_MAM } from './namespaces'
import { logInfo } from './logger'
import { getBareJid, getDomain } from './jid'
import {
  isConnectionError,
  MAM_CACHE_LOAD_LIMIT,
} from '../utils/mamCatchUpUtils'

/**
 * Options for configuring side effects behavior.
 */
export interface SideEffectsOptions {
  /** Whether to enable debug logging */
  debug?: boolean
}

/**
 * Sets up chat-related side effects.
 *
 * Subscribes to `activeConversationId` changes and:
 * 1. Loads messages from IndexedDB cache immediately
 * 2. Triggers background MAM fetch when connected
 *
 * @param client - The client driving these side effects
 * @param options - Configuration options
 * @returns Unsubscribe function to clean up the subscription
 */
export function setupChatSideEffects(
  client: SideEffectHost,
  options: SideEffectsOptions = {},
  readContext?: { onReady?: () => void },
): () => void {
  const { debug = false } = options

  // Track whether we've initiated a fetch for each conversation
  const fetchInitiated = new Set<string>()

  // Epoch ms of the current fresh session's connection (set on a fresh phase). Forward
  // catch-up cursor excludes messages received this session so a live message
  // can't poison it and silently skip the offline gap (parity with rooms / Bug A).
  let sessionStartTime: number | undefined

  const ownsReadContext = () => {
    const connection = connectionStore.getState()
    const jid = client.getJid?.()
    return connection.status === 'online' && !!connection.jid && !!jid && client.isConnected() &&
      getBareJid(jid) === getBareJid(connection.jid) && connection.serverInfo?.features?.includes(NS_MAM) === true
  }
  let unregisterReadContextLoader: (() => void) | undefined
  let contextQueue: ReturnType<typeof createChatReadContextQueue> | undefined
  if (readContext) readContext.onReady = () => contextQueue?.ready()
  const unsubscribeCatchUpContext = readContext && client.internal.mam.shareChatReadContext?.(id => contextQueue?.reconsider(id))
  const unsubscribeMarkerContext = readContext && client.subscribe('read:displayed-synced', ({ conversationId }) => {
    contextQueue?.reconsider(conversationId)
  })
  const unsubscribeCacheHydration = readContext && chatStore.persist.onFinishHydration(() => contextQueue?.reconsider())
  const unsubscribeContextChanges = chatStore.subscribe((state, previous) => {
    const selectionChanged = state.activeConversationId !== previous.activeConversationId ||
      state.activationTarget !== previous.activationTarget || state.activationPending !== previous.activationPending
    const membershipChanged = state.conversationEntities !== previous.conversationEntities
    if (selectionChanged || membershipChanged || state.conversationMeta !== previous.conversationMeta) {
      contextQueue?.reconsider(undefined, membershipChanged || selectionChanged)
    }
  })

  /**
   * Triggers MAM fetch for the active conversation if needed.
   * Shared logic between conversation switch and reconnection.
   */
  async function fetchMAMForConversation(conversationId: string): Promise<void> {
    const conversation = chatStore.getState().conversations.get(conversationId)
    if (!conversation || conversation.type !== 'chat') {
      return
    }

    // Check connection and MAM support (both store status and actual client availability)
    const connectionStatus = connectionStore.getState().status
    const supportsMAM = connectionStore.getState().serverInfo?.features?.includes(NS_MAM) ?? false

    if (connectionStatus !== 'online' || !supportsMAM || !client.isConnected()) {
      if (debug) console.log('[SideEffects] Chat: Skipping MAM (status:', connectionStatus, ', MAM supported:', supportsMAM, ', connected:', client.isConnected(), ')')
      return
    }

    const mamState = chatStore.getState().getMAMQueryState(conversationId)
    if (mamState.isLoading) {
      if (debug) console.log('[SideEffects] Chat: MAM already loading')
      return
    }

    // Mark as initiated BEFORE any state updates
    fetchInitiated.add(conversationId)

    // CRITICAL: Set loading state SYNCHRONOUSLY before starting the MAM query.
    // This prevents a race condition where the scroll handler (checking isLoadingOlder)
    // triggers fetchOlderHistory before the MAM event propagates through React.
    // The MAM module will also emit mam-loading=true, but that's idempotent.
    chatStore.getState().setMAMLoading(conversationId, true)

    logInfo(`Chat: starting MAM sync for ...@${getDomain(conversationId) || '*'}`)

    const endUpdate = connectionStore.getState().beginUpdate([`chat:${conversationId}`, 'messages'])
    try {
      // Load IndexedDB cache first to ensure we have the latest messages
      // before deciding the MAM query direction. Without this, the fresh-phase
      // handler races with the conversation subscriber's cache load, and
      // messages may be empty — causing a backward query instead of a
      // forward catch-up from the newest cached message.
      const latestCached = await chatStore.getState().loadMessagesFromCache(conversationId, { limit: MAM_CACHE_LOAD_LIMIT })

      // Latest-first orchestrator (shared with background sync). Active entity:
      // Phase A only — backward pointer growth would keep-oldest-evict the live
      // edge from the resident window; the activation machinery owns the active
      // deep-pointer UX. See MAM.catchUpConversationHistory.
      const { messages, windowAtLiveEdge } = chatStore.getState()
      const cachedMessages = catchUpSeed(messages.get(conversationId) || [], windowAtLiveEdge.get(conversationId) !== false, latestCached)
      await client.internal.mam.catchUpConversationHistory(conversationId, cachedMessages, { sessionStartTime })
      logInfo('Chat: MAM sync complete')
    } catch (error) {
      // Allow retry on next conversation switch or reconnect
      fetchInitiated.delete(conversationId)

      if (isConnectionError(error)) {
        if (debug) console.log('[SideEffects] Chat: MAM skipped - client disconnected')
      } else {
        console.error('[SideEffects] Chat: MAM fetch failed:', error)
      }
      // Clear loading state on error (MAM module clears it on success)
      chatStore.getState().setMAMLoading(conversationId, false)
    } finally {
      endUpdate()
    }
  }

  // Subscribe to conversation switches
  const unsubscribeConversation = chatStore.subscribe(
    // Selector: only react to activeConversationId changes
    (state) => state.activeConversationId,
    // Handler: runs when activeConversationId changes
    (activeConversationId) => {
      // fetchInitiated is NOT cleared on conversation switch — within the same connected session,
      // MAM catch-up only needs to run once per conversation. It's cleared on disconnect / fresh session.

      if (!activeConversationId) {
        if (debug) console.log('[SideEffects] Chat: No active conversation')
        return
      }

      logInfo(`Chat: switched to conversation ...@${getDomain(activeConversationId) || '*'}`)

      const conversation = chatStore.getState().conversations.get(activeConversationId)
      if (!conversation || conversation.type !== 'chat') {
        if (debug) console.log('[SideEffects] Chat: Conversation not found or not a chat')
        return
      }

      // Run async operations outside the synchronous subscriber
      void (async () => {
        // Step 1: Always load from IndexedDB cache (deduplication is handled by loadMessagesFromCache).
        // This is a fallback for cases where the hook's cache load didn't run (e.g., reconnection).
        if (debug) console.log('[SideEffects] Chat: Loading from cache')
        await chatStore.getState().loadMessagesFromCache(activeConversationId, { limit: MAM_CACHE_LOAD_LIMIT })

        // Step 2: Background MAM fetch (skip if already initiated this session)
        if (fetchInitiated.has(activeConversationId)) {
          if (debug) console.log('[SideEffects] Chat: MAM already initiated for', activeConversationId)
          return
        }

        await fetchMAMForConversation(activeConversationId)
      })()
    },
    { fireImmediately: false }
  )

  // The phase the current session entered; undefined while disconnected.
  let phase: SessionPhase | undefined

  // Fresh session: catch up MAM for the active conversation. A resumed session
  // needs no MAM catch-up: the server replays undelivered stanzas.
  const unsubscribePhase = client.internal.on('sessionPhase', (next) => {
    phase = next
    unregisterReadContextLoader?.()
    const account = captureStorageScope()
    const connectionCurrent = () => phase === next && account.isCurrent() &&
      account.jid === getBareJid(client.getJid?.() ?? '') && ownsReadContext()
    const opening = (id: string) => {
      const state = chatStore.getState()
      return state.activationPending && state.activationTarget === id
    }
    const queue = createChatReadContextQueue({
      current: connectionCurrent,
      marker: id => chatStore.getState().conversationMeta.get(id)?.pendingRemoteDisplayedStanzaId,
      ownsMarker: ({ id, marker }) => {
        const meta = chatStore.getState().conversationMeta.get(id)
        return meta?.pendingRemoteDisplayedStanzaId === marker || meta?.displacedRemoteDisplayedStanzaId === marker
      },
      candidates: () => chatStore.getState().conversationMeta.keys(),
      eligible: id => {
        const state = chatStore.getState()
        return state.conversations.get(id)?.type === 'chat' && !state.archivedConversations.has(id) &&
          state.activeConversationId !== id && !opening(id)
      },
      opening,
      canSpeculate: () => chatStore.persist.hasHydrated() && isMessageCacheAvailable(),
      needsContext: async ({ id, marker }) => await readChatMessageByArchiveId(id, marker) === undefined,
      load: async ({ id, marker }, isCurrent, deadline, controls) =>
        client.internal.mam.loadConversationReadContext?.(id, marker, isCurrent, connectionCurrent, deadline, controls),
      observe: ({ source, stage }) => { if (debug) logInfo(`Chat: read context ${source} ${stage}`) },
    })
    contextQueue = queue
    const unregister = registerChatReadContextLoader(connectionCurrent,
      (id, marker, current, signal, trace) => queue.open({ id, marker }, { current, signal, trace }),
      (id, marker, current, signal) => queue.reserve({ id, marker }, { current, signal }))
    unregisterReadContextLoader = () => {
      if (contextQueue === queue) contextQueue = undefined
      queue.stop()
      unregister()
    }
    if (next.kind === 'resumed') {
      if (debug) console.log('[SideEffects] Chat: SM resumption — skipping MAM catchup')

      // Mark active conversation as already fetched so switching away and back
      // doesn't trigger a redundant MAM query (SM already caught us up)
      const activeConversationId = chatStore.getState().activeConversationId
      if (activeConversationId) {
        fetchInitiated.add(activeConversationId)
      }
      return
    }

    sessionStartTime = Date.now()

    const activeConversationId = chatStore.getState().activeConversationId
    if (activeConversationId) {
      if (debug) console.log('[SideEffects] Chat: Fresh session, catching up active conversation', activeConversationId)

      // Clear all fetch tracking so every conversation gets re-fetched after reconnect
      fetchInitiated.clear()

      // Trigger MAM catch-up for the active conversation
      void fetchMAMForConversation(activeConversationId)
    }
  })

  // Subscribe to connection status changes for typing cleanup only.
  // This fires on both fresh sessions and SM resumption — typing states
  // should always be cleared when going offline.
  // Uses selective subscription to avoid firing on unrelated connectionStore
  // changes (serverInfo, ownAvatar, etc.) during post-connection initialization.
  let previousStatus = connectionStore.getState().status
  const unsubscribeConnection = connectionStore.subscribe(
    (state) => state.status,
    (status) => {
      // When going offline, clear typing states to prevent stale indicators
      // and orphaned typing timeout timers
      if (status !== 'online' && previousStatus === 'online') {
        if (debug) console.log('[SideEffects] Chat: Going offline, clearing typing states')
        chatStore.getState().clearAllTyping()
        phase = undefined
        unregisterReadContextLoader?.()
        fetchInitiated.clear()
      }

      previousStatus = status
    }
  )

  // Subscribe to serverInfo changes (for initial MAM support discovery)
  // When the app auto-selects a conversation during login, serverInfo may not be
  // populated yet. This subscription triggers MAM fetch when MAM becomes available.
  let hadMAMSupport = connectionStore.getState().serverInfo?.features?.includes(NS_MAM) ?? false
  const unsubscribeServerInfo = connectionStore.subscribe(
    (state) => state.serverInfo,
    (serverInfo) => {
      contextQueue?.reconsider()
      const hasMAMSupport = serverInfo?.features?.includes(NS_MAM) ?? false

      // When MAM support is first discovered (wasn't available before, now it is)
      if (hasMAMSupport && !hadMAMSupport) {
        hadMAMSupport = hasMAMSupport

        // Only trigger on fresh sessions
        if (phase?.kind !== 'fresh') return

        const activeConversationId = chatStore.getState().activeConversationId
        if (activeConversationId && !fetchInitiated.has(activeConversationId)) {
          if (debug) console.log('[SideEffects] Chat: MAM support discovered, fetching for active conversation', activeConversationId)
          void fetchMAMForConversation(activeConversationId)
        }
      } else {
        hadMAMSupport = hasMAMSupport
      }
    }
  )

  return () => {
    unregisterReadContextLoader?.()
    unsubscribeConversation()
    unsubscribeContextChanges()
    unsubscribeCatchUpContext?.()
    unsubscribeMarkerContext?.()
    unsubscribeCacheHydration?.()
    unsubscribePhase()
    unsubscribeConnection()
    unsubscribeServerInfo()
  }
}
