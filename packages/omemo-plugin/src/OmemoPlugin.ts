// The SDK's protected payload becomes SCE for OMEMO 2 and UTF-8 body text for legacy.
// Both versions use one account identity and trust store, but their ratchets are separate.
import { xml } from '@xmpp/client'
import { serializePayloadEnvelope, parsePayloadEnvelope, E2EEPluginError } from '@fluux/sdk'
import type {
  E2EEPlugin,
  OmemoRoomRecipients,
  OmemoRoomDevices,
  E2EEProtocolDescriptor,
  PluginContext,
  IdentityInfo,
  IdentityTrustDecision,
  PeerIdentityListing,
  E2EESubscription,
  PeerSupport,
  BareJID,
  TrustState,
  VerificationMethod,
  VerificationFlow,
  ConversationTarget,
  ConversationHandle,
  EncryptedPayload,
  EncryptedAttachmentEligibility,
  OutboundEncryptionOptions,
  DecryptResult,
  DeviceIdentifier,
  InboundDecryptContext,
  ArchiveDecryptItem,
  SecurityContext,
  XMLElementData,
} from '@fluux/sdk'
import { OmemoAccount, OmemoError } from '@fluux/omemo'
import type { OmemoMessage, OmemoProtocol } from '@fluux/omemo'
import { PluginStorageOmemoStore } from './store'
import { addDeviceToOwnList, fetchDeviceList, subscribeDeviceList, bundleSource, publishBundle, legacyBundleNode, type BundleLookup } from './pep'
import { acceptDowngrade, applyVersionedLists, candidateDevices, canSend, canonicalOwner, decisionFingerprint, DeviceTrustStore, hasStoredTrust, hasTextOnlyDevice, holdNotifiedReturns, holdOtherDevices, identities, isHeldByDowngrade, keyFingerprint, observeKey, recordOmissions, usesOmemo2, type OmemoPeerIdentity, type OwnerTrust } from './deviceTrust'
import { buildEnvelope, parseEnvelope } from './sce'
import { assertOmissionEnvelope, buildEncrypted, parseEncrypted } from './encryptedElement'
import { elementToData, dataToElement, parseXml } from './stanzaData'
import { NS_DEVICES, NS_HINTS, NS_OMEMO, NS_LEGACY_OMEMO, NS_LEGACY_DEVICELIST, bundlesNode } from './namespaces'
import { isNodeAbsent, removeOwnDevices } from './deviceLists'
import { allowsEncryption, surface } from './trust'
import { isCorrectionMarker, legacyBody, legacyContent, splitLegacyMedia, withoutCorrectionMarker } from './legacyMedia'
import { buildLegacyEncrypted, legacyReplayKey, parseLegacyEncrypted } from './legacyWire'
import { failureKey, replayKey } from './replayKey'
import { boundedMap, ownerCoverage, resolveCoverage, ROOM_CONCURRENCY } from './roomDevices'
import { SessionFailures } from './sessionFailures'

const VERSIONS = ['omemo2', 'legacy'] as const
const LIST_RETRY_DELAYS_MS = [250, 750] as const
const TEMPORARY_LIST_ERRORS = new Set([
  'service-unavailable', 'remote-server-timeout', 'remote-server-not-found',
  'internal-server-error', 'resource-constraint', 'timeout',
])

function temporaryListError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const condition = (error as Error & { condition?: string }).condition
  return condition ? TEMPORARY_LIST_ERRORS.has(condition) :
    error.name === 'TimeoutError' || error.name === 'RequestTimeoutError' || TEMPORARY_LIST_ERRORS.has(error.message)
}

/** Upper bound on devices we encrypt to per recipient JID (defensive against a hostile device list). */
const DEVICE_CAP = 50

const sameList = (a: number[], b: number[]): boolean => a.length === b.length && a.every((id, i) => id === b[i])

const hex = (u: Uint8Array): string => [...u].map((b) => b.toString(16).padStart(2, '0')).join('')

/**
 * Narrow a stored/derived {@link TrustState} to the `SecurityContext.trust`
 * shape (which has no `unknown`). After a successful decrypt BTBV always yields
 * `tofu`/`untrusted`; `unknown` should not occur, but if it ever did we surface
 * the conservative `untrusted` rather than an over-trusting default.
 */
function toSecurityTrust(t: TrustState): SecurityContext['trust'] {
  return t === 'unknown' ? 'untrusted' : t
}

interface OutboundRoute {
  version: OmemoProtocol
  recipients: Array<{ jid: string; deviceIds: number[] }>
}

type Wrapped = { version: OmemoProtocol; message: OmemoMessage }

const sessionName = (version: OmemoProtocol, owner: string, id: number): string => `${version}/${owner}/${id}`

interface DeviceWatch {
  subscriptions: E2EESubscription[]
  revision: number
  /** A foreground list read supersedes any older notification check. */
  listRead: number
  /** Coalesced notifications still owe the interrupted caller a refresh. */
  interrupted: boolean
}

interface CurrentDevices {
  /** Local to a single room inspection. Never mutate the shared PEP read. */
  roomProtocol?: OmemoProtocol
  state: OwnerTrust
  lookup: (version: OmemoProtocol, id: number) => ReturnType<BundleLookup>
  ready: Map<number, string>
  invalid: Set<number>
  ownDevice?: number
  checkCurrent(): void
}

interface OutboundDevices {
  own: string
  current: CurrentDevices
  lists: Map<string, CurrentDevices>
}

// Share only pending work. A completed result is never a cache of recipients.
function shareRead<T>(reads: Map<string, Promise<T>>, owner: string, start: () => Promise<T>): Promise<T> {
  const existing = reads.get(owner)
  if (existing) return existing
  const run = start()
  reads.set(owner, run)
  const release = () => { if (reads.get(owner) === run) reads.delete(owner) }
  void run.then(release, release)
  return run
}

export const OMEMO_PLUGIN_ID = 'omemo:2'

export class OmemoPlugin implements E2EEPlugin {
  readonly descriptor: E2EEProtocolDescriptor = {
    id: OMEMO_PLUGIN_ID,
    displayName: 'OMEMO',
    discoFeatures: [`${NS_DEVICES}+notify`, `${NS_LEGACY_DEVICELIST}+notify`],
    securityLevel: 80,
    features: {
      forwardSecrecy: true,
      postCompromiseSecurity: true,
      multiDevice: true,
      groupChat: false,
      asynchronous: true,
      deniability: true,
    },
  }

  private ctx!: PluginContext
  private lifecycle?: symbol
  private trust!: DeviceTrustStore
  private failures!: SessionFailures
  private readonly watched = new Map<string, DeviceWatch>()
  private readonly reads = new Map<string, Promise<CurrentDevices>>()
  /** Sessions with an empty reply on its way, so a burst of messages gets one. */
  private readonly replying = new Set<string>()
  private readonly probes = new Map<string, Promise<CurrentDevices>>()
  private readonly discoveries = new Map<string, Promise<OutboundDevices>>()
  private readonly sendTails = new Map<string, Promise<void>>()
  private account: OmemoAccount | null = null
  /** In-flight first initialization, shared so concurrent callers never create competing identities. */
  private accountInit: Promise<OmemoAccount> | null = null
  /** Tail of the bundle publication queue: publications never overlap or finish out of order. */
  private publishQueue: Promise<unknown> = Promise.resolve()
  private withdrawing = false
  private publicationEpoch = 0
  private routesPaused = false
  private publicationPaused = false
  private maintenanceTimer?: ReturnType<typeof setTimeout>
  private maintenanceRun?: Promise<void>
  private registrationRecovery?: () => void
  private allowRotation = false
  private legacyPublicationDenied = false
  private retryDelay = 1_000
  private readonly rng: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))
  private readonly now: () => number

  constructor(private readonly options: {
    rotationGuard?: () => void
    now?: () => number
    legacyRotation?: boolean
    /** Allow a single room stanza with both versions during interoperability testing. */
    experimentalMixedRoomText?: boolean
    /** Local outbound policy. An unreadable policy must return 'blocked'. */
    roomProtocol?: (account: string, room: string) => OmemoProtocol | 'blocked' | undefined
  } = {}) {
    this.now = options.now ?? Date.now
  }

  async init(ctx: PluginContext): Promise<void> {
    this.ctx = ctx
    this.lifecycle = Symbol()
    this.routesPaused = false
    this.trust = new DeviceTrustStore(ctx.storage)
    this.failures = new SessionFailures(ctx.storage, this.now, (err) => ctx.logger.warn('OMEMO: could not record session failures', err))
    this.watch(canonicalOwner(ctx.account.jid))
    // A removal and return can both arrive before the first conversation
    // opens. The next IQ then shows only the final, unchanged device list.
    for (const owner of await this.trust.knownOwners()) this.watch(owner)
  }

  async shutdown(): Promise<void> {
    this.lifecycle = undefined
    this.pauseSignedPreKeyMaintenance()
    await this.publishQueue
    for (const watch of this.watched.values()) for (const subscription of watch.subscriptions) subscription.unsubscribe()
    this.watched.clear()
    this.reads.clear()
    await this.trust.flush()
    this.account = null
    this.accountInit = null
  }

  /** Lazily creates/loads the local `OmemoAccount`. Idempotent across restarts (`OmemoAccount.create` loads an existing identity when the store has one). */
  private async ensureAccount(): Promise<OmemoAccount> {
    if (this.account) return this.account
    if (!this.accountInit) {
      const store = new PluginStorageOmemoStore(this.ctx.storage)
      this.accountInit = OmemoAccount.create(store, this.rng, {
        now: this.now, trackInitialSignedPreKey: !!this.options.rotationGuard,
      }).then(
        (acc) => (this.account = acc),
        (err) => {
          this.accountInit = null // a failed initialization may be retried
          throw err
        },
      )
    }
    return this.accountInit
  }

  async ensureIdentity(beforePublish?: () => void): Promise<IdentityInfo> {
    const check = this.publicationGuard(beforePublish, true)
    check()
    const acc = await this.ensureAccount()
    const myDeviceId = acc.publishableDeviceId()
    await this.enqueuePublication(async () => {
      check()
      if (this.options.rotationGuard) {
        await acc.prepareInitialSignedPreKey(check)
        await acc.prepareLegacyRotation(check, this.options.legacyRotation === true)
      }
      await this.publishBundles(acc, VERSIONS, check, true)
      if (this.options.rotationGuard) await acc.confirmSignedPreKeyRegistration(this.now(), check)
    })
    return {
      fingerprint: hex(acc.identityFingerprint()),
      devices: [{ jid: this.ctx.account.jid, deviceId: String(myDeviceId) }],
    }
  }

  /** Withdraw only this installation's PEP entries. The retained keys still decrypt archives. */
  async withdrawIdentity(beforePublish?: () => void): Promise<void> {
    this.withdrawing = true
    this.pauseSignedPreKeyMaintenance()
    try {
      await this.publishQueue
      this.account?.forgetBundleAcknowledgement('omemo2')
      const identity = await new PluginStorageOmemoStore(this.ctx.storage).loadIdentity()
      if (!identity) return
      const { xmpp, account } = this.ctx
      const results = await Promise.allSettled(VERSIONS.map(async (version) => {
        try {
          await removeOwnDevices({
            query: (jid, node, max) => xmpp.queryPEP(jid, node, max, { strict: true }),
            publish: (node, item, options) => {
              beforePublish?.()
              return xmpp.publishPEP(node, item, options)
            },
          }, account.jid, version, [identity.deviceId])
        } catch (error) {
          throw new E2EEPluginError('transient', 'omemo-withdraw-list', `Could not withdraw the ${version} device ID`, error)
        }
        try {
          beforePublish?.()
          if (version === 'omemo2') await xmpp.retractPEP(bundlesNode(), String(identity.deviceId))
          else await xmpp.retractPEP(legacyBundleNode(identity.deviceId), 'current')
        } catch (error) {
          if (isNodeAbsent(error)) return
          throw new E2EEPluginError('transient', 'omemo-withdraw-bundle', `Could not withdraw the ${version} bundle`, error)
        }
      }))
      const failed = results.filter((result) => result.status === 'rejected')
      if (failed.length === 1) throw failed[0].reason
      if (failed.length > 1) throw new E2EEPluginError('transient', 'omemo-withdraw-incomplete',
        failed.map(({ reason }) => reason.message).join('; '), new AggregateError(failed.map(({ reason }) => reason)))
    } catch (error) {
      this.withdrawing = false
      throw error
    }
  }

  async getLocalDeviceId(): Promise<number | null> {
    const stored = await new PluginStorageOmemoStore(this.ctx.storage).loadIdentity()
    return stored?.deviceId ?? null
  }

  /**
   * Read-only OMEMO identity fingerprint (hex), for the verify dialog's
   * own-fingerprint display. Loads/creates the local account but NEVER
   * publishes — unlike {@link ensureIdentity}, which has PEP side effects and
   * must not run on the dialog hot path. Returns `null` only if the account
   * cannot be loaded.
   */
  async getOwnFingerprint(): Promise<string | null> {
    try {
      const acc = await this.ensureAccount()
      return hex(acc.identityFingerprint())
    } catch {
      return null
    }
  }

  async probePeer(peer: BareJID): Promise<PeerSupport> {
    const lifecycle = this.activeLifecycle()
    const owner = canonicalOwner(peer)
    const stored = await this.trust.read(owner)
    this.activeLifecycle(lifecycle)
    // Select OMEMO even on a failed or empty read for known keys, so encrypt reports the reason.
    const current = hasStoredTrust(stored) ? stored : (await shareRead(this.probes, owner,
      () => this.retryDiscovery(() => this.refresh(owner)))).state
    return { supported: hasStoredTrust(current) || current.ids.length > 0, ttl: 0,
      variant: current.ids.length > 0 && current.ids.every((id) => current.devices[id]?.version === 'legacy')
        ? NS_LEGACY_OMEMO : NS_OMEMO }
  }

  getVerificationMethods(): VerificationMethod[] {
    return []
  }

  async startVerification(_peer: BareJID, _method: VerificationMethod): Promise<VerificationFlow> {
    throw new E2EEPluginError('permanent', 'verification-method-unsupported', 'OMEMO does not start interactive verification')
  }

  private activeLifecycle(lifecycle = this.lifecycle): symbol {
    if (!lifecycle || lifecycle !== this.lifecycle) {
      throw new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO: account is no longer active')
    }
    return lifecycle
  }

  private watch(owner: string): DeviceWatch {
    this.activeLifecycle()
    const existing = this.watched.get(owner)
    if (existing) return existing
    const watch: DeviceWatch = { revision: 0, listRead: 0, interrupted: false, subscriptions: [] }
    watch.subscriptions = VERSIONS.map(version => subscribeDeviceList(this.ctx.xmpp, owner, ids => {
      if (!this.lifecycle || this.watched.get(owner) !== watch) return
      // On reconnect PEP may resume before outbound routes do. Preserve
      // omissions locally, leaving reconciliation to the next online read.
      const paused = this.routesPaused
      // Even matching PEP events and IQ replies can both predate a removal.
      // Invalidate immediately and refresh membership without granting trust.
      if (this.reads.delete(owner)) watch.interrupted = true
      this.invalidateWatchedRoutes(owner)
      const revision = watch.revision
      const read = ++watch.listRead
      const current = () => this.watched.get(owner) === watch && watch.revision === revision
      // Queue evidence before a second notification or foreground read can
      // supersede this IQ. Never use a notification to add a recipient.
      void this.trust.update(owner, state => recordOmissions(state, version, ids)).then(async () => {
        if (paused || !current()) return
        let changed = false
        if (read === watch.listRead) {
          const lists = await this.fetchLists(owner)
          if (!current()) return
          await this.trust.update(owner, state => {
            if (!current() || read !== watch.listRead) return
            changed = this.applyLists(state, lists)
          })
        }
        if (current() && (changed || watch.interrupted)) {
          watch.interrupted = false
          this.ctx.reportPeerIdentitiesChanged?.(owner)
        }
      }).catch(err => {
        if (!current() || read !== watch.listRead) return
        watch.interrupted = false
        this.ctx.logger.warn('OMEMO: could not confirm device list notification', err)
        this.ctx.reportPeerIdentitiesChanged?.(owner)
      })
    }, version))
    this.watched.set(owner, watch)
    return watch
  }

  private invalidateWatchedRoutes(owner: string): void {
    const watch = this.watched.get(owner)
    if (watch) ++watch.revision
    this.probes.delete(owner)
    const own = owner === canonicalOwner(this.ctx.account.jid)
    if (own) this.discoveries.clear()
    else this.discoveries.delete(owner)
    this.ctx.invalidateAttachmentEligibility?.(own ? null : owner)
  }

  private async refresh(owner: string, bundleLimit = DEVICE_CAP): Promise<CurrentDevices> {
    this.activeLifecycle()
    if (this.routesPaused) {
      throw new E2EEPluginError('transient', 'omemo-device-list-unavailable', 'OMEMO: device discovery is paused')
    }
    return shareRead(this.reads, owner, () => this.readCurrent(owner, bundleLimit))
  }

  private async fetchLists(owner: string): Promise<Record<OmemoProtocol, number[]>> {
    // Drain both queries before retrying. Never combine replies from different attempts.
    const [modern, legacy] = await Promise.allSettled(VERSIONS.map(version => fetchDeviceList(this.ctx.xmpp, owner, version)))
    if (modern.status === 'fulfilled' && legacy.status === 'fulfilled') {
      return { omemo2: modern.value, legacy: legacy.value }
    }
    const failures = [modern, legacy].filter(result => result.status === 'rejected')
    const cause = (failures.find(result => !temporaryListError(result.reason)) ?? failures[0]).reason
    throw new E2EEPluginError('transient', 'omemo-device-list-unavailable', 'OMEMO: device list could not be read', cause)
  }

  private async retryDiscovery<T>(read: () => Promise<T>): Promise<T> {
    const lifecycle = this.activeLifecycle()
    const epoch = this.publicationEpoch
    for (let attempt = 0; ; attempt++) {
      try {
        return await read()
      } catch (error) {
        const delay = LIST_RETRY_DELAYS_MS[attempt]
        if (delay === undefined || epoch !== this.publicationEpoch || !(error instanceof E2EEPluginError) ||
          error.code !== 'omemo-device-list-unavailable' || !temporaryListError(error.cause)) throw error
        await new Promise(resolve => setTimeout(resolve, delay))
        this.activeLifecycle(lifecycle)
        if (epoch !== this.publicationEpoch) throw error
      }
    }
  }

  private applyLists(state: OwnerTrust, lists: Record<OmemoProtocol, number[]>): boolean {
    const changed = VERSIONS.some(version => !sameList(state.lists?.[version] ??
      (version === 'omemo2' ? state.ids : []), lists[version]))
    const held = holdNotifiedReturns(state, lists)
    applyVersionedLists(state, lists, Date.now())
    return changed || held
  }

  private async readCurrent(owner: string, bundleLimit: number): Promise<CurrentDevices> {
    const watch = this.watch(owner)
    let revision = watch.revision
    const checkCurrent = () => {
      if (this.watched.get(owner) !== watch || watch.revision !== revision) {
        throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'OMEMO: device list or trust changed before handoff')
      }
    }
    ++watch.listRead
    const lists = await this.fetchLists(owner)
    const listed = await this.trust.update(owner, state => {
      checkCurrent()
      if (this.applyLists(state, lists)) revision = ++watch.revision
    })
    const ids = listed.ids
    const lookups = { omemo2: bundleSource(this.ctx.xmpp, owner), legacy: bundleSource(this.ctx.xmpp, owner, 'legacy') }
    const lookup: CurrentDevices['lookup'] = (version, id) => lookups[version](id)
    const ownDevice = await this.ownDeviceId(owner)
    checkCurrent()
    const candidates = candidateDevices(ids, DEVICE_CAP, ownDevice)
    const ready = new Map<number, string>()
    const invalid = new Set<number>()
    const keys = await boundedMap(candidates, bundleLimit, async (id) => {
      try {
        const version = listed.devices[id]?.version ?? 'omemo2'
        const bundle = await lookup(version, id)
        if (!bundle) return null
        if (!OmemoAccount.hasValidBundleIdentity(bundle, version)) {
          invalid.add(id)
          return null
        }
        const fp = keyFingerprint(bundle.ik)
        if (OmemoAccount.isUsableBundle(bundle, version)) ready.set(id, fp)
        else invalid.add(id)
        return { id, fp }
      } catch {
        return null // A bundle is not evidence that the owner removed a device or changed its key.
      }
    })
    const state = await this.trust.update(owner, (snapshot) => {
      checkCurrent()
      let changed = false
      for (const key of keys) {
        if (!key) continue
        const { fingerprint, needsBundle } = snapshot.devices[key.id] ?? {}
        observeKey(snapshot, key.id, key.fp, 'bundle')
        const device = snapshot.devices[key.id]
        if (device.fingerprint !== fingerprint || device.needsBundle !== needsBundle) changed = true
      }
      if (changed) revision = ++watch.revision
    })
    checkCurrent()
    return { state, lookup, ready, invalid, ownDevice, checkCurrent }
  }

  private async ownDeviceId(owner: string): Promise<number | undefined> {
    return owner === canonicalOwner(this.ctx.account.jid)
      ? (await new PluginStorageOmemoStore(this.ctx.storage).loadIdentity())?.deviceId
      : undefined
  }

  private authorizeSend(lists: Map<string, CurrentDevices>): (owner: string, id: number, ik: Uint8Array) => Promise<boolean> {
    return async (owner, id, ik) => {
      const current = lists.get(owner)
      const fp = keyFingerprint(ik)
      if (!current || current.state.devices[id]?.fingerprint !== fp) return false
      const state = await this.trust.read(owner)
      try {
        current.checkCurrent()
      } catch {
        return false
      }
      return canSend(state, id, fp)
    }
  }

  private async filterWrappedKeys(msg: OmemoMessage, lists: Map<string, CurrentDevices>): Promise<void> {
    const states = new Map(await Promise.all([...lists.keys()].map(async (owner) =>
      [owner, await this.trust.read(owner)] as const)))
    for (const list of lists.values()) list.checkCurrent()
    msg.keys = msg.keys.filter(({ jid, rid }) => {
      const fp = lists.get(jid)?.state.devices[rid]?.fingerprint
      const state = states.get(jid)
      return !!fp && !!state && canSend(state, rid, fp)
    })
  }

  private recordHandoff(msg: OmemoMessage, lists: Map<string, CurrentDevices>): void {
    for (const [owner, list] of lists) {
      const keys = msg.keys.filter((key) => key.jid === owner)
      if (!keys.length) continue
      // Enqueue only after the last fallible step before handing the ciphertext to its caller.
      void this.trust.update(owner, (state) => {
        for (const { rid } of keys) {
          const fp = list.state.devices[rid]?.fingerprint
          if (fp && canSend(state, rid, fp)) state.keys[fp] ??= { decision: 'tofu', by: 'blind-trust' }
        }
      }).catch((err) => this.ctx.logger.warn('OMEMO: could not record first key use', err))
    }
  }

  async listPeerIdentities(peer: BareJID): Promise<OmemoPeerIdentity[]> {
    return (await this.readPeerIdentities(peer)).identities
  }

  async readPeerIdentities(peer: BareJID): Promise<PeerIdentityListing<OmemoPeerIdentity>> {
    const owner = canonicalOwner(peer)
    let current: CurrentDevices | undefined
    let state: OwnerTrust
    try {
      current = await this.refresh(owner)
      state = current.state
    } catch (err) {
      if (!(err instanceof E2EEPluginError)) throw err
      state = await this.trust.read(owner)
      if (Object.keys(state.devices).length === 0) throw err
    }
    const ownDevice = current?.ownDevice ?? await this.ownDeviceId(owner)
    const out = identities(state, DEVICE_CAP, ownDevice)
    const acc = current && await this.loadRoutingAccount()
    for (const row of out) {
      if (row.deviceId === ownDevice) {
        row.isThisDevice = true
        row.usedForEncryption = false
        row.allowedDecisions = []
        continue
      }
      if (!current && (row.usedForEncryption || (row.notUsedReason === 'no-key' && row.inactiveSince === undefined))) {
        row.usedForEncryption = false
        delete row.notUsedReason
        continue
      }
      if (!row.usedForEncryption) {
        if (row.notUsedReason === 'no-key' && current?.invalid.has(row.deviceId)) row.notUsedReason = 'invalid-key'
        continue
      }
      const sessions = await acc?.sessionPeerKeys(owner, row.deviceId, row.version)
      const reachable = current && (current.ready.get(row.deviceId) === row.fingerprint || sessions && sessions.some((key) => keyFingerprint(key) === row.fingerprint))
      if (reachable && canSend(state, row.deviceId, row.fingerprint)) {
        if (row.trust === 'unknown') {
          row.trust = 'tofu'
          row.allowedDecisions = row.allowedDecisions.filter((decision) => decision !== 'tofu')
        }
        if (sessions?.length) row.canResetSession = true
        continue
      }
      row.usedForEncryption = false
      row.notUsedReason = current?.invalid.has(row.deviceId) || !!sessions?.length ? 'invalid-key' : 'no-key'
    }
    return { identities: out, ...(current ? {} : { listUnavailable: true }) }
  }

  async setIdentityTrust(peer: BareJID, id: string, decision: IdentityTrustDecision): Promise<void> {
    const owner = canonicalOwner(peer)
    if (decision === 'accept-downgrade') {
      await this.trust.update(owner, (state) => {
        if (acceptDowngrade(state, id)) this.invalidateWatchedRoutes(owner)
      })
      return
    }
    const stored = await this.trust.read(owner)
    const deviceId = /^\d+$/.test(id) ? Number(id) : NaN
    const discover = !decisionFingerprint(stored, id) && Number.isInteger(deviceId) && deviceId <= 0x7fff_ffff
    // Deciding about one device must not blind-trust its siblings before the verification is saved.
    let discovered: string | undefined
    if (discover) {
      const current = await this.refresh(owner).catch(() => undefined)
      discovered = current?.state.devices[deviceId]?.fingerprint
      if (!discovered && !current?.state.ids.includes(deviceId)) {
        const bundle = await bundleSource(this.ctx.xmpp, owner)(deviceId).catch(() => null)
        if (bundle && OmemoAccount.hasValidBundleIdentity(bundle)) discovered = keyFingerprint(bundle.ik)
      }
    }
    await this.trust.update(owner, (state) => {
      if (discovered && !decisionFingerprint(state, id)) observeKey(state, deviceId, discovered, 'bundle')
      const fp = decisionFingerprint(state, id)
      if (!fp) return
      this.invalidateWatchedRoutes(owner)
      const device = state.devices[id.split(':')[0]]
      if (decision !== 'untrusted' && device.fingerprint === fp && !device.needsBundle) delete device.pendingReturn
      state.keys[fp] = { decision, by: 'user' }
      if (decision === 'verified') holdOtherDevices(state)
    })
  }

  /** Remove's refusal applies to the fingerprint shown at confirmation, not the current key under that ID. */
  async refuseOwnFingerprint(fingerprint: string, legacy?: { deviceId: number; label?: string; inactiveSince?: number }): Promise<void> {
    await this.setOwnFingerprintDecision(fingerprint, 'untrusted', legacy)
  }

  async listLegacyOwnIdentities(listed?: ReadonlyArray<{ id: number; fingerprint?: string }>): Promise<OmemoPeerIdentity[]> {
    const state = await this.trust.update(canonicalOwner(this.ctx.account.jid), (snapshot) => {
      if (!listed) return
      for (const [fingerprint, row] of Object.entries(snapshot.ownLegacyRows ?? {})) {
        if (snapshot.ids.some((id) => snapshot.devices[id]?.fingerprint === fingerprint) ||
          listed.some((d) => d.id === row.deviceId && (!d.fingerprint || d.fingerprint === fingerprint))) delete row.inactiveSince
        else row.inactiveSince ??= Date.now()
      }
    })
    return Object.entries(state.ownLegacyRows ?? {}).map(([fingerprint, row]) => {
      const trust = surface(state.keys[fingerprint])
      return { id: fingerprint, fingerprint, ...row, trust, usedForEncryption: false,
        allowedDecisions: trust === 'untrusted' ? ['tofu'] : ['untrusted'] }
    })
  }

  async setOwnFingerprintDecision(fingerprint: string, decision: 'tofu' | 'untrusted', legacy?: {
    deviceId: number; label?: string; inactiveSince?: number
  }): Promise<void> {
    const ownFingerprint = await this.getOwnFingerprint()
    if (!ownFingerprint || !/^[a-f0-9]{64}$/.test(fingerprint) || ownFingerprint === fingerprint) {
      throw new E2EEPluginError('permanent', 'omemo-invalid-own-refusal', 'A decision requires another device’s fingerprint')
    }
    const owner = canonicalOwner(this.ctx.account.jid)
    await this.trust.update(owner, (state) => {
      if (decision === 'tofu' && state.keys[fingerprint]?.decision !== 'untrusted') return
      this.invalidateWatchedRoutes(owner)
      state.keys[fingerprint] = { decision, by: 'user' }
      if (legacy) (state.ownLegacyRows ??= {})[fingerprint] = legacy
    }, true)
    this.ctx.reportPeerIdentitiesChanged?.(owner)
  }

  async getPeerTrust(peer: BareJID): Promise<TrustState> {
    const owner = canonicalOwner(peer)
    const current = await this.refresh(owner).catch(async (err: unknown) => {
      const state = await this.trust.read(owner)
      if (!hasStoredTrust(state) && state.ids.length === 0) throw err
      return { state, unavailable: true, ready: new Map<number, string>() }
    })
    const { state, ready } = current
    if ('unavailable' in current) return 'untrusted'
    const live = state.ids.map((id) => state.keys[state.devices[id]?.fingerprint ?? '']?.decision)
    if (live.includes('held') || live.includes('untrusted') ||
      state.ids.some((id) => state.devices[id].pendingReturn || isHeldByDowngrade(state, id))) return 'untrusted'
    if (live.includes('verified')) return 'verified'
    if (live.includes('tofu') || [...ready].some(([id, fp]) => canSend(state, id, fp))) return 'tofu'
    // History prevents opportunistic downgrade but does not make the current peer verified.
    return hasStoredTrust(state) ? 'untrusted' : 'unknown'
  }

  async getDeviceTrust(peer: BareJID, deviceId: string): Promise<TrustState> {
    const owner = canonicalOwner(peer)
    const { state, ready } = await this.refresh(owner).catch(async () => ({ state: await this.trust.read(owner), ready: new Map<number, string>() }))
    const device = state.devices[deviceId]
    const fp = device?.fingerprint ?? decisionFingerprint(state, deviceId)
    if (device?.legacyRefusal) return 'untrusted'
    const record = state.keys[fp ?? '']
    if (device?.pendingReturn && record?.decision !== 'untrusted') return 'unknown'
    return !record && fp && ready.get(Number(deviceId)) === fp && canSend(state, Number(deviceId), fp) ? 'tofu' : surface(record)
  }

  async getStoredDeviceTrust(device: NonNullable<SecurityContext['authenticatedDevice']>): Promise<TrustState> {
    const state = await this.trust.read(canonicalOwner(device.jid))
    return surface(state.keys[device.fingerprint])
  }

  // --- encrypt / claim / decrypt (the SCE seam). ---

  async openConversation(target: ConversationTarget): Promise<ConversationHandle> {
    if (target.kind === 'muc') {
      return { protocolId: this.descriptor.id, state: { room: target.room } }
    }
    return { protocolId: this.descriptor.id, state: { peer: canonicalOwner(target.peer) } }
  }

  async closeConversation(_handle: ConversationHandle): Promise<void> {}

  private peerOf(handle: ConversationHandle): string {
    const peer = (handle.state as { peer?: string }).peer
    if (!peer) throw this.malformed('A direct conversation is required')
    return peer
  }

  private async loadRoutingAccount(): Promise<OmemoAccount | undefined> {
    const lifecycle = this.activeLifecycle()
    if (this.account) return this.account
    const store = new PluginStorageOmemoStore(this.ctx.storage)
    const identity = await store.loadIdentity()
    this.activeLifecycle(lifecycle)
    if (identity) return OmemoAccount.load(store, this.rng)
  }

  private async *recipientCandidates(acc: OmemoAccount | undefined, owner: string, current: CurrentDevices, version: OmemoProtocol) {
    for (const id of candidateDevices(current.state.ids, DEVICE_CAP, current.ownDevice)) {
      const device = current.state.devices[id]
      if ((current.roomProtocol ?? device?.version ?? 'omemo2') !== version) continue
      if (current.roomProtocol && !current.state.lists?.[version]?.includes(id)) continue
      const fp = device?.fingerprint
      if (!fp || !canSend(current.state, id, fp)) continue
      // A dual device is normally checked through its modern bundle. A room
      // pin may use its legacy route only after verifying the same identity,
      // including when a legacy session already exists.
      if (current.roomProtocol === 'legacy' && device.version === 'omemo2') {
        const bundle = await current.lookup('legacy', id).catch(() => undefined)
        current.checkCurrent()
        if (!bundle || !OmemoAccount.isUsableBundle(bundle, 'legacy') || keyFingerprint(bundle.ik) !== fp) continue
        if (!current.ready.has(id)) continue
      }
      const sessions = await acc?.sessionPeerKeys(owner, id, version)
      if (sessions?.some((key) => keyFingerprint(key) === fp)) {
        yield { id, fp }
        continue
      }
      if (current.ready.get(id) !== fp) continue
      current.checkCurrent()
      const bundle = await current.lookup(version, id)
      if (!bundle || keyFingerprint(bundle.ik) !== fp) continue
      current.checkCurrent()
      if (canSend(await this.trust.read(owner), id, fp)) yield { id, fp, bundle }
    }
  }

  private async recipients(acc: OmemoAccount, owner: string, current: CurrentDevices, version: OmemoProtocol): Promise<number[]> {
    const reached: number[] = []
    for await (const { id, bundle } of this.recipientCandidates(acc, owner, current, version)) {
      if (!bundle) {
        reached.push(id)
        continue
      }
      // A normal send must not consume a pending repair decision or silently
      // omit the affected device. New contacts still establish sessions normally.
      if (this.ctx.sessionRepairPending?.({ jid: owner, deviceId: String(id), version })) {
        throw new E2EEPluginError('transient', 'omemo-repair-pending', 'OMEMO: confirm session repair before sending')
      }
      try {
        // A newly accepted identity gets its own ratchet slot, without replacing the old key's slot.
        await acc.processBundle(owner, id, bundle, { protocol: version })
        reached.push(id)
      } catch (err) {
        this.ctx.logger.debug('OMEMO: could not establish a device session', err)
      }
    }
    return reached
  }

  private noRecipients(state: OwnerTrust): E2EEPluginError {
    const active = state.ids.map(id => {
      const device = state.devices[id]
      return device.pendingReturn ? 'held' : state.keys[device.fingerprint ?? '']?.decision
    })
    const code = active.length === 0 ? 'omemo-no-active-devices'
      : state.ids.some((id) => isHeldByDowngrade(state, id)) ? 'omemo-protocol-downgrade'
      : active.every((d) => d === 'held' || d === 'untrusted') ? 'omemo-no-trusted-devices'
      : 'omemo-no-reachable-devices'
    return new E2EEPluginError('transient', code, `OMEMO: no usable OMEMO devices (${code})`)
  }

  // Retry discovery only, before session setup or wrapping. Even an own-list
  // failure requires rereading the peer, who may have withdrawn a device.
  private outboundLists(peer: string) {
    return shareRead(this.discoveries, peer, () => this.retryDiscovery(() => this.readOutboundLists(peer)))
  }

  private async readOutboundLists(peer: string) {
    const lifecycle = this.activeLifecycle()
    const own = canonicalOwner(this.ctx.account.jid)
    const current = await this.refresh(peer)
    this.activeLifecycle(lifecycle)
    const lists = new Map([[peer, current]])
    if (peer !== own) lists.set(own, await this.refresh(own))
    return { own, current, lists }
  }

  /** Discover every allowed room destination without advancing sessions or recording first use. */
  async resolveOmemoRoomDevices(members: Extract<OmemoRoomRecipients, { status: 'ready' }>, preview?: OmemoProtocol): Promise<OmemoRoomDevices> {
    return this.discoverRoomDevices(members, undefined, preview)
  }

  async prepareOmemoRoomText(members: Extract<OmemoRoomRecipients, { status: 'ready' }>, body: string) {
    const lists = new Map<string, CurrentDevices>()
    const coverage = await this.discoverRoomDevices(members, lists)
    const blocked = (reason: string) => new E2EEPluginError('transient', 'omemo-room-' + reason, 'Cannot encrypt for the entire room')
    if (coverage.status === 'blocked') throw blocked(coverage.reason)
    if (!body || !coverage.isCurrent()) throw blocked('stale')
    if (!this.options.experimentalMixedRoomText && new Set(coverage.devices.map(d => d.version)).size > 1) {
      throw blocked('mixed')
    }
    const trust = this.trust
    const acc = await this.ensureAccount()
    const outbound: Wrapped[] = []
    for (const version of VERSIONS) {
      const expected = coverage.devices.filter(d => d.version === version)
      if (!expected.length) continue
      const recipients = []
      for (const jid of new Set(expected.map(d => d.jid))) {
        if (!coverage.isCurrent()) throw blocked('stale')
        const deviceIds = await this.recipients(acc, jid, lists.get(jid)!, version)
        if (deviceIds.length) recipients.push({ jid, deviceIds })
      }
      // A session can fail to open, or authorization can drop a key while wrapping.
      // Compare both stages against the original per-owner device set.
      const checkKeys = (keys: { jid: string; rid: number }[]) => {
        const missing = new Set(expected.map(d => d.jid + '/' + d.deviceId))
        if (!coverage.isCurrent()) throw blocked('stale')
        if (keys.length !== missing.size ||
            keys.some(k => !missing.delete(k.jid + '/' + k.rid))) throw blocked('coverage')
      }
      checkKeys(recipients.flatMap(({ jid, deviceIds }) => deviceIds.map(rid => ({ jid, rid }))))
      const text = version === 'legacy' ? body : buildEnvelope([xml('body', { xmlns: 'jabber:client' }, body)], {
        to: coverage.roomJid, from: coverage.account, timeIso: new Date().toISOString(),
      }, this.rng).toString()
      const message = await acc.encrypt(recipients, new TextEncoder().encode(text), {
        protocol: version, authorize: this.authorizeSend(lists),
      })
      await this.filterWrappedKeys(message, lists)
      checkKeys(message.keys)
      outbound.push({ version, message })
    }
    return {
      payload: this.outboundPayload(coverage.roomJid, outbound),
      localDevice: { jid: coverage.account, deviceId: String(acc.publishableDeviceId()), fingerprint: hex(acc.identityFingerprint()) },
      isCurrent: coverage.isCurrent,
      onWritten: () => {
        if (this.trust === trust) for (const { message } of outbound) this.recordHandoff(message, lists)
      },
    }
  }

  private async discoverRoomDevices(members: Extract<OmemoRoomRecipients, { status: 'ready' }>,
    lists?: Map<string, CurrentDevices>, preview?: OmemoProtocol): Promise<OmemoRoomDevices> {
    const policy = () => this.options.roomProtocol?.(members.account, members.roomJid)
    const pinned = policy()
    if (pinned === 'blocked') return { status: 'blocked', reason: 'disabled' }
    const protocol = preview ?? pinned
    const lifecycle = this.lifecycle
    const epoch = this.publicationEpoch
    const current = () => !!lifecycle && lifecycle === this.lifecycle && epoch === this.publicationEpoch &&
      !this.routesPaused && !this.withdrawing && members.isCurrent() && policy() === pinned
    if (!current()) return { status: 'blocked', reason: 'stale' }
    const own = canonicalOwner(this.ctx.account.jid)
    if (members.account !== own) return { status: 'blocked', reason: 'stale' }
    try {
      const acc = await this.loadRoutingAccount()
      if (!current()) return { status: 'blocked', reason: 'stale' }
      if (!acc) return { status: 'blocked', reason: 'no-identity' }
      return await resolveCoverage(members, own, current, async jid => {
        let list: CurrentDevices
        try {
          list = await this.retryDiscovery(() => {
            if (!current()) throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'Room membership changed')
            return this.refresh(jid, ROOM_CONCURRENCY)
          })
        } catch (error) {
          if (!(error instanceof E2EEPluginError) || error.code !== 'omemo-device-list-unavailable') throw error
          return { devices: [], excluded: [], issues: [{ jid, code: 'list-unavailable' }] }
        }
        if (!current() || (jid === own && list.ownDevice !== acc.publishableDeviceId())) {
          throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'OMEMO: room or account changed')
        }
        if (protocol) list = { ...list, roomProtocol: protocol }
        lists?.set(jid, list)
        const reachable = new Set<number>()
        if (list.state.ids.filter(id => id !== list.ownDevice).length <= DEVICE_CAP) {
          for (const version of VERSIONS) {
            for await (const { id } of this.recipientCandidates(acc, jid, list, version)) {
              if (!list.invalid.has(id)) reachable.add(id)
            }
          }
        }
        return { ...ownerCoverage(jid, list.state, list.ownDevice, reachable, DEVICE_CAP, protocol), checkCurrent: list.checkCurrent }
      })
    } catch (error) {
      const stale = !current() || (error instanceof E2EEPluginError && error.code === 'omemo-device-list-changed')
      return { status: 'blocked', reason: stale ? 'stale' : 'unavailable' }
    }
  }

  async checkAttachmentEligibility(
    jid: BareJID,
    options?: OutboundEncryptionOptions,
    retainRouteCheck?: (checkCurrent: () => void) => void,
  ): Promise<EncryptedAttachmentEligibility> {
    const lifecycle = this.activeLifecycle()
    const peer = canonicalOwner(jid)
    const acc = await this.loadRoutingAccount()
    this.activeLifecycle(lifecycle)
    const { current, lists } = await this.outboundLists(peer)
    let eligible = false
    let verified = false
    for (const version of VERSIONS) {
      for await (const { fp } of this.recipientCandidates(acc, peer, current, version)) {
        eligible = true
        verified ||= current.state.keys[fp]?.decision === 'verified'
      }
    }
    const checkCurrent = () => { for (const list of lists.values()) list.checkCurrent() }
    checkCurrent()
    if (!eligible) return { status: 'unresolved', code: this.noRecipients(current.state).code }
    if (options?.requireVerifiedRecipient && !verified) return { status: 'unresolved', code: 'omemo-device-list-changed' }
    retainRouteCheck?.(checkCurrent)
    return { status: 'supported' }
  }

  async encrypt(handle: ConversationHandle, plaintext: Uint8Array, options?: OutboundEncryptionOptions): Promise<EncryptedPayload> {
    const peer = this.peerOf(handle)
    // Start discovery immediately, including while earlier sends are backing
    // off. Only session setup and wrapping must wait for this peer's turn.
    const previous = this.sendTails.get(peer)
    const lifecycle = this.activeLifecycle()
    const epoch = this.publicationEpoch
    const ready = this.ensureAccount().then(async acc => {
      this.activeLifecycle(lifecycle)
      if (epoch !== this.publicationEpoch) throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'OMEMO: connection changed')
      return { acc, devices: await this.outboundLists(peer) }
    })
    const run = Promise.allSettled([previous, ready] as const).then(([, result]) => {
      if (result.status === 'rejected') throw result.reason
      const { acc, devices } = result.value
      for (const list of devices.lists.values()) list.checkCurrent()
      return this.encryptForDevices(acc, peer, devices, plaintext, options)
    })
    const tail = run.then(() => undefined, () => undefined)
    this.sendTails.set(peer, tail)
    try { return await run } finally {
      if (this.sendTails.get(peer) === tail) this.sendTails.delete(peer)
    }
  }

  private async encryptForDevices(acc: OmemoAccount, peer: string, devices: OutboundDevices,
    plaintext: Uint8Array, options?: OutboundEncryptionOptions): Promise<EncryptedPayload> {
    const { own, current, lists } = devices
    const children = parsePayloadEnvelope(new TextDecoder().decode(plaintext)) ?? []
    const corrected = children.some(isCorrectionMarker)
    const routes: OutboundRoute[] = []
    for (const version of VERSIONS) {
      const recipients = []
      for (const [jid, list] of lists) {
        const deviceIds = await this.recipients(acc, jid, list, version)
        if (deviceIds.length) recipients.push({ jid, deviceIds })
      }
      if (!recipients.length) continue
      if (version === 'legacy') {
        if (!recipients.some(({ jid }) => jid === peer) && legacyBody(withoutCorrectionMarker(children)) === undefined) continue
        const ids = recipients.flatMap(({ deviceIds }) => deviceIds)
        if (new Set(ids).size !== ids.length) {
          throw new E2EEPluginError('transient', 'omemo-legacy-device-id-collision', 'Legacy OMEMO cannot distinguish recipients with the same device ID')
        }
      }
      routes.push({ version, recipients })
    }
    if (!routes.some(({ recipients }) => recipients.some(({ jid }) => jid === peer))) throw this.noRecipients(current.state)

    // One pair of stanzas for all routes avoids duplicate captions and omitted-device notices on mixed accounts.
    const legacy = routes.some(route => route.version === 'legacy')
    const split = legacy && options?.attachmentCaption ? splitLegacyMedia(children, options.attachmentCaption) : undefined
    const wrap = async (parts: typeof children): Promise<Wrapped[]> => {
      const content = legacy ? legacyBody(withoutCorrectionMarker(parts)) : undefined
      if (legacy && content === undefined) {
        throw new E2EEPluginError('permanent', 'omemo-legacy-text-only', 'Unsupported protected content for legacy OMEMO')
      }
      const result: Wrapped[] = []
      for (const { version, recipients } of routes) {
        const text = version === 'legacy' ? content! :
          buildEnvelope(parts, { to: peer, from: own, timeIso: new Date().toISOString() }, this.rng).toString()
        const message = await acc.encrypt(recipients, new TextEncoder().encode(text), {
          protocol: version, authorize: this.authorizeSend(lists),
        })
        result.push({ version, message })
      }
      return result
    }
    const outbound = await wrap(split?.file ?? children)
    const caption = split && await wrap(split.caption)
    if (caption) {
      for (const { message } of caption) await this.filterWrappedKeys(message, lists)
    }
    for (const { message } of outbound) await this.filterWrappedKeys(message, lists)
    const allKeys = outbound.flatMap(({ message }) => message.keys)
    if (!allKeys.some((key) => key.jid === peer)) throw this.noRecipients(await this.trust.read(peer))
    if (options?.requireVerifiedRecipient && !allKeys.some(({ jid, rid }) => {
      const fp = current.state.devices[rid]?.fingerprint
      return jid === peer && !!fp && current.state.keys[fp]?.decision === 'verified'
    })) {
      throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'No verified OMEMO recipient remains for this send')
    }
    if (caption) {
      for (const [index, { message }] of outbound.entries()) {
        const keys = caption[index].message.keys
        if (keys.length !== message.keys.length || keys.some(({ jid, rid }, i) =>
          message.keys[i].jid !== jid || message.keys[i].rid !== rid)) {
          throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'Attachment and caption recipients differ')
        }
      }
    }
    const payload = this.outboundPayload(peer, outbound)
    Object.assign(payload, await this.textOnlyParticipants(peer))
    if (caption) payload.separateCaption = this.outboundPayload(peer, caption)
    if (corrected && outbound.some(({ version, message }) => version === 'legacy' && message.keys.length)) payload.needsOuterCorrection = true
    payload.assertCurrent = () => {
      for (const list of lists.values()) list.checkCurrent()
    }
    payload.assertCurrent()
    for (const { message } of outbound) this.recordHandoff(message, lists)
    return payload
  }

  /**
   * The participants who can only react and retract in cleartext, read from our own trust records:
   * a legacy envelope in the stanza proves nothing, since a server can add one.
   */
  private async textOnlyParticipants(peer: string, legacySender?: { jid: string; fingerprint: string }): Promise<Pick<SecurityContext, 'cleartextSignalsFrom'>> {
    const jids: string[] = []
    const own = canonicalOwner(this.ctx.account.jid)
    const ownDevice = (await this.ensureAccount()).publishableDeviceId()
    for (const jid of new Set([own, peer])) {
      const state = await this.trust.read(jid)
      const sentLegacy = legacySender?.jid === jid && !usesOmemo2(state, legacySender.fingerprint)
      if (sentLegacy || hasTextOnlyDevice(state, jid === own ? ownDevice : undefined)) jids.push(jid)
    }
    return jids.length ? { cleartextSignalsFrom: jids } : {}
  }

  private outboundPayload(peer: string, outbound: Wrapped[]): EncryptedPayload {
    // Put the contact's preferred envelope first; sibling-only copies still travel in the same stanza.
    const envelopes = outbound.filter(({ message }) => message.keys.length).sort((a, b) =>
      Number(b.message.keys.some((key) => key.jid === peer)) - Number(a.message.keys.some((key) => key.jid === peer)))
    const [stanzaElement, ...additionalStanzaElements] = envelopes.map(({ message, version }) =>
      elementToData(version === 'legacy' ? buildLegacyEncrypted(message) : buildEncrypted(message)))
    return {
      protocolId: this.descriptor.id,
      stanzaElement,
      ...(additionalStanzaElements.length && { additionalStanzaElements }),
      fallbackBody: '[This message is OMEMO-encrypted.]',
    }
  }

  tryClaimInbound(stanzaChild: XMLElementData): EncryptedPayload | null {
    if (stanzaChild.name === 'encrypted' && stanzaChild.attrs?.xmlns === NS_OMEMO) {
      return { protocolId: this.descriptor.id, stanzaElement: stanzaChild }
    }
    if (stanzaChild.name.split(':').at(-1) !== 'encrypted' ||
      !dataToElement(stanzaChild).is('encrypted', NS_LEGACY_OMEMO)) return null
    return { protocolId: this.descriptor.id, stanzaElement: stanzaChild }
  }

  async selectInboundEnvelope(elements: XMLElementData[]): Promise<XMLElementData> {
    const own = canonicalOwner(this.ctx.account.jid)
    const id = (await this.ensureAccount()).publishableDeviceId()
    const ordered = elements.map((element) => ({ element, parsed: dataToElement(element) }))
      .sort((a, b) => Number(b.parsed.getNS() === NS_OMEMO) - Number(a.parsed.getNS() === NS_OMEMO))
    for (const { element, parsed } of ordered) {
      // Do not fall back after selecting an addressed envelope, even if it is malformed or fails authentication.
      const ns = parsed.getNS()
      const headers = parsed.getChildren('header', ns)
      for (const header of headers) {
        const groups = ns === NS_LEGACY_OMEMO ? [header]
          : header.getChildren('keys', NS_OMEMO).filter((group) => group.attrs.jid === own)
        if (groups.some((group) => group.getChildren('key', ns).some((key) => Number(key.attrs.rid) === id))) {
          return element
        }
      }
    }
    return ordered[0].element
  }

  async decrypt(
    handle: ConversationHandle,
    payload: EncryptedPayload,
    context?: InboundDecryptContext,
  ): Promise<DecryptResult> {
    return this.decryptWith(handle, payload, context, false)
  }

  async decryptArchive(
    handle: ConversationHandle,
    payload: EncryptedPayload,
    context?: InboundDecryptContext,
  ): Promise<DecryptResult> {
    return this.decryptWith(handle, payload, context, true)
  }

  async decryptArchiveBatch(
    handle: ConversationHandle,
    items: ArchiveDecryptItem[],
  ): Promise<DecryptResult[]> {
    const out: DecryptResult[] = []
    for (const it of items) {
      // Keep the result array index-aligned with `items`. A failure that is not a
      // broken session occupies its slot as `unverifiable` (no plaintext) so it
      // neither shifts later results nor asks the host to repair a working session.
      try {
        out.push(await this.decryptWith(handle, it.payload, it.context, true))
      } catch (err) {
        out.push({
          status: 'unverifiable',
          senderDevice: { jid: it.context?.roomSender ?? this.peerOf(handle), deviceId: '0' },
          securityContext: {
            protocolId: this.descriptor.id,
            trust: 'untrusted',
            notes: [err instanceof Error ? err.message : 'could not decrypt'],
          },
        })
      }
    }
    return out
  }

  private brokenResult(jid: string, deviceId: number | string = '0', version: OmemoProtocol = 'omemo2'): DecryptResult {
    return {
      status: 'broken-session',
      senderDevice: { jid, deviceId: String(deviceId), version },
      securityContext: {
        protocolId: this.descriptor.id,
        trust: 'untrusted',
        notes: ['session could not be established'],
      },
    }
  }

  private async resolveInboundSecurity(senderJid: string, sid: number, identityKey: Uint8Array, source: 'live' | 'archive' | 'duplicate', version: OmemoProtocol = 'omemo2'): Promise<SecurityContext> {
    if (!identityKey.length) return { protocolId: this.descriptor.id, trust: 'untrusted' }
    const fp = keyFingerprint(identityKey)
    const state = source === 'duplicate' ? await this.trust.read(senderJid)
      : await this.trust.update(senderJid, (record) => {
        const previous = record.devices[sid]?.fingerprint
        const preferred = record.devices[sid]?.version
        observeKey(record, sid, fp, previous && preferred && preferred !== version ? 'archive' : source)
        if (!preferred && source === 'live') record.devices[sid].version = version
        // An authenticated message proves the support that a withheld list would hide.
        if (version === 'omemo2') record.devices[sid].omemo2 = true
        if (source === 'live' && previous !== record.devices[sid]?.fingerprint) this.invalidateWatchedRoutes(senderJid)
      })
    return { protocolId: this.descriptor.id, trust: toSecurityTrust(surface(state.keys[fp])) }
  }

  /**
   * Malformed wire data or SCE affixes are terminal without implying either
   * device omission or a broken session. Never repair on this evidence.
   */
  private malformed(why: string): E2EEPluginError {
    return new E2EEPluginError('permanent', 'malformed-data', `OMEMO: ${why}`)
  }

  private publicationGuard(beforePublish?: () => void, registering = false): () => void {
    const lifecycle = this.activeLifecycle()
    const epoch = this.publicationEpoch
    return () => {
      this.activeLifecycle(lifecycle)
      if (this.withdrawing || epoch !== this.publicationEpoch || (!registering && this.publicationPaused)) {
        throw new E2EEPluginError('transient', 'omemo-publication-paused', 'OMEMO publication was paused')
      }
      this.options.rotationGuard?.()
      beforePublish?.()
    }
  }

  private enqueuePublication<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.publishQueue.then(fn)
    this.publishQueue = run.catch(() => undefined)
    return run
  }

  private async publishBundles(acc: OmemoAccount, versions: readonly OmemoProtocol[], check: () => void,
    register = false, pending = false): Promise<void> {
    for (const version of versions) {
      if (!register && version === 'legacy' && this.legacyPublicationDenied) continue
      if (!register && !pending && !acc.isBundleDirty(version)) continue
      check()
      if (register) await acc.replenishPreKeys(version)
      const id = acc.publishableDeviceId()
      if (!register || version !== 'omemo2' || !this.options.rotationGuard ||
        (await acc.hasPendingSignedPreKey()) || !acc.hasAcknowledgedBundle(version)) {
        const { bundle, revision } = await acc.bundleForPublication(version)
        check()
        try {
          await publishBundle(this.ctx.xmpp, id, bundle, version)
        } catch (error) {
          check()
          const condition = (error as { condition?: string } | null)?.condition
          if (version === 'legacy' && this.options.rotationGuard && condition &&
              ['forbidden', 'not-authorized', 'not-allowed', 'feature-not-implemented'].includes(condition)) {
            this.legacyPublicationDenied = true
            this.ctx.logger.warn('OMEMO: legacy publication suspended until reconnect', condition)
          }
          throw error
        }
        const promoted = await acc.confirmBundlePublication(version, bundle.spkId, revision, this.now(), check)
        if (promoted && this.registrationRecovery) {
          check()
          const resumeRegistration = this.registrationRecovery
          this.registrationRecovery = undefined
          resumeRegistration()
        }
      }
      if (register) {
        check()
        await addDeviceToOwnList(this.ctx.xmpp, this.ctx.account.jid, id, check, version)
      }
    }
  }

  // The SDK may resume a stream without the desktop maintenance pause.
  // Never reuse an outstanding discovery or prepared route across reconnects.
  onReconnected(): void {
    this.invalidateDeviceRoutes()
  }

  private invalidateDeviceRoutes(): void {
    this.reads.clear()
    this.probes.clear()
    this.discoveries.clear()
    this.sendTails.clear()
    for (const watch of this.watched.values()) {
      ++watch.revision
      watch.interrupted = false
    }
  }

  pauseSignedPreKeyMaintenance(): void {
    if (!this.routesPaused) {
      this.routesPaused = true
      this.invalidateDeviceRoutes()
      if (this.lifecycle) this.ctx.invalidateAttachmentEligibility?.(null)
    }
    if (this.options.rotationGuard) this.publicationPaused = true
    ++this.publicationEpoch
    clearTimeout(this.maintenanceTimer)
    this.maintenanceTimer = undefined
    this.maintenanceRun = undefined
    this.registrationRecovery = undefined
    this.allowRotation = false
    this.legacyPublicationDenied = false
    this.retryDelay = 1_000
  }

  /** Before registration is ready, retire confirmed keys but only publish a candidate that may already be visible. */
  resumeSignedPreKeyMaintenance(onRegistrationRecovery?: () => void): Promise<void> {
    if (!this.lifecycle || this.withdrawing) return Promise.resolve()
    if (this.routesPaused) {
      this.routesPaused = false
      // Refresh visible security state on demand. Sends independently await
      // both lists for the contact and this account before choosing recipients.
      this.ctx.reportLocalKeyStateChanged?.()
    }
    if (!this.options.rotationGuard) return Promise.resolve()
    this.registrationRecovery = onRegistrationRecovery
    this.allowRotation = !onRegistrationRecovery
    return this.maintainSignedPreKeys()
  }

  private maintainSignedPreKeys(): Promise<void> {
    if (this.maintenanceRun) return this.maintenanceRun
    const allowRotation = this.allowRotation
    this.publicationPaused = false
    clearTimeout(this.maintenanceTimer)
    const epoch = this.publicationEpoch
    const check = this.publicationGuard()
    const reschedule = (delay: number) => {
      if (epoch !== this.publicationEpoch) return
      // Browser timers wrap past 2^31 ms, which is shorter than one rotation period.
      this.maintenanceTimer = setTimeout(() => { void this.maintainSignedPreKeys() },
        Math.min(0x7fff_ffff, Math.max(0, delay)))
    }
    const run = this.enqueuePublication(async () => {
      check()
      const acc = await this.ensureAccount()
      let delay = Infinity
      let failed = false
      for (const version of VERSIONS) {
        check()
        try {
          // Turning off creation still allows pending publication and expiry.
          const blocked = version === 'legacy' && this.legacyPublicationDenied
          const create = !blocked && allowRotation && (version === 'omemo2' || this.options.legacyRotation === true)
          let next = await acc.maintainSignedPreKeys(check, create, version)
          if (!blocked && (next.pending || (create && acc.isBundleDirty(version)))) {
            await this.publishBundles(acc, [version], check, false, next.pending)
            next = await acc.maintainSignedPreKeys(check, create, version)
          }
          if (!blocked && (next.pending || (create && acc.isBundleDirty(version)))) delay = 0
          else if (next.dueAt !== null) delay = Math.min(delay, next.dueAt - this.now())
        } catch {
          // A failed legacy publication must not starve OMEMO 2 or vice versa.
          if (version !== 'legacy' || !this.legacyPublicationDenied) failed = true
        }
      }
      check()
      if (failed) throw new Error('Signed prekey maintenance failed')
      this.retryDelay = 1_000
      if (Number.isFinite(delay)) reschedule(delay)
    }).catch(() => {
      if (epoch !== this.publicationEpoch) return
      // An offline or changed account must be explicitly resumed by its host.
      try { check() } catch { return }
      this.ctx.logger.warn('OMEMO: signed prekey maintenance will retry')
      reschedule(this.retryDelay)
      this.retryDelay = Math.min(60_000, this.retryDelay * 2)
    }).finally(() => {
      if (this.maintenanceRun !== run) return
      this.maintenanceRun = undefined
      if (epoch === this.publicationEpoch && allowRotation !== this.allowRotation) return this.maintainSignedPreKeys()
    })
    this.maintenanceRun = run
    return run
  }

  private async republishBundleIfDirty(acc: OmemoAccount): Promise<void> {
    if (!VERSIONS.some((version) => acc.isBundleDirty(version))) return
    try {
      const check = this.publicationGuard()
      await this.enqueuePublication(() => this.publishBundles(acc, VERSIONS, check))
    } catch (err) {
      this.ctx.logger.warn('OMEMO: could not republish bundle after prekey use', err)
    }
  }

  private async decryptWith(
    handle: ConversationHandle,
    payload: EncryptedPayload,
    context: InboundDecryptContext | undefined,
    archive: boolean,
  ): Promise<DecryptResult> {
    const acc = await this.ensureAccount()
    // For a self-outgoing carbon/MAM replay the ciphertext came from OUR other
    // device, so the session partner is our own JID, not the conversation peer.
    const room = (handle.state as { room?: string }).room
    const author = context?.roomSender
    if (room && (!author || context?.isSelfOutgoing || author.includes('/') || author === room || room.includes('/'))) {
      throw this.malformed('Inconsistent room sender')
    }
    if (!room && author !== undefined) throw this.malformed('Room author on a direct message')
    const conversationPeer = author ? canonicalOwner(author) : this.peerOf(handle)
    const senderJid = context?.isSelfOutgoing ? canonicalOwner(this.ctx.account.jid) : conversationPeer

    const element = dataToElement(payload.stanzaElement)
    const version = element.getNS() === NS_LEGACY_OMEMO ? 'legacy' : 'omemo2'
    const own = canonicalOwner(this.ctx.account.jid)
    let msg: OmemoMessage
    try {
      msg = version === 'legacy' ? parseLegacyEncrypted(element, own, acc.publishableDeviceId()) : parseEncrypted(element)
    } catch {
      throw this.malformed('unreadable <encrypted> element')
    }

    const replayKeyOf = (sender: string) => version === 'legacy'
      ? legacyReplayKey(msg, acc.publishableDeviceId(), sender) : replayKey(msg, acc.publishableDeviceId(), own, sender)

    const live = !archive && !context?.historicalDelivery && !context?.fromRetry
    const session = sessionName(version, senderJid, msg.sid)

    // Import older decisions before a first incoming exchange can update the old session binding.
    this.watch(senderJid)
    await this.trust.finishMigration(senderJid)
    let content: Uint8Array
    let senderIdentityKey: Uint8Array
    let replyDue: boolean
    let securityContext!: SecurityContext
    const historical = archive || context?.historicalDelivery
    try {
      ;({ content, senderIdentityKey, replyDue } = await acc.decryptAuthenticated(senderJid, msg.sid, msg, {
        archive,
        onAuthenticated: async (key) => {
          securityContext = await this.resolveInboundSecurity(senderJid, msg.sid, key, historical ? 'archive' : 'live', version)
        },
        ownJid: own,
        protocol: version,
      }))
    } catch (err) {
      if (!(err instanceof OmemoError)) throw err
      if (version === 'legacy' && !msg.payload && (err.code === 'not-addressed' || err.code === 'session-broken')) {
        return {
          status: 'control-message',
          senderDevice: { jid: senderJid, deviceId: String(msg.sid) },
          securityContext: { protocolId: this.descriptor.id, trust: 'untrusted' },
        }
      }
      if (version === 'omemo2' && err.code === 'not-addressed') {
        // A copy from this installation excludes its own sending device by design. One without a
        // payload is an empty message to our other devices, which the server reflects to us.
        if (msg.payload && senderJid === own && msg.sid === acc.publishableDeviceId()) throw this.malformed('same-device outgoing reflection')
        try {
          assertOmissionEnvelope(element, msg)
        } catch {
          throw this.malformed('unreadable <encrypted> element')
        }
        return {
          status: msg.payload ? 'not-addressed' : 'control-message',
          senderDevice: { jid: senderJid, deviceId: String(msg.sid) },
          securityContext: { protocolId: this.descriptor.id, trust: 'untrusted' },
        }
      }
      if (err.code === 'session-broken') return this.brokenResult(senderJid, msg.sid, version)
      // Older messages can belong to a session that was replaced since, so only live ones count.
      if (err.noMatchingKey && live && await this.failures.failed(session, await failureKey(msg, acc.publishableDeviceId(), own))) {
        return this.brokenResult(senderJid, msg.sid, version)
      }
      if (err.code === 'duplicate') {
        // Already consumed (redelivery, replay): nothing to show, and nothing to repair.
        // The host discards the stanza's cleartext body for a control message.
        const securityContext = await this.resolveInboundSecurity(
          senderJid, msg.sid, err.senderIdentityKey ?? new Uint8Array(0), 'duplicate', version,
        )
        const candidate = err.senderIdentityKey?.length ? await replayKeyOf(keyFingerprint(err.senderIdentityKey)) : undefined
        return {
          status: 'control-message',
          senderDevice: { jid: senderJid, deviceId: String(msg.sid) },
          securityContext: { ...securityContext, ...(candidate && { legacyReplayCandidate: candidate }) },
        }
      }
      throw this.malformed(err.message)
    }
    if (live) {
      await this.failures.opened(session)
      this.ctx.sessionRestored?.({ jid: senderJid, deviceId: String(msg.sid), version })
    }
    // The message can no longer be opened again, so handing it over must not wait for the server.
    if (!archive) void this.republishBundleIfDirty(acc)
    if (replyDue && !room && !context?.presenceHidden) void this.sendEmptyReply(acc, senderJid, msg.sid, keyFingerprint(senderIdentityKey), version)
    const senderDevice = { jid: senderJid, deviceId: String(msg.sid) }

    // 0-length recovered content = key-transport / empty ratchet advance.
    if (content.length === 0) return { status: 'control-message', senderDevice, securityContext }

    if (version === 'legacy') {
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(content)
      } catch {
        throw this.malformed('invalid legacy OMEMO text')
      }
      const plaintext = new TextEncoder().encode(serializePayloadEnvelope(
        room ? [xml('body', { xmlns: 'jabber:client' }, text)] : legacyContent(text)))
      const senderFingerprint = keyFingerprint(senderIdentityKey)
      return { status: 'ok', plaintext, senderDevice, securityContext: {
        ...securityContext, authenticatedDevice: { ...senderDevice, fingerprint: senderFingerprint },
        legacyReplayKey: await replayKeyOf(senderFingerprint),
        ...(!room && await this.textOnlyParticipants(conversationPeer, { jid: senderJid, fingerprint: senderFingerprint })),
      } }
    }

    let env: ReturnType<typeof parseEnvelope>
    try {
      env = parseEnvelope(parseXml(new TextDecoder().decode(content)))
    } catch {
      // Authenticated bytes that are not a valid SCE envelope: never surface them
      // as a decrypted body, but the session itself is fine.
      throw this.malformed('invalid SCE envelope')
    }

    // Present affixes must match who sent this and which conversation it belongs to,
    // so an authenticated message cannot be redirected into another conversation.
    const bare = (jid: string): string => jid.split('/')[0].toLowerCase()
    // Iris encrypts XEP-0359 origin-id alongside the body. Discard that
    // sender-provided ID. Only the room can assign the archive stanza ID.
    if (room && env.content.length === 2) {
      env.content = env.content.filter(child =>
        !(child.is('origin-id', 'urn:xmpp:sid:0') && child.attrs.id && child.children.length === 0))
    }
    if (room && (env.to !== room || env.content.length !== 1 || !env.content[0].is('body', 'jabber:client') ||
        env.content[0].children.some(child => typeof child !== 'string'))) {
      throw this.malformed('Expected an SCE text addressed to this room')
    }
    const expectedTo = room ?? (context?.isSelfOutgoing ? conversationPeer : this.ctx.account.jid)
    if (env.from !== undefined && bare(env.from) !== bare(senderJid)) {
      throw this.malformed('SCE <from> does not match the sender')
    }
    if (env.to !== undefined && bare(env.to) !== bare(expectedTo)) {
      throw this.malformed('SCE <to> does not match the conversation')
    }

    const plaintext = new TextEncoder().encode(serializePayloadEnvelope(env.content))
    const authoredAt = env.timeIso ? new Date(env.timeIso) : undefined
    const senderFingerprint = keyFingerprint(senderIdentityKey)
    return {
      plaintext, status: 'ok', senderDevice,
      securityContext: {
        ...securityContext,
        authenticatedDevice: { ...senderDevice, fingerprint: senderFingerprint },
        legacyReplayKey: await replayKeyOf(senderFingerprint),
        ...(!room && await this.textOnlyParticipants(conversationPeer)),
      },
      ...(authoredAt ? { authoredAt } : {}),
    }
  }

  async repairSession(handle: ConversationHandle, peer: BareJID, broken?: DeviceIdentifier,
    consent?: { userConfirmed: true; isCurrent?: () => boolean }): Promise<boolean> {
    if (consent?.userConfirmed !== true || !broken || consent.isCurrent?.() === false) return false
    const owner = canonicalOwner(broken.jid)
    if (owner !== canonicalOwner(peer) || owner !== this.peerOf(handle)) return false
    return this.startSession(owner, Number(broken.deviceId), broken.version, false, consent.isCurrent)
  }

  async resetSession(peer: BareJID, id: string): Promise<void> {
    const owner = canonicalOwner(peer)
    const row = (await this.listPeerIdentities(owner)).find((identity) => identity.id === id)
    if (!row?.canResetSession || !await this.startSession(owner, row.deviceId, row.version, true)) {
      throw new E2EEPluginError('transient', 'omemo-session-not-reset', 'OMEMO: could not start a new session with this device')
    }
  }

  /**
   * Send a device a key exchange. It gets one if it has no session with us, or if the session it
   * has is due for repair or `force` is set. Resolves whether one was sent.
   */
  private async startSession(owner: string, id: number, expected?: string, force = false, isCurrent?: () => boolean): Promise<boolean> {
    const acc = await this.ensureAccount()
    const current = await this.refresh(owner)
    const preferred = current.state.devices[id]?.version ?? 'omemo2'
    // A room may use legacy OMEMO with a dual device. Verify that exact
    // profile is still listed and bound to the same trusted identity.
    const version = expected ?? preferred
    if (version !== 'omemo2' && version !== 'legacy') return false
    if (version !== preferred && (force || version !== 'legacy' || !current.state.lists?.legacy?.includes(id))) return false
    const fp = current.ready.get(id)
    if (!fp || !candidateDevices(current.state.ids, DEVICE_CAP, current.ownDevice).includes(id)) return false
    const bundle = await current.lookup(version, id)
    if (!bundle || keyFingerprint(bundle.ik) !== fp || !canSend(await this.trust.read(owner), id, fp)) return false
    if (isCurrent?.() === false) return false
    current.checkCurrent()
    const lists = new Map([[owner, current]])
    const session = sessionName(version, owner, id)
    let sent = false
    await acc.repairSession(owner, id, bundle, async (msg, replaced) => {
      await this.filterWrappedKeys(msg, lists)
      if (!msg.keys.length || isCurrent?.() === false) return false
      current.checkCurrent()
      await this.ctx.xmpp.sendStanza(this.wrapEmptyMessage(owner, version, msg))
      sent = true
      this.recordHandoff(msg, lists)
      // Opening a missing OMEMO 2 session does not replace a working one.
      // If the peer keeps sending on its old session, allow the usual repair
      // after three distinct failures, with the normal replacement cooldown.
      if (version === 'omemo2' && !replaced && !force) await this.failures.opened(session)
      else await this.failures.replaced(session)
      return true
    }, { protocol: version, replace: async () => force || this.failures.isDue(session) })
    if (sent) this.ctx.sessionRestored?.({ jid: owner, deviceId: String(id), version })
    return sent
  }

  /**
   * Confirm a key exchange, or let the sender's ratchet turn. The recipient learns that this
   * device is online, so it goes only to a device that ordinary messages would go to, and the
   * caller leaves out anyone who may not see our presence. A failure is not reported: the next
   * message that needs a reply tries again.
   */
  private async sendEmptyReply(acc: OmemoAccount, owner: string, id: number, fp: string, version: OmemoProtocol): Promise<void> {
    const session = `${sessionName(version, owner, id)}/${fp}`
    if (this.replying.has(session)) return
    this.replying.add(session)
    try {
      const lifecycle = this.activeLifecycle()
      const known = (await this.trust.read(owner)).keys[fp]
      if (known && !allowsEncryption(known)) return
      const current = await this.refresh(owner)
      this.activeLifecycle(lifecycle)
      const lists = new Map([[owner, current]])
      const authorize = this.authorizeSend(lists)
      const message = await acc.encrypt([{ jid: owner, deviceIds: [id] }], new Uint8Array(0), {
        protocol: version,
        authorize: async (jid, rid, key) => keyFingerprint(key) === fp && authorize(jid, rid, key),
      })
      await this.filterWrappedKeys(message, lists)
      if (!message.keys.length) return
      this.activeLifecycle(lifecycle)
      await this.ctx.xmpp.sendStanza(this.wrapEmptyMessage(owner, version, message))
    } catch (err) {
      this.ctx.logger.debug('OMEMO: could not send an empty reply', err)
    } finally {
      this.replying.delete(session)
    }
  }

  private wrapEmptyMessage(to: string, version: OmemoProtocol, message: OmemoMessage): XMLElementData {
    const encrypted = elementToData(version === 'legacy' ? buildLegacyEncrypted(message) : buildEncrypted(message))
    // Without a body, a server may drop the message for an offline recipient unless told to keep it.
    const store = { name: 'store', attrs: { xmlns: NS_HINTS }, children: [] }
    return { name: 'message', attrs: { to, type: 'chat' }, children: [encrypted, store] }
  }
}
