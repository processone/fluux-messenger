/**
 * Store bindings - wire SDK events to Zustand store updates.
 *
 * This module provides the event-based store binding layer between
 * the SDK's typed event system and the Zustand stores. Instead of
 * modules directly calling store methods, they emit events which
 * these bindings translate into store updates.
 *
 * Benefits:
 * - Clean SDK/React-SDK separation
 * - Bot usage without React
 * - Testable in isolation
 *
 * @packageDocumentation
 * @module Bindings
 */

import { getAvatarStateOwner, occupantAvatarKey, withAvatarIdentity } from '../utils/avatarState'
import type { RoomOccupant } from '../core/types'
import type { SDKEventSource } from '../core/types/eventSource'
// Import concrete store modules rather than the '../stores' barrel: the barrel
// sits in an import cycle with core/, so re-exporting through it makes Rollup
// split the declaration bundle into mutually dependent chunks.
import type { connectionStore } from '../stores/connectionStore'
import type { chatStore } from '../stores/chatStore'
import type { rosterStore } from '../stores/rosterStore'
import { registerRoomOccupantFlusher, type roomStore } from '../stores/roomStore'
import type { eventsStore } from '../stores/eventsStore'
import type { adminStore } from '../stores/adminStore'
import type { blockingStore } from '../stores/blockingStore'
import type { consoleStore } from '../stores/consoleStore'
import type { ignoreStore } from '../stores/ignoreStore'
import {
  isMessageFromIgnoredUser,
  isReplyToIgnoredUser,
  ignoreStore as ignoreStoreInstance,
} from '../stores/ignoreStore'
import { findLastNonIgnoredMessage } from '../stores/shared/lastMessageUtils'
import { recordMessageIngress } from '../stores/shared/messageIngress'
import { hasInboundRecovery } from '../core/modules/inboundRecovery'
import { isMarkerDebugEnabled, markerDebugLog } from '../utils/markerDebug'
import { getBareJid, getLocalPart } from '../core/jid'

const OCCUPANT_FLUSH_DELAY_MS = 16

/**
 * Store references for binding SDK events.
 * Uses the vanilla Zustand store getState() pattern.
 */
export interface StoreRefs {
  connection: ReturnType<typeof connectionStore.getState>
  chat: ReturnType<typeof chatStore.getState>
  roster: ReturnType<typeof rosterStore.getState>
  room: ReturnType<typeof roomStore.getState>
  events: ReturnType<typeof eventsStore.getState>
  admin: ReturnType<typeof adminStore.getState>
  blocking: ReturnType<typeof blockingStore.getState>
  console: ReturnType<typeof consoleStore.getState>
  ignore: ReturnType<typeof ignoreStore.getState>
}

/**
 * Unsubscribe function returned by createStoreBindings.
 */
export type UnsubscribeBindings = () => void

/**
 * Create store bindings that wire SDK events to Zustand stores.
 *
 * XMPPClient installs these bindings for both React and non-React consumers.
 *
 * After a room is joined, non-self occupant upserts are queued for a 16 ms
 * timer and applied in wire order through one store update per room. Initial
 * join and self presence remain synchronous at this binding boundary. Room
 * lifecycle transitions and operations requiring current occupant identity
 * (including protocol actions, message previews, and ignore recalculation)
 * flush the relevant room before proceeding. Asynchronous avatar completion
 * waits for the pending batch; unrelated events do not flush it.
 *
 * Contact presence aggregates immediately for protocol getContact reads and publishes
 * to UI subscribers in a 16 ms batch. Membership/name/error mutations are ordering
 * barriers; avatar completion joins the pending contact. Replacement/account reset
 * cancels pending presence. Cleanup flushes accepted presence.
 *
 * The returned function removes subscriptions and flushes accepted upserts.
 * Its `flushOccupants(roomJid?)` method commits one room or all rooms immediately.
 * Its `waitForOccupants(roomJid)` method waits for that room's currently queued
 * batch without forcing a flush.
 *
 * @param client - The SDK event source to bind to
 * @param getStores - Function that returns current store state (called lazily)
 * @returns Cleanup function with occupant flush and wait methods
 *
 * @example
 * ```typescript
 * declare const stores: StoreRefs
 *
 * const unsubscribe = createStoreBindings(client, () => stores)
 *
 * // Clean up on unmount
 * unsubscribe()
 * ```
 */
export function createStoreBindings(
  client: SDKEventSource,
  getStores: () => StoreRefs,
): UnsubscribeBindings & {
  flushOccupants: (roomJid?: string) => void
  waitForOccupants: (roomJid: string) => Promise<void>
} {
  const avatarState = getAvatarStateOwner(client)
  const unsubscribers: Array<() => void> = []

  // Keep every upsert in wire order: intermediate identity/avatar transitions
  // populate caches even when a later presence replaces the same nick.
  const pendingOccupants = new Map<string, {
    occupants: RoomOccupant[]
    committed: Promise<void>
    resolve: () => void
  }>()
  let occupantFlushTimer: ReturnType<typeof setTimeout> | null = null
  const flushOccupants = (roomJid?: string) => {
    const batches = roomJid === undefined
      ? [...pendingOccupants]
      : pendingOccupants.has(roomJid) ? [[roomJid, pendingOccupants.get(roomJid)!] as const] : []
    for (const [jid] of batches) pendingOccupants.delete(jid)
    if (pendingOccupants.size === 0 && occupantFlushTimer !== null) {
      clearTimeout(occupantFlushTimer)
      occupantFlushTimer = null
    }
    for (const [jid, batch] of batches) {
      getStores().room.batchAddOccupants(jid, batch.occupants)
      batch.resolve()
    }
  }
  const waitForOccupants = (roomJid: string) =>
    pendingOccupants.get(roomJid)?.committed ?? Promise.resolve()
  let unregisterOccupantFlusher: (() => void) | undefined
  unsubscribers.push(() => flushOccupants())
  unsubscribers.push(() => unregisterOccupantFlusher?.())

  // Helper to subscribe and track for cleanup
  const on = <K extends Parameters<typeof client.subscribe>[0]>(
    event: K,
    handler: Parameters<typeof client.subscribe<K>>[1]
  ) => {
    const unsub = client.subscribe(event, handler)
    unsubscribers.push(unsub)
  }

  // ============================================================================
  // Connection Events
  // ============================================================================

  // Lifecycle status/error/JID are owned by the connection machine. Discovery
  // diagnostics arrive separately in the SDK event and belong to this binding.
  on('connection:status', ({ status, discoveryFailure }) => {
    if (status !== 'online') {
      flushOccupants()
      getStores().roster.flushPresence()
    }
    getStores().connection.setDiscoveryFailure(status === 'error' ? discoveryFailure ?? null : null)
  })

  on('connection:server-info', ({ info }) => {
    const stores = getStores()
    stores.connection.setServerInfo(info)
  })

  on('connection:http-upload-service', ({ service }) => {
    const stores = getStores()
    stores.connection.setHttpUploadService(service)
  })

  on('connection:history-search', ({ supported }) => {
    const stores = getStores()
    stores.connection.setMAMFulltextSearch(supported)
  })

  on('connection:own-avatar', ({ avatar, hash }) => {
    const stores = getStores()
    stores.connection.setOwnAvatar(avatar, hash ?? undefined)
  })

  on('connection:own-nickname', ({ nickname }) => {
    const stores = getStores()
    stores.connection.setOwnNickname(nickname)
  })

  on('connection:own-profile', ({ details }) => {
    const stores = getStores()
    stores.connection.setOwnProfileDetails(details)
  })

  on('connection:own-resource', (payload) => {
    const stores = getStores()
    stores.connection.updateOwnResource(
      payload.resource,
      payload.show,
      payload.priority,
      payload.status,
      payload.lastInteraction,
      payload.client
    )
  })

  on('connection:own-resource-offline', ({ resource }) => {
    const stores = getStores()
    stores.connection.removeOwnResource(resource)
  })

  on('connection:webpush-services', ({ services }) => {
    const stores = getStores()
    // Set both fields atomically so subscribeWithSelector fires once with
    // consistent {services, status} — two separate set() calls can cause
    // the subscription to see services updated but status still stale,
    // skipping the registration trigger.
    stores.connection.setWebPushServicesAndStatus(
      services,
      services.length > 0 ? 'available' : 'unavailable'
    )
  })

  on('connection:webpush-status', ({ status }) => {
    const stores = getStores()
    stores.connection.setWebPushStatus(status)
  })

  on('connection:push-status', ({ status }) => {
    const stores = getStores()
    stores.connection.setPushStatus(status)
  })

  // ============================================================================
  // Chat Events (1:1 Messaging)
  // ============================================================================

  on('chat:message', ({ message, isLiveArrival, resentAfterResume }) => {
    const stores = getStores()
    stores.chat.addMessage(message, {
      onAccepted: () => recordMessageIngress('chat', message.conversationId),
      isLiveArrival,
      resentAfterResume,
    })
  })

  on('chat:conversation', ({ conversation }) => {
    const stores = getStores()
    stores.chat.addConversation(conversation)
  })

  on('chat:conversation-name', ({ conversationId, name }) => {
    const stores = getStores()
    stores.chat.updateConversationName(conversationId, name)
  })

  on('chat:typing', ({ conversationId, jid, isTyping }) => {
    const stores = getStores()
    stores.chat.setTyping(conversationId, jid, isTyping)
  })

  on('room:typing', ({ roomJid, nick, isTyping }) => {
    const stores = getStores()
    stores.room.setTyping(roomJid, nick, isTyping)
  })

  on('chat:reactions', ({ conversationId, messageId, target, reactorJid, emojis, timestamp, unauthenticated }) => {
    const stores = getStores()
    stores.chat.updateReactions(conversationId, target ?? messageId, reactorJid, emojis, timestamp?.getTime(), unauthenticated)
  })

  on('chat:message-updated', ({ conversationId, messageId, target, updates, correctionActor, onCorrectionMissing, onCorrectionResolved, unauthenticated }) => {
    const stores = getStores()
    if (unauthenticated && updates.linkPreview) stores.chat.updateLinkPreview(conversationId, target ?? messageId, updates.linkPreview, true)
    else if (correctionActor && (onCorrectionMissing || onCorrectionResolved)) stores.chat.updateMessage(conversationId, target ?? messageId, updates, undefined, correctionActor, onCorrectionMissing, onCorrectionResolved)
    else if (correctionActor) stores.chat.updateMessage(conversationId, target ?? messageId, updates, undefined, correctionActor)
    else stores.chat.updateMessage(conversationId, target ?? messageId, updates)
  })

  on('chat:retraction-pending', event => {
    const { conversationId, targetId, actorJid, unauthenticated } = event
    getStores().chat.recordPendingRetraction(conversationId, targetId, actorJid,
      hasInboundRecovery(event) ? event : undefined, unauthenticated)
  })

  on('room:retraction-pending', event => {
    const { roomJid, targetId, actorJid, actorOccupantId, isPrivate } = event
    const stores = getStores()
    if (hasInboundRecovery(event)) stores.room.recordPendingRetraction(roomJid, targetId, actorJid, actorOccupantId, undefined, event, isPrivate)
    else if (isPrivate) stores.room.recordPendingRetraction(roomJid, targetId, actorJid, actorOccupantId, undefined, undefined, isPrivate)
    else stores.room.recordPendingRetraction(roomJid, targetId, actorJid, actorOccupantId)
  })

  on('message:security-updated', ({ conversationId, messageId, securityContext, body }) => {
    const stores = getStores()
    stores.chat.updateMessage(conversationId, messageId, {
      securityContext,
      ...(body !== undefined && { body }),
    })
  })

  on('chat:message-error', ({ conversationId, messageId, error }) => {
    const stores = getStores()
    stores.chat.updateMessage(conversationId, messageId, { deliveryError: error })
  })

  on('chat:message-unconfirmed', ({ conversationId, messageId, onSettled }) => {
    void getStores().chat.markUnconfirmedDelivery(conversationId, messageId).then(onSettled, () => onSettled(false))
  })

  on('chat:animation', ({ conversationId, animation, senderJid }) => {
    const stores = getStores()
    // Only auto-play in the active conversation; inactive eggs are surfaced by
    // useEasterEggNotifications (toast + pending-egg store) and played on open.
    if (stores.chat.activeConversationId === conversationId) {
      // Name the sender on the overlay, but not for our own outgoing egg.
      const isOwn = getBareJid(senderJid) === getBareJid(stores.connection.jid ?? '')
      stores.chat.triggerAnimation(conversationId, animation, isOwn ? undefined : getLocalPart(senderJid))
    }
  })

  on('read:displayed-synced', ({ conversationId, stanzaId }) => {
    const stores = getStores()
    const isRoom = stores.room.rooms.has(conversationId)
    // XEP-0490 read-position from another of our own devices. This advances the read pointer,
    // from which the unread divider (firstNewMessageId) is derived — so a sync landing on/just
    // before a conversation the user is entering can shrink or erase the divider and flip the
    // message-list scroll branch (scroll-to-marker → scroll-to-bottom). Log before→after so the
    // [MDS] line sits inline with the [Scroll]/[Nav] trace at the moment it mutates the marker.
    if (isMarkerDebugEnabled()) {
      const beforeSeen = isRoom
        ? stores.room.roomMeta.get(conversationId)?.readPointer?.identity.messageId
        : stores.chat.conversationMeta.get(conversationId)?.readPointer?.identity.messageId
      const isActive = isRoom
        ? stores.room.activeRoomJid === conversationId
        : stores.chat.activeConversationId === conversationId
      if (isRoom) stores.room.applyRemoteDisplayed(conversationId, stanzaId)
      else stores.chat.applyRemoteDisplayed(conversationId, stanzaId)
      const after = getStores()
      const afterSeen = isRoom
        ? after.room.roomMeta.get(conversationId)?.readPointer?.identity.messageId
        : after.chat.conversationMeta.get(conversationId)?.readPointer?.identity.messageId
      markerDebugLog('read:displayed-synced (remote device)', {
        conversationId, stanzaId, kind: isRoom ? 'room' : 'chat', isActive,
        lastSeenBefore: beforeSeen, lastSeenAfter: afterSeen, advanced: beforeSeen !== afterSeen,
      })
      return
    }
    if (isRoom) {
      stores.room.applyRemoteDisplayed(conversationId, stanzaId)
    } else {
      stores.chat.applyRemoteDisplayed(conversationId, stanzaId)
    }
  })

  on('chat:history-loading', ({ conversationId, isLoading, requestId }) => {
    const stores = getStores()
    stores.chat.setMAMLoading(conversationId, isLoading, requestId)
  })

  on('chat:history-error', ({ conversationId, error, requestId }) => {
    const stores = getStores()
    stores.chat.setMAMError(conversationId, error, requestId)
  })

  on('chat:history-messages', ({ conversationId, messages, page, complete, direction, isFetchLatest, preserveGapMarker, initialBefore, fetchLatestTopId, sawCoverageTop, walkCarriedModifications, initialAfter, walkOldestId, walkOriginTs, healGapsOnly, keepCoverage, resaveFetched }) => {
    const stores = getStores()
    stores.chat.mergeMAMMessages(conversationId, messages, page, complete, direction, { isFetchLatest, preserveGapMarker, extras: { initialBefore, fetchLatestTopId, sawCoverageTop, walkCarriedModifications, initialAfter, walkOldestId, walkOriginTs, healGapsOnly, keepCoverage, resaveFetched } })
  })

  // A purged id-exact anchor (item-not-found degrade): strip the matching
  // startId from the persisted gap so the timestamp fallback can progress.
  on('chat:history-anchor-purged', ({ conversationId, after }) => {
    const stores = getStores()
    stores.chat.clearConversationGapAnchor(conversationId, after)
  })

  // A purged coverage-record anchor (item-not-found degrade): drop the record
  // so later resumes don't re-anchor on the dead id forever. Guarded on the
  // exact bottomId — a record that already advanced is left untouched.
  on('chat:history-coverage-purged', ({ conversationId, before }) => {
    const stores = getStores()
    stores.chat.clearConversationCoverage(conversationId, before)
  })

  // ============================================================================
  // Room Events (MUC)
  // ============================================================================

  on('room:added', ({ room }) => {
    flushOccupants(room.jid)
    const stores = getStores()
    stores.room.addRoom(room)
  })

  on('room:updated', ({ roomJid, updates }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    stores.room.updateRoom(roomJid, updates)
    if (updates.joined === false) stores.events.clearRoomVoiceRequests(roomJid)
  })

  on('room:removed', ({ roomJid }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    stores.room.removeRoom(roomJid)
    stores.events.clearRoomVoiceRequests(roomJid)
  })

  on('room:joined', ({ roomJid, joined }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    stores.room.setRoomJoined(roomJid, joined)
    if (joined) stores.events.removeMucInvitation(roomJid)
    else stores.events.clearRoomVoiceRequests(roomJid)
  })

  on('room:occupant-joined', ({ roomJid, occupant }) => {
    const stores = getStores()
    const room = stores.room.getRoom(roomJid)
    if (room?.joined && occupant.nick !== room.nickname) {
      unregisterOccupantFlusher ??= registerRoomOccupantFlusher(stores.room.getRoom, flushOccupants)
      let batch = pendingOccupants.get(roomJid)
      if (!batch) {
        let resolve!: () => void
        const committed = new Promise<void>(done => { resolve = done })
        batch = { occupants: [], committed, resolve }
        pendingOccupants.set(roomJid, batch)
      }
      batch.occupants.push(occupant)
      if (occupantFlushTimer === null) occupantFlushTimer = setTimeout(() => flushOccupants(), OCCUPANT_FLUSH_DELAY_MS)
    } else {
      // Initial join and self presence retain their synchronous store contract.
      flushOccupants(roomJid)
      stores.room.addOccupant(roomJid, occupant)
    }
    if (occupant.role !== 'visitor') stores.events.removeVoiceRequestsForOccupant(roomJid, occupant.nick)
  })

  on('room:occupants-batch', ({ roomJid, occupants }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    stores.room.batchAddOccupants(roomJid, occupants)
  })

  on('room:occupant-left', ({ roomJid, nick }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    stores.room.removeOccupant(roomJid, nick)
    stores.events.removeVoiceRequestsForOccupant(roomJid, nick)
  })

  // Coalesce per-occupant avatar resolutions into one store write per room.
  // Joining a large room fires one async avatar fetch per occupant; writing each
  // resolution individually replaces the occupants Map N times in a burst and
  // re-renders every room subscriber once per avatar (render storm on join).
  const AVATAR_FLUSH_DELAY_MS = 200
  const pendingOccupantAvatars = new Map<string, Map<string, {
    nick?: string
    occupantId?: string
    avatar: string | null
    avatarHash: string | null
    current?: () => boolean
  }>>()
  let avatarFlushTimer: ReturnType<typeof setTimeout> | null = null

  const flushOccupantAvatars = () => {
    avatarFlushTimer = null
    const stores = getStores()
    for (const [roomJid, byIdentity] of pendingOccupantAvatars) {
      flushOccupants(roomJid)
      const avatars = [...byIdentity.values()].filter(avatar => !avatar.current || avatar.current())
        .map(({ current: _current, ...avatar }) => avatar)
      if (avatars.length > 0) stores.room.updateOccupantAvatars(roomJid, avatars)
    }
    pendingOccupantAvatars.clear()
  }

  on('room:occupant-avatar', ({ roomJid, nick, occupantId, avatar, avatarHash }) => {
    let byIdentity = pendingOccupantAvatars.get(roomJid)
    if (!byIdentity) {
      byIdentity = new Map()
      pendingOccupantAvatars.set(roomJid, byIdentity)
    }
    // Prefer the stable occupant-id as the coalescing key. Restored offline
    // identities deliberately have no nick, while live updates carry both.
    const identityKey = occupantId ? `id:${occupantId}` : `nick:${nick ?? ''}`
    const previous = byIdentity.get(identityKey)
    const occupant = nick ? getStores().room.getRoom(roomJid)?.occupants.get(nick) : undefined
    const snapshot = avatarState?.snapshot([
      occupantAvatarKey(roomJid, nick ?? '', occupant?.jid, occupantId),
      occupantAvatarKey(roomJid, nick ?? '', undefined, occupantId),
      `${roomJid}/${nick ?? ''}`,
    ])
    let version = snapshot?.(occupantAvatarKey(roomJid, nick ?? '', occupant?.jid, occupantId), avatarHash ?? undefined)
    if (version && snapshot) {
      version = withAvatarIdentity(version, snapshot(occupantAvatarKey(roomJid, nick ?? '', undefined, occupantId), avatarHash ?? undefined))
      if (nick) version = withAvatarIdentity(version, snapshot(`${roomJid}/${nick}`, avatarHash ?? undefined))
    }
    byIdentity.set(identityKey, {
      ...previous,
      ...(nick !== undefined && { nick }),
      ...(occupantId !== undefined && { occupantId }),
      avatar,
      avatarHash,
      ...(version && { current: version.current }),
    })
    if (avatarFlushTimer === null) {
      avatarFlushTimer = setTimeout(flushOccupantAvatars, AVATAR_FLUSH_DELAY_MS)
    }
  })

  unsubscribers.push(() => {
    if (avatarFlushTimer !== null) {
      clearTimeout(avatarFlushTimer)
      avatarFlushTimer = null
    }
    pendingOccupantAvatars.clear()
  })

  on('room:self-occupant', ({ roomJid, occupant }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    const previousRole = stores.room.getRoom(roomJid)?.selfOccupant?.role
    stores.room.setSelfOccupant(roomJid, occupant)
    if (occupant.role !== previousRole) stores.events.clearRoomVoiceRequests(roomJid)
  })

  on('room:message', ({ roomJid, message, isLiveArrival, incrementUnread, incrementMentions, treatDelayedAsNew }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    const ignoredUsers = stores.ignore.getIgnoredForRoom(roomJid)
    const nickToJidCache = stores.room.getRoom(roomJid)?.nickToJidCache
    // Suppress notifications for ignored users and replies quoting them
    const doNotNotify =
      isMessageFromIgnoredUser(ignoredUsers, message, nickToJidCache) ||
      isReplyToIgnoredUser(ignoredUsers, message.replyTo, nickToJidCache)
    stores.room.addMessage(roomJid, message, {
      onAccepted: () => recordMessageIngress('room', roomJid),
      isLiveArrival,
      incrementUnread: incrementUnread && !doNotNotify,
      incrementMentions: incrementMentions && !doNotNotify,
      treatDelayedAsNew,
    })
  })

  on('room:whisper', ({ roomJid, message, incrementUnread, incrementMentions }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    const ignoredUsers = stores.ignore.getIgnoredForRoom(roomJid)
    const nickToJidCache = stores.room.getRoom(roomJid)?.nickToJidCache
    // Suppress notifications for ignored occupants and replies quoting them
    const doNotNotify =
      isMessageFromIgnoredUser(ignoredUsers, message, nickToJidCache) ||
      isReplyToIgnoredUser(ignoredUsers, message.replyTo, nickToJidCache)
    // Whispers are locally durable: addMessage persists + indexes them like any message.
    stores.room.addMessage(roomJid, message, {
      onAccepted: () => recordMessageIngress('room', roomJid),
      isLiveArrival: true,
      incrementUnread: !!incrementUnread && !doNotNotify,
      incrementMentions: !!incrementMentions && !doNotNotify,
    })
  })

  on('room:message-updated', ({ roomJid, messageId, target, updates, correctionActor, onCorrectionMissing, onCorrectionResolved }) => {
    const stores = getStores()
    // A correction's target is the whole original row the sender resolved.
    const original = target && 'roomJid' in target ? target : undefined
    if (correctionActor && (onCorrectionMissing || onCorrectionResolved)) stores.room.updateMessage(roomJid, messageId, updates, undefined, original, correctionActor, onCorrectionMissing, onCorrectionResolved)
    else if (correctionActor) stores.room.updateMessage(roomJid, messageId, updates, undefined, original, correctionActor)
    else stores.room.updateMessage(roomJid, target ?? messageId, updates)
  })

  on('room:reactions', ({ roomJid, messageId, target, whisper, reactorNick, emojis }) => {
    const stores = getStores()
    stores.room.updateReactions(roomJid, target ?? messageId, reactorNick, emojis, whisper && { isPrivate: true, ...whisper })
  })

  on('room:poll-vote', ({ roomJid, messageId, emojis }) => {
    const stores = getStores()
    // Preserve banner acknowledgement while any reaction remains, even a non-poll emoji.
    if (emojis.length > 0) {
      stores.room.recordPollVote(roomJid, messageId)
    } else {
      stores.room.removePollVote(roomJid, messageId)
    }
  })

  on('room:subject', ({ roomJid, subject }) => {
    const stores = getStores()
    stores.room.updateRoom(roomJid, { subject })
  })

  on('room:bookmark', ({ roomJid, bookmark }) => {
    const stores = getStores()
    stores.room.setBookmark(roomJid, bookmark)
  })

  on('room:bookmark-removed', ({ roomJid }) => {
    const stores = getStores()
    stores.room.removeBookmark(roomJid)
  })

  on('room:animation', ({ roomJid, animation, senderNick }) => {
    const stores = getStores()
    if (stores.room.activeRoomJid === roomJid) {
      // Name the sender on the overlay, but not for our own outgoing egg
      // (own sends carry an empty nick; a reflection carries our own nick).
      const ownNick = stores.room.rooms.get(roomJid)?.nickname
      const isOwn = !senderNick || senderNick === ownNick
      stores.room.triggerAnimation(roomJid, animation, isOwn ? undefined : senderNick)
    }
  })

  on('room:history-loading', ({ roomJid, isLoading, requestId }) => {
    const stores = getStores()
    stores.room.setRoomMAMLoading(roomJid, isLoading, requestId)
  })

  on('room:history-error', ({ roomJid, error, requestId }) => {
    const stores = getStores()
    stores.room.setRoomMAMError(roomJid, error, requestId)
  })

  on('room:history-messages', ({ roomJid, messages, page, complete, direction, preserveGapMarker, isFetchLatest, emptyRoomArchive, initialBefore, fetchLatestTopId, sawCoverageTop, walkCarriedModifications, initialAfter, walkOldestId, walkOriginTs, healGapsOnly, keepCoverage, resaveFetched }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    stores.room.mergeRoomMAMMessages(roomJid, messages, page, complete, direction, { isFetchLatest, preserveGapMarker, extras: { emptyRoomArchive, initialBefore, fetchLatestTopId, sawCoverageTop, walkCarriedModifications, initialAfter, walkOldestId, walkOriginTs, healGapsOnly, keepCoverage, resaveFetched } })
  })

  // Room twin of chat:mam-anchor-purged (see above).
  on('room:history-anchor-purged', ({ roomJid, after }) => {
    const stores = getStores()
    stores.room.clearRoomGapAnchor(roomJid, after)
  })

  // Room twin of chat:mam-coverage-purged (see above).
  on('room:history-coverage-purged', ({ roomJid, before }) => {
    const stores = getStores()
    stores.room.clearRoomCoverage(roomJid, before)
  })

  on('room:members', ({ roomJid, members }) => {
    flushOccupants(roomJid)
    const stores = getStores()
    stores.room.mergeRoomMembers(roomJid, members, (jid) => {
      return stores.roster.getContact(jid)?.avatar ?? null
    })
  })

  on('room:affiliation-changed', ({ roomJid, userJid, affiliation }) => {
    const stores = getStores()
    stores.room.updateMemberAffiliation(roomJid, userJid, affiliation)
  })

  // ============================================================================
  // Roster Events
  // ============================================================================

  on('contacts:loaded', ({ contacts }) => {
    const stores = getStores()
    stores.roster.setContacts(contacts)
  })

  on('contacts:contact', ({ contact }) => {
    const stores = getStores()
    stores.roster.addOrUpdateContact(contact)
  })

  on('contacts:contact-updated', ({ jid, updates }) => {
    const stores = getStores()
    stores.roster.updateContact(jid, updates)
  })

  on('contacts:contact-removed', ({ jid }) => {
    const stores = getStores()
    stores.roster.removeContact(jid)
  })

  on('contacts:presence', (payload) => {
    const stores = getStores()
    stores.roster.queuePresence(
      payload.fullJid,
      payload.show,
      payload.priority,
      payload.statusMessage,
      payload.lastInteraction,
      payload.client
    )
  })

  on('contacts:presence-offline', ({ fullJid }) => {
    const stores = getStores()
    stores.roster.queuePresenceRemoval(fullJid)
  })

  on('contacts:presence-error', ({ jid, error }) => {
    const stores = getStores()
    stores.roster.setPresenceError(jid, error)
  })

  on('contacts:avatar', ({ jid, avatar, avatarHash }) => {
    const stores = getStores()
    stores.roster.queueAvatar(jid, avatar, avatarHash)
  })

  // ============================================================================
  // Events Store (Notifications)
  // ============================================================================

  on('events:subscription-request', ({ from }) => {
    const stores = getStores()
    stores.events.addSubscriptionRequest(from)
  })

  on('events:subscription-request-removed', ({ from }) => {
    const stores = getStores()
    stores.events.removeSubscriptionRequest(from)
  })

  on('events:stranger-message', ({ from, body }) => {
    const stores = getStores()
    stores.events.addStrangerMessage(from, body)
  })

  on('events:stranger-messages-removed', ({ from }) => {
    const stores = getStores()
    stores.events.removeStrangerMessages(from)
  })

  on('events:voice-request', (request) => getStores().events.addVoiceRequest(request))
  on('events:voice-request-removed', ({ roomJid, id }) => getStores().events.removeVoiceRequest(roomJid, id))
  on('events:voice-request-status', ({ roomJid, ...status }) => getStores().events.setVoiceRequestStatus(roomJid, status))
  on('events:voice-requests-cleared', () => getStores().events.clearVoiceRequests())

  on('events:room-invitation', (payload) => {
    const stores = getStores()
    if (stores.room.getRoom(payload.roomJid)?.joined) return
    stores.events.addMucInvitation(
      payload.roomJid,
      payload.from,
      payload.reason,
      payload.password,
      payload.isDirect,
      payload.isQuickChat
    )
  })

  on('events:room-invitation-removed', ({ roomJid }) => {
    const stores = getStores()
    stores.events.removeMucInvitation(roomJid)
  })

  on('events:system-notification', ({ type, title, message }) => {
    const stores = getStores()
    stores.events.addSystemNotification(type, title, message)
  })

  // ============================================================================
  // Blocking Events
  // ============================================================================

  on('blocking:list', ({ jids }) => {
    const stores = getStores()
    stores.blocking.setBlocklist(jids)
  })

  on('blocking:added', ({ jids }) => {
    const stores = getStores()
    stores.blocking.addBlockedJids(jids)
  })

  on('blocking:removed', ({ jids }) => {
    const stores = getStores()
    stores.blocking.removeBlockedJids(jids)
  })

  on('blocking:cleared', () => {
    const stores = getStores()
    stores.blocking.clearBlocklist()
  })

  // ============================================================================
  // Admin Events
  // ============================================================================

  on('admin:is-admin', ({ isAdmin }) => {
    const stores = getStores()
    stores.admin.setIsAdmin(isAdmin)
  })

  on('admin:commands', ({ commands }) => {
    const stores = getStores()
    stores.admin.setCommands(commands)
  })

  on('admin:session', ({ session }) => {
    const stores = getStores()
    stores.admin.setCurrentSession(session)
  })

  on('admin:discovering', ({ isDiscovering }) => {
    const stores = getStores()
    stores.admin.setIsDiscovering(isDiscovering)
  })

  on('admin:executing', ({ isExecuting }) => {
    const stores = getStores()
    stores.admin.setIsExecuting(isExecuting)
  })

  on('admin:vhosts', ({ vhosts }) => {
    const stores = getStores()
    stores.admin.setVhosts(vhosts)
  })

  on('admin:selected-vhost', ({ vhost }) => {
    const stores = getStores()
    stores.admin.setSelectedVhost(vhost)
  })

  on('admin:room-service', ({ mucServiceJid }) => {
    const stores = getStores()
    stores.admin.setMucServiceJid(mucServiceJid)
  })

  on('admin:server-stats', ({ stats }) => {
    const stores = getStores()
    stores.admin.setServerStats(stats)
  })

  // ============================================================================
  // Console Events (optional, for debugging)
  // ============================================================================

  on('console:event', ({ message, category }) => {
    const stores = getStores()
    stores.console.addEvent(message, category)
  })

  on('console:packet', ({ direction, xml }) => {
    const stores = getStores()
    stores.console.addPacket(direction, xml)
  })

  // Recalculate room lastMessage previews when users are un-ignored.
  // NOTE: this subscribes to the module-global ignore singleton, not the injected
  // bundle. Harmless in single-account (the singleton IS client.stores.ignore), but a
  // known direct-global consumer to thread through the bundle for multi-account — see
  // docs/MULTI_ACCOUNT.md §3.1 for why getStores().ignore is NOT the fix.
  let prevIgnoredUsers = ignoreStoreInstance.getState().ignoredUsers
  const unsubIgnore = ignoreStoreInstance.subscribe((state) => {
    const curr = state.ignoredUsers
    if (curr === prevIgnoredUsers) return
    const prev = prevIgnoredUsers
    prevIgnoredUsers = curr

    const stores = getStores()
    // Find rooms where the ignore list changed (user ignored or un-ignored)
    const allRoomJids = new Set([...Object.keys(prev), ...Object.keys(curr)])
    for (const roomJid of allRoomJids) {
      const prevList = prev[roomJid]
      const currList = curr[roomJid]
      if (prevList === currList) continue
      flushOccupants(roomJid)

      // Recalculate lastMessage from in-memory messages
      const room = stores.room.getRoom(roomJid)
      const roomMessages = stores.room.messages.get(roomJid) ?? []
      if (room) {
        const newLast = findLastNonIgnoredMessage(roomMessages, roomJid, room.nickToJidCache)
        if (room.lastMessage && isMessageFromIgnoredUser(currList ?? [], room.lastMessage, room.nickToJidCache)) {
          stores.room.updateRoom(roomJid, { lastMessage: newLast })
        } else if (newLast) {
          stores.room.updateLastMessagePreview(roomJid, newLast)
        }
      }
    }
  })
  unsubscribers.push(unsubIgnore)

  // Return cleanup function
  return Object.assign(() => {
    getStores().roster.flushPresence()
    for (const unsub of unsubscribers) {
      unsub()
    }
    unsubscribers.length = 0
  }, { flushOccupants, waitForOccupants })
}
