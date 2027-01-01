import { AvatarStateOwner } from '../../utils/avatarState'
import { getBareJid, getDomain } from '../jid'
import { resolveDefaultMucNick } from '../nick'
import type { DeferredDecryptEngine } from '../e2ee/deferredDecrypt'
import { captureStorageScope } from '../../utils/storageScope'
import type { Client, Element } from '@xmpp/client'
import type { StoreBindings, ClientEvents, SDKEvents, StorageAdapter, ProxyAdapter, PrivacyOptions, RoomMessage } from '../types'
import type { E2EEManager } from '../e2ee'
import type { PresenceReader } from '../presenceReader'
import type { FastTokenStorageAdapter } from '../fastTokenStorage'

/**
 * Dependencies injected into each module by XMPPClient.
 *
 * Provides access to stores, stanza sending, and event emission
 * without modules needing direct access to the XMPPClient instance.
 *
 * @internal
 */
export interface ModuleDependencies {
  avatarState?: AvatarStateOwner
  stores: StoreBindings | null
  /** Room-only peer marker port; the base must not depend on its concrete module. */
  getRoomReadMarkers?: () => {
    captureReplayBoundary?(): () => boolean
    mayQualify(roomJid: string): boolean
    ensureEligible(roomJid: string): Promise<boolean>
    recordArchiveOrder(roomJid: string, ids: readonly string[], cursor?: { before?: string; after?: string }, replayCurrent?: () => boolean): void
    receive(roomJid: string, stanza: Element, additional?: readonly RoomMessage[], archived?: boolean, replayCurrent?: () => boolean): Promise<void>
  }
  /** Reuse the archive's existing positive purged-anchor classification. */
  lookUpRoomArchiveAnchor?: (roomJid: string, archiveId: string) => Promise<{ kind: 'found' | 'absent' | 'unknown' }>
  flushRoomOccupants?: (roomJid?: string) => void
  waitForRoomOccupants?: (roomJid: string) => Promise<void>
  /**
   * Read surface for presence-machine state. Presence is machine state, not
   * connection-store state, so modules consult it here rather than through the
   * connection store binding. Always provided (defaults to a headless reader).
   */
  presence: PresenceReader
  /** Run beforeWrite synchronously after preflight, immediately before the stream write. */
  sendStanza: (stanza: Element, beforeWrite?: () => void) => Promise<void>
  sendIQ: (iq: Element, timeoutMs?: number) => Promise<Element>
  getCurrentJid: () => string | null
  emit: <K extends keyof ClientEvents>(
    event: K,
    ...args: Parameters<ClientEvents[K]>
  ) => void
  /**
   * Emit SDK events for store bindings.
   * See createStoreBindings for the event-to-store mapping and update timing.
   */
  emitSDK: <K extends keyof SDKEvents>(event: K, payload: SDKEvents[K]) => void
  /** A Retry is sending this chat message. Call the result once it is in the stream, or could not be sent. */
  beginMessageRetry?: (to: string, messageId: string) => (sent: boolean) => void
  /** The underlying xmpp.js client, or null when no session is live. */
  getXmpp: () => Client | null
  /**
   * Storage adapter for session persistence.
   * Used by Connection module for SM state persistence.
   */
  storageAdapter?: StorageAdapter
  /** Stream Management resumption duration to request, in seconds (default 600). */
  streamManagementMaxSeconds?: number
  /** Platform-specific persistence for XEP-0484 FAST authentication tokens. */
  fastTokenStorage?: FastTokenStorageAdapter
  /** Stable XEP-0388 identity used when authenticating and binding FAST tokens. */
  userAgentId?: string
  /**
   * Proxy adapter for WebSocket-to-TCP bridging.
   * Used by Connection module for native TCP/TLS connections.
   */
  proxyAdapter?: ProxyAdapter
  /** Try to restore a previously unreadable chat snapshot before a transport starts. */
  retryUnloadedChatAccount?: (jid: string) => void
  /** Read the current per-account requirement before every new connection attempt; errors fail closed. */
  getMinimumConnectionLevel?: (jid: string) => number
  /**
   * A per-account number the host changes to retire sign-ins already started: an attempt or logout
   * that began under another number sends no credential, even once the same level is readable again.
   */
  getMinimumConnectionRevision?: (jid: string) => number
  /**
   * Register a MAM query collector.
   * The collector will be called for each incoming stanza while active.
   * Returns a function to unregister the collector.
   * Used by MAM module to avoid adding temporary event listeners.
   */
  registerMAMCollector?: (queryId: string, collector: (stanza: Element) => void) => () => void
  /**
   * Privacy options for controlling data exposure.
   * Used by Profile module to control avatar fetching behavior.
   */
  privacyOptions?: PrivacyOptions
  /**
   * Accessor for the end-to-end encryption plugin host. Chat consults it
   * on the send and receive paths to decide whether to encrypt/decrypt.
   * The account's `e2ee:manager-ready` signal marks when the host and its
   * callbacks are ready for plugin registration.
   */
  getE2EEManager?: () => E2EEManager | null
  /** Absent when the host does not offer OMEMO in rooms. */
  requiresRoomOmemo?: (room: string) => boolean
  resolveOmemoRecipients?: (room: string) => Promise<import('../types/room').OmemoRoomRecipients>

  /** Secure account storage for encrypted message outboxes and delivery receipts. */
  getOmemoOutboxStorage?: () => import('../e2ee/PluginStorage').StorageBackend | undefined
  getBurstStorage?: () => import('../e2ee/PluginStorage').StorageBackend | undefined
  assertPlaintextWithoutE2EE?: (peer: string) => void
  /** Bare-account observation must be confirmed before trusting or publishing On. */
  ensureRoomReadSubscription?: (node: string, current: () => boolean, newNode?: boolean, room?: string) => Promise<boolean>
  recoverCorrection?: DeferredDecryptEngine['recoverCorrection']
  /**
   * Pull-based predicate: "is automatic reconnection currently allowed?"
   * Evaluated live at the single reconnect funnel (Connection.attemptReconnect).
   * Keeps the SDK headless — the app wires this to its reconnect-intent flag.
   * Defaults to always-allowed when omitted.
   */
  shouldAutoReconnect?: () => boolean
  /**
   * The server accepted a new password for this account: later authentications
   * of the session (every reconnect) use it instead of the one given at connect.
   * Wired by XMPPClient to the Connection module; used by Profile.changePassword.
   */
  adoptChangedPassword?: (accountJid: string, password: string) => void
}

/**
 * Base class for domain-specific modules in XMPPClient.
 *
 * Each module handles a specific set of XEPs or features and is responsible
 * for processing incoming stanzas related to its domain. Modules are created
 * by XMPPClient during store binding and share common dependencies.
 *
 * @remarks
 * Handling incoming stanzas is opt-in: a module that routes declares `claims`
 * and implements `handle()` (see `StanzaClaimant` in `core/stanzaRouting`), or
 * declares `observes` and implements `observe()` when it only watches. Modules
 * that are purely request/response — Discovery, Profile — declare neither.
 *
 * @example Creating a custom module
 * ```typescript
 * import type { Element } from '@fluux/sdk/xmpp'
 * import { BaseModule } from './BaseModule'
 *
 * class CustomModule extends BaseModule {
 *   handle(stanza: Element): boolean {
 *     if (stanza.is('message') && stanza.getChild('custom', 'urn:example:custom')) {
 *       // Process custom stanza
 *       return true // Stanza handled
 *     }
 *     return false // Pass to next module
 *   }
 * }
 * ```
 *
 * @category Modules
 * @internal
 */
export abstract class BaseModule {
  protected deps: ModuleDependencies
  protected readonly avatarState: AvatarStateOwner

  protected getRoomWithOccupants(roomJid: string) {
    this.deps.flushRoomOccupants?.(roomJid)
    return this.deps.stores?.room.getRoom(roomJid)
  }

  /**
   * Whether an incoming address is a room, from what this session knows: a
   * room Fluux holds, or an address on the account's own room service. Asks
   * no one, so a stranger's stanza cannot make the client reveal it is online,
   * and never goes by the server's name: people have accounts on chat.* too.
   */
  protected isKnownRoomAddress(bareJid: string): boolean {
    const stores = this.deps.stores
    if (!stores) return false
    if (stores.room.getRoom(bareJid)) return true
    const roomService = stores.admin.getMucServiceJid()
    return !!roomService && getDomain(bareJid).toLowerCase() === roomService.toLowerCase()
  }

  /**
   * The nickname to join a room with when its bookmark stores none: the
   * profile username, then the account's local part (see
   * resolveDefaultMucNick). Every source of a room's bookmark uses it, so a
   * room Fluux is not in joins with the same nickname whichever arrives last.
   */
  protected defaultMucNick(): string {
    const connection = this.deps.stores?.connection
    return resolveDefaultMucNick(connection?.getOwnNickname?.(), connection?.getJid?.()) || 'user'
  }

  /** Pin both the stream and sealed store before encryption or recovery starts. */
  protected captureOutboxSession() {
    const session = this.captureQuery()
    const storage = this.deps.getOmemoOutboxStorage?.()
    const isCurrent = () => session.isCurrent() && storage === this.deps.getOmemoOutboxStorage?.()
    const assertCurrent = () => {
      if (!isCurrent()) throw new DOMException('Outbox session changed', 'AbortError')
    }
    return { storage, isCurrent, assertCurrent }
  }

  protected captureQuery() {
    const scope = captureStorageScope()
    const jid = this.deps.getCurrentJid()
    const xmpp = this.deps.getXmpp()
    const manager = this.deps.getE2EEManager?.()
    const isAccountCurrent = () => scope.isCurrent() && jid === this.deps.getCurrentJid()
    // Every connection has its own client, and a dropped one is released at once.
    const isConnectionCurrent = () => isAccountCurrent() && xmpp === this.deps.getXmpp()
    const isCurrent = () => isConnectionCurrent() && manager === this.deps.getE2EEManager?.()
    return {
      isCurrent,
      isConnectionCurrent,
      isAccountCurrent,
      assertCurrent() {
        if (!isCurrent()) throw new DOMException('History query cancelled', 'AbortError')
      },
    }
  }

  constructor(deps: ModuleDependencies) {
    this.deps = deps
    this.avatarState = deps.avatarState ??= new AvatarStateOwner(() => {
      const jid = deps.getCurrentJid?.()
      return jid ? getBareJid(jid) : null
    })
  }
}
