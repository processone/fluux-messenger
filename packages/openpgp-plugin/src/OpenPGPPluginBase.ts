/**
 * Abstract base class for XEP-0373 (OpenPGP for XMPP) E2EE plugins.
 *
 * Contains all protocol-level logic that is independent of the crypto
 * backend:
 *
 * - PEP publication / fetching (XEP-0373 §4 & §5 node layout)
 * - Peer key management, TOFU pinning, key-change alerts
 * - Pending-verification stash and drain
 * - Cross-device verification sync
 * - Own-key conflict detection and resolution
 * - Trust evaluation and security-context construction
 *
 * Concrete subclasses supply the crypto layer by implementing the abstract
 * methods below:
 *
 * - {@link SequoiaPgpPlugin} — delegates to Rust via Tauri IPC (desktop)
 * - {@link WebOpenPGPPlugin} — uses openpgp.js in the browser (web)
 *
 * See `SequoiaPgpPlugin.ts` and `WebOpenPGPPlugin.ts` for the platform-
 * specific implementations.
 *
 * # PEP publication layout (XEP-0373 §4)
 *
 * Two nodes per identity:
 *
 * - **Metadata** at `urn:xmpp:openpgp:0:public-keys`. Single item
 *   `<public-keys-list>` listing every advertised key's
 *   `<pubkey-metadata v4-fingerprint='…' date='…'/>`.
 * - **Data** at `urn:xmpp:openpgp:0:public-keys:FINGERPRINT` (one node
 *   per key). Single item `<pubkey><data>BASE64</data></pubkey>`, whose id is
 *   the key creation time (§4.1). Keys published before that carry the id
 *   `current`, so nothing may look a data item up by id.
 *
 * # v6 fingerprints + dual-attribute metadata
 *
 * We emit BOTH `v4-fingerprint` and `v6-fingerprint` attributes on every
 * `<pubkey-metadata>` element with the same value. On parse we prefer
 * `v6-fingerprint` and fall back to `v4-fingerprint`. This covers Sequoia
 * v6 keys (64 hex chars) and openpgp.js v4 keys (40 hex chars) equally.
 */

import type {
  AttachmentPeerProbe,
  BareJID,
  ConversationHandle,
  ConversationTarget,
  DecryptResult,
  E2EEPlugin,
  E2EEReconnectInfo,
  EncryptedPayload,
  IdentityInfo,
  InboundDecryptContext,
  PEPItem,
  PEPPublishOptions,
  PeerIdentity,
  PeerSupport,
  IdentityTrustDecision,
  PluginContext,
  SecurityContext,
  TrustState,
  VerificationFlow,
  VerificationMethod,
  XMLElementData,
} from '@fluux/sdk'
import {
  E2EEPluginError,
  SigncryptEnvelopeError,
  unwrapSigncrypt,
  wrapForSigncrypt,
} from '@fluux/sdk'
import { discoSupportsPep, getBareJid } from '@fluux/sdk'
import {
  clearBackedUpFingerprint,
  readBackedUpFingerprint,
  writeBackedUpFingerprint,
} from './backupMarker'
import {
  backupIdentityStatus,
  normalizeBackupFingerprints,
  readBackupIdentity,
  sha256Hex,
  writeBackupIdentity,
  type BackupConfirmedBy,
  type BackupIdentityRecord,
  type BackupStatus,
} from './backupIdentity'
import {
  LEGACY_VERIFICATIONS_NODE,
  VERIFICATION_SETS_NODE,
  fetchLegacyVerifications,
  fetchVerificationSets,
  publishVerificationSets,
  type VerificationSetsSnapshot,
} from './verificationSync'
import {
  fingerprintsEqual,
  normalizeFingerprint,
  toXep0373Fingerprint,
} from './fingerprintCompare'
import {
  deserializePeerCache,
  serializePeerCache,
  activeFingerprints,
  eligibleVerifierPublics,
  upsertActive,
  markDepartedInactive,
  capUnverifiedInactive,
  type CachedPeerCert,
} from './peerCertCache'
import {
  accountUserId,
} from './openpgpUserId'
import {
  mergePublicKeysList,
  OX_NAMESPACE as OX_WIRE_NAMESPACE,
} from './oxPublicKeysList'
import {
  legacyNormalizeBackupPassphrase,
  prepareBackupPassphrase,
} from './backupPassphrase'
import {
  withPassphraseFormatHeader,
} from './passphraseFormatHeader'
import {
  isSecretKeyUnavailableError,
} from './keyUnavailable'
import {
  classifyBoundaryError,
} from './classifyBoundaryError'
import {
  OPENPGP_DESCRIPTOR,
} from './descriptor'
import {
  probeRemoteIdentityState,
  probeRemotePublishedFingerprints,
  SecretKeyBackupProbeError,
} from './secretKeyProbe'
import {
  type BackupProbeResult,
  type BackupRecoveryMode,
  type CertValidation,
  type DecryptOutput,
  type KeyBundle,
  type KeychainRetryAvailability,
  type KeychainRetryState,
  type KeyInstallOptions,
  type RestoreResult,
} from './types'
import {
  type CertRejection,
  type KeyDecision,
  type OwnKeyConflict,
  type TrustStateVerdict,
} from './trustTypes'
import {
  TRUST_RECORDS_STORAGE_KEY,
  TrustRecordStore,
  canonicalFingerprint,
  emptyTrustRecords,
  keyStanding,
  parseKeyLists,
  parseTrustRecords,
  planVerifiedSetsUpdate,
  unionKeyLists,
  type KeyDecisionChange,
  type KeyStanding,
  type TrustRecordsChange,
  type TrustRecordsData,
} from './trustRecords'
import {
  DEFERRED_HOLDS_STORAGE_KEY,
  LEGACY_SEAL_CHECK_STORAGE_KEY,
  claimUnscopedLegacyTrust,
  legacyRecordsMismatch,
  legacySealCheckFor,
  parseDeferredHolds,
  parseLegacySealCheck,
  readLegacyTrustState,
  serializeDeferredHolds,
  serializeLegacySealCheck,
  trustRecordsFromLegacy,
  verifyLegacyTrustStateSeal,
  type PendingLegacySealCheck,
} from './legacyTrustMigration'
import {
  TRUST_SEAL_WRITTEN_STORAGE_KEY,
  commitTrustRecords,
  copyTrustState,
  prepareTrustSeal,
  sameTrustState,
  sealTrustState,
  verifyTrustStateSeal,
  type TrustStateReading,
} from './trustStateIntegrity'

// ---------------------------------------------------------------------------
// XEP-0373 constants
// ---------------------------------------------------------------------------

// Single source: `oxPublicKeysList` owns the OX wire format constants.
const OX_NAMESPACE = OX_WIRE_NAMESPACE
const PUBSUB_PUBLISH_OPTIONS_FEATURE = 'http://jabber.org/protocol/pubsub#publish-options'
const PUBLIC_KEYS_METADATA_NODE = 'urn:xmpp:openpgp:0:public-keys'
const SECRET_KEY_NODE = 'urn:xmpp:openpgp:0:secret-key'
const CURRENT_ITEM_ID = 'current'

const PUBLIC_KEY_NODE_OPTIONS: PEPPublishOptions = {
  accessModel: 'open',
  persistItems: true,
  maxItems: 1,
}

// XEP-0373 §4.5 and §6.2: notifications carry no payload, and the last item is
// replayed only to a new subscriber.
const PUBLIC_KEYS_METADATA_NODE_OPTIONS: PEPPublishOptions = {
  ...PUBLIC_KEY_NODE_OPTIONS,
  sendLastPublishedItem: 'on_sub',
  deliverPayloads: false,
}

/** XEP-0082 DateTime without fractional seconds, the §4.1 data item id. */
function xep0082DateTime(creationTime: string): string {
  const date = new Date(creationTime)
  if (Number.isNaN(date.getTime())) throw new Error(`invalid OpenPGP key creation time: ${creationTime}`)
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// Builds a public-key data node id for the fingerprint exactly as given. The
// PEP node id is case-sensitive, so callers must pass the fingerprint in the
// case it was advertised: for OUR OWN key, the XEP-0373 §4.1 upper-case wire
// form (via `toXep0373Fingerprint`); for a PEER's key, the verbatim string the
// peer published in its `v4`/`v6-fingerprint` metadata.
function publicKeyDataNodeFor(fingerprint: string): string {
  return `${PUBLIC_KEYS_METADATA_NODE}:${fingerprint}`
}

// ---------------------------------------------------------------------------
// Peer key localStorage cache
// ---------------------------------------------------------------------------

const PEER_KEY_CACHE_PREFIX = 'fluux:e2ee:peer-keys:'

function peerKeyCacheKey(accountJid: string): string {
  return `${PEER_KEY_CACHE_PREFIX}${accountJid}`
}

function loadPeerKeyCache(accountJid: string): Map<BareJID, CachedPeerCert[]> {
  try {
    const raw = localStorage.getItem(peerKeyCacheKey(accountJid))
    if (!raw) return new Map<BareJID, CachedPeerCert[]>()
    // deserializePeerCache treats localStorage as untrusted (fingerprint
    // canonicalization, fail-closed on tampered records) AND migrates the
    // pre-Stage-1 `[jid, KeyBundle]` shape to a one-element active set.
    return deserializePeerCache(raw)
  } catch {
    return new Map<BareJID, CachedPeerCert[]>()
  }
}

function savePeerKeyCache(accountJid: string, map: Map<BareJID, CachedPeerCert[]>): void {
  try {
    localStorage.setItem(peerKeyCacheKey(accountJid), serializePeerCache(map))
  } catch { /* storage full or unavailable */ }
}

function clearPeerKeyCache(accountJid: string): void {
  try { localStorage.removeItem(peerKeyCacheKey(accountJid)) } catch { /* */ }
}

interface PendingVerification {
  messageId: string
  ciphertext: string
  plaintext: string
  expiresAt: number
  /**
   * ISO-8601 eligibility time for THIS message — the archive `<delay/>` stamp
   * for an archived message, or the live reception time otherwise. The drain
   * re-selects the verifier set AND re-bakes trust against this same instant so
   * a message whose signer key was active/eligible at receipt still verifies (and
   * bakes trusted) after that key is later retired (see spec §Retained certs).
   */
  receivedAt: string
  /**
   * `true` when the deferred message is one of our own outgoing carbons/MAM
   * replays — the drain then bakes with {@link buildSelfOutgoingSecurityContext}
   * (own keyset) rather than the inbound peer builder.
   */
  isSelfOutgoing: boolean
}

// ---------------------------------------------------------------------------
// Tunable constants
// ---------------------------------------------------------------------------

const SIGNATURE_BUFFER_SIZE = 50
const SIGNATURE_BUFFER_TTL_MS = 10 * 60 * 1000
const SIGNCRYPT_CLOCK_SKEW_MS = 7 * 24 * 60 * 60 * 1000
const PROBE_NEGATIVE_TTL_SECONDS = 300
const PROBE_TRANSIENT_TTL_SECONDS = 30

// Per-peer LRU cap on UNVERIFIED inactive (retired) certs — a hostile peer can
// rotate keys indefinitely, so retained-but-unverified certs are bounded.
// Verified inactive certs are kept indefinitely (few, meaningful).
const UNVERIFIED_INACTIVE_CAP = 5

// Clock tolerance when deciding whether an archived/deferred message predates a
// cert's retirement (`inactiveAt`) — so a retired key can still verify eligible
// archived traffic but never a fresh live message (see spec §Retained certs).
const INACTIVE_ARCHIVE_TOLERANCE_MS = 5 * 60 * 1000
/** How long a migration from earlier versions that waits waits before its next try. */
export const DEFERRED_MIGRATION_RETRY_MS = 30 * 1000
/** How long a session that could not read the account's verification list waits before it reads it again. */
export const VERIFICATIONS_READ_RETRY_MS = 30 * 1000

/** The keys of `lists` that `sets` does not verify. */
function withoutVerified(
  lists: Readonly<Record<string, readonly string[]>>,
  sets: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  const verified = parseKeyLists(sets)
  const out: Record<string, string[]> = {}
  for (const [peer, fps] of Object.entries(lists)) {
    const kept = fps.filter((fp) => !verified[peer]?.includes(fp))
    if (kept.length > 0) out[peer] = kept
  }
  return out
}

/** A key that receives nothing until the user decides, or until trust data of an earlier version or another device is known. */
function isWaiting(standing: KeyStanding): boolean {
  return standing.notUsedReason === 'awaiting-decision' || standing.notUsedReason === 'trust-pending'
}

/** What a check of our published key found, or `outdated` when our key changed meanwhile. */
type OwnKeyCheckVerdict = 'consistent' | 'conflict' | 'outdated'

/**
 * Whether work started for our key still describes it (see
 * `OpenPGPPluginBase.ownKeyFreshness`).
 */
type OwnKeyFreshness = () => boolean

/** Stops work an own-key change has outdated, before its next write. */
class OutdatedOwnKeyWork extends Error {
  constructor() {
    super('outdated by a change of our own key')
  }
}

/**
 * A restore failed before the server backup opened: it could not be fetched,
 * read or decrypted. Keeps the kind, code and message of the failure it marks.
 */
export class BackupNotOpenedError extends E2EEPluginError {
  static rethrow(err: unknown): never {
    throw err instanceof E2EEPluginError ? new BackupNotOpenedError(err.kind, err.code, err.message, err) : err
  }
}

function assertCurrent(current: OwnKeyFreshness | undefined): void {
  if (current && !current()) throw new OutdatedOwnKeyWork()
}

// ---------------------------------------------------------------------------
// Abstract base class
// ---------------------------------------------------------------------------

export abstract class OpenPGPPluginBase implements E2EEPlugin {
  readonly descriptor = OPENPGP_DESCRIPTOR

  /**
   * The user's decision about each key of each contact, and rejected
   * certificates, kept in the plugin's own storage (see `trustRecords.ts`).
   */
  protected readonly trustRecords = new TrustRecordStore()

  // Session state the app shows: the trust-state verdict and a conflict
  // between our key and the one the server publishes. Listeners of
  // `subscribeTrustView` hear of their changes.
  private _trustState: TrustStateVerdict = { status: 'uninitialized' }
  /** Counts trust-state checks; only the newest gives a verdict. */
  private _trustCheckRun = 0
  /** A trust-state check gave a verdict this session (see {@link trustStateAccepted}). */
  private _trustCheckDone = false
  /**
   * Verified or held keys changed before the trust state was accepted, or
   * before this session read the account's verification list: publish them
   * once both are done.
   */
  private _verifiedChangedBeforeAccepted = false
  /**
   * This session's first read of the account's verification list, from the
   * activation of the subscriptions until it is done or does not run (see
   * {@link syncOnceTrustAccepted}). encrypt() waits for it: a device that has
   * not read the list yet, such as one just added to the account, would
   * otherwise send to a key the account's other devices hold, or that a
   * verification made there leaves waiting for a decision.
   */
  private _firstVerificationsRead: { done: Promise<void>; settle: () => void; settled: boolean } | null = null
  /**
   * Whether this session read the account's verification list, or learned
   * that there is none. Once the first read ended without either (the server
   * did not answer, the list could not be read, or no read could run), a key
   * of a contact without a verified key, that the user never decided about
   * on this device, waits (`trust-pending`): another device may hold it. Keys
   * the user trusted or verified here keep receiving messages; keys refused
   * or held here stay blocked. Until the list is known, a contact verified
   * here for the first time approves none of its other keys (see
   * {@link setIdentityTrust}). A failed read is tried again (see
   * {@link scheduleVerificationsRetry}).
   */
  private _verificationsKnown = false
  private _verificationsRetryTimeout: ReturnType<typeof setTimeout> | null = null
  /**
   * The stored trust state the trust-state check compares with the seal: a
   * copy of the records as read at start, then as last sealed. Decisions made
   * since, even while the check waits for the key, are not part of it: they
   * are sealed once the check accepts the stored state.
   */
  private _trustStateUnderCheck: TrustStateReading | null = null
  /**
   * The migration from earlier versions waits, because this account's claim
   * on the values they stored before scoping them per account could not be
   * saved. It is tried again during the session (see
   * {@link completeDeferredMigration}), and at the next start. Until then the
   * records come from the account's own earlier values, but nothing is
   * saved, sealed or synchronised, and the user's trust decisions are refused
   * (see {@link refuseUnsavedTrust}); the earlier seal is still checked,
   * against `check`. Whether the user verified the contacts the unclaimed
   * values name (`unresolved`) is not known yet: a key of such a contact
   * without a decision waits for the move (`trust-pending`), so nothing is
   * sent to it. The keys held in this session are kept apart (see
   * {@link saveDeferredHolds}).
   */
  private _deferredMigration: { check: PendingLegacySealCheck | null; unresolved: ReadonlySet<string> } | null = null
  /** Saves of the keys held while the migration waits, in order. */
  private _deferredHoldsWrite: Promise<void> = Promise.resolve()
  /** The next try of a migration that waits (see {@link completeDeferredMigration}). */
  private _deferredRetryTimeout: ReturnType<typeof setTimeout> | null = null
  /** The try under way of a migration that waits, so only one runs at a time. */
  private _deferredCompletion: Promise<void> | null = null
  private _ownKeyConflict: OwnKeyConflict | null = null
  private readonly trustViewListeners = new Set<(peers: readonly string[] | null) => void>()

  protected constructor() {}

  protected ctx: PluginContext | null = null
  protected ownBundle: KeyBundle | null = null

  // A peer JID owns a SET of announced OX certs (XEP-0373 / #1059), partitioned
  // by an `active` flag inside each CachedPeerCert (active = still announced,
  // an encryption recipient; inactive = retired, verification-only).
  private readonly peerKeys = new Map<BareJID, CachedPeerCert[]>()
  private trustRecordsReadable = false
  private readonly pendingVerifications = new Map<BareJID, PendingVerification[]>()

  // ---- Session-scoped keyset-freshness/health state (NOT persisted) ----
  // A persisted `active` flag is only tentative after startup/reconnect, so the
  // first send to a peer this session must trigger a definitive metadata
  // refresh. These four collections drive that and are cleared alongside
  // `peerKeys` on shutdown/reset, and on their own after every
  // reconnect (see `onReconnected`).
  //
  // A JID here has had a definitive, complete metadata refresh this session.
  private readonly freshThisSession = new Set<BareJID>()
  // A JID whose last refresh could not resolve every announced key (a transient
  // metadata OR data-node failure with no prior cert). Fail-closed: blocks send.
  private readonly keysetIncomplete = new Set<BareJID>()
  // A JID we have EVER seen support OX (a validated cert now/previously, or a
  // prior successful probe). Lets a transient failure keep `supported:true`.
  private readonly everSupported = new Set<BareJID>()
  // Backoff timestamp (ms, `this.now()` clock): before it, an incomplete keyset
  // stays blocked without re-probing; after it, `ensureFreshKeyset` re-probes so
  // a service that recovers mid-session heals without a restart.
  private readonly keysetRetryAfter = new Map<BareJID, number>()
  private readonly peerRefreshGenerations = new Map<BareJID, number>()
  private readonly freshPeerRefreshGenerations = new Map<BareJID, number>()

  // Server work each reconnect re-runs (see `onReconnected`), one run at a
  // time, so a run cut short by another drop is followed by the next one.
  private reconnectResync: Promise<void> = Promise.resolve()

  // Operations that change our own key, or what the server publishes for it
  // (rotate, restore or import, replace, resolve a conflict, delete, log out,
  // and a caller's flow of several steps, see `runOwnKeyChange`), advance
  // this count when they start and again when they end, and are
  // counted in `runningOwnKeyOperations` while under way. Work that reads the
  // server for our key and overlaps one of them must not write what it
  // concluded (see `ownKeyFreshness`).
  private ownKeyOperations = 0
  private runningOwnKeyOperations = 0

  protected now: () => number = () => Date.now()

  private _trustRecordsReportUnsub: (() => void) | null = null
  private _trustRecordsSyncUnsub: (() => void) | null = null
  private readonly verificationSubscriptions: ReturnType<PluginContext['xmpp']['subscribePEP']>[] = []
  private _trustStateSealTimeout: ReturnType<typeof setTimeout> | null = null
  private _syncingFromRemoteCount = 0
  private _publishVerificationTimeout: ReturnType<typeof setTimeout> | null = null

  /**
   * Cross-cutting bypass for the WebOpenPGPPlugin's silent-fork guard
   * inside {@link ensureKeyMaterial}. Set by {@link retireAndGenerateIdentity}
   * around its own explicit regeneration so the guard — which exists to
   * catch ACCIDENTAL silent generation — doesn't block the
   * user-authorised replacement. Read by the subclass's guard.
   *
   * Lives on the base because both subclasses share this concern: even
   * desktop (Sequoia) will inherit the same guard in a follow-up to fix
   * the symmetrical desktop bug. Always reset in a `finally`.
   */
  protected _allowSilentRegenerate = false

  /**
   * Set by {@link init} when {@link ensureIdentity} fails with a
   * `key-unrecoverable` or `key-storage-unavailable` error — a local key
   * cannot be unlocked
   * (keychain/key desync, a corrupted secret-key packet, or a passphrase
   * that has gone missing). The plugin stays REGISTERED (init swallows the
   * error) so the host can read this flag and route the user to recovery
   * through the appropriate storage-refusal or desync decision, instead of
   * dead-ending on an opaque registration failure. Cleared the moment a usable identity is established.
   */
  protected _keyRecoveryReason: 'key-unrecoverable' | 'key-storage-unavailable' | null = null

  /**
   * True when a local key exists but could not be unlocked, so the host
   * should route the user through recovery. @see {@link _keyRecoveryReason}.
   */
  isKeyRecoveryNeeded(): boolean {
    return this._keyRecoveryReason !== null
  }

  /** Only a refused native secret-store read selects guided macOS recovery. */
  isKeyStorageUnavailable(): boolean {
    return this._keyRecoveryReason === 'key-storage-unavailable'
  }

  /** Native adapters override this when a restore must be reconciled on restart. */
  isBackupRestoreUncertain(): boolean {
    return false
  }

  /**
   * FLM-304, the captain's words on FLM-298: "Never, but maybe an explicit
   * retry try could be proposed in a advanced panel, in case there is no
   * other way to recover the key". The retry is offered only while this
   * account's key is locked by a keychain refusal the native store still
   * holds, no restore awaits reconciliation, and the server confirms it has
   * no backup. Asking never retries anything, and a request still waiting on
   * the user's answer is `unconfirmed`, never `none` (FLM-408 R4). A locked
   * key the native store has since unlocked, as when the user allowed a
   * retry's prompt after it timed out, is `ready`: using it reads nothing,
   * as the next normal start would (FLM-408 R5).
   */
  async keychainRetryState(): Promise<KeychainRetryState> {
    const ctx = this.ctx
    if (!ctx || !this.isKeyRecoveryNeeded() || this.isBackupRestoreUncertain()) return 'none'
    let availability: KeychainRetryAvailability
    try {
      availability = await this.keychainRetryAvailability(ctx.account.jid)
    } catch (err) {
      ctx.logger.debug(`${this.pluginName()}: keychain retry probe failed: ${formatError(err)}`)
      return 'unconfirmed'
    }
    if (this.ctx !== ctx) return 'none'
    if (availability === 'unlocked') return 'ready'
    if (availability !== 'held') return availability === 'pending' ? 'unconfirmed' : 'none'
    const backup = await this.probeSecretKeyBackup()
    if (this.ctx !== ctx) return 'none'
    // A backup that exists recovers the key instead; an unknown answer decides nothing.
    return backup === 'absent' ? 'offered' : backup === 'present' ? 'none' : 'unconfirmed'
  }

  /**
   * The user's explicit request to read the refused keychain items once more.
   * On success the same key is in use again, as after a normal start; it never
   * generates, restores or deletes a key. A key the native store already
   * unlocked is used without a read. A new refusal throws `keychain-refused`
   * and leaves the recovery state as it was.
   */
  async retryKeychainAccess(): Promise<IdentityInfo> {
    const ctx = this.requireCtx()
    if (!this.isKeyRecoveryNeeded()) {
      throw new E2EEPluginError('permanent', 'keychain-retry-unavailable', `${this.pluginName()}: the key is not locked`)
    }
    // A restore that may have written fresh items is reconciled on restart first.
    if (this.isBackupRestoreUncertain()) throw new E2EEPluginError('permanent', 'restore-outcome-uncertain', '')
    if (this.runningOwnKeyOperations) throw new E2EEPluginError('transient', 'identity-change-pending', 'An identity change is already in progress')
    // The operation lasts until the unlocked key is published, so no restore or
    // replacement starts before the retry reports which key is in use.
    const identity = await this.ownKeyOperation(async () => {
      let unlocked: KeyBundle
      try {
        unlocked = await this.retryRefusedKeychainAccess(ctx.account.jid)
      } catch (err) {
        const error = this.toPluginError('retryKeychainAccess', err)
        // A read that now succeeds can still fail to unlock the key.
        if (this.ctx === ctx && (error.code === 'key-unrecoverable' || error.code === 'key-storage-unavailable')) {
          this._keyRecoveryReason = error.code
        }
        throw error
      }
      if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Keychain retry account changed')
      this.ownBundle = unlocked
      this._keyRecoveryReason = null
      this.notifyKeysetChanged(ctx.account.jid)
      // What a normal start does with an unlocked key. Publication stays best
      // effort, and stops once a log out or another key outdates it.
      const current = () => this.ctx === ctx && this.ownBundle === unlocked
      await this.publishOwnIdentity(unlocked, current).catch((err: unknown) => {
        ctx.logger.warn(`${this.pluginName()}: public key publish after keychain retry failed: ${formatError(err)}`)
      })
      if (!current()) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Keychain retry account changed')
      // Messages that waited for the key decrypt now.
      ctx.notifyKeyUnlocked?.()
      return { fingerprint: unlocked.fingerprint }
    })
    // Subscription activation fetches verified peers. Start it after the key
    // operation ends so its own freshness guard accepts the unlocked identity.
    this.reverifyTrustStateAfterKeyChange()
    return identity
  }

  /** Native adapters report a keychain refusal held this launch, or a key unlocked since; never a new read. */
  protected async keychainRetryAvailability(_accountJid: string): Promise<KeychainRetryAvailability> {
    return 'not-held'
  }

  /** Native adapters ask the OS once more for the refused items and unlock the existing key. */
  protected async retryRefusedKeychainAccess(_accountJid: string): Promise<KeyBundle> {
    throw new E2EEPluginError('permanent', 'keychain-retry-unavailable', `${this.pluginName()}: no keychain retry on this platform`)
  }

  // ---------------------------------------------------------------------------
  // Abstract crypto methods — implemented by each platform subclass
  // ---------------------------------------------------------------------------

  /**
   * Load or generate the account's key material. Returns public metadata.
   * Sets `this.ownBundle` is the responsibility of {@link ensureIdentity};
   * this method only needs to return the bundle.
   */
  protected abstract ensureKeyMaterial(accountJid: string): Promise<KeyBundle>

  /**
   * Sign and encrypt `plaintext` to EVERY key in `recipientPublics`
   * (XEP-0373 OX may advertise several public keys per JID — #1059),
   * returning armored ciphertext. `accountJid` identifies the signing
   * identity. A malformed recipient key is a hard error — the message must
   * not be sent to a subset of the intended keys.
   */
  protected abstract encryptToRecipients(
    accountJid: string,
    recipientPublics: string[],
    plaintext: string,
  ): Promise<string>

  /**
   * Decrypt `ciphertext` encrypted to our own key. `senderPublics` carries
   * every candidate signer certificate available for signature verification
   * (the sender may advertise several keys); it may be empty when no key is
   * known yet, in which case the signature — if present — is reported as
   * `'missing-key'`.
   */
  protected abstract decryptWithOwnKey(
    accountJid: string,
    ciphertext: string,
    senderPublics: string[],
  ): Promise<DecryptOutput>

  /**
   * Parse `publicArmored` and return its fingerprint and the count of
   * usable encryption subkeys. Replaces the Tauri `openpgp_validate_cert`
   * command so both platforms can validate peer keys.
   */
  protected abstract validateCert(
    publicArmored: string,
  ): Promise<CertValidation>

  /**
   * Rotate the encryption subkey while keeping the primary key (and
   * therefore the fingerprint peers have pinned) stable. Returns the
   * updated bundle with the same primary fingerprint.
   */
  protected abstract rotateKeyMaterial(accountJid: string): Promise<KeyBundle>

  /**
   * Encrypt the TSK (transfer secret key) under `passphrase` and return
   * an armored OpenPGP message. The XEP-0373 boundary converts it to raw
   * OpenPGP bytes encoded as Base64 before publishing.
   */
  protected abstract backupEncrypt(accountJid: string, passphrase: string): Promise<string>

  /**
   * Decrypt an armored backup message with `passphrase`, persist the
   * recovered TSK, and return the public bundle for the restored key.
   */
  protected abstract backupImport(
    accountJid: string,
    backupMessage: string,
    passphrase: string,
  ): Promise<KeyBundle>

  /**
   * Decrypt a backup message and return metadata for ALL TSKs found
   * inside. Does NOT persist anything — the caller picks one and
   * then calls {@link backupImportSelected} to install it. When
   * `stageForInstall` is false, inspect without changing a staged selection.
   */
  protected abstract backupImportAll(
    accountJid: string,
    backupMessage: string,
    passphrase: string,
    stageForInstall?: boolean,
  ): Promise<KeyBundle[]>

  /**
   * Decrypt a backup, find the TSK matching `selectedFingerprint`,
   * persist it, and return the public bundle for the installed key.
   */
  protected abstract backupImportSelected(
    accountJid: string,
    backupMessage: string,
    passphrase: string,
    selectedFingerprint: string,
    recovery?: BackupRecoveryMode,
  ): Promise<KeyBundle>

  /**
   * Permanently delete all key material for `accountJid`. Called by
   * {@link deleteIdentity} after recording the intent in the base class.
   */
  protected abstract forgetAccount(accountJid: string): Promise<void>

  /**
   * Build the armored backup MESSAGE for a file export: the XEP-0373 §5 SKESK
   * wrap plus a `Passphrase-Format` armor header describing the passphrase
   * family. Shared by both platforms' {@link exportKeyToFile}. NOT used for the
   * PEP/server backup, which must stay header-free.
   */
  protected async buildExportArmor(passphrase: string): Promise<string> {
    const ctx = this.requireCtx()
    const armored = await this.backupEncrypt(ctx.account.jid, passphrase)
    return withPassphraseFormatHeader(armored)
  }

  /**
   * Export the key to a user-chosen file. Platform-specific: Tauri uses a
   * native save dialog; web uses a browser download link.
   * Returns `true` when the file was written, `false` when the user
   * dismissed the dialog without choosing a path.
   */
  abstract exportKeyToFile(passphrase: string): Promise<boolean>

  /**
   * Open a file picker and return the armored content of the selected
   * file, or `null` when the user cancels the picker.
   */
  abstract pickKeyFile(): Promise<string | null>

  // ---------------------------------------------------------------------------
  // Plugin lifecycle
  // ---------------------------------------------------------------------------

  async init(ctx: PluginContext): Promise<void> {
    this.ctx = ctx
    this._keyRecoveryReason = null
    if (!ctx.account.jid) {
      throw new Error(`${this.pluginName()}: requires a logged-in account JID`)
    }
    // Rehydrate peer key cache so keys are available before MAM arrives. The
    // rehydrated `active` flags are only TENTATIVE — the first send this
    // session forces a definitive metadata refresh (see `ensureFreshKeyset`).
    const cached = loadPeerKeyCache(ctx.account.jid)
    for (const [jid, certs] of cached) {
      this.peerKeys.set(jid, certs)
    }
    // Trust decisions come before anything that reads them: every encrypt,
    // decrypt and identity listing does.
    await this.loadTrustRecords(ctx)
    if (this.ctx !== ctx) return
    // The cached keys waiting for a decision keep their hold if the cache goes.
    this.holdWaitingKeys([...this.peerKeys.keys()].flatMap((peer) => this.waitingKeys(peer)))
    try {
      await this.ensureIdentity()
    } catch (err) {
      if (err instanceof E2EEPluginError && err.code === 'key-locked') {
        // Web plugin: key stored but passphrase not yet provided.
        // Plugin is registered in a locked state; call activateSubscriptions()
        // after the user unlocks via unlock().
        return
      }
      if (err instanceof E2EEPluginError && err.code === 'needs-identity-decision') {
        // Web plugin: no local key AND server already advertises an
        // OpenPGP identity for this account. Silent generation would
        // fork the identity, so the safety guard in `ensureKeyMaterial`
        // bailed out. The plugin stays registered in a "needs decision"
        // state — the host should detect this (via the unlock dialog or
        // the encryption-settings toggle flow) and route the user to a
        // resolution: import the matching private key, or explicitly
        // retire the published identity.
        return
      }
      if (err instanceof E2EEPluginError && (err.code === 'key-unrecoverable' || err.code === 'key-storage-unavailable')) {
        // A local key exists but cannot be unlocked (keychain/key desync,
        // corrupted secret packet, or a missing passphrase). Keep the
        // plugin registered and flag the condition so the host can route
        // the user to its platform's recovery flow, instead of failing
        // registration with an
        // opaque error the UI can only render as "(unknown)".
        this._keyRecoveryReason = err.code
        return
      }
      throw err
    }
    this.activateSubscriptions()
  }

  /**
   * Read the trust records from the plugin's storage. The first time, there
   * are none yet: migrate what earlier versions kept in the app's stores
   * (see `legacyTrustMigration.ts`). The records' presence marks the
   * migration done; the old values stay where they were.
   */
  private async loadTrustRecords(ctx: PluginContext): Promise<void> {
    this._deferredMigration = null
    this.clearDeferredMigrationRetry()
    this._trustRecordsReportUnsub?.()
    this._trustRecordsReportUnsub = this.trustRecords.subscribe((change) => {
      for (const peer of change.peers) this.reportIdentitiesChanged(peer)
      this.emitTrustView(change.peers)
    })
    this.trustRecords.prepareSeal = async (storage, state, bytes) => {
      const armor = this.ownBundle?.publicArmored
      if (this.ctx !== ctx || !armor || !this.trustStateAccepted()) return
      const encrypt = (plaintext: string, recipient: string) =>
        this.encryptToRecipients(ctx.account.jid, [recipient], plaintext)
      const accepted = () => {
        if (this.ctx === ctx) {
          this._trustStateUnderCheck = state
          this.setTrustState({ status: 'sealed' })
        }
      }
      if (storage.applyBatch) {
        await commitTrustRecords(storage.applyBatch.bind(storage), bytes, state, encrypt, armor)
        return { committed: true, finish: async () => accepted() }
      }
      const promote = await prepareTrustSeal(storage, state, encrypt, armor)
      return { committed: false, finish: async () => { await promote(); accepted() } }
    }
    this.trustRecords.onPersistError = (err) => {
      ctx.logger.warn(`${this.pluginName()}: could not save trust records: ${formatError(err)}`)
    }
    const { found, readable } = await this.trustRecords.attach(ctx.storage)
    if (this.ctx !== ctx) return
    this.trustRecordsReadable = readable
    if (!readable) ctx.logger.warn(`${this.pluginName()}: saved trust records are unreadable; starting empty`)
    if (found) {
      // Holds a migration that stopped after saving its records left behind.
      await this.restoreDeferredHolds(ctx)
      this._trustStateUnderCheck = copyTrustState(this.trustRecords)
      return
    }
    let legacy = readLegacyTrustState(ctx.account.jid)
    // Values earlier versions stored before scoping them per account belong
    // to the first account that migrates them, as earlier loaders moved them,
    // and no account uses them without a confirmed claim. Another account's
    // claim leaves this one its own values. A claim that could not be saved
    // puts the migration off: this session uses the account's own values,
    // saves nothing but its holds, sends nothing to a contact the other
    // values verified, and tries again (see `completeDeferredMigration`).
    if (legacy.usesUnscoped) {
      const claim = await claimUnscopedLegacyTrust(ctx.account.jid)
      if (this.ctx !== ctx) return
      const read = legacy
      if (claim !== 'owned') legacy = readLegacyTrustState(ctx.account.jid, false)
      if (claim === 'unavailable') {
        ctx.logger.warn(
          `${this.pluginName()}: could not claim the trust state saved before accounts were kept apart; trying again`,
        )
        this.trustRecords.detach()
        this.trustRecords.replace(trustRecordsFromLegacy(legacy, new Date(this.now()).toISOString()))
        this._deferredMigration = {
          check: legacySealCheckFor(legacy),
          unresolved: new Set([...Object.keys(read.verified), ...Object.keys(read.alerts)]),
        }
        this.scheduleDeferredMigrationRetry()
        await this.restoreDeferredHolds(ctx)
        if (this.ctx !== ctx) return
        this._trustStateUnderCheck = copyTrustState(this.trustRecords)
        return
      }
    }
    const check = legacySealCheckFor(legacy)
    // The seal check is saved before the records: if the migration stops in
    // between, it runs again from the start next time. It stands for the
    // earlier seal, so the flag saying a seal was written goes with it:
    // records found later without the check or a seal are reported, not
    // sealed anew.
    if (check) {
      await ctx.storage.put(LEGACY_SEAL_CHECK_STORAGE_KEY, serializeLegacySealCheck(check))
      await ctx.storage.put(TRUST_SEAL_WRITTEN_STORAGE_KEY, new TextEncoder().encode('1'))
    }
    if (this.ctx !== ctx) return
    const records = trustRecordsFromLegacy(legacy, new Date(this.now()).toISOString())
    this.trustRecords.replace(records)
    await this.restoreDeferredHolds(ctx)
    if (this.ctx !== ctx) return
    this._trustStateUnderCheck = copyTrustState(this.trustRecords)
    await this.trustRecords.flush()
    ctx.logger.info(
      `${this.pluginName()}: moved the trust decisions of ${Object.keys(records.peers).length} contact(s) into plugin storage`,
    )
  }

  /**
   * Set up PEP and trust-record subscriptions after the key has been
   * successfully loaded. Called from {@link init} on normal startup, and from
   * {@link WebOpenPGPPlugin.unlock} after the user supplies a passphrase.
   * Guards against double-activation.
   */
  protected activateSubscriptions(): void {
    if (this._trustRecordsSyncUnsub) return
    const ctx = this.requireCtx()
    if (!this._firstVerificationsRead) {
      let resolve!: () => void
      const done = new Promise<void>((r) => {
        resolve = r
      })
      const firstRead = {
        done,
        settled: false,
        settle: () => {
          if (firstRead.settled) return
          firstRead.settled = true
          resolve()
          // Keys without a decision wait from now on if the list is not known.
          if (!this._verificationsKnown && this._trustRecordsSyncUnsub) this.reportAllPeersChanged()
        },
      }
      this._firstVerificationsRead = firstRead
    }
    this._trustRecordsSyncUnsub = this.trustRecords.subscribe((change) => this.onTrustRecordsChanged(change))
    // The first sync runs once the trust-state check accepts the stored state
    // (see `verifyTrustStateOnInit`).
    const sync = () => { void this.syncVerificationsFromServer() }
    this.verificationSubscriptions.push(ctx.xmpp.subscribePEP(ctx.account.jid, VERIFICATION_SETS_NODE, sync))
    // An older client of this account may still publish the older node; while
    // the set node is absent, its update starts the migration to the set node.
    this.verificationSubscriptions.push(ctx.xmpp.subscribePEP(ctx.account.jid, LEGACY_VERIFICATIONS_NODE, sync))
    void this.verifyTrustStateOnInit()
  }

  /**
   * Hold again the keys held while the migration waited for the next start,
   * where the contact's new keys wait for a decision now and the key has no
   * decision. Once the migration is done and its saved records hold them,
   * they are no longer kept apart.
   */
  private async restoreDeferredHolds(ctx: PluginContext): Promise<void> {
    const bytes = await ctx.storage.get(DEFERRED_HOLDS_STORAGE_KEY)
    if (!bytes || this.ctx !== ctx) return
    const deferred = parseDeferredHolds(bytes)
    const returns = Object.entries(deferred.pendingReturns)
    for (const [peer, keys] of returns) this.trustRecords.holdReturns(peer, keys)
    const holds = deferred.holds.filter(
      (h) => this.trustRecords.decisionOf(h.peer, h.fingerprint) === undefined && this.holdsNewKeys(h.peer),
    )
    this.trustRecords.setDecisions(holds)
    if (this._deferredMigration) return
    await this.trustRecords.flush()
    const saved = await ctx.storage.get(TRUST_RECORDS_STORAGE_KEY)
    const records = saved ? parseTrustRecords(saved) : null
    if (this.ctx !== ctx || !records || holds.some((h) => records.peers[h.peer]?.[h.fingerprint]?.decision !== 'held')) return
    if (returns.some(([peer, keys]) => keys.some(fp => !records.pendingReturns?.[peer]?.includes(fp)))) return
    await ctx.storage.delete(DEFERRED_HOLDS_STORAGE_KEY)
  }

  /**
   * Keep the keys held while the migration waits for the next start, since
   * the records of this session are not saved (see
   * {@link restoreDeferredHolds}).
   */
  private saveDeferredHolds(): void {
    const ctx = this.ctx
    if (!ctx || !this._deferredMigration) return
    const bytes = serializeDeferredHolds(this.trustRecords.decisions(), this.trustRecords.pendingReturns())
    this._deferredHoldsWrite = this._deferredHoldsWrite
      .then(() => ctx.storage.put(DEFERRED_HOLDS_STORAGE_KEY, bytes))
      .catch((err: unknown) => {
        ctx.logger.warn(`${this.pluginName()}: could not keep the held keys: ${formatError(err)}`)
      })
  }

  /**
   * Refuse a decision of the user while the migration from earlier versions
   * waits: nothing would save it, and the migration would bring back what it
   * replaced. Callers first try the migration again
   * ({@link completeDeferredMigration}).
   */
  private refuseUnsavedTrust(): void {
    if (!this._deferredMigration) return
    throw new Error(
      `${this.pluginName()}: your decision was not saved, because the trust data of an earlier version is still being moved: this device's storage refused to save it. It is tried again automatically.`,
    )
  }

  private clearDeferredMigrationRetry(): void {
    if (this._deferredRetryTimeout === null) return
    clearTimeout(this._deferredRetryTimeout)
    this._deferredRetryTimeout = null
  }

  private scheduleDeferredMigrationRetry(): void {
    this.clearDeferredMigrationRetry()
    this._deferredRetryTimeout = setTimeout(() => {
      this._deferredRetryTimeout = null
      void this.completeDeferredMigration()
    }, DEFERRED_MIGRATION_RETRY_MS)
  }

  /**
   * Try again the migration that waits (see {@link _deferredMigration}); once
   * the claim is saved, or another account holds it, the session goes on with
   * the moved records as a start would: saved, checked against the earlier
   * seal, then sealed and synchronised. Runs on a timer while it waits, and
   * before a decision of the user. One try at a time; nothing to do once done.
   */
  protected completeDeferredMigration(): Promise<void> {
    if (!this._deferredMigration) return Promise.resolve()
    this._deferredCompletion ??= this.tryDeferredMigration()
      .catch((err: unknown) => {
        this.ctx?.logger.warn(`${this.pluginName()}: could not move the trust data of an earlier version: ${formatError(err)}`)
        if (this._deferredMigration) this.scheduleDeferredMigrationRetry()
      })
      .finally(() => {
        this._deferredCompletion = null
      })
    return this._deferredCompletion
  }

  private async tryDeferredMigration(): Promise<void> {
    const ctx = this.ctx
    if (!ctx || !this._deferredMigration) return
    const waiting = () => this.ctx === ctx && this._deferredMigration !== null
    const jid = ctx.account.jid
    const claim = await claimUnscopedLegacyTrust(jid)
    if (!waiting()) return
    if (claim === 'unavailable') {
      this.scheduleDeferredMigrationRetry()
      return
    }
    // Another window of this account may have moved it meanwhile: its records win.
    const saved = await ctx.storage.get(TRUST_RECORDS_STORAGE_KEY)
    if (!waiting()) return
    let records: TrustRecordsData
    if (saved) {
      records = parseTrustRecords(saved) ?? emptyTrustRecords()
    } else {
      // As at a start: the seal check and its flag are saved before the records.
      const legacy = readLegacyTrustState(jid, claim === 'owned')
      const check = legacySealCheckFor(legacy)
      if (check) {
        await ctx.storage.put(LEGACY_SEAL_CHECK_STORAGE_KEY, serializeLegacySealCheck(check))
        await ctx.storage.put(TRUST_SEAL_WRITTEN_STORAGE_KEY, new TextEncoder().encode('1'))
        if (!waiting()) return
      }
      records = trustRecordsFromLegacy(legacy, new Date(this.now()).toISOString())
    }
    await this._deferredHoldsWrite
    if (!waiting()) return
    // What this session found stays: its holds (kept apart too, see
    // `restoreDeferredHolds`) and the certificates it rejected.
    const sessionHolds = this.trustRecords.heldKeys()
    const sessionReturns = this.trustRecords.pendingReturns()
    const sessionRejections = this.trustRecords.allRejections()
    this.clearDeferredMigrationRetry()
    this._deferredMigration = null
    this.trustRecords.adopt(ctx.storage, records, !saved)
    for (const [peer, keys] of Object.entries(sessionReturns)) this.trustRecords.holdReturns(peer, keys)
    for (const [peer, rejections] of Object.entries(sessionRejections)) this.trustRecords.setRejections(peer, rejections)
    this.trustRecords.setDecisions(
      Object.entries(sessionHolds).flatMap(([peer, fps]) =>
        fps
          .filter((fp) => this.trustRecords.decisionOf(peer, fp) === undefined && this.holdsNewKeys(peer))
          .map((fingerprint) => ({ peer, fingerprint, decision: 'held' as const })),
      ),
    )
    this.holdWaitingKeys([...this.peerKeys.keys()].flatMap((peer) => this.waitingKeys(peer)))
    await this.restoreDeferredHolds(ctx)
    if (this.ctx !== ctx) return
    this._trustStateUnderCheck = copyTrustState(this.trustRecords)
    await this.trustRecords.flush()
    if (this.ctx !== ctx) return
    ctx.logger.info(
      `${this.pluginName()}: moved the trust decisions of ${Object.keys(records.peers).length} contact(s) into plugin storage during the session`,
    )
    // The check runs now if the key was usable, as at a start; otherwise the
    // unlock runs it. A decision made meanwhile is sealed once it passes.
    if (this._trustRecordsSyncUnsub) void this.verifyTrustStateOnInit()
  }

  /**
   * Whether the stored trust state may be sealed and synchronised: a check
   * this session found it sealed, or found nothing to check. Until then, and
   * while it is `compromised` or waits for the key, nothing is sealed,
   * published or applied from the server: a seal would vouch for records the
   * check did not accept, and clear the warning without the user's word.
   * Nor while the migration waits for the next start: nothing is stored yet.
   */
  private trustStateAccepted(): boolean {
    const status = this._trustState.status
    return this._trustCheckDone && !this._deferredMigration && (status === 'sealed' || status === 'uninitialized')
  }

  /**
   * Seal a changed decision or sync state, and publish changed verified keys,
   * and keys held here that the account's other devices do not know yet.
   */
  private onTrustRecordsChanged(change: TrustRecordsChange): void {
    if (change.loaded) return
    const publish = this._syncingFromRemoteCount === 0 && (
      change.verified || (change.decisions && (this.trustRecords.publicationToken() || this.hasUnsharedHolds()))
    )
    if (!this.trustStateAccepted()) {
      if (publish) this._verifiedChangedBeforeAccepted = true
      return
    }
    // A write that changes only rejections still saves a decision or sync
    // state whose own write failed (see `TrustRecordStore.savedState`), so it
    // is sealed too while the records differ from what the last seal covers.
    if (!this.ctx?.storage.applyBatch && (change.decisions || change.syncVersion || !this.lastSealCoversRecords())) {
      this.scheduleTrustStateSeal()
    }
    if (publish) this.scheduleVerificationsPublish()
  }

  /** Whether the records in memory are those the last seal or check covered. */
  private lastSealCoversRecords(): boolean {
    const covered = this._trustStateUnderCheck
    return covered !== null && sameTrustState(covered, this.trustRecords)
  }

  private scheduleTrustStateSeal(): void {
    if (!this.ctx) return
    if (this._trustStateSealTimeout !== null) clearTimeout(this._trustStateSealTimeout)
    this._trustStateSealTimeout = setTimeout(() => {
      this._trustStateSealTimeout = null
      if (!this.ctx || !this.trustStateAccepted()) return
      void this.sealTrustStateNow()
    }, 500)
  }

  /**
   * Seal the records as they are saved, once the writes queued so far are
   * done (see `TrustRecordStore.savedState`). The new seal replaces the
   * earlier versions' seal, so its pending check goes. Best-effort: false
   * when the seal was not written.
   */
  private async sealTrustStateNow(): Promise<boolean> {
    const ownPublicArmored = this.ownBundle?.publicArmored
    const ctx = this.ctx
    if (!ownPublicArmored || !ctx) return false
    try {
      const jid = ctx.account.jid
      await this.trustRecords.sealSaved(async state => {
        if (this.ctx !== ctx) return
        await sealTrustState(
          ctx.storage,
          state,
          (plaintext, recipientKey) => this.encryptToRecipients(jid, [recipientKey], plaintext),
          ownPublicArmored,
        )
        await ctx.storage.delete(LEGACY_SEAL_CHECK_STORAGE_KEY)
        if (this.ctx === ctx) {
          this._trustStateUnderCheck = state
          this.setTrustState({ status: 'sealed' })
        }
      })
      return this.ctx === ctx
    } catch {
      // Best-effort — key may be locked between scheduling and execution
      return false
    }
  }

  /**
   * Check the stored trust state, then, once it is accepted, bring the
   * verifications in line with this account's other devices.
   */
  protected async verifyTrustStateOnInit(): Promise<void> {
    const ctx = this.ctx
    try {
      if (!(await this.checkTrustStateSeals())) {
        // While the move of earlier trust data waits, no list is read (see
        // `syncOnceTrustAccepted`); otherwise a newer check decides.
        if (this._deferredMigration) this._firstVerificationsRead?.settle()
        return
      }
    } catch (err) {
      // Storage failed: no verdict this time. The next unlock or key
      // recovery checks again; meanwhile no list is read.
      ctx?.logger.warn(`${this.pluginName()}: trust-state check failed: ${formatError(err)}`)
      this._firstVerificationsRead?.settle()
      return
    }
    this._trustCheckDone = true
    await this.sealDecisionsMadeDuringCheck()
    this.syncOnceTrustAccepted()
  }

  /**
   * The stored trust state was just accepted: seal the decisions the user
   * made while the check ran, or waited for the key.
   */
  private async sealDecisionsMadeDuringCheck(): Promise<void> {
    const underCheck = this._trustStateUnderCheck
    if (!this.trustStateAccepted() || !underCheck || sameTrustState(underCheck, this.trustRecords)) return
    await this.sealTrustStateNow()
  }

  /**
   * The trust state was just accepted: read what this account's other
   * devices published, then publish verified keys changed while it was not.
   */
  private syncOnceTrustAccepted(): void {
    const firstRead = this._firstVerificationsRead
    if (!this._trustRecordsSyncUnsub || !this.trustStateAccepted()) {
      // No list is read while the trust state is not accepted: keys without
      // a decision wait until it is, and the list is read (see
      // `_verificationsKnown`).
      firstRead?.settle()
      return
    }
    void this.syncVerificationsFromServer()
      .finally(() => firstRead?.settle())
      .then(() => {
        if (!this._verifiedChangedBeforeAccepted || !this.trustStateAccepted()) return
        this._verifiedChangedBeforeAccepted = false
        this.scheduleVerificationsPublish()
      })
  }

  /** Give the stored trust state a verdict; false when a newer check, or none, decides. */
  private async checkTrustStateSeals(): Promise<boolean> {
    const ownPublicArmored = this.ownBundle?.publicArmored
    const ownFingerprint = this.ownBundle?.fingerprint
    const ctx = this.ctx
    if (!ownPublicArmored || !ownFingerprint || !ctx) return false
    // A check started later (after an unlock or a recovery) decides; an older
    // one still running gives no verdict, so it cannot overwrite a newer one.
    const run = ++this._trustCheckRun
    const stale = () => this.ctx !== ctx || run !== this._trustCheckRun
    const jid = ctx.account.jid
    const decrypt = (ciphertext: string, senderPub: string) =>
      this.decryptWithOwnKey(jid, ciphertext, senderPub ? [senderPub] : [])

    // The stored state is checked as it was read, or last sealed: decisions
    // made since are the user's, sealed once the stored state is accepted.
    const underCheck = this._trustStateUnderCheck ?? this.trustRecords

    // The seal earlier versions wrote is checked first, against the data it
    // covered, as they checked it, and the records against what the migration
    // made of that data. Only an intact earlier state is sealed anew.
    // A migration put off to the next start saved nothing: its check is the
    // one it read this session, and no state is sealed or synchronised.
    const deferred = this._deferredMigration
    const legacyBytes = deferred ? null : await ctx.storage.get(LEGACY_SEAL_CHECK_STORAGE_KEY)
    if (stale()) return false
    if (legacyBytes || deferred?.check) {
      const check = legacyBytes ? parseLegacySealCheck(legacyBytes) : (deferred?.check ?? null)
      let legacyVerdict: TrustStateVerdict = check
        ? await verifyLegacyTrustStateSeal(check, decrypt, ownPublicArmored, ownFingerprint, isSecretKeyUnavailableError)
        : { status: 'compromised', details: ['Saved check of the earlier trust state is unreadable'] }
      if (stale()) return false
      if (check && legacyVerdict.status !== 'awaiting-key' && legacyVerdict.status !== 'compromised') {
        const details = legacyRecordsMismatch(check, underCheck)
        if (details.length > 0) legacyVerdict = { status: 'compromised', details }
      }
      const reason = legacyVerdict.details?.length ? ` (${legacyVerdict.details.join('; ')})` : ''
      ctx.logger.info(`Earlier trust-state verdict: ${legacyVerdict.status}${reason}`)
      if (legacyVerdict.status === 'awaiting-key' || legacyVerdict.status === 'compromised') {
        this.setTrustState(legacyVerdict)
        return true
      }
      if (deferred) return false
      await this.sealTrustStateNow()
      return !stale()
    }
    if (deferred) return false

    const verdict = await verifyTrustStateSeal(
      ctx.storage,
      underCheck,
      decrypt,
      ownPublicArmored,
      ownFingerprint,
      isSecretKeyUnavailableError,
    )
    if (stale()) return false
    const reason = verdict.details?.length ? ` (${verdict.details.join('; ')})` : ''
    ctx.logger.info(`Trust-state verdict: ${verdict.status}${reason}`)
    if (verdict.status === 'pending-seal') {
      await this.sealTrustStateNow()
      return !stale()
    }
    this.setTrustState(verdict)
    return true
  }

  /**
   * Re-verify the trust-state seal after the secret key becomes usable again
   * (recovery / unlock). `activateSubscriptions()` is idempotent (guarded) and
   * runs the seal check on first activation; the explicit `verifyTrustStateOnInit()`
   * covers the case where subscriptions were already active (so the guard skips
   * the internal check). Resolves a deferred `awaiting-key` verdict to `sealed`
   * for an unchanged cert. Fire-and-forget: the verify catches internally.
   */
  protected reverifyTrustStateAfterKeyChange(): void {
    this.activateSubscriptions()
    void this.verifyTrustStateOnInit()
  }

  /**
   * The user accepts the current trust state after a `compromised` verdict:
   * seal it. While the migration from earlier versions waits, it is tried
   * first; once it moves, the state the user reviewed is not the one stored:
   * the moved state is checked instead, and the user reviews it again if the
   * check reports it.
   */
  async resealTrustState(): Promise<void> {
    if (this._deferredMigration) {
      await this.completeDeferredMigration()
      this.refuseUnsavedTrust()
      await this.verifyTrustStateOnInit()
      if (this._trustState.status !== 'compromised') return
      throw new Error(
        `${this.pluginName()}: the trust data of an earlier version was just moved, so the trust state changed since you reviewed it. Review it again before you continue.`,
      )
    }
    const ownPublicArmored = this.ownBundle?.publicArmored
    const ctx = this.ctx
    if (!ownPublicArmored || !ctx) return
    const jid = ctx.account.jid
    await ctx.storage.delete(LEGACY_SEAL_CHECK_STORAGE_KEY)
    await this.trustRecords.flush()
    if (this.ctx !== ctx) return
    // What is saved: a change whose save failed is sealed once a later save keeps it.
    const state = copyTrustState(this.trustRecords.savedState())
    await sealTrustState(
      ctx.storage,
      state,
      (plaintext, recipientKey) => this.encryptToRecipients(jid, [recipientKey], plaintext),
      ownPublicArmored,
    )
    if (this.ctx !== ctx) return
    this._trustStateUnderCheck = state
    this.setTrustState({ status: 'sealed' })
    this._trustCheckDone = true
    await this.sealDecisionsMadeDuringCheck()
    this.syncOnceTrustAccepted()
  }

  // ---------------------------------------------------------------------------
  // Trust view for the app: verdict, own-key conflict and per-key decisions
  // ---------------------------------------------------------------------------

  /** The trust-state verdict for this session. The same object until it changes. */
  getTrustState(): TrustStateVerdict {
    return this._trustState
  }

  /** The conflict between our key and the one the server publishes, if any. */
  getOwnKeyConflict(): OwnKeyConflict | null {
    return this._ownKeyConflict
  }

  /**
   * The user's decision about each key of `peer`, keyed by upper-case
   * fingerprint. The same object until one of them changes.
   */
  getKeyDecisions(peer: BareJID): Readonly<Record<string, KeyDecision>> {
    return this.trustRecords.decisionsView(peer)
  }

  /**
   * Hear of a change in the trust view: the listener gets the contacts whose
   * key decisions changed, or `null` when the verdict or the own-key conflict
   * changed. It runs synchronously inside the change.
   */
  subscribeTrustView(listener: (peers: readonly string[] | null) => void): () => void {
    this.trustViewListeners.add(listener)
    return () => {
      this.trustViewListeners.delete(listener)
    }
  }

  private emitTrustView(peers: readonly string[] | null): void {
    for (const listener of [...this.trustViewListeners]) {
      try {
        listener(peers)
      } catch {
        // A listener's failure must not stop the others.
      }
    }
  }

  private setTrustState(verdict: TrustStateVerdict): void {
    const same =
      verdict.status === this._trustState.status &&
      JSON.stringify(verdict.details ?? []) === JSON.stringify(this._trustState.details ?? [])
    if (same) return
    this._trustState = verdict
    this.emitTrustView(null)
  }

  private setOwnKeyConflict(conflict: OwnKeyConflict | null): void {
    if (JSON.stringify(conflict) === JSON.stringify(this._ownKeyConflict)) return
    this._ownKeyConflict = conflict
    this.emitTrustView(null)
  }

  async shutdown(): Promise<void> {
    // First stop what changes the records: a publish or a sync that changed
    // the sync version while the last seal is written would leave the seal
    // behind the records, and the next start would report that change as
    // made behind the plugin's back. Work in flight sees itself outdated.
    this.ownKeyOperations++
    if (this._publishVerificationTimeout !== null) {
      clearTimeout(this._publishVerificationTimeout)
      this._publishVerificationTimeout = null
    }
    this._trustRecordsSyncUnsub?.()
    this._trustRecordsSyncUnsub = null
    const errors: unknown[] = []
    for (const subscription of this.verificationSubscriptions.splice(0)) {
      try {
        subscription.unsubscribe()
      } catch (error) {
        errors.push(error)
      }
    }
    if (this._trustStateSealTimeout !== null) {
      clearTimeout(this._trustStateSealTimeout)
      this._trustStateSealTimeout = null
      // A change still waiting for its seal is sealed before the account
      // leaves: the next start would otherwise report it as made behind the
      // plugin's back.
      if (this.trustStateAccepted()) await this.sealTrustStateNow().catch(error => { errors.push(error) })
    }
    // The keys held while the migration waits are kept before the account leaves.
    if (this._deferredMigration) await this._deferredHoldsWrite.catch(error => { errors.push(error) })
    if (this.ctx?.storage.applyBatch) await this.trustRecords.flush()
    // Forget this account's trust view independently of retirement notifications.
    this.trustRecords.detach()
    this.trustRecords.prepareSeal = undefined
    this.trustRecords.onPersistError = null
    this._trustRecordsReportUnsub?.()
    this._trustRecordsReportUnsub = null
    this._ownKeyConflict = null
    this._trustState = { status: 'uninitialized' }
    this._trustCheckDone = false
    this._verifiedChangedBeforeAccepted = false
    this._trustStateUnderCheck = null
    this._deferredMigration = null
    this.clearDeferredMigrationRetry()
    this._firstVerificationsRead?.settle()
    this._firstVerificationsRead = null
    this._verificationsKnown = false
    this.clearVerificationsRetry()
    this.emitTrustView(null)
    this.ownBundle = null
    if (this.ctx) this.notifyKeysetChanged(this.ctx.account.jid)
    this.peerKeys.clear()
    this.everSupported.clear()
    this.clearKeysetSessionState()
    this.pendingVerifications.clear()
    this.ctx = null
    if (errors.length) throw new AggregateError(errors, 'OpenPGP shutdown failed')
  }

  /**
   * The account is online again and this plugin stayed registered (the host
   * keeps it through a network loss so it decrypts what a resumed session
   * replays). Called before anything is sent in the new session.
   *
   * Stream replay may omit PEP changes. Require a fresh read of peer and
   * own keys on first use, keeping cached certificates for verification.
   *
   * On every reconnect, re-check and re-publish our own key and re-read the
   * verification list, as a newly registered plugin did: a best-effort
   * publication that failed earlier gets another try.
   */
  onReconnected(_info: E2EEReconnectInfo): void {
    if (!this.ctx) return
    this.clearKeysetSessionState()
    this.reconnectResync = this.reconnectResync
      .then(() => this.resyncAfterReconnect())
      .catch((err: unknown) => {
        this.ctx?.logger.warn(`${this.pluginName()}: re-sync after reconnect failed: ${formatError(err)}`)
      })
  }

  private async resyncAfterReconnect(): Promise<void> {
    const bundle = this.ownBundle
    // A locked or undecided identity is published by the unlock or recovery path.
    if (!this.ctx || !bundle) return
    await this.publishOwnIdentity(bundle)
    if (this._trustRecordsSyncUnsub) await this.syncVerificationsFromServer()
  }

  /** Drop all session-scoped keyset freshness/health state. */
  private clearKeysetSessionState(): void {
    // Advance every refresh generation rather than forgetting it, so a
    // refresh still in flight cannot mark its peer fresh when it lands.
    for (const [peer, generation] of this.peerRefreshGenerations) {
      this.peerRefreshGenerations.set(peer, generation + 1)
    }
    this.freshThisSession.clear()
    this.keysetIncomplete.clear()
    this.keysetRetryAfter.clear()
    this.freshPeerRefreshGenerations.clear()
  }

  /**
   * Permanently destroy the local key material for this account. Callers
   * must call {@link retractPublicKeys} FIRST while the session is live.
   */
  async deleteIdentity(): Promise<void> {
    return this.ownKeyOperation(async () => {
      const accountJid = this.ctx?.account.jid
      if (accountJid) {
        await this.forgetAccount(accountJid).catch(() => {})
        clearBackedUpFingerprint(accountJid)
        clearPeerKeyCache(accountJid)
      }
      this.ownBundle = null
      if (this.ctx) this.notifyKeysetChanged(this.ctx.account.jid)
      this.peerKeys.clear()
      this.everSupported.clear()
      this.clearKeysetSessionState()
    })
  }

  // ---------------------------------------------------------------------------
  // Identity & key management
  // ---------------------------------------------------------------------------

  async ensureIdentity(): Promise<IdentityInfo> {
    const ctx = this.requireCtx()

    // Probe PEP BEFORE touching key material: a server without PEP
    // (XEP-0163) can never host the published key, and generating first
    // would leave an orphan private key parked in the OS keychain /
    // IndexedDB (issue #414).
    await this.probePepSupport()

    let bundle: KeyBundle
    try {
      bundle = await this.ensureKeyMaterial(ctx.account.jid)
    } catch (err) {
      throw this.toPluginError('ensureIdentity', err)
    }
    this.ownBundle = bundle
    if (this.ctx) this.notifyKeysetChanged(this.ctx.account.jid)
    // A usable identity is established — clear any prior recovery flag so a
    // successful restore/import/replace lifts the host's recovery routing.
    this._keyRecoveryReason = null

    await this.publishOwnIdentity(bundle)
    return { fingerprint: bundle.fingerprint }
  }

  /**
   * Compare what the server publishes for our account with our own key, and
   * publish our public key unless another key conflicts. The publication is
   * best effort: a failure is logged, and the next reconnect tries again
   * (see {@link onReconnected}).
   */
  private async publishOwnIdentity(
    bundle: KeyBundle,
    // Every write below, the publication's healing retries included, stops
    // once a change of our key outdates this work; that change publishes
    // what it needs. An own-key operation that publishes its own key passes
    // the check that it is still current instead.
    current: OwnKeyFreshness = this.ownKeyFreshness(bundle),
  ): Promise<void> {
    const ctx = this.requireCtx()
    const verdict = await this.checkOwnPublishedKeyConsistency(bundle, current)
    if (verdict === 'outdated') return
    if (verdict === 'conflict') {
      ctx.logger.warn(
        `${this.pluginName()}: own key conflict detected (${this._ownKeyConflict?.kind}); ` +
          `encryption blocked until resolved`,
      )
      return
    }

    try {
      await this.publishOwnPublicKeyData(bundle, current)
      await this.publishOwnPublicKeyMetadata(bundle, [], current)
    } catch (err) {
      if (err instanceof OutdatedOwnKeyWork) return
      ctx.logger.warn(
        `${this.pluginName()}: public key publish failed: ${formatError(err)}`,
      )
    }
  }

  /**
   * Rotate the encryption subkey, keeping the primary cert (and therefore
   * the fingerprint peers verified) stable.
   *
   * Pass `backupPassphrase` to re-wrap the XEP-0373 §5 secret-key backup
   * with it in the same operation, so the server copy does not stay pinned
   * to the pre-rotation material. That step is NOT best-effort: if it fails
   * this throws an `E2EEPluginError` with code `backup-publish-failed`,
   * after the rotation itself has already committed. Callers must surface
   * that to the user, whose freshly generated passphrase now protects
   * nothing on the server.
   */
  async rotateEncryptionKey(backupPassphrase?: string): Promise<IdentityInfo> {
    const ctx = this.requireCtx()
    if (!this.ownBundle) {
      throw new E2EEPluginError(
        'permanent',
        'no-identity',
        `${this.pluginName()}: cannot rotate before ensureIdentity has completed`,
      )
    }
    const previousFingerprint = this.ownBundle.fingerprint
    return this.ownKeyOperation(async () => {
      let bundle: KeyBundle
      try {
        bundle = await this.rotateKeyMaterial(ctx.account.jid)
      } catch (err) {
        throw this.toPluginError('rotateEncryptionKey', err)
      }

      if (!fingerprintsEqual(bundle.fingerprint, previousFingerprint)) {
        throw new Error(
          `${this.pluginName()}: rotation produced new fingerprint ${bundle.fingerprint} (expected stable ${previousFingerprint})`,
        )
      }
      this.ownBundle = bundle
      if (this.ctx) this.notifyKeysetChanged(this.ctx.account.jid)

      try {
        await this.publishOwnPublicKeyData(bundle)
        await this.publishOwnPublicKeyMetadata(bundle)
      } catch (err) {
        ctx.logger.warn(
          `${this.pluginName()}: rotated key publish failed: ${formatError(err)}`,
        )
      }

      // The two publishes above and the one below look alike but are not.
      // `ensureIdentity` and `onReconnected` re-publish the public key on every
      // connection, so a failure there self-heals and a warning is the honest
      // response.
      //
      // Nothing ever retries the backup. The caller only supplies a passphrase
      // when re-publishing the backup IS the operation — the user has just been
      // shown that passphrase and told to write it down — and the passphrase
      // stops existing the moment the dialog closes. Reporting success here
      // sends the user away guarding a backup that was never published.
      if (backupPassphrase !== undefined) {
        try {
          await this.backupSecretKey(backupPassphrase)
        } catch (err) {
          ctx.logger.error(
            `${this.pluginName()}: rotated backup publish failed: ${formatError(err)}`,
          )
          // Reuse the boundary classification so a network blip stays
          // transient and the app's retry semantics are unchanged, but pin the
          // code: the rotation above is committed, and the app has to be able
          // to say so instead of reporting a rotation that never happened.
          const classified = this.toPluginError('rotateEncryptionKey', err)
          throw new E2EEPluginError(
            classified.kind,
            'backup-publish-failed',
            `${this.pluginName()}: key rotated, but publishing the new backup failed: ${formatError(err)}`,
            err,
          )
        }
      }

      return { fingerprint: bundle.fingerprint }
    })
  }

  /**
   * Explicit, user-driven invalidation + replacement of the published
   * OpenPGP identity. The third option of the IdentityChoiceDialog —
   * for users who cannot recover the matching private key (no backup,
   * no file) and accept that:
   *   - peers must re-pin (key change alert on their side);
   *   - past messages encrypted to the retired key are unrecoverable
   *     from this device.
   *
   * Distinct from {@link rotateEncryptionKey} (rotates the encryption
   * subkey within the same primary cert — keeps the published identity
   * stable) and from {@link restoreSecretKey} / {@link importKeyFromFile}
   * (imports a key whose fingerprint already matches the published one).
   *
   * Steps:
   *   1. Enumerate every published fingerprint via the lightweight PEP
   *      probe so we retract historical data nodes too, not just the
   *      one this device happens to know about.
   *   2. Retract metadata + each data node. Best-effort — a retract
   *      failure must not block step 4 because the new publication
   *      overwrites the metadata regardless.
   *   3. Clear local key material so the regenerate branch fires.
   *   4. Generate a fresh keypair. The {@link _allowSilentRegenerate}
   *      flag bypasses the web subclass's safety guard (which exists
   *      to catch ACCIDENTAL forks; this is an authorised replacement).
   *   5. Publish the new public key (data, then metadata, mirroring
   *      {@link ensureIdentity}'s ordering).
   *   6. Clear the own-key-conflict banner: server and local are now
   *      back in sync.
   */
  async retireAndGenerateIdentity(): Promise<IdentityInfo> {
    const ctx = this.requireCtx()
    // A restore, import or keychain retry under way decides which key is ours first.
    if (this.runningOwnKeyOperations) throw new E2EEPluginError('transient', 'identity-change-pending', 'An identity change is already in progress')
    const identity = await this.ownKeyOperation(async () => {
      let publishedFingerprints: string[] = []
      try {
        publishedFingerprints = await probeRemotePublishedFingerprints(
          this.requireCtx().xmpp.queryPEP,
          ctx.account.jid,
        )
      } catch (err) {
        ctx.logger.debug(
          `${this.pluginName()}: enumerate published fingerprints during retire failed: ${formatError(err)}`,
        )
      }

      await ctx.xmpp
        .retractPEP(PUBLIC_KEYS_METADATA_NODE, CURRENT_ITEM_ID)
        .catch((err) => {
          ctx.logger.debug(
            `${this.pluginName()}: retract metadata during retire failed: ${formatError(err)}`,
          )
        })
      for (const fp of publishedFingerprints) {
        await this.retractPublicKeyDataNode(fp)
      }

      await this.forgetAccount(ctx.account.jid).catch(() => {})
      this.ownBundle = null
      if (this.ctx) this.notifyKeysetChanged(this.ctx.account.jid)

      this._allowSilentRegenerate = true
      let bundle: KeyBundle
      try {
        bundle = await this.ensureKeyMaterial(ctx.account.jid)
      } finally {
        this._allowSilentRegenerate = false
      }
      this.ownBundle = bundle
      if (this.ctx) this.notifyKeysetChanged(this.ctx.account.jid)

      try {
        await this.publishOwnPublicKeyData(bundle)
        // The retired identity's fingerprints must leave the list — we just
        // retracted their data nodes and forgot their secret material.
        await this.publishOwnPublicKeyMetadata(bundle, publishedFingerprints)
      } catch (err) {
        ctx.logger.warn(
          `${this.pluginName()}: retire publish failed: ${formatError(err)}`,
        )
      }

      this.setOwnKeyConflict(null)

      // The replacement identity is usable now; the retired [E] subkey is kept
      // locally so history stays decryptable. Re-run deferred decrypts so any
      // still-stashed messages are recovered immediately.
      ctx.notifyKeyUnlocked?.()

      return { fingerprint: bundle.fingerprint }
    })
    this.reverifyTrustStateAfterKeyChange()
    return identity
  }

  /**
   * Shared "silent-fork" safety guard, called by both subclasses' key-
   * generation paths before they create new key material. Refuses
   * generation when the server already holds OpenPGP identity material
   * for this account — either a published public key OR a secret-key
   * backup. The bug this prevents: a fresh device that silently
   * generates a key, publishes its fingerprint to PEP, and overwrites
   * the metadata peers had pinned, leaving any sibling device that
   * still holds the matching private key (or any peer whose pinning
   * has not refreshed) unable to deliver / decrypt.
   *
   * Bypassable via the {@link _allowSilentRegenerate} flag, which
   * {@link retireAndGenerateIdentity} sets during its
   * user-authorised replacement (it retracted the published identity
   * itself; propagation timing would otherwise re-trip the guard).
   */
  protected async assertSilentGenerationAllowed(accountJid: string): Promise<void> {
    if (this._allowSilentRegenerate) return
    let identityState
    try {
      identityState = await probeRemoteIdentityState(
        this.requireCtx().xmpp.queryPEP,
        accountJid,
      )
    } catch (err) {
      if (err instanceof SecretKeyBackupProbeError) {
        throw new E2EEPluginError(
          'transient',
          'identity-probe-failed',
          `${this.pluginName()}: could not probe server for existing identity before key generation: ${err.message}`,
          err,
        )
      }
      throw err
    }
    if (identityState.hasServerIdentity) {
      const reason =
        identityState.publishedFingerprints.length > 0
          ? `public key advertised (${identityState.publishedFingerprints[0]})`
          : 'backup present'
      throw new E2EEPluginError(
        'permanent',
        'needs-identity-decision',
        `${this.pluginName()}: server already holds an OpenPGP identity for ${accountJid} (${reason}). ` +
          `Silent generation would fork this identity. The user must import the matching private key ` +
          `(from the server backup or a file) or explicitly retire the published identity.`,
      )
    }
  }

  /**
   * Run a caller's flow of several own-key steps as one change of our own
   * key, from its first step to its last, so that no reconnect overlapping
   * any part of it checks or publishes our key. The delete-key flow
   * withdraws our key from the server, then its backup, then erases it and
   * unregisters this plugin: a reconnect between the withdrawal and the
   * erasure would otherwise publish a key nobody can decrypt with. Steps
   * that are own-key operations themselves nest inside it.
   */
  async runOwnKeyChange<T>(flow: () => Promise<T>): Promise<T> {
    return this.ownKeyOperation(flow)
  }

  async retractPublicKeys(): Promise<void> {
    const ctx = this.requireCtx()
    const fingerprint = this.ownBundle?.fingerprint
    await ctx.xmpp
      .retractPEP(PUBLIC_KEYS_METADATA_NODE, CURRENT_ITEM_ID)
      .catch((err) => {
        ctx.logger.debug(
          `${this.pluginName()}: retract metadata failed: ${formatError(err)}`,
        )
      })
    if (fingerprint) {
      await this.retractPublicKeyDataNode(fingerprint)
    }
  }

  async retractSecretKeyBackup(): Promise<void> {
    const ctx = this.requireCtx()
    await ctx.xmpp.retractPEP(SECRET_KEY_NODE, CURRENT_ITEM_ID).catch((err) => {
      ctx.logger.debug(
        `${this.pluginName()}: retract secret-key backup failed: ${formatError(err)}`,
      )
    })
    clearBackedUpFingerprint(ctx.account.jid)
  }

  // ---------------------------------------------------------------------------
  // XEP-0373 §5 Secret Key Synchronization
  // ---------------------------------------------------------------------------

  async backupSecretKey(passphrase: string): Promise<void> {
    const ctx = this.requireCtx()
    if (!this.ownBundle) {
      throw new E2EEPluginError(
        'permanent',
        'no-identity',
        `${this.pluginName()}: no identity to back up — call ensureIdentity first`,
      )
    }
    let armoredMessage: string
    try {
      armoredMessage = await this.backupEncrypt(ctx.account.jid, passphrase)
    } catch (err) {
      throw this.toPluginError('backupSecretKey', err)
    }
    const payload: XMLElementData = {
      name: 'secretkey',
      attrs: { xmlns: OX_NAMESPACE },
      children: [base64EncodeOpenPgpBlock(armoredMessage)],
    }
    await ctx.xmpp.publishPEP(
      SECRET_KEY_NODE,
      { id: CURRENT_ITEM_ID, payload },
      { accessModel: 'whitelist', maxItems: 1, persistItems: true },
    )
    writeBackedUpFingerprint(ctx.account.jid, this.ownBundle.fingerprint)
    // The published file is the one this device now vouches for (FLM-411).
    if (this.ctx === ctx) await this.recordBackupIdentity(ctx.account.jid, armoredMessage, this.ownBundle, 'publish')
  }

  /** Hash of the backup file the last inspection or check read; ownership evidence is bound to it. */
  private lastBackupHash: string | null = null
  /** A file a code check opened and found not to hold the key with this primary fingerprint, by account and hash. */
  private otherKeyCheck: { jid: string; hash: string; fingerprint: string } | null = null

  /**
   * Record the identity of the backup file this device has just proven, from
   * the exact bytes the server holds. Never throws: a record that cannot be
   * made leaves the backup unconfirmed, which is the honest answer.
   */
  private async recordBackupIdentity(
    accountJid: string,
    armoredBackup: string,
    bundle: KeyBundle,
    confirmedBy: BackupConfirmedBy,
  ): Promise<void> {
    this.otherKeyCheck = null // a proven file of this key supersedes any earlier other-key check
    try {
      const [packetsSha256, fingerprints] = await Promise.all([
        this.backupPacketsHash(armoredBackup),
        this.componentFingerprints(bundle),
      ])
      if (this.ctx?.account.jid !== accountJid) return
      if (!writeBackupIdentity(accountJid, {
        version: 1,
        packetsSha256,
        fingerprints,
        confirmedBy,
        confirmedAt: new Date(this.now()).toISOString(),
      })) throw new Error('the record could not be stored')
    } catch (err) {
      this.ctx?.logger.debug(`${this.pluginName()}: could not record the backup identity: ${formatError(err)}`)
      // The older claim must not stand in for the missing record: the next read would adopt
      // whatever file the server then holds. Dropping it leaves the backup unconfirmed.
      if (this.ctx?.account.jid === accountJid) clearBackedUpFingerprint(accountJid)
    }
  }

  /** SHA-256 of the decoded backup packets, so armor line wrapping never changes it. */
  private async backupPacketsHash(armoredBackup: string): Promise<string> {
    const raw = dearmorOpenPgpBlock(armoredBackup)
    if (!raw) throw new Error('Expected an ASCII-armored OpenPGP block')
    return sha256Hex(raw)
  }

  /**
   * Sorted primary and subkey fingerprints of a key bundle. The backend's own list covers retired
   * subkeys that `publicArmored` omits; without it the public certificate's subkeys are read.
   */
  private async componentFingerprints(bundle: KeyBundle): Promise<string[]> {
    if (bundle.componentFingerprints?.length) return normalizeBackupFingerprints(bundle.componentFingerprints)
    const cert = await this.validateCert(bundle.publicArmored)
    return normalizeBackupFingerprints([cert.fingerprint, ...cert.subkeyFingerprints])
  }

  /**
   * What a Settings read can say about the server backup, from the one file it
   * downloads: no passphrase and no further server request. Compares the hash
   * of that file with the identity this device recorded (FLM-411).
   *
   * A device that only holds the older fingerprint marker for this very key
   * records the current backup here, the first time it is read, so nobody has
   * to enter a code; a replacement made before that read stays undetected.
   * A failed read, hash or key read is `unknown`, never confirmed.
   */
  async inspectSecretKeyBackup(): Promise<BackupStatus> {
    const ctx = this.ctx
    if (!ctx) return 'unknown'
    let armored: string | null
    try {
      armored = await this.fetchSecretKeyBackup()
    } catch (err) {
      ctx.logger.debug(`${this.pluginName()}: secret-key backup inspection inconclusive: ${formatError(err)}`)
      return 'unknown'
    }
    this.lastBackupHash = null
    if (armored === null) return this.ctx === ctx ? 'absent' : 'unknown'
    const jid = ctx.account.jid
    const bundle = this.ownBundle
    let serverHash: string | null = null
    let own: string[] | null = null
    try {
      serverHash = await this.backupPacketsHash(armored)
      if (bundle) own = await this.componentFingerprints(bundle)
    } catch (err) {
      ctx.logger.debug(`${this.pluginName()}: backup identity could not be read: ${formatError(err)}`)
    }
    if (this.ctx !== ctx || this.ownBundle !== bundle) return 'unknown'
    this.lastBackupHash = serverHash
    let record = readBackupIdentity(jid)
    if (!record && serverHash && own && bundle) {
      const marker = readBackedUpFingerprint(jid)
      if (marker && fingerprintsEqual(marker, bundle.fingerprint)) {
        const adopted: BackupIdentityRecord = { version: 1, packetsSha256: serverHash, fingerprints: own, confirmedBy: 'adopted', confirmedAt: new Date(this.now()).toISOString() }
        // Without a stored record every later read would adopt whatever file the server holds.
        if (!writeBackupIdentity(jid, adopted)) return 'unconfirmed'
        record = adopted
      }
    }
    return backupIdentityStatus({ record, serverHash, ownFingerprints: own })
  }

  /**
   * Whether the backup file the last inspection or check read is known to hold another key than this
   * device's: a code check opened that very file and found another key, or the record of that very file
   * names another primary (as after a file install of another key). Settings keeps the older policy for
   * it: the foreign warning, and a rotation that leaves that backup alone. The evidence is bound to the
   * file's hash, so a later, different file never inherits it. Reads local state only.
   */
  backupHoldsOtherKey(): boolean {
    const jid = this.ctx?.account.jid
    const bundle = this.ownBundle
    const hash = this.lastBackupHash
    if (!jid || !bundle || !hash) return false
    const check = this.otherKeyCheck
    if (check?.jid === jid && check.hash === hash && fingerprintsEqual(check.fingerprint, bundle.fingerprint)) return true
    const record = readBackupIdentity(jid)
    if (!record || record.packetsSha256 !== hash) return false
    return !record.fingerprints.some((f) => fingerprintsEqual(f, bundle.fingerprint))
  }

  /**
   * Confirm the server backup with its code, in memory only. Nothing is
   * installed, published or changed: a wrong code throws and leaves the record
   * as it was. When the backup opens and holds this device's key, its identity
   * is recorded; when it holds another key, nothing is recorded and the result
   * says so.
   */
  async checkBackupWithCode(passphrase: string): Promise<{ outcome: 'confirmed' | 'other-key'; status: BackupStatus }> {
    const ctx = this.requireCtx()
    const bundle = this.ownBundle
    if (!bundle) {
      throw new E2EEPluginError('permanent', 'no-identity', `${this.pluginName()}: no identity to check against the backup`)
    }
    const armored = await this.fetchSecretKeyBackup()
    if (!armored) {
      throw new E2EEPluginError('permanent', 'no-backup', `${this.pluginName()}: no secret-key backup found on server`)
    }
    const { bundles } = await this.backupImportAllWithLegacyFallback(ctx.account.jid, armored, passphrase, 'checkBackupWithCode', false)
    if (this.ctx !== ctx || this.ownBundle !== bundle) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup check account changed')
    const held = bundles.find((b) => fingerprintsEqual(b.fingerprint, bundle.fingerprint))
    if (!held) {
      this.lastBackupHash = await this.backupPacketsHash(armored).catch(() => null)
      this.otherKeyCheck = this.lastBackupHash ? { jid: ctx.account.jid, hash: this.lastBackupHash, fingerprint: bundle.fingerprint } : null
      return { outcome: 'other-key', status: 'unconfirmed' }
    }
    this.otherKeyCheck = null
    await this.recordBackupIdentity(ctx.account.jid, armored, held, 'check')
    // The status of the file just opened, from the record and this key: no further download.
    const record = readBackupIdentity(ctx.account.jid)
    const serverHash = await this.backupPacketsHash(armored).catch(() => null)
    this.lastBackupHash = serverHash
    const status = record
      ? backupIdentityStatus({ record, serverHash, ownFingerprints: await this.componentFingerprints(bundle).catch(() => null) })
      : 'unknown'
    return { outcome: 'confirmed', status }
  }

  /**
   * Query our own XEP-0373 §5 secret-key node.
   *
   * Returns the armored backup when one exists. Returns `null` ONLY when the
   * server has confirmed there is none: an `item-not-found` IQ error, or a
   * node that resolved but carried no `<secretkey>` item.
   *
   * Every other failure THROWS — timeout, transport down, permission, or an
   * item we found but could not decode. Collapsing those to "no backup" is
   * what let callers overwrite a real backup and told restoring users their
   * backup did not exist. Callers that want a non-throwing answer should use
   * {@link probeSecretKeyBackup}.
   */
  async fetchSecretKeyBackup(): Promise<string | null> {
    const ctx = this.requireCtx()
    let items: Awaited<ReturnType<typeof ctx.xmpp.queryPEP>>
    try {
      items = await ctx.xmpp.queryPEP(ctx.account.jid, SECRET_KEY_NODE, 1)
    } catch (err) {
      if (isItemNotFoundError(err)) return null
      throw this.toPluginError('fetchSecretKeyBackup', err)
    }
    for (const item of items) {
      let armored: string | null
      try {
        armored = parseSecretKeyBackupItem(item.payload)
      } catch (err) {
        // We DID find a `<secretkey>` item — there is something on the
        // server, we just cannot decode it. Reporting absence here would
        // let a caller overwrite that something with a fresh key.
        throw this.toPluginError('fetchSecretKeyBackup', err)
      }
      if (armored) return armored
    }
    return null
  }

  /**
   * Non-throwing three-state answer to "is there a backup on the server?".
   *
   * `unknown` is not a failure to be retried silently — it is information the
   * UI must act on. Every consumer treats it as "a backup might exist",
   * because in each case the dangerous action is the one that assumes
   * absence: overwriting the node, rotating without re-publishing, hiding
   * the delete-the-backup option, or offering to generate a fresh key.
   */
  async probeSecretKeyBackup(): Promise<BackupProbeResult> {
    try {
      return (await this.fetchSecretKeyBackup()) === null ? 'absent' : 'present'
    } catch (err) {
      this.ctx?.logger.debug(
        `${this.pluginName()}: secret-key backup probe inconclusive: ${formatError(err)}`,
      )
      return 'unknown'
    }
  }

  async restoreSecretKey(passphrase: string, recovery?: BackupRecoveryMode): Promise<RestoreResult> {
    const ctx = this.requireCtx()
    this.assertRecoveryAccount(recovery)
    const armoredMessage = await this.fetchSecretKeyBackup().catch(BackupNotOpenedError.rethrow)
    if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
    if (!armoredMessage) {
      throw new E2EEPluginError(
        'permanent',
        'no-backup',
        `${this.pluginName()}: no secret-key backup found on server`,
      )
    }

    const { bundles, workingPassphrase, usedLegacyPassphrase } =
      await this.backupImportAllWithLegacyFallback(
        ctx.account.jid,
        armoredMessage,
        passphrase,
        'restoreSecretKey',
      ).catch(BackupNotOpenedError.rethrow)

    if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
    const selection = await this.selectKeyFromBackup(bundles)
    if (!selection) {
      throw new E2EEPluginError(
        'permanent',
        'no-backup',
        `${this.pluginName()}: backup contained no usable keys`,
      )
    }

    if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
    this.assertRecoveryAccount(recovery)
    if (!selection.needsPicker && !recovery) {
      const info = await this.doInstallKey(
        armoredMessage,
        workingPassphrase,
        selection.selected.fingerprint,
        { fromServer: true },
      )
      if (usedLegacyPassphrase) {
        await this.healLegacyBackupEncoding(passphrase)
      }
      return info
    }

    return {
      needsPicker: true,
      ...(recovery ? { recommendedFingerprint: selection.selected.fingerprint } : {}),
      candidates: bundles,
      backupContext: { message: armoredMessage, passphrase: workingPassphrase,
        ...(workingPassphrase !== passphrase ? { typedPassphrase: passphrase } : {}) },
    }
  }

  /**
   * Decrypt-probe a backup with the passphrase exactly as the user
   * entered it, falling back to the pre-0.17.2 normalized form (#1021).
   *
   * Fluux ≤0.17.1 encrypted backups with `legacyNormalizeBackupPassphrase`
   * applied, so the code the user wrote down does not open them verbatim.
   * The fallback keeps those backups restorable; the caller learns which
   * form worked via `usedLegacyPassphrase` so it can heal the server copy.
   * When both forms fail, the ORIGINAL (verbatim-attempt) error surfaces —
   * that is the failure the user can act on.
   */
  private async backupImportAllWithLegacyFallback(
    accountJid: string,
    armoredMessage: string,
    passphrase: string,
    op: string,
    stageForInstall = true,
  ): Promise<{ bundles: KeyBundle[]; workingPassphrase: string; usedLegacyPassphrase: boolean }> {
    try {
      const bundles = await this.backupImportAll(accountJid, armoredMessage, passphrase, stageForInstall)
      return { bundles, workingPassphrase: passphrase, usedLegacyPassphrase: false }
    } catch (originalErr) {
      const legacy = legacyNormalizeBackupPassphrase(passphrase)
      if (legacy === prepareBackupPassphrase(passphrase)) {
        // Normalization wouldn't change the bytes — nothing to retry.
        throw this.toPluginError(op, originalErr)
      }
      try {
        const bundles = await this.backupImportAll(accountJid, armoredMessage, legacy, stageForInstall)
        this.requireCtx().logger.info(
          `${this.pluginName()}: backup opened with the legacy-normalized passphrase — pre-0.17.2 encoding detected`,
        )
        return { bundles, workingPassphrase: legacy, usedLegacyPassphrase: true }
      } catch {
        throw this.toPluginError(op, originalErr)
      }
    }
  }

  /**
   * Re-publish the secret-key backup encrypted to the passphrase exactly
   * as the user knows it. Called once, right after a legacy-encoded backup
   * (pre-0.17.2 normalization, #1021) was successfully restored — from then
   * on the displayed code opens the server copy in every XEP-0373 client.
   *
   * Best-effort by design: the restore already succeeded, so a failed
   * re-publish only means the server copy keeps the legacy encoding until
   * the next explicit backup.
   *
   * Note (web): the freshly installed local key is wrapped with the legacy
   * form for this session. The next unlock with the displayed code recovers
   * from the healed backup and re-wraps it verbatim — self-converging.
   */
  private async healLegacyBackupEncoding(passphrase: string): Promise<void> {
    const ctx = this.requireCtx()
    try {
      await this.backupSecretKey(passphrase)
      ctx.logger.info(
        `${this.pluginName()}: re-published the secret-key backup under the verbatim passphrase (#1021 heal)`,
      )
    } catch (err) {
      ctx.logger.warn(
        `${this.pluginName()}: could not re-publish the healed backup: ${formatError(err)}`,
      )
    }
  }

  async importKeyFromFile(armoredMessage: string, passphrase: string, recovery?: BackupRecoveryMode): Promise<RestoreResult> {
    const ctx = this.requireCtx()
    this.assertRecoveryAccount(recovery)

    // Files exported by Fluux ≤0.17.1 are encrypted with the legacy
    // normalized passphrase (#1021) — same fallback as the server restore.
    // No heal here: there is no server copy to fix, and the file on disk
    // is the user's artifact.
    const { bundles, workingPassphrase } = await this.backupImportAllWithLegacyFallback(
      ctx.account.jid,
      armoredMessage,
      passphrase,
      'importKeyFromFile',
    )

    if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
    const selection = await this.selectKeyFromBackup(bundles)
    if (!selection) {
      throw new E2EEPluginError(
        'permanent',
        'malformed-data',
        `${this.pluginName()}: imported file contained no usable keys`,
      )
    }

    if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
    this.assertRecoveryAccount(recovery)
    if (!selection.needsPicker && !recovery) {
      return this.doInstallKey(armoredMessage, workingPassphrase, selection.selected.fingerprint, { typedPassphrase: passphrase })
    }

    return {
      needsPicker: true,
      ...(recovery ? { recommendedFingerprint: selection.selected.fingerprint } : {}),
      candidates: bundles,
      backupContext: { message: armoredMessage, passphrase: workingPassphrase,
        ...(workingPassphrase !== passphrase ? { typedPassphrase: passphrase } : {}) },
    }
  }

  async installSelectedKey(
    backupMessage: string,
    passphrase: string,
    fingerprint: string,
    options?: KeyInstallOptions,
  ): Promise<IdentityInfo> {
    const recovery = options?.accountJid !== undefined ? { accountJid: options.accountJid } : undefined
    return this.doInstallKey(backupMessage, passphrase, fingerprint, { recovery, typedPassphrase: options?.typedPassphrase })
  }

  protected async selectKeyFromBackup(
    bundles: KeyBundle[],
  ): Promise<{ selected: KeyBundle; needsPicker: boolean } | null> {
    if (bundles.length === 0) return null
    if (bundles.length === 1) return { selected: bundles[0], needsPicker: false }

    const ctx = this.requireCtx()
    try {
      const items = await ctx.xmpp.queryPEP(ctx.account.jid, PUBLIC_KEYS_METADATA_NODE, 1)
      const advertised = parseAdvertisedFingerprints(items)
      const match = bundles.find((b) =>
        advertised.some((fp) => fingerprintsEqual(fp, b.fingerprint)),
      )
      if (match) return { selected: match, needsPicker: false }
    } catch {
      // Metadata unavailable — fall through to date heuristic
    }

    const sorted = [...bundles].sort((a, b) => {
      const da = a.createdAt ? new Date(a.createdAt).getTime() : 0
      const db = b.createdAt ? new Date(b.createdAt).getTime() : 0
      return db - da
    })
    return { selected: sorted[0], needsPicker: true }
  }

  private assertRecoveryAccount(recovery?: BackupRecoveryMode): void {
    if (recovery && recovery.accountJid !== this.requireCtx().account.jid) {
      throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
    }
  }

  private async doInstallKey(
    backupMessage: string,
    passphrase: string,
    fingerprint: string,
    options: { recovery?: BackupRecoveryMode; fromServer?: boolean; typedPassphrase?: string } = {},
  ): Promise<IdentityInfo> {
    const { recovery, fromServer = false, typedPassphrase = passphrase } = options
    const ctx = this.requireCtx()
    this.assertRecoveryAccount(recovery)
    if (this.runningOwnKeyOperations) throw new E2EEPluginError('transient', 'identity-change-pending', 'An identity change is already in progress')
    const previousFingerprint = this.ownBundle?.fingerprint
    const identity = await this.ownKeyOperation(async () => {
      let bundle: KeyBundle
      try {
        bundle = await this.backupImportSelected(
          ctx.account.jid,
          backupMessage,
          passphrase,
          fingerprint,
          recovery,
        )
      } catch (err) {
        throw this.toPluginError('installKey', err)
      }
      if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
      this.ownBundle = bundle
      this._keyRecoveryReason = null
      if (this.ctx) this.notifyKeysetChanged(this.ctx.account.jid)

      // Direct server restores already read their source. File and generic
      // picker installs must check the server, without publishing a backup.
      // An export re-encrypts the key, so different packet bytes need a
      // read-only decryption/fingerprint check, not an assumption of mismatch.
      let backedUp = fromServer
      // The file the server holds, whenever this install proves it: it, never the imported file, is what is recorded.
      let provenServerBackup: string | null = fromServer ? backupMessage : null
      // The server file's own copy of the key: a newer imported key can share its primary yet hold other subkeys.
      let provenServerKey: KeyBundle = bundle
      if (!fromServer) {
        try {
          const serverBackup = await this.fetchSecretKeyBackup()
          if (serverBackup) {
            backedUp = openPgpBlocksEqual(serverBackup, backupMessage)
            if (!backedUp) {
              const inspect = (code: string) => this.backupImportAllWithLegacyFallback(
                ctx.account.jid, serverBackup, code, 'confirmInstalledKeyBackup', false,
              )
              const bundles = await inspect(passphrase).then(result => result.bundles).catch(error => {
                // The working form already exhausted the legacy candidate.
                // Try the distinct typed code once, without repeating it.
                if (typedPassphrase === passphrase) throw error
                return this.backupImportAll(ctx.account.jid, serverBackup, typedPassphrase, false)
              })
              const matched = bundles.find(key => fingerprintsEqual(key.fingerprint, bundle.fingerprint))
              backedUp = matched !== undefined
              if (matched) provenServerKey = matched
            }
            if (backedUp) provenServerBackup = serverBackup
          }
        } catch (err) {
          // A missing code, failed read or unreadable backup cannot prove a new
          // marker. The local install succeeded; retain prior confirmed state.
          ctx.logger.debug(`${this.pluginName()}: could not confirm installed key's server backup: ${formatError(err)}`)
        }
      }
      if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
      if (backedUp) {
        writeBackedUpFingerprint(ctx.account.jid, bundle.fingerprint)
        if (provenServerBackup) await this.recordBackupIdentity(ctx.account.jid, provenServerBackup, provenServerKey, fromServer ? 'restore' : 'install')
      }

      const current = () => this.ctx === ctx && this.ownBundle === bundle
      try {
        await this.publishOwnPublicKeyData(bundle, current)
        if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
        // The key we just replaced is no longer ours to decrypt with, so it must
        // not stay advertised — but any SIBLING device's entry has to survive.
        await this.publishOwnPublicKeyMetadata(
          bundle,
          previousFingerprint ? [previousFingerprint] : [],
          current,
        )
        if (this.ctx !== ctx) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
        if (previousFingerprint) {
          await this.retractStalePublicKeyDataNode(previousFingerprint, bundle.fingerprint)
        }
      } catch (err) {
        ctx.logger.warn(
          `${this.pluginName()}: public key publish after install failed: ${formatError(err)}`,
        )
      }

      // The key just became usable (restore / file import / picker). Tell the
      // host so it re-runs deferred decrypts immediately — otherwise messages
      // stashed while the key was absent stay "could not be decrypted" until an
      // unrelated trigger (reconnect, app restart) re-registers the plugin.
      if (!current()) throw new E2EEPluginError('permanent', 'recovery-account-changed', 'Backup restore account changed')
      ctx.notifyKeyUnlocked?.()

      return { fingerprint: bundle.fingerprint }
    })
    // Subscription activation fetches verified peers. Start it after the key
    // operation ends so its own freshness guard accepts the restored identity.
    this.reverifyTrustStateAfterKeyChange()
    return identity
  }

  async resolveOwnKeyConflict_overwriteServer(): Promise<void> {
    const bundle = this.ownBundle
    if (!bundle) {
      throw new E2EEPluginError(
        'permanent',
        'no-identity',
        `${this.pluginName()}: cannot overwrite server before ensureIdentity has completed`,
      )
    }
    return this.ownKeyOperation(async () => {
      await this.publishOwnPublicKeyData(bundle)
      await this.publishOwnPublicKeyMetadata(bundle)
      this.setOwnKeyConflict(null)
    })
  }

  async resolveOwnKeyConflict_importFromServer(passphrase: string): Promise<IdentityInfo> {
    const result = await this.restoreSecretKey(passphrase)
    if ('needsPicker' in result) {
      // Conflict resolution always picks the newest key — no picker UI.
      const sorted = [...result.candidates].sort((a, b) => {
        const da = a.createdAt ? new Date(a.createdAt).getTime() : 0
        const db = b.createdAt ? new Date(b.createdAt).getTime() : 0
        return db - da
      })
      const info = await this.doInstallKey(
        result.backupContext.message,
        result.backupContext.passphrase,
        sorted[0].fingerprint,
        { fromServer: true },
      )
      this.setOwnKeyConflict(null)
      return info
    }
    this.setOwnKeyConflict(null)
    return result
  }

  // ---------------------------------------------------------------------------
  // Cross-device verification sync
  // ---------------------------------------------------------------------------

  /**
   * Bring the verified keys in line with what this account's other devices
   * published (see `verificationSync.ts`). The set node wins whenever it
   * exists. When it is absent, the older node is read, applied under the
   * same version rule, and the result is published to the set node; the set
   * node is then read again, in case another device migrated at the same
   * time, and its winner applied.
   */
  private async syncVerificationsFromServer(): Promise<void> {
    // Runs only while the subscriptions are active: not once shutdown began.
    if (!this._trustRecordsSyncUnsub || !this.ownBundle || !this.ctx || !this.trustStateAccepted()) return
    const ctx = this.ctx
    const ownPublicArmored = this.ownBundle.publicArmored
    const ownFingerprint = this.ownBundle.fingerprint
    const bundle = this.ownBundle
    const generation = this.ownKeyOperations
    const pending = this.trustRecords.publicationToken()
    const current = this.ownKeyFreshness(bundle)
    const decrypt = (ciphertext: string, senderKey: string) =>
      this.decryptWithOwnKey(ctx.account.jid, ciphertext, senderKey ? [senderKey] : [])
    try {
      const read = await fetchVerificationSets(ctx, decrypt, ctx.account.jid, ownPublicArmored, ownFingerprint)
      // A list read before a log out or a change of our key is not applied:
      // the records now belong to that change, or to the next account. The
      // next sync applies the list again.
      if (!current()) return
      if (read.kind === 'unreadable') {
        this.scheduleVerificationsRetry()
        return
      }
      // The list, or the server's word that there is none, says which keys
      // the account's devices hold.
      this.verificationsKnown()
      if (read.kind === 'snapshot') {
        this.trustRecords.adoptSets()
        this.applyVerificationSnapshot(read)
        // The publish may have reached PEP just before the process stopped.
        // Only a signed, current list covering every outstanding change can
        // stand in for its missing IQ result.
        if (pending && read.version === this.trustRecords.syncVersion() &&
            Object.entries(this.trustRecords.pendingPublications()).every(([peer, keys]) =>
              keys.every(fp =>
                !!read.sets[peer]?.includes(fp) === this.trustRecords.isVerified(peer, fp) &&
                !!read.refused?.[peer]?.includes(fp) === (this.trustRecords.decisionOf(peer, fp) === 'untrusted')))) {
          await this.trustRecords.acknowledgePublication(pending)
          if (!current()) return
        }
        // A key held on the account's devices that the list lacks, such as
        // one held when the list removed the contact's last verification, or
        // one another device's list replaced: publish it again.
        if (this.trustRecords.publicationToken() || this.listLacksHolds(read)) this.scheduleVerificationsPublish()
        return
      }
      // Once the set node was read or written here, the older node is never
      // read again: an older client may still publish a higher version there.
      const legacy = this.trustRecords.setsAdopted()
        ? null
        : await fetchLegacyVerifications(ctx, decrypt, ctx.account.jid, ownPublicArmored, ownFingerprint)
      if (!current()) return
      if (legacy) this.applyVerificationSnapshot(legacy)
      // Nothing verified anywhere, and the set node never used: nothing to
      // migrate, and the first verification publishes it. A set node used
      // before and now missing is published again, even empty, so the older
      // node never becomes the list other devices start from.
      if (
        !legacy &&
        !this.trustRecords.publicationToken() &&
        !this.trustRecords.setsAdopted() &&
        Object.keys(this.trustRecords.verifiedSets()).length === 0 &&
        !this.hasUnsharedHolds()
      ) {
        return
      }
      await this.publishVerificationSetsNow(ctx, current)
      const again = await fetchVerificationSets(ctx, decrypt, ctx.account.jid, ownPublicArmored, ownFingerprint)
      if (!current() || again.kind !== 'snapshot') return
      this.applyVerificationSnapshot(again)
      if (this.listLacksHolds(again)) this.scheduleVerificationsPublish()
    } catch {
      // Non-blocking — local records are always the source of truth.
      this.scheduleVerificationsRetry()
    } finally {
      // A repeated ensureIdentity may reload the same key while reading the
      // list or reserving a version. Retry with a fresh read, never the stale
      // result. Real key changes and logout have their own lifecycle.
      if (this.ctx === ctx && this.ownKeyOperations === generation && this.ownBundle !== bundle &&
          this.ownBundle?.fingerprint === ownFingerprint) {
        await this.syncVerificationsFromServer()
      }
    }
  }

  /** The account's verification list is known for this session: keys without a decision no longer wait for it. */
  private verificationsKnown(): void {
    this.clearVerificationsRetry()
    if (this._verificationsKnown) return
    this._verificationsKnown = true
    if (this._firstVerificationsRead?.settled) this.reportAllPeersChanged()
    // Changes made while the list was not read are published after it is
    // applied (see `publishVerificationSetsNow`).
    if (this._verifiedChangedBeforeAccepted && this.trustStateAccepted()) {
      this._verifiedChangedBeforeAccepted = false
      this.scheduleVerificationsPublish()
    }
  }

  /** Retry a missing first read or a local decision still awaiting publication. */
  private scheduleVerificationsRetry(): void {
    if (this._verificationsRetryTimeout !== null || !this._trustRecordsSyncUnsub) return
    if (this._verificationsKnown && !this.trustRecords.publicationToken()) return
    this._verificationsRetryTimeout = setTimeout(() => {
      this._verificationsRetryTimeout = null
      void this.syncVerificationsFromServer()
    }, VERIFICATIONS_READ_RETRY_MS)
  }

  private clearVerificationsRetry(): void {
    if (this._verificationsRetryTimeout === null) return
    clearTimeout(this._verificationsRetryTimeout)
    this._verificationsRetryTimeout = null
  }

  /** Every contact's keys may stand differently now. */
  private reportAllPeersChanged(): void {
    for (const peer of this.peerKeys.keys()) this.reportIdentitiesChanged(peer)
    this.emitTrustView(null)
  }

  /**
   * Apply a snapshot newer than every version applied or published here; an
   * older one is a replay and changes nothing. The keys it lists as held on
   * the account's devices are held here where this device has no decision
   * about them, before a contact verified for the first time keeps using the
   * keys it already used (see {@link approveUnrecordedActiveKeys}). A
   * snapshot of the version applied or published here, such as one another
   * device published at the same time, adds its held keys only: a hold only
   * stops messages.
   */
  private applyVerificationSnapshot(remote: VerificationSetsSnapshot): void {
    const local = this.trustRecords.syncVersion()
    if (remote.version < local) return
    const ownJid = this.ctx ? getBareJid(this.ctx.account.jid) : null
    const held = Object.fromEntries(Object.entries(parseKeyLists(remote.held ?? {})).filter(([peer]) => peer !== ownJid))
    const holdListed = () =>
      this.trustRecords.setDecisions(
        Object.entries(held).flatMap(([peer, fps]) =>
          fps
            .filter((fp) => this.trustRecords.decisionOf(peer, fp) === undefined)
            .map((fingerprint) => ({ peer, fingerprint, decision: 'held' as const })),
        ),
      )
    this._syncingFromRemoteCount++
    try {
      if (remote.version > local) {
        const verified = this.trustRecords.verifiedSets()
        const before = new Set(Object.keys(verified))
        const pending = this.trustRecords.pendingPublications()
        const refused = remote.refused ?? {}
        // Apply the whole decision set together, before approving other
        // active keys. A refusal supersedes a verification removal's usual
        // TOFU fallback. Never undo a local refusal or a pending decision.
        const changes = planVerifiedSetsUpdate(remote.sets, verified).filter(({ peer, fingerprint, decision }) =>
          this.trustRecords.decisionOf(peer, fingerprint) !== 'untrusted' &&
          !(decision === 'verified' && pending[peer]?.includes(fingerprint)) &&
          !refused[peer]?.includes(fingerprint),
        )
        for (const [peer, fingerprints] of Object.entries(refused)) {
          if (peer === ownJid) continue
          for (const fingerprint of fingerprints) {
            if (pending[peer]?.includes(fingerprint)) continue
            changes.push({ peer, fingerprint, decision: 'untrusted' })
          }
        }
        this.recordDecisions(changes)
        holdListed()
        for (const peer of Object.keys(remote.sets)) {
          if (!before.has(peer) && this.trustRecords.hasVerified(peer)) this.approveUnrecordedActiveKeys(peer)
        }
        this.trustRecords.setSyncVersion(remote.version)
      } else {
        holdListed()
      }
      // A key verified now needs no hold on any device.
      this.trustRecords.setAccountHolds(
        withoutVerified(unionKeyLists(this.trustRecords.accountHolds(), held), this.trustRecords.verifiedSets()),
      )
    } finally {
      this._syncingFromRemoteCount--
    }
  }

  private contactRefusals(): Record<string, string[]> {
    const refused = this.trustRecords.refusedKeys()
    if (this.ctx) delete refused[getBareJid(this.ctx.account.jid)]
    return refused
  }

  /** Older readers need a hold for each refused key too. */
  private ownHolds(): Record<string, string[]> {
    const ownJid = this.ctx ? getBareJid(this.ctx.account.jid) : null
    const blocked = unionKeyLists(this.trustRecords.heldKeys(), this.contactRefusals())
    return Object.fromEntries(Object.entries(blocked).filter(([peer]) => peer !== ownJid))
  }

  /** Whether `list` lacks a key held on the account's devices, as this device knows them. */
  private listLacksHolds(list: VerificationSetsSnapshot): boolean {
    // A previous client can preserve the hold but omit its reason.
    if (Object.entries(this.contactRefusals()).some(([peer, fps]) =>
      fps.some(fp => !list.refused?.[peer]?.includes(fp)),
    )) return true
    const listed = parseKeyLists(list.held ?? {})
    return Object.entries(this.accountHoldsToPublish(this.trustRecords.verifiedSets())).some(([peer, fps]) =>
      fps.some((fp) => !listed[peer]?.includes(fp)),
    )
  }

  /** Whether a key is held here that the account's other devices were not told of. */
  private hasUnsharedHolds(): boolean {
    const shared = this.trustRecords.accountHolds()
    return Object.entries(this.ownHolds()).some(([peer, fps]) => fps.some((fp) => !shared[peer]?.includes(fp)))
  }

  /**
   * The keys held on the account's devices to publish with `sets`: those
   * known here and those held here, without the keys `sets` verifies, which
   * no device needs to hold any more.
   */
  private accountHoldsToPublish(sets: Readonly<Record<string, readonly string[]>>): Record<string, string[]> {
    const ownJid = this.ctx ? getBareJid(this.ctx.account.jid) : null
    const held = withoutVerified(unionKeyLists(this.trustRecords.accountHolds(), this.ownHolds()), sets)
    return Object.fromEntries(Object.entries(held).filter(([peer]) => peer !== ownJid))
  }

  private scheduleVerificationsPublish(): void {
    if (this._publishVerificationTimeout !== null) {
      clearTimeout(this._publishVerificationTimeout)
    }
    // Not once shutdown began, as for the sync above.
    if (!this._trustRecordsSyncUnsub) return
    this._publishVerificationTimeout = setTimeout(() => {
      this._publishVerificationTimeout = null
      const ctx = this.ctx
      if (!this.ownBundle || !ctx || !this._trustRecordsSyncUnsub) return
      void this.publishVerificationSetsNow(ctx, this.ownKeyFreshness(this.ownBundle)).catch(() => {
        if (this.ctx === ctx && this.trustRecords.publicationToken()) this.scheduleVerificationsRetry()
      })
    }, 500)
  }

  /**
   * Publish the verified keys as they are now, under the next version.
   *
   * The version is reserved and saved before publishing, never after. A newer
   * list from another device can be applied while this publish is in flight;
   * saving when the publish resolves would lower the stored version back to
   * this one, and the server could then replay the older signed lists in
   * between. A version a failed publish leaves unused is a harmless gap. Real
   * versions start at 1; 0 is the older node's unversioned payload.
   */
  private async publishVerificationSetsNow(ctx: PluginContext, current: OwnKeyFreshness): Promise<void> {
    const ownPublicArmored = this.ownBundle?.publicArmored
    if (!ownPublicArmored || !current()) return
    // Nor before the account's list is read: this list would replace the
    // keys the account's other devices verify and hold.
    if (!this.trustStateAccepted() || !this._verificationsKnown) {
      this._verifiedChangedBeforeAccepted = true
      return
    }
    const nextVersion = Math.max(this.trustRecords.syncVersion(), 0) + 1
    const token = this.trustRecords.publicationToken()
    this.trustRecords.setSyncVersion(nextVersion, true)
    await this.trustRecords.flush()
    if (!current() || this.trustRecords.syncVersion() !== nextVersion ||
        this.trustRecords.publicationToken() !== token) return
    if (this.trustRecords.savedState().syncVersion() !== nextVersion) {
      this.scheduleVerificationsRetry()
      return
    }
    const sets = this.trustRecords.verifiedSets()
    const held = this.accountHoldsToPublish(sets)
    await publishVerificationSets(
      ctx,
      (plaintext, recipientKey) => this.encryptToRecipients(ctx.account.jid, [recipientKey], plaintext),
      ownPublicArmored,
      sets,
      nextVersion,
      held,
      this.contactRefusals(),
    )
    if (!current() || this.trustRecords.syncVersion() !== nextVersion) return
    this.trustRecords.adoptSets()
    // What the account's devices now read, with what another device's list
    // added meanwhile; a key verified since needs no hold.
    this.trustRecords.setAccountHolds(
      withoutVerified(unionKeyLists(held, this.trustRecords.accountHolds()), this.trustRecords.verifiedSets()),
    )
    await this.trustRecords.acknowledgePublication(token)
  }

  // ---------------------------------------------------------------------------
  // PEP probe, publication, and consistency check
  // ---------------------------------------------------------------------------

  private async probePepSupport(): Promise<void> {
    const ctx = this.requireCtx()
    let disco
    try {
      disco = await ctx.xmpp.queryDisco(ctx.account.jid)
    } catch (err) {
      throw this.toPluginError('pep-support-probe', err)
    }
    if (!discoSupportsPep(disco)) {
      throw new E2EEPluginError(
        'permanent',
        'pep-unsupported',
        `${this.pluginName()}: account JID ${ctx.account.jid} does not advertise PEP (XEP-0163)`,
      )
    }
    if (!disco.features.some((f) => f.var === PUBSUB_PUBLISH_OPTIONS_FEATURE)) {
      ctx.logger.warn(
        `${this.pluginName()}: PEP present but \`publish-options\` not advertised — proceeding`,
      )
    }
  }

  /**
   * Run `operation`, which changes our own key or what the server publishes
   * for it, so that no work overlapping it writes what it concluded from
   * the server (see `ownKeyFreshness`).
   */
  private async ownKeyOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.ownKeyOperations++
    this.runningOwnKeyOperations++
    try {
      return await operation()
    } finally {
      this.runningOwnKeyOperations--
      this.ownKeyOperations++
    }
  }

  /**
   * Freshness of work that starts now for `bundle`: true while it still
   * describes our key, that is, the same account, the same key, and no
   * own-key operation (rotate, restore or import, replace, resolve a
   * conflict, delete, log out) started, ended or under way since.
   *
   * Work that reads the server and then writes what it concluded checks it
   * before every write: the reconnect's own-key conflict verdict, our key's
   * publication with its key-list merge and healing retries, and the
   * verification list it applies. Work that overlaps an own-key operation
   * would write the server's old state over the operation's result (a
   * retired key advertised again, a cleared conflict put back), or write
   * into the next account after a log out; it writes nothing instead, and
   * the operation publishes what it needs.
   */
  private ownKeyFreshness(bundle: KeyBundle | null): OwnKeyFreshness {
    const ctx = this.ctx
    const operations = this.ownKeyOperations
    return () =>
      ctx !== null &&
      this.ctx === ctx &&
      this.ownBundle === bundle &&
      this.ownKeyOperations === operations &&
      this.runningOwnKeyOperations === 0
  }

  /**
   * Compare what the server publishes for our account with `bundle`, our
   * key when the check started, and record or clear the own-key conflict.
   * The verdict is written only while `current` holds; otherwise the check
   * reports `outdated` and writes nothing.
   */
  private async checkOwnPublishedKeyConsistency(
    bundle: KeyBundle,
    current: OwnKeyFreshness,
  ): Promise<OwnKeyCheckVerdict> {
    const ctx = this.requireCtx()
    const settle = (conflict: OwnKeyConflict | null): OwnKeyCheckVerdict => {
      if (!current()) return 'outdated'
      if (!conflict) {
        this.setOwnKeyConflict(null)
        return 'consistent'
      }
      this.setOwnKeyConflict(conflict)
      return 'conflict'
    }

    let metadataItems: PEPItem[]
    try {
      metadataItems = await ctx.xmpp.queryPEP(ctx.account.jid, PUBLIC_KEYS_METADATA_NODE, 1)
    } catch {
      return settle(null)
    }

    if (metadataItems.length === 0) return settle(null)

    const advertised = parseAdvertisedFingerprints(metadataItems)
    if (advertised.length === 0) return settle(null)

    let publishedDate = ''
    outer: for (const item of metadataItems) {
      const list = item.payload
      if (list.name !== 'public-keys-list' || list.attrs?.xmlns !== OX_NAMESPACE) continue
      for (const child of list.children) {
        if (typeof child === 'string') continue
        if (child.name === 'pubkey-metadata') {
          publishedDate = firstAttr(child.attrs, ['date']) ?? ''
          break outer
        }
      }
    }

    const matchingFP = advertised.find((fp) => fingerprintsEqual(fp, bundle.fingerprint))
    if (!matchingFP) {
      return settle({
        kind: 'primary-mismatch',
        localFingerprint: bundle.fingerprint,
        publishedFingerprint: advertised[0] ?? '',
        publishedDate,
      })
    }

    let dataItems: PEPItem[]
    try {
      // We publish the upper-case node (XEP-0373 §4.1); query that first, but
      // stay case-tolerant for a pre-#528 lower-case node not yet re-published.
      dataItems = await this.queryPublicKeyDataNodeTolerant(
        ctx.account.jid,
        toXep0373Fingerprint(bundle.fingerprint),
      )
    } catch {
      return settle(null)
    }

    if (dataItems.length === 0) return settle(null)

    const publishedArmored = parsePublicKeyDataItem(dataItems[0].payload)
    if (
      publishedArmored !== null &&
      !openPgpBlocksEqual(publishedArmored, bundle.publicArmored) &&
      !(await this.certsShareSameKeyMaterial(publishedArmored, bundle.publicArmored))
    ) {
      return settle({
        kind: 'subkey-mismatch',
        localFingerprint: bundle.fingerprint,
        publishedFingerprint: bundle.fingerprint,
        publishedDate,
      })
    }

    return settle(null)
  }

  /**
   * Decide whether the server-published cert and the local cert carry the
   * same key material, regardless of raw-byte differences.
   *
   * A byte comparison of two exports of the *same* certificate reports a
   * difference for entirely benign reasons: PR #1087's expiry heal re-signs
   * the primary (and subkey bindings) to drop the validity period, and
   * re-exporting through another OpenPGP client reorders or minimizes packets.
   * None of that changes a single component fingerprint — only a genuine
   * rotation introduces a new subkey. Comparing the set of component
   * fingerprints (primary + subkeys) is therefore the honest test for "did
   * someone publish a different key?", and it stops a harmless re-publish from
   * locking encryption behind a phantom `subkey-mismatch`.
   *
   * Falls back to `true` (treat as the same key) when either cert cannot be
   * validated: an unparseable published cert is a distinct failure that the
   * reconcile banner cannot resolve, and encryption must not be blocked on it.
   */
  private async certsShareSameKeyMaterial(
    publishedArmored: string,
    localArmored: string,
  ): Promise<boolean> {
    let published: CertValidation
    let local: CertValidation
    try {
      published = await this.validateCert(publishedArmored)
      local = await this.validateCert(localArmored)
    } catch (err) {
      this.requireCtx().logger.warn(
        `${this.pluginName()}: could not compare published key material against ` +
          `local; treating as unchanged: ${formatError(err)}`,
      )
      return true
    }
    return sameComponentFingerprints(published, local)
  }

  /**
   * @param current freshness of the reconnect work this publication belongs
   *        to (see `ownKeyFreshness`); an own-key operation publishes without it
   */
  private async publishOwnPublicKeyData(
    bundle: KeyBundle,
    current?: OwnKeyFreshness,
  ): Promise<void> {
    const createdAt = bundle.createdAt ?? (await this.validateCert(bundle.publicArmored)).createdAt
    const payload: XMLElementData = {
      name: 'pubkey',
      attrs: { xmlns: OX_NAMESPACE },
      children: [
        {
          name: 'data',
          attrs: {},
          children: [base64EncodeOpenPgpBlock(bundle.publicArmored)],
        },
      ],
    }
    await this.publishWithPreconditionHeal(
      publicKeyDataNodeFor(toXep0373Fingerprint(bundle.fingerprint)),
      { id: xep0082DateTime(createdAt), payload },
      PUBLIC_KEY_NODE_OPTIONS,
      undefined,
      current,
    )
  }

  /**
   * Advertise our key on `urn:xmpp:openpgp:0:public-keys`, MERGING into
   * whatever is already there.
   *
   * XEP-0373 §4.2 makes this one item the account's whole key list, shared by
   * every client. PubSub only offers a whole-item write, so we read first and
   * carry foreign entries over — replacing the item would delete our sibling
   * devices' keys, and peers that track the list (Gajim) would then stop
   * encrypting to them (issue #1059).
   *
   * @param drop fingerprints to retire instead of carrying over — the identity
   *             this publish replaces (restore / import / retire).
   * @param current freshness of the reconnect work this publication belongs
   *        to (see `ownKeyFreshness`): a list read before our key changed is
   *        never written back. An own-key operation publishes without it.
   */
  private async publishOwnPublicKeyMetadata(
    bundle: KeyBundle,
    drop: readonly string[] = [],
    current?: OwnKeyFreshness,
  ): Promise<void> {
    const ctx = this.requireCtx()
    let existing: PEPItem[] = []
    try {
      existing = await ctx.xmpp.queryPEP(ctx.account.jid, PUBLIC_KEYS_METADATA_NODE, 1)
    } catch (err) {
      // Read failed (node absent on first publish, or a transient error).
      // Publishing our own entry alone is still strictly better than not
      // advertising at all — a sibling's next publish re-adds its entry.
      ctx.logger.debug(
        `${this.pluginName()}: could not read the published key list before merge: ${formatError(err)}`,
      )
    }
    const payload = mergePublicKeysList({
      existing,
      // XEP-0373 §4.1: fingerprint string is upper-case hex, emitted under the
      // version-appropriate attribute (v4 = 40 hex, v6 = 64 hex).
      own: { fingerprint: bundle.fingerprint, date: new Date().toISOString() },
      drop,
    })
    await this.publishWithPreconditionHeal(
      PUBLIC_KEYS_METADATA_NODE,
      { id: CURRENT_ITEM_ID, payload },
      PUBLIC_KEYS_METADATA_NODE_OPTIONS,
      PUBLIC_KEY_NODE_OPTIONS,
      current,
    )
  }

  /**
   * @param fallbackOptions options to publish with when the server still
   *        refuses `options` on a freshly recreated node, for settings that are
   *        only recommended and that not every server accepts as publish-options
   * @param current checked before every write, the healing delete and
   *        retries included; once it fails, this throws `OutdatedOwnKeyWork`
   */
  private async publishWithPreconditionHeal(
    node: string,
    item: { id: string; payload: XMLElementData },
    options: PEPPublishOptions,
    fallbackOptions?: PEPPublishOptions,
    current?: OwnKeyFreshness,
  ): Promise<void> {
    const ctx = this.requireCtx()
    assertCurrent(current)
    try {
      await ctx.xmpp.publishPEP(node, item, options)
    } catch (err) {
      if (!isPreconditionNotMet(err)) throw err
      assertCurrent(current)
      ctx.logger.warn(
        `${this.pluginName()}: publish rejected on ${node} with precondition-not-met; deleting node and retrying`,
      )
      try {
        await ctx.xmpp.deletePEP(node)
      } catch (deleteErr) {
        ctx.logger.debug(
          `${this.pluginName()}: delete ${node} after precondition-not-met failed: ${formatError(deleteErr)}`,
        )
        throw err
      }
      assertCurrent(current)
      try {
        await ctx.xmpp.publishPEP(node, item, options)
      } catch (retryErr) {
        if (!fallbackOptions || !isPreconditionNotMet(retryErr)) throw retryErr
        assertCurrent(current)
        ctx.logger.warn(
          `${this.pluginName()}: ${node} refuses send_last_published_item and deliver_payloads; publishing without them`,
        )
        await ctx.xmpp.publishPEP(node, item, fallbackOptions)
      }
    }
  }

  /**
   * Retract every item on one of our public-key data nodes by its actual id,
   * which is a timestamp or, for keys published before §4.1 ids, `current`.
   * When the node cannot be listed, the legacy id is still tried.
   */
  private async retractPublicKeyDataNode(fingerprint: string): Promise<void> {
    const ctx = this.requireCtx()
    const node = publicKeyDataNodeFor(fingerprint)
    let itemIds: string[] = []
    try {
      const items = await ctx.xmpp.queryPEP(ctx.account.jid, node)
      itemIds = items.map((item) => item.id).filter((id) => id.length > 0)
    } catch (err) {
      ctx.logger.debug(
        `${this.pluginName()}: could not list ${node} before retract: ${formatError(err)}`,
      )
    }
    if (itemIds.length === 0) itemIds = [CURRENT_ITEM_ID]
    for (const itemId of itemIds) {
      await ctx.xmpp.retractPEP(node, itemId).catch((err) => {
        ctx.logger.debug(
          `${this.pluginName()}: retract ${itemId} from ${node} failed: ${formatError(err)}`,
        )
      })
    }
  }

  private async retractStalePublicKeyDataNode(
    oldFingerprint: string,
    newFingerprint: string,
  ): Promise<void> {
    if (oldFingerprint === newFingerprint) return
    const ctx = this.requireCtx()
    // Retract the node we actually published — the XEP-0373 §4.1 upper-case form.
    const node = publicKeyDataNodeFor(toXep0373Fingerprint(oldFingerprint))
    try {
      await ctx.xmpp.deletePEP(node)
      ctx.logger.debug(
        `${this.pluginName()}: deleted stale public-key data node ${node}`,
      )
    } catch (err) {
      ctx.logger.debug(
        `${this.pluginName()}: stale data-node delete for ${oldFingerprint} failed (best-effort): ${formatError(err)}`,
      )
    }
  }

  // ---------------------------------------------------------------------------
  // Peer key probing and caching
  // ---------------------------------------------------------------------------

  async probePeer(peer: BareJID): Promise<PeerSupport> {
    // A definitively-fresh keyset short-circuits without a network round-trip.
    // A rehydrated-but-not-yet-refreshed cache is TENTATIVE, so we re-probe.
    if (this.isCurrentPeerKeysetFresh(peer)) return this.cachedPeerSupport(peer)
    return this.refetchAndCachePeerKey(peer)
  }

  /**
   * Atomic multi-key refresh (XEP-0374 §2.3.1 / #1059). Classifies every
   * announced fingerprint as valid / definitively-invalid / transient and
   * commits a replacement validated set ONLY on a definitive refresh — a
   * transient blip never drops or deactivates a key we already hold. A key that
   * LEFT the announced set is marked inactive (retained for verification), not
   * deleted. See spec §"Atomic refresh".
   */
  private async refetchAndCachePeerKey(peer: BareJID): Promise<PeerSupport> {
    const ctx = this.requireCtx()
    const generation = (this.peerRefreshGenerations.get(peer) ?? 0) + 1
    this.peerRefreshGenerations.set(peer, generation)
    this.freshThisSession.delete(peer)
    this.freshPeerRefreshGenerations.delete(peer)
    const existing = this.peerKeys.get(peer) ?? []
    const read = await this.readPeerKeyset(ctx, peer, existing)
    if (!this.isLatestPeerRefresh(peer, generation)) return this.cachedPeerSupport(peer)
    if (read.kind === 'unreadable') {
      // Keep selecting OpenPGP for known keys so the send can report the outage.
      this.markKeysetIncomplete(peer)
      return { supported: existing.length > 0 || this.everSupported.has(peer), ttl: read.ttl }
    }
    if (read.kind === 'incomplete') {
      // An incomplete pass can add rejections but cannot retire prior keys or rejections.
      this.markKeysetIncomplete(peer)
      this.mergeKeysetRejections(peer, read.rejections)
      return { supported: true, ttl: PROBE_TRANSIENT_TTL_SECONDS }
    }
    this.setPeerCerts(peer, read.certs)
    this.recordKeysetHealth(peer, { incomplete: false, rejections: read.rejections })
    this.markKeysetFresh(peer, generation)
    const activeFps = activeFingerprints(read.certs)
    if (activeFps.length > 0) this.everSupported.add(peer)
    return {
      supported: activeFps.length > 0,
      ttl: PROBE_NEGATIVE_TTL_SECONDS,
      ...(activeFps.length > 0 && { fingerprint: activeFps[0] }),
    }
  }

  /** Discover the keyset without updating freshness, holds, or publication state. */
  private async readPeerKeyset(ctx: PluginContext, peer: BareJID, existing: CachedPeerCert[], advisory = false): Promise<
    | { kind: 'unreadable'; ttl: number }
    | { kind: 'incomplete'; rejections: CertRejection[] }
    | { kind: 'complete'; certs: CachedPeerCert[]; rejections: CertRejection[] }
  > {
    let announced: string[]
    try {
      const meta = await (advisory
        ? ctx.xmpp.queryPEP(peer, PUBLIC_KEYS_METADATA_NODE, 1, { strict: true })
        : ctx.xmpp.queryPEP(peer, PUBLIC_KEYS_METADATA_NODE, 1))
      announced = parseAdvertisedFingerprints(meta, advisory)
    } catch (err) {
      const { kind, code } = classifyBoundaryError(err)
      const condition = err instanceof Error ? (err as Error & { condition?: string }).condition ?? err.message : undefined
      if (advisory && condition === 'item-not-found' && existing.length === 0 && !this.everSupported.has(peer)) {
        return { kind: 'complete', certs: [], rejections: [] }
      }
      ctx.logger.debug(
        `${this.pluginName()}: metadata refresh for ${peer} failed (${kind}/${code}): ${formatError(err)}`,
      )
      return { kind: 'unreadable', ttl: kind === 'transient' ? PROBE_TRANSIENT_TTL_SECONDS : PROBE_NEGATIVE_TTL_SECONDS }
    }

    const nowIso = new Date().toISOString()
    if (announced.length === 0) {
      return { kind: 'complete', certs: markDepartedInactive(existing, new Set(), nowIso), rejections: [] }
    }
    const rejections: CertRejection[] = []
    const validated: KeyBundle[] = []
    const retainedReannounced: string[] = []
    let unresolvedTransient = false
    for (const fp of announced) {
      if (this.ctx !== ctx) return { kind: 'unreadable', ttl: PROBE_TRANSIENT_TTL_SECONDS }
      const result = await this.fetchAdvertisedKeyClassified(peer, fp, rejections)
      if (result.kind === 'valid') validated.push(result.bundle)
      else if (result.kind === 'transient') {
        // A still-announced cert previously validated for this peer survives a transient PEP failure.
        if (existing.some((cert) => fingerprintsEqual(cert.fingerprint, fp))) retainedReannounced.push(toXep0373Fingerprint(fp))
        else unresolvedTransient = true
      }
    }
    if (unresolvedTransient) return { kind: 'incomplete', rejections }

    let next = existing
    for (const bundle of validated) next = upsertActive(next, bundle)
    next = next.map((cert) =>
      retainedReannounced.some((fp) => fingerprintsEqual(fp, cert.fingerprint))
        ? { ...cert, active: true, inactiveAt: undefined }
        : cert,
    )
    const stillAnnounced = new Set([...validated.map((bundle) => toXep0373Fingerprint(bundle.fingerprint)), ...retainedReannounced])
    next = markDepartedInactive(next, stillAnnounced, nowIso)
    return { kind: 'complete', certs: capUnverifiedInactive(next, (fp) => this.trustRecords.isVerified(peer, fp), UNVERIFIED_INACTIVE_CAP), rejections }
  }

  /**
   * Query a public-key data node tolerantly across fingerprint case.
   *
   * XEP-0373 §4.1 mandates upper-case, but a peer (or our own pre-#528 nodes)
   * may have published a data node under a different case than it advertises.
   * Per Postel's law we accept either: try the fingerprint verbatim first
   * (the spec-compliant peer hits immediately, no extra round-trip), then the
   * canonical upper- and lower-case variants. Returns the first non-empty
   * result, or `[]` if none of the variants resolve.
   */
  private async queryPublicKeyDataNodeTolerant(
    jid: BareJID,
    fingerprint: string,
  ): Promise<PEPItem[]> {
    const ctx = this.requireCtx()
    const canonical = toXep0373Fingerprint(fingerprint)
    const variants = [fingerprint, canonical, canonical.toLowerCase()]
    const tried = new Set<string>()
    for (const variant of variants) {
      const node = publicKeyDataNodeFor(variant)
      if (tried.has(node)) continue
      tried.add(node)
      try {
        const items = await ctx.xmpp.queryPEP(jid, node, 1)
        if (items.length > 0) return items
      } catch (err) {
        // Servers disagree on how to answer a query for a node that does not
        // exist: some return an empty result, others an item-not-found IQ
        // error. A missing node means "try the next casing variant", not "give
        // up" — so swallow not-found and continue. Re-throw anything else
        // (timeout, server error) so the caller treats it as a real failure
        // rather than silently masking it as "peer has no key".
        if (classifyBoundaryError(err).code !== 'not-found') throw err
      }
    }
    return []
  }

  /**
   * Fetch + validate one announced key's data node and CLASSIFY the outcome:
   *
   * - `valid` — data node fetched; cert fp matches the advertised fp; a
   *   `xmpp:<bare jid>` UID is present; AND a usable encryption subkey exists.
   * - `definitively-invalid` — data node fetched but the cert is provably not a
   *   usable recipient (fp mismatch, UID mismatch, no usable encryption subkey,
   *   or unparseable/permanently-bad material). Recorded in `rejections`.
   * - `transient` — the data node could not be fetched at all (timeout, server
   *   error, or an absent/empty node — half-published / replication lag). The
   *   key may be legitimate and merely unavailable, so the caller fails closed.
   */
  private async fetchAdvertisedKeyClassified(
    peer: BareJID,
    fingerprint: string,
    rejections: CertRejection[],
  ): Promise<
    | { kind: 'valid'; bundle: KeyBundle }
    | { kind: 'definitively-invalid' }
    | { kind: 'transient' }
  > {
    const ctx = this.requireCtx()
    const now = new Date().toISOString()
    let items: PEPItem[]
    try {
      items = await this.queryPublicKeyDataNodeTolerant(peer, fingerprint)
    } catch (err) {
      ctx.logger.debug(
        `${this.pluginName()}: fetch ${peer} key ${fingerprint} failed: ${formatError(err)}`,
      )
      return { kind: 'transient' }
    }
    // Absent/empty data node for a still-announced fp: half-published or
    // replication lag. Fail closed — transient, not "definitely no key".
    if (items.length === 0) return { kind: 'transient' }

    for (const item of items) {
      const armored = parsePublicKeyDataItem(item.payload)
      if (!armored) continue
      let validation: CertValidation
      try {
        validation = await this.validateCert(armored)
      } catch (err) {
        // A transient IPC fault (panic/timeout) is NOT a verdict on the cert.
        if (classifyBoundaryError(err).kind === 'transient') return { kind: 'transient' }
        const detail = formatError(err)
        ctx.logger.warn(
          `${this.pluginName()}: validateCert for ${peer}/${fingerprint} failed: ${detail}`,
        )
        rejections.push({ fingerprint, code: 'validation_failed', detail, observedAt: now })
        return { kind: 'definitively-invalid' }
      }
      if (!fingerprintsEqual(validation.fingerprint, fingerprint)) {
        const detail = `advertised ${fingerprint}, served ${validation.fingerprint}`
        ctx.logger.warn(`${this.pluginName()}: ${peer} ${detail}; discarding`)
        rejections.push({ fingerprint, code: 'fingerprint_mismatch', detail, observedAt: now })
        return { kind: 'definitively-invalid' }
      }
      const expectedUid = accountUserId(peer)
      const uidMatch = validation.userIds.some(
        (uid) => uid.toLowerCase() === expectedUid.toLowerCase(),
      )
      if (!uidMatch) {
        const detail = `expected ${expectedUid}, got [${validation.userIds.join(', ')}]`
        ctx.logger.warn(
          `${this.pluginName()}: ${peer} key ${fingerprint} has no matching UID (${detail}); discarding`,
        )
        rejections.push({ fingerprint, code: 'uid_mismatch', detail, observedAt: now })
        return { kind: 'definitively-invalid' }
      }
      if (!validation.hasEncryptionSubkey) {
        const detail = `cert ${fingerprint} has no usable encryption subkey`
        ctx.logger.warn(`${this.pluginName()}: ${peer} ${detail}; discarding`)
        rejections.push({ fingerprint, code: 'no_encryption_subkey', detail, observedAt: now })
        return { kind: 'definitively-invalid' }
      }
      return {
        kind: 'valid',
        bundle: {
          fingerprint: validation.fingerprint,
          publicArmored: armored,
          keychainBacked: false,
        },
      }
    }
    // Items present but none parsed to usable armored material (legacy Fluux
    // Base64-of-armor shape, or junk). Fetched-but-unusable → definitive, and
    // it must be RECORDED like every other definitive rejection — an
    // unrecorded one is invisible to keyset health.
    rejections.push({
      fingerprint,
      code: 'validation_failed',
      detail: 'published item contains no parseable OpenPGP public key',
      observedAt: now,
    })
    return { kind: 'definitively-invalid' }
  }

  private setPeerCerts(peer: BareJID, certs: CachedPeerCert[]): void {
    const waitingBefore = this.waitingKeys(peer)
    const previous = this.peerKeys.get(peer) ?? []
    const active = new Set(activeFingerprints(certs))
    // Only a definitive refresh reaches this point. Include retired cache
    // entries from earlier versions, even when re-announced in this refresh.
    this.trustRecords.holdReturns(peer, previous
      .filter(cert => !cert.active || !active.has(cert.fingerprint))
      .map(cert => cert.fingerprint))
    const changed = !peerCertSetsEqual(previous, certs)
    this.peerKeys.set(peer, certs)
    this.persistPeerKeyCache()
    // A key waiting for a decision is saved as held, so its hold does not
    // depend on this cache: the cache drops withdrawn keys past its cap and
    // can be lost, and the key must still wait if its contact loses its last
    // verified key and announces it again. The trust-state check accepts a
    // hold saved before the state could be sealed (see `withoutHoldsAddedSince`).
    this.holdWaitingKeys([...waitingBefore, ...this.waitingKeys(peer)])
    if (changed) this.notifyKeysetChanged(peer)
  }

  /** Save keys waiting for a decision as held, also while the migration waits. */
  private holdWaitingKeys(changes: readonly KeyDecisionChange[]): void {
    this.trustRecords.setDecisions(changes)
    this.saveDeferredHolds()
  }

  /** The keys of `peer` waiting for a decision, or for the move of earlier trust data, as `held` decisions. */
  private waitingKeys(peer: BareJID): KeyDecisionChange[] {
    return this.keyStandings(peer, false)
      .filter(({ standing }) => isWaiting(standing))
      .map(({ cert }) => ({ peer, fingerprint: cert.fingerprint, decision: 'held' }))
  }

  /**
   * Mark a peer's keyset incomplete (a transient couldn't be resolved). Clears
   * `freshThisSession` (so a mid-session incompleteness re-blocks the send path
   * rather than riding on a now-stale fresh flag) but does NOT set it — the JID
   * stays retry-able, so a service that recovers mid-session heals without a
   * restart (`ensureFreshKeyset` re-probes once the backoff elapses). Leaves any
   * prior rejections untouched (retain across the blip).
   */
  private markKeysetIncomplete(peer: BareJID): void {
    this.keysetIncomplete.add(peer)
    this.freshThisSession.delete(peer)
    this.freshPeerRefreshGenerations.delete(peer)
    this.keysetRetryAfter.set(peer, this.now() + PROBE_TRANSIENT_TTL_SECONDS * 1000)
  }

  /** Mark a peer's keyset definitively fresh + complete for this session. */
  private markKeysetFresh(peer: BareJID, generation: number): void {
    this.freshThisSession.add(peer)
    this.freshPeerRefreshGenerations.set(peer, generation)
    this.keysetIncomplete.delete(peer)
    this.keysetRetryAfter.delete(peer)
  }

  private isLatestPeerRefresh(peer: BareJID, generation: number): boolean {
    return this.peerRefreshGenerations.get(peer) === generation
  }

  private isCurrentPeerKeysetFresh(peer: BareJID): boolean {
    return this.freshThisSession.has(peer) &&
      this.freshPeerRefreshGenerations.get(peer) === this.peerRefreshGenerations.get(peer)
  }

  private cachedPeerSupport(peer: BareJID): PeerSupport {
    const fingerprints = this.getPeerFingerprints(peer)
    return fingerprints.length > 0
      ? { supported: true, ttl: PROBE_NEGATIVE_TTL_SECONDS, fingerprint: fingerprints[0] }
      : { supported: false, ttl: PROBE_NEGATIVE_TTL_SECONDS }
  }

  /**
   * Record a peer's definitive keyset health from a definitive refresh:
   * `incomplete` reconciles the `keysetIncomplete` set; `rejections` replace the
   * contact's saved certificate rejections, which its identity listing shows
   * (`incomplete` and `rejections` are independent and can coexist).
   */
  private recordKeysetHealth(
    peer: BareJID,
    health: { incomplete: boolean; rejections: CertRejection[] },
  ): void {
    if (health.incomplete) this.keysetIncomplete.add(peer)
    else this.keysetIncomplete.delete(peer)
    // The records report the contact when its rejections change.
    this.trustRecords.setRejections(peer, health.rejections)
  }

  /**
   * Merge rejections observed by an INCOMPLETE refresh into the stored set.
   *
   * An incomplete pass has not seen the whole keyset, so it must never erase a
   * rejection it simply did not re-observe — the previously-rejected key may be
   * precisely the one whose data node was transiently unavailable this time.
   * Newly observed rejections win per fingerprint; everything else is retained.
   * (`recordKeysetHealth` keeps its replace-or-clear semantics for the
   * definitive path, which HAS seen the whole keyset.)
   */
  private mergeKeysetRejections(peer: BareJID, observed: CertRejection[]): void {
    const prior = this.trustRecords.rejectionsOf(peer)
    if (prior.length === 0 && observed.length === 0) return
    const byFingerprint = new Map<string, CertRejection>()
    for (const r of prior) byFingerprint.set(normalizeFingerprint(r.fingerprint), r)
    for (const r of observed) byFingerprint.set(normalizeFingerprint(r.fingerprint), r)
    this.trustRecords.setRejections(peer, [...byFingerprint.values()])
  }

  private persistPeerKeyCache(): void {
    if (this.ctx?.account.jid) {
      savePeerKeyCache(this.ctx.account.jid, this.peerKeys)
    }
  }

  // ---------------------------------------------------------------------------
  // Keyset read helpers (consumed by encrypt/decrypt — Tasks 6-7)
  // ---------------------------------------------------------------------------

  /**
   * Our OWN account's active announced public certs — the sibling devices we
   * fan an outgoing message out to so every one of our clients can read it
   * (XEP-0373 §4 shares one key list per account). It is just the active peer
   * set keyed by our own bare JID; a definitive refresh via
   * {@link ensureFreshKeyset} populates it before the first send.
   */
  private getOwnAnnouncedPublics(): string[] {
    const own = getBareJid(this.requireCtx().account.jid)
    // An incomplete refresh cannot authorize any cached sibling.
    return this.isCurrentPeerKeysetFresh(own) ? this.getUsedPeerPublics(own) : []
  }

  /**
   * How each active key of `peer` stands: verified, approved, used without a
   * decision, waiting for one, or refused. A verified contact's keys without a
   * decision wait; our own account's never do, as before (#1452 covers
   * contacts).
   */
  private activeKeyStandings(peer: BareJID, certs?: CachedPeerCert[]): Array<{ cert: CachedPeerCert; standing: KeyStanding }> {
    return this.keyStandings(peer, true, certs).filter(k => k.cert.active).map(key => {
      // Keep historical signature trust and synced decisions separate from
      // permission to encrypt. Advisory attachment probes use this path too.
      if (key.standing.used && this.trustRecords.isReturnPending(peer, key.cert.fingerprint)) {
        return { cert: key.cert, standing: keyStanding('held', true) }
      }
      return key
    })
  }

  /**
   * How each key of `peer` we know stands, including keys it no longer
   * announces. `withListWait` false leaves out the wait for the account's
   * verification list (see {@link _verificationsKnown}): that wait is no
   * decision about the key, so it is never saved as a hold.
   */
  private keyStandings(peer: BareJID, withListWait = true, certs = this.peerKeys.get(peer) ?? []): Array<{ cert: CachedPeerCert; standing: KeyStanding }> {
    const holdsNewKeys = this.holdsNewKeys(peer)
    const trustPending = this.trustPending(peer)
    const listWait = withListWait && !holdsNewKeys && this.waitsForVerifications(peer)
    return certs.map((cert) => {
      const decision = this.trustRecords.decisionOf(peer, cert.fingerprint)
      return { cert, standing: keyStanding(decision, holdsNewKeys, trustPending || (listWait && decision === undefined)) }
    })
  }

  /** Whether `peer`'s keys without a decision wait for the account's verification list (see {@link _verificationsKnown}). */
  private waitsForVerifications(peer: BareJID): boolean {
    if (this._verificationsKnown || !this._firstVerificationsRead?.settled) return false
    return !(this.ctx && peer === getBareJid(this.ctx.account.jid))
  }

  /**
   * Whether a key of `peer` with no decision waits for one: the contact has a
   * verified key, or the values the migration could not claim yet may have
   * verified it (see {@link _deferredMigration}).
   */
  private holdsNewKeys(peer: BareJID): boolean {
    if (this.ctx && peer === getBareJid(this.ctx.account.jid)) return false
    return this.trustRecords.hasVerified(peer) || this.trustPending(peer)
  }

  /**
   * Whether the values the migration could not claim yet may have verified
   * `peer`, who has no verified key otherwise: its keys without a decision,
   * and those held meanwhile, wait for the move (`trust-pending`).
   */
  private trustPending(peer: BareJID): boolean {
    if (this.ctx && peer === getBareJid(this.ctx.account.jid)) return false
    return this._deferredMigration?.unresolved.has(peer) === true && !this.trustRecords.hasVerified(peer)
  }

  /** Active certs encrypt() sends to: those neither waiting for a decision nor refused. */
  private getUsedPeerPublics(peer: BareJID): string[] {
    return this.activeKeyStandings(peer)
      .filter((k) => k.standing.used)
      .map((k) => k.cert.publicArmored)
  }

  /**
   * A contact verified for the first time keeps using the keys it already
   * used: each active key without a decision is recorded as approved, so only
   * keys that appear later wait for a decision.
   */
  private approveUnrecordedActiveKeys(peer: BareJID): void {
    this.trustRecords.setDecisions(this.unrecordedActiveKeyApprovals(peer))
  }

  /** The approvals {@link approveUnrecordedActiveKeys} records. */
  private unrecordedActiveKeyApprovals(peer: BareJID): KeyDecisionChange[] {
    const ownJid = this.ctx ? getBareJid(this.ctx.account.jid) : null
    if (peer === ownJid) return []
    return (this.peerKeys.get(peer) ?? [])
      .filter((c) => c.active && this.trustRecords.decisionOf(peer, c.fingerprint) === undefined)
      .map((c) => ({ peer, fingerprint: c.fingerprint, decision: 'tofu' as const }))
  }

  /** Record decisions about contacts' keys, with the holds they need (see {@link withWaitingKeysHeld}). */
  private recordDecisions(changes: readonly KeyDecisionChange[]): void {
    this.trustRecords.setDecisions(this.withWaitingKeysHeld(changes))
  }

  /**
   * `changes` with the holds they need. A key waiting for a decision keeps
   * waiting when they leave its contact with no verified key: it is recorded
   * as `held`, so only the user's own decision about it lets it receive
   * messages. That covers a key the contact no longer announces too, so it
   * stays held if the contact announces it again.
   */
  private withWaitingKeysHeld(changes: readonly KeyDecisionChange[]): KeyDecisionChange[] {
    const held: KeyDecisionChange[] = []
    for (const peer of new Set(changes.map((c) => c.peer))) {
      const after: Record<string, KeyDecision> = { ...this.trustRecords.decisionsView(peer) }
      for (const change of changes) {
        const fp = change.peer === peer ? canonicalFingerprint(change.fingerprint) : null
        if (!fp) continue
        if (change.decision === null) delete after[fp]
        else after[fp] = change.decision
      }
      if (Object.values(after).includes('verified')) continue
      for (const { cert, standing } of this.keyStandings(peer, false)) {
        const fp = canonicalFingerprint(cert.fingerprint)
        if (fp && isWaiting(standing) && !(fp in after)) {
          held.push({ peer, fingerprint: fp, decision: 'held' })
        }
      }
    }
    return [...changes, ...held]
  }

  /** Active (still-announced) validated fingerprints for a peer. */
  getPeerFingerprints(peer: BareJID): string[] {
    return activeFingerprints(this.peerKeys.get(peer) ?? [])
  }

  /**
   * The verifier public set for a message: active certs always, plus any
   * inactive cert eligible under the archive-time policy (`messageTime` predates
   * `inactiveAt` ± tolerance) — so a retired key verifies eligible archived
   * traffic but never a fresh live message. See spec §Retained certs.
   */
  private getEligibleVerifierPublics(peer: BareJID, messageTime?: Date): string[] {
    return eligibleVerifierPublics(
      this.peerKeys.get(peer) ?? [],
      { messageTime },
      INACTIVE_ARCHIVE_TOLERANCE_MS,
    )
  }


  /**
   * Whether text can be sealed to the account's own key now (FLM-341):
   * `unavailable` when this account has no OpenPGP key at all, `locked` when it
   * has one that cannot be used yet (a web passphrase not entered, a keychain
   * refusal), `ready` when it can seal and open.
   */
  selfSealState(): 'unavailable' | 'locked' | 'ready' {
    if (!this.ctx) return 'unavailable'
    const locked = (this as { isLocked?: () => boolean }).isLocked?.() === true
    if (this.ownBundle) return locked || this._ownKeyConflict ? 'locked' : 'ready'
    return locked || this._keyRecoveryReason !== null ? 'locked' : 'unavailable'
  }

  /**
   * Sign with the account's key and encrypt to it, as the verification sync does:
   * {@link openFromSelf} accepts only this key's signature, so another announced key
   * could not read what it was given, and the server could add keys to that list.
   * Returns armored ciphertext. Throws `key-locked`
   * while the key cannot be used, so a caller never stores the text in clear.
   */
  async sealToSelf(plaintext: string): Promise<string> {
    const ctx = this.requireCtx()
    const state = this.selfSealState()
    if (state !== 'ready' || !this.ownBundle) {
      throw new E2EEPluginError('transient', 'key-locked', `${this.pluginName()}: the account's key is not available`)
    }
    return this.encryptToRecipients(ctx.account.jid, [this.ownBundle.publicArmored], plaintext)
  }

  /**
   * Open text sealed by {@link sealToSelf}. Returns the plaintext only when the
   * account's own primary key signed it: a server can encrypt to a public key
   * but cannot sign as its owner, so anything unsigned, foreign-signed or
   * unreadable gives `null`. Throws `key-locked` while the key is unavailable,
   * which tells a locked list from a rejected entry.
   */
  async openFromSelf(armored: string): Promise<string | null> {
    const ctx = this.requireCtx()
    const bundle = this.ownBundle
    if (this.selfSealState() !== 'ready' || !bundle) {
      throw new E2EEPluginError('transient', 'key-locked', `${this.pluginName()}: the account's key is not available`)
    }
    let out: DecryptOutput
    try {
      out = await this.decryptWithOwnKey(ctx.account.jid, armored, [bundle.publicArmored])
    } catch (err) {
      if (err instanceof E2EEPluginError && err.code === 'key-locked') throw err
      return null
    }
    if (!out.signatureVerified || !out.signerFingerprint || !fingerprintsEqual(out.signerFingerprint, bundle.fingerprint)) return null
    return out.plaintext
  }

  /**
   * Ensure a fresh, complete keyset before the first send. A definitively-fresh
   * JID short-circuits. An INCOMPLETE keyset is NOT marked fresh — it stays
   * retry-able: we re-probe once the transient backoff (`keysetRetryAfter`)
   * elapses, so a service that recovers mid-session heals without a restart.
   */
  private async ensureFreshKeyset(jid: BareJID): Promise<'ok' | 'incomplete'> {
    if (this.isCurrentPeerKeysetFresh(jid)) return 'ok'
    const retryAfter = this.keysetRetryAfter.get(jid)
    if (retryAfter !== undefined && this.now() < retryAfter) return 'incomplete' // backoff
    await this.refetchAndCachePeerKey(jid)
    return this.isCurrentPeerKeysetFresh(jid) ? 'ok' : 'incomplete'
  }

  // ---------------------------------------------------------------------------
  // E2EEPlugin interface — conversation & encrypt/decrypt
  // ---------------------------------------------------------------------------

  async openConversation(target: ConversationTarget): Promise<ConversationHandle> {
    if (target.kind !== 'direct') {
      throw new Error(`${this.pluginName()}: MUC encryption is not supported in this phase`)
    }
    return { protocolId: OPENPGP_DESCRIPTOR.id, state: { peer: target.peer } }
  }

  async closeConversation(_handle: ConversationHandle): Promise<void> {
    // Stateless — no per-conversation resources to release.
  }

  async probeAttachmentPeer(peer: BareJID): Promise<AttachmentPeerProbe> {
    const ctx = this.requireCtx()
    const generation = this.peerRefreshGenerations.get(peer)
    const existing = this.peerKeys.get(peer) ?? []
    const read = await this.readPeerKeyset(ctx, peer, existing, true)
    const certs = read.kind === 'complete' ? read.certs : existing
    const current = () => this.ctx === ctx && generation === this.peerRefreshGenerations.get(peer)
    // Ordinary selection reuses a fresh send keyset until it handles a change notification.
    const incomplete = read.kind !== 'complete' || !current() ||
      (this.isCurrentPeerKeysetFresh(peer) && !peerCertSetsEqual(
        existing.filter(({ active }) => active), certs.filter(({ active }) => active),
      ))
    const supported = read.kind === 'incomplete' || (read.kind === 'unreadable'
      ? existing.length > 0 || this.everSupported.has(peer)
      : certs.some(({ active }) => active))
    return {
      supported,
      incomplete,
      hasVerifiedRecipient: () => current() && !incomplete ? this.activeKeyStandings(peer, certs)
        .some(({ standing }) => standing.used && standing.trust === 'verified') : undefined,
      check: async () => {
        await this._firstVerificationsRead?.done
        if (!current() || incomplete) return { status: 'unresolved', code: 'peer-keyset-incomplete' }
        if (this._ownKeyConflict) return { status: 'unresolved', code: 'own-key-conflict' }
        const readiness = this.selfSealState()
        if (readiness !== 'ready') {
          return { status: 'unresolved', code: readiness === 'locked' ? 'key-locked' : 'key-unavailable' }
        }
        this.requireOutboundPeerPublics(peer, this.activeKeyStandings(peer, certs))
        return { status: 'supported' }
      },
    }
  }

  private async outboundPeerKeys(peer: BareJID): Promise<string[]> {
    if (this._ownKeyConflict) {
      throw new E2EEPluginError(
        'permanent',
        'own-key-conflict',
        `${this.pluginName()}: own key conflict (${this._ownKeyConflict.kind}) must be resolved before encrypting`,
      )
    }
    // Metadata freshness: the first send to a peer this session forces a
    // definitive metadata refresh. A transient failure fails closed with a
    // retryable `peer-keyset-incomplete` — never a silent plaintext downgrade.
    // Self-chat (peer === own JID) is covered here for free: an incomplete own
    // keyset defers (this same throw) rather than sending degraded.
    if ((await this.ensureFreshKeyset(peer)) === 'incomplete') {
      throw new E2EEPluginError(
        'transient',
        'peer-keyset-incomplete',
        `${this.pluginName()}: ${peer}'s announced keyset is not fresh/complete — will retry`,
      )
    }
    // The keys held on the account's devices, and the verifications made
    // there, are known once this session read the account's list.
    await this._firstVerificationsRead?.done
    return this.requireOutboundPeerPublics(peer, this.activeKeyStandings(peer))
  }

  private requireOutboundPeerPublics(peer: BareJID, keys: ReturnType<OpenPGPPluginBase['activeKeyStandings']>): string[] {
    // Fan out to every active (still-announced) validated peer cert the user
    // has not refused and that is not waiting for their decision (#1059, #1452).
    if (keys.length === 0) {
      throw new E2EEPluginError(
        'transient',
        'peer-key-missing',
        `${this.pluginName()}: no cached public key for ${peer} — probe first`,
      )
    }
    const peerPublics = keys.filter(({ standing }) => standing.used).map(({ cert }) => cert.publicArmored)
    if (peerPublics.length === 0) {
      // Every key is held or refused. Sending to none of them would not be
      // encryption, and falling back to plaintext would leak the message.
      // Keys that wait only for trust data of an earlier version, or for
      // the account's verification list, need no decision: both are tried
      // again on their own.
      const reasons = new Set(keys.map((k) => k.standing.notUsedReason))
      const [code, why] = reasons.has('awaiting-decision')
        ? ['peer-keys-awaiting-decision', `every key of ${peer} waits for the user's decision`]
        : reasons.has('trust-pending')
          ? ['peer-keys-trust-pending', `every key of ${peer} waits for trust data of an earlier version or another device`]
          : ['peer-keys-distrusted', `the user refused every key of ${peer}`]
      throw new E2EEPluginError('permanent', code, `${this.pluginName()}: ${why}`)
    }

    return peerPublics
  }

  async encrypt(handle: ConversationHandle, plaintext: Uint8Array): Promise<EncryptedPayload> {
    const ctx = this.requireCtx()
    const peer = extractPeer(handle)
    const ownBareJid = getBareJid(ctx.account.jid)
    const isSelfChat = peer === ownBareJid
    const peerPublics = await this.outboundPeerKeys(peer)
    const peerGeneration = this.peerRefreshGenerations.get(peer)

    // Also fan out to our OWN announced siblings so every one of our devices can
    // read this outgoing message. Self-chat needs no extra set — the peer IS our
    // own keyset (the dedup below collapses the union).
    let siblings: string[] = []
    if (!isSelfChat) {
      const ownFresh = await this.ensureFreshKeyset(ownBareJid)
      siblings = this.getOwnAnnouncedPublics()
      if (ownFresh === 'incomplete') {
        // Degraded send: the local cert is always a recipient (appended in Rust),
        // so the author + this device always decrypt; a sibling omitted here can
        // never decrypt THIS archived message (future messages recover once the
        // own keyset refreshes). Stage 1 emits a log-only diagnostic; the
        // persistent account-level warning is an explicit Stage 2 trust-surface
        // item, deliberately NOT built here.
        ctx.logger.warn(
          `${this.pluginName()}: own keyset incomplete — message sent degraded; some sibling clients may not decrypt it`,
        )
      }
    }
    const recipients = [...new Set([...peerPublics, ...siblings])]
    const ownGeneration = this.peerRefreshGenerations.get(ownBareJid)
    const ownBundle = this.ownBundle
    const matches = (current: string[], expected: string[]) =>
      current.length === expected.length && current.every((key, index) => key === expected[index])
    // PEP may invalidate a list before its replacement arrives. Local trust
    // decisions can change the usable subset without changing the list.
    const assertCurrent = () => {
      if (this.ctx !== ctx || this._ownKeyConflict || this.ownBundle !== ownBundle ||
          peerGeneration !== this.peerRefreshGenerations.get(peer) || !this.isCurrentPeerKeysetFresh(peer) ||
          ownGeneration !== this.peerRefreshGenerations.get(ownBareJid) ||
          !matches(this.getUsedPeerPublics(peer), peerPublics) || (!isSelfChat && !matches(this.getOwnAnnouncedPublics(), siblings))) {
        throw new E2EEPluginError('transient', 'strategy-unavailable', 'OpenPGP recipients changed before send')
      }
    }
    assertCurrent()

    const payloadXml = new TextDecoder().decode(plaintext)
    const envelope = wrapForSigncrypt({
      payloadXml,
      peerJid: getBareJid(peer),
      timestamp: new Date(this.now()),
    })
    const ciphertext = await this.encryptToRecipients(
      ctx.account.jid,
      recipients,
      envelope,
    )
    assertCurrent()

    const stanzaElement: XMLElementData = {
      name: 'openpgp',
      attrs: { xmlns: OX_NAMESPACE },
      children: [base64EncodeOpenPgpBlock(ciphertext)],
    }
    return {
      protocolId: OPENPGP_DESCRIPTOR.id,
      assertCurrent,
      stanzaElement,
      fallbackBody: '[OpenPGP-encrypted message]',
    }
  }

  async decrypt(
    handle: ConversationHandle,
    payload: EncryptedPayload,
    context?: InboundDecryptContext,
  ): Promise<DecryptResult> {
    const ctx = this.requireCtx()
    if (payload.protocolId !== OPENPGP_DESCRIPTOR.id) {
      throw new Error(`${this.pluginName()} cannot decrypt protocol: ${payload.protocolId}`)
    }
    const encodedCiphertext = firstText(payload.stanzaElement)
    if (!encodedCiphertext) {
      throw new Error(`${this.pluginName()}: encrypted element has no payload`)
    }
    const ciphertext = base64DecodeOpenPgpBlock(encodedCiphertext, 'PGP MESSAGE')

    const peer = extractPeer(handle)
    const ownBareJid = getBareJid(ctx.account.jid)
    const isSelfOutgoing = context?.isSelfOutgoing === true

    // The signer is whoever produced this ciphertext: for a received
    // message it's the conversation peer; for a self-outgoing replay
    // (XEP-0280 sent carbon or XEP-0313 MAM self-entry) it was us.
    //
    // ONE eligibility time drives BOTH verifier selection here and the trust
    // bake below, so verification and trust can never disagree (blocker #1(f)).
    // Archive → the `<delay/>` stamp; live → undefined (active certs only, so a
    // retired key never authenticates fresh traffic — spec §Retained certs).
    const eligibilityTime = context?.fromArchive ? context.archiveTimestamp : undefined
    // Pass EVERY candidate signer cert so a signature from any announced key
    // verifies (#1059): the eligible verifier set (active + archive-eligible
    // inactive) for the peer, or the own-announced set for a self-outgoing
    // replay. `ownBundle` (the local cert) is always in the self-signature
    // verifier set even if own-PEP is incomplete — it is known without a fetch.
    const senderPublics = isSelfOutgoing
      ? this.getEligibleVerifierPublics(ownBareJid, eligibilityTime)
      : this.getEligibleVerifierPublics(peer, eligibilityTime)
    if (isSelfOutgoing && this.ownBundle) senderPublics.push(this.ownBundle.publicArmored)

    let output: DecryptOutput
    try {
      output = await this.decryptWithOwnKey(
        ctx.account.jid,
        ciphertext,
        [...new Set(senderPublics)],
      )
    } catch (err) {
      // Classify raw backend errors (e.g. openpgp.js "Error during parsing …"
      // on a structurally malformed payload) into a typed E2EEPluginError so
      // the SDK can tell a terminal 'malformed-data' failure from a retryable
      // one. Already-typed errors (key-locked, …) pass through unchanged.
      throw this.toPluginError('decrypt', err)
    }

    const envelope = this.unwrapOrRethrow(output.plaintext)
    // XEP-0373 §3.1 reflection defence. Received messages: the envelope
    // `<to/>` MUST name us — otherwise an attacker has reflected someone
    // else's ciphertext back at us. Self-outgoing carbons / MAM-replays:
    // we sent the message TO the conversation peer, so `<to/>` names the
    // peer; checking for our own JID would always fail. Invert the check
    // — addressees must contain the peer we opened the conversation with.
    const expectedAddressee = isSelfOutgoing ? peer : ownBareJid
    if (!envelope.addressees.some((addr: string) => getBareJid(addr) === expectedAddressee)) {
      throw new E2EEPluginError(
        'permanent',
        'envelope-reflection',
        isSelfOutgoing
          ? `${this.pluginName()}: self-outgoing signcrypt <to/> does not address conversation peer ${peer}`
          : `${this.pluginName()}: signcrypt <to/> does not address ${ownBareJid}`,
      )
    }
    // Timestamp skew check — three modes:
    //
    // 1. Live messages: validate <time/> against now() ± 7 days.
    // 2. MAM archive (fromArchive + archiveTimestamp): validate <time/>
    //    against the <delay/> stamp ± 7 days. The message is old but
    //    the envelope timestamp should be consistent with when the
    //    server recorded it.
    // 3. Retry (fromRetry): skip — the timestamp was already validated
    //    on original live delivery; only the signature is pending.
    if (context?.fromRetry) {
      // Already validated on first delivery — skip.
    } else if (context?.fromArchive && context.archiveTimestamp) {
      const skew = Math.abs(envelope.timestamp.getTime() - context.archiveTimestamp.getTime())
      if (skew > SIGNCRYPT_CLOCK_SKEW_MS) {
        throw new E2EEPluginError(
          'permanent',
          'envelope-stale',
          `${this.pluginName()}: signcrypt <time/> is ${Math.round(skew / 1000)}s off the archive <delay/> (±7-day tolerance)`,
        )
      }
    } else if (!context?.fromArchive) {
      const skew = Math.abs(envelope.timestamp.getTime() - this.now())
      if (skew > SIGNCRYPT_CLOCK_SKEW_MS) {
        throw new E2EEPluginError(
          'permanent',
          'envelope-stale',
          `${this.pluginName()}: signcrypt <time/> is ${Math.round(skew / 1000)}s outside the ±7-day skew window`,
        )
      }
    }

    // XEP-0373 signcrypt mandate + verifier-set classification. Branch on the
    // discrete `signatureStatus` so a genuine forgery (a cert we hold IS the
    // issuer but the signature is invalid → permanent) is kept distinct from an
    // uncached signing device (the issuer is not in our verifier set → defer).
    if (output.signatureStatus === 'none') {
      // Signcrypt requires a signature — none present is a malformed message.
      throw new E2EEPluginError(
        'permanent',
        'signature-missing',
        `${this.pluginName()}: signcrypt message contains no signature`,
      )
    }
    if (output.signatureStatus === 'bad') {
      // A clock-skew "not yet valid" failure is transient — the signature may
      // verify once clocks converge. Throw a distinct transient code so the
      // decrypt pipeline stashes it for retry (retryPendingDecrypts) instead
      // of issuing a permanent, sticky rejection. Any other failure is genuine.
      if (output.signatureNotYetValid) {
        throw new E2EEPluginError(
          'transient',
          'signature-not-yet-valid',
          `${this.pluginName()}: signcrypt signature creation time is ahead of our clock beyond tolerance — will retry`,
        )
      }
      // A cert we hold matches the signer, but the signature did not verify → forgery.
      throw new E2EEPluginError(
        'permanent',
        'signature-failed',
        `${this.pluginName()}: signcrypt signature did not verify against available sender key`,
      )
    }
    if (output.signatureStatus === 'missing-key') {
      // The signer's cert is not among the keys we supplied — an uncached
      // device, INCLUDING (under distinct-key multi-client) an uncached OWN
      // sibling on a self-outgoing carbon. Refresh the relevant JID and stash
      // for deferred re-verification. Never a permanent reject: the plaintext
      // is delivered untrusted and trust upgrades once the signing cert is
      // fetched (the security-context bake below returns 'untrusted' because
      // the signer fp is not in the eligible cached set).
      const refreshJid = isSelfOutgoing ? ownBareJid : peer
      // Stash BEFORE refreshing: the refresh below drains, and a drain that
      // runs before the entry exists would leave the message untrusted.
      if (context?.messageId) {
        this.stashPendingVerification(refreshJid, {
          messageId: context.messageId,
          ciphertext,
          plaintext: output.plaintext,
          expiresAt: this.now() + SIGNATURE_BUFFER_TTL_MS,
          receivedAt: (context.archiveTimestamp ?? new Date(this.now())).toISOString(),
          isSelfOutgoing,
        })
      }
      // Refresh the keyset, then drain — but ONLY if the refresh actually
      // brought in a key we did not already hold. The signing cert is often
      // already in PEP (the message beat the `+notify` headline, or the
      // headline was missed), and without a drain the refresh caches it while
      // nothing re-verifies, leaving the message untrusted until an unrelated
      // key change or the stash TTL. Draining unconditionally is wrong the
      // other way: re-verifying while the signer's cert is still absent can
      // CONSUME the entry we just stashed (the drain drops an entry whose
      // plaintext no longer matches and rejects one that errors permanently),
      // destroying the deferral. Gate on "the keyset grew".
      const knownBefore = new Set(this.getPeerFingerprints(refreshJid))
      void (async () => {
        try {
          await this.refetchAndCachePeerKey(refreshJid)
        } catch (err) {
          this.ctx?.logger.debug(
            `${this.pluginName()}: refetch after missing-key for ${refreshJid} failed: ${formatError(err)}`,
          )
          return
        }
        const gainedAKey = this.getPeerFingerprints(refreshJid).some(
          (fp) => !knownBefore.has(fp),
        )
        if (gainedAKey) await this.drainPendingVerifications(refreshJid)
      })()
      // fall through to the untrusted bake below.
    }
    // output.signatureStatus === 'verified' → proceed to the verified bake.

    const plaintextBytes = new TextEncoder().encode(envelope.payloadXml)
    const securityContext = isSelfOutgoing
      ? this.buildSelfOutgoingSecurityContext(output, eligibilityTime)
      : this.buildInboundSecurityContext(peer, output, eligibilityTime)

    // For self-outgoing replays, the originating device is one of our own
    // resources. The carbon doesn't reveal which one to the plugin layer,
    // so attribute the message to our bare JID; the signer fingerprint
    // (when present) still identifies the actual signing key.
    const senderJid = isSelfOutgoing ? ownBareJid : peer
    return {
      plaintext: plaintextBytes,
      senderDevice: {
        jid: senderJid,
        // NEVER fall back to a cached fingerprint. A verified signature always
        // supplies its signer's primary fingerprint; when it doesn't (missing-key
        // / bad / none) the signer is genuinely unknown, and naming the first
        // cached peer key — or our own key — would attribute the message to a
        // key we know did NOT verify it.
        deviceId: output.signerFingerprint ?? 'unknown',
      },
      securityContext,
      authoredAt: envelope.timestamp,
    }
  }

  tryClaimInbound(stanzaChild: XMLElementData): EncryptedPayload | null {
    if (stanzaChild.name !== 'openpgp') return null
    if (stanzaChild.attrs?.xmlns !== OX_NAMESPACE) return null
    return {
      protocolId: OPENPGP_DESCRIPTOR.id,
      stanzaElement: stanzaChild,
    }
  }

  onPeerKeysChanged(peer: BareJID): void {
    if (!this.pendingVerifications.get(peer)?.length) {
      void this.refetchAndCachePeerKey(peer).catch(() => {})
      return
    }
    void (async () => {
      try {
        await this.refetchAndCachePeerKey(peer)
      } catch (err) {
        this.ctx?.logger.debug(
          `${this.pluginName()}: refetchAndCache after key rotation failed for ${peer}: ${formatError(err)}`,
        )
      }
      await this.drainPendingVerifications(peer)
    })()
  }

  // ---------------------------------------------------------------------------
  // Trust evaluation
  // ---------------------------------------------------------------------------

  getVerificationMethods(): VerificationMethod[] {
    return []
  }

  async startVerification(_peer: BareJID, _method: VerificationMethod): Promise<VerificationFlow> {
    throw new E2EEPluginError('permanent', 'verification-method-unsupported', 'OpenPGP does not start interactive verification')
  }

  async getPeerTrust(peer: BareJID): Promise<TrustState> {
    return this.evaluatePeerTrust(peer)
  }

  hasPriorTrust(peer: BareJID): boolean {
    if (!this.trustRecordsReadable || this._trustState.status === 'compromised') {
      throw new E2EEPluginError('transient', 'strategy-unavailable', 'Cannot check prior OpenPGP trust')
    }
    // Keep retired certificates out of recipient selection. Explicit decisions
    // also survive loss of the public certificate cache.
    return !!this.peerKeys.get(peer)?.length || this.everSupported.has(peer) ||
      this.trustRecords.hasPendingReturns(peer) ||
      Object.keys(this.trustRecords.decisionsView(peer)).length > 0
  }

  async getDeviceTrust(peer: BareJID, _deviceId: string): Promise<TrustState> {
    return this.evaluatePeerTrust(peer)
  }

  private async evaluatePeerTrust(peer: BareJID): Promise<TrustState> {
    const standings = this.activeKeyStandings(peer)
    if (standings.length === 0) return 'unknown'
    // encrypt() fans out to every used key, so the peer is verified only when
    // every used key is. Keys held for a decision or refused receive nothing.
    // A contact whose keys are all held or refused still counts as having
    // established trust, so a send is never downgraded to plaintext.
    const used = standings.filter((k) => k.standing.used)
    if (used.length === 0) return 'tofu'
    return used.every((k) => k.standing.trust === 'verified') ? 'verified' : 'tofu'
  }

  // ---------------------------------------------------------------------------
  // Accessors (called by UI layer)
  // ---------------------------------------------------------------------------

  /** Tell the manager a peer's keyset changed, so its identities did. */
  private notifyKeysetChanged(jid: BareJID): void {
    this.reportIdentitiesChanged(jid)
  }

  /** The manager hears of a changed trust decision or rejection as well as a changed keyset. */
  private reportIdentitiesChanged(jid: BareJID): void {
    this.ctx?.reportPeerIdentitiesChanged?.(jid)
  }

  /**
   * Active announced keys, only when the key set was confirmed complete by a refresh that has not
   * since been invalidated (a newer refresh or a new stream); `null` otherwise.
   */
  async readCurrentPeerKeys(peer: BareJID): Promise<Array<{ id: string; fingerprint: string }> | null> {
    if ((await this.ensureFreshKeyset(peer)) !== 'ok') return null
    return this.activeKeyStandings(peer).map(({ cert }) => ({ id: cert.fingerprint, fingerprint: cert.fingerprint }))
  }

  /**
   * One identity per active announced key, then each verified key the contact
   * no longer announces, then each rejected certificate, as unused ones.
   *
   * An active key stands by the user's decision about it (see
   * `keyStanding`): verified, approved (`tofu`) or refused (`untrusted`, not
   * used). A key without a decision is used for a contact never verified, and
   * waits for a decision (`awaiting-decision`, not used) for a verified one,
   * since a verified contact gaining a key must not have it trusted silently.
   */
  async listPeerIdentities(peer: BareJID): Promise<PeerIdentity[]> {
    const out: PeerIdentity[] = this.activeKeyStandings(peer).map(({ cert, standing }) => ({
      id: cert.fingerprint,
      fingerprint: cert.fingerprint,
      trust: standing.trust,
      usedForEncryption: standing.used,
      ...(standing.notUsedReason ? { notUsedReason: standing.notUsedReason } : {}),
      ...(standing.notUsedReason === 'awaiting-decision' && this.trustRecords.isReturnPending(peer, cert.fingerprint)
        ? { decisionReason: 'returning-device' as const } : {}),
      allowedDecisions: [...standing.allowedDecisions],
    }))
    const listed = (fp: string) => out.findIndex((i) => normalizeFingerprint(i.id) === normalizeFingerprint(fp))
    // A verified key the contact no longer announces: listed unused, so the
    // aggregate can tell a replaced verified key from a contact never
    // verified, and so the user can remove that verification.
    if (out.length > 0) {
      for (const fp of this.trustRecords.verifiedFingerprints(peer)) {
        if (listed(fp) >= 0) continue
        out.push({
          id: fp,
          fingerprint: fp,
          trust: 'verified',
          usedForEncryption: false,
          notUsedReason: 'no-key',
          allowedDecisions: ['tofu'],
        })
      }
    }
    for (const rejection of this.trustRecords.rejectionsOf(peer)) {
      // One identity per key: a rejected certificate that is also a verified key no longer
      // announced keeps its verification and gains the rejection's reason and detail.
      const same = listed(rejection.fingerprint)
      const problem = { code: rejection.code, detail: rejection.detail }
      if (same >= 0) {
        if (out[same].usedForEncryption) continue
        out[same] = { ...out[same], notUsedReason: 'invalid-key', problem }
        continue
      }
      out.push({
        id: rejection.fingerprint,
        fingerprint: rejection.fingerprint,
        trust: 'unknown',
        usedForEncryption: false,
        notUsedReason: 'invalid-key',
        problem,
        allowedDecisions: [],
      })
    }
    return out
  }

  /**
   * Record the user's decision about one key. `verified` and `tofu` (approve,
   * or remove a verification) and `untrusted` (refuse) are allowed as
   * {@link listPeerIdentities} lists them; a decision the key already has
   * changes nothing. Removing the verification of a key the contact no longer
   * announces forgets that key. A contact verified for the first time keeps
   * using the keys it already used, once this session knows the account's
   * verification list: before that, another device may hold one of them, so
   * they wait for the user's decision. Resolves once the decision is saved;
   * one the storage refuses is taken back, and the promise rejects.
   */
  async setIdentityTrust(peer: BareJID, id: string, decision: IdentityTrustDecision): Promise<void> {
    const generation = this.peerRefreshGenerations.get(peer)
    const sameKey = (i: PeerIdentity) => normalizeFingerprint(i.id) === normalizeFingerprint(id)
    // The user decided about a key that waited for the move of an earlier
    // version's trust data (see `completeDeferredMigration`).
    const decidedWhileMoveWaited =
      this._deferredMigration !== null &&
      (await this.listPeerIdentities(peer)).some((i) => sameKey(i) && i.notUsedReason === 'trust-pending')
    await this.completeDeferredMigration()
    this.refuseUnsavedTrust()
    const identities = await this.listPeerIdentities(peer)
    const identity = identities.find(sameKey)
    if (!identity) throw new Error(`${this.pluginName()}: unknown identity for ${peer}`)
    const recorded = this.trustRecords.decisionOf(peer, identity.fingerprint)
    // A decision the key already has, recorded or not, changes nothing.
    const returning = this.trustRecords.isReturnPending(peer, identity.fingerprint)
    if (!returning && (recorded === decision || (recorded === undefined && identity.trust === decision))) return
    // The move just gave the key an earlier decision the user did not see:
    // replacing it, such as removing a verification, needs a second look.
    if (decidedWhileMoveWaited && recorded !== undefined && recorded !== 'held') {
      throw new Error(
        `${this.pluginName()}: the trust data of an earlier version was just moved, and it already holds a decision about this key. Review the key again before you decide.`,
      )
    }
    // OpenPGP has no weaker version to accept.
    if (decision === 'accept-downgrade' || !identity.allowedDecisions.includes(decision)) {
      throw new Error(`${this.pluginName()}: decision ${decision} is not allowed for this identity`)
    }
    const announced = this.getPeerFingerprints(peer).some(
      (fp) => normalizeFingerprint(fp) === normalizeFingerprint(identity.fingerprint),
    )
    if (!announced) {
      // Only a verified key the contact no longer announces takes a decision
      // here, and only the removal of its verification: forget the key.
      await this.saveUserDecisions([{ peer, fingerprint: identity.fingerprint, decision: null }])
      return
    }
    const checkReturn = () => {
      if (returning && (generation !== this.peerRefreshGenerations.get(peer) || !this.isCurrentPeerKeysetFresh(peer))) {
        throw new E2EEPluginError('transient', 'strategy-unavailable', 'OpenPGP key list changed during confirmation')
      }
    }
    checkReturn()
    const changes: KeyDecisionChange[] = [{ peer, fingerprint: identity.fingerprint, decision }]
    if (decision === 'verified' && !this.trustRecords.hasVerified(peer) && this._verificationsKnown) {
      changes.push(
        ...this.unrecordedActiveKeyApprovals(peer).filter(
          (c) => normalizeFingerprint(c.fingerprint) !== normalizeFingerprint(identity.fingerprint),
        ),
      )
    }
    await this.saveUserDecisions(changes)
    if (returning && decision !== 'untrusted') {
      checkReturn()
      await this.trustRecords.confirmReturn(peer, identity.fingerprint)
    }
  }

  /**
   * Record the user's decisions, with the holds they need, and wait until
   * they are saved. One that cannot be saved is taken back and the user is
   * told: kept in memory only, it would vanish at the next start, and a seal
   * covering it would report the stored trust state as changed.
   */
  private async saveUserDecisions(changes: readonly KeyDecisionChange[]): Promise<void> {
    if (this.ctx?.storage.applyBatch && !this.trustStateAccepted()) {
      throw new Error('OpenPGP trust data must be checked before saving a decision.')
    }
    try {
      await this.trustRecords.saveDecisions(this.withWaitingKeysHeld(changes))
    } catch (err) {
      throw new Error(
        `${this.pluginName()}: your decision was not saved, because this device's storage refused to save it. Try again.`,
        { cause: err },
      )
    }
  }

  getOwnFingerprint(): string | null {
    return this.ownBundle?.fingerprint ?? null
  }

  /**
   * Whether the active key's passphrase is protected by the OS keychain.
   * `false` means it falls back to a cleartext file on disk (desktop on a
   * platform with no secret service) — the UI warns the user it is not
   * protected at rest. `null` when no identity is established yet. (Web
   * always reports `false`; callers gate the warning on desktop.)
   */
  isKeychainBacked(): boolean | null {
    return this.ownBundle?.keychainBacked ?? null
  }

  getBackedUpFingerprint(): string | null {
    const jid = this.ctx?.account.jid
    if (!jid) return null
    return readBackedUpFingerprint(jid)
  }

  /** Validated certs encrypt() sends to, for previews the notification service checks. */
  notificationVerifierSnapshot(accountJid: string): Record<string, { fingerprint: string; publicArmored: string }[]> | null {
    const peers: Record<string, { fingerprint: string; publicArmored: string }[]> = {}
    if (!this.ctx || !this.ownBundle || getBareJid(this.ctx.account.jid) !== accountJid || this._trustState.status !== 'sealed') return null
    for (const jid of this.peerKeys.keys()) {
      // Only keys encrypt() sends to: a key waiting for a decision or refused
      // does not vouch for a preview.
      const used = this.activeKeyStandings(jid)
        .filter((k) => k.standing.used)
        .map(({ cert: { fingerprint, publicArmored } }) => ({ fingerprint, publicArmored }))
      if (used.length > 0 && used.length <= 4) peers[jid] = used
    }
    return peers
  }

  getPeerFingerprint(peer: BareJID): string | null {
    // Back-compat single-fp accessor: the first active announced fingerprint.
    // Multi-key callers use `getPeerFingerprints`.
    return this.getPeerFingerprints(peer)[0] ?? null
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private stashPendingVerification(peer: BareJID, entry: PendingVerification): void {
    const existing = this.pendingVerifications.get(peer) ?? []
    const now = this.now()
    const alive = existing.filter((e) => e.expiresAt > now && e.messageId !== entry.messageId)
    alive.push(entry)
    while (alive.length > SIGNATURE_BUFFER_SIZE) {
      alive.shift()
    }
    this.pendingVerifications.set(peer, alive)
  }

  /**
   * Merge entries a drain is putting back with anything stashed while it ran,
   * newest-wins per messageId, preserving the buffer bound.
   */
  private restorePendingVerifications(peer: BareJID, retained: PendingVerification[]): void {
    const stashedMeanwhile = this.pendingVerifications.get(peer) ?? []
    const byId = new Map<string, PendingVerification>()
    for (const e of retained) byId.set(e.messageId, e)
    // A concurrently-stashed entry for the same id is the fresher one.
    for (const e of stashedMeanwhile) byId.set(e.messageId, e)
    const merged = [...byId.values()].slice(-SIGNATURE_BUFFER_SIZE)
    if (merged.length === 0) this.pendingVerifications.delete(peer)
    else this.pendingVerifications.set(peer, merged)
  }

  private async drainPendingVerifications(peer: BareJID): Promise<void> {
    const ctx = this.ctx
    // CLAIM the entries up front. Verification is async, and two drains can
    // overlap (a decrypt-triggered refresh racing a `+notify` key change).
    // Without claiming, both would verify the SAME entry and each report an
    // upgrade — duplicate security-context updates for one message. Taking the
    // list out of the map makes concurrent drains operate on disjoint sets.
    const entries = this.pendingVerifications.get(peer)
    if (!ctx || !entries || entries.length === 0) return
    this.pendingVerifications.delete(peer)

    // No verifier material at all for this peer → nothing can be re-verified
    // yet. Retain non-expired entries for a future drain rather than rejecting.
    if ((this.peerKeys.get(peer) ?? []).length === 0) {
      const now = this.now()
      this.restorePendingVerifications(
        peer,
        entries.filter((e) => e.expiresAt > now),
      )
      return
    }

    const now = this.now()
    const remaining: PendingVerification[] = []
    for (const entry of entries) {
      if (entry.expiresAt <= now) continue
      // Re-select the verifier set against the entry's OWN eligibility time, so
      // a signer key that was active/eligible at receipt still verifies after it
      // is later retired (spec §Retained certs).
      const eligibilityTime = new Date(entry.receivedAt)
      try {
        const output = await this.decryptWithOwnKey(
          ctx.account.jid,
          entry.ciphertext,
          this.getEligibleVerifierPublics(peer, eligibilityTime),
        )
        if (output.plaintext !== entry.plaintext) continue
        // Signer's cert still not in our set (an uncached device): keep the
        // entry pending, do NOT reject — the signing key may still arrive.
        if (output.signatureStatus === 'missing-key') {
          remaining.push(entry)
          continue
        }
        if (output.signatureStatus === 'verified') {
          // Bake trust with the SAME eligibility time used for verifier
          // selection (blocker #1(f)) — else a deferred live message verified
          // via receivedAt < inactiveAt would re-bake as a live context and
          // stay untrusted. Self-outgoing entries use the own-keyset builder.
          const securityContext = entry.isSelfOutgoing
            ? this.buildSelfOutgoingSecurityContext(output, eligibilityTime)
            : this.buildInboundSecurityContext(peer, output, eligibilityTime)
          ctx.reportSecurityContextUpdate({
            peer,
            messageId: entry.messageId,
            securityContext,
          })
          continue
        }
        // Case D: 'bad' | 'none' — key now available but the signature is a
        // genuine failure. Reject and expunge the optimistically delivered body.
        ctx.reportSecurityContextUpdate({
          peer,
          messageId: entry.messageId,
          securityContext: {
            protocolId: OPENPGP_DESCRIPTOR.id,
            trust: 'rejected',
            notes: ['Signature did not verify against sender key'],
          },
          body: '[Message rejected: invalid signature]',
        })
        continue
      } catch (err) {
        ctx.logger.debug(
          `${this.pluginName()}: re-verify for ${peer}/${entry.messageId} failed: ${formatError(err)}`,
        )
        // A transient fault (e.g. IPC timeout, backend panic) tells us nothing
        // about the signature — rejecting here would clobber an optimistically
        // delivered, possibly-valid message permanently. Keep the entry so the
        // next drain (triggered by a future key change) can retry. Only a
        // permanent error means the ciphertext itself is unrecoverable.
        const { kind } = classifyBoundaryError(err)
        if (kind === 'transient') {
          remaining.push(entry)
          continue
        }
        ctx.reportSecurityContextUpdate({
          peer,
          messageId: entry.messageId,
          securityContext: {
            protocolId: OPENPGP_DESCRIPTOR.id,
            trust: 'rejected',
            notes: ['Re-verification failed'],
          },
          body: '[Message rejected: invalid signature]',
        })
        continue
      }
    }
    this.restorePendingVerifications(peer, remaining)
  }

  private buildInboundSecurityContext(
    peer: BareJID,
    output: DecryptOutput,
    eligibilityTime?: Date,
  ): SecurityContext {
    // Fingerprints eligible to grant trust for THIS message: the active
    // partition always, plus any inactive cert eligible at `eligibilityTime`
    // (archive/deferred). A live message (`eligibilityTime` undefined) ⇒ active
    // only, so a retired key never grants trust to fresh traffic. This is the
    // SAME set used to pick the verifier certs, so verification and trust can
    // never disagree (blocker #1(f)).
    const eligiblePublics = this.getEligibleVerifierPublics(peer, eligibilityTime)
    const eligibleFps = (this.peerKeys.get(peer) ?? [])
      .filter((c) => eligiblePublics.includes(c.publicArmored))
      .map((c) => c.fingerprint)
    const hasCert = eligibleFps.length > 0
    const signerEligible =
      !!output.signerFingerprint &&
      eligibleFps.some((fp) => fingerprintsEqual(fp, output.signerFingerprint!))
    // A valid signature from an eligible key is `verified` or `tofu`, whatever
    // the user decided about that key. A refusal is a decision the user can
    // change later, so the app applies it when it shows the message, from the
    // signing fingerprint kept here; `untrusted` stays for a signature that
    // did not verify or came from an ineligible key.
    let trust: SecurityContext['trust']
    if (output.signatureVerified && signerEligible) {
      trust = this.trustRecords.isVerified(peer, output.signerFingerprint!) ? 'verified' : 'tofu'
    } else {
      trust = 'untrusted'
    }

    const notes: string[] = []
    if (!output.signatureVerified) {
      notes.push(hasCert ? 'Signature did not verify' : 'Sender key not cached — signature not checked')
    } else if (!signerEligible) {
      notes.push('Signature verified but signer is not in the eligible key set')
    }

    return {
      protocolId: OPENPGP_DESCRIPTOR.id,
      trust,
      ...(notes.length > 0 && { notes }),
      ...(output.signerFingerprint && { fingerprint: output.signerFingerprint }),
    }
  }

  /**
   * Trust evaluation for a self-outgoing ciphertext (sent carbon or
   * MAM-replayed self-entry). The signer is us. The local (this-device) key is
   * authoritative — a verified signature matching `ownBundle` earns `verified`.
   * Any OTHER own-announced key (a sibling device under distinct-key
   * multi-client — the Gajim-alongside-Fluux case) is trusted via the SAME
   * eligible-keyset rule as an inbound message from our own JID (BTBV: `tofu`
   * unless the user verified that sibling key; inactive-for-live → `untrusted`).
   */
  private buildSelfOutgoingSecurityContext(
    output: DecryptOutput,
    eligibilityTime?: Date,
  ): SecurityContext {
    const ownJid = getBareJid(this.requireCtx().account.jid)
    if (
      output.signatureVerified &&
      output.signerFingerprint &&
      this.ownBundle &&
      fingerprintsEqual(this.ownBundle.fingerprint, output.signerFingerprint)
    ) {
      return {
        protocolId: OPENPGP_DESCRIPTOR.id,
        trust: 'verified',
        fingerprint: output.signerFingerprint,
      }
    }
    // A sibling own-announced key: evaluate exactly like an inbound message
    // from our own JID keyset, sharing the eligibility time so verifier
    // selection and trust never disagree.
    return this.buildInboundSecurityContext(ownJid, output, eligibilityTime)
  }

  private unwrapOrRethrow(plaintext: string) {
    try {
      return unwrapSigncrypt(plaintext)
    } catch (err) {
      if (err instanceof SigncryptEnvelopeError) {
        throw new E2EEPluginError(
          'permanent',
          `envelope-${err.code}`,
          `${this.pluginName()}: signcrypt envelope rejected: ${err.message}`,
          err,
        )
      }
      throw err
    }
  }

  protected toPluginError(op: string, err: unknown): E2EEPluginError {
    if (err instanceof E2EEPluginError) return err
    const { kind, code } = classifyBoundaryError(err)
    const detail = err instanceof Error ? err.message : String(err)
    return new E2EEPluginError(kind, code, `${this.pluginName()}: ${op}: ${detail}`, err)
  }

  protected pluginName(): string {
    return 'OpenPGPPluginBase'
  }

  protected requireCtx(): PluginContext {
    if (!this.ctx) throw new Error(`${this.pluginName()}: not initialized`)
    return this.ctx
  }

  /** Override the clock for TTL tests. @internal */
  _setClockForTesting(fn: () => number): void {
    this.now = fn
  }
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

function extractPeer(handle: ConversationHandle): BareJID {
  const state = handle.state as { peer?: BareJID } | undefined
  const peer = state?.peer
  if (!peer) throw new Error('OpenPGPPluginBase: conversation handle is missing peer JID')
  return peer
}

function isPreconditionNotMet(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as {
    condition?: string
    application?: { name?: string } | null
    element?: {
      getChild?: (name: string, xmlns?: string) => unknown
    } | null
  }
  if (e.condition === 'precondition-not-met') return true
  if (e.application?.name === 'precondition-not-met') return true
  const errorEl = e.element
  if (errorEl?.getChild) {
    const hit = errorEl.getChild(
      'precondition-not-met',
      'http://jabber.org/protocol/pubsub#errors',
    )
    if (hit) return true
  }
  return false
}

function parseAdvertisedFingerprints(items: PEPItem[], strict = false): string[] {
  const fingerprints: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const list = item.payload
    if (list.name !== 'public-keys-list' || list.attrs?.xmlns !== OX_NAMESPACE) {
      if (strict) throw new Error('Unrecognized OpenPGP key list')
      continue
    }
    for (const child of list.children) {
      if (typeof child === 'string' && !child.trim()) continue
      const fp = typeof child !== 'string' && child.name === 'pubkey-metadata' &&
        (!strict || !child.attrs?.xmlns || child.attrs.xmlns === OX_NAMESPACE)
        ? firstAttr(child.attrs, ['v6-fingerprint', 'v4-fingerprint']) : null
      if (strict && (!fp || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(normalizeFingerprint(fp)))) {
        throw new Error('Malformed OpenPGP key metadata')
      }
      if (!fp) continue
      const normalized = normalizeFingerprint(fp)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      fingerprints.push(fp)
    }
  }
  return fingerprints
}

function peerCertSetsEqual(a: CachedPeerCert[], b: CachedPeerCert[]): boolean {
  if (a.length !== b.length) return false
  const byFingerprint = new Map(a.map((cert) => [normalizeFingerprint(cert.fingerprint), cert]))
  if (byFingerprint.size !== b.length) return false
  return b.every((cert) => {
    const previous = byFingerprint.get(normalizeFingerprint(cert.fingerprint))
    return previous !== undefined &&
      previous.publicArmored === cert.publicArmored &&
      previous.keychainBacked === cert.keychainBacked &&
      previous.createdAt === cert.createdAt &&
      previous.active === cert.active &&
      previous.inactiveAt === cert.inactiveAt
  })
}

function parsePublicKeyDataItem(payload: XMLElementData): string | null {
  if (payload.name !== 'pubkey' || payload.attrs?.xmlns !== OX_NAMESPACE) return null
  for (const child of payload.children) {
    if (typeof child === 'string') continue
    if (child.name !== 'data') continue
    const encoded = firstText(child)
    if (encoded) return base64DecodeOpenPgpBlock(encoded, 'PGP PUBLIC KEY BLOCK')
  }
  return null
}

function parseSecretKeyBackupItem(payload: XMLElementData): string | null {
  if (payload.name !== 'secretkey' || payload.attrs?.xmlns !== OX_NAMESPACE) return null
  const encoded = firstText(payload)
  return encoded ? base64DecodeOpenPgpBlock(encoded, 'PGP MESSAGE') : null
}

/**
 * `item-not-found` is the only IQ error condition that means "this node was
 * never created", i.e. the user has genuinely never published a backup.
 * ejabberd and Prosody both return it for an absent node. Every other
 * failure (timeout, transport down, permission, internal error) leaves the
 * question open and must NOT collapse to "no backup".
 *
 * The IQ caller surfaces XMPP conditions inside the Error message; the
 * codebase convention is to substring-match the condition name. Mirrors
 * `secretKeyProbe.ts`, which established these semantics for the
 * plugin-less toggle-on path.
 */
function isItemNotFoundError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return message.includes('item-not-found')
}

function firstAttr(
  attrs: Record<string, unknown> | undefined,
  names: readonly string[],
): string | null {
  if (!attrs) return null
  for (const name of names) {
    const v = attrs[name]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return null
}

function firstText(el: XMLElementData): string | null {
  const child = el.children[0]
  return typeof child === 'string' ? child : null
}

/**
 * XEP-0373 carries raw OpenPGP packet bytes in XML as Base64, not ASCII armor.
 * Our crypto backends still exchange armored strings internally, so this is
 * the boundary adapter in both directions.
 */
function base64EncodeOpenPgpBlock(armored: string): string {
  const raw = dearmorOpenPgpBlock(armored)
  if (!raw) throw new Error('Expected an ASCII-armored OpenPGP block')
  return bytesToBase64(raw)
}

function base64DecodeOpenPgpBlock(encoded: string, blockType: string): string {
  const raw = base64ToBytes(encoded)
  return armorOpenPgpBlock(raw, blockType)
}

function openPgpBlocksEqual(a: string, b: string): boolean {
  const aRaw = dearmorOpenPgpBlock(a)
  const bRaw = dearmorOpenPgpBlock(b)
  if (aRaw && bRaw) return bytesEqual(aRaw, bRaw)
  return a.trim() === b.trim()
}

/**
 * Two certs share the same key material when their component fingerprints —
 * the primary plus every subkey — match. Fingerprints are immutable identifiers
 * of key packets, so re-signing (expiry stripped, packets reordered) leaves
 * them untouched while a rotation adds a new subkey fingerprint. Order- and
 * case-insensitive so the two OpenPGP backends' differing hex casing can't
 * fabricate a difference.
 */
function sameComponentFingerprints(a: CertValidation, b: CertValidation): boolean {
  const componentKey = (v: CertValidation): string =>
    [v.fingerprint, ...v.subkeyFingerprints].map(normalizeFingerprint).sort().join('|')
  return componentKey(a) === componentKey(b)
}

function dearmorOpenPgpBlock(armored: string): Uint8Array | null {
  const normalized = armored.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const beginIndex = lines.findIndex((line) => /^-----BEGIN PGP [^-]+-----$/.test(line.trim()))
  if (beginIndex < 0) return null
  const endIndex = lines.findIndex(
    (line, index) => index > beginIndex && /^-----END PGP [^-]+-----$/.test(line.trim()),
  )
  if (endIndex < 0) return null

  const body: string[] = []
  let afterHeaders = false
  for (let i = beginIndex + 1; i < endIndex; i++) {
    const line = lines[i].trim()
    if (!afterHeaders) {
      if (line === '') afterHeaders = true
      continue
    }
    if (line === '') continue
    if (line.startsWith('=')) break
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(line)) return null
    body.push(line)
  }
  if (body.length === 0) return null
  return base64ToBytes(body.join(''))
}

function armorOpenPgpBlock(raw: Uint8Array, blockType: string): string {
  const body = wrapBase64(bytesToBase64(raw))
  return `-----BEGIN ${blockType}-----\n\n${body}\n=${crc24Base64(raw)}\n-----END ${blockType}-----`
}

function base64ToBytes(encoded: string): Uint8Array {
  const clean = encoded.replace(/\s+/g, '')
  if (clean.length === 0 || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    throw new Error('invalid base64 OpenPGP payload')
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'))
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64')
  return btoa(bytesToBinaryString(bytes))
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function bytesToBinaryString(bytes: Uint8Array): string {
  const chunks: string[] = []
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return chunks.join('')
}

function wrapBase64(input: string): string {
  const lines: string[] = []
  for (let i = 0; i < input.length; i += 64) lines.push(input.slice(i, i + 64))
  return lines.join('\n')
}

function crc24Base64(bytes: Uint8Array): string {
  const crc = crc24(bytes)
  return bytesToBase64(
    new Uint8Array([(crc >> 16) & 0xff, (crc >> 8) & 0xff, crc & 0xff]),
  )
}

function crc24(bytes: Uint8Array): number {
  let crc = 0xb704ce
  for (const byte of bytes) {
    crc ^= byte << 16
    for (let i = 0; i < 8; i++) {
      crc <<= 1
      if ((crc & 0x1000000) !== 0) crc ^= 0x1864cfb
    }
  }
  return crc & 0xffffff
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
