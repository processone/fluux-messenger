import type { Rng } from '../primitives/bytes'
import type { IdentityRecord, OmemoStore, SessionRecord, SignedPreKeyRecord, SignedPreKeyRotationStore } from '../store/types'
import { maintainSignedPreKeys, SIGNED_PREKEY_PERIOD_MS } from './signedPreKeyRotation'
import { createIdentity, fingerprint, randomDeviceId, sameIdentity } from '../identity/identity'
import { generateSignedPreKey, generatePreKeys } from '../prekeys/prekeys'
import { x3dhInitiator, x3dhResponder } from '../x3dh/x3dh'
import {
  initRatchetInitiator,
  initRatchetResponder,
  ratchetEncrypt,
  ratchetDecrypt,
  decodeRatchetMessage,
  serializeRatchet,
  deserializeRatchet,
  keepReceivedKey,
  MAX_SKIP,
  MAX_STORED_SKIPPED_KEYS,
  type RatchetState,
  type ReceivedKey,
} from '../ratchet/ratchet'
import { payloadEncrypt, payloadDecrypt } from '../primitives/aead'
import { concatBytes, bytesEqual } from '../primitives/bytes'
import { OmemoError } from '../errors'
import {
  encodeAuthMessage,
  decodeAuthMessage,
  encodeKeyExchange,
  decodeKeyExchange,
  omemo2KeyMaterialLength,
  type OmemoKeyExchange,
} from '../omemo2/wire'
import { assertValidBundle, type Bundle, type OmemoMessage, type OmemoKey } from '../omemo2/codec'
import { xeddsaVerify } from '../primitives/xeddsa'
import type { OmemoProtocol } from '../protocol'
import { decodeLegacyAuth, decodeLegacyKeyExchange, encodeLegacyAuth, encodeLegacyKeyExchange, prefixKey, stripKey } from '../legacy/wire'
import { decryptLegacyPayload, encryptLegacyPayload, signLegacyPreKey, verifyLegacyPreKey } from '../legacy/crypto'

const SPK_ID = 1
const PREKEY_START = 1
const PREKEY_COUNT = 100
// Store ids above the uint32 wire range reserve distinct legacy prekeys without moving old records.
const LEGACY_KEY_OFFSET = 0x1_0000_0000

function keyOffset(protocol?: OmemoProtocol): number {
  return protocol === 'legacy' ? LEGACY_KEY_OFFSET : 0
}

interface SessionMeta {
  ad: number[] // Wire identities in initiator || responder order, retained for this session.
  kexPending: boolean
  pkId?: number
  pendingRepair?: number[]
  spkId?: number
  ek?: number[] // ephemeral pub, initiator side, while kexPending
  peerEk?: number[] // ephemeral pub of the key exchange that created this session, responder side
  /**
   * Store id of the one-time prekey the peer's exchange used. While that prekey is still held, the
   * message that brought the exchange was never handed over, so it may be opened once more.
   */
  spentPreKey?: number
  rejectedEks?: number[][] // ephemeral pubs of crossed initiations this session won against
  /**
   * Wire ids of the device's one-time prekeys that our starts before this one named: the replaced
   * session's and its kept starts', answered or not, plus those the replaced session carried here,
   * so a start no longer kept still counts. Never this session's own prekey. A later start never
   * names one, since the device deletes a prekey only when it reads the start naming it. Read on the
   * current session only; cleared when the device answers this session's start.
   */
  unansweredPreKeys?: number[]
  confirmedAt?: number // ms clock reading when the peer's first reply cleared kexPending, initiator side only
  /**
   * A second ratchet with the same device. With `drainUntil` it is an exchange this session won
   * against, kept to read its messages once each. Without, it is our own unanswered start, which the
   * peer may have chosen over this session.
   * `replaced` marks the session this one took over from: it may still read but never takes over
   * again. Its deadline only starts after the peer answers if our exchange is still pending or
   * `unanswered` marks a crossing in which the peer started this session. `other` is the second
   * ratchet that session had, read only while that session would still have read it.
   * A legacy start of ours carries what we send until the peer chooses, unless it is `readOnly`.
   */
  provisional?: Spare & { other?: Spare }
  /** Earlier local legacy starts displaced from the main and spare slots. Receive-only. */
  replacedStarts?: LegacyStart[]
}

interface LegacyStart {
  ek: number[]
  pkId?: number
  ratchet: number[]
  // The peer can still choose this start until it confirms another. Once set, never extended.
  drainUntil?: number
}

interface StoredSession {
  meta: SessionMeta
  ratchet: Uint8Array
  key: Uint8Array
}

interface SpareRatchet {
  meta: Omit<SessionMeta, 'provisional' | 'replacedStarts'>
  ratchet: number[]
}

type Spare = SpareRatchet & {
  drainUntil?: number
  replaced?: true
  unanswered?: true
  readOnly?: true
}

/**
 * How long after the peer's first reply a key exchange from a lower-sorting identity is still
 * read as the delayed first message of a crossed initiation we won, never as a replacement.
 * Offline delivery can hold such a message back for a while; a device that really lost its
 * state keeps resending the same key exchange, and the first copy after this window replaces
 * the session as usual.
 */
export const CROSSED_START_WINDOW_MS = 60 * 60 * 1000

/** Saving a session is expensive for a store that rewrites its whole file, so archive reads save rarely. */
export const ARCHIVE_CHECKPOINT_STEP = 250

/**
 * Whether an archive read that moved the chain by `advance` steps saves its position.
 * A longer move than the stored keys can cover would make unread messages unreadable, so it is
 * left unsaved while older pages may still arrive. Far behind, saving wins: past
 * {@link MAX_SKIP} nothing from this device could be read again.
 */
function isArchiveCheckpoint(advance: number): boolean {
  return advance >= ARCHIVE_CHECKPOINT_STEP && (advance <= MAX_STORED_SKIPPED_KEYS || advance > MAX_SKIP / 2)
}

/** XEP-0384: a message with this counter or higher in its sending chain must be answered by a heartbeat. */
const HEARTBEAT_COUNTER = 53

/**
 * Whether the sender needs an empty message from us: to stop repeating its key exchange, or to let
 * its ratchet turn. Anything we send on the current ratchet key does both, so one is enough until
 * the sender turns to a new key. An answer can be lost, so it is due again every
 * {@link HEARTBEAT_COUNTER} messages.
 */
function isReplyDue(before: RatchetState, after: RatchetState, kex: boolean): boolean {
  const counter = after.nr - 1
  if (after.ns === 0 && kex) return true
  if (counter < HEARTBEAT_COUNTER) return false
  if (after.ns === 0) return true
  const sameChain = before.dhRemote && after.dhRemote && bytesEqual(before.dhRemote, after.dhRemote)
  const previous = sameChain ? before.nr - 1 : -1
  return Math.floor(counter / HEARTBEAT_COUNTER) > Math.floor(previous / HEARTBEAT_COUNTER)
}

/** While our own legacy start is unanswered, a reply would travel on it instead of this session. */
function answersHere({ provisional }: SessionMeta, protocol: OmemoProtocol): boolean {
  return !provisional || !sendsOn(provisional, protocol)
}

/** A kept ratchet holds no ratchet of its own: a replaced session keeps two at most. */
function withoutOther({ other: _older, ...spare }: NonNullable<SessionMeta['provisional']>): Spare {
  return spare
}

/** Whether the second ratchet is our own unanswered start. */
function isOwnStart({ drainUntil }: NonNullable<SessionMeta['provisional']>): boolean {
  return drainUntil === undefined
}

/** Whether messages go out on the second ratchet instead of the session's own. */
function sendsOn(spare: NonNullable<SessionMeta['provisional']>, protocol?: OmemoProtocol): boolean {
  return protocol === 'legacy' && isOwnStart(spare) && !spare.readOnly
}

export interface DecryptedMessage {
  content: Uint8Array
  /** The identity key that authenticated this message. */
  senderIdentityKey: Uint8Array
  /** The sending device should be answered with an empty message. Never set for an archive read. */
  replyDue: boolean
}

export interface OmemoAccountOptions {
  /** Millisecond clock; defaults to `Date.now`. */
  now?: () => number
  /** Distinguish new keys from keys with an unknown publication date on restart. */
  trackInitialSignedPreKey?: boolean
}

/** Session record = [u32 metaLen][meta JSON][ratchet blob]. */
function packSession(meta: SessionMeta, ratchet: Uint8Array): Uint8Array {
  const m = new TextEncoder().encode(JSON.stringify(meta))
  const len = new Uint8Array([(m.length >>> 24) & 0xff, (m.length >>> 16) & 0xff, (m.length >>> 8) & 0xff, m.length & 0xff])
  return concatBytes(len, m, ratchet)
}
function unpackSession(blob: Uint8Array): { meta: SessionMeta; ratchet: Uint8Array } {
  const len = ((blob[0] << 24) | (blob[1] << 16) | (blob[2] << 8) | blob[3]) >>> 0
  const meta: SessionMeta = JSON.parse(new TextDecoder().decode(blob.slice(4, 4 + len)))
  return { meta, ratchet: blob.slice(4 + len) }
}

function isWireId(id: number): boolean {
  return Number.isInteger(id) && id >= 0 && id < LEGACY_KEY_OFFSET
}

/**
 * Authenticate the signed prekey before X3DH, independently of trust policy.
 * Every published one-time key must be in the selected wire format because any may be picked.
 */
function assertUsableBundle(bundle: Bundle, protocol?: OmemoProtocol): void {
  if (protocol === 'legacy') {
    stripKey(bundle.ik)
    stripKey(bundle.spk)
    if (!isWireId(bundle.spkId)) throw new Error('invalid legacy signed prekey id')
    const ids = new Set<number>()
    for (const { id, key } of bundle.preKeys) {
      if (!isWireId(id) || ids.has(id)) throw new Error('invalid or duplicate legacy one-time prekey id')
      ids.add(id)
      stripKey(key)
    }
    if (!bundle.preKeys.length || !OmemoAccount.hasValidBundleIdentity(bundle, protocol)) {
      throw new Error('invalid legacy OMEMO bundle or signed-prekey signature')
    }
    return
  }
  assertValidBundle(bundle)
  for (const otk of bundle.preKeys) {
    if (otk.key.length !== 32) throw new Error(`OMEMO bundle one-time prekey must be 32 bytes, got ${otk.key.length}`)
  }
  if (!OmemoAccount.hasValidBundleIdentity(bundle)) {
    throw new Error('OMEMO bundle signed-prekey signature verification failed')
  }
}

/**
 * The device's one-time prekeys that a start replacing `replaced` must not name: its own, those of
 * the starts it keeps, and those its list carries. The device deletes a prekey when it reads the
 * first start that names it, and a start it has not read yet keeps that prekey published, so a new
 * start naming it again could not be opened after the earlier one.
 */
function namedPreKeys(replaced?: SessionMeta): Set<number> {
  const spare = replaced?.provisional
  // A session's own prekey is never in its own list. Its kept starts' prekeys are, except in a record
  // saved before `unansweredPreKeys` existed.
  const kept = [replaced, spare?.meta, spare?.other?.meta].flatMap((start) => start?.pkId ?? [])
  const displaced = replaced?.replacedStarts?.flatMap(({ pkId }) => pkId ?? []) ?? []
  return new Set([...replaced?.unansweredPreKeys ?? [], ...kept, ...displaced])
}

/** `meta`, carrying every prekey that a start replacing `replaced` must not name. */
function withNamedPreKeys(meta: SessionMeta, replaced: SessionMeta): SessionMeta {
  const named = namedPreKeys(replaced)
  return named.size ? { ...meta, unansweredPreKeys: [...named] } : meta
}

/** The bundle's one-time prekeys outside `named`. */
function freshPreKeys(bundle: Bundle, named: Set<number>): Bundle['preKeys'] {
  const fresh = bundle.preKeys.filter(({ id }) => !named.has(id))
  // Refusing leaves the current session in place; a start naming a spent prekey would fail every
  // message until the next replacement.
  if (!fresh.length) throw new Error('every one-time prekey in the OMEMO bundle was named by an earlier start')
  return fresh
}

// An empty localpart is not a JID. Reserve this prefix without moving existing OMEMO 2 sessions.
const LEGACY_SESSION_PREFIX = '@legacy/'
function sessionPeer(peer: string, protocol?: OmemoProtocol): string {
  if (peer.startsWith(LEGACY_SESSION_PREFIX)) throw new Error('invalid OMEMO session peer')
  return protocol === 'legacy' ? LEGACY_SESSION_PREFIX + peer : peer
}

interface ReceiveOptions {
  /**
   * The message comes from an archive and may be read again, or arrive live. Reading it consumes
   * no key: it only moves the stored position from time to time, keeping the keys it passes.
   */
  archive?: boolean
  /**
   * Runs once the message is authenticated, before anything records it as read. Whatever must not be
   * lost with it belongs here: if this fails, the message still opens when it is delivered again.
   * It must not call the account, which is waiting for it.
   */
  onAuthenticated?: (senderIdentityKey: Uint8Array) => Promise<void>
  ownJid?: string
  protocol?: OmemoProtocol
}

export class OmemoAccount {
  /** Tail of the operation queue: session read/modify/write sequences run one at a time. */
  private queue: Promise<unknown> = Promise.resolve()
  private readonly bundles: Record<OmemoProtocol, { current: number; published: number | null }> = {
    omemo2: { current: 0, published: null },
    legacy: { current: 0, published: null },
  }

  private constructor(
    private store: OmemoStore,
    private rng: Rng,
    private id: IdentityRecord,
    private now: () => number = Date.now,
  ) {}

  /** Runs `fn` after every earlier queued operation has settled. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  static async create(store: OmemoStore, rng: Rng, opts?: OmemoAccountOptions): Promise<OmemoAccount> {
    const existing = await store.loadIdentity()
    if (existing) {
      const account = new OmemoAccount(store, rng, existing, opts?.now)
      await account.completeKeyMaterial()
      return account
    }
    // The identity is written LAST: an interrupted initialization leaves no
    // identity, so the next call starts over instead of adopting an identity
    // whose signed prekey or prekeys were never stored.
    const deviceId = randomDeviceId(rng)
    const identity = createIdentity(rng, deviceId)
    if (opts?.trackInitialSignedPreKey && store.signedPreKeyRotation) identity.trackInitialSignedPreKey = true
    await store.saveSignedPreKey(SPK_ID, generateSignedPreKey(rng, 0, identity.edSeed, SPK_ID))
    for (const pk of generatePreKeys(rng, PREKEY_START, PREKEY_COUNT)) await store.savePreKey(pk.id, pk)
    await store.saveIdentity(identity)
    return new OmemoAccount(store, rng, identity, opts?.now)
  }

  static async load(store: OmemoStore, rng: Rng, opts?: OmemoAccountOptions): Promise<OmemoAccount> {
    const identity = await store.loadIdentity()
    if (!identity) throw new Error('no identity in store; call create() first')
    return new OmemoAccount(store, rng, identity, opts?.now)
  }

  /** Restores missing key material after interrupted setup, without changing the identity. */
  private async completeKeyMaterial(protocol: OmemoProtocol = 'omemo2'): Promise<void> {
    const storedId = SPK_ID + keyOffset(protocol)
    const rotation = await this.rotationStore(protocol)?.load()
    if (!rotation && !(await this.store.loadSignedPreKey(storedId))) {
      await this.store.saveSignedPreKey(storedId, generateSignedPreKey(this.rng, 0, this.id.edSeed, SPK_ID))
      this.bundles[protocol].current++
    }
    await this.topUpPreKeys(protocol)
  }

  deviceId(): number {
    return this.id.deviceId
  }
  publishableDeviceId(): number {
    return this.id.deviceId
  }
  identityFingerprint(): Uint8Array {
    return fingerprint(this.id.edPub)
  }

  /** True while this protocol's published bundle is out of date. */
  isBundleDirty(protocol: OmemoProtocol = 'omemo2'): boolean {
    const { current, published } = this.bundles[protocol]
    return current !== (published ?? 0)
  }

  hasAcknowledgedBundle(protocol: OmemoProtocol): boolean {
    return this.bundles[protocol].published !== null && !this.isBundleDirty(protocol)
  }

  forgetBundleAcknowledgement(protocol: OmemoProtocol): void {
    this.bundles[protocol].published = null
  }

  /** The bundle revision to hand back to {@link markBundlePublished} once a publish of it succeeded. */
  bundleRevision(protocol: OmemoProtocol = 'omemo2'): number {
    return this.bundles[protocol].current
  }

  /** Records that this protocol's bundle as of `revision` reached the server. */
  markBundlePublished(revision: number, protocol: OmemoProtocol = 'omemo2'): void {
    const state = this.bundles[protocol]
    state.published = Math.max(state.published ?? 0, revision)
  }

  private async preKeyIds(protocol: OmemoProtocol): Promise<number[]> {
    const offset = keyOffset(protocol)
    return (await this.store.listPreKeyIds())
      .filter((id) => id >= offset && id < offset + LEGACY_KEY_OFFSET)
      .map((id) => id - offset)
  }

  /** Generates prekeys with fresh random ids until this protocol's pool holds {@link PREKEY_COUNT}. */
  private async topUpPreKeys(protocol: OmemoProtocol, count = PREKEY_COUNT): Promise<void> {
    const used = new Set(await this.preKeyIds(protocol))
    while (used.size < count) {
      // Random ids avoid reusing a consumed id; fall back to counting up if the rng keeps colliding.
      let id = randomDeviceId(this.rng)
      for (let tries = 0; used.has(id) && tries < 8; tries++) id = randomDeviceId(this.rng)
      while (used.has(id)) id = id >= 0x7fffffff ? 1 : id + 1
      const [pk] = generatePreKeys(this.rng, id, 1)
      await this.store.savePreKey(pk.id + keyOffset(protocol), pk)
      used.add(pk.id)
      this.bundles[protocol].current++
    }
  }

  /** Replaces consumed prekeys; check {@link isBundleDirty} afterwards to learn whether to republish. */
  replenishPreKeys(protocol: OmemoProtocol = 'omemo2'): Promise<void> {
    return this.serialize(() => this.topUpPreKeys(protocol))
  }

  async publishableBundleAsync(protocol: OmemoProtocol = 'omemo2'): Promise<Bundle> {
    return (await this.bundleForPublication(protocol)).bundle
  }

  bundleForPublication(protocol: OmemoProtocol): Promise<{ bundle: Bundle; revision: number }> {
    return this.serialize(async () => {
      if (protocol === 'legacy') await this.completeKeyMaterial(protocol)
      return { bundle: await this.readBundle(protocol), revision: this.bundleRevision(protocol) }
    })
  }

  prepareInitialSignedPreKey(check: () => void): Promise<void> {
    return this.serialize(async () => {
      const rotation = this.store.signedPreKeyRotation
      if (!this.id.trackInitialSignedPreKey || !rotation || await rotation.load()) return
      await this.importSignedPreKey(rotation, null, check)
    })
  }

  confirmSignedPreKeyRegistration(confirmedAt: number, check: () => void): Promise<void> {
    return this.serialize(async () => {
      const rotation = this.store.signedPreKeyRotation
      if (!rotation || await rotation.load()) return
      await this.importSignedPreKey(rotation, confirmedAt, check)
    })
  }

  private async importSignedPreKey(rotation: SignedPreKeyRotationStore, confirmedAt: number | null, check: () => void): Promise<void> {
    const active = await this.store.loadSignedPreKey(SPK_ID)
    if (!active) throw new Error('original OMEMO signed prekey missing')
    check()
    await rotation.save({ active, confirmedAt })
    await rotation.removeOriginal(check)
  }

  private rotationStore(protocol: OmemoProtocol) {
    return protocol === 'legacy' ? this.store.legacySignedPreKeyRotation : this.store.signedPreKeyRotation
  }

  /** Import the legacy slot before publication. Retry interrupted cleanup even with creation disabled. */
  prepareLegacyRotation(check: () => void, enable: boolean): Promise<void> {
    return this.serialize(async () => {
      const rotation = this.store.legacySignedPreKeyRotation
      if (!rotation) return
      const existing = await rotation.load()
      if (!existing) {
        if (!enable) return
        await this.completeKeyMaterial('legacy')
        const active = await this.store.loadSignedPreKey(LEGACY_KEY_OFFSET + SPK_ID)
        if (!active) throw new Error('Missing original legacy signed prekey')
        check()
        await rotation.save({ active, confirmedAt: null })
      }
      await rotation.removeOriginal(check)
    })
  }

  async hasPendingSignedPreKey(protocol: OmemoProtocol = 'omemo2'): Promise<boolean> {
    return !!(await this.rotationStore(protocol)?.load())?.pending
  }

  private legacyHighWater = 0
  private legacyAnchor?: { wall: number; elapsed: number }

  private legacyTime(state: { observedAt?: number; confirmedAt: number | null }, now: number): number {
    const floor = Math.max(this.legacyHighWater, state.observedAt ?? 0, state.confirmedAt ?? 0)
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + SIGNED_PREKEY_PERIOD_MS)) {
      throw new Error('Unreliable legacy rotation clock')
    }
    // An injected clock controls both time sources in deterministic hosts.
    // On desktop, a slow system clock must not extend an existing overlap.
    if (this.now === Date.now && typeof performance !== 'undefined') {
      const elapsed = performance.now()
      this.legacyAnchor ??= { wall: now, elapsed }
      const monotonic = this.legacyAnchor.wall + Math.floor(elapsed - this.legacyAnchor.elapsed)
      if (now > monotonic) this.legacyAnchor = { wall: now, elapsed }
      now = Math.max(now, monotonic)
    }
    if (now < floor) throw new Error('Legacy rotation clock moved backwards')
    this.legacyHighWater = now
    return now
  }

  maintainSignedPreKeys(check: () => void, allowRotation = true, protocol: OmemoProtocol = 'omemo2'): Promise<{ pending: boolean; dueAt: number | null }> {
    return this.serialize(async () => {
      const rotation = this.rotationStore(protocol)
      const state = await rotation?.load()
      if (!rotation || !state) return { pending: false, dueAt: null }
      const now = protocol === 'legacy' ? this.legacyTime(state, this.now()) : this.now()
      let current = state
      if (protocol === 'legacy' && state.previous && now > (state.observedAt ?? 0)) {
        // Commit expiry before allocating the next ID, even at ID exhaustion.
        current = { ...state, observedAt: now }
        if (now >= state.previous.expiresAt) delete current.previous
        check()
        await rotation.save(current)
      }
      const result = await maintainSignedPreKeys(rotation, current, now,
        allowRotation ? (id) => generateSignedPreKey(this.rng, 0, this.id.edSeed, id) : undefined, check)
      if (protocol === 'legacy' && !state.pending && result.pending) this.bundles.legacy.current++
      return result
    })
  }

  confirmBundlePublication(protocol: OmemoProtocol, id: number, revision: number, confirmedAt: number, check: () => void): Promise<boolean> {
    return this.serialize(async () => {
      const rotation = this.rotationStore(protocol)
      const state = await rotation?.load()
      check()
      if (rotation && state) {
        if ((state.pending ?? state.active).id !== id) return false
        if (protocol === 'legacy' && (state.pending || state.confirmedAt === null)) {
          confirmedAt = this.legacyTime(state, confirmedAt)
        }
        if (state.pending) {
          await rotation.save({ active: state.pending, confirmedAt,
            previous: { key: state.active, expiresAt: confirmedAt + SIGNED_PREKEY_PERIOD_MS } })
        } else if (state.confirmedAt === null) {
          await rotation.save({ ...state, confirmedAt })
        }
      }
      this.markBundlePublished(revision, protocol)
      return !!state?.pending
    })
  }

  private async signedPreKey(id: number, protocol: OmemoProtocol = 'omemo2'): Promise<SignedPreKeyRecord | null> {
    const rotation = this.rotationStore(protocol)
    const state = await rotation?.load()
    if (!state || !rotation) return this.store.loadSignedPreKey(id + keyOffset(protocol))
    if (state.active.id === id) return state.active
    if (state.pending?.id === id) return state.pending
    if (state.previous?.key.id !== id) return null
    if (protocol === 'legacy') {
      // Timers can be paused while offline. Enforce eligibility on every
      // exchange, including MAM, before consulting the one-time key pool.
      const now = this.legacyTime(state, this.now())
      if (now >= state.previous.expiresAt) {
        await rotation.save({ active: state.active, confirmedAt: state.confirmedAt, observedAt: now })
        return null
      }
    }
    return state.previous.key
  }

  private async readBundle(protocol: OmemoProtocol): Promise<Bundle> {
    const legacy = protocol === 'legacy'
    const offset = keyOffset(protocol)
    const state = await this.rotationStore(protocol)?.load()
    const spk = state ? state.pending ?? state.active : await this.store.loadSignedPreKey(SPK_ID + offset)
    if (!spk) throw new Error('signed prekey missing')
    const preKeys: Bundle['preKeys'] = []
    for (const id of await this.preKeyIds(protocol)) {
      const pk = await this.store.loadPreKey(id + offset)
      if (pk) preKeys.push({ id: pk.id, key: legacy ? prefixKey(pk.pub) : pk.pub })
    }
    if (legacy) {
      const publicKey = prefixKey(spk.pub)
      return { ik: this.wireIdentity(protocol), spkId: spk.id, spk: publicKey,
        spkSig: signLegacyPreKey(this.id.edSeed, this.id.edPub, publicKey), preKeys }
    }
    const bundle: Bundle = { ik: this.id.edPub, spkId: spk.id, spk: spk.pub, spkSig: spk.signature, preKeys }
    assertValidBundle(bundle)
    return bundle
  }

  /**
   * Binds a remote device's identity key to its trust record. First contact records
   * `undecided`; a record with no key yet adopts it; a DIFFERENT key replaces the
   * binding and drops the device to `untrusted`, unless the other version's session
   * still uses the old identity. A decision never carries over to a different key.
   */
  private async bindRemoteIdentity(peer: string, rid: number, ik: Uint8Array, protocol?: OmemoProtocol): Promise<void> {
    const existing = await this.store.loadTrust(peer, rid)
    if (!existing) {
      await this.store.saveTrust(peer, rid, { state: 'undecided', identityKey: ik })
    } else if (existing.identityKey.length === 0) {
      await this.store.saveTrust(peer, rid, { ...existing, identityKey: ik })
    } else if (!sameIdentity(existing.identityKey, ik)) {
      // A replacement in one version must not remove a decision still used by the other version.
      const others = await this.sessionPeerKeys(peer, rid, protocol === 'legacy' ? 'omemo2' : 'legacy')
      if (others.some((key) => sameIdentity(existing.identityKey, key))) return
      await this.store.saveTrust(peer, rid, { state: 'untrusted', identityKey: ik })
    }
  }

  /**
   * Establishes an initiator session for (peer, rid) from the peer's bundle, using one
   * randomly chosen published one-time prekey. An existing session is kept (returns
   * `false`) unless `replace` is set, because a second X3DH over a live ratchet would
   * desynchronise the peer. A replaced session still reads the messages already on their way.
   * A replacement never names a prekey that a start of ours named since the device last answered
   * one, and throws without changing anything when the bundle offers no other.
   * An identity-scoped store keeps other keys' sessions.
   */
  processBundle(peer: string, rid: number, bundle: Bundle, opts?: { replace?: boolean; protocol?: OmemoProtocol }): Promise<boolean> {
    return this.serialize(async () => {
      const protocol = opts?.protocol
      const sessionKey = sessionPeer(peer, protocol)
      assertUsableBundle(bundle, protocol)
      const existing = (await this.sessions(peer, rid, protocol)).find((session) =>
        !this.store.listSessions || bytesEqual(session.key, bundle.ik))
      if (existing && !opts?.replace) return false
      const preKeys = freshPreKeys(bundle, namedPreKeys(existing?.meta))
      if (existing) await this.consumeSpentPreKey(existing.meta, protocol)
      const { meta: started, ratchet } = this.initBundleSession(bundle, preKeys, protocol)
      const meta = existing ? this.replaceLocally(started, existing, protocol) : started
      await this.store.saveSession(sessionKey, rid, packSession(meta, serializeRatchet(ratchet)), bundle.ik)
      await this.bindRemoteIdentity(peer, rid, bundle.ik, protocol)
      return true
    })
  }

  /**
   * Start a session with a device that has none, or replace one that no longer opens its messages
   * when `replace` allows it. `replace` is asked inside the account's serialized operation, so
   * concurrent repairs cannot each replace the session. A replacement picks its prekey as
   * {@link processBundle} does.
   *
   * The new ratchet and the exact transport are saved together, so a failed handoff retries the
   * same exchange. Delivery reports whether this exchange replaced a previous session,
   * including when the transport is retried.
   */
  repairSession(peer: string, rid: number, bundle: Bundle, deliver: (msg: OmemoMessage, replaced: boolean) => Promise<boolean>,
    opts?: { protocol?: OmemoProtocol; replace?: () => Promise<boolean> }): Promise<void> {
    return this.serialize(async () => {
      const protocol = opts?.protocol ?? 'omemo2'
      const legacy = protocol === 'legacy'
      const slot = sessionPeer(peer, protocol)
      assertUsableBundle(bundle, protocol)
      const existing = (await this.sessions(peer, rid, protocol)).find((session) =>
        !this.store.listSessions || bytesEqual(session.key, bundle.ik))
      let meta: SessionMeta
      let ratchet: Uint8Array
      if (existing?.meta.pendingRepair) {
        ({ meta, ratchet } = existing)
      } else {
        if (existing && !await opts?.replace?.()) return
        const preKeys = freshPreKeys(bundle, namedPreKeys(existing?.meta))
        if (existing) await this.consumeSpentPreKey(existing.meta, protocol)
        const initial = this.initBundleSession(bundle, preKeys, protocol)
        const opening = legacy ? this.wrapLegacyOpening(initial.meta, initial.ratchet, bundle.ik)
          : this.wrapKey(peer, rid, initial.meta, initial.ratchet, new Uint8Array(32))
        meta = existing ? this.replaceLocally(initial.meta, existing, protocol) : initial.meta
        meta.pendingRepair = [...opening.key.data]
        ratchet = serializeRatchet(opening.state)
        await this.store.saveSession(slot, rid, packSession(meta, ratchet), bundle.ik)
      }
      const key = { jid: peer, rid, kex: true, data: Uint8Array.from(meta.pendingRepair!) }
      // A repeated legacy repair can use a fresh transport IV; the IV is not in the ratchet MAC.
      if (!await deliver({ sid: this.id.deviceId, keys: [key], ...(legacy && { iv: this.rng(12) }) }, !!meta.provisional?.replaced)) return
      delete meta.pendingRepair
      await this.store.saveSession(slot, rid, packSession(meta, ratchet), bundle.ik)
      await this.bindRemoteIdentity(peer, rid, bundle.ik, protocol)
    })
  }

  private wrapLegacyOpening(meta: SessionMeta, state: RatchetState, peerKey: Uint8Array) {
    const ik = this.wireIdentity('legacy')
    const step = ratchetEncrypt(state, this.rng(16), concatBytes(ik, peerKey), 'legacy')
    const data = encodeLegacyKeyExchange({
      pkId: meta.pkId!, spkId: meta.spkId!, ik, ek: Uint8Array.from(meta.ek!), message: encodeLegacyAuth(step.authMessage),
    })
    return { key: { data }, state: step.state }
  }

  private replaceLocally(started: SessionMeta, previous: StoredSession, protocol?: OmemoProtocol): SessionMeta {
    const meta = withNamedPreKeys({ ...started, provisional: this.retire(previous, protocol) }, previous.meta)
    if (protocol === 'legacy') this.keepLegacyStarts(meta, previous, true)
    return meta
  }

  private liveLegacyStarts({ replacedStarts }: SessionMeta, now = this.now()): LegacyStart[] {
    return (replacedStarts ?? []).filter(({ drainUntil }) =>
      drainUntil === undefined || withinCrossingWindow(now, drainUntil - CROSSED_START_WINDOW_MS))
  }

  /** Keep superseded initiator states without growing the tree of crossing candidates. */
  private keepLegacyStarts(next: SessionMeta, previous: StoredSession, localReplacement = false, confirmed = false): void {
    const key = this.peerKeyFromAd(Uint8Array.from(next.ad), 'legacy')
    if (!bytesEqual(previous.key, key)) return
    const now = this.now()
    const retained = this.liveLegacyStarts(previous.meta, now)
    const occupied = [next, next.provisional?.meta, next.provisional?.other?.meta]
      .flatMap((meta) => meta?.ek ? [meta.ek.join(',')] : [])
    const seen = new Set([...occupied, ...retained.map(({ ek }) => ek.join(','))])
    const remember = (start: SpareRatchet['meta'], ratchet: Uint8Array | number[], drainUntil?: number) => {
      if (!start.kexPending || !start.ek) return
      const exchange = start.ek.join(',')
      if (seen.has(exchange) || !bytesEqual(this.peerKeyFromAd(Uint8Array.from(start.ad), 'legacy'), key)) return
      retained.push({ ek: start.ek, pkId: start.pkId, ratchet: [...ratchet], drainUntil })
      seen.add(exchange)
    }
    if (localReplacement) remember(previous.meta, previous.ratchet)
    const spare = previous.meta.provisional
    if (spare && this.spareUse(previous.meta, 'legacy') === 'drain') {
      const deadline = spare.replaced && (previous.meta.kexPending || spare.unanswered) ? undefined : spare.drainUntil
      remember(spare.meta, spare.ratchet, deadline)
      const second = spare.other
      if (second && this.readsSecond(spare.meta, second, 'legacy')) {
        const ownDeadline = second.replaced && (spare.meta.kexPending || second.unanswered) ? undefined : second.drainUntil
        const end = Math.min(deadline ?? Infinity, ownDeadline ?? Infinity)
        remember(second.meta, second.ratchet, Number.isFinite(end) ? end : undefined)
      }
    }
    if (retained.length) {
      next.replacedStarts = confirmed ? retained.map((start) => start.drainUntil === undefined
        ? { ...start, drainUntil: now + CROSSED_START_WINDOW_MS } : start) : retained
    } else {
      delete next.replacedStarts
    }
  }

  /**
   * The given session, as the spare slot of the one that takes over from it. If the peer never
   * answered on it, the peer may still be on the session before it, so that one stays instead,
   * keeping its second ratchet only until that ratchet's own deadline.
   */
  private retire({ meta, ratchet }: { meta: SessionMeta; ratchet: Uint8Array }, protocol?: OmemoProtocol): SessionMeta['provisional'] {
    const spare = meta.provisional
    if (meta.kexPending && spare?.replaced) {
      const { other, ...replaced } = spare
      return other && !this.readsSecond(replaced.meta, other, protocol) ? replaced : spare
    }
    return this.replacedSpare({ meta, ratchet }, protocol)
  }

  /**
   * The peer may have sent on either ratchet of a crossed start, so a replaced session keeps both.
   * The second one keeps its own deadline: a replacement neither extends it nor revives it once over.
   */
  private replacedSpare({ meta, ratchet }: { meta: SessionMeta; ratchet: Uint8Array }, protocol?: OmemoProtocol): NonNullable<SessionMeta['provisional']> {
    const { provisional: second, replacedStarts: _starts, pendingRepair: _sent, unansweredPreKeys: _named, ...replaced } = meta
    return {
      meta: replaced, ratchet: [...ratchet], drainUntil: this.now() + CROSSED_START_WINDOW_MS, replaced: true,
      ...(second && this.readsSecond(replaced, second, protocol) && { other: withoutOther(second) }),
    }
  }

  /** Whether the session `holder` still reads its second ratchet: our own start, or one it drains. */
  private readsSecond(holder: Omit<SessionMeta, 'provisional'>, second: Spare, protocol?: OmemoProtocol): boolean {
    return isOwnStart(second) || this.spareUse({ ...holder, provisional: second }, protocol) === 'drain'
  }

  private initBundleSession(bundle: Bundle, preKeys: Bundle['preKeys'], protocol?: OmemoProtocol) {
    const legacy = protocol === 'legacy'
    const pick = this.rng(4)
    const index = (((pick[0] << 24) | (pick[1] << 16) | (pick[2] << 8) | pick[3]) >>> 0) % preKeys.length
    const otk = preKeys[index]
    const spk = legacy ? stripKey(bundle.spk) : bundle.spk
    const init = x3dhInitiator({
      protocol,
      identitySeed: this.id.edSeed,
      rng: this.rng,
      remoteIdentityEd: bundle.ik,
      remoteSignedPreKey: spk,
      remoteOneTimePreKey: legacy ? stripKey(otk.key) : otk.key,
    })
    const ratchet = initRatchetInitiator(init.sharedSecret, spk, this.rng, protocol)
    const meta: SessionMeta = {
      ad: [...this.wireIdentity(protocol), ...bundle.ik],
      kexPending: true,
      pkId: otk.id,
      spkId: bundle.spkId,
      ek: [...init.ephemeralPub],
    }
    return { meta, ratchet }
  }

  /**
   * Encrypt opaque content once per selected protocol and wrap its key and tag for each device.
   * Empty content sends no payload: OMEMO 2 transports 32 zero bytes; legacy transports an
   * AES-128 key and includes an IV in the header.
   */
  encrypt(
    recipients: Array<{ jid: string; deviceIds: number[] }>,
    content: Uint8Array,
    opts?: { protocol?: OmemoProtocol; authorize?: (jid: string, rid: number, identityKey: Uint8Array) => Promise<boolean> },
  ): Promise<OmemoMessage> {
    return this.serialize(async () => {
      const protocol = opts?.protocol
      const legacy = protocol === 'legacy'
      let iv: Uint8Array | undefined
      let keyAndHmac: Uint8Array
      let payload: Uint8Array | undefined
      if (legacy) {
        if (content.length === 0) {
          keyAndHmac = this.rng(16)
          iv = this.rng(12)
        } else {
          const sealed = encryptLegacyPayload(this.rng, content)
          keyAndHmac = sealed.keyMaterial
          iv = sealed.iv
          payload = sealed.payload
        }
      } else if (content.length === 0) {
        keyAndHmac = new Uint8Array(32)
      } else {
        const k = this.rng(32)
        const { ciphertext, tag } = payloadEncrypt(k, content)
        keyAndHmac = concatBytes(k, tag) // 48 bytes
        payload = ciphertext
      }

      const keys: OmemoKey[] = []
      for (const { jid, deviceIds } of recipients) {
        for (const rid of deviceIds) {
          if (!legacy) {
            const candidates = await this.sessions(jid, rid)
            if (!candidates.length) throw new Error(`no session for ${jid}/${rid}; call processBundle first`)
            let selected: typeof candidates[number] | undefined
            for (const candidate of candidates) {
              // Authorize the key that actually backs the ratchet, inside the account's serialized operation.
              if (!opts?.authorize || await opts.authorize(jid, rid, candidate.key)) {
                selected = candidate
                break
              }
            }
            if (!selected) continue
            const { meta, ratchet, key } = selected
            const state = deserializeRatchet(ratchet)
            state.rng = this.rng // re-inject real rng before any ratchet step (fail-loud stub otherwise)
            const wrapped = this.wrapKey(jid, rid, meta, state, keyAndHmac)
            keys.push(wrapped.key)
            await this.store.saveSession(jid, rid, packSession(meta, serializeRatchet(wrapped.state)), key)
            continue
          }
          const sessionKey = sessionPeer(jid, protocol)
          const candidates = await this.sessions(jid, rid, protocol)
          if (!candidates.length) throw new Error(`no session for ${jid}/${rid}; call processBundle first`)
          let selected: typeof candidates[number] | undefined
          for (const candidate of candidates) {
            if (!opts?.authorize || await opts.authorize(jid, rid, candidate.key)) {
              selected = candidate
              break
            }
          }
          if (!selected) continue
          const { meta, ratchet, key } = selected
          // A legacy peer may have adopted our initiating session instead of keeping its own.
          if (this.spareUse(meta, protocol) === 'expired') meta.provisional = undefined
          if (legacy && meta.replacedStarts) {
            const live = this.liveLegacyStarts(meta)
            if (live.length) meta.replacedStarts = live
            else delete meta.replacedStarts
          }
          const outbound = meta.provisional && sendsOn(meta.provisional, protocol) ? meta.provisional : undefined
          const sending = outbound?.meta ?? meta
          const wireIdentities = Uint8Array.from(sending.ad)
          const peerKey = this.peerKeyFromAd(wireIdentities, protocol)
          if (!bytesEqual(key, peerKey)) throw new Error('provisional OMEMO identity does not match the authorized session')
          const state = deserializeRatchet(outbound ? Uint8Array.from(outbound.ratchet) : ratchet)
          state.rng = this.rng
          // Legacy authenticates the sender first on each message; OMEMO 2 keeps initiator first.
          const ad = legacy ? concatBytes(this.wireIdentity(protocol), peerKey) : wireIdentities
          const rejected = legacy && sending.kexPending ? sending.rejectedEks?.at(-1) : undefined
          const step = ratchetEncrypt(state, keyAndHmac, ad, protocol, rejected && Uint8Array.from(rejected))
          const authBytes = (legacy ? encodeLegacyAuth : encodeAuthMessage)(step.authMessage)

          let data: Uint8Array
          if (sending.kexPending) {
            data = (legacy ? encodeLegacyKeyExchange : encodeKeyExchange)({
              pkId: sending.pkId!,
              spkId: sending.spkId!,
              ik: this.wireIdentity(protocol),
              ek: Uint8Array.from(sending.ek!),
              message: authBytes,
            })
          } else {
            data = authBytes
          }
          keys.push({ jid, rid, kex: sending.kexPending, data })
          const next = serializeRatchet(step.state)
          if (outbound) meta.provisional = { ...outbound, ratchet: [...next] }
          await this.store.saveSession(sessionKey, rid, packSession(meta, outbound ? ratchet : next), key)
        }
      }
      return { sid: this.id.deviceId, keys, ...(payload ? { payload } : {}), ...(iv ? { iv } : {}) }
    })
  }

  private wrapKey(jid: string, rid: number, meta: SessionMeta, state: RatchetState, keyAndHmac: Uint8Array) {
    const step = ratchetEncrypt(state, keyAndHmac, Uint8Array.from(meta.ad))
    const auth = encodeAuthMessage(step.authMessage)
    const data = meta.kexPending ? encodeKeyExchange({
      pkId: meta.pkId!, spkId: meta.spkId!, ik: this.id.edPub, ek: Uint8Array.from(meta.ek!), message: auth,
    }) : auth
    return { key: { jid, rid, kex: meta.kexPending, data }, state: step.state }
  }

  /**
   * Content-agnostic decrypt: authenticates the message and returns the RAW recovered content
   * bytes (no SCE/envelope parsing — that is the adapter's job). `senderJid` is the session
   * partner JID (the label under which the (senderJid, sid) session is stored).
   *
   * `opts.ownJid` is this account's bare JID: device ids are only unique per account, so the
   * key for this device is selected by (jid, rid), not rid alone. Failures throw an
   * {@link OmemoError} whose `code` separates a broken session from a replay or bad input.
   */
  decrypt(
    senderJid: string,
    sid: number,
    msg: OmemoMessage,
    opts?: ReceiveOptions,
  ): Promise<Uint8Array> {
    return this.decryptAuthenticated(senderJid, sid, msg, opts).then((r) => r.content)
  }

  /**
   * Like {@link decrypt}, but also returns the identity key that authenticated THIS message
   * (the one the session was built with), so callers derive trust from the key that actually
   * vouched for the content instead of from a mutable record or a fresh bundle lookup.
   */
  decryptAuthenticated(
    senderJid: string,
    sid: number,
    msg: OmemoMessage,
    opts?: ReceiveOptions,
  ): Promise<DecryptedMessage> {
    return this.serialize(() => this.decryptNow(senderJid, sid, msg, opts))
  }

  /**
   * The identity key that backs the stored session with `peer`/`rid`, or `null` when there is
   * none. Read-only: it never creates or changes a session.
   */
  async sessionPeerKey(peer: string, rid: number, protocol?: OmemoProtocol): Promise<Uint8Array | null> {
    return (await this.sessionPeerKeys(peer, rid, protocol))[0] ?? null
  }

  async sessionPeerKeys(peer: string, rid: number, protocol?: OmemoProtocol): Promise<Uint8Array[]> {
    return (await this.sessions(peer, rid, protocol)).map((session) => session.key)
  }

  private async sessions(peer: string, rid: number, protocol?: OmemoProtocol) {
    const sessionKey = sessionPeer(peer, protocol)
    const scoped = this.store.listSessions
    const primary = !scoped && await this.store.loadSession(sessionKey, rid)
    const records = scoped ? await scoped.call(this.store, sessionKey, rid) : primary ? [primary] : []
    const seen = new Set<string>()
    return records.flatMap((record: SessionRecord) => {
      const decoded = unpackSession(record)
      const key = this.peerKeyFromAd(Uint8Array.from(decoded.meta.ad), protocol)
      const id = key.join(',')
      // A scoped slot supersedes an unscoped record for the same key, never for a different key.
      if (seen.has(id)) return []
      seen.add(id)
      return [{ ...decoded, key }]
    })
  }

  /** A validated identity is evidence of rotation even when there are too few one-time prekeys to start a session. */
  static hasValidBundleIdentity(bundle: Bundle, protocol?: OmemoProtocol): boolean {
    if (protocol === 'legacy') return verifyLegacyPreKey(bundle.ik, bundle.spk, bundle.spkSig)
    return bundle.ik.length === 32 && bundle.spk.length === 32 && bundle.spkSig.length === 64 &&
      xeddsaVerify(bundle.ik, bundle.spk, bundle.spkSig)
  }

  /** Whether {@link processBundle} would accept this bundle: well formed, with a valid signed-prekey signature. */
  static isUsableBundle(bundle: Bundle, protocol?: OmemoProtocol): boolean {
    try {
      assertUsableBundle(bundle, protocol)
      return true
    } catch {
      return false
    }
  }

  private wireIdentity(protocol?: OmemoProtocol): Uint8Array {
    return protocol === 'legacy' ? prefixKey(this.identityFingerprint()) : this.id.edPub
  }

  private peerKeyFromAd(ad: Uint8Array, protocol?: OmemoProtocol): Uint8Array {
    const ownKey = this.wireIdentity(protocol)
    const first = ad.slice(0, ownKey.length)
    return bytesEqual(first, ownKey) ? ad.slice(ownKey.length) : first
  }

  private async decryptNow(
    senderJid: string,
    sid: number,
    msg: OmemoMessage,
    opts?: ReceiveOptions,
  ): Promise<DecryptedMessage> {
    const protocol = opts?.protocol ?? 'omemo2'
    const legacy = protocol === 'legacy'
    const mine = keyFor(msg, this.id.deviceId, opts?.ownJid)
    if (!mine) throw new OmemoError('not-addressed', 'message has no key for this device')

    let kex: OmemoKeyExchange | ReturnType<typeof decodeLegacyKeyExchange> | undefined
    let authMessage: { mac: Uint8Array; message: Uint8Array }
    let crossedAck: Uint8Array | undefined
    try {
      if (msg.iv && (!legacy || (msg.iv.length !== 12 && msg.iv.length !== 16))) {
        throw new Error('unexpected IV for OMEMO protocol')
      }
      if (legacy && !msg.iv) throw new Error('missing legacy IV')
      kex = mine.kex ? (legacy ? decodeLegacyKeyExchange : decodeKeyExchange)(mine.data) : undefined
      authMessage = (legacy ? decodeLegacyAuth : decodeAuthMessage)(kex ? kex.message : mine.data)
      const header = decodeRatchetMessage(authMessage.message, protocol)
      if ('crossedAck' in header && header.crossedAck instanceof Uint8Array) crossedAck = header.crossedAck
    } catch (e) {
      throw new OmemoError('malformed', e instanceof Error ? e.message : 'malformed OMEMO key data')
    }

    const sessions = await this.sessions(senderJid, sid, protocol)
    const existing = kex && (this.store.listSessions ? sessions.find(({ key }) => bytesEqual(key, kex.ik)) : sessions[0])
    const interrupted = existing && kex && await this.isInterrupted(existing.meta, kex.ek) ? existing : undefined
    if (!opts?.archive) {
      for (const session of sessions) if (session !== interrupted) await this.consumeSpentPreKey(session.meta, protocol)
    }
    if (kex) {
      const open = () => this.decryptInSession(senderJid, sid, msg, authMessage, existing, kex, protocol, opts, crossedAck)
      if (!interrupted) return open()
      const { spentPreKey } = interrupted.meta
      const result = await open().catch((err) => {
        if (!(err instanceof OmemoError)) throw err
        return this.reopen(interrupted.meta, msg, authMessage, kex, protocol, opts)
      })
      if (!opts?.archive) await this.consumeSpentPreKey({ spentPreKey }, protocol)
      return result
    }
    if (!sessions.length) throw new OmemoError('session-broken', `no session for ${senderJid}/${sid}`)
    let failure: OmemoError | undefined
    let duplicate: OmemoError | undefined
    for (const existing of sessions) {
      try {
        return await this.decryptInSession(senderJid, sid, msg, authMessage, existing, undefined, protocol, opts)
      } catch (err) {
        if (!(err instanceof OmemoError)) throw err
        if (err.code === 'duplicate') duplicate ??= err
        // A session that opened the message and then rejected its content is the one that matches it.
        else if (!failure || (failure.noMatchingKey && !err.noMatchingKey)) failure = err
      }
    }
    // An ordinary (not key-exchange) message carries a ratchet header, not the sender's identity key.
    // Try retained sessions before treating a plausible old counter as a replay.
    throw duplicate ?? failure ?? new OmemoError('malformed', 'no matching OMEMO ratchet')
  }

  /** The ratchet a peer's key exchange starts, and the store id of the one-time prekey it used. Reads only. */
  private async openExchange(kex: OmemoKeyExchange | ReturnType<typeof decodeLegacyKeyExchange>, protocol: OmemoProtocol) {
    const legacy = protocol === 'legacy'
    const offset = keyOffset(protocol)
    const spk = await this.signedPreKey(kex.spkId, protocol)
    // An unknown prekey id proves nothing alone: the peer may have an old bundle of ours, but
    // anyone can also write one.
    if (!spk) throw new OmemoError('malformed', 'key exchange names an unknown signed prekey', undefined, true)
    const storePreKeyId = kex.pkId === undefined ? undefined : kex.pkId + offset
    const otk = storePreKeyId === undefined ? null : await this.store.loadPreKey(storePreKeyId)
    // Consuming the prekey is what stops an exchange from being opened again. Without it, one
    // whose sender skipped the prekey would open every time. Legacy exchanges may name none.
    if (storePreKeyId !== undefined && !otk) throw new OmemoError('malformed', 'key exchange names an unknown one-time prekey', undefined, true)
    let sharedSecret: Uint8Array
    try {
      ({ sharedSecret } = x3dhResponder({
        protocol,
        identitySeed: this.id.edSeed,
        signedPreKeyPriv: spk.priv,
        oneTimePreKeyPriv: otk?.priv,
        remoteIdentityEd: kex.ik,
        remoteEphemeral: kex.ek,
      }))
    } catch (e) {
      if (!legacy) throw e
      throw new OmemoError('malformed', 'invalid legacy key exchange key material')
    }
    const state = initRatchetResponder(sharedSecret, spk.priv, spk.pub)
    state.rng = this.rng // responder's FIRST ratchetDecrypt does a dhRatchet -> needs real rng
    return { state, preKeyId: storePreKeyId }
  }

  /** Whether the app stopped after saving what the exchange `ek` started, before its message was handed over. */
  private async isInterrupted({ spentPreKey, provisional, ...meta }: SessionMeta, ek: Uint8Array): Promise<boolean> {
    return spentPreKey !== undefined && [meta, provisional?.meta, provisional?.other?.meta].some((started) => started && isExchange(started, ek)) &&
      await this.store.loadPreKey(spentPreKey) !== null
  }

  /**
   * Opens a message again from the prekey its exchange used. The stored session already counts it
   * as read, and may have been used since, so it stays as it is.
   */
  private async reopen(
    stored: SessionMeta, msg: OmemoMessage, authMessage: { mac: Uint8Array; message: Uint8Array },
    kex: OmemoKeyExchange | ReturnType<typeof decodeLegacyKeyExchange>, protocol: OmemoProtocol, opts?: ReceiveOptions,
  ): Promise<DecryptedMessage> {
    const { state } = await this.openExchange(kex, protocol)
    const opened = this.authenticate(state, authMessage, msg, concatBytes(kex.ik, this.wireIdentity(protocol)), kex.ik, protocol)
    await opts?.onAuthenticated?.(kex.ik)
    return {
      content: opened.content, senderIdentityKey: kex.ik,
      replyDue: isExchange(stored, kex.ek) && answersHere(stored, protocol) && isReplyDue(state, opened.state, true),
    }
  }

  private async decryptInSession(
    senderJid: string, sid: number, msg: OmemoMessage,
    authMessage: { mac: Uint8Array; message: Uint8Array },
    existing: StoredSession | undefined,
    kex: OmemoKeyExchange | ReturnType<typeof decodeLegacyKeyExchange> | undefined,
    protocol: OmemoProtocol,
    opts?: ReceiveOptions,
    crossedAck?: Uint8Array,
  ): Promise<DecryptedMessage> {
    const legacy = protocol === 'legacy'
    const sessionKey = sessionPeer(senderJid, protocol)
    const ownKey = this.wireIdentity(protocol)
    let spare = existing?.meta.provisional
    const spareUse = existing && this.spareUse(existing.meta, protocol)
    // A key exchange matched only by timing, and still coming after the window, is a restarted
    // device: its ratchet takes over from where reading stopped, since its prekey is gone.
    const restarted = kex !== undefined && spareUse === 'restart' && isExchange(spare!.meta, kex.ek)
    const previous = existing
    if (restarted) {
      existing = { meta: spare!.meta, ratchet: Uint8Array.from(spare!.ratchet), key: existing!.key }
      spare = undefined
    }
    const drain = spareUse === 'drain' ? spare : undefined
    const drainable = drain ? [drain, ...(drain.other && this.readsSecond(drain.meta, drain.other, protocol) ? [drain.other] : [])] : []
    const authenticateDrain = (ratchet: SpareRatchet) => {
      const state = deserializeRatchet(Uint8Array.from(ratchet.ratchet))
      state.rng = this.rng
      const drainAd = Uint8Array.from(ratchet.meta.ad)
      const key = this.peerKeyFromAd(drainAd, protocol)
      return { senderIdentityKey: key, ...this.authenticate(state, authMessage, msg, legacy ? concatBytes(key, ownKey) : drainAd, key, protocol) }
    }
    const saveReadOnly = async (result: ReturnType<typeof authenticateDrain>, update: (ratchet: number[]) => SessionMeta) => {
      await opts?.onAuthenticated?.(result.senderIdentityKey)
      if (!opts?.archive) {
        const meta = update([...serializeRatchet(result.state)])
        await this.store.saveSession(sessionKey, sid, packSession(meta, existing!.ratchet), existing!.key)
      }
      return { content: result.content, senderIdentityKey: result.senderIdentityKey, replyDue: false }
    }
    const saveDrain = (used: SpareRatchet, result: ReturnType<typeof authenticateDrain>) =>
      saveReadOnly(result, (ratchet) => {
        const next = { ...used, ratchet }
        return { ...existing!.meta, provisional: used === drain ? next : { ...drain!, other: next } }
      })
    const drained = kex && drainable.find((ratchet) => isExchange(ratchet.meta, kex.ek))
    if (drained) return saveDrain(drained, authenticateDrain(drained))
    const continuesExisting =
      existing !== undefined &&
      (!kex || isExchange(existing.meta, kex.ek))

    // Each side of a crossing starts once. Another exchange after one that lost means the peer did
    // not adopt our session, most likely because it cannot open it, so that exchange replaces ours.
    const startedOver = existing !== undefined && kex !== undefined && lostAnother(existing.meta, kex.ek)
    // Crossed initiation: both sides started a session and each sent a key exchange. Both
    // must keep the SAME one, so the exchange whose initiator identity key sorts higher wins
    // on both ends. A losing incoming exchange can still be read; its receive progress
    // lives in the spare slot.
    const lostPendingCrossing =
      existing !== undefined && !continuesExisting && !startedOver && kex !== undefined && existing.meta.kexPending && compareBytes(kex.ik, ownKey) < 0
    // A later message of a handshake this session already won against: our reply may have
    // cleared kexPending, but the losing exchange stays rejected.
    const listedRejected =
      existing !== undefined &&
      !continuesExisting &&
      kex !== undefined &&
      isRejected(existing.meta, kex.ek)
    // The losing side's FIRST message can arrive after the reply, when nothing is pending and
    // its ephemeral key was never seen. Within a bounded window after that reply, a
    // lower-sorting initiator may be the loser of the crossing. Timing alone cannot
    // rule out a genuine restart, so both versions allow replacement after the window.
    const withinWindow =
      existing !== undefined &&
      !continuesExisting &&
      !startedOver &&
      kex !== undefined &&
      withinCrossingWindow(this.now(), existing.meta.confirmedAt) &&
      compareBytes(kex.ik, ownKey) < 0
    if (legacy && listedRejected) throw new OmemoError('malformed', 'legacy crossing receive window ended')
    const crossedAndLost = lostPendingCrossing || listedRejected || withinWindow
    const persist = !opts?.archive && !crossedAndLost

    let state: RatchetState
    let ad: Uint8Array
    let meta: SessionMeta
    let senderIdentityKey: Uint8Array
    // Set when this message builds a session (first contact or replacement): drives the
    // authenticated-first side effects (OTK consumption + trust) once the content is verified.
    let newSession: { ik: Uint8Array; consumedPreKey?: number } | undefined

    if (existing && continuesExisting) {
      meta = existing.meta
      state = deserializeRatchet(existing.ratchet)
      state.rng = this.rng // receiving a new remote DH triggers a dhRatchet -> needs real rng
      ad = Uint8Array.from(meta.ad)
      senderIdentityKey = this.peerKeyFromAd(ad, protocol)
      if (restarted) newSession = { ik: senderIdentityKey }
    } else if (kex) {
      // Authenticate BEFORE any persistent mutation: all reads below are safe pre-auth;
      // no write happens until the HMAC and the payload have both verified.
      const exchange = await this.openExchange(kex, protocol)
      state = exchange.state
      ad = concatBytes(kex.ik, ownKey) // initiator=them, responder=us
      meta = { ad: [...ad], kexPending: false, peerEk: [...kex.ek], spentPreKey: exchange.preKeyId }
      senderIdentityKey = kex.ik
      newSession = { ik: kex.ik, consumedPreKey: exchange.preKeyId }
    } else {
      throw new OmemoError('session-broken', `no session for ${senderJid}/${sid}`)
    }

    let opened: ReturnType<OmemoAccount['authenticate']>
    let before = state
    const outbound = continuesExisting && spare && isOwnStart(spare) ? spare : undefined
    let openedOnOutbound = false
    let confirmsChoice = false
    try {
      opened = this.authenticate(state, authMessage, msg, legacy ? concatBytes(senderIdentityKey, ownKey) : ad, senderIdentityKey, protocol)
      const confirmsPrimary = state.dhRemote && opened.state.dhRemote && !bytesEqual(state.dhRemote, opened.state.dhRemote)
      if (outbound && (acknowledges(crossedAck, outbound.meta) || confirmsPrimary)) {
        meta.provisional = undefined
        confirmsChoice = true
      }
      if (confirmsPrimary && meta.provisional?.unanswered) {
        confirmsChoice = true
        const { unanswered: _answered, ...replaced } = meta.provisional
        meta.provisional = { ...replaced, drainUntil: this.now() + CROSSED_START_WINDOW_MS }
      }
    } catch (primaryError) {
      if (kex) throw primaryError
      for (const ratchet of drainable) {
        let delayed: ReturnType<typeof authenticateDrain>
        try {
          delayed = authenticateDrain(ratchet)
        } catch {
          continue
        }
        return saveDrain(ratchet, delayed)
      }
      let historicalError = primaryError
      if (legacy && existing) {
        const starts = this.liveLegacyStarts(existing.meta)
        for (const start of starts) {
          const state = deserializeRatchet(Uint8Array.from(start.ratchet))
          state.rng = this.rng
          let result: ReturnType<typeof authenticateDrain>
          try {
            const key = existing.key
            result = { senderIdentityKey: key, ...this.authenticate(state, authMessage, msg, concatBytes(key, ownKey), key, protocol) }
          } catch (error) {
            if (!(error instanceof OmemoError)) throw error
            if (error.code === 'duplicate' || !error.noMatchingKey) historicalError = error
            continue
          }
          return saveReadOnly(result, (ratchet) => ({
            ...existing!.meta, replacedStarts: starts.map((old) => old === start ? { ...start, ratchet } : old),
          }))
        }
      }
      if (!outbound) throw historicalError
      const alternate = deserializeRatchet(Uint8Array.from(outbound.ratchet))
      alternate.rng = this.rng
      try {
        opened = this.authenticate(alternate, authMessage, msg,
          legacy ? concatBytes(senderIdentityKey, ownKey) : Uint8Array.from(outbound.meta.ad), senderIdentityKey, protocol)
        before = alternate
        openedOnOutbound = true
        const { provisional: _old, replacedStarts: _starts, ...inbound } = meta
        // The peer selected our outbound ratchet. Retain the authenticated inbound
        // ratchet only to read in-flight messages: its prekey has already been consumed.
        meta = { ...outbound.meta, rejectedEks: rememberRejected(outbound.meta, Uint8Array.from(inbound.peerEk!)), provisional: {
          meta: inbound,
          ratchet: [...serializeRatchet(state)],
          drainUntil: this.now() + CROSSED_START_WINDOW_MS,
        } }
      } catch {
        throw historicalError
      }
    }

    await opts?.onAuthenticated?.(senderIdentityKey)

    const replaced = persist && newSession && existing &&
      sameIdentity(this.peerKeyFromAd(Uint8Array.from(existing.meta.ad), protocol), senderIdentityKey) ? existing : undefined
    if (replaced && startedOver) {
      // The peer may read our start only after it sent this exchange, and then answer on ours.
      meta.provisional = { ...this.replacedSpare(replaced, protocol), unanswered: true }
    } else if (replaced) {
      const { provisional: second, replacedStarts: _starts, unansweredPreKeys: _named, ...spareMeta } = replaced.meta
      if (replaced.meta.kexPending) {
        // A queued exchange can authenticate without knowing our start.
        confirmsChoice = acknowledges(crossedAck, replaced.meta)
        if (!confirmsChoice) meta.provisional = { meta: spareMeta, ratchet: [...replaced.ratchet] }
      } else if (second && isOwnStart(second)) {
        // The peer started over since. It may not be able to open our start, so send on its session.
        meta.provisional = { ...second, readOnly: true }
      } else if (legacy && !restarted) {
        // The peer can promote its archived session after reading an in-flight message. Keep the
        // previous primary for reading, never an old copy of the ratchet we just promoted.
        meta.provisional = this.replacedSpare({ meta: spareMeta, ratchet: replaced.ratchet }, protocol)
      }
    }
    // A start of the peer's own does not say it read ours.
    if (replaced) meta = withNamedPreKeys(meta, replaced.meta)

    if (crossedAndLost && !opts?.archive && existing) {
      const kept: SessionMeta = { ...existing.meta }
      if (lostPendingCrossing) kept.rejectedEks = rememberRejected(kept, kex.ek)
      const drains = !spare || spare.drainUntil !== undefined
      if (drains) {
        // An exchange matched only by timing must not extend the original recovery window.
        const start = lostPendingCrossing ? this.now() : kept.confirmedAt ?? this.now()
        const lost: SpareRatchet = { meta, ratchet: [...serializeRatchet(opened.state)] }
        // The peer sent this exchange before it heard of our replacement, so it can still answer on the replaced session.
        kept.provisional = lostPendingCrossing && spare?.replaced ? { ...spare, other: lost }
          : { ...lost, drainUntil: start + CROSSED_START_WINDOW_MS }
        kept.spentPreKey = newSession?.consumedPreKey
      }
      if (legacy && drains) this.keepLegacyStarts(kept, existing)
      await this.store.saveSession(sessionKey, sid, packSession(kept, existing.ratchet), existing.key)
      if (drains) await this.consumeSpentPreKey({ spentPreKey: newSession?.consumedPreKey }, protocol)
    }
    // An archived message our own start opened would switch sessions: archive reads only save the session they continue.
    const received = opts?.archive && continuesExisting && !restarted && !openedOnOutbound && opened.received &&
      isArchiveCheckpoint(opened.received.advance) ? opened.received : undefined
    if (persist || received) {
      if (legacy && previous && (replaced || restarted || openedOnOutbound || previous.meta.replacedStarts)) {
        this.keepLegacyStarts(meta, previous, false, confirmsChoice || meta.kexPending)
      }
      if (this.spareUse(meta, protocol) === 'expired') meta.provisional = undefined
      // Receiving any message clears our kex-pending flag (peer now has our session).
      if (meta.kexPending) {
        meta.confirmedAt = this.now()
        delete meta.unansweredPreKeys
        if (meta.provisional?.replaced) meta.provisional = { ...meta.provisional, drainUntil: this.now() + CROSSED_START_WINDOW_MS }
      }
      meta.kexPending = false
      delete meta.pendingRepair
      if (newSession) await this.bindRemoteIdentity(senderJid, sid, newSession.ik, protocol)
      const next = received ? keepReceivedKey(opened.state, received) : opened.state
      await this.store.saveSession(sessionKey, sid, packSession(meta, serializeRatchet(next)), senderIdentityKey)
      if (newSession) await this.consumeSpentPreKey({ spentPreKey: newSession.consumedPreKey }, protocol)
    }
    return {
      content: opened.content, senderIdentityKey,
      replyDue: persist && answersHere(meta, protocol) && opened.received !== undefined && isReplyDue(before, opened.state, !!kex),
    }
  }

  /**
   * Deletes the one-time prekey an authenticated key exchange used, once another one takes its place
   * in the published bundle. Deleting it is what makes a message read, so it is the last write: until
   * then, a message the app stopped on can be opened when it is delivered again.
   */
  private async consumeSpentPreKey(meta: Pick<SessionMeta, 'spentPreKey'>, protocol: OmemoProtocol = 'omemo2'): Promise<void> {
    const { spentPreKey } = meta
    delete meta.spentPreKey
    if (spentPreKey === undefined || !await this.store.loadPreKey(spentPreKey)) return
    await this.topUpPreKeys(protocol, PREKEY_COUNT + 1)
    await this.store.removePreKey(spentPreKey)
    this.bundles[protocol].current++
  }

  /**
   * What a session's spare ratchet is good for now. `drain`: it reads the messages of an exchange
   * this session won against. `restart`: the window closed without proof of a crossing, so more
   * messages on it come from a device that started over. `expired`: it is no longer read.
   * An OMEMO 2 exchange known to have lost is read for as long as its sender keeps using it.
   * A replaced session never takes over again.
   */
  private spareUse({ provisional, rejectedEks, kexPending }: SessionMeta, protocol?: OmemoProtocol): 'drain' | 'restart' | 'expired' | undefined {
    if (provisional?.drainUntil === undefined) return undefined
    if (provisional.replaced && (kexPending || provisional.unanswered)) return 'drain'
    if (withinCrossingWindow(this.now(), provisional.drainUntil - CROSSED_START_WINDOW_MS)) return 'drain'
    if (provisional.replaced) return 'expired'
    if (!isRejected({ rejectedEks }, Uint8Array.from(provisional.meta.peerEk ?? []))) return 'restart'
    return protocol === 'legacy' ? 'expired' : 'drain'
  }

  private authenticate(
    state: RatchetState,
    authMessage: { mac: Uint8Array; message: Uint8Array },
    msg: OmemoMessage,
    ad: Uint8Array,
    senderIdentityKey: Uint8Array,
    protocol: OmemoProtocol,
  ): { state: RatchetState; content: Uint8Array; received?: ReceivedKey } {
    // ratchetDecrypt performs the HMAC check. If it throws, NO writes have happened.
    let result: ReturnType<typeof ratchetDecrypt>
    try {
      result = ratchetDecrypt(state, authMessage, ad, protocol)
    } catch (e) {
      if (e instanceof OmemoError) {
        if (e.code === 'duplicate') throw new OmemoError('duplicate', e.message, senderIdentityKey)
        throw new OmemoError(e.code, e.message, undefined, true)
      }
      // Counter gaps and header oddities are read before the MAC, so anyone can produce them.
      throw new OmemoError('malformed', e instanceof Error ? e.message : 'ratchet failure', undefined, true)
    }
    const legacy = protocol === 'legacy'
    const keyAndHmac = result.plaintext
    const validLength = legacy ? keyAndHmac.length === 32 || (!msg.payload && keyAndHmac.length === 16)
      : keyAndHmac.length === omemo2KeyMaterialLength(!!msg.payload)
    if (!validLength) {
      throw new OmemoError('malformed', 'unexpected key material length')
    }

    // The payload must verify BEFORE anything is committed: a message with a valid ratchet
    // MAC but a bad payload tag must not consume a one-time prekey, bind an identity or
    // advance the stored ratchet.
    let content: Uint8Array = new Uint8Array(0)
    try {
      if (legacy && keyAndHmac.length === 32) {
        // A missing payload can be a tagged empty message, but not a stripped chat message.
        content = decryptLegacyPayload(keyAndHmac, msg.iv!, msg.payload ?? content)
      } else if (msg.payload) {
        content = payloadDecrypt(keyAndHmac.slice(0, 32), msg.payload, keyAndHmac.slice(32, 48))
      }
    } catch (e) {
      throw new OmemoError('malformed', e instanceof Error ? e.message : 'payload authentication failed')
    }

    return { state: result.state, content, received: result.received }
  }
}

function withinCrossingWindow(now: number, start: number | undefined): boolean {
  const elapsed = now - (start ?? NaN)
  return elapsed >= 0 && elapsed <= CROSSED_START_WINDOW_MS
}

function keyFor(msg: OmemoMessage, deviceId: number, ownJid?: string): OmemoKey | undefined {
  const jid = ownJid?.toLowerCase()
  return msg.keys.find((k) => k.rid === deviceId && (jid === undefined || k.jid.toLowerCase() === jid))
}

/**
 * The part of an OMEMO 2 message for this device that its MAC covers, which is therefore the same
 * in every copy that decrypts. The device ids, the key-exchange wrapper and the encoding around it
 * are not covered: a server can rewrite them without the message failing to open.
 */
export function authenticatedPart(msg: OmemoMessage, deviceId: number, ownJid?: string): Uint8Array | undefined {
  const mine = keyFor(msg, deviceId, ownJid)
  if (!mine) return undefined
  return decodeAuthMessage(mine.kex ? decodeKeyExchange(mine.data).message : mine.data).message
}

/** Whether `ek` opened this session's incoming key exchange. */
function isExchange({ peerEk }: Pick<SessionMeta, 'peerEk'>, ek: Uint8Array): boolean {
  return peerEk !== undefined && bytesEqual(Uint8Array.from(peerEk), ek)
}

function isRejected({ rejectedEks }: Pick<SessionMeta, 'rejectedEks'>, ek: Uint8Array): boolean {
  return (rejectedEks ?? []).some((rejected) => bytesEqual(Uint8Array.from(rejected), ek))
}

/** Whether this session already won against an exchange other than `ek`. */
function lostAnother({ rejectedEks, provisional }: SessionMeta, ek: Uint8Array): boolean {
  const lost = provisional?.drainUntil !== undefined && !provisional.replaced && provisional.meta.peerEk
  return [...(rejectedEks ?? []), ...(lost ? [lost] : [])].some((other) => !bytesEqual(Uint8Array.from(other), ek))
}

function rememberRejected(meta: SessionMeta, epk: Uint8Array): number[][] {
  return [...(meta.rejectedEks ?? []), [...epk]].slice(-8)
}

// A crossing receipt is read only after the ratchet MAC and payload have verified.
function acknowledges(receipt: Uint8Array | undefined, sent: Omit<SessionMeta, 'provisional'>): boolean {
  return Boolean(receipt && sent.ek && bytesEqual(receipt, Uint8Array.from(sent.ek)))
}

/** Lexicographic comparison of two byte strings: negative, zero or positive. */
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return a.length - b.length
}

export type { Bundle, OmemoMessage } from '../omemo2/codec'
