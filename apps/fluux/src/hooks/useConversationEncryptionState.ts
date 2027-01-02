import { useCallback, useEffect, useMemo, useState } from 'react'
import { isE2EEPluginError, useConnectionStatus, useXMPPContext } from '@fluux/sdk'
import type { ConversationSecurity, E2EEManager, PeerIdentity, PeerIdentityGroup, TrustState } from '@fluux/sdk'
import type { EncryptionUnavailableReason } from '@/e2ee/encryptionSendError'
import { OMEMO_ID } from '@/e2ee/omemoProtocolPreference'
import { platform } from '@/platform'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'

/** Why an identity or certificate cannot receive messages, as the SDK reports it. */
export interface EncryptionProblem {
  id: string
  code: string
  detail: string
}

/** One method's keys. `retry` asks again for a method whose keys could not be read and that has none saved. */
export type ContactKeyGroup = PeerIdentityGroup & { retry?: () => void }

/**
 * Per-conversation encryption status surfaced to the composer chip, the
 * header shield and the Security tab. The SDK computes it from the registered
 * protocols. The app also tracks whether those protocols are ready.
 *
 * - `disabled`    — encryption is off, disconnected or handled by the room UI.
 * - `checking`    — waiting for the SDK to answer for this conversation.
 * - `encrypted`   — messages are encrypted. `trust` is the SDK's aggregate over
 *                   the keys that receive messages. `fingerprint` is the key
 *                   shown to the user (the one in use, or the first of several).
 *                   `isNew` marks a contact met recently and not verified;
 *                   `partlyVerified` a contact with a verified key whose
 *                   messages also go to a key that is not verified.
 *                   `waiting` counts the keys that receive nothing until the
 *                   user approves them (a verified contact's new keys), and
 *                   `pending` those of them that wait for the protocol to
 *                   finish preparing its trust data instead.
 *                   `canVerify` and `canClearVerification` say whether the
 *                   protocol accepts that decision for this contact now.
 * - `blocked`       — retired: no protocol produces it any more. Kept for the
 *                     surfaces that still draw it.
 * - `unsupported`   — no registered protocol can encrypt to this contact.
 *                     Composer falls back to plaintext. `needsDecision` marks a
 *                     contact whose keys all wait for the user's decision:
 *                     nothing can be sent then (see {@link encryptionSendBlock});
 *                     `waiting` and `pending` count them as for `encrypted`;
 *                     `listError` marks keys that could not be read, with a way
 *                     to ask again. `groups` lists the keys known meanwhile.
 *                     `plaintextBlocked`, here and in `rejected`, marks a contact whose
 *                     OpenPGP key was known before, so the send policy refuses to write
 *                     to them unencrypted.
 * - `listUnavailable` — sending waits for a new read; `reason` distinguishes changing registrations from unreadable keys.
 *                     Here and in `checking`, `listError` marks keys that could not be read
 *                     while another enabled method has not started.
 * - `rejected`      — keys exist but none can receive messages; `reasons`
 *                     carries one entry per problem so the UI can explain.
 *                     `distrusted` marks a contact whose usable keys the user
 *                     all refused: nothing can be sent then.
 *                     `listError` marks a check that could not finish, with a way to ask
 *                     again: what happens to messages is not known then.
 * - `plaintextForced` — user has explicitly disabled encryption for
 *                     this conversation.
 * - `keyLocked`     — encryption would be used, but the local private key is
 *                     locked (web session passphrase not yet entered).
 */
export type ConversationEncryptionState =
  | { kind: 'disabled' }
  | { kind: 'checking'; listError?: { retry: () => void } }
  | { kind: 'plaintextForced'; loading?: boolean; groups?: ContactKeyGroup[]; listError?: { retry: () => void } }
  | {
      kind: 'encrypted'
      protocolId: string
      displayName: string
      fingerprint?: string
      /** The key a trust decision applies to; set with `canVerify` or `canClearVerification`. */
      identityId?: string
      /** Every method's keys for this contact, for the Security tab's list. */
      groups?: ContactKeyGroup[]
      /** The keys could not be listed this time; the conversation is encrypted all the same. */
      listError?: { retry: () => void }
      trust: TrustState
      isNew?: true
      partlyVerified?: true
      /** How many keys receive nothing until the user approves them. */
      waiting?: number
      /** How many of the waiting keys wait for the protocol's trust data instead. */
      pending?: number
      canVerify?: true
      canClearVerification?: true
    }
  | { kind: 'blocked'; pinnedFingerprint: string; advertisedFingerprint: string }
  | {
      kind: 'unsupported'
      protocolId?: string
      groups?: ContactKeyGroup[]
      needsDecision?: true
      waiting?: number
      pending?: number
      listError?: { retry: () => void }
      plaintextBlocked?: true
    }
  | { kind: 'listUnavailable'; reason?: EncryptionUnavailableReason; groups?: ContactKeyGroup[]; retry?: () => void; listError?: { retry: () => void } }
  | { kind: 'rejected'; reasons: EncryptionProblem[]; groups?: ContactKeyGroup[]; distrusted?: true; plaintextBlocked?: true; listError?: { retry: () => void } }
  | { kind: 'keyLocked'; fingerprint?: string; groups?: ContactKeyGroup[]; listError?: { retry: () => void } }

/**
 * Whether every key that receives nothing waits only for the protocol to
 * finish preparing its trust data (`pending`), not for the user's decision.
 */
export function waitsOnlyForTrustData(state: { waiting?: number; pending?: number }): boolean {
  return (state.pending ?? 0) > 0 && state.pending === state.waiting
}

/** Whether a key of the method in use receives nothing because it is only offered a weaker version of the protocol. */
export function hasDowngradedKey(state: ConversationEncryptionState): boolean {
  // Keys that could not be read this time may be offered the newer version again.
  return state.kind !== 'listUnavailable' && 'groups' in state && !!state.groups?.some((group) =>
    group.inUse && group.identities.some((identity) => identity.notUsedReason === 'protocol-downgrade'))
}

/**
 * Why nothing can be sent to this contact now, if so: every key waits for the
 * user's decision, every key waits for the protocol to finish preparing its
 * trust data, the device list cannot be read, or the user refused every key. The SDK then refuses to encrypt
 * and never sends plaintext, so a send must not start, nor an upload.
 */
export function encryptionSendBlock(
  state: ConversationEncryptionState,
): 'awaiting-decision' | 'trust-pending' | 'distrusted' | 'list-unavailable' | null {
  if (state.kind === 'listUnavailable') return 'list-unavailable'
  if (state.kind === 'unsupported' && state.needsDecision) {
    return waitsOnlyForTrustData(state) ? 'trust-pending' : 'awaiting-decision'
  }
  if (state.kind === 'rejected' && state.distrusted) return 'distrusted'
  return null
}

/** The identity to show for a conversation: the one in use, or the first of several in use. */
function shownIdentity(identities: PeerIdentity[]): PeerIdentity | undefined {
  return identities.find((i) => i.usedForEncryption)
}

async function resolveState(manager: E2EEManager, peer: string, retry: () => void, onPlaintext: () => void): Promise<ConversationEncryptionState> {
  const listFailed: ConversationEncryptionState = { kind: 'unsupported', listError: { retry } }
  const listUnavailable = (groups: ContactKeyGroup[]): ConversationEncryptionState => ({ kind: 'listUnavailable', groups, retry })
  /** Leaves out `chosen` when its read failed with no saved keys: the conversation's own state reports that one. */
  const readGroups = async (chosen?: string): Promise<ContactKeyGroup[]> =>
    (await manager.listPeerIdentities(peer)).flatMap((group): ContactKeyGroup[] => {
      if (!group.listUnavailable || group.identities.length > 0) return [group]
      return group.protocolId === chosen ? [] : [{ ...group, retry }]
    })
  /**
   * For a contact no method can encrypt to: whether OpenPGP remembers a key of theirs, so the send
   * policy refuses plaintext. Reads local records only. A history that cannot be read adds a retry and
   * keeps the state: a share starts no upload for a `rejected` contact.
   */
  const withHistory = async (
    state: Extract<ConversationEncryptionState, { kind: 'unsupported' | 'rejected' }>,
  ): Promise<ConversationEncryptionState> => {
    try {
      return await manager.getPlugin('openpgp')?.hasPriorTrust?.(peer) ? { ...state, plaintextBlocked: true } : state
    } catch {
      return { ...state, listError: { retry } }
    }
  }
  const security: ConversationSecurity = await manager.getConversationSecurity({ kind: 'direct', peer })
  switch (security.kind) {
    case 'plaintextForced': {
      onPlaintext()
      const groups = await readGroups().catch((): ContactKeyGroup[] => [])
      return {
        kind: 'plaintextForced',
        groups,
        ...(groups.some((group) => group.listUnavailable && !group.retry) ? { listError: { retry } } : {}),
      }
    }
    case 'unsupported':
      return security.listUnavailable ? listFailed : withHistory({ kind: 'unsupported' })
    case 'needsDecision': {
      // Nothing can receive messages yet, but the person can still decide on each key.
      const groups = await readGroups(security.protocolId)
      // The group is missing when its listing failed this time; that is a failure to retry.
      const group = groups.find((g) => g.protocolId === security.protocolId)
      if (group?.listUnavailable) return listUnavailable(groups)
      if (!group) return listFailed
      return {
        kind: 'unsupported',
        needsDecision: true,
        protocolId: security.protocolId,
        groups,
        ...(security.waiting > 0 ? { waiting: security.waiting } : {}),
        ...(security.pending > 0 ? { pending: security.pending } : {}),
      }
    }
    case 'unusable': {
      if (security.problems.some((p) => p.code === 'list-unavailable')) {
        return listUnavailable(await readGroups(security.protocolId).catch(() => []))
      }
      // The SDK could not read the keys: say so and offer another try, not "no encryption" or "invalid".
      // A protocol was chosen for this contact, so messages and attachments still go out encrypted
      // with it: keep the conversation encrypted rather than let an upload fall back to plaintext.
      if (security.problems.some((p) => p.code === 'listing-failed')) {
        return { kind: 'encrypted', protocolId: security.protocolId, displayName: security.displayName, trust: 'unknown', groups: [], listError: { retry } }
      }
      // The chosen method lists no key: it could not read one, and refuses to send meanwhile.
      if (security.problems.length === 0) return listFailed
      // The reasons are known already; the rows are a bonus if the listing fails.
      const groups = await readGroups(security.protocolId).catch((): ContactKeyGroup[] => [])
      if (groups.some((g) => g.protocolId === security.protocolId && g.listUnavailable)) return listUnavailable(groups)
      const rejected = { kind: 'rejected' as const, reasons: security.problems, ...(groups.length > 0 ? { groups } : {}) }
      // Keys the user refused are still the contact's keys: the protocol stays chosen
      // and refuses to send, so the conversation never falls back to plaintext.
      if (security.problems.some((p) => p.code === 'distrusted')) return { ...rejected, distrusted: true }
      if (groups.length > 0 && !groups.some((group) => group.inUse)) return withHistory(rejected)
      if (groups.some((group) => group.inUse && group.protocolId === OMEMO_ID)) return rejected
      // OpenPGP stays chosen beside rejected certificates only while another key could not be read.
      return { ...rejected, listError: { retry } }
    }
    case 'locked': {
      // The conversation is locked whatever the listing says; a missing group only adds a list error.
      const groups = await readGroups(security.protocolId).catch((): ContactKeyGroup[] => [])
      const group = groups.find((g) => g.protocolId === security.protocolId)
      return {
        kind: 'keyLocked',
        fingerprint: group && shownIdentity(group.identities)?.fingerprint,
        groups,
        ...(group ? {} : { listError: { retry } }),
      }
    }
    case 'encrypted': {
      // Keep protective rendering, but don’t confirm a method unless both reads agree.
      const groups = await readGroups(security.protocolId).catch((): ContactKeyGroup[] => [])
      const group = groups.find((g) => g.protocolId === security.protocolId)
      if (group?.listUnavailable) return listUnavailable(groups)
      const used = group?.identities.filter((i) => i.usedForEncryption) ?? []
      const shown = shownIdentity(group?.identities ?? [])
      // A decision is offered only for a contact with exactly one key in use.
      const only = used.length === 1 ? used[0] : undefined
      return {
        kind: 'encrypted',
        protocolId: security.protocolId,
        displayName: security.displayName,
        trust: security.trust,
        groups,
        ...(group?.inUse ? {} : { listError: { retry } }),
        ...((security.fingerprint ?? shown?.fingerprint) ? { fingerprint: security.fingerprint ?? shown?.fingerprint } : {}),
        ...(only ? { identityId: only.id } : {}),
        ...(security.isNew ? { isNew: true as const } : {}),
        ...(security.partlyVerified ? { partlyVerified: true as const } : {}),
        ...(security.waiting > 0 ? { waiting: security.waiting } : {}),
        ...(security.pending > 0 ? { pending: security.pending } : {}),
        ...(only?.allowedDecisions.includes('verified') ? { canVerify: true as const } : {}),
        ...(only?.allowedDecisions.includes('tofu') && only.trust === 'verified' ? { canClearVerification: true as const } : {}),
      }
    }
  }
}

/**
 * Hook powering the composer's encryption chip. Asks the SDK's
 * E2EEManager for the conversation's security whenever the conversation
 * changes, and again whenever the manager reports that a peer's keys, a trust
 * decision or the own key's lock changed. The manager probes and caches, so a
 * repeated question is cheap.
 *
 * Room encryption has a separate membership and device coverage check.
 */
export function useConversationEncryptionState(
  peerJid: string | null,
  conversationType: 'chat' | 'groupchat',
): ConversationEncryptionState {
  // Subscribe via the narrow useConnectionStatus (status/jid/error) rather than
  // useConnection (~16 fields). This hook is mounted per active conversation and
  // reads only `status`, so the broad subscription re-rendered the encryption chip
  // on unrelated connection churn (ownAvatar, reconnectAttempt, serverInfo, ...).
  const { status } = useConnectionStatus()
  const { client } = useXMPPContext()
  const pgp = useEncryptionSettingsStore(s => s.openpgpEnabled)
  const omemo = useEncryptionSettingsStore(s => s.omemoEnabled)
  const omemoReady = useEncryptionSettingsStore(s => s.omemoRegistered)
  const pgpError = useEncryptionSettingsStore(s => s.registrationError?.code)
  const omemoError = useEncryptionSettingsStore(s => s.omemoRegistrationError?.code)
  // Changes when a plugin finishes registering, so the question is asked again
  // after async plugin init instead of staying `disabled`.
  const pluginRegisteredAt = useEncryptionSettingsStore((s) => s.pluginRegisteredAt)
  const online = status === 'online'

  // Narrow dep from `client` (which some consumers re-create per render,
  // and every test mock re-creates per render) down to the one stable handle
  // we read. The manager keeps its reference for the session.
  const e2eeManager = client.e2ee ?? null

  const direct = (pgp || omemo) && conversationType === 'chat' && !!peerJid
  const applicable = direct && online && !!e2eeManager
  const [revision, setRevision] = useState(0)
  // Even the same peer and manager need a fresh answer after reconnect or unlock.
  const query = useMemo(() => ({
    applicable, e2eeManager, peerJid, pluginRegisteredAt, revision, pgp, omemo, omemoReady, pgpError, omemoError,
  }), [applicable, e2eeManager, peerJid, pluginRegisteredAt, revision, pgp, omemo, omemoReady, pgpError, omemoError])
  const [answer, setAnswer] = useState<{ query: typeof query; state: ConversationEncryptionState } | null>(null)
  const retry = useCallback(() => setRevision((r) => r + 1), [])

  useEffect(() => {
    if (!applicable || !e2eeManager || !peerJid) return
    return e2eeManager.onConversationSecurityChanged((changed) => {
      if (changed === null || changed === peerJid) setRevision((r) => r + 1)
    })
  }, [applicable, e2eeManager, peerJid])

  useEffect(() => {
    if (!query.applicable || !query.e2eeManager || !query.peerJid) return
    let cancelled = false
    void resolveState(query.e2eeManager, query.peerJid, retry, () => {
      if (!cancelled) setAnswer({ query, state: { kind: 'plaintextForced', loading: true } })
    }).then(
      (state) => {
        if (!cancelled) setAnswer({ query, state })
      },
      // A failed question is not a correctness signal: we just cannot encrypt right now.
      (error: unknown) => {
        if (cancelled) return
        const state: ConversationEncryptionState = isE2EEPluginError(error) && error.code === 'strategy-unavailable'
          ? { kind: 'listUnavailable', reason: error.code, retry }
          : { kind: 'unsupported', listError: { retry } }
        setAnswer({ query, state })
      },
    )
    return () => {
      cancelled = true
    }
  }, [query, retry])

  if (direct && (status === 'reconnecting' || status === 'verifying' || status === 'connecting')) return { kind: 'checking' }
  if (!applicable || !e2eeManager) return { kind: 'disabled' }
  if (answer?.query !== query) return { kind: 'checking' }
  const { state } = answer
  // Absence of a route is conclusive only once enabled plugins have started.
  // Keep explicit plaintext choices and a usable alternative protocol intact.
  const noRoute = (state.kind === 'unsupported' && !state.needsDecision) || state.kind === 'listUnavailable'
  const waitingPgp = noRoute && pgp && !e2eeManager.getPlugin('openpgp')
  const waitingOmemo = omemo && !omemoReady && (noRoute || (state.kind === 'encrypted' && state.protocolId === OMEMO_ID))
  if (waitingPgp || waitingOmemo) {
    // A method that has not started hides the route, not the retry for keys another one could not read.
    const unread = state.kind === 'unsupported' ? state.listError?.retry
      : state.kind === 'listUnavailable' && !state.reason ? state.retry : undefined
    const listError = unread && { listError: { retry: unread } }
    const errors = [waitingPgp && pgpError, waitingOmemo && omemoError]
    if (!errors.some(Boolean)) return { kind: 'checking', ...listError }
    const keychain = platform().os === 'macos' && errors.some(code =>
      code === 'e2ee-keychain-refused' || code === 'e2ee-keychain-unavailable')
    if (errors.includes('e2ee-profile-busy')) return { kind: 'listUnavailable', reason: 'profile-busy', ...listError }
    if (errors.includes('e2ee-keys-unconfirmed')) return { kind: 'listUnavailable', reason: 'keys-unconfirmed', ...listError }
    return { kind: 'listUnavailable', reason: keychain ? 'keychain' : 'registration', ...listError }
  }
  return state
}
