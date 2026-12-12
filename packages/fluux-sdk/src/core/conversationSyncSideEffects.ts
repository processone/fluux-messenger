/**
 * Conversation sync side effects for debounced PEP publishing.
 *
 * Replacement and baseline rules live in docs/XEP-CONVERSATION_SYNC.md.
 * Debouncing avoids flooding the server during bulk operations such as MAM
 * background sync.
 *
 * @module Core/ConversationSyncSideEffects
 */

import type { SideEffectHost } from './sideEffectHost'
import type { SyncedConversation } from './modules/ConversationSync'
import type { SideEffectsOptions } from './chatSideEffects'
import {
  captureReconnectArchivePublication, chatStore, confirmReconnectArchiveBaseline,
  conversationArchiveSnapshot, hasLatestArchivePublicationInFlight,
} from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { shallow } from 'zustand/shallow'
import { logInfo, logWarn } from './logger'

/** Debounce interval for publishing (ms) */
const PUBLISH_DEBOUNCE_MS = 3_000
/** Delay before retrying a failed publish (ms) */
const PUBLISH_RETRY_MS = 30_000
/** Consecutive failed publishes retried before waiting for the next change */
const MAX_PUBLISH_RETRIES = 3

/**
 * Sets up conversation sync side effects for debounced PEP publishing.
 *
 * Subscribes to chatStore changes (conversationEntities + archivedConversations)
 * and publishes the updated list to PEP with a 3-second debounce. Publishing is
 * disabled until `conversationListReady` supplies a merged server baseline, or
 * a resumed stream restores the baseline of the session it resumes.
 *
 * @param client - The client driving these side effects
 * @param options - Configuration options
 * @returns Unsubscribe function to clean up all subscriptions
 */
export function setupConversationSyncSideEffects(
  client: SideEffectHost,
  options: SideEffectsOptions = {}
): () => void {
  const { debug: _debug = false } = options

  type Baseline = { snapshot: string; conversations: SyncedConversation[]; acknowledgedOrder?: number; readOrder?: number }
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let baseline: Baseline | undefined
  // The baseline of a session that lost its connection, kept for its resumption.
  let suspendedBaseline: Baseline | undefined
  let pendingListRefresh: object | undefined
  let publishSession = Symbol()
  let failedPublishes = 0

  /**
   * Schedule a debounced publish. Resets timer on each call.
   */
  function schedulePublish(delayMs: number = PUBLISH_DEBOUNCE_MS): void {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void doPublish()
    }, delayMs)
  }

  async function doPublish(): Promise<void> {
    const publishingBaseline = baseline
    if (!publishingBaseline || connectionStore.getState().status !== 'online') return

    const { conversationEntities, archivedConversations } = chatStore.getState()
    const conversations = Array.from(conversationEntities.keys()).map(jid => ({
      jid,
      archived: archivedConversations.has(jid),
    }))
    const snapshot = conversationArchiveSnapshot(conversations)
    const needsConfirmation = confirmReconnectArchiveBaseline(publishingBaseline.conversations, publishingBaseline.snapshot, publishingBaseline)
    if (snapshot === publishingBaseline.snapshot && !needsConfirmation) return
    const session = publishSession
    if (hasLatestArchivePublicationInFlight(snapshot, session)) return
    const publication = captureReconnectArchivePublication(conversations, snapshot, session)

    try {
      await client.internal.conversationSync.publishConversations(conversations)
      publication.settle('published')
      if (session !== publishSession || !baseline) return
      if ((baseline === publishingBaseline || baseline.snapshot === snapshot) && publication.order > (baseline.acknowledgedOrder ?? 0)) {
        Object.assign(baseline, { snapshot, conversations, acknowledgedOrder: publication.order, readOrder: undefined })
        confirmReconnectArchiveBaseline(conversations, snapshot, baseline)
      }
      failedPublishes = 0
      logInfo('ConversationSync: published conversation list')
    } catch (err) {
      publication.settle((err as { name?: unknown } | null)?.name === 'StanzaError' ? 'rejected' : 'unanswered')
      if (session !== publishSession) return
      failedPublishes++
      logWarn(`ConversationSync: publish failed (${failedPublishes}): ${err instanceof Error ? err.message : String(err)}`)
      // A later list change schedules its own publish; the retry covers a
      // list that stays unchanged after the failure.
      if (baseline && !debounceTimer && failedPublishes <= MAX_PUBLISH_RETRIES) {
        schedulePublish(PUBLISH_RETRY_MS)
      }
    }
  }

  // Compare the selected references so unrelated updates like typing don't
  // postpone publication or replenish the retry budget.
  const unsubscribeStore = chatStore.subscribe(
    (state) => ({
      entities: state.conversationEntities,
      archived: state.archivedConversations,
    }),
    () => {
      if (!baseline) return
      failedPublishes = 0
      schedulePublish()
    },
    { equalityFn: shallow }
  )

  const unsubscribeListReady = client.internal.on('conversationListReady', (conversations, readOrder) => {
    const snapshot = conversationArchiveSnapshot(conversations)
    // Duplicate notifications must not replace the retry delay with a debounce.
    if (readOrder === undefined && baseline?.snapshot === snapshot &&
      (failedPublishes > 0 || hasLatestArchivePublicationInFlight(snapshot, publishSession))) return
    baseline = { snapshot, conversations, readOrder }
    schedulePublish()
  })

  function startFreshSession(): void {
    publishSession = Symbol()
    failedPublishes = 0
    baseline = undefined
    suspendedBaseline = undefined
    pendingListRefresh = undefined
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }

  // A resumed stream replays the list notifications sent while it was
  // disconnected (XEP-0198), so the session's baseline still holds and the
  // changes made meanwhile are published against it. A resumption without one
  // (the process restarted) fetches the list instead, unless the session
  // lifecycle turns it into a fresh session in the same turn, as it
  // does when the local cache was cleared: that session fetches the list itself.
  function resumeSession(): void {
    baseline = suspendedBaseline
    suspendedBaseline = undefined
    if (baseline) {
      schedulePublish()
      return
    }
    const refresh = {}
    pendingListRefresh = refresh
    queueMicrotask(() => {
      if (pendingListRefresh !== refresh) return
      pendingListRefresh = undefined
      client.internal.refreshConversationList().catch(() => {
        // Best-effort — the next live list or fresh session sets a baseline
      })
    })
  }

  const unsubscribePhase = client.internal.on('sessionPhase', (phase) => {
    if (phase.kind === 'fresh') startFreshSession()
    else resumeSession()
  })

  // On disconnect: disable sync and cancel pending timer
  let previousStatus = connectionStore.getState().status
  const unsubscribeConnection = connectionStore.subscribe(
    (state) => state.status,
    (status) => {
      if (status !== 'online' && previousStatus === 'online') {
        publishSession = Symbol()
        failedPublishes = 0
        suspendedBaseline = baseline
        baseline = undefined
        if (debounceTimer) {
          clearTimeout(debounceTimer)
          debounceTimer = undefined
        }
      }
      previousStatus = status
    }
  )

  return () => {
    publishSession = Symbol()
    baseline = undefined
    suspendedBaseline = undefined
    pendingListRefresh = undefined
    unsubscribeStore()
    unsubscribePhase()
    unsubscribeListReady()
    unsubscribeConnection()
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = undefined
    }
  }
}
