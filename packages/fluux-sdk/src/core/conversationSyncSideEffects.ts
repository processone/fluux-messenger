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
  captureReconnectArchiveConfirmation, chatStore, hasPendingReconnectArchiveEdits, trackArchiveReplacement,
} from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { shallow } from 'zustand/shallow'
import { logInfo, logWarn } from './logger'

/** Debounce interval for publishing (ms) */
const PUBLISH_DEBOUNCE_MS = 3_000
const SYNC_RETRY_MS = 30_000
const MAX_SYNC_RETRIES = 3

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

  type Baseline = { snapshot: string; verified?: boolean }
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let baseline: Baseline | undefined
  // The baseline of a session that lost its connection, kept for its resumption.
  let suspendedBaseline: Baseline | undefined
  let pendingListRefresh: object | undefined
  let session = Symbol()
  let operation: 'publish' | 'readback' | undefined
  let needsReadback = false
  let replacement: ReturnType<typeof trackArchiveReplacement> | undefined
  let failures = 0

  function finishReplacement(): void {
    replacement?.finish()
    replacement = undefined
  }

  function snapshotOf(conversations: SyncedConversation[]): string {
    return JSON.stringify(conversations.map(({ jid, archived }) => [jid, archived] as const).sort(([a], [b]) => a.localeCompare(b)))
  }

  function clearTimer(): void {
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = undefined
  }

  function schedulePublish(delayMs = PUBLISH_DEBOUNCE_MS): void {
    clearTimer()
    if (failures > MAX_SYNC_RETRIES) return
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void syncList()
    }, delayMs)
  }

  async function syncList(): Promise<void> {
    const before = baseline
    if (!before || operation || connectionStore.getState().status !== 'online') return

    const { conversationEntities, archivedConversations } = chatStore.getState()
    const conversations = Array.from(conversationEntities.keys(), jid => ({ jid, archived: archivedConversations.has(jid) }))
    const snapshot = snapshotOf(conversations)
    const unchanged = before.snapshot === snapshot
    const hasProtectedEdits = hasPendingReconnectArchiveEdits()
    // A matching notification can be an echo, and a timed-out write may have
    // committed. Read after the write has settled before trusting either case.
    const readback = (hasProtectedEdits || replacement?.hasLaterFlags()) && (needsReadback || (unchanged && !before.verified))
    const confirm = hasProtectedEdits ? captureReconnectArchiveConfirmation(conversations) : undefined
    if (unchanged && !readback) {
      confirm?.()
      finishReplacement()
      return
    }

    const currentSession = session
    operation = readback ? 'readback' : 'publish'
    try {
      if (readback) {
        if (!await client.internal.refreshConversationList('readback')) throw new Error('No current conversation list')
      } else {
        const sent = trackArchiveReplacement(conversations)
        replacement = sent
        await client.internal.conversationSync.publishConversations(conversations)
        if (session !== currentSession) return
        if (baseline === before || baseline?.snapshot === snapshot) {
          baseline = { snapshot }
          confirm?.()
          sent.confirm(conversations)
        }
        // Read back before folding later local or remote archive changes into
        // a new replacement, even if the previous payload was acknowledged.
        needsReadback = hasPendingReconnectArchiveEdits() || sent.hasLaterFlags()
        failures = 0
        logInfo('ConversationSync: published conversation list')
      }
    } catch (err) {
      if (!readback && (err as { name?: unknown } | null)?.name === 'StanzaError') finishReplacement()
      else if (!readback) needsReadback = true
      if (session !== currentSession) return
      failures++
      logWarn(`ConversationSync: ${operation} failed (${failures}): ${err instanceof Error ? err.message : String(err)}`)
      schedulePublish(SYNC_RETRY_MS)
    } finally {
      if (operation === 'publish' && !replacement?.hasLaterFlags()) finishReplacement()
      operation = undefined
      // A debounce may have elapsed during the request. Re-evaluate the latest
      // store state without staging another payload while the wire is busy.
      if (baseline && !debounceTimer) schedulePublish()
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
      failures = 0
      schedulePublish()
    },
    { equalityFn: shallow }
  )

  const unsubscribeListReady = client.internal.on('conversationListReady', (conversations, source) => {
    const snapshot = snapshotOf(conversations)
    const changed = baseline?.snapshot !== snapshot
    // Only the lane's own read can resolve a write interrupted by reconnect.
    const verified = source === 'readback' || (source === 'reconnect' && !needsReadback && operation !== 'publish')
    if (verified) {
      needsReadback = false
      captureReconnectArchiveConfirmation(conversations)()
      replacement?.confirm(conversations)
      if (!replacement?.hasLaterFlags()) finishReplacement()
    }
    baseline = { snapshot, verified }
    if (source || (changed && failures === 0)) schedulePublish()
  })

  function startFreshSession(): void {
    session = Symbol()
    if (operation === 'publish') needsReadback = true
    failures = 0
    baseline = undefined
    suspendedBaseline = undefined
    pendingListRefresh = undefined
    clearTimer()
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
        session = Symbol()
        if (operation === 'publish') needsReadback = true
        failures = 0
        suspendedBaseline = baseline
        baseline = undefined
        clearTimer()
      }
      previousStatus = status
    }
  )

  return () => {
    session = Symbol()
    finishReplacement()
    baseline = undefined
    suspendedBaseline = undefined
    pendingListRefresh = undefined
    unsubscribeStore()
    unsubscribePhase()
    unsubscribeListReady()
    unsubscribeConnection()
    clearTimer()
  }
}
