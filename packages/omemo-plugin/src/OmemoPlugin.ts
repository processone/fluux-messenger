// `OmemoPlugin` — the `E2EEPlugin` adapter over `@fluux/omemo`.
//
// It covers the identity/probe/trust half of the trait and the encrypt/claim/decrypt
// half — the XEP-0420 SCE seam where host plaintext meets OMEMO ciphertext. The host hands `encrypt` a serialized
// `<payload xmlns='jabber:client'>…</payload>` fragment; we SCE-wrap its children,
// OMEMO-encrypt the envelope, and emit an `<encrypted xmlns='urn:xmpp:omemo:2'>`.
// `decrypt` reverses that, returning a re-serialized `<payload>` (or a
// control-message / broken-session status — never unauthenticated content).
import { serializePayloadEnvelope, parsePayloadEnvelope, E2EEPluginError } from '@fluux/sdk'
import type {
  E2EEPlugin,
  E2EEProtocolDescriptor,
  PluginContext,
  IdentityInfo,
  IdentityTrustDecision,
  E2EESubscription,
  PeerSupport,
  BareJID,
  TrustState,
  VerificationMethod,
  VerificationFlow,
  ConversationTarget,
  ConversationHandle,
  EncryptedPayload,
  OutboundEncryptionOptions,
  DecryptResult,
  DeviceIdentifier,
  InboundDecryptContext,
  ArchiveDecryptItem,
  SecurityContext,
  XMLElementData,
} from '@fluux/sdk'
import { OmemoAccount, OmemoError, fingerprint } from '@fluux/omemo'
import type { OmemoMessage } from '@fluux/omemo'
import { PluginStorageOmemoStore } from './store'
import { addDeviceToOwnList, fetchDeviceList, subscribeDeviceList, bundleSource, publishBundle, type BundleLookup } from './pep'
import { applyDeviceList, candidateDevices, canSend, canonicalOwner, decisionFingerprint, DeviceTrustStore, hasStoredTrust, holdOtherDevices, identities, keyFingerprint, observeKey, type OmemoPeerIdentity, type OwnerTrust } from './deviceTrust'
import { buildEnvelope, parseEnvelope } from './sce'
import { buildEncrypted, parseEncrypted } from './encryptedElement'
import { elementToData, dataToElement, parseXml } from './stanzaData'
import { NS_DEVICES, NS_OMEMO, bundlesNode } from './namespaces'
import { removeOwnDevices } from './deviceLists'
import { surface } from './trust'

/** Upper bound on devices we encrypt to per recipient JID (defensive against a hostile device list). */
const DEVICE_CAP = 50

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

interface CurrentDevices {
  state: OwnerTrust
  lookup: BundleLookup
  ready: Map<number, string>
  invalid: Set<number>
  ownDevice?: number
  checkCurrent(): void
}

export const OMEMO_PLUGIN_ID = 'omemo:2'

export class OmemoPlugin implements E2EEPlugin {
  readonly descriptor: E2EEProtocolDescriptor = {
    id: OMEMO_PLUGIN_ID,
    displayName: 'OMEMO',
    discoFeatures: [`${NS_DEVICES}+notify`],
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
  private trust!: DeviceTrustStore
  private readonly watched = new Map<string, { subscription: E2EESubscription; revision: number }>()
  private readonly reads = new Map<string, Promise<CurrentDevices>>()
  private account: OmemoAccount | null = null
  /** In-flight first initialization, shared so concurrent callers never create competing identities. */
  private accountInit: Promise<OmemoAccount> | null = null
  /** Tail of the bundle publication queue: publications never overlap or finish out of order. */
  private publishQueue: Promise<unknown> = Promise.resolve()
  private withdrawing = false
  private readonly rng: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))

  async init(ctx: PluginContext): Promise<void> {
    this.ctx = ctx
    this.trust = new DeviceTrustStore(ctx.storage)
    this.watch(canonicalOwner(ctx.account.jid))
  }

  async shutdown(): Promise<void> {
    for (const watch of this.watched.values()) watch.subscription.unsubscribe()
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
      this.accountInit = OmemoAccount.create(store, this.rng).then(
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
    const acc = await this.ensureAccount()
    const myDeviceId = acc.publishableDeviceId()
    await acc.replenishPreKeys()
    await this.publishBundleNow(acc, true, beforePublish)
    await addDeviceToOwnList(this.ctx.xmpp, this.ctx.account.jid, myDeviceId, beforePublish)
    return {
      fingerprint: hex(acc.identityFingerprint()),
      devices: [{ jid: this.ctx.account.jid, deviceId: String(myDeviceId) }],
    }
  }

  /** Withdraw only this installation's PEP entries. The retained keys still decrypt archives. */
  async withdrawIdentity(beforePublish?: () => void): Promise<void> {
    this.withdrawing = true
    try {
      await this.publishQueue
      const identity = await new PluginStorageOmemoStore(this.ctx.storage).loadIdentity()
      if (!identity) return
      const { xmpp, account } = this.ctx
      try {
        await removeOwnDevices({
          query: (jid, node, max) => xmpp.queryPEP(jid, node, max, { strict: true }),
          publish: (node, item, options) => {
            beforePublish?.()
            return xmpp.publishPEP(node, item, options)
          },
        }, account.jid, 'omemo2', [identity.deviceId])
      } catch (error) {
        throw new E2EEPluginError('transient', 'omemo-withdraw-list', 'Could not withdraw the OMEMO device ID', error)
      }
      try {
        beforePublish?.()
        await xmpp.retractPEP(bundlesNode(), String(identity.deviceId))
      } catch (error) {
        throw new E2EEPluginError('transient', 'omemo-withdraw-bundle', 'Could not withdraw the OMEMO bundle', error)
      }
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
    const owner = canonicalOwner(peer)
    const stored = await this.trust.read(owner)
    // Select OMEMO even on a failed or empty read for known keys, so encrypt reports the reason.
    const supported = hasStoredTrust(stored) || (await this.refresh(owner)).state.ids.length > 0
    return { supported, ttl: 0, variant: NS_OMEMO }
  }

  getVerificationMethods(): VerificationMethod[] {
    return [
      {
        id: 'fingerprint-compare',
        displayName: 'Compare fingerprints',
        description: 'Confirm the safety number out of band.',
      },
    ]
  }

  async startVerification(_peer: BareJID, _method: VerificationMethod): Promise<VerificationFlow> {
    throw new Error('fingerprint-compare verification UI is a later sub-project')
  }

  private watch(owner: string): { subscription: E2EESubscription; revision: number } {
    const existing = this.watched.get(owner)
    if (existing) return existing
    const watch = { revision: 0, subscription: subscribeDeviceList(this.ctx.xmpp, owner, (ids) => {
      if (this.watched.get(owner) !== watch) return
      ++watch.revision
      const at = Date.now()
      let changed = false
      void this.trust.update(owner, (state) => {
        changed = state.ids.length !== ids.length || state.ids.some((id, i) => id !== ids[i])
        applyDeviceList(state, ids, at)
      }).then(() => {
        if (changed && this.watched.get(owner) === watch) this.ctx.reportPeerIdentitiesChanged?.(owner)
      }).catch((err) => {
        this.ctx.logger.warn('OMEMO: could not save a device list notification', err)
      })
    }) }
    this.watched.set(owner, watch)
    return watch
  }

  private refresh(owner: string): Promise<CurrentDevices> {
    const existing = this.reads.get(owner)
    if (existing) return existing
    const run = this.readCurrent(owner)
    this.reads.set(owner, run)
    const release = () => { if (this.reads.get(owner) === run) this.reads.delete(owner) }
    void run.then(release, release)
    return run
  }

  private async readCurrent(owner: string): Promise<CurrentDevices> {
    const watch = this.watch(owner)
    let revision = watch.revision
    const checkCurrent = () => {
      if (this.watched.get(owner) !== watch || watch.revision !== revision) {
        throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'OMEMO: device list or trust changed before handoff')
      }
    }
    let ids: number[]
    try {
      ids = await fetchDeviceList(this.ctx.xmpp, owner)
    } catch (err) {
      throw new E2EEPluginError('transient', 'omemo-device-list-unavailable', 'OMEMO: device list could not be read', err)
    }
    const at = Date.now()
    await this.trust.update(owner, (state) => {
      checkCurrent()
      if (state.ids.length !== ids.length || state.ids.some((id, i) => ids[i] !== id)) revision = ++watch.revision
      applyDeviceList(state, ids, at)
    })
    const lookup = bundleSource(this.ctx.xmpp, owner)
    const ownDevice = await this.ownDeviceId(owner)
    const candidates = candidateDevices(ids, DEVICE_CAP, ownDevice)
    const ready = new Map<number, string>()
    const invalid = new Set<number>()
    const keys = await Promise.all(candidates.map(async (id) => {
      try {
        const bundle = await lookup(id)
        if (!bundle) return null
        if (!OmemoAccount.hasValidBundleIdentity(bundle)) {
          invalid.add(id)
          return null
        }
        const fp = keyFingerprint(bundle.ik)
        if (OmemoAccount.isUsableBundle(bundle)) ready.set(id, fp)
        else invalid.add(id)
        return { id, fp }
      } catch {
        return null // A bundle is not evidence that the owner removed a device or changed its key.
      }
    }))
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

  private async filterWrappedKeys(msg: OmemoMessage, lists: Map<string, CurrentDevices>, verifiedPeer?: string): Promise<void> {
    const states = new Map(await Promise.all([...lists.keys()].map(async (owner) =>
      [owner, await this.trust.read(owner)] as const)))
    for (const list of lists.values()) list.checkCurrent()
    msg.keys = msg.keys.filter(({ jid, rid }) => {
      const fp = lists.get(jid)?.state.devices[rid]?.fingerprint
      const state = states.get(jid)
      return !!fp && !!state && canSend(state, rid, fp)
    })
    if (verifiedPeer && !msg.keys.some(({ jid, rid }) => {
      const fp = lists.get(jid)?.state.devices[rid]?.fingerprint
      return jid === verifiedPeer && !!fp && states.get(jid)?.keys[fp]?.decision === 'verified'
    })) {
      throw new E2EEPluginError('transient', 'omemo-device-list-changed', 'No verified OMEMO recipient remains for this send')
    }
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
    for (const row of out) {
      if (row.deviceId === ownDevice) {
        row.isThisDevice = true
        row.usedForEncryption = false
        row.allowedDecisions = []
        continue
      }
      if (!row.usedForEncryption) {
        if (row.notUsedReason === 'no-key' && current?.invalid.has(row.deviceId)) row.notUsedReason = 'invalid-key'
        continue
      }
      const sessions = current && await (await this.ensureAccount()).sessionPeerKeys(owner, row.deviceId)
      const reachable = current && (current.ready.get(row.deviceId) === row.fingerprint || sessions && sessions.some((key) => keyFingerprint(key) === row.fingerprint))
      if (reachable && canSend(state, row.deviceId, row.fingerprint)) {
        if (row.trust === 'unknown') {
          row.trust = 'tofu'
          row.allowedDecisions = row.allowedDecisions.filter((decision) => decision !== 'tofu')
        }
        continue
      }
      row.usedForEncryption = false
      row.notUsedReason = current?.invalid.has(row.deviceId) || !!sessions?.length ? 'invalid-key' : 'no-key'
    }
    return out
  }

  async setIdentityTrust(peer: BareJID, id: string, decision: IdentityTrustDecision): Promise<void> {
    const owner = canonicalOwner(peer)
    const stored = await this.trust.read(owner)
    const deviceId = /^\d+$/.test(id) ? Number(id) : NaN
    const discover = !decisionFingerprint(stored, id) && Number.isInteger(deviceId) && deviceId <= 0x7fff_ffff
    // Deciding about one device must not blind-trust its siblings before the verification is saved.
    const bundle = discover ? await bundleSource(this.ctx.xmpp, owner)(deviceId).catch(() => null) : null
    const discovered = bundle && OmemoAccount.hasValidBundleIdentity(bundle) ? keyFingerprint(bundle.ik) : undefined
    await this.trust.update(owner, (state) => {
      if (discovered && !decisionFingerprint(state, id)) observeKey(state, deviceId, discovered, 'bundle')
      const fp = decisionFingerprint(state, id)
      if (!fp) return
      const watch = this.watched.get(owner)
      if (watch) ++watch.revision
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
        if (listed.some((d) => d.id === row.deviceId && (!d.fingerprint || d.fingerprint === fingerprint))) delete row.inactiveSince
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
      const watch = this.watched.get(owner)
      if (watch) ++watch.revision
      if (decision === 'tofu' && state.keys[fingerprint]?.decision !== 'untrusted') return
      state.keys[fingerprint] = { decision, by: 'user' }
      if (legacy) (state.ownLegacyRows ??= {})[fingerprint] = legacy
    }, true)
    this.ctx.reportPeerIdentitiesChanged?.(owner)
  }

  async getPeerTrust(peer: BareJID): Promise<TrustState> {
    const owner = canonicalOwner(peer)
    const current = await this.refresh(owner).catch(async (err: unknown) => {
      const state = await this.trust.read(owner)
      if (!hasStoredTrust(state)) throw err
      return { state, ready: new Map<number, string>() }
    })
    const { state, ready } = current
    const live = state.ids.map((id) => state.keys[state.devices[id]?.fingerprint ?? '']?.decision)
    if (live.includes('held') || live.includes('untrusted')) return 'untrusted'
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
    return !record && fp && ready.get(Number(deviceId)) === fp && canSend(state, Number(deviceId), fp) ? 'tofu' : surface(record)
  }

  async getStoredDeviceTrust(device: NonNullable<SecurityContext['authenticatedDevice']>): Promise<TrustState> {
    const state = await this.trust.read(canonicalOwner(device.jid))
    return surface(state.keys[device.fingerprint])
  }

  // --- encrypt / claim / decrypt (the SCE seam). ---

  async openConversation(target: ConversationTarget): Promise<ConversationHandle> {
    if (target.kind !== 'direct') throw new Error('OMEMO M2a supports 1:1 conversations only')
    return { protocolId: this.descriptor.id, state: { peer: canonicalOwner(target.peer) } }
  }

  async closeConversation(_handle: ConversationHandle): Promise<void> {}

  private peerOf(handle: ConversationHandle): string {
    return (handle.state as { peer: string }).peer
  }

  private async recipients(acc: OmemoAccount, owner: string, current: CurrentDevices): Promise<number[]> {
    const reached: number[] = []
    for (const id of candidateDevices(current.state.ids, DEVICE_CAP, current.ownDevice)) {
      const fp = current.state.devices[id]?.fingerprint
      if (!fp || !canSend(current.state, id, fp)) continue
      const sessions = await acc.sessionPeerKeys(owner, id)
      if (sessions.some((key) => keyFingerprint(key) === fp)) {
        reached.push(id)
        continue
      }
      if (current.ready.get(id) !== fp) continue
      const bundle = await current.lookup(id)
      if (!bundle || keyFingerprint(bundle.ik) !== fp) continue
      current.checkCurrent()
      if (!canSend(await this.trust.read(owner), id, fp)) continue
      try {
        // A newly accepted identity gets its own ratchet slot, without replacing the old key's slot.
        await acc.processBundle(owner, id, bundle)
        reached.push(id)
      } catch (err) {
        this.ctx.logger.debug('OMEMO: could not establish a device session', err)
      }
    }
    return reached
  }

  private noRecipients(state: OwnerTrust): E2EEPluginError {
    const active = state.ids.map((id) => state.keys[state.devices[id]?.fingerprint ?? '']?.decision)
    const code = active.length === 0 ? 'omemo-no-active-devices'
      : active.every((d) => d === 'held' || d === 'untrusted') ? 'omemo-no-trusted-devices'
      : 'omemo-no-reachable-devices'
    return new E2EEPluginError('transient', code, `OMEMO: no usable OMEMO devices (${code})`)
  }

  async encrypt(handle: ConversationHandle, plaintext: Uint8Array, options?: OutboundEncryptionOptions): Promise<EncryptedPayload> {
    const acc = await this.ensureAccount()
    const peer = this.peerOf(handle)
    const own = canonicalOwner(this.ctx.account.jid)
    const current = await this.refresh(peer)
    const peerIds = await this.recipients(acc, peer, current)
    if (!peerIds.length) throw this.noRecipients(current.state)

    const recipients = [{ jid: peer, deviceIds: peerIds }]
    const lists = new Map([[peer, current]])
    if (peer !== own) {
      const siblings = await this.refresh(own)
      const deviceIds = await this.recipients(acc, own, siblings)
      if (deviceIds.length) recipients.push({ jid: own, deviceIds })
      lists.set(own, siblings)
    }
    const children = parsePayloadEnvelope(new TextDecoder().decode(plaintext)) ?? []
    const envelope = buildEnvelope(children, { to: peer, from: own, timeIso: new Date().toISOString() }, this.rng)
    const msg = await acc.encrypt(recipients, new TextEncoder().encode(envelope.toString()), { authorize: this.authorizeSend(lists) })
    await this.filterWrappedKeys(msg, lists, options?.requireVerifiedRecipient ? peer : undefined)
    if (!msg.keys.some((k) => k.jid === peer)) throw this.noRecipients(await this.trust.read(peer))
    const payload = {
      protocolId: this.descriptor.id,
      stanzaElement: elementToData(buildEncrypted(msg)),
      fallbackBody: '[This message is OMEMO-encrypted.]',
    }
    for (const list of lists.values()) list.checkCurrent()
    this.recordHandoff(msg, lists)
    return payload
  }

  tryClaimInbound(stanzaChild: XMLElementData): EncryptedPayload | null {
    if (stanzaChild.name !== 'encrypted' || stanzaChild.attrs?.xmlns !== NS_OMEMO) return null
    return { protocolId: this.descriptor.id, stanzaElement: stanzaChild }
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
          senderDevice: { jid: this.peerOf(handle), deviceId: '0' },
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

  private brokenResult(jid: string, deviceId: number | string = '0'): DecryptResult {
    return {
      status: 'broken-session',
      senderDevice: { jid, deviceId: String(deviceId) },
      securityContext: {
        protocolId: this.descriptor.id,
        trust: 'untrusted',
        notes: ['session could not be established'],
      },
    }
  }

  private async resolveInboundSecurity(senderJid: string, sid: number, identityKey: Uint8Array, source: 'live' | 'archive' | 'duplicate'): Promise<SecurityContext> {
    if (!identityKey.length) return { protocolId: this.descriptor.id, trust: 'untrusted' }
    const fp = keyFingerprint(identityKey)
    const state = source === 'duplicate' ? await this.trust.read(senderJid)
      : await this.trust.update(senderJid, (record) => {
        const previous = record.devices[sid]?.fingerprint
        observeKey(record, sid, fp, source)
        const watch = this.watched.get(senderJid)
        if (watch && source === 'live' && previous && previous !== record.devices[sid]?.fingerprint) ++watch.revision
      })
    return { protocolId: this.descriptor.id, trust: toSecurityTrust(surface(state.keys[fp])) }
  }

  /**
   * Failures that are NOT a broken session — an unreadable stanza, a message not addressed to
   * this device, an invalid SCE envelope or mismatched affixes. They are terminal for that
   * message but must never trigger session repair, which would overwrite a working session.
   */
  private malformed(why: string): E2EEPluginError {
    return new E2EEPluginError('permanent', 'malformed-data', `OMEMO: ${why}`)
  }

  /**
   * Publishes the current bundle, one publication at a time, so a slow older publish can never
   * land after a newer one. The account is marked published only after the server accepted the
   * revision that was read, so a failed publish leaves it dirty for the next attempt.
   */
  private publishBundleNow(acc: OmemoAccount, force: boolean, beforePublish?: () => void): Promise<void> {
    const run = this.publishQueue.then(async () => {
      if (this.withdrawing || (!force && !acc.isBundleDirty())) return
      const revision = acc.bundleRevision()
      const bundle = await acc.publishableBundleAsync()
      beforePublish?.()
      await publishBundle(this.ctx.xmpp, acc.publishableDeviceId(), bundle)
      acc.markBundlePublished(revision)
    })
    this.publishQueue = run.catch(() => undefined)
    return run
  }

  /** Re-publishes our bundle when decrypting consumed a one-time prekey (best effort). */
  private async republishBundleIfDirty(acc: OmemoAccount): Promise<void> {
    if (!acc.isBundleDirty()) return
    try {
      await this.publishBundleNow(acc, false)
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
    const conversationPeer = this.peerOf(handle)
    const senderJid = context?.isSelfOutgoing ? canonicalOwner(this.ctx.account.jid) : conversationPeer

    let msg: OmemoMessage
    try {
      msg = parseEncrypted(dataToElement(payload.stanzaElement))
    } catch {
      throw this.malformed('unreadable <encrypted> element')
    }

    // Import older decisions before a first incoming exchange can update the old session binding.
    this.watch(senderJid)
    await this.trust.finishMigration(senderJid)
    let content: Uint8Array
    let senderIdentityKey: Uint8Array
    try {
      ;({ content, senderIdentityKey } = await acc.decryptAuthenticated(senderJid, msg.sid, msg, {
        archive,
        ownJid: this.ctx.account.jid,
      }))
    } catch (err) {
      if (!(err instanceof OmemoError)) throw err
      if (err.code === 'session-broken') return this.brokenResult(senderJid, msg.sid)
      if (err.code === 'duplicate') {
        // Already consumed (redelivery, replay): nothing to show, and nothing to repair.
        // The host discards the stanza's cleartext body for a control message.
        return {
          status: 'control-message',
          senderDevice: { jid: senderJid, deviceId: String(msg.sid) },
          securityContext: await this.resolveInboundSecurity(
            senderJid,
            msg.sid,
            err.senderIdentityKey ?? new Uint8Array(0),
            'duplicate',
          ),
        }
      }
      throw this.malformed(err.message)
    }
    const historical = archive || context?.historicalDelivery
    const securityContext = await this.resolveInboundSecurity(senderJid, msg.sid, senderIdentityKey, historical ? 'archive' : 'live')
    if (!archive) await this.republishBundleIfDirty(acc)
    const senderDevice = { jid: senderJid, deviceId: String(msg.sid) }

    // 0-length recovered content = key-transport / empty ratchet advance.
    if (content.length === 0) return { status: 'control-message', senderDevice, securityContext }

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
    const expectedTo = context?.isSelfOutgoing ? conversationPeer : this.ctx.account.jid
    if (env.from !== undefined && bare(env.from) !== bare(senderJid)) {
      throw this.malformed('SCE <from> does not match the sender')
    }
    if (env.to !== undefined && bare(env.to) !== bare(expectedTo)) {
      throw this.malformed('SCE <to> does not match the conversation')
    }

    const plaintext = new TextEncoder().encode(serializePayloadEnvelope(env.content))
    const authoredAt = env.timeIso ? new Date(env.timeIso) : undefined
    return {
      plaintext, status: 'ok', senderDevice,
      securityContext: {
        ...securityContext,
        authenticatedDevice: { ...senderDevice, fingerprint: hex(fingerprint(senderIdentityKey)) },
      },
      ...(authoredAt ? { authoredAt } : {}),
    }
  }

  async repairSession(_handle: ConversationHandle, peer: BareJID, broken?: DeviceIdentifier): Promise<void> {
    if (!broken) return
    const owner = canonicalOwner(broken.jid)
    if (owner !== canonicalOwner(peer) && owner !== canonicalOwner(this.ctx.account.jid)) return
    const id = Number(broken.deviceId)
    const acc = await this.ensureAccount()
    const current = await this.refresh(owner)
    const fp = current.ready.get(id)
    if (!fp || !candidateDevices(current.state.ids, DEVICE_CAP, current.ownDevice).includes(id)) return
    const bundle = await current.lookup(id)
    if (!bundle || !canSend(await this.trust.read(owner), id, fp)) return
    current.checkCurrent()
    const lists = new Map([[owner, current]])
    await acc.repairMissingSession(owner, id, bundle, async (msg) => {
      await this.filterWrappedKeys(msg, lists)
      if (!msg.keys.length) return false
      current.checkCurrent()
      await this.ctx.xmpp.sendStanza(this.wrapMessage(owner, elementToData(buildEncrypted(msg))))
      this.recordHandoff(msg, lists)
      return true
    })
  }

  private wrapMessage(to: string, encrypted: XMLElementData): XMLElementData {
    return { name: 'message', attrs: { to, type: 'chat' }, children: [encrypted] }
  }
}
