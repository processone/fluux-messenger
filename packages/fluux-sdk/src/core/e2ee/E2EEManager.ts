import type { OmemoRoomRecipients, OmemoRoomDevices } from '../types/room'
import { getDomain } from '../jid'
import { CapabilityCache, type CapabilityCacheOptions } from './CapabilityCache'
import { isE2EEPluginError, E2EEPluginError } from './errors'
import { createPluginStorage, type StorageBackend } from './PluginStorage'
import { SessionRepairs } from './SessionRepairs'
import { SasExchange, SasExchangeError, type SasSession } from './SasExchange'
import { buildSasStanza, parseSasStanza } from './sasWire'
import type {
  AccountInfo,
  ArchiveDecryptItem,
  AttachmentEligibility,
  AttachmentPeerProbe,
  BareJID,
  ConversationSecurity,
  ConversationTarget,
  DecryptResult,
  DeviceIdentifier,
  E2EEPlugin,
  E2EEProtocolDescriptor,
  E2EEReconnectInfo,
  EncryptedPayload,
  IdentityTrustDecision,
  InboundDecryptContext,
  Logger,
  OutboundEncryptionOptions,
  PluginConfiguration,
  PeerIdentity,
  PeerIdentityGroup,
  PeerIdentityListing,
  PluginContext,
  SecurityContext,
  SecurityContextUpdate,
  TrustState,
  XMLElementData,
  XMPPPrimitives,
} from './types'

/** Default no-op logger. Replaced via options in production. */
const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

export interface E2EEManagerOptions {
  storage: StorageBackend
  xmpp: XMPPPrimitives
  account: AccountInfo
  logger?: Logger
  capabilityCache?: CapabilityCacheOptions
  /**
   * Ids of the plugins the app will register on this manager. An encrypted
   * message whose protocol none of them handles is tagged unsupported on
   * arrival instead of waiting for registration to finish. Omit it to treat
   * every unclaimed message as not ready until the first plugin registers.
   */
  expectedPlugins?: readonly string[]
  /**
   * Per-plugin backend overrides, keyed by plugin id. A plugin id present
   * here receives its own backend at {@link E2EEManager.register} time
   * instead of the shared `storage` default — used to give a plugin an
   * independent store (separate sealed file, no write contention). Ids
   * absent from this map fall back to `storage`.
   */
  storageByPlugin?: ReadonlyMap<string, StorageBackend>
  /** This device's full JID, or `null` while disconnected. Needed for the live key check. */
  getFullJid?: () => string | null
  /** Whether `peer` is someone this account knows; the live key check ignores requests from anyone else. */
  isContact?: (peer: BareJID) => boolean
  /**
   * Whether this host offers OMEMO in rooms. Without it, room ciphertext reads
   * as an unsupported method, as on a host without OMEMO, and no room text is encrypted.
   */
  roomOmemo?: boolean
}

/** Listener for plugin-driven security-context upgrades. See {@link E2EEManager.onSecurityContextUpdated}. */
export type SecurityContextUpdateListener = (update: SecurityContextUpdate) => void

/**
 * User or admin pin that forces a specific plugin on a conversation.
 * `null` means "no pin — use automatic selection".
 */
export type PinnedStrategy = string | null
type StrategyPolicy = (
  target: ConversationTarget,
  candidates: readonly E2EEPlugin[],
  hasVerifiedRecipient: (plugin: E2EEPlugin, peer: BareJID) => Promise<boolean | undefined>,
) => Promise<PinnedStrategy | ({ id: string } & OutboundEncryptionOptions)>

interface AttachmentDiscovery {
  incomplete: boolean
  snapshots: Map<E2EEPlugin, AttachmentPeerProbe>
  verification: Map<AttachmentPeerProbe, boolean | undefined>
}


/**
 * What the host does when the user tries to send to a conversation for
 * which no plugin is mutually available.
 *
 * - `opportunistic` — allow plaintext for a direct contact only when
 *    no plugin reports current or prior trust and account checks succeed.
 * - `strict` — fail the send with {@link E2EEEncryptionRequiredError}.
 *    The UI is expected to surface the failure and let the user retry
 *    (e.g. after their peer publishes keys) or explicitly send in
 *    plaintext as a one-off. Right default whenever the user has
 *    enabled E2EE in settings.
 */
export type E2EESendPolicy = 'opportunistic' | 'strict'

/**
 * Thrown by {@link E2EEManager.requireEncryption} (and, by extension, by
 * the Chat send path in strict mode) when no plugin can encrypt to the
 * recipient. Callers catch this specifically to decide whether to block
 * the send or fall back to plaintext with explicit user consent.
 */
export class E2EEEncryptionRequiredError extends Error {
  constructor(public readonly target: ConversationTarget) {
    super('E2EE required but no plugin available for this conversation')
    this.name = 'E2EEEncryptionRequiredError'
  }
}

const STRATEGY_UNAVAILABLE = 'strategy-unavailable'

/** The only protocol whose keys the live short-code check compares. */
const SAS_PROTOCOL_ID = 'openpgp'

interface PluginRegistration {
  plugin: E2EEPlugin
  capabilities: CapabilityCache
  initialized: Promise<void>
  teardown?: Promise<void>
}

/**
 * Host that owns registered plugins and dispatches encrypt/decrypt to the
 * right one. Plugins do not negotiate among themselves; all selection
 * happens here.
 */
export class E2EEManager {
  readonly sessionRepairs = new SessionRepairs((device, isCurrent) =>
    this.repairSession({ kind: 'direct', peer: device.jid }, device, 'omemo:2', { userConfirmed: true, isCurrent }))

  private readonly plugins = new Map<string, E2EEPlugin>()
  private readonly registrations = new Map<string, PluginRegistration>()
  private activeRegistrationsRevision = 0
  private shutdownPromise?: Promise<void>
  private readonly pins = new Map<string, PinnedStrategy>()
  private plaintextGuard?: (peer: BareJID) => Promise<void>
  private strategyPinPolicy: StrategyPolicy | null = null
  private readonly capabilityCacheOptions: CapabilityCacheOptions
  // Advanced on every new session: a probe started before it must not
  // refill the capability cache the new session just emptied.
  private capabilitySession = 0
  private readonly pendingAttachmentChecks = new Set<{ peer: BareJID; invalidated: boolean }>()
  private storage: StorageBackend
  /**
   * Per-plugin backend overrides. A plugin id present here receives its own
   * backend at {@link register} time instead of the shared default — used to
   * give a plugin an independent store (separate sealed file, no write
   * contention). Absent ids fall back to {@link storage}.
   */
  private readonly storageByPlugin = new Map<string, StorageBackend>()
  private readonly xmpp: XMPPPrimitives
  private readonly account: AccountInfo
  private readonly logger: Logger
  private sendPolicy: E2EESendPolicy = 'opportunistic'
  private readonly expectedPlugins: ReadonlySet<string> | null
  private expectedPluginFilter: ((id: string) => boolean) | null = null
  private readonly securityContextListeners = new Set<SecurityContextUpdateListener>()
  private readonly forcedPlaintextConversations = new Set<string>()
  private pluginRegisteredCallback: ((pluginId: string) => void) | null = null
  private pluginUnregisteredCallback: ((pluginId: string) => void) | null = null
  private peerKeysChangedCallback: ((peer: BareJID) => void) | null = null
  private keyUnlockedCallback: (() => void) | null = null
  private readonly conversationSecurityListeners = new Set<(peer: BareJID | null) => void>()
  private readonly attachmentEligibilityListeners = new Set<(peer: BareJID | null) => void>()
  // PEP key-change notifications can race plugin registration: the server
  // bursts headline pushes immediately on stream open, but plugins finish
  // their async init (IndexedDB hydration, key unwrap) seconds later. We
  // queue notifications addressed to a known-but-unregistered plugin id
  // and drain them in register() so the plugin sees them as soon as it
  // comes online — otherwise its in-memory peer-key cache stays empty
  // until something else (encrypt path, conversation open) probes the peer.
  private readonly pendingPeerKeyChanges = new Map<string, Set<BareJID>>()
  private readonly sasExchange: SasExchange
  /** See {@link E2EEManagerOptions.roomOmemo}. */
  readonly roomOmemo: boolean

  constructor(options: E2EEManagerOptions) {
    this.roomOmemo = options.roomOmemo === true
    this.storage = options.storage
    this.xmpp = options.xmpp
    this.account = options.account
    this.logger = options.logger ?? silentLogger
    this.capabilityCacheOptions = {
      now: options.capabilityCache?.now,
      maxTtlSeconds: options.capabilityCache?.maxTtlSeconds,
    }
    this.expectedPlugins = options.expectedPlugins ? new Set(options.expectedPlugins) : null
    if (options.storageByPlugin) {
      for (const [id, backend] of options.storageByPlugin) this.storageByPlugin.set(id, backend)
    }
    this.sasExchange = new SasExchange({
      ownBareJid: this.account.jid,
      ownFullJid: () => options.getFullJid?.() ?? null,
      send: (to, message) => this.xmpp.sendStanza(buildSasStanza(to, globalThis.crypto.randomUUID(), message)),
      ownFingerprint: (protocolId) => this.getOwnFingerprint(protocolId),
      announcedKeys: async (peer) => {
        const keys = await this.getPlugin(SAS_PROTOCOL_ID)?.readCurrentPeerKeys?.(peer)
        return (keys ?? [])
          .filter((k) => k.fingerprint)
          .map((k) => ({ protocolId: SAS_PROTOCOL_ID, identityId: k.id, fingerprint: k.fingerprint }))
      },
      ...(options.isContact && { isContact: options.isContact }),
      logger: this.logger,
    })
  }

  /**
   * Bare JID this manager is bound to. The host uses this to decide
   * whether to rebuild the manager on reconnect (same JID → reuse;
   * different JID → fresh manager for the new identity).
   */
  getAccountJid(): BareJID {
    return this.account.jid
  }

  /**
   * The diagnostic logger this manager (and its plugins via `ctx.logger`)
   * write to. Exposed so the shared inbound-decrypt step
   * ({@link decryptStanzaInPlace}) can route its E2EE diagnostics through the
   * same fan-out logger instead of the standalone module logger.
   *
   * @internal
   */
  getDiagnosticLogger(): Logger {
    return this.logger
  }

  /**
   * Replace the storage backend. Must be called before any plugins are
   * registered — plugins receive a namespaced view of the backend at
   * {@link register} time and are not affected by later changes.
   *
   * The primary use case is injecting a persistent backend (e.g.
   * IndexedDB on web) after the manager has been constructed but before
   * plugins are wired in.
   *
   * Pass `pluginId` to scope the backend to a single plugin instead of
   * replacing the shared default — e.g. giving one plugin its own
   * dedicated store. Omitting it keeps the original meaning: replace the
   * default backend used by every plugin without an override.
   */
  setStorage(backend: StorageBackend, pluginId?: string): void {
    if (pluginId === undefined) {
      this.storage = backend
      return
    }
    this.storageByPlugin.set(pluginId, backend)
  }

  /**
   * Reserve the plugin ID through initialization, active use and teardown.
   * Concurrent registrations of distinct IDs are independent. The plugin
   * becomes visible and emits a registration notification only after init
   * succeeds, unless unregister or shutdown cancelled the attempt first.
   * A failed attempt rejects after cleanup and can then be retried on an
   * manager once it is not draining. Duplicate attempts and attempts during
   * manager shutdown reject.
   */
  async register(plugin: E2EEPlugin): Promise<void> {
    const id = plugin.descriptor.id
    if (this.shutdownPromise) throw new Error('E2EE manager is shutting down')
    if (this.registrations.has(id)) {
      throw new Error(`E2EE plugin already registered: ${id}`)
    }
    const backend = this.storageByPlugin.get(id) ?? this.storage
    const ctx: PluginContext = {
      // NOTE: the `e2ee/${id}` prefix is retained even for a dedicated
      // backend — existing plugin data (e.g. OMEMO's) is stored under these
      // prefixed keys, so dropping it would orphan it.
      storage: createPluginStorage(backend, `e2ee/${id}`),
      xmpp: this.xmpp,
      logger: this.logger,
      account: this.account,
      sessionRepairPending: device => this.sessionRepairs.pending(device),
      sessionRestored: device => {
        if (!entry.teardown && id === 'omemo:2') this.sessionRepairs.resolved(device)
      },
      reportSecurityContextUpdate: (update) => {
        if (!entry.teardown) this.dispatchSecurityContextUpdate(update)
      },
      notifyKeyUnlocked: () => {
        if (entry.teardown) return
        this.keyUnlockedCallback?.()
        this.dispatchConversationSecurityChanged(null)
      },
      reportPeerIdentitiesChanged: (peer) => {
        if (!entry.teardown) this.dispatchConversationSecurityChanged(peer)
      },
      reportLocalKeyStateChanged: () => {
        if (!entry.teardown) this.dispatchConversationSecurityChanged(null)
      },
      invalidateAttachmentEligibility: (peer) => {
        if (!entry.teardown) this.dispatchAttachmentEligibilityInvalidated(peer)
      },
    }
    const entry: PluginRegistration = {
      plugin,
      capabilities: new CapabilityCache(this.capabilityCacheOptions),
      initialized: Promise.resolve().then(() => plugin.init(ctx)),
    }
    this.registrations.set(id, entry)
    try {
      await entry.initialized
    } catch (error) {
      await this.teardownRegistration(id, entry).catch(() => {
        this.logger.warn(`E2EE plugin ${id} cleanup after initialization failed`)
      })
      throw error
    }
    if (entry.teardown) {
      await entry.teardown
      throw new E2EEPluginError('transient', 'registration-cancelled', `E2EE plugin registration cancelled: ${id}`)
    }
    this.plugins.set(id, plugin)
    this.activeRegistrationsRevision++
    this.logger.info(`E2EE plugin registered: ${id}`)
    this.drainPendingPeerKeyChanges(id, plugin)
    this.notifyPluginChange(id, 'registered')
  }

  /**
   * Replay any PEP key-change notifications that arrived before this plugin
   * was registered. Each queued peer triggers a single `onPeerKeysChanged`
   * call; the plugin re-fetches its keys lazily from there.
   */
  private drainPendingPeerKeyChanges(id: string, plugin: E2EEPlugin): void {
    const pending = this.pendingPeerKeyChanges.get(id)
    if (!pending || pending.size === 0) return
    this.pendingPeerKeyChanges.delete(id)
    this.logger.info(
      `E2EE plugin ${id}: draining ${pending.size} queued peer key-change(s)`,
    )
    for (const peer of pending) {
      try {
        plugin.onPeerKeysChanged?.(peer)
      } catch (err) {
        this.logger.warn(`E2EE plugin ${id} onPeerKeysChanged(${getDomain(peer)}) threw`, err)
      }
    }
  }

  /**
   * Remove an active plugin immediately, or cancel a pending registration.
   * Waits for that attempt's initialization and teardown to settle. Calls
   * for an ID already tearing down share its result; unknown IDs are a no-op.
   * A previously active plugin emits one removal notification even if its
   * teardown rejects; a cancelled registration emits neither notification.
   */
  async unregister(id: string): Promise<void> {
    const entry = this.registrations.get(id)
    if (entry) await this.teardownRegistration(id, entry)
  }

  private teardownRegistration(id: string, entry: PluginRegistration): Promise<void> {
    if (entry.teardown) return entry.teardown
    const wasActive = this.plugins.delete(id)
    if (id === 'omemo:2') this.sessionRepairs.clear()
    if (wasActive) this.activeRegistrationsRevision++
    entry.capabilities.clear()
    entry.teardown = entry.initialized.catch(() => {
      // A failed init can still have acquired resources owned by shutdown.
    }).then(() => entry.plugin.shutdown()).finally(() => {
      this.registrations.delete(id)
      if (wasActive) {
        this.logger.info(`E2EE plugin unregistered: ${id}`)
        this.notifyPluginChange(id, 'unregistered')
      }
    })
    if (wasActive) this.dispatchAttachmentEligibilityInvalidated(null)
    return entry.teardown
  }

  private notifyPluginChange(id: string, change: 'registered' | 'unregistered'): void {
    try {
      const callback = change === 'registered' ? this.pluginRegisteredCallback : this.pluginUnregisteredCallback
      callback?.(id)
    } catch {
      this.logger.warn(`E2EE plugin ${id} ${change} listener threw`)
    }
    this.dispatchConversationSecurityChanged(null)
  }

  /** Descriptors for every registered plugin, sorted by securityLevel desc. */
  listPlugins(): E2EEProtocolDescriptor[] {
    return [...this.plugins.values()]
      .map((p) => p.descriptor)
      .sort((a, b) => b.securityLevel - a.securityLevel)
  }

  /** Service Discovery features declared by the registered plugins, without duplicates. */
  getDiscoFeatures(): string[] {
    const features = new Set<string>()
    for (const plugin of this.plugins.values()) {
      for (const feature of plugin.descriptor.discoFeatures ?? []) features.add(feature)
    }
    return [...features]
  }

  /** Preview device coverage. The send path always reads the actual room policy. */
  async resolveOmemoRoomDevices(members: OmemoRoomRecipients, preview?: 'legacy' | 'omemo2'): Promise<OmemoRoomDevices> {
    if (members.status === 'blocked') return members
    if (members.account !== this.account.jid || !members.isCurrent()) return { status: 'blocked', reason: 'stale' }
    const target = { kind: 'muc' as const, room: members.roomJid, participants: [...members.jids] }
    const id = 'omemo:2'
    const entry = this.registrations.get(id)
    const plugin = this.getPlugin(id)
    const pin = this.getPinnedStrategy(target)
    if (!entry || !plugin?.resolveOmemoRoomDevices || (pin && pin !== id) || this.isForcedPlaintext(target)) {
      return { status: 'blocked', reason: 'disabled' }
    }
    const session = this.capabilitySession
    const current = () => !this.shutdownPromise && this.capabilitySession === session &&
      this.isActiveRegistration(entry) && !this.isForcedPlaintext(target) &&
      this.getPinnedStrategy(target) === pin && members.isCurrent()
    if (!current()) return { status: 'blocked', reason: 'stale' }
    const result = await plugin.resolveOmemoRoomDevices({ ...members, isCurrent: current }, preview)
    if (!current()) return { status: 'blocked', reason: 'stale' }
    if (result.status === 'blocked') return result
    const isCurrent = () => current() && result.isCurrent()
    return isCurrent() ? Object.freeze({ ...result, isCurrent }) : { status: 'blocked', reason: 'stale' }
  }

  /** Get a specific plugin by id, or `null`. */
  getPlugin(id: string): E2EEPlugin | null {
    return this.plugins.get(id) ?? null
  }

  /**
   * The state of sealing text to the account's own key: the best state any
   * plugin that can seal reports (`ready` over `locked` over `unavailable`).
   */
  selfSealState(): 'unavailable' | 'locked' | 'ready' {
    let best: 'unavailable' | 'locked' | 'ready' = 'unavailable'
    for (const plugin of this.plugins.values()) {
      if (!plugin.sealToSelf || !plugin.selfSealState) continue
      let state: 'unavailable' | 'locked' | 'ready'
      try { state = plugin.selfSealState() } catch { continue }
      if (state === 'ready') return 'ready'
      if (state === 'locked') best = 'locked'
    }
    return best
  }

  private sealingPlugin(): E2EEPlugin | null {
    for (const plugin of this.plugins.values()) {
      if (plugin.sealToSelf && plugin.openFromSelf && plugin.selfSealState?.() === 'ready') return plugin
    }
    return null
  }

  /** Seal text to the account's own key. Throws `key-locked` when no plugin can now. */
  async sealToSelf(plaintext: string): Promise<string> {
    const plugin = this.sealingPlugin()
    if (!plugin?.sealToSelf) throw new E2EEPluginError('transient', 'key-locked', 'no plugin can seal to the account key now')
    return plugin.sealToSelf(plaintext)
  }

  /** Open sealed text: the text, or `null` when the account's own key did not sign it. Throws `key-locked` when no plugin can now. */
  async openFromSelf(armored: string): Promise<string | null> {
    const plugin = this.sealingPlugin()
    if (!plugin?.openFromSelf) throw new E2EEPluginError('transient', 'key-locked', 'no plugin can open sealed text now')
    return plugin.openFromSelf(armored)
  }

  /** True when at least one plugin is registered. */
  hasPlugins(): boolean {
    return this.plugins.size > 0
  }

  /**
   * Whether the app declared the plugins it will register
   * ({@link E2EEManagerOptions.expectedPlugins}). When true, the protocols
   * this manager can ever handle are known before any plugin registers.
   */
  hasDeclaredPlugins(): boolean {
    return this.expectedPlugins !== null
  }

  /** Narrow the declared plugins using account policy that can change after sign-in. */
  setExpectedPluginFilter(filter: (id: string) => boolean): void {
    this.expectedPluginFilter = filter
  }

  /** Whether `id` is registered, or declared and still expected to register. */
  expectsPlugin(id: string): boolean {
    return this.plugins.has(id) || ((this.expectedPlugins?.has(id) ?? false) && (this.expectedPluginFilter?.(id) ?? true))
  }

  /** Set a callback invoked whenever a plugin is registered. */
  onPluginRegistered(cb: (pluginId: string) => void): void {
    this.pluginRegisteredCallback = cb
  }

  /** Set a callback invoked whenever a registered plugin is removed. */
  onPluginUnregistered(cb: (pluginId: string) => void): void {
    this.pluginUnregisteredCallback = cb
  }

  /** Set a callback invoked whenever a peer's key material changes via PEP. */
  onPeerKeysChanged(cb: (peer: BareJID) => void): void {
    this.peerKeysChangedCallback = cb
  }

  /**
   * Set a callback invoked whenever a plugin reports (via
   * {@link PluginContext.notifyKeyUnlocked}) that the local private key just
   * became usable through a user action — restore, import, unlock, or
   * identity replacement. The host re-runs deferred decrypts so messages
   * stashed while the key was absent are recovered immediately.
   */
  onKeyUnlocked(cb: () => void): void {
    this.keyUnlockedCallback = cb
  }

  /** Force all outbound sends to this target to skip encryption entirely. Inbound decryption is unaffected. */
  setForcedPlaintext(target: ConversationTarget, forced: boolean): void {
    const key = targetKey(target)
    if (forced === this.forcedPlaintextConversations.has(key)) return
    if (forced) this.forcedPlaintextConversations.add(key)
    else this.forcedPlaintextConversations.delete(key)
    this.dispatchConversationSecurityChanged(target.kind === 'direct' ? target.peer : null)
  }

  /** Returns true if encryption has been explicitly disabled for this target. */
  isForcedPlaintext(target: ConversationTarget): boolean {
    return this.forcedPlaintextConversations.has(targetKey(target))
  }

  /** Pin a conversation to a specific plugin (or clear with `null`). */
  setPinnedStrategy(target: ConversationTarget, pin: PinnedStrategy): void {
    const key = targetKey(target)
    if ((this.pins.get(key) ?? null) === pin) return
    if (pin === null) this.pins.delete(key)
    else this.pins.set(key, pin)
    this.dispatchConversationSecurityChanged(target.kind === 'direct' ? target.peer : null)
  }

  getPinnedStrategy(target: ConversationTarget): PinnedStrategy {
    return this.pins.get(targetKey(target)) ?? null
  }

  /** A host policy can pin a mutually supported protocol; explicit conversation pins still win. */
  setStrategyPinPolicy(policy: StrategyPolicy | null): void {
    this.strategyPinPolicy = policy
    this.dispatchConversationSecurityChanged(null)
  }

  /**
   * Policy for outgoing messages when no plugin is mutually available.
   * See {@link E2EESendPolicy}. Default is `opportunistic` so an
   * E2EE-disabled account behaves the same as before; the host flips
   * this to `strict` when the user opts into E2EE.
   */
  getSendPolicy(): E2EESendPolicy {
    return this.sendPolicy
  }

  setSendPolicy(policy: E2EESendPolicy): void {
    if (this.sendPolicy === policy) return
    this.sendPolicy = policy
    this.dispatchAttachmentEligibilityInvalidated(null)
  }

  /**
   * Returns true if any registered plugin reports this peer as `'verified'`.
   * A narrower predicate than {@link hasEstablishedTrust} (which now owns the
   * send-path plaintext-block decision); kept as a public query for callers
   * that specifically need out-of-band-verified status, not TOFU/introduced.
   *
   * Plugin trust-check errors are treated as non-verified (fail-open) so a
   * transient plugin fault never permanently blocks the send path.
   */
  async isPeerVerified(peer: BareJID): Promise<boolean> {
    for (const plugin of this.plugins.values()) {
      try {
        const trust = await plugin.getPeerTrust(peer)
        if (trust === 'verified') return true
      } catch {
        // Plugin trust check failed — cannot confirm verified, continue
      }
    }
    return false
  }

  /**
   * Current trust (including refused keys) or a past protected relationship
   * prevents implicit plaintext. A failed read rejects rather than reporting
   * that the contact has no history.
   */
  async hasEstablishedTrust(peer: BareJID): Promise<boolean> {
    for (const plugin of this.plugins.values()) {
      if (await plugin.getPeerTrust(peer) !== 'unknown' || await plugin.hasPriorTrust?.(peer)) return true
    }
    return false
  }

  /**
   * Assert that sending a plaintext message to `target` is permitted
   * under the current policy.
   *
   * Called when encryption was not applied — either no plugin matched or
   * the user forced plaintext. Returns without throwing when plaintext is
   * allowed; throws {@link E2EEEncryptionRequiredError} otherwise.
   *
   * Priority order:
   * 1. Forced-plaintext override always passes — explicit user consent.
   * 2. Strict global send policy blocks all plaintext.
   * 3. A direct peer with established trust (verified / introduced / tofu / untrusted) blocks plaintext (implicit per-peer strict), for every plugin.
   * 4. Opportunistic policy permits a first contact after all checks succeed.
   */
  async assertPlaintextPermitted(target: ConversationTarget): Promise<void> {
    if (this.isForcedPlaintext(target)) return
    if (this.sendPolicy === 'strict') {
      throw new E2EEEncryptionRequiredError(target)
    }
    if (target.kind === 'direct') {
      const revision = this.activeRegistrationsRevision
      const established = await this.hasEstablishedTrust(target.peer).catch(() => undefined)
      if (established) throw new E2EEEncryptionRequiredError(target)
      // Let the host explain an unavailable account store before the generic refusal.
      await this.plaintextGuard?.(target.peer)
      if (established !== false || this.shutdownPromise || this.getSendPolicy() === 'strict' ||
          revision !== this.activeRegistrationsRevision || this.registrations.size !== this.plugins.size) {
        throw new E2EEEncryptionRequiredError(target)
      }
    }
  }

  /** Add an account policy for cases where an unavailable key store cannot answer trust queries. */
  setPlaintextGuard(guard: (peer: BareJID) => Promise<void>): void {
    this.plaintextGuard = guard
    this.dispatchAttachmentEligibilityInvalidated(null)
  }

  /**
   * Cheap "is encryption available for `target` right now?" probe. Used by
   * call sites that need to decide between two stanza shapes BEFORE
   * building children — e.g. reactions, where the legacy reply-quote
   * fallback embeds the original body in cleartext and must be skipped
   * whenever the recipient can be reached over E2EE.
   *
   * This checks strategy selection, not content eligibility or whether a final
   * send would succeed. It hits the capability cache when warm.
   */
  async canEncryptTo(target: ConversationTarget): Promise<boolean> {
    return (await this.selectStrategy(target)) !== null
  }

  /**
   * Pick the plugin to use for `target`. Selection rules:
   * 1. User/admin pin wins.
   * 2. Otherwise, the host's pin policy or highest securityLevel among mutually supported plugins.
   * 3. Returns `null` if no plugin is mutually available (never plaintext
   *    fallback; the host must surface that in the UI).
   *
   * If active registrations change across both attempts, rejects with a
   * transient `strategy-unavailable` error rather than returning no route.
   */
  async selectStrategy(target: ConversationTarget): Promise<E2EEPlugin | null> {
    return (await this.resolveStrategy(target))?.plugin ?? null
  }

  /**
   * Advisory check for attachments in a direct chat. Never encrypts or opens a
   * conversation. Discovery may read the network. A result neither authorizes
   * plaintext nor replaces send-time policy and encryption checks. A plugin
   * can provide a synchronous guard against changes to the routes it read.
   */
  async checkAttachmentEligibility(
    target: Extract<ConversationTarget, { kind: 'direct' }>,
    retainRouteCheck?: (checkCurrent: () => void) => void,
  ): Promise<AttachmentEligibility> {
    if (this.shutdownPromise) return { status: 'unresolved' }
    if (this.isForcedPlaintext(target)) return { status: 'not-encrypted', reason: 'forced-plaintext' }
    const pin = this.getPinnedStrategy(target)
    const policy = this.strategyPinPolicy
    const session = this.capabilitySession
    const revision = this.activeRegistrationsRevision
    const pinned = pin && this.plugins.has(pin) ? this.registrations.get(pin) : undefined
    const pending = { peer: target.peer, invalidated: false }
    if (!pinned) this.pendingAttachmentChecks.add(pending)
    const current = () => !this.shutdownPromise && !pending.invalidated && session === this.capabilitySession &&
      (pinned ? this.isActiveRegistration(pinned) : revision === this.activeRegistrationsRevision) &&
      !this.isForcedPlaintext(target) && pin === this.getPinnedStrategy(target) && policy === this.strategyPinPolicy
    try {
      const discovery: AttachmentDiscovery = { incomplete: false, snapshots: new Map(), verification: new Map() }
      const selectionAgrees = () => current() &&
        [...discovery.snapshots].every(([plugin, probe]) => {
          const id = plugin.descriptor.id
          const cached = this.registrations.get(id)?.capabilities.get(id, target.peer)
          return !cached || cached.supported === probe.supported
        }) && [...discovery.verification].every(([probe, verified]) =>
          verified !== undefined && verified === probe.hasVerifiedRecipient?.())
      const selected = await this.resolveStrategy(target, discovery)
      if (!selectionAgrees()) return { status: 'unresolved' }
      if (!selected) return discovery.incomplete || (pin !== null && !this.plugins.has(pin))
        ? { status: 'unresolved' }
        : { status: 'not-encrypted', reason: 'no-strategy' }
      const { plugin, options } = selected
      const snapshot = discovery.snapshots.get(plugin) ?? await plugin.probeAttachmentPeer?.(target.peer)
      if (!selectionAgrees()) return { status: 'unresolved' }
      const result = await (snapshot ? snapshot.check(options) : plugin.checkAttachmentEligibility?.(target.peer, options, retainRouteCheck))
      return selectionAgrees() && this.plugins.get(plugin.descriptor.id) === plugin && result &&
        (!discovery.incomplete || result.status === 'unresolved') ? result : { status: 'unresolved' }
    } catch (error) {
      return current() && isE2EEPluginError(error)
        ? { status: 'unresolved', code: error.code } : { status: 'unresolved' }
    } finally {
      this.pendingAttachmentChecks.delete(pending)
    }
  }

  private async resolveStrategy(target: ConversationTarget, discovery?: AttachmentDiscovery): Promise<{ plugin: E2EEPlugin; options?: OutboundEncryptionOptions } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.isForcedPlaintext(target)) return null
      const pin = this.getPinnedStrategy(target)
      if (pin) {
        const pinned = this.plugins.get(pin)
        if (pinned) return { plugin: pinned }
        this.logger.warn(`Pinned strategy unavailable, falling back: ${pin}`)
      }
      const revision = this.activeRegistrationsRevision
      try {
        const selected = await this.resolveAutomaticStrategy(target, discovery)
        // Advisory discovery reports an obsolete snapshot as unresolved instead of retrying it.
        if (discovery || revision === this.activeRegistrationsRevision) return selected
      } catch (error) {
        if (discovery || revision === this.activeRegistrationsRevision) throw error
      }
    }
    throw new E2EEPluginError('transient', STRATEGY_UNAVAILABLE, 'Encryption plugins are changing; try again')
  }

  private async resolveAutomaticStrategy(target: ConversationTarget, discovery?: AttachmentDiscovery): Promise<{ plugin: E2EEPlugin; options?: OutboundEncryptionOptions } | null> {
    const mutual = (await this.mutuallySupported(target, discovery)).filter((entry) => this.isActiveRegistration(entry))
    if (mutual.length === 0) {
      this.logger.warn(`no mutual E2EE support for ${targetLabel(target)}`)
      return null
    }
    if (this.strategyPinPolicy) {
      const preferred = await this.strategyPinPolicy(target, mutual.map(({ plugin }) => plugin), async (plugin, peer) => {
        const snapshot = discovery?.snapshots.get(plugin)
        if (snapshot && target.kind === 'direct' && target.peer === peer) {
          const verified = snapshot.hasVerifiedRecipient?.()
          if (snapshot.hasVerifiedRecipient) discovery?.verification.set(snapshot, verified)
          return verified
        }
        const identities = await plugin.listPeerIdentities?.(peer).catch(() => undefined)
        return identities?.some(({ trust, usedForEncryption }) => trust === 'verified' && usedForEncryption)
      })
      const id = typeof preferred === 'object' && preferred ? preferred.id : preferred
      const eligible = id && mutual.find((entry) => entry.plugin.descriptor.id === id && this.isActiveRegistration(entry))
      if (eligible) return { plugin: eligible.plugin, options: typeof preferred === 'object' && preferred ? preferred : undefined }
    }
    mutual.sort((a, b) => b.plugin.descriptor.securityLevel - a.plugin.descriptor.securityLevel)
    const chosen = mutual.find((entry) => this.isActiveRegistration(entry))
    return chosen ? { plugin: chosen.plugin } : null
  }

  private isActiveRegistration(entry: PluginRegistration): boolean {
    // The plugin object can be registered again after teardown. Only the original entry owns its results.
    return !entry.teardown && this.registrations.get(entry.plugin.descriptor.id) === entry
  }

  /** Probe every active registration against the target and return the ones that fit. */
  private async mutuallySupported(target: ConversationTarget, discovery?: AttachmentDiscovery): Promise<PluginRegistration[]> {
    const peers = targetPeers(target)
    const out: PluginRegistration[] = []
    const active = Array.from(this.plugins.keys(), (id) => this.registrations.get(id))
    for (const entry of active) {
      if (!entry || !this.isActiveRegistration(entry)) continue
      const { plugin } = entry
      if (target.kind === 'muc' && !plugin.descriptor.features.groupChat) continue
      if (discovery && target.kind === 'direct' && plugin.probeAttachmentPeer) {
        try {
          const snapshot = await plugin.probeAttachmentPeer(target.peer)
          if (!this.isActiveRegistration(entry)) continue
          discovery.snapshots.set(plugin, snapshot)
          if (snapshot.incomplete) discovery.incomplete = true
          if (snapshot.supported) out.push(entry)
        } catch {
          discovery.incomplete = true
        }
        continue
      }
      if (await this.peersAllSupport(entry, peers, discovery)) out.push(entry)
    }
    return out
  }

  private async peersAllSupport(entry: PluginRegistration, peers: BareJID[], discovery?: { incomplete: boolean }): Promise<boolean> {
    const { plugin, capabilities } = entry
    const id = plugin.descriptor.id
    for (const peer of peers) {
      const cached = capabilities.get(id, peer)
      if (cached) {
        if (!cached.supported) return false
        continue
      }
      try {
        const session = this.capabilitySession
        const support = await plugin.probePeer(peer)
        if (!this.isActiveRegistration(entry)) return false
        if (!discovery && session === this.capabilitySession) capabilities.put(id, peer, support)
        if (!support.supported) return false
      } catch (err) {
        if (discovery) discovery.incomplete = true
        this.logger.warn(`Capability probe failed: ${plugin.descriptor.id} ${getDomain(peer)}`, err)
        return false
      }
    }
    return true
  }

  /**
   * The account is online again with this manager's plugins still
   * registered. Stream resumption only replays queued stanzas. A missed PEP
   * notification can leave both positive and negative probes stale.
   * Invalidate routes before the connection reports online.
   */
  notifyReconnected(info: E2EEReconnectInfo): void {
    if (!info.resumed) this.sessionRepairs.clear()
    this.capabilitySession++
    for (const { capabilities } of this.registrations.values()) capabilities.clear()
    this.logger.info(`E2EE plugins kept across a reconnect (${info.resumed ? 'session resumed' : 'new session'})`)
    for (const [id, plugin] of this.plugins) {
      try {
        plugin.onReconnected?.(info)
      } catch (err) {
        this.logger.warn(`E2EE plugin ${id} onReconnected threw`, err)
      }
    }
    this.dispatchAttachmentEligibilityInvalidated(null)
  }

  /** Forget any cached probe result for a peer (use on PEP change notices). */
  invalidateCapability(peer: BareJID, protocolId?: string): void {
    if (protocolId) this.registrations.get(protocolId)?.capabilities.invalidate(protocolId, peer)
    else for (const { capabilities } of this.registrations.values()) capabilities.invalidatePeer(peer)
    for (const pending of this.pendingAttachmentChecks) {
      if (pending.peer === peer) pending.invalidated = true
    }
    this.dispatchAttachmentEligibilityInvalidated(peer)
  }

  /**
   * PEP change for this peer's per-protocol key material. Drops the host
   * capability cache entry AND asks the plugin to evict its own positive
   * cache, so the next send re-probes and picks up a rotated key.
   *
   * When `protocolId` is omitted every plugin is notified (e.g. a peer
   * retracted everything at once); when it's set only that plugin is.
   */
  notifyPeerKeysChanged(peer: BareJID, protocolId?: string): void {
    this.logger.info(
      `peer key change for ${getDomain(peer)}${protocolId ? ` [${protocolId}]` : ''}`,
    )
    this.invalidateCapability(peer, protocolId)
    if (protocolId) {
      const plugin = this.plugins.get(protocolId)
      if (plugin) {
        plugin.onPeerKeysChanged?.(peer)
      } else {
        this.enqueuePendingPeerKeyChange(protocolId, peer)
      }
    } else {
      for (const plugin of this.plugins.values()) {
        plugin.onPeerKeysChanged?.(peer)
      }
    }
    this.peerKeysChangedCallback?.(peer)
  }

  /**
   * Buffer a peer key-change notification addressed to a not-yet-registered
   * plugin id. Drained on the next successful {@link register} for that id.
   *
   * We intentionally do not queue when no `protocolId` is given (the
   * broadcast path is reserved for "peer retracted everything" — it
   * applies only to plugins already in the registry, not future ones).
   */
  private enqueuePendingPeerKeyChange(protocolId: string, peer: BareJID): void {
    let set = this.pendingPeerKeyChanges.get(protocolId)
    if (!set) {
      set = new Set()
      this.pendingPeerKeyChanges.set(protocolId, set)
    }
    if (set.has(peer)) return
    set.add(peer)
    this.logger.debug(
      `E2EE plugin ${protocolId} not yet registered; queued peer key-change for ${getDomain(peer)}`,
    )
  }

  /**
   * Ask every registered plugin whether it wants to claim an inbound encrypted
   * element. Plugins are queried in descending securityLevel order so stronger
   * protocols win when (as should never happen in practice) two plugins could
   * both parse the same element.
   */
  claimInbound(stanzaChild: XMLElementData): { plugin: E2EEPlugin; payload: EncryptedPayload } | null {
    const ordered = [...this.plugins.values()].sort(
      (a, b) => b.descriptor.securityLevel - a.descriptor.securityLevel,
    )
    for (const plugin of ordered) {
      const payload = plugin.tryClaimInbound(stanzaChild)
      if (payload) return { plugin, payload }
    }
    return null
  }

  /**
   * End-to-end outbound helper: pick a strategy, open a conversation, encrypt.
   * Returns `null` if no plugin is available — the caller decides whether to
   * fall back to plaintext (requires explicit user opt-in per architecture).
   * A transient `strategy-unavailable` error is not permission to fall back.
   * Call the returned `assertCurrent` synchronously just before each transport
   * write, including a separate caption. Discard stale ciphertext on failure.
   *
   * The handle is opened and closed internally; plugins that need persistent
   * state should cache it themselves, keyed by `target`.
   */
  async encryptOutbound(
    target: ConversationTarget,
    plaintext: Uint8Array,
    attachment?: Pick<OutboundEncryptionOptions, 'attachmentCaption'>,
  ): Promise<{ plugin: E2EEPlugin; payload: EncryptedPayload; assertCurrent: () => void } | null> {
    const session = this.capabilitySession
    const pin = this.getPinnedStrategy(target)
    const policy = this.strategyPinPolicy
    const selected = await this.resolveStrategy(target)
    // Even a negative result must belong to this connection. Returning null
    // would let the caller evaluate plaintext using pre-reconnect discovery.
    if (session !== this.capabilitySession) {
      throw new E2EEPluginError('transient', STRATEGY_UNAVAILABLE, 'Connection changed during encryption discovery')
    }
    if (!selected) return null
    const { plugin, options } = selected
    const registration = this.registrations.get(plugin.descriptor.id)
    const checkStrategy = () => {
      if (this.shutdownPromise || session !== this.capabilitySession || !registration ||
          registration.plugin !== plugin || !this.isActiveRegistration(registration) ||
          pin !== this.getPinnedStrategy(target) || policy !== this.strategyPinPolicy || this.isForcedPlaintext(target)) {
        throw new E2EEPluginError('transient', STRATEGY_UNAVAILABLE, 'Encryption strategy changed before send')
      }
    }
    checkStrategy()
    const handle = await plugin.openConversation(target)
    let payload: EncryptedPayload
    try {
      checkStrategy()
      const encryptionOptions = attachment?.attachmentCaption
        ? { ...options, attachmentCaption: attachment.attachmentCaption } : options
      payload = await (encryptionOptions ? plugin.encrypt(handle, plaintext, encryptionOptions) : plugin.encrypt(handle, plaintext))
    } catch (err) {
      const code = isE2EEPluginError(err) ? ` (${err.code}/${err.kind})` : ''
      this.logger.warn(`encrypt failed for ${targetLabel(target)} via ${plugin.descriptor.id}${code}`)
      throw err
    } finally {
      await plugin.closeConversation(handle).catch(() => {})
    }
    const assertCurrent = () => {
      checkStrategy()
      payload.assertCurrent?.()
      payload.separateCaption?.assertCurrent?.()
    }
    assertCurrent()
    return { plugin, payload, assertCurrent }
  }

  /**
   * End-to-end inbound helper: claim the element, open a conversation for the
   * sender, decrypt. Returns `null` if no plugin claims the element.
   *
   * `context` forwards optional message-level metadata (e.g. the stanza
   * message-id) to the plugin so features like signature re-verification
   * can reference a specific inbound message later on.
   */
  async decryptInbound(
    stanzaChild: XMLElementData,
    senderTarget: ConversationTarget,
    context?: InboundDecryptContext,
  ): Promise<DecryptResult | null> {
    const claim = this.claimInbound(stanzaChild)
    if (!claim) return null
    const handle = await claim.plugin.openConversation(senderTarget)
    try {
      return await claim.plugin.decrypt(handle, claim.payload, context)
    } finally {
      await claim.plugin.closeConversation(handle).catch(() => {})
    }
  }

  /**
   * Archive variant of {@link decryptInbound} — for stanzas retrieved via
   * XEP-0313 MAM. Plugins with forward-secure session state (OMEMO, MLS)
   * implement {@link E2EEPlugin.decryptArchive} to decrypt without
   * using up the message's key; plugins
   * without such state (OpenPGP) simply inherit the live path because the
   * host transparently falls back to {@link E2EEPlugin.decrypt} when
   * `decryptArchive` is not implemented.
   *
   * The host never calls the live path on archived messages for a plugin
   * that ships `decryptArchive` — that separation is the whole point of
   * this entry point.
   */
  async decryptArchive(
    stanzaChild: XMLElementData,
    senderTarget: ConversationTarget,
    context?: InboundDecryptContext,
  ): Promise<DecryptResult | null> {
    const claim = this.claimInbound(stanzaChild)
    if (!claim) return null
    const handle = await claim.plugin.openConversation(senderTarget)
    try {
      const archiveFn = claim.plugin.decryptArchive?.bind(claim.plugin)
      const decryptFn = archiveFn ?? claim.plugin.decrypt.bind(claim.plugin)
      return await decryptFn(handle, claim.payload, context)
    } finally {
      await claim.plugin.closeConversation(handle).catch(() => {})
    }
  }

  /**
   * Batched archive decrypt — for a whole page of MAM stanzas from the same
   * conversation. When every element is claimed by a single plugin that
   * implements {@link E2EEPlugin.decryptArchiveBatch}, the page is handed over
   * in one call so a ratcheting plugin can freeze its session state once
   * instead of per message. Otherwise the host falls back to looping
   * {@link E2EEManager.decryptArchive} per item.
   *
   * The returned array is index-aligned to `stanzaChildren`; an element that
   * no plugin claims is `null` in its slot (the fallback path), and the batch
   * fast path is only taken when *all* items are claimed by the same plugin.
   * `contexts`, when supplied, is also positional — `contexts[i]` accompanies
   * `stanzaChildren[i]`.
   */
  async decryptArchiveBatch(
    stanzaChildren: XMLElementData[],
    senderTarget: ConversationTarget,
    contexts?: (InboundDecryptContext | undefined)[],
  ): Promise<(DecryptResult | null)[]> {
    const claims = stanzaChildren.map((child) => this.claimInbound(child))
    const claimedPlugins = new Set(claims.filter((c) => c !== null).map((c) => c!.plugin))
    const onlyPlugin = claimedPlugins.size === 1 ? [...claimedPlugins][0] : null
    const allClaimed = claims.every((c) => c !== null)

    if (onlyPlugin && allClaimed && onlyPlugin.decryptArchiveBatch) {
      const handle = await onlyPlugin.openConversation(senderTarget)
      try {
        const items: ArchiveDecryptItem[] = claims.map((c, i) => ({
          payload: c!.payload,
          ...(contexts?.[i] && { context: contexts[i] }),
        }))
        return await onlyPlugin.decryptArchiveBatch(handle, items)
      } finally {
        await onlyPlugin.closeConversation(handle).catch(() => {})
      }
    }

    const results: (DecryptResult | null)[] = []
    for (let i = 0; i < stanzaChildren.length; i++) {
      results.push(await this.decryptArchive(stanzaChildren[i], senderTarget, contexts?.[i]))
    }
    return results
  }

  /**
   * Rebuild a desynchronized session only after user confirmation. Route
   * the reported device to the plugin that claimed the stanza; without a
   * protocol ID, use normal conversation selection. Stateless plugins have
   * nothing to repair.
   */
  async repairSession(target: ConversationTarget, brokenDevice?: DeviceIdentifier, protocolId?: string,
    consent?: { userConfirmed: true; isCurrent?: () => boolean }): Promise<boolean> {
    const plugin = protocolId ? this.plugins.get(protocolId) : await this.selectStrategy(target)
    if (!plugin?.repairSession) return false
    if (plugin.descriptor.id === 'omemo:2' && (!consent?.userConfirmed || target.kind !== 'direct')) return false
    const peer = target.kind === 'direct' ? target.peer : target.room
    const handle = await plugin.openConversation(target)
    try {
      if (consent?.isCurrent && !consent.isCurrent()) return false
      const sent = consent ? await plugin.repairSession(handle, peer, brokenDevice, consent)
        : await plugin.repairSession(handle, peer, brokenDevice)
      return sent !== false
    } catch (err) {
      this.logger.warn(`repairSession failed for ${targetLabel(target)} via ${plugin.descriptor.id}`, err)
      return false
    } finally {
      await plugin.closeConversation(handle).catch(() => {})
    }
  }

  /**
   * Forward admin-tunable settings to a registered plugin. The host does not
   * interpret {@link PluginConfiguration} — each plugin validates its own keys.
   * Throws if no plugin is registered under `pluginId`; resolves silently when
   * the plugin has no `configure` hook (it has no tunables).
   */
  async configure(pluginId: string, options: PluginConfiguration): Promise<void> {
    const plugin = this.plugins.get(pluginId)
    if (!plugin) {
      throw new Error(`E2EEManager.configure: no plugin registered with id '${pluginId}'`)
    }
    await plugin.configure?.(options)
  }

  /**
   * Subscribe to plugin-driven security-context updates. Plugins call
   * {@link PluginContext.reportSecurityContextUpdate} (e.g. after a
   * previously-untrusted message's signature becomes verifiable because a
   * sender key finally arrived); every registered listener is invoked with
   * the same payload. Returns an `unsubscribe` function.
   *
   * Listeners are local to this manager instance — shutting down the
   * manager does not call them, but also does not warn if they stay
   * registered; callers are expected to unsubscribe on teardown.
   */
  onSecurityContextUpdated(listener: SecurityContextUpdateListener): () => void {
    this.securityContextListeners.add(listener)
    return () => {
      this.securityContextListeners.delete(listener)
    }
  }

  /** Dispatch a plugin-reported update to every registered listener. */
  private dispatchSecurityContextUpdate(update: SecurityContextUpdate): void {
    for (const listener of this.securityContextListeners) {
      try {
        listener(update)
      } catch (err) {
        this.logger.warn('E2EEManager: security context listener threw', err)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Conversation security: one answer built from the registered plugins
  // ---------------------------------------------------------------------------

  /**
   * Every registered plugin's identities for `peer`, one group per plugin
   * that lists them, highest `securityLevel` first. `inUse` marks the ready
   * protocol a direct chat with `peer` would use. Keep an unavailable list so
   * callers can distinguish saved decisions from recipients, and a failed read
   * with no saved rows from a contact without keys.
   */
  async listPeerIdentities(peer: BareJID): Promise<PeerIdentityGroup[]> {
    const chosen = await this.selectStrategy({ kind: 'direct', peer }).catch(() => null)
    const groups: PeerIdentityGroup[] = []
    for (const plugin of this.sortedPlugins()) {
      const read = await this.pluginIdentityListing(plugin, peer)
      const listing: PeerIdentityListing | null = read === 'failed' ? { identities: [], listUnavailable: true } : read
      if (!listing || (!listing.listUnavailable && listing.identities.length === 0)) continue
      const { id, displayName } = plugin.descriptor
      groups.push({ protocolId: id, displayName, inUse: !listing.listUnavailable && chosen?.descriptor.id === id, ...listing })
    }
    return groups
  }

  /**
   * The encryption state of a conversation. Group chats report `unsupported` until a plugin lists identities for them.
   * Rejects with a transient `strategy-unavailable` error if the active registrations do not stabilize.
   */
  async getConversationSecurity(target: ConversationTarget): Promise<ConversationSecurity> {
    if (this.isForcedPlaintext(target)) return { kind: 'plaintextForced' }
    if (target.kind !== 'direct') return { kind: 'unsupported' }
    const peer = target.peer
    const chosen = await this.selectStrategy(target).catch((error: unknown) => {
      if (isE2EEPluginError(error) && error.code === STRATEGY_UNAVAILABLE) throw error
      return null
    })
    if (chosen) return this.securityFor(chosen, peer)
    // No protocol is mutually supported. A plugin may still know keys it cannot use.
    let readFailed = false
    for (const plugin of this.sortedPlugins()) {
      const listing = await this.pluginIdentityListing(plugin, peer)
      if (listing === 'failed') readFailed = true
      if (!listing || listing === 'failed') continue
      const { id, displayName } = plugin.descriptor
      if (listing.listUnavailable) return unavailableList(id, displayName)
      if (listing.identities.length > 0) {
        return { kind: 'unusable', protocolId: id, displayName, problems: problemsOf(listing.identities) }
      }
    }
    return { kind: 'unsupported', ...(readFailed ? { listUnavailable: true as const } : {}) }
  }

  private async securityFor(plugin: E2EEPlugin, peer: BareJID): Promise<ConversationSecurity> {
    const { id: protocolId, displayName } = plugin.descriptor
    if (plugin.isLocked?.()) return { kind: 'locked', protocolId, displayName }
    // Only a plugin that lists no identities falls back to its aggregate trust. A failed or
    // empty listing is not encryption: report what the plugin could not give.
    if (!plugin.listPeerIdentities && !plugin.readPeerIdentities) {
      const trust = await plugin.getPeerTrust(peer).catch((): TrustState => 'unknown')
      return { kind: 'encrypted', protocolId, displayName, trust, used: 1, verified: trust === 'verified' ? 1 : 0, waiting: 0, pending: 0 }
    }
    const listing = await this.pluginIdentityListing(plugin, peer)
    if (!listing || listing === 'failed') {
      return { kind: 'unusable', protocolId, displayName, problems: [{ id: '', code: 'listing-failed', detail: '' }] }
    }
    if (listing.listUnavailable) return unavailableList(protocolId, displayName)
    const { identities } = listing
    if (identities.length === 0) return { kind: 'unusable', protocolId, displayName, problems: [] }
    const used = identities.filter((i) => i.usedForEncryption)
    // A key whose trust data is still being prepared waits like one awaiting the user's
    // decision: it may receive messages once that is done, so nothing falls back.
    const pending = identities.filter((i) => !i.usedForEncryption && i.notUsedReason === 'trust-pending').length
    const waiting =
      identities.filter((i) => !i.usedForEncryption &&
        (i.notUsedReason === 'awaiting-decision' || i.notUsedReason === 'protocol-downgrade')).length + pending
    if (used.length === 0) {
      if (waiting > 0) return { kind: 'needsDecision', protocolId, displayName, waiting, pending }
      return { kind: 'unusable', protocolId, displayName, problems: problemsOf(identities) }
    }
    const verified = used.filter((i) => i.trust === 'verified').length
    const trust: TrustState =
      verified === used.length ? 'verified' : used.some((i) => i.trust === 'introduced') ? 'introduced' : 'tofu'
    const partlyVerified = verified < used.length && identities.some((i) => i.trust === 'verified')
    return {
      kind: 'encrypted',
      protocolId,
      displayName,
      trust,
      ...(used.length === 1 && used[0].fingerprint ? { fingerprint: used[0].fingerprint } : {}),
      used: used.length,
      verified,
      waiting,
      pending,
      ...(partlyVerified ? { partlyVerified: true as const } : {}),
      // A key replacing a verified one is the partly verified case, not a new contact.
      ...(verified === 0 && !partlyVerified && used.some((i) => i.isNew) ? { isNew: true as const } : {}),
    }
  }

  /** `null` when the plugin does not list identities, `'failed'` when its read threw; the failure is logged. */
  private async pluginIdentityListing(plugin: E2EEPlugin, peer: BareJID): Promise<PeerIdentityListing | 'failed' | null> {
    try {
      if (plugin.readPeerIdentities) return await plugin.readPeerIdentities(peer)
      return plugin.listPeerIdentities ? { identities: await plugin.listPeerIdentities(peer) } : null
    } catch (err) {
      this.logger.warn(`E2EE plugin ${plugin.descriptor.id} listPeerIdentities(${getDomain(peer)}) threw`, err)
      return 'failed'
    }
  }

  private sortedPlugins(): E2EEPlugin[] {
    return [...this.plugins.values()].sort((a, b) => b.descriptor.securityLevel - a.descriptor.securityLevel)
  }

  /**
   * Display trust for stored content, without decrypting it again. For an
   * authenticated device, only a current decision about the original device
   * and fingerprint can confer trust. Re-read when {@link onConversationSecurityChanged}
   * reports that device's JID or `null` (all conversations, including plugin registration).
   * Other messages keep their decrypt-time assessment.
   */
  async getMessageTrust(context: SecurityContext): Promise<SecurityContext['trust']> {
    const device = context.authenticatedDevice
    if (!device || context.trust === 'rejected') return context.trust
    const plugin = this.plugins.get(context.protocolId)
    if (!plugin?.getStoredDeviceTrust) return 'untrusted'
    try {
      const trust = await plugin.getStoredDeviceTrust(device)
      if (this.plugins.get(context.protocolId) !== plugin || trust === 'unknown') return 'untrusted'
      return trust
    } catch (err) {
      this.logger.warn(`E2EE plugin ${context.protocolId} could not read stored device trust`, err)
      return 'untrusted'
    }
  }

  /** Record a trust decision for one identity of `protocolId`'s plugin. */
  async setIdentityTrust(protocolId: string, peer: BareJID, id: string, decision: IdentityTrustDecision): Promise<void> {
    const plugin = this.plugins.get(protocolId)
    if (!plugin?.setIdentityTrust) throw new Error(`E2EE protocol ${protocolId} does not accept trust decisions`)
    await plugin.setIdentityTrust(peer, id, decision)
    this.dispatchConversationSecurityChanged(peer)
  }

  /**
   * Replace the session with one of `peer`'s identities at the user's request. Offered for the
   * identities whose `canResetSession` is set.
   */
  async resetSession(protocolId: string, peer: BareJID, id: string): Promise<void> {
    const plugin = this.plugins.get(protocolId)
    if (!plugin?.resetSession) throw new Error(`E2EE protocol ${protocolId} has no session to reset`)
    await plugin.resetSession(peer, id)
  }

  /** The account's own fingerprint under `protocolId`, or `null` when there is none. */
  async getOwnFingerprint(protocolId: string): Promise<string | null> {
    const plugin = this.plugins.get(protocolId)
    if (!plugin?.getOwnFingerprint) return null
    try {
      return (await plugin.getOwnFingerprint()) ?? null
    } catch {
      return null
    }
  }

  // ---------------------------------------------------------------------------
  // Live short-code check (docs/SAS_VERIFICATION.md, Appendix A)
  //
  // None of these record a trust decision. A session that reaches `code` hands
  // the app the halves to compare; the app records the outcome itself through
  // {@link setIdentityTrust}, using the session's `peerIdentityId`.
  // ---------------------------------------------------------------------------

  /** Ask `peer`'s devices for a live check of the keys `protocolId` holds for both accounts. */
  startSasCheck(protocolId: string, peer: BareJID): Promise<SasSession> {
    if (protocolId !== SAS_PROTOCOL_ID) {
      return Promise.reject(new SasExchangeError('unsupported-protocol', `The live key check supports ${SAS_PROTOCOL_ID} only`))
    }
    return this.sasExchange.start(protocolId, peer)
  }

  /** Answer a request announced through {@link onSasRequest}. */
  acceptSasCheck(peer: BareJID, sessionId: string): Promise<void> {
    return this.sasExchange.accept(peer, sessionId)
  }

  declineSasCheck(peer: BareJID, sessionId: string): Promise<void> {
    return this.sasExchange.decline(peer, sessionId)
  }

  /** End a check and tell the contact. */
  cancelSasCheck(peer: BareJID, sessionId: string): Promise<void> {
    return this.sasExchange.cancel(peer, sessionId)
  }

  /** Close a check once the app has what it needs from it; the contact is not told. */
  releaseSasCheck(peer: BareJID, sessionId: string): void {
    this.sasExchange.release(peer, sessionId)
  }

  /** End every live check, for a new stream: moves in flight belong to a connection that is gone. */
  resetSasChecks(): void {
    this.sasExchange.shutdown('stream-changed')
  }

  getSasCheck(peer: BareJID): SasSession | null {
    return this.sasExchange.getSession(peer)
  }

  /** A contact asked for a live check and one of their announced keys matches. */
  onSasRequest(cb: (session: SasSession) => void): () => void {
    return this.sasExchange.onRequest(cb)
  }

  /** Every state change of every check, the final one with `endReason`. */
  onSasSession(cb: (session: SasSession) => void): () => void {
    return this.sasExchange.onSession(cb)
  }

  /**
   * Feed a stanza from `from` (a full JID) to the live check. Returns true when it is a live move
   * the exchange took, and false for anything else (malformed, or not a live headline).
   * @internal
   */
  receiveSasStanza(from: string, stanza: XMLElementData): boolean {
    const message = parseSasStanza(stanza)
    if (!message) return false
    void this.sasExchange.receive(from, message)
    return true
  }

  /**
   * Subscribe to conversation-security changes. The listener gets the peer
   * whose identities changed, or `null` when every conversation may have
   * changed (a plugin registered or left, the own key locked or unlocked).
   */
  onConversationSecurityChanged(cb: (peer: BareJID | null) => void): () => void {
    this.conversationSecurityListeners.add(cb)
    return () => {
      this.conversationSecurityListeners.delete(cb)
    }
  }

  /** Observe stale advisory decisions even before a UI security refresh can read the new state. */
  onAttachmentEligibilityInvalidated(cb: (peer: BareJID | null) => void): () => void {
    this.attachmentEligibilityListeners.add(cb)
    return () => { this.attachmentEligibilityListeners.delete(cb) }
  }

  private dispatchAttachmentEligibilityInvalidated(peer: BareJID | null): void {
    for (const listener of this.attachmentEligibilityListeners) {
      try {
        listener(peer)
      } catch (err) {
        this.logger.warn('E2EEManager: attachment eligibility listener threw', err)
      }
    }
  }

  private dispatchConversationSecurityChanged(peer: BareJID | null): void {
    this.dispatchAttachmentEligibilityInvalidated(peer)
    for (const listener of this.conversationSecurityListeners) {
      try {
        listener(peer)
      } catch (err) {
        this.logger.warn('E2EEManager: conversation security listener threw', err)
      }
    }
  }

  /**
   * Cancel pending registrations, remove active plugins and wait for every
   * teardown, including ones in progress. Concurrent calls share the drain.
   * Rejects with an AggregateError if a teardown failed, after all manager
   * cleanup has finished. The manager then accepts new registrations.
   */
  shutdown(): Promise<void> {
    return this.shutdownPromise ??= this.shutdownPlugins().finally(() => { this.shutdownPromise = undefined })
  }

  private async shutdownPlugins(): Promise<void> {
    this.sasExchange.shutdown()
    const results = await Promise.allSettled([...this.registrations.keys()].map(id => this.unregister(id)))
    this.pins.clear()
    this.capabilitySession++
    this.securityContextListeners.clear()
    this.conversationSecurityListeners.clear()
    this.dispatchAttachmentEligibilityInvalidated(null)
    this.attachmentEligibilityListeners.clear()
    this.forcedPlaintextConversations.clear()
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (errors.length) throw new AggregateError(errors, 'E2EE plugin shutdown failed')
  }
}

function targetPeers(target: ConversationTarget): BareJID[] {
  return target.kind === 'direct' ? [target.peer] : target.participants
}

/** Privacy-safe label for a conversation target: domain for 1:1, room JID for MUC. */
function targetLabel(target: ConversationTarget): string {
  return target.kind === 'direct' ? getDomain(target.peer) : target.room
}

function targetKey(target: ConversationTarget): string {
  return target.kind === 'direct' ? `direct\u0000${target.peer}` : `muc\u0000${target.room}`
}

function unavailableList(protocolId: string, displayName: string): ConversationSecurity {
  return { kind: 'unusable', protocolId, displayName, problems: [{ id: '', code: 'list-unavailable', detail: '' }] }
}

/** The identities that receive nothing, each with the reason the plugin gave. */
function problemsOf(identities: PeerIdentity[]): { id: string; code: string; detail: string }[] {
  return identities
    .filter((i) => !i.usedForEncryption)
    .map((i) => ({ id: i.id, code: i.problem?.code ?? i.notUsedReason ?? 'unknown', detail: i.problem?.detail ?? '' }))
}
