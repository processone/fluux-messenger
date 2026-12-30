import { AvatarStateOwner, captureOccupantAvatar, registerAvatarStateOwner } from '../utils/avatarState'
import { raceDeadline } from '../utils/deadline'
import { onStorageOutdated } from '../utils/idbConnection'
import { Client, Element, xml } from '@xmpp/client'
import { createActor, type Subscription, type Snapshot } from 'xstate'
import type { EventHook } from './EventHook'
import type { XMPPClientConfig } from './clientConfig'
import type { FastTokenStorageAdapter } from './fastTokenStorage'
import type {
  ConnectOptions,
  StoreBindings,
  InternalClientEvents,
  ClientEvents,
  SDKEvents,
  SDKEventHandler,
  StorageAdapter,
  ProxyAdapter,
  PrivacyOptions,
  PresenceOptions,
  SystemState,
  ClientState,
  ArchivingPreferences,
} from './types'
import {
  presenceMachine,
  getPresenceShowFromState,
  getPresenceStatusFromState,
  isAutoAwayState,
  type PresenceActor,
  type PresenceStateValue,
  type PresenceContext as PresenceMachineContext,
} from './presenceMachine'
import type { ConnectionActor, ConnectionStateValue } from './connectionMachine'
import { ensureCryptoRandomUUID } from './polyfill'
import { createStoreBindings } from '../bindings/storeBindings'
import { setupStoreSideEffects } from './sideEffects'
import type { SideEffectHost } from './sideEffectHost'
import { connectionStore, resetConnectionAccountData } from '../stores/connectionStore'
import { chatStore, retryUnloadedChatAccount } from '../stores/chatStore'
import { rosterStore } from '../stores/rosterStore'
import { roomStore } from '../stores/roomStore'
import { eventsStore } from '../stores/eventsStore'
import { adminStore } from '../stores/adminStore'
import { blockingStore } from '../stores/blockingStore'
import { consoleStore } from '../stores/consoleStore'
import { ignoreStore } from '../stores/ignoreStore'
import { pinnedStore } from '../stores/pinnedStore'
import { detectPlatform } from './platform'
import { isDeadSocketError } from './modules/connectionUtils'
import { ownAvatarKeyForSender } from './modules/avatarMetadata'
import { reportRawStanzasSent } from './modules/smPatches'
import { ConnectionCancelledError, RequestTimeoutError } from './errors'
import { getBareJid, getDomain } from './jid'
import { routeStanza } from './stanzaRouting'
import { createE2EEDiagnosticLogger } from './e2eeDiagnosticLogger'
import { captureStorageScope, getStorageScopeJid, setStorageScopeJid } from '../utils/storageScope'
import { clearLocallyPublishedDisplayed } from './localMdsPublishes'
import { generateUUID } from '../utils/uuid'

/**
 * Session storage key for persisting presence machine state.
 */
const PRESENCE_STORAGE_KEY = 'fluux:presence-machine'

/**
 * The diagnostic event an outbound application stanza publishes.
 *
 * Module scope so the outbound path allocates no closure per stanza.
 */
function applicationStanzaOutEvent(stanza: Element): ApplicationStanzaOutDiagnostic {
  return { kind: 'application-stanza-out', stanza }
}

/**
 * Load persisted presence machine snapshot from sessionStorage.
 * Returns undefined if storage is unavailable (Node.js) or no saved state.
 */
function loadPersistedPresence(): Snapshot<unknown> | undefined {
  if (typeof sessionStorage === 'undefined') {
    return undefined
  }
  try {
    const stored = sessionStorage.getItem(PRESENCE_STORAGE_KEY)
    if (stored) {
      const parsed = JSON.parse(stored)
      // Restore Date objects in context
      if (parsed.context?.idleSince) {
        parsed.context.idleSince = new Date(parsed.context.idleSince)
      }
      return parsed
    }
  } catch {
    // Invalid or missing stored state, start fresh
  }
  return undefined
}

/**
 * Save presence machine snapshot to sessionStorage.
 * No-op if storage is unavailable (Node.js).
 */
function savePresenceSnapshot(actor: PresenceActor): void {
  if (typeof sessionStorage === 'undefined') {
    return
  }
  try {
    const snapshot = actor.getPersistedSnapshot()
    sessionStorage.setItem(PRESENCE_STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    // Storage full or unavailable, ignore
  }
}
import { StateSnapshot, type SnapshotRefresh } from './modules/stateSnapshot'
import { AccountStorageWrites } from './modules/accountStorageWrites'
import { Chat } from './modules/Chat'
import { Roster } from './modules/Roster'
import { MUC } from './modules/MUC'
import type { RoomReadMarkers } from './modules/RoomReadMarkers'
import { SharedRoomReadMarkers } from './modules/SharedRoomReadMarkers'
import { Admin } from './modules/Admin'
import { Profile } from './modules/Profile'
import { Discovery } from './modules/Discovery'
import { Connection } from './modules/Connection'
import type { SmResumptionState } from './types/connection'
import { resolveSmRequestSeconds } from './modules/smResumptionPolicy'
import { PubSub } from './modules/PubSub'
import { Blocking } from './modules/Blocking'
import { Ignore } from './modules/Ignore'
import { ConversationSync } from './modules/ConversationSync'
import { SavedMessages } from './modules/SavedMessages'
import { PinnedConversations } from './modules/PinnedConversations'
import { Mds } from './modules/Mds'
import { Push } from './modules/Push'
import { EntityTime } from './modules/EntityTime'
import { LastActivity } from './modules/LastActivity'
import { MAM } from './modules/MAM'
import { Poll } from './modules/Poll'
import { SasCheck } from './modules/SasCheck'
import { E2EEEncryptionRequiredError, E2EEManager, InMemoryStorageBackend, type StorageBackend, type XMPPPrimitives, type PEPItem, type PEPPublishOptions } from './e2ee'
import { DeferredDecryptEngine } from './e2ee/deferredDecrypt'
import { SessionLifecycleEngine } from './sessionLifecycle'
import { dataToElement } from './e2ee/stanzaAdapter'
import {
  publishDiagnostic,
  type ApplicationStanzaOutDiagnostic,
} from '../diagnostics/channel'
import { NS_MAM, NS_PING } from './namespaces'
import { createDefaultStoreBindings } from './defaultStoreBindings'
import { createPresenceReader, type PresenceReader } from './presenceReader'
import { initSearchIndex, backfillFromMessageCache, migrateSearchPostings, migrateSearchFilters, removeMessage as removeSearchMessage, updateMessage as updateSearchIndex } from '../utils/searchIndex'
import { getMessagesWithEncryptedPayload, updateMessage, deleteMessage, deleteMessageForRecovery } from '../utils/messageCache'
import { queryPepNodeSymbol, publishPepNodeSymbol } from './rawXmppAccess'

/**
 * The protocol modules the SDK drives on the consumer's behalf.
 *
 * @internal
 */
interface InternalSurface {
  /**
   * The client's own signal bus: connection lifecycle, raw stanzas and the
   * internal signals the session lifecycle raises, which the SDK's side
   * effects listen to. A consumer uses `subscribe` instead — that bus carries
   * the state the stores are built from — or `onStanza` for the raw feed.
   */
  on<K extends keyof ClientEvents>(event: K, handler: ClientEvents[K]): () => void
  mam: MAM
  mds: Mds
  conversationSync: ConversationSync
  savedMessages: SavedMessages
  pinnedConversations: PinnedConversations
  /** Fetches and merges the conversation list outside a fresh session's setup. */
  refreshConversationList(reason?: 'readback'): Promise<boolean>
  /**
   * Resolves once the server has answered a ping sent now and the encrypted
   * messages received before that answer are decrypted, or after the timeout.
   * Never rejects.
   */
  waitForReplayIngested(timeoutMs: number): Promise<void>
  entityTime: EntityTime
  lastActivity: LastActivity
  pubsub: PubSub
}

const internalSurfaces = new WeakMap<XMPPClient, InternalSurface>()
const storeBinders = new WeakMap<XMPPClient, (stores: StoreBindings) => void>()

/** Direct-source test seam; package entry points do not export it. */
export function getInternalSurfaceForTesting(client: XMPPClient): InternalSurface {
  const internal = internalSurfaces.get(client)
  if (!internal) throw new Error('XMPPClient modules are not initialized')
  return internal
}

/** Direct-source test seam; package entry points do not export it. */
export function bindStoresForTesting(client: XMPPClient, stores: StoreBindings): void {
  const bind = storeBinders.get(client)
  if (!bind) throw new Error('XMPPClient test seam is not initialized')
  bind(stores)
}

/**
 * Core XMPP client with namespace-based module API.
 *
 * The XMPPClient provides a high-level interface for XMPP protocol operations,
 * organized into domain-specific modules accessible via namespaces.
 *
 * @remarks
 * This client is typically used through the {@link XMPPProvider} in React applications,
 * but can also be used standalone for non-React applications or bots.
 *
 * @example Basic usage with React
 * ```tsx
 * import { XMPPProvider, useXMPP, useConnection } from '@fluux/sdk'
 *
 * function App() {
 *   return (
 *     <XMPPProvider>
 *       <Chat />
 *     </XMPPProvider>
 *   )
 * }
 *
 * function Chat() {
 *   const { client } = useXMPP()
 *   const { connect, status } = useConnection()
 *
 *   const handleConnect = () => {
 *     connect({ jid: 'user@example.com', password: 'secret', server: 'wss://example.com:5443/ws' })
 *   }
 *
 *   const sendMessage = () => {
 *     client.messages.sendMessage('friend@example.com', 'Hello!')
 *   }
 *
 *   if (status !== 'online') return <button onClick={handleConnect}>Connect</button>
 *   return <button onClick={sendMessage}>Say hello</button>
 * }
 * ```
 *
 * @example Namespace-based module API
 * ```typescript
 * declare const imageData: string
 *
 * // Chat operations. A room is addressed the same way: `chat` reads the room
 * // store to decide whether it is talking to a room or to a person.
 * client.messages.sendMessage('bob@example.com', 'Hello!')
 * client.messages.sendReaction('bob@example.com', 'msg-1', ['\u{1F44D}'])
 *
 * // MUC (Multi-User Chat) operations
 * client.rooms.joinRoom('room@conference.example.com', 'alice')
 * client.messages.sendMessage('room@conference.example.com', 'Hello room!')
 *
 * // Roster operations
 * client.contacts.addContact('bob@example.com', 'Bob')
 * client.contacts.removeContact('bob@example.com')
 *
 * // Profile operations
 * client.profile.publishOwnAvatar(imageData, 'image/png', 64, 64)
 * client.profile.publishOwnNickname('alice')
 *
 * // Admin operations (XEP-0133)
 * client.admin.discoverAdminCommands()
 * client.admin.executeAdminCommand('http://jabber.org/protocol/admin#add-user')
 *
 * // Service discovery
 * client.server.fetchServerInfo()
 * ```
 *
 * @category Core
 */

export class XMPPClient {
  protected currentJid: string | null = null
  private storageAdapter?: StorageAdapter
  private fastTokenStorage?: FastTokenStorageAdapter
  private userAgentId?: string
  private shouldAutoReconnect?: () => boolean
  private e2eeStorageBackend: StorageBackend = new InMemoryStorageBackend()
  private readonly e2eeStorageByPlugin = new Map<string, StorageBackend>()
  private proxyAdapter?: ProxyAdapter
  private getMinimumConnectionLevel?: (jid: string) => number
  private getMinimumConnectionRevision?: (jid: string) => number
  private streamManagementMaxSeconds?: number
  private privacyOptions?: PrivacyOptions
  private readonly e2eePlugins?: readonly string[]
  private readonly requiresRoomOmemo?: XMPPClientConfig['requiresRoomOmemo']
  private readonly configureE2EE?: XMPPClientConfig['configureE2EE']
  private readonly prepareAccountEncryption?: XMPPClientConfig['prepareAccountEncryption']
  private readonly assertPlaintextWithoutE2EE?: XMPPClientConfig['assertPlaintextWithoutE2EE']
  private stateSnapshot?: StateSnapshot
  private readonly storageWrites = new AccountStorageWrites()
  private snapshotRefresh?: SnapshotRefresh
  /**
   * Connection management module.
   * Handles connecting, disconnecting, reconnection, and Stream Management (XEP-0198).
   */
  public connection!: Connection

  /**
   * Chat module for 1:1 messaging.
   * Handles messages, reactions, chat states, corrections, and MAM queries.
   */
  public messages!: Chat

  /**
   * End-to-end encryption plugin host. `null` before the first successful
   * connection — the manager is tied to a logged-in identity and is
   * constructed on successful connection (via `ensureE2EEManager`, driven by
   * the session-lifecycle engine) when the JID becomes known. Kept while the
   * client reconnects on its own after a network loss, so registered plugins
   * decrypt what a resumed session replays; torn down when the session ends
   * (disconnect, cancelled reconnect, conflict, authentication failure).
   * Its plugins hear of each reconnect through
   * {@link E2EEPlugin.onReconnected}.
   *
   * Apps register {@link E2EEPlugin} implementations on `e2ee:manager-ready`,
   * or immediately if the manager already exists when subscribing. The Chat
   * module consults the manager when sending and receiving messages.
   * No plugins are registered by default — messages
   * flow in cleartext until the app opts in by calling `e2ee.register()`.
   */
  public e2ee: E2EEManager | null = null

  /**
   * Roster management module.
   * Handles contact list, presence, and subscription management.
   */
  public contacts!: Roster

  /**
   * Multi-User Chat (MUC) module.
   * Handles room operations, bookmarks, and group messaging.
   */
  public rooms!: MUC

  /** Opt-in room peer read positions, separate from private XEP-0490 sync. */
  public roomReadMarkers!: RoomReadMarkers
  private stopRoomReadReconnect?: () => void

  /**
   * Server administration module (XEP-0133).
   * Handles admin commands and server management operations.
   */
  public admin!: Admin

  /**
   * Profile management module.
   * Handles avatars, nicknames, and profile details.
   */
  public profile!: Profile

  /**
   * Service discovery module (XEP-0030).
   * Handles server feature discovery and HTTP upload service discovery.
   */
  public server!: Discovery

  /**
   * Blocking module (XEP-0191).
   * Handles blocklist management for blocking/unblocking JIDs.
   */
  public blocking!: Blocking

  /**
   * Ignore module.
   * Manages per-room ignored user lists via PEP (XEP-0223 private storage).
   */
  public ignore!: Ignore

  /**
   * Poll module.
   * Manages reaction-based polls in MUC rooms.
   */
  public poll!: Poll
  private sasCheck!: SasCheck



  #internal!: InternalSurface

  /**
   * Web Push module (p1:push).
   * Handles VAPID-based push notification registration with ejabberd Business Edition.
   */
  public push!: Push




  /**
   * XState presence actor managing user presence state.
   *
   * The presence machine handles explicit state transitions for user presence
   * (online, away, dnd) and automatic transitions (auto-away, auto-xa on sleep).
   *
   * **For React apps**: XMPPProvider exposes this via PresenceContext for hooks.
   *
   * **For bots/headless**: Access directly to send presence events:
   *
   * @example Setting presence manually (bots)
   * ```typescript
   * client.presenceActor.send({ type: 'SET_PRESENCE', show: 'dnd', status: 'Busy' })
   * ```
   *
   * @example Notifying idle detection
   * ```typescript
   * client.presenceActor.send({ type: 'IDLE_DETECTED', since: new Date() })
   * ```
   */
  public presenceActor!: PresenceActor

  /**
   * Narrow read surface over the presence machine, injected into every module
   * via `moduleDeps.presence`. Built once in the constructor from the presence
   * getters (machine snapshot + any custom `presenceOptions`), so it survives
   * test-only module re-initialization.
   * @internal
   */
  private presenceReader!: PresenceReader

  /**
   * XState connection actor managing connection lifecycle state.
   *
   * The connection machine handles explicit state transitions for the XMPP
   * connection (idle, connecting, connected, reconnecting, terminal, disconnected)
   * with exponential backoff and proper error handling.
   *
   * **For React apps**: Access via XMPPProvider for UI status binding.
   *
   * **For bots/headless**: Access directly to monitor connection state:
   *
   * @example Monitoring connection state
   * ```typescript
   * client.connectionActor.subscribe((snapshot) => {
   *   console.log('Connection state:', snapshot.value)
   * })
   * ```
   */
  public connectionActor!: ConnectionActor

  private stores: StoreBindings | null = null
  private storeBindings: ReturnType<typeof createStoreBindings> | null = null
  private eventHandlers: Map<keyof ClientEvents, Set<ClientEvents[keyof ClientEvents]>> = new Map()

  /**
   * New SDK event handlers with object payloads.
   * This is the new event system that will eventually replace eventHandlers.
   */
  private sdkEventHandlers: Map<keyof SDKEvents, Set<SDKEventHandler<keyof SDKEvents>>> = new Map()

  private readonly avatarState = new AvatarStateOwner(() => this.currentJid ? getBareJid(this.currentJid) : null)
  private pendingContactAvatarChecks: Set<string> = new Set()


  /**
   * MAM query collectors registry.
   * Maps query IDs to callbacks that collect MAM result stanzas.
   * This avoids adding temporary listeners to the xmpp client.
   * @internal
   */
  private mamCollectors: Map<string, (stanza: Element) => void> = new Map()

  /**
   * Whether modules have been initialized.
   * @internal
   */
  private modulesInitialized = false

  /**
   * E2EE deferred-decrypt engine. Repairs messages stored with an
   * `encryptedPayload` once the blocking condition clears (plugin registered,
   * key unlocked, peer key arrived). Constructed in {@link initializeModules}
   * with getters onto the live manager / stores / identity.
   * @internal
   */
  private deferredDecrypt!: DeferredDecryptEngine

  /**
   * Post-connection orchestration engine — routes to the SM-resume/fresh-session
   * path, owns the session-generation staleness guard, and merges the server
   * conversation list. Constructed in {@link initializeModules} with the domain
   * modules it drives. Entry point is `handleConnectionSuccess` (wired onto the
   * Connection success handler); `isSmResumed()` and `mergeServerConversations`
   * are consulted from the module event wiring.
   * @internal
   */
  private sessionLifecycle!: SessionLifecycleEngine

  /**
   * Cleanup functions for all subscriptions and bindings.
   * Torn down in destroy() and re-established by setupBindings().
   * @internal
   */
  private cleanupFunctions: (() => void)[] = []

  /**
   * Registered event hooks (Obsidian-inspired plugin pattern).
   * Hooks subscribe to SDK events with automatic lifecycle cleanup.
   * @internal
   */
  private eventHooks: Map<string, EventHook> = new Map()

  /**
   * Creates a new XMPPClient instance.
   *
   * The client automatically uses the SDK's global Zustand stores. For most use
   * cases (bots, React apps), you don't need to provide any configuration.
   *
   * @param config - Optional configuration
   *
   * @example Simple bot
   * ```typescript
   * const client = new XMPPClient()
   * await client.connect({ jid: 'bot@example.com', password: 'secret', server: 'wss://example.com:5443/ws' })
   *
   * client.subscribe('chat:message', ({ message }) => {
   *   console.log(`${message.from}: ${message.body}`)
   * })
   * ```
   *
   * @example With debug logging
   * ```typescript
   * const client = new XMPPClient({ debug: true })
   * ```
   */
  constructor(config: XMPPClientConfig = {}) {
    registerAvatarStateOwner(this, this.avatarState)
    // Legacy webviews lack crypto.randomUUID, which @xmpp/client calls when
    // generating ids. Installed here (not as an import-time side effect) so
    // it survives tree-shaking and covers the /core entry point too.
    ensureCryptoRandomUUID()

    // Detect platform early for caps/client identification
    // This is async but we fire-and-forget; the result is cached for later use
    void detectPlatform()

    Object.defineProperty(this, queryPepNodeSymbol, {
      configurable: false,
      enumerable: false,
      value: (jid: string, node: string, maxItems?: number) =>
        this.#internal.pubsub.query(jid, node, maxItems),
    })
    Object.defineProperty(this, publishPepNodeSymbol, {
      configurable: false,
      enumerable: false,
      value: (node: string, item: PEPItem, options?: PEPPublishOptions) =>
        this.#internal.pubsub.publish(node, item, options),
    })

    storeBinders.set(this, (stores) => this.initializeModules(stores))

    // Store storage adapter for session persistence
    this.storageAdapter = config.storageAdapter
    this.fastTokenStorage = config.fastTokenStorage
    this.userAgentId = config.userAgentId
    this.shouldAutoReconnect = config.shouldAutoReconnect
    this.proxyAdapter = config.proxyAdapter
    this.getMinimumConnectionLevel = config.getMinimumConnectionLevel
    this.getMinimumConnectionRevision = config.getMinimumConnectionRevision
    this.streamManagementMaxSeconds = config.streamManagementMaxSeconds
    resolveSmRequestSeconds(this.streamManagementMaxSeconds) // reject invalid values before connecting
    // Store privacy options for avatar fetching behavior
    this.privacyOptions = config.privacyOptions
    this.e2eePlugins = config.e2eePlugins
    this.requiresRoomOmemo = config.requiresRoomOmemo
    this.configureE2EE = config.configureE2EE
    this.prepareAccountEncryption = config.prepareAccountEncryption
    this.assertPlaintextWithoutE2EE = config.assertPlaintextWithoutE2EE

    // Initialize presence actor with persistence
    // Try to restore from persisted snapshot (sessionStorage if available)
    // Force state to 'disconnected' while preserving context - the snapshot may
    // have been saved in a 'connected' state, but since the XMPP connection is
    // not yet established, we need to start in 'disconnected'. This preserves
    // context (lastUserPreference, autoAwayConfig, idleSince) while ensuring
    // the state is correct. When connection is established, handleConnectionSuccess
    // will send CONNECT to transition to the correct connected substate based on
    // lastUserPreference.
    const persistedSnapshot = loadPersistedPresence() as
      | (Snapshot<PresenceMachineContext> & { value: PresenceStateValue })
      | undefined
    if (persistedSnapshot) {
      // Force state to 'disconnected' while keeping all context intact
      // The snapshot may have been saved in a 'connected' state, but since
      // XMPP is not connected yet, we need to start in 'disconnected'
      persistedSnapshot.value = 'disconnected'
    }
    this.presenceActor = createActor(presenceMachine, {
      snapshot: persistedSnapshot,
    }).start()

    // Note: presence persistence subscription is set up in setupBindings()
    // so it can be re-established after destroy() in React StrictMode.

    // Presence getters read from the machine (single source of truth), merged
    // with any custom integration the consumer provided. Modules consume these
    // through the injected PresenceReader (moduleDeps.presence), not the
    // connection store binding — presence is machine state, not store state.
    const presenceOptions: PresenceOptions = {
      getPresenceShow: () => {
        const state = this.presenceActor.getSnapshot()
        const stateValue = state.value as PresenceStateValue
        return getPresenceStatusFromState(stateValue)
      },
      getStatusMessage: () => {
        const state = this.presenceActor.getSnapshot()
        return (state.context as PresenceMachineContext).statusMessage
      },
      getIsAutoAway: () => {
        const state = this.presenceActor.getSnapshot()
        const stateValue = state.value as PresenceStateValue
        return isAutoAwayState(stateValue)
      },
      getPreAutoAwayState: () => {
        const state = this.presenceActor.getSnapshot()
        return (state.context as PresenceMachineContext).preAutoAwayState
      },
      getPreAutoAwayStatusMessage: () => {
        const state = this.presenceActor.getSnapshot()
        return (state.context as PresenceMachineContext).preAutoAwayStatusMessage
      },
      // Merge any custom options provided by the user
      ...config.presenceOptions,
    }
    this.presenceReader = createPresenceReader(presenceOptions)

    // Initialize with default store bindings (using global Zustand stores)
    this.initializeModules(createDefaultStoreBindings())

    // Set up all bindings (presence sync, store bindings, side effects).
    // Extracted to a method so XMPPProvider can call setupBindings/destroy
    // in useEffect for proper React StrictMode support.
    this.setupBindings()
  }

  /**
   * Set up store bindings, presence sync, and side effects.
   *
   * This wires SDK events to Zustand store updates, sets up presence
   * synchronization, and initializes store-based side effects.
   *
   * Can be called after {@link destroy} to re-establish bindings
   * (used by XMPPProvider for React StrictMode compatibility).
   */
  /** Surface a newer client's schema upgrade as `storage:outdated`, once per database. */
  private forwardOutdatedStorage(): () => void {
    const reported = new Set<string>()
    return onStorageOutdated((database) => {
      if (reported.has(database)) return
      reported.add(database)
      this.emitSDK('storage:outdated', { database })
    })
  }

  setupBindings(): void {
    // Clean up any existing bindings first (idempotent)
    for (const cleanup of this.cleanupFunctions) {
      try { cleanup() } catch { /* ignore */ }
    }
    this.cleanupFunctions = []
    this.roomReadMarkers?.resumeLifecycle()
    if (!this.stopRoomReadReconnect) this.stopRoomReadReconnect = this.subscribeToBus('reconnecting', () => { void this.roomReadMarkers.invalidateSession() })

    // Subscribe to persist presence state changes to sessionStorage
    const presencePersistSubscription = this.presenceActor.subscribe(() => {
      savePresenceSnapshot(this.presenceActor)
    })
    this.cleanupFunctions.push(() => presencePersistSubscription.unsubscribe())

    // Set up presence sync (machine state -> XMPP presence)
    const unsubscribePresenceSync = this.setupPresenceSync(this.presenceActor)
    this.cleanupFunctions.push(unsubscribePresenceSync)

    // Set up SDK event -> Zustand store bindings
    // This wires SDK events (e.g., 'chat:message') to store updates (e.g., chatStore.addMessage)
    const unsubscribeStoreBindings = createStoreBindings(this, () => ({
      connection: connectionStore.getState(),
      chat: chatStore.getState(),
      roster: rosterStore.getState(),
      room: roomStore.getState(),
      events: eventsStore.getState(),
      admin: adminStore.getState(),
      blocking: blockingStore.getState(),
      console: consoleStore.getState(),
      ignore: ignoreStore.getState(),
    }))
    this.storeBindings = unsubscribeStoreBindings
    this.cleanupFunctions.push(unsubscribeStoreBindings)

    this.cleanupFunctions.push(this.forwardOutdatedStorage())

    // Set up store-based side effects (activeConversation -> load cache, MAM fetch)
    const unsubscribeSideEffects = setupStoreSideEffects(this.createSideEffectHost())
    this.cleanupFunctions.push(unsubscribeSideEffects)

    // (Re)start the snapshot subscriber. Kept here rather than in
    // initializeModules() (which runs once) so it is re-established after
    // destroy() tears it down — otherwise a React StrictMode remount would
    // leave SM-resumable persistence disabled for the client's lifetime.
    this.startStateSnapshot()
  }

  /**
   * (Re)create the snapshot subscriber that persists SM-resumable state
   * (rooms, roster, server info, own profile) as stores change. Hydration on
   * connect() reads it back before the socket starts, so SM replays land on
   * populated state.
   *
   * Idempotent: stops any existing subscriber first. No-op without a storage
   * adapter. Paired with the teardown in {@link destroy}.
   */
  private startStateSnapshot(): void {
    if (!this.storageAdapter) return
    this.stateSnapshot?.stop()
    this.stateSnapshot = new StateSnapshot({
      storageAdapter: this.storageAdapter,
      getJid: () => this.currentJid ? getBareJid(this.currentJid) : null,
      getRefresh: () => this.snapshotRefresh,
    }, this.storageWrites)
    this.stateSnapshot.start()
  }

  private createSideEffectHost(): SideEffectHost {
    const getE2EE = () => this.e2ee
    const getRooms = () => this.rooms
    const getServer = () => this.server
    const getIgnore = () => this.ignore
    const getInternal = () => this.#internal
    return {
      subscribe: this.subscribe.bind(this) as SideEffectHost['subscribe'],
      isConnected: () => this.isConnected(),
      getJid: () => this.getJid(),
      retryPendingDecrypts: () => this.retryPendingDecrypts(),
      get e2ee() { return getE2EE() },
      get rooms() { return getRooms() },
      get server() { return getServer() },
      get ignore() { return getIgnore() },
      get internal() { return getInternal() },
    }
  }

  /**
   * Initialize all modules with the provided store bindings.
   * This is called from the constructor with default bindings and by the
   * direct-source test seam when a focused module test needs mocks.
   *
   * @internal
   */
  private initializeModules(stores: StoreBindings): void {
    // Prevent double initialization unless a focused test replaces the ports.
    if (this.modulesInitialized && this.stores === stores) {
      return
    }

    this.stores = stores

    // Deferred-decrypt engine reads/writes through getters so it always sees
    // the current manager, stores, and identity — never a captured snapshot.
    this.deferredDecrypt = new DeferredDecryptEngine({
      updateSearchIndex,
      removeSearchMessage,
      getManager: () => this.e2ee,
      getStores: () => this.stores,
      getOwnBareJid: () => (this.currentJid ? getBareJid(this.currentJid) : ''),
      cache: {
        getMessagesWithEncryptedPayload,
        updateMessage,
        deleteMessage,
        deleteMessageForRecovery,
      },
    })

    // E2EEManager is NOT constructed here — it's tied to a logged-in
    // identity. See `ensureE2EEManager` (called from handleConnectionSuccess)
    // and `tearDownE2EEManager` (called when the session ends). Modules
    // access it via `moduleDeps.getE2EEManager()`, which returns `null`
    // before login.

    const moduleDeps = {
      getRoomReadMarkers: () => this.roomReadMarkers,
      lookUpRoomArchiveAnchor: (roomJid: string, archiveId: string) => this.#internal.mam.lookUpArchivedMessage(roomJid, true, archiveId),
      stores: this.stores,
      flushRoomOccupants: (roomJid?: string) => this.storeBindings?.flushOccupants(roomJid),
      waitForRoomOccupants: (roomJid: string) => this.storeBindings?.waitForOccupants(roomJid) ?? Promise.resolve(),
      presence: this.presenceReader,
      sendStanza: (stanza: Element, beforeWrite?: () => void) => beforeWrite ? this.sendStanza(stanza, beforeWrite) : this.sendStanza(stanza),
      sendIQ: (iq: Element, timeoutMs?: number) => this.sendIQ(iq, timeoutMs),
      avatarState: this.avatarState,
      getCurrentJid: () => this.currentJid,
      emit: <K extends keyof ClientEvents>(event: K, ...args: Parameters<ClientEvents[K]>) => this.emit(event, ...args),
      emitSDK: <K extends keyof SDKEvents>(event: K, payload: SDKEvents[K]) => this.emitSDK(event, payload),
      beginMessageRetry: (to: string, messageId: string) => this.connection.beginMessageRetry(to, messageId),
      getXmpp: () => this.getXmpp(),
      storageAdapter: this.storageAdapter,
      fastTokenStorage: this.fastTokenStorage,
      userAgentId: this.userAgentId,
      proxyAdapter: this.proxyAdapter,
      getMinimumConnectionLevel: this.getMinimumConnectionLevel,
      getMinimumConnectionRevision: this.getMinimumConnectionRevision,
      streamManagementMaxSeconds: this.streamManagementMaxSeconds,
      registerMAMCollector: (queryId: string, collector: (stanza: Element) => void) => this.registerMAMCollector(queryId, collector),
      privacyOptions: this.privacyOptions,
      getE2EEManager: () => this.e2ee,
      requiresRoomOmemo: (room: string) => this.roomProtectionRequired(room),
      resolveOmemoRecipients: (room: string) => this.rooms.resolveOmemoRecipients(room),
      getOmemoOutboxStorage: () => this.e2eeStorageByPlugin.get('omemo:2'),
      getBurstStorage: () => this.e2eeStorageByPlugin.get('omemo:2') ?? this.e2eeStorageBackend,
      assertPlaintextWithoutE2EE: (peer: string) => {
        const account = getStorageScopeJid() ?? getBareJid(this.currentJid ?? '')
        if (account) this.assertPlaintextWithoutE2EE?.(account, peer)
      },
      recoverCorrection: (...args: Parameters<DeferredDecryptEngine['recoverCorrection']>) => this.deferredDecrypt?.recoverCorrection(...args),
      shouldAutoReconnect: this.shouldAutoReconnect,
      retryUnloadedChatAccount,
      adoptChangedPassword: (accountJid: string, password: string) => this.connection.adoptChangedPassword(accountJid, password),
    }

    this.connection = new Connection(moduleDeps, this.storageWrites)
    this.connectionActor = this.connection.getConnectionActor()
    const pubsub = new PubSub(moduleDeps)
    this.roomReadMarkers?.cancelPending()
    this.roomReadMarkers = new SharedRoomReadMarkers(moduleDeps)
    this.stopRoomReadReconnect?.()
    this.stopRoomReadReconnect = this.subscribeToBus('reconnecting', () => { void this.roomReadMarkers.invalidateSession() })
    const mam = new MAM(moduleDeps)
    this.messages = new Chat(moduleDeps, mam)
    this.poll = new Poll(moduleDeps, this.messages)
    this.sasCheck = new SasCheck(moduleDeps)
    const entityTime = new EntityTime(moduleDeps)
    const lastActivity = new LastActivity(moduleDeps)
    this.contacts = new Roster(moduleDeps, entityTime, lastActivity)
    this.rooms = new MUC(moduleDeps, mam)
    this.admin = new Admin(moduleDeps)
    this.profile = new Profile(moduleDeps)
    this.server = new Discovery(moduleDeps)
    this.blocking = new Blocking(moduleDeps)
    this.ignore = new Ignore(moduleDeps)
    const conversationSync = new ConversationSync(moduleDeps)
    const mds = new Mds(moduleDeps)
    const savedMessages = new SavedMessages(moduleDeps)
    const pinnedConversations = new PinnedConversations(moduleDeps)
    this.push = new Push(moduleDeps)
    this.#internal = {
      on: (event, handler) => this.subscribeToBus(event, handler as ClientEvents[typeof event]),
      mam, mds, conversationSync, savedMessages, pinnedConversations, entityTime, lastActivity, pubsub,
      refreshConversationList: (reason) => this.sessionLifecycle.refreshConversationList(reason),
      waitForReplayIngested: (timeoutMs) => this.waitForReplayIngested(timeoutMs),
    }
    internalSurfaces.set(this, this.#internal)

    // Post-connection orchestration. Drives the domain modules just built; the
    // churny bits (stores, JID, transport) are read through getters so a
    // re-init or reconnect always sees the live value.
    this.sessionLifecycle = new SessionLifecycleEngine({
      discovery: this.server,
      admin: this.admin,
      roster: this.contacts,
      muc: this.rooms,
      profile: this.profile,
      push: this.push,
      conversationSync: this.#internal.conversationSync,
      getStores: () => this.stores,
      getCurrentJid: () => this.currentJid,
      getXmpp: () => this.getXmpp(),
      ensureE2EEManager: () => this.ensureE2EEManager(),
      sendStanza: (stanza) => this.sendStanza(stanza),
      emitSDK: moduleDeps.emitSDK,
      emitOnline: () => this.emit('online'),
      emitSessionPhase: (phase) => {
        this.emit('sessionPhase', phase)
        this.emitSDK('connection:session', { kind: phase.kind })
      },
      emitFreshSessionInputsReady: (generation) => this.emit('freshSessionInputsReady', generation),
      emitFreshSessionDiscoverySettled: (generation) => this.emit('freshSessionDiscoverySettled', generation),
      emitConversationListReady: (...args) => this.emit('conversationListReady', ...args),
      connectPresence: () => this.presenceActor.send({ type: 'CONNECT' }),
    })

    // Set up post-connection handler
    this.connection.setConnectionSuccessHandler(async (isResumption, previouslyJoinedRooms, disconnectDurationMs) => {
      const refresh = this.snapshotRefresh
      await this.sessionLifecycle.handleConnectionSuccess(isResumption, previouslyJoinedRooms, disconnectDurationMs, refresh)
      void this.roomReadMarkers.refreshSession(false).catch(error => console.warn('[SDK] Room consent refresh failed:', error))
    })

    // Set up disconnect handler to transition presence machine
    this.connection.setDisconnectHandler(() => {
      this.rooms?.invalidateOmemoRecipients()
      void this.roomReadMarkers.invalidateSession()
      this.avatarState.cancel()
      this.presenceActor.send({ type: 'DISCONNECT' })
    })

    // The E2EEManager is tied to a logged-in identity: tear it down when the
    // session ends (logout, cancelled reconnect, conflict, auth failure). Keep
    // it while the client reconnects on its own after a network loss: a
    // resumed stream replays the messages queued during the outage at once,
    // and only the plugins registered before the drop can decrypt them on
    // arrival. ensureE2EEManager rebuilds it if the next session is for
    // another identity.
    this.connection.setSessionEndedHandler(() => {
      this.rooms?.invalidateOmemoRecipients()
      void this.roomReadMarkers.invalidateSession()
      void this.tearDownE2EEManager()
    })

    // A session started with the manager kept from before a network loss:
    // tell its plugins before anything is sent in it. A new session missed
    // the PEP notifications sent while offline, so key lists the plugins had
    // refreshed may be out of date. A manager for another account is left
    // alone; ensureE2EEManager replaces it.
    this.connection.setSessionStartedHandler((isResumption) => {
      this.rooms?.invalidateOmemoRecipients()
      void this.roomReadMarkers.invalidateSession()
      const manager = this.e2ee
      if (!manager || !this.currentJid || manager.getAccountJid() !== getBareJid(this.currentJid)) return
      if (!isResumption) manager.resetSasChecks()
      manager.notifyReconnected({ resumed: isResumption })
    })

    // Set up stanza router - Connection will call this for each incoming stanza
    this.connection.setStanzaHandler((stanza: Element) => {
      // Connection calls this once per incoming stanza and emits no stanza on the bus
      // itself, so this is the stanza's one copy on the raw feed (onStanza).
      this.emit('stanza', stanza)

      // Dispatch to MAM collectors first (before module routing)
      // This handles MAM query results without adding temporary listeners
      this.dispatchToMAMCollectors(stanza)
      // Bodyless room markers must be consumed before Chat's body filtering.
      if (this.roomReadMarkers.observe(stanza)) return

      // Order is derived from how narrowly each module declares its claims,
      // not from the position of a module in this list. See core/stanzaRouting.
      routeStanza(
        stanza,
        [this.#internal.pubsub, this.blocking, this.poll, this.sasCheck, this.messages, this.rooms, this.contacts],
        [this.#internal.lastActivity],
      )
    })

    // Only set up event listeners once
    if (!this.modulesInitialized) {
      // Listen for MUC join events to fetch room avatars and preview
      this.onInternal('mucJoined', (roomJid, _nick, avatarHashes) => {
        this.profile.loadJoinedRoomAvatar(roomJid, avatarHashes).catch(() => {})
        // Restore cached avatars for occupants whose presence lacked vcard-temp:x:update
        this.profile.restoreOccupantAvatarsFromCache(roomJid).catch(() => {})
        // Fetch sidebar preview immediately for MAM-enabled rooms
        // For non-MAM rooms, history is requested via <history maxstanzas="50"/> on join
        // Skip on SM resumption — server already replayed all undelivered stanzas
        const room = this.stores?.room.getRoom(roomJid)
        if (room?.supportsMAM && !room.isQuickChat && !this.sessionLifecycle.isSmResumed()) {
          this.#internal.mam.fetchPreviewForRoom(roomJid).catch(() => {})
        }
      })

      this.onInternal('roomAvatarDiscovered', (roomJid, hashes) => {
        this.profile.applyRoomAvatarDiscovery(roomJid, hashes).catch(() => {})
      })

      this.onInternal('roomAvatarJoining', roomJid => this.profile.resetRoomAvatarMembership(roomJid))
      this.onInternal('roomAvatarUpdate', (roomJid, photoHash) => {
        this.profile.applyRoomAvatarPresence(roomJid, photoHash).catch(() => {})
      })

      // Listen for MUC occupant avatar updates (XEP-0398)
      // Emitted by MUC module when an occupant's presence contains vcard-temp:x:update
      this.onInternal('occupantAvatarUpdate', async (roomJid, nick, hash, realJid, occupantId, invalidationJid) => {
        const stateJid = this.profile.getOccupantAvatarStateKey(roomJid, nick, realJid, occupantId)
        const invalidation = this.profile.clearVCardNegativeCache(`${roomJid}/${nick}`, invalidationJid ?? realJid, hash, stateJid)
        const version = captureOccupantAvatar(this.avatarState, roomJid, nick, hash, realJid, occupantId)
        await invalidation
        await this.storeBindings?.waitForOccupants(roomJid)
        if (!version.current()) return
        // Only fetch if the avatar hash changed to avoid re-downloading on every presence
        const room = this.stores?.room.getRoom(roomJid)
        const occupant = room?.occupants.get(nick)
        if (occupant?.avatarHash === hash && occupant?.avatar) {
          return
        }
        this.profile.fetchOccupantAvatar(
          roomJid,
          nick,
          hash,
          realJid,
          occupantId,
        ).catch(() => {})
      })

      // Listen for avatar metadata updates (XEP-0084)
      // Emitted by PubSub module for real events or Roster for vcard-temp:x:update
      this.onInternal('avatarMetadataUpdate', async (jid, hash, ownPresence) => {
        if (hash) {
          const invalidation = this.profile.clearVCardNegativeCache(getBareJid(jid), undefined, hash)
          const version = this.avatarState.capture(getBareJid(jid))
          await invalidation
          if (ownPresence || !version.current()) return
          // Skip if contact already has this avatar hash with a loaded avatar
          const contact = this.stores?.roster.getContact(jid)
          if (contact?.avatarHash === hash && contact?.avatar) {
            return
          }
          this.profile.fetchAvatarData(jid, hash).catch(() => {})
        } else {
          const ownKey = ownAvatarKeyForSender(jid, this.currentJid)
          if (ownKey) {
            await this.profile.applyOwnAvatarRemoval(ownKey)
          } else {
            await this.profile.removeContactAvatar(jid)
          }
        }
      })

      // Listen for contacts missing XEP-0153 avatar (empty <photo/> in presence)
      // These contacts may use XEP-0084 (PEP) avatars instead (like Conversations)
      this.onInternal('contactMissingXep0153Avatar', (jid) => {
        const contact = this.stores?.roster.getContact(jid)
        if (!contact?.avatar && !contact?.avatarHash && !this.pendingContactAvatarChecks.has(jid)) {
          this.pendingContactAvatarChecks.add(jid)
          this.profile.fetchContactAvatarMetadata(jid).finally(() => {
            this.pendingContactAvatarChecks.delete(jid)
          }).catch(() => {})
        }
      })

      this.subscribe('room:occupant-left', ({ roomJid, nick }) => {
        this.profile.invalidateOccupantProfiles(roomJid, nick)
      })
      this.subscribe('room:joined', ({ roomJid, joined }) => {
        this.messages.setJoinHistoryReplay(roomJid, joined)
        if (!joined) this.profile.invalidateOccupantProfiles(roomJid)
      })
      this.subscribe('room:updated', ({ roomJid, updates }) => {
        if (updates.occupants) this.profile.invalidateOccupantProfiles(roomJid)
      })

      // Restore cached avatar hashes for offline contacts when roster loads
      this.onInternal('rosterLoaded', () => {
        this.profile.restoreAllContactAvatarHashes().catch(() => {})
      })

      // Live conversation-list sync: another of our own devices archived/
      // unarchived (or added) a 1:1 conversation and the server pushed the
      // updated PEP list. Reconcile it into the local store immediately,
      // reusing the same merge path as the fresh-session fetch.
      this.subscribe('conversation:list-synced', ({ conversations }) => {
        this.sessionLifecycle.mergeServerConversations(conversations)
      })
    }

    // The snapshot subscriber is (re)created in setupBindings() — not here —
    // so it survives the destroy()/setupBindings() pair React StrictMode runs
    // on remount. See startStateSnapshot().

    this.modulesInitialized = true
  }

  // ============================================================================
  // Event Handling
  // ============================================================================


  /**
   * Subscribe to a signal the client raises for itself. Separate from {@link on}
   * so the internal events stay off the public surface.
   */
  private onInternal<K extends keyof InternalClientEvents>(
    event: K,
    handler: InternalClientEvents[K]
  ): () => void {
    return this.subscribeToBus(event, handler as ClientEvents[K])
  }

  private subscribeToBus<K extends keyof ClientEvents>(
    event: K,
    handler: ClientEvents[K]
  ): () => void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set())
    }
    this.eventHandlers.get(event)!.add(handler)
    return () => this.eventHandlers.get(event)?.delete(handler)
  }

  private emit<K extends keyof ClientEvents>(
    event: K,
    ...args: Parameters<ClientEvents[K]>
  ): void {
    this.eventHandlers.get(event)?.forEach((handler) => {
      try {
        // Type assertion needed because the Map stores handlers as a union type
        // but we know at runtime that handlers for this event accept these args
        const result: unknown = (handler as (...args: Parameters<ClientEvents[K]>) => unknown)(...args)
        // Async handlers are not awaited; their rejection must not escape as
        // an unhandled rejection (fatal for Node hosts in strict mode).
        if (result instanceof Promise) {
          result.catch((error: unknown) => console.error(`[SDK] Async handler failed for ${String(event)}:`, error))
        }
      } catch (error) {
        // Same contract as emitSDK: one failing handler must not skip the rest.
        console.error(`[SDK] Handler failed for ${String(event)}:`, error)
      }
    })
  }

  // ============================================================================
  // New SDK Event System (object payloads)
  // ============================================================================

  /**
   * Subscribe to SDK events with object payloads.
   *
   * This is the new event system designed for event-based decoupling.
   * Events use object payloads instead of positional arguments for better
   * extensibility and type safety.
   * Synchronous handler exceptions are logged, and remaining subscribers still
   * receive the event.
   *
   * @param event - The event name (e.g., 'chat:message', 'room:joined')
   * @param handler - Callback receiving the event payload object
   * @returns Unsubscribe function
   *
   * @example Bot listening to messages
   * ```typescript
   * client.subscribe('chat:message', ({ message }) => {
   *   console.log(`${message.from}: ${message.body}`)
   *   if (message.body?.includes('hello')) {
   *     client.messages.sendMessage(message.from, 'Hello!')
   *   }
   * })
   * ```
   *
   * @example Wiring to custom state management
   * ```typescript
   * declare const myStore: { setContacts(contacts: Contact[]): void }
   *
   * client.subscribe('contacts:loaded', ({ contacts }) => {
   *   myStore.setContacts(contacts)
   * })
   * ```
   */
  subscribe<K extends keyof SDKEvents>(
    event: K,
    handler: SDKEventHandler<K>
  ): () => void {
    if (!this.sdkEventHandlers.has(event)) {
      this.sdkEventHandlers.set(event, new Set())
    }
    this.sdkEventHandlers.get(event)!.add(handler as SDKEventHandler<keyof SDKEvents>)
    return () => this.sdkEventHandlers.get(event)?.delete(handler as SDKEventHandler<keyof SDKEvents>)
  }

  /**
   * Emit an SDK event with object payload.
   *
   * @internal Used by modules to emit events
   */
  emitSDK<K extends keyof SDKEvents>(event: K, payload: SDKEvents[K]): void {
    this.sdkEventHandlers.get(event)?.forEach((handler) => {
      try {
        ;(handler as SDKEventHandler<K>)(payload)
      } catch (error) {
        // Parser element callbacks run before its cursor is restored. Letting a
        // subscriber throw here corrupts the stream and skips later subscribers.
        console.error(`[SDK] Subscriber failed for ${event}:`, error)
      }
    })
  }

  /**
   * Subscribe to raw XMPP stanza events.
   *
   * @param handler - Callback invoked for each incoming stanza
   * @returns A function to unsubscribe
   *
   * @example
   * ```typescript
   * const unsubscribe = client.onStanza((stanza) => {
   *   console.log('Raw stanza:', stanza.toString())
   * })
   * ```
   */
  onStanza(handler: (stanza: Element) => void): () => void {
    return this.subscribeToBus('stanza', handler)
  }

  /**
   * Publish an outbound application stanza on the diagnostic channel.
   *
   * Deliberately not `emit()`: that builds a rest-args array on every call, and
   * this runs for every stanza the app sends. The subscriber check, the snapshot
   * and the containment of a throwing handler all belong to
   * {@link publishDiagnostic}, which is why the builder is a module-level function
   * rather than a closure over `stanza`.
   */
  private emitApplicationStanzaOut(stanza: Element): void {
    publishDiagnostic('application-stanza-out', applicationStanzaOutEvent, stanza)
  }

  // ============================================================================
  // MAM Query Collector Registry
  // ============================================================================

  /**
   * Register a MAM query collector.
   * The collector will be called for each stanza that might be a MAM result.
   * This replaces adding temporary listeners to the xmpp client.
   *
   * @param queryId - The MAM query ID
   * @param collector - Callback to handle matching stanzas
   * @returns A function to unregister the collector
   * @internal Used by MAM module
   */
  registerMAMCollector(queryId: string, collector: (stanza: Element) => void): () => void {
    this.mamCollectors.set(queryId, collector)
    return () => this.mamCollectors.delete(queryId)
  }

  /**
   * Dispatch a stanza to any registered MAM collectors.
   * Called from the stanza handler before module routing.
   *
   * @param stanza - The incoming stanza
   * @internal
   */
  private dispatchToMAMCollectors(stanza: Element): void {
    // Only process if we have active collectors
    if (this.mamCollectors.size === 0) return

    // Pass to all collectors - they will check if the stanza matches their query
    this.mamCollectors.forEach((collector) => {
      try {
        collector(stanza)
      } catch {
        // Collector errors shouldn't crash the stanza handler
      }
    })
  }

  // ============================================================================
  // Connection Management
  // ============================================================================

  /**
   * Connect to an XMPP server.
   *
   * @param options - Connection options including JID, password, and server
   * @returns Promise that resolves when connected
   * @throws Error if connection fails
   *
   * @example
   * ```typescript
   * await client.connect({
   *   jid: 'user@example.com',
   *   password: 'secret',
   *   server: 'example.com'
   * })
   * ```
   *
   * @example With Stream Management resumption
   * ```typescript
   * const smState = client.getStreamManagementState()
   * await client.connect({
   *   jid: 'user@example.com',
   *   password: 'secret',
   *   server: 'wss://example.com:5443/ws',
   *   smState: smState ?? undefined // Resume the previous session when there is one
   * })
   * ```
   */
  async connect(options: ConnectOptions): Promise<void> {
    options = { ...options, jid: options.jid.trim() }
    const minimumRevision = this.getMinimumConnectionRevision?.(options.jid)
    const scopedJid = getBareJid(options.jid)
    const previousScope = getStorageScopeJid()
    const switching = previousScope !== scopedJid
    if (previousScope && switching && !this.connection.prepareAccountSwitch(this.currentJid ?? previousScope)) return
    // Retirement must cover snapshot hydration as well as the transport start.
    const requestEpoch = this.connection.disconnectEpoch
    if (switching) {
      this.stateSnapshot?.drainPendingWrites()
      // Retire the outgoing encryption policy before account stores expose the new identity.
      void this.tearDownE2EEManager()
      // Neither account owns the reset; the snapshot writer must not persist it.
      this.currentJid = null
      this.snapshotRefresh = undefined
      this.avatarState.cancel()
      this.server.resetSessionCache()
      adminStore.getState().reset()
      resetConnectionAccountData()
    }
    rosterStore.getState().switchAccount(scopedJid)
    if (switching) {
      setStorageScopeJid(scopedJid)
      chatStore.getState().switchAccount(scopedJid)
      roomStore.getState().switchAccount(scopedJid)
      ignoreStore.getState().rehydrate()
      // Before any edit can run: a pin made while offline must extend the saved list, not replace it.
      pinnedStore.getState().hydrate()
    }

    // Connection does not wait for local search initialization; backfill policy
    // belongs to backfillFromMessageCache.
    const searchScope = captureStorageScope()
    void (async () => {
      try {
        await initSearchIndex(scopedJid)
        searchScope.assertCurrent()
        await backfillFromMessageCache()
        searchScope.assertCurrent()
        await migrateSearchPostings()
      } catch {
        // Search initialization must not prevent sign-in or filter recovery.
      }
      if (searchScope.isCurrent()) await migrateSearchFilters()
    })()

    if (this.prepareAccountEncryption) {
      const assertCurrent = () => {
        if (!searchScope.isCurrent() || this.connection.disconnectEpoch !== requestEpoch) {
          throw new ConnectionCancelledError()
        }
      }
      await this.prepareAccountEncryption(scopedJid).catch((error: unknown) => {
        assertCurrent()
        throw error
      })
      assertCurrent()
    }
    this.currentJid = options.jid
    this.stores?.connection.setJid(options.jid)

    // Hydrate stores from the persisted snapshot BEFORE handing the socket
    // to xmpp.js. SM replay delivers diffs (occupant leaves, new messages,
    // presence changes) as patches on existing state — if the stores are
    // empty on resume the diffs are silently lost.
    const hydration = this.stateSnapshot && await this.stateSnapshot.hydrate(scopedJid)
    if (hydration?.refresh && searchScope.isCurrent() && this.connection.disconnectEpoch === requestEpoch) {
      this.snapshotRefresh = hydration.refresh
    }
    return this.connection.connect(options, requestEpoch, minimumRevision, hydration?.unavailable)
  }

  /**
   * Disconnect from the XMPP server.
   *
   * @param options.invalidateFastToken - On explicit logout, attempt local
   *   deletion and request server-side FAST token invalidation (XEP-0484).
   *   The SDK confirms server invalidation only after verifying the server's
   *   responder proof.
   *
   * @returns Promise that resolves after disconnecting. On explicit logout,
   *   local deletion can succeed even if server invalidation is unconfirmed.
   * @throws {FastTokenLogoutError} After disconnecting if neither local FAST
   *   token removal nor server-side invalidation was confirmed.
   *
   * @example
   * ```typescript
   * // Regular disconnect (preserves the FAST token)
   * await client.disconnect()
   *
   * // Explicit logout — remove the local token and request server invalidation
   * await client.disconnect({ invalidateFastToken: true })
   * ```
   */
  async disconnect(options: { invalidateFastToken?: boolean } = {}): Promise<void> {
    const accountJid = this.currentJid ? getBareJid(this.currentJid) : null
    this.currentJid = null
    this.snapshotRefresh = undefined
    // Clear session-scoped tracking data
    this.pendingContactAvatarChecks.clear()
    this.#internal.entityTime.clearCache()
    this.#internal.lastActivity.clearCache()
    if (options.invalidateFastToken && accountJid) {
      clearLocallyPublishedDisplayed(accountJid)
    }
    return this.connection.disconnect(options)
  }

  /**
   * Cancel any pending reconnection attempts.
   *
   * @remarks
   * Useful when the user explicitly wants to stay disconnected,
   * for example when logging out.
   */
  cancelReconnect(): void {
    this.connection.cancelReconnect()
  }

  /**
   * Nudge the reconnect loop forward if it is currently stuck waiting.
   *
   * @remarks
   * Only does work when the state machine is in `reconnecting.waiting`: it
   * skips the remaining backoff delay and transitions to `attempting`.
   * When the machine is in `reconnecting.attempting` the signal is ignored,
   * and outside of reconnecting states this method early-returns. Safe to
   * call repeatedly as a heartbeat (e.g., from a native-thread keepalive).
   */
  nudgeReconnect(): void {
    this.connection.nudgeReconnect()
  }

  /**
   * Verify the connection is alive with a Stream Management acknowledgment,
   * falling back to an XMPP ping (XEP-0199) when SM is unavailable.
   *
   * @returns Promise that resolves to true if the server responds, false otherwise
   *
   * @example
   * ```typescript
   * const isAlive = await client.verifyConnection()
   * if (!isAlive) {
   *   client.nudgeReconnect()
   * }
   * ```
   */
  async verifyConnection(): Promise<boolean> {
    return this.connection.verifyConnection()
  }

  /**
   * Lightweight connection health check for routine keepalive.
   *
   * Unlike {@link verifyConnection}, this does not enter the transient
   * `verifying` status or trigger presence events. Concurrent calls share one
   * probe. If JavaScript scheduling delays the probe timeout, the SDK requires
   * a fresh Stream Management acknowledgment or ping result before deciding
   * that the connection is dead. Confirmed failures trigger reconnection.
   *
   * @returns Promise that resolves to true if healthy, false if unavailable
   *   or confirmed dead
   */
  async verifyConnectionHealth(): Promise<boolean> {
    return this.connection.verifyConnectionHealth()
  }

  /**
   * Handle a keepalive tick from an external clock (e.g., Rust native timer).
   *
   * The SDK routes the tick internally based on connection state and the
   * display-power signal: nudges a stalled reconnect loop, runs a health
   * check when connected, or no-ops. When `displayActive` is `false` the
   * tick does no network work and only informs the state machine. Connected
   * ticks that overlap share the current health probe.
   *
   * @param displayActive Primary-display power state (undefined = legacy
   *   payload, treated as active / fail-open).
   * @param sleptMs Real wall-clock elapsed reported by the native loop.
   */
  handleKeepaliveTick(displayActive?: boolean, sleptMs?: number): void {
    this.connection.handleKeepaliveTick(displayActive, sleptMs)
  }

  /**
   * Notify the SDK of a system state change.
   *
   * This is the recommended way for apps to signal platform-specific events
   * (wake from sleep, visibility changes) to the SDK. The SDK handles the
   * appropriate protocol response internally.
   *
   * **Headless Client Pattern**: The app is responsible for detecting platform
   * events (Tauri sleep notifications, visibility API, etc.), while the SDK
   * handles the XMPP protocol response.
   *
   * @param state - The system state change:
   *   - 'awake': System woke from sleep. SDK verifies connection and reconnects if dead.
   *   - 'sleeping': System is going to sleep. SDK may gracefully disconnect.
   *   - 'visible': App became visible/foreground. SDK verifies connection.
   *   - 'hidden': App went to background.
   *   - 'foreground': A mobile app suspended in the background is back. SDK checks
   *     the connection with a short timeout and reconnects at once if it is dead.
   * @param sleepDurationMs - Optional duration of sleep/inactivity in milliseconds.
   *   If provided and exceeds SM session timeout (~10 min), skips verification and
   *   immediately triggers reconnect (the SM session is definitely expired).
   *
   * @example
   * ```typescript
   * declare const sleepGapMs: number
   *
   * // App detects wake from sleep with duration (e.g., via time-gap detection)
   * client.notifySystemState('awake', sleepGapMs)
   *
   * // App visibility changed
   * document.addEventListener('visibilitychange', () => {
   *   client.notifySystemState(document.hidden ? 'hidden' : 'visible')
   * })
   * ```
   */
  async notifySystemState(
    state: SystemState,
    sleepDurationMs?: number
  ): Promise<void> {
    // Signal presence machine for relevant states.
    // This makes notifySystemState the single orchestration point:
    // one call handles both presence transitions and connection verification.
    switch (state) {
      case 'awake':
        this.presenceActor.send({ type: 'WAKE_DETECTED' })
        break
      case 'sleeping':
        this.presenceActor.send({ type: 'SLEEP_DETECTED' })
        break
    }
    const consent = state === 'visible' || state === 'foreground' || state === 'awake'
      ? this.roomReadMarkers.refreshForegroundConsent() : this.roomReadMarkers.suspendViewing()
    await Promise.all([consent, this.connection.notifySystemState(state, sleepDurationMs)])
  }

  /**
   * Tell the server whether the user is looking at the client (XEP-0352
   * Client State Indication). While inactive, the server may hold back
   * presence, chat states and PEP updates; messages still arrive at once.
   *
   * The state is kept across reconnects and sent once the server advertises
   * support, so it can be set at any time, even before connecting.
   *
   * @example
   * ```typescript
   * document.addEventListener('visibilitychange', () => {
   *   client.setClientState(document.hidden ? 'inactive' : 'active')
   * })
   * ```
   */
  setClientState(state: ClientState): void {
    this.connection.setClientState(state)
  }

  /**
   * Resolves once the server has acknowledged every stanza sent so far
   * (XEP-0198 Stream Management), or at once when nothing is waiting for an
   * acknowledgement. It also resolves when the session ends.
   *
   * A client the OS is about to suspend can wait on it to know its last
   * messages reached the server.
   *
   * @example
   * ```typescript
   * await client.messages.sendMessage('user@example.com', 'Hello!')
   * await client.whenSentAcknowledged()
   * ```
   */
  whenSentAcknowledged(): Promise<void> {
    return this.connection.whenSentAcknowledged()
  }

  /**
   * Clear persisted presence state (called on explicit logout).
   *
   * @example
   * ```typescript
   * client.clearPersistedPresence()
   * await client.disconnect()
   * ```
   */
  clearPersistedPresence(): void {
    if (typeof sessionStorage === 'undefined') {
      return
    }
    try {
      sessionStorage.removeItem(PRESENCE_STORAGE_KEY)
    } catch {
      // Ignore storage errors
    }
  }

  /**
   * Clean up the client instance.
   *
   * Call this when destroying the client to clean up subscriptions and resources.
   * For React apps, XMPPProvider calls this automatically on unmount.
   *
   * @example
   * ```typescript
   * client.destroy()
   * ```
   */
  destroy(): void {
    this.stopRoomReadReconnect?.()
    this.stopRoomReadReconnect = undefined
    this.roomReadMarkers?.cancelPending()
    this.avatarState.cancel()
    // Unload all event hooks
    for (const hook of this.eventHooks.values()) {
      hook.onunload()
    }
    this.eventHooks.clear()

    // MUC cleanup emits voice-state events that must reach the store bindings
    // before those bindings are detached.
    this.rooms?.cleanup()

    // Clean up all subscriptions (store bindings, side effects, presence sync,
    // presence persistence) to prevent memory leaks
    for (const cleanup of this.cleanupFunctions) {
      try { cleanup() } catch { /* ignore */ }
    }
    this.cleanupFunctions = []

    // Tear down the snapshot subscriber + cancel pending debounced writes
    this.stateSnapshot?.stop()
    this.stateSnapshot = undefined
  }

  /**
   * Commit queued occupant and contact presence updates, then flush debounced
   * snapshot writes to storage.
   *
   * Call this from `beforeunload`/`pagehide` handlers so the latest store
   * state (roster, rooms, profile) survives page reload. SM counters still
   * need `persistSmState()` — they use synchronous storage for write
   * reliability during unload.
   */
  async flushStateSnapshot(): Promise<void> {
    this.storeBindings?.flushOccupants()
    rosterStore.getState().flushPresence()
    if (this.stateSnapshot) {
      await this.stateSnapshot.flush()
    }
  }

  /**
   * Clear the persisted snapshot for the current JID. Called on explicit
   * logout so a subsequent login starts with an empty store.
   */
  async clearStateSnapshot(): Promise<void> {
    const jid = this.currentJid ? getBareJid(this.currentJid) : null
    if (this.stateSnapshot && jid) {
      await this.stateSnapshot.clear(jid)
    }
  }

  // ============================================================================
  // Event Hook Registry (Obsidian-inspired)
  // ============================================================================

  /**
   * Register and activate an event hook.
   *
   * The hook's `onload()` method is called immediately. All event
   * subscriptions registered inside `onload()` via `registerEvent()`
   * will be automatically cleaned up when the hook is unregistered
   * or the client is destroyed.
   *
   * @param hook - The event hook to register
   * @throws Error if a hook with the same ID is already registered
   *
   * @example
   * ```typescript
   * class MyCustomHook extends EventHook {
   *   readonly id = 'my-hook'
   *   readonly name = 'My Custom Hook'
   *   onload() {}
   * }
   *
   * const hook = new MyCustomHook(client)
   * client.registerHook(hook)
   * ```
   */
  registerHook(hook: EventHook): void {
    if (this.eventHooks.has(hook.id)) {
      throw new Error(`EventHook "${hook.id}" is already registered`)
    }
    this.eventHooks.set(hook.id, hook)
    hook.onload()
  }

  /**
   * Unregister and deactivate an event hook.
   *
   * Calls the hook's `onunload()` method which cleans up all
   * registered event subscriptions.
   *
   * @param hookId - The ID of the hook to unregister
   */
  unregisterHook(hookId: string): void {
    const hook = this.eventHooks.get(hookId)
    if (hook) {
      hook.onunload()
      this.eventHooks.delete(hookId)
    }
  }

  /**
   * Get a registered hook by ID.
   *
   * @param hookId - The ID of the hook to retrieve
   * @returns The hook instance, or undefined if not found
   */
  getHook(hookId: string): EventHook | undefined {
    return this.eventHooks.get(hookId)
  }

  /**
   * Set up presence synchronization between the presence machine and XMPP server.
   *
   * Subscribes to the presence actor and automatically sends XMPP presence
   * when the machine state changes.
   *
   * @param presenceActor - The XState presence actor to sync with
   * @returns Unsubscribe function to stop the sync
   * @internal
   */
  private setupPresenceSync(presenceActor: PresenceActor): () => void {
    let previousShow: string | undefined
    let previousStatus: string | null = null
    let isFirstUpdate = true
    let consecutiveErrors = 0
    let lastErrorTime = 0
    const ERROR_SUPPRESSION_THRESHOLD = 3  // Suppress after 3 consecutive errors
    const ERROR_RESET_INTERVAL = 30000     // Reset error count after 30s of no errors

    const subscription: Subscription = presenceActor.subscribe((state) => {
      // Only sync when connected to XMPP server
      const connectionStatus = this.stores?.connection.getStatus()

      // Get current presence from state machine
      const stateValue = state.value as PresenceStateValue
      const currentShow = getPresenceShowFromState(stateValue)
      const currentStatus = (state.context as PresenceMachineContext).statusMessage

      // Skip if not online OR if reconnecting (socket may be in bad state)
      if (connectionStatus !== 'online') {
        // Only log occasionally to avoid spam during reconnection storms
        if (connectionStatus !== 'reconnecting' || consecutiveErrors === 0) {
          this.stores?.console.addEvent(
            `[PresenceSync] Skipped: not online (status: ${connectionStatus})`,
            'presence'
          )
        }
        return
      }

      // Additional guard: verify socket is actually usable before attempting send
      const xmpp = this.getXmpp()
      if (!xmpp) {
        // Socket is null but status says online - race condition, skip silently
        return
      }

      // Skip initial subscription (handled by sendInitialPresence on connect)
      // Must check this BEFORE the change detection, since initial values match 'online'
      if (isFirstUpdate) {
        isFirstUpdate = false
        previousShow = currentShow
        previousStatus = currentStatus
        this.stores?.console.addEvent(
          `[PresenceSync] First update, setting baseline: show=${currentShow ?? 'online'}`,
          'presence'
        )
        return
      }

      // Check if presence actually changed
      if (currentShow === previousShow && currentStatus === previousStatus) {
        return
      }

      this.stores?.console.addEvent(
        `[PresenceSync] Presence changed: ${previousShow ?? 'online'} → ${currentShow ?? 'online'}, sending XMPP presence`,
        'presence'
      )

      previousShow = currentShow
      previousStatus = currentStatus

      // Send broadcast presence to server + directed presence to MUC rooms
      // currentShow is already in XMPP format (undefined = online, 'away', 'dnd', 'xa')
      const showValue = currentShow || 'online'
      const statusValue = currentStatus ?? undefined
      Promise.all([
        this.contacts.setPresence(showValue, statusValue),
        this.rooms.sendPresenceToRooms(showValue, statusValue),
      ])
        .then(() => {
          // Reset error count on success
          consecutiveErrors = 0
        })
        .catch((err) => {
          const now = Date.now()

          // Reset error count if it's been a while since last error
          if (now - lastErrorTime > ERROR_RESET_INTERVAL) {
            consecutiveErrors = 0
          }

          consecutiveErrors++
          lastErrorTime = now

          // Only log first few errors, then suppress to avoid log spam
          if (consecutiveErrors <= ERROR_SUPPRESSION_THRESHOLD) {
            console.error('[PresenceSync] Failed to send XMPP presence:', err)
            this.stores?.console.addEvent(
              `[PresenceSync] ERROR: Failed to send presence: ${err}`,
              'presence'
            )
          } else if (consecutiveErrors === ERROR_SUPPRESSION_THRESHOLD + 1) {
            // Log once that we're suppressing further errors
            this.stores?.console.addEvent(
              `[PresenceSync] Suppressing further errors (${consecutiveErrors} consecutive failures)`,
              'presence'
            )
          }
          // Errors are still handled by sendStanza which triggers reconnect
        })
    })

    return () => subscription.unsubscribe()
  }

  /**
   * Get Stream Management state for session resumption (XEP-0198).
   *
   * @returns The SM state if available, or null if not connected/not supported
   *
   * @remarks
   * Save this state before disconnecting to resume the session later.
   * This allows maintaining message reliability across reconnections.
   *
   * @example
   * ```typescript
   * // Save state before page unload
   * const smState = client.getStreamManagementState()
   * sessionStorage.setItem('sm', JSON.stringify(smState))
   *
   * // Restore on reconnect
   * declare const options: ConnectOptions
   *
   * const stored = sessionStorage.getItem('sm')
   * await client.connect({ ...options, smState: stored ? JSON.parse(stored) : undefined })
   * ```
   */
  getStreamManagementState(): SmResumptionState | null {
    return this.connection.getStreamManagementState()
  }

  /**
   * Persist current Stream Management state to storage.
   *
   * Call this before page unload to capture the latest SM inbound counter.
   * The SDK automatically persists SM state on enable/resume, but the inbound
   * counter is updated on each received stanza. Call this method in a
   * beforeunload handler to ensure the latest value is saved for session
   * resumption after page reload.
   *
   * @remarks
   * This method uses synchronous storage (sessionStorage.setItem) to ensure
   * the write completes before the page unloads. Async operations may not
   * complete during page unload.
   *
   * @example
   * ```typescript
   * window.addEventListener('beforeunload', () => {
   *   client.persistSmState()
   * })
   * ```
   */
  persistSmState(): void {
    this.connection.persistSmStateNow()
  }

  // ============================================================================
  // Core Utilities
  // ============================================================================

  /**
   * Get the current user's JID (Jabber ID).
   *
   * @returns The full JID if connected, null otherwise
   */
  getJid(): string | null {
    return this.currentJid
  }

  /**
   * Check if the client is currently connected.
   *
   * @returns true if connected, false otherwise
   */
  isConnected(): boolean {
    return this.getXmpp() !== null && this.currentJid !== null
  }

  /**
   * Check if the server supports Message Archive Management (XEP-0313).
   *
   * @returns true if MAM is supported, false otherwise
   *
   * @remarks
   * MAM support is discovered during connection via service discovery.
   * This method returns false if not connected or if the server
   * doesn't advertise MAM support.
   */
  supportsMAM(): boolean {
    const serverInfo = this.stores?.connection.getServerInfo?.()
    return serverInfo?.features?.includes(NS_MAM) ?? false
  }

  /**
   * Fetch the account's server-side archiving preferences (XEP-0313 §6).
   *
   * @throws If the server does not support them or the request fails.
   */
  async getArchivingPreferences(): Promise<ArchivingPreferences> {
    return this.#internal.mam.getArchivingPreferences()
  }

  /**
   * Replace the account's server-side archiving preferences (XEP-0313 §6.1).
   * The `always` and `never` lists are replaced wholesale.
   *
   * @returns Server-confirmed preferences, read back when the success response is empty.
   * @throws If the server does not support them or the request fails.
   *
   * @example
   * ```typescript
   * const prefs = await client.getArchivingPreferences()
   * await client.setArchivingPreferences({ ...prefs, default: 'roster' })
   * ```
   */
  async setArchivingPreferences(prefs: ArchivingPreferences): Promise<ArchivingPreferences> {
    return this.#internal.mam.setArchivingPreferences(prefs)
  }

  /**
   * Send a raw XML string directly to the server.
   *
   * @param xmlString - The raw XML to send
   * @throws Error if not connected
   *
   * @remarks
   * This is primarily intended for the XMPP console/debugging feature.
   * For normal operations, use the module APIs instead.
   *
   * The text goes out unchanged. Each iq, message or presence in it is counted
   * by Stream Management and logged as sent, like any other outgoing stanza.
   *
   * @example
   * ```typescript
   * await client.sendRawXml('<presence/>')
   * ```
   */
  async sendRawXml(xmlString: string): Promise<void> {
    const xmpp = this.requireTransport()
    try {
      await xmpp.write(xmlString)
    } catch (err) {
      this.repairAndRethrowSendError(err)
    }
    reportRawStanzasSent(xmpp, xmlString)
  }

  /**
   * Fetch the live transport for an outbound write, or throw.
   *
   * Repairs the "status says online but the client/socket is gone" race by
   * triggering a reconnect before throwing. `label` distinguishes the console
   * diagnostics (e.g. 'IQ'); `checkSocket` additionally verifies the
   * underlying socket exists (the client object can outlive a dead socket).
   */
  private requireTransport(label = '', options: { checkSocket?: boolean } = {}): Client {
    const suffix = label ? ` (${label})` : ''
    const xmpp = this.getXmpp()
    if (!xmpp) {
      this.reconnectIfStatusOnline(`Client null but status online${suffix} - triggering reconnect`)
      throw new Error('Not connected')
    }
    if (options.checkSocket && !xmpp.socket) {
      this.reconnectIfStatusOnline(`Socket null but status online${suffix} - triggering reconnect`)
      throw new Error('Socket not available')
    }
    return xmpp
  }

  /** Trigger a dead-socket reconnect when the store still believes we are online. */
  private reconnectIfStatusOnline(message: string): void {
    const currentStatus = this.stores?.connection.getStatus?.()
    if (currentStatus === 'online') {
      this.stores?.console.addEvent(message, 'error')
      this.connection.handleDeadSocket()
    }
  }

  /** Classify an outbound-write failure, kick off a reconnect on a dead socket, and rethrow. */
  private repairAndRethrowSendError(err: unknown): never {
    const errorMessage = err instanceof Error ? err.message : String(err)
    if (isDeadSocketError(errorMessage)) {
      this.connection.handleDeadSocket()
    }
    throw err
  }

  // ============================================================================
  // Internal Methods
  // ============================================================================

  private getXmpp(): Client | null {
    const xmpp = this.connection.getClient()
    if (!xmpp) return null

    // Only expose the transport once the connection machine reached a connected state.
    // This makes auth completion ("online"/SM resumed) the single synchronous gate.
    const machineState = this.connectionActor.getSnapshot().value as ConnectionStateValue
    const isConnectedState =
      typeof machineState === 'object' && machineState !== null && 'connected' in machineState
    return isConnectedState ? xmpp : null
  }

  /**
   * Replace the E2EE storage backend. Call this before registering any
   * plugins — typically in the `online` event handler, before calling
   * `registerE2EEPlugins`. The active manager (if any) is also updated so
   * subsequent plugin registrations use the new backend.
   *
   * The primary use case is injecting a persistent IndexedDB backend on web
   * (where the default InMemoryStorageBackend would lose key material on
   * page reload).
   *
   * Pass `pluginId` to scope the backend to a single plugin — e.g. giving
   * one plugin its own dedicated store — instead of replacing the shared
   * default. The override is retained even if called before the manager
   * exists, so a later `ensureE2EEManager()` build still routes that plugin
   * to it.
   */
  setE2EEStorageBackend(backend: StorageBackend, pluginId?: string): void {
    if (pluginId === undefined) {
      this.e2eeStorageBackend = backend
    } else {
      this.e2eeStorageByPlugin.set(pluginId, backend)
    }
    this.e2ee?.setStorage(backend, pluginId)
  }

  /**
   * Signal that the E2EE private key has been unlocked (e.g. web passphrase
   * entered). Triggers an automatic retry of all pending decryptions.
   */
  notifyE2EEKeyUnlocked(): void {
    this.emitSDK('e2ee:key-unlocked', undefined)
    void this.retryPendingDecrypts()
  }

  /**
   * Re-decrypt all stored messages that carry an `encryptedPayload` because
   * decryption failed at receive time (no plugin registered, key locked, etc.).
   * Delegates to the {@link DeferredDecryptEngine}; kept on the client because
   * backgroundSync triggers it via `client.retryPendingDecrypts()`.
   *
   * @returns the number of messages successfully decrypted
   */
  async retryPendingDecrypts(): Promise<number> {
    return this.deferredDecrypt.retryPending()
  }

  /**
   * Build the E2EEManager if it doesn't yet exist, or if the previous
   * manager was bound to a different JID. On a plain reconnect/SM-resume
   * for the same identity this is a no-op and existing plugins stay
   * registered.
   *
   * @internal
   */
  private ensureE2EEManager(): void {
    if (!this.currentJid) return
    const bareJid = getBareJid(this.currentJid)
    if (this.e2ee) {
      // Already built for this identity — leave it alone.
      if (this.e2ee.getAccountJid() === bareJid) return
      // Different JID: tear down and rebuild. Fire-and-forget shutdown
      // since we don't want to block the connect path on plugin cleanup.
      void this.tearDownE2EEManager()
    }

    const e2eeLogger = createE2EEDiagnosticLogger({
      addEvent: (message, category) => this.stores?.console.addEvent(message, category),
    })

    const manager: E2EEManager = new E2EEManager({
      storage: this.e2eeStorageBackend,
      storageByPlugin: this.e2eeStorageByPlugin,
      xmpp: this.buildE2EEPrimitives(() => this.e2ee === manager && !!this.currentJid && getBareJid(this.currentJid) === bareJid),
      account: { jid: bareJid },
      logger: e2eeLogger,
      getFullJid: () => this.getXmpp()?.jid?.toString() ?? null,
      isContact: (peer) => this.stores?.roster.hasContact(peer) ?? false,
      ...(this.e2eePlugins && { expectedPlugins: this.e2eePlugins }),
    })
    this.e2ee = manager
    this.configureE2EE?.(manager)
    // Route plugin-reported security upgrades (e.g. a late-arriving
    // sender key flipping a previously-untrusted message to trusted)
    // onto the SDK event surface so store bindings can patch messages
    // in place. Stays alive for the lifetime of this manager; a shutdown
    // in tearDownE2EEManager releases the manager and with it the listener.
    this.e2ee.onSecurityContextUpdated(({ peer, messageId, securityContext, body }) => {
      e2eeLogger.info(`trust updated for ${getDomain(peer)} msg ${messageId}: ${securityContext.trust}`)
      this.emitSDK('message:security-updated', {
        conversationId: peer,
        messageId,
        securityContext,
        ...(body !== undefined && { body }),
      })
      // The check is done, so the sender's key is now cached. Decrypt this
      // sender's messages that still keep their encrypted copy again: they
      // lose the copy, which the app shows as "could not decrypt", and the
      // message cache gets the new trust, also for conversations not open.
      this.deferredDecrypt.retryForPeer(peer).catch((err: unknown) => {
        e2eeLogger.warn(`retry after a signature check failed for ${getDomain(peer)}: ${err instanceof Error ? err.message : String(err)}`)
      })
    })
    // When a plugin registers, emit a SDK event so backgroundSync (and other
    // listeners) can trigger deferred decryption of messages that arrived
    // before the plugin was available.
    this.e2ee.onPluginRegistered((pluginId) => {
      this.emitSDK('e2ee:plugin-registered', { pluginId })
      void this.announceCapsChange()
    })
    // A plugin's disco features (XEP-0374 `urn:xmpp:openpgp:im:0`) are
    // advertised only while it is registered.
    this.e2ee.onPluginUnregistered(() => {
      void this.announceCapsChange()
    })
    // When a peer's key material changes (PEP notification), re-attempt
    // deferred decrypts: messages that were decrypted successfully but
    // with untrusted trust (peer key not cached at decrypt time) can now
    // have their signature verified and trust upgraded to tofu/verified.
    // Also upgrade old persisted messages that lack encryptedPayload.
    this.e2ee.onPeerKeysChanged((peer) => {
      void this.deferredDecrypt.retryForPeer(peer)
    })
    // When a plugin reports the local key just became usable (passphrase
    // entered, server backup restored, key file imported, identity replaced),
    // run the same retry as notifyE2EEKeyUnlocked. Driving this from the plugin
    // means every restore site is covered automatically — UI code does not
    // have to remember to call notifyE2EEKeyUnlocked at each one.
    this.e2ee.onKeyUnlocked(() => {
      this.notifyE2EEKeyUnlocked()
    })
    e2eeLogger.info('E2EE manager ready')
    this.emitSDK('e2ee:manager-ready', { accountJid: bareJid })
  }

  /**
   * Re-broadcast presence when the XEP-0115 hash changed after the initial
   * presence, so the server and peers re-query our features.
   *
   * @internal
   */
  private async announceCapsChange(): Promise<void> {
    try {
      if (!(await this.contacts.refreshCapsHash())) return
      if (this.stores?.connection.getStatus() !== 'online' || !this.getXmpp()) return
      const state = this.presenceActor.getSnapshot()
      const show = getPresenceShowFromState(state.value as PresenceStateValue) ?? 'online'
      const status = (state.context as PresenceMachineContext).statusMessage ?? undefined
      await this.contacts.setPresence(show, status)
    } catch (err) {
      this.stores?.console.addEvent(`Caps re-announcement failed: ${err}`, 'presence')
    }
  }

  /**
   * Tear down the E2EEManager when the session ends. Existing plugin state on
   * the native side (e.g. Sequoia keys cached in Rust) is not affected — this
   * only releases the host-side object so the next login starts from a clean
   * slate.
   *
   * @internal
   */
  private async tearDownE2EEManager(): Promise<void> {
    const manager = this.e2ee
    if (!manager) return
    this.e2ee = null
    await manager.shutdown().catch(() => {
      manager.getDiagnosticLogger().warn('One or more E2EE plugins failed to shut down')
    })
  }

  /**
   * Build the XMPPPrimitives adapter that plugins use to publish/fetch via
   * PEP and probe peers via disco. Extracted from the construction site so
   * `ensureE2EEManager` stays readable.
   *
   * @internal
   */
  private buildE2EEPrimitives(isCurrent: () => boolean): XMPPPrimitives {
    const assertCurrent = () => {
      // Init can still be unwinding after the client replaces this manager.
      if (!isCurrent()) throw new Error('E2EE account session ended')
    }
    return {
      sendStanza: async (data) => {
        assertCurrent()
        await this.sendStanza(dataToElement(data))
      },
      queryDisco: async (jid) => {
        assertCurrent()
        return this.server.queryInfo(jid)
      },
      publishPEP: async (node, item, options) => {
        assertCurrent()
        await this.#internal.pubsub.publish(node, item, options)
      },
      retractPEP: async (node, itemId) => {
        assertCurrent()
        await this.#internal.pubsub.retract(node, itemId)
      },
      deletePEP: async (node) => {
        assertCurrent()
        await this.#internal.pubsub.deleteNode(node)
      },
      queryPEP: async (jid, node, maxItems, options) => {
        assertCurrent()
        return this.#internal.pubsub.query(jid, node, maxItems, options)
      },
      subscribePEP: (jid, node, cb) => {
        assertCurrent()
        return this.#internal.pubsub.subscribe(jid, node, item => { if (isCurrent()) cb(item) })
      },
    }
  }

  protected async sendStanza(stanza: Element, beforeWrite?: () => void): Promise<void> {
    const write = beforeWrite ? this.beginStanzaSend(stanza, beforeWrite) : this.beginStanzaSend(stanza)
    try {
      // The observer receives a deep snapshot, so it cannot alter the wire or
      // replay form. Dispatch stays ahead of every reply the send can expose.
      this.emitApplicationStanzaOut(stanza)
      await write
    } catch (err) {
      this.repairAndRethrowSendError(err)
    }
  }

  private async waitForReplayIngested(timeoutMs: number): Promise<void> {
    // SM retransmissions need not carry a delay tag. Mark reception until the
    // ping answer, so Chat can attach slow integration to known peers only.
    const endReplay = this.stores?.connection.beginReplay?.()
    const deadline = Date.now() + timeoutMs
    // Next macrotask: the resume handler that calls this runs before the
    // connection restores its Stream Management counters.
    await new Promise((resolve) => setTimeout(resolve, 0))
    try {
      // No 'to': the server answers for the account (RFC 6120 §8.1.1.1).
      await this.sendIQ(xml('iq', { type: 'get' }, xml('ping', { xmlns: NS_PING })), timeoutMs)
    } catch {
      // An error reply is still an answer; a timeout or a lost socket ends the wait.
    } finally {
      endReplay?.()
    }
    // Encrypted replayed messages reach the store only once decrypted, which
    // can end after the answer.
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.messages.whenLiveDecryptsSettled(),
      new Promise((resolve) => { timer = setTimeout(resolve, remaining) }),
    ])
    clearTimeout(timer)
  }

  protected async sendIQ(iq: Element, timeoutMs?: number): Promise<Element> {
    if (!iq.attrs.id) iq.attrs.id = generateUUID()
    const request = this.beginIQSend(iq)
    try {
      // The id is present before the observer snapshot, and dispatch stays ahead
      // of every reply the send can expose.
      this.emitApplicationStanzaOut(iq)
      const response = timeoutMs != null
        ? await raceDeadline(request, timeoutMs, () => { throw new RequestTimeoutError(timeoutMs) })
        : await request
      this.observeTransportIQReply(iq, response)
      return response
    } catch (err) {
      this.repairAndRethrowSendError(err)
    }
  }

  private roomProtectionRequired(room: string): boolean {
    const account = getBareJid(this.currentJid ?? '') || getStorageScopeJid()
    return !!account && !!this.requiresRoomOmemo?.(account, room)
  }

  protected beginStanzaSend(stanza: Element, beforeWrite?: () => void): Promise<void> {
    const xmpp = this.requireTransport('', { checkSocket: true })
    beforeWrite?.()
    // Other groupchat writers (corrections, previews, etc.) cannot bypass the room pin.
    if (stanza.name === 'message' && stanza.attrs.to && (stanza.attrs.type === 'groupchat' || stanza.attrs.to.includes('/'))) {
      const target = { kind: 'muc' as const, room: getBareJid(stanza.attrs.to), participants: [] }
      if ((this.roomProtectionRequired(target.room) || this.e2ee?.getPinnedStrategy?.(target) === 'omemo:2') &&
          (stanza.attrs.type !== 'groupchat' || !beforeWrite || !stanza.getChild('encrypted'))) {
        throw new E2EEEncryptionRequiredError(target)
      }
    }
    try {
      return xmpp.send(stanza)
    } catch (err) {
      this.repairAndRethrowSendError(err)
    }
  }

  protected beginIQSend(iq: Element): Promise<Element> {
    const xmpp = this.requireTransport('IQ', { checkSocket: true })
    try {
      return xmpp.iqCaller.request(iq)
    } catch (err) {
      this.repairAndRethrowSendError(err)
    }
  }

  protected observeTransportIQReply(_request: Element, _response: Element): void {}

  protected emitTransportStanza(stanza: Element): void {
    this.emit('stanza', stanza)
  }

}
