import { useEffect, useRef, useState, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Check, Lock, AlertTriangle, Trash2, CloudUpload, CloudDownload, RefreshCw, Info, ChevronDown, ChevronRight, FileDown, FileUp, ShieldCheck } from 'lucide-react'
import { Toggle } from '@/components/ui/Toggle'
import { SettingsSection } from '@/components/ui/SettingsSection'
import { SettingsDisclosure } from '@/components/ui/SettingsDisclosure'
import { useConnection, useXMPPContext, getBareJid, getStorageScopeJid, isE2EEPluginError } from '@fluux/sdk'
import { useEncryptionSettingsStore, type KeyRetry } from '@/stores/encryptionSettingsStore'
import { retryKeychainAccess, keychainFailure, profileAccessMessage } from '@/e2ee/keychainAccess'
import { registerE2EEPlugins, unregisterE2EEPlugins } from '@/e2ee/registerPlugins'
import {
  deleteOwnKey,
  type OwnKeyDeletionPlugin,
  parseArmorPassphraseFormat,
  isKeyLocked,
} from '@fluux/openpgp-plugin'
import { useToastStore } from '@/stores/toastStore'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { DeleteOpenpgpKeyDialog } from '@/components/DeleteOpenpgpKeyDialog'
import { BackupPassphraseDialog } from '@/components/BackupPassphraseDialog'
import { readBackupStatus, readBackupHoldsOtherKey, type BackupStatusReads } from './openPgpBackupStatus'
import { RestorePassphraseDialog } from '@/components/RestorePassphraseDialog'
import { BackupRecoveryDialog } from '@/components/BackupRecoveryDialog'
import type { E2EEManager } from '@fluux/sdk'
import { IdentityChoiceDialog } from '@/components/IdentityChoiceDialog'
import { OwnKeyConflictBanner } from '@/components/OwnKeyConflictBanner'
import { TrustStateCompromisedBanner } from '@/components/TrustStateCompromisedBanner'
import { useWebUnlockDialogStore } from '@/stores/webUnlockDialogStore'
import { KeyPickerDialog } from '@/components/KeyPickerDialog'
import { KeychainRetryOffer } from '@/components/KeychainRetryPanel'
import type { KeyBundle, BackupProbeResult, BackupStatus, BackupContext, KeyInstallOptions } from '@fluux/openpgp-plugin'
import {
  probeRemoteIdentityState,
  pepReaderFor,
  identityChoiceFromProbe,
  SecretKeyBackupProbeError,
} from '@fluux/openpgp-plugin'
import { platform } from '@/platform'
import { useWebKeyLocked } from '@/hooks/useWebKeyLocked'

type PluginStatus =
  | 'recovery-needed'
  | 'disabled'
  | 'locked'
  | 'generating'
  | 'checking'
  | 'ready'
  | 'waiting-online'
  | 'generation-failed'
  | 'registration-failed'

/**
 * If the Rust-side key generation doesn't produce a fingerprint within this
 * window the plugin almost certainly failed (IPC error, panic, unwired
 * command) — surface a clear error instead of a forever-spinning placeholder.
 * 60s is generous; even the slow RustCrypto backend completes in <10s on
 * target hardware.
 */
const GENERATION_TIMEOUT_MS = 60_000

/**
 * Copy for the pre-publish confirmation. Publishing always overwrites the
 * server blob AND always mints a fresh passphrase. Every variant names the
 * consequence without claiming facts the probe/record did not establish.
 *   own         — the backup is the confirmed file for this key; its saved code stops working.
 *   foreign     — the backup is known to hold another key (record or check); its saved code stops working.
 *   unknown     — presence could not be checked; warn about possible replacement.
 *   unconfirmed — presence is known (changed, out of date or no record), but its identity is not.
 */
const BACKUP_CONFIRM_KEYS = {
  own: {
    title: 'settings.encryption.backupReplaceOwnTitle',
    message: 'settings.encryption.backupReplaceOwnMessage',
    action: 'settings.encryption.backupReplaceOwnAction',
  },
  foreign: {
    title: 'settings.encryption.backupConflictTitle',
    message: 'settings.encryption.backupConflictMessage',
    action: 'settings.encryption.backupConflictAction',
  },
  unknown: {
    title: 'settings.encryption.backupReplaceUnknownTitle',
    message: 'settings.encryption.backupReplaceUnknownMessage',
    action: 'settings.encryption.backupReplaceUnknownAction',
  },
  unconfirmed: {
    title: 'settings.encryption.backupReplaceUnknownTitle',
    message: 'settings.encryption.backupReplaceUnconfirmedMessage',
    action: 'settings.encryption.backupReplaceUnknownAction',
  },
} as const

type BackupConfirmVariant = keyof typeof BACKUP_CONFIRM_KEYS

/**
 * Server-probe state for the secret-key backup node.
 *
 * `unknown` is deliberately distinct from `absent`: coercing a failed probe
 * to "no backup" would skip the replace confirmation and let a transient
 * network failure overwrite a real backup. Consumers treat `unknown` as "a
 * backup might exist".
 */
type BackupProbeState = 'checking' | BackupProbeResult

/**
 * Settings → Encryption panel.
 *
 * Surfaces the OpenPGP toggle and — when enabled — the account's
 * fingerprint. Purposely minimal: import, export, verification, and
 * rotation are later slices.
 */
export function OpenPgpSettings() {
  const { t } = useTranslation()
  const { status, jid } = useConnection()
  const { client } = useXMPPContext()
  const openpgpEnabled = useEncryptionSettingsStore((s) => s.openpgpEnabled)
  const setOpenpgpEnabled = useEncryptionSettingsStore((s) => s.setOpenpgpEnabled)
  const pluginRegisteredAt = useEncryptionSettingsStore((s) => s.pluginRegisteredAt)
  const registrationError = useEncryptionSettingsStore((s) => s.registrationError)
  const addToast = useToastStore((s) => s.addToast)

  const [recoveryManager, setRecoveryManager] = useState<E2EEManager | null>(null)
  // FLM-304: the standalone keychain retry is asking macOS; the restore entry
  // waits until it reports which key is in use.
  const [keychainRetryBusy, setKeychainRetryBusy] = useState(false)
  const [fingerprint, setFingerprint] = useState<string | null>(null)
  // Native engine only: false when the key's passphrase fell back to a cleartext
  // file on disk (no OS secret service), i.e. the key is not protected at
  // rest. Refreshed whenever the active fingerprint changes.
  const [keychainBacked, setKeychainBacked] = useState<boolean | null>(null)
  const [isCopied, setIsCopied] = useState(false)
  const [isToggling, setIsToggling] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [recoveryNeeded, setRecoveryNeeded] = useState(false)
  const [generationFailed, setGenerationFailed] = useState(false)
  const [showBackupDialog, setShowBackupDialog] = useState(false)
  const [showRestoreDialog, setShowRestoreDialog] = useState(false)
  const [showRotateConfirm, setShowRotateConfirm] = useState(false)
  const [showRotatePassphraseDialog, setShowRotatePassphraseDialog] = useState(false)
  const [isRotating, setIsRotating] = useState(false)
  // Surfaced when the user clicks "Back up to server" while ANY backup
  // already lives on PEP. Publishing overwrites it and mints a fresh
  // passphrase, so the old code stops working either way; the variant
  // decides which consequence we spell out. null = no confirmation open.
  const [backupConfirmVariant, setBackupConfirmVariant] =
    useState<BackupConfirmVariant | null>(null)
  // `checking` until the first read settles. The plugin compares the downloaded backup
  // with the file this device confirmed (FLM-411): confirmed, changed, out of date or
  // unconfirmed when a backup exists; absent or unknown (could not check) otherwise.
  const [backupStatus, setBackupStatus] = useState<'checking' | BackupStatus>('checking')
  // The backup opened with its code but holds another key: shown as the existing mismatch.
  // The file just read holds another primary key: a code check opened it, or the record of that
  // file names one. Read from the plugin together with each status, so it never outlives the file.
  const [backupHoldsOtherKey, setBackupHoldsOtherKey] = useState(false)
  const backupProbe: BackupProbeState = backupStatus === 'checking' || backupStatus === 'absent' || backupStatus === 'unknown'
    ? backupStatus
    : 'present'
  const inSync = backupStatus === 'confirmed'
  // Anything but a confirmed file leaves the backup's identity unknown: it may be another device's
  // or an older one. Status, replacement and rotation share this certainty rule.
  // A backup known to hold another key keeps the older policy: foreign warning, never overwritten by a rotation.
  const backupUnconfirmed = backupProbe === 'present' && !inSync && !backupHoldsOtherKey
  const backupState = backupUnconfirmed ? 'unknown' : backupProbe
  // Set whenever the toggle (or auto-init) detected an existing server-
  // side OpenPGP identity but this device has no local key. The user must
  // resolve via the IdentityChoiceDialog — silent generation is refused
  // both here AND inside WebOpenPGPPlugin.ensureKeyMaterial (defence in
  // depth).
  const [pendingIdentityChoice, setPendingIdentityChoice] = useState<{
    accountJid: string
    serverBackup: BackupProbeResult
    publishedFingerprints: string[]
    reason?: 'no-local-key' | 'local-key-unrecoverable'
  } | null>(null)

  const [backupDescVisible, setBackupDescVisible] = useState(false)
  const [rotateDescVisible, setRotateDescVisible] = useState(false)
  const [dangerZoneExpanded, setDangerZoneExpanded] = useState(false)
  const [showExportFileDialog, setShowExportFileDialog] = useState(false)
  const [showImportFileDialog, setShowImportFileDialog] = useState(false)
  const [pendingImportFileArmored, setPendingImportFileArmored] = useState<string | null>(null)
  const openWebUnlockDialog = useWebUnlockDialogStore((s) => s.openWebUnlockDialog)
  const keyLocked = useWebKeyLocked()
  // An unlock sets the passphrase before trying it, so a key stored in this
  // browser is locked until it opens. A registered plugin may have no stored key:
  // it makes none while the server holds an identity, and the identity choice
  // settles that.
  const [keyStored, setKeyStored] = useState(false)
  // The plugin announces a key that opened, whichever screen or startup path opened it.
  const [unlockCount, setUnlockCount] = useState(0)
  useEffect(() => client.subscribe('e2ee:key-unlocked', () => setUnlockCount((n) => n + 1)), [client])
  const [pendingKeyPicker, setPendingKeyPicker] = useState<{
    candidates: KeyBundle[]
    backupMessage: string
    passphrase: string
    typedPassphrase?: string
  } | null>(null)

  const online = status === 'online'
  const keychainBlocked = platform().shell === 'desktop' && platform().os === 'macos' &&
    (registrationError?.code === 'e2ee-keychain-refused' || registrationError?.code === 'e2ee-keychain-unavailable')
  const missingStore = platform().shell === 'desktop' && registrationError?.code === 'e2ee-store-missing'
  const profileAccess = profileAccessMessage(registrationError?.code)
  const [resetManager, setResetManager] = useState<E2EEManager | null>(null)
  const keyRetry = useEncryptionSettingsStore((s) => s.keyRetry)
  const ownRetry = jid && keyRetry?.manager === client.e2ee && keyRetry?.account === getBareJid(jid) ? keyRetry : null
  const retrying = !!ownRetry && !ownRetry.failed
  const retryError = ownRetry?.failed ?? null
  const retryBusy = keychainRetryBusy || retrying
  async function retryRegistration(reset = false) {
    const manager = client.e2ee
    if (!online || !jid || !manager || (!keychainBlocked && !missingStore && !profileAccess) || retryBusy) return
    if (reset && (!missingStore || resetManager !== manager)) return
    const account = getBareJid(jid)
    const enabled = () => useEncryptionSettingsStore.getState().openpgpEnabled
    let attempt: KeyRetry | null = { account, manager, registering: false }
    // A newer attempt's mark is never this one's to change.
    const mark = (next: KeyRetry | null) => {
      if (useEncryptionSettingsStore.getState().keyRetry !== attempt) return
      attempt = next
      useEncryptionSettingsStore.setState({ keyRetry: next })
    }
    useEncryptionSettingsStore.setState({ keyRetry: attempt })
    let failed: string | undefined
    try {
      if (missingStore || profileAccess) {
        const current = () => client.e2ee === manager && manager.getAccountJid() === account &&
          getStorageScopeJid() === account && enabled()
        if (!current()) return
        if (reset) {
          const { invoke } = await import('@tauri-apps/api/core')
          if (!current() || useEncryptionSettingsStore.getState().registrationError?.code !== 'e2ee-store-missing') return
          await invoke('openpgp_trust_reset_missing', { account, confirmed: true })
          if (!current()) return
        }
      } else if (!await retryKeychainAccess(client, account, enabled)) return
      mark({ account, manager, registering: true })
      await registerE2EEPlugins(client)
      if (client.e2ee === manager && enabled() && manager.getPlugin('openpgp')) client.notifyE2EEKeyUnlocked()
    } catch (error) {
      failed = missingStore || profileAccess ? 'contacts.encryption.unavailableNowTitle'
        : keychainFailure(error)?.code === 'e2ee-keychain-refused'
          ? 'settings.encryption.keychainRetry.refusedAgain' : 'settings.encryption.keychainRetry.failed'
    } finally {
      mark(failed ? { account, manager, registering: false, failed } : null)
      setResetManager(null)
    }
  }
  // A typed registration failure means no plugin got registered at all —
  // it outranks the web "locked" state, whose unlock flow needs a
  // registered plugin to act on.
  const webLocked = openpgpEnabled && !registrationError && (keyLocked || (keyStored && !fingerprint))
  const pluginStatus: PluginStatus = !openpgpEnabled
    ? 'disabled'
    : !online
      ? 'waiting-online'
      : fingerprint
        ? 'ready'
        : recoveryNeeded
          ? 'recovery-needed'
          : registrationError
            ? 'registration-failed'
            : webLocked
              ? 'locked'
              : generationFailed
                ? 'generation-failed'
                : retrying && keyRetry?.registering
                  ? 'checking'
                  : 'generating'

  // Proactive PEP probe (XEP-0163): OpenPGP (XEP-0373) publishes keys to
  // PEP nodes on the account bare JID, so a server without PEP can never
  // support it. Probe as soon as we're online and warn BEFORE the user
  // flips the toggle — otherwise the failure only surfaces after key
  // generation has already run (issue #414). `null` means "unknown"
  // (offline, probe pending, or probe failed) and fails open.
  const [pepSupported, setPepSupported] = useState<boolean | null>(null)
  useEffect(() => {
    if (!online) {
      setPepSupported(null)
      return
    }
    let cancelled = false
    client.server
      .checkPepSupport()
      .then((supported) => {
        if (!cancelled) setPepSupported(supported)
      })
      .catch(() => {
        // Transient probe failure (timeout, reconnect race) — don't block
        // the toggle on an unknown; the plugin re-probes on registration.
        if (!cancelled) setPepSupported(null)
      })
    return () => {
      cancelled = true
    }
  }, [online, client])

  // Block ENABLING on a server known to lack PEP, but never block turning
  // the feature off — the preference may have been set while offline or
  // before a server config change.
  const toggleDisabled = isToggling || (!openpgpEnabled && pepSupported === false)

  useEffect(() => {
    if (!openpgpEnabled || !online || !platform().keyNeedsSessionPassphrase) return
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { hasNoLocalKey?: () => Promise<boolean> }
      | null
    let cancelled = false
    void plugin?.hasNoLocalKey?.().then(
      (none) => { if (!cancelled) setKeyStored(!none) },
      () => {},
    )
    return () => {
      cancelled = true
      setKeyStored(false)
    }
  }, [openpgpEnabled, online, client, jid, pluginRegisteredAt])

  // Track fingerprint — poll briefly after enable so the "Generating…"
  // state resolves without needing a manual reload. The plugin exposes
  // its fingerprint synchronously via a direct method on the instance.
  useEffect(() => {
    if (!openpgpEnabled || !online) {
      setFingerprint(null)
      setGenerationFailed(false)
      setRecoveryNeeded(false)
      return
    }
    // Registration already failed with a typed error — the status line
    // explains it; polling for a fingerprint would just spin for 60s.
    if (registrationError) return

    let cancelled = false
    setFingerprint(null)
    setRecoveryNeeded(false)
    const startedAt = Date.now()

    const poll = () => {
      if (cancelled) return
      // Manager becomes available on the first `online` event. If we're
      // polling early (edge case — UI rendered before handler ran), wait
      // one more tick rather than racing to a false-negative.
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | { getOwnFingerprint?: () => string | null; isKeyRecoveryNeeded?: () => boolean }
        | null
      const fp = plugin?.getOwnFingerprint?.() ?? null
      if (fp) {
        setFingerprint(fp)
        setGenerationFailed(false)
        return
      }
      if (plugin?.isKeyRecoveryNeeded?.()) {
        setRecoveryNeeded(true)
        setGenerationFailed(false)
        return
      }
      // A locked key has no fingerprint until its passphrase arrives, however
      // long that takes; the unlock runs this effect again.
      if (keyLocked) {
        setGenerationFailed(false)
        return
      }
      if (Date.now() - startedAt >= GENERATION_TIMEOUT_MS) {
        // Plugin hasn't produced a fingerprint within the generous window.
        // Almost always means registration failed (see console for the
        // [Fluux] E2EE plugin registration failed error). Stop spinning
        // and surface the failure.
        setGenerationFailed(true)
        return
      }
      setTimeout(poll, 250)
    }
    poll()

    return () => {
      cancelled = true
    }
  }, [openpgpEnabled, online, client, registrationError, jid, pluginRegisteredAt, keyLocked, unlockCount])

  // Other platforms keep their existing Settings recovery prompt. macOS
  // uses the explicit entry below instead. A local key can exist but fail to
  // unlock; the connect-time dialog may have been dismissed, and
  // the toggle gates on `hasNoLocalKey()` which is false for a present-but-
  // broken key — so without this the panel would report a misleading state
  // and the user would be stuck. Auto-open ONCE per mount (the ref guard
  // prevents re-opening on dismiss, so the user isn't trapped); re-entering
  // Settings or toggling re-offers it.
  const recoveryPromptedRef = useRef(false)
  useEffect(() => {
    if (recoveryPromptedRef.current) return
    if (!online || !openpgpEnabled || pendingIdentityChoice || registrationError) {
      return
    }
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | {
          isKeyRecoveryNeeded?: () => boolean
          isKeyStorageUnavailable?: () => boolean
        }
      | null
      | undefined
    // Storage refusal has one startup offer and an explicit Settings entry.
    // Desync/corruption must retain main's import/replace decision on macOS too.
    if (plugin?.isKeyStorageUnavailable?.() && platform().shell === 'desktop' && platform().os === 'macos') return
    if (plugin?.isKeyRecoveryNeeded?.() !== true) return
    const bareJid = jid ? getBareJid(jid) : null
    if (!bareJid) return
    let cancelled = false
    void (async () => {
      let next: {
        accountJid: string
        serverBackup: BackupProbeResult
        publishedFingerprints: string[]
        reason: 'local-key-unrecoverable'
      }
      try {
        const state = await probeRemoteIdentityState(pepReaderFor(client), bareJid)
        next = {
          accountJid: bareJid,
          ...identityChoiceFromProbe(state),
          reason: 'local-key-unrecoverable',
        }
      } catch {
        // Probe failed: open the dialog anyway so the user isn't stranded,
        // but record the outcome as `'unknown'`. Reporting "no backup" here
        // would grey out restore and leave replace-identity as the obvious
        // move, over what may be nothing worse than a dropped connection.
        next = {
          accountJid: bareJid,
          ...identityChoiceFromProbe(null),
          reason: 'local-key-unrecoverable',
        }
      }
      if (!cancelled) {
        // Latch only a delivered prompt. StrictMode replay or a changed session
        // cancels this probe and must not consume the account's only offer.
        recoveryPromptedRef.current = true
        setPendingIdentityChoice(next)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [online, openpgpEnabled, pendingIdentityChoice, registrationError, client, jid, pluginRegisteredAt])

  // Track whether the active key is keychain-backed (native engine only). Keyed on
  // `fingerprint` so it refreshes after every path that establishes a key
  // (connect-time load, restore, import, generate). Web never warns: its
  // `keychainBacked: false` means IndexedDB + session passphrase, not
  // cleartext on disk.
  useEffect(() => {
    if (!platform().nativeOpenpgp || !fingerprint) {
      setKeychainBacked(null)
      return
    }
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { isKeychainBacked?: () => boolean | null }
      | null
    setKeychainBacked(plugin?.isKeychainBacked?.() ?? null)
  }, [fingerprint, client])

  // The retried keychain read unlocked the existing key: same follow-up as a restore.
  const handleKeychainUnlocked = useCallback((unlockedFingerprint: string) => {
    setFingerprint(unlockedFingerprint)
    setRecoveryNeeded(false)
    setGenerationFailed(false)
    useEncryptionSettingsStore.getState().notifyPluginRegistered()
    addToast('success', t('settings.encryption.keychainRetry.success'))
  }, [addToast, t])

  const handleToggle = useCallback(async () => {
    const manager = client.e2ee
    const next = !openpgpEnabled
    setIsToggling(true)
    try {
      if (!next) {
        setOpenpgpEnabled(false)
        // A retained active plugin must still handle replay while reconnecting.
        await unregisterE2EEPlugins(client, { pendingOnly: !online })
        setFingerprint(null)
        return
      }

      // Turning ON. We want to avoid the "fork first, restore second"
      // pattern: if the server already has a backup and this device
      // has no local key, generating a fresh key here would publish a
      // competing public key and burn the user's existing identity.
      // Probe first; only register the plugin (which auto-generates)
      // after we know no restore is needed or the user has chosen.
      setOpenpgpEnabled(true)
      if (!online) {
        // Offline toggle: defer. Registration will fire on the next
        // `online` event via App.tsx; we can't probe without a
        // connection anyway.
        return
      }
      const bareJid = jid ? getBareJid(jid) : null
      if (!platform().nativeOpenpgp) {
        // Web: same defence-in-depth as desktop — never silently generate
        // when the server already advertises an OpenPGP identity for this
        // account. The crypto-layer guard in WebOpenPGPPlugin would refuse
        // anyway, but probing here lets us surface the resolution dialog
        // directly instead of letting the unlock dialog fail with an
        // obscure error.
        //
        // Register first so we can use the plugin's `hasNoLocalKey` to
        // tell apart fresh-browser (needs choice) from returning-browser
        // (needs unlock). `init` swallows both `key-locked` and
        // `needs-identity-decision` so registration succeeds in either
        // state.
        await registerE2EEPlugins(client)
        if (client.e2ee !== manager) return
        if (!bareJid) {
          if (isKeyLocked()) openWebUnlockDialog()
          return
        }
        const plugin = client.e2ee?.getPlugin('openpgp') as
          | { hasNoLocalKey?: () => Promise<boolean> }
          | null
          | undefined
        const hasNoLocal = plugin?.hasNoLocalKey
          ? await plugin.hasNoLocalKey()
          : false
        if (hasNoLocal) {
          const state = await probeRemoteIdentityState(pepReaderFor(client), bareJid)
          if (state.hasServerIdentity) {
            setPendingIdentityChoice({
              accountJid: bareJid,
              ...identityChoiceFromProbe(state),
            })
            return
          }
        }
        if (isKeyLocked()) {
          openWebUnlockDialog()
        }
        return
      }
      if (!bareJid) {
        // Unknown JID on desktop: just register.
        await registerE2EEPlugins(client)
        return
      }

      // Desktop: register first. Since the silent-fork guard now also
      // lives in SequoiaPgpPlugin.ensureKeyMaterial, registration is
      // safe even when the server has an existing identity — init
      // swallows `needs-identity-decision` and the plugin stays
      // registered without generating. After register, three states
      // are possible:
      //
      //   - hasNoLocal=false → key was loaded from the OS keychain
      //     (returning device) or generated fresh (clean account).
      //     Nothing more to do; the toggle is on and the plugin is
      //     ready.
      //
      //   - hasNoLocal=true → the guard fired. The server has an
      //     OpenPGP identity for this account but the device has no
      //     matching private key. Probe to enumerate the published
      //     fingerprints + backup state for the dialog, then route
      //     the user through IdentityChoiceDialog.
      //
      // The probe runs only in the second case; the common path
      // (returning device) pays no extra IQ.
      await registerE2EEPlugins(client)
      if (client.e2ee !== manager) return
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | {
            hasNoLocalKey?: () => Promise<boolean>
            isKeyRecoveryNeeded?: () => boolean
            isKeyStorageUnavailable?: () => boolean
          }
        | null
        | undefined
      // A present-but-unreadable local key (keychain/key desync) needs the
      // same recovery dialog as a missing key — but `hasNoLocalKey()` is
      // false for it (the .tsk.asc exists), so consult the recovery flag too.
      // Without this, a user who dismissed the connect-time dialog and came to
      // Settings to "fix encryption" would see the toggle report all-good
      // while encryption silently never starts.
      const recoveryNeeded = plugin?.isKeyRecoveryNeeded?.() === true
      if (plugin?.isKeyStorageUnavailable?.() && platform().shell === 'desktop' && platform().os === 'macos' && manager) {
        setRecoveryNeeded(true)
        setRecoveryManager(manager)
        return
      }
      const hasNoLocal =
        !recoveryNeeded && plugin?.hasNoLocalKey
          ? await plugin.hasNoLocalKey()
          : false
      if (client.e2ee !== manager) return
      if (!recoveryNeeded && !hasNoLocal) return
      const state = await probeRemoteIdentityState(pepReaderFor(client), bareJid)
      if (client.e2ee !== manager) return
      // For a missing key we only prompt when the server has an identity to
      // reconcile against; an unrecoverable local key always needs a decision
      // (import/replace remain available even with no server backup).
      if (!recoveryNeeded && !state.hasServerIdentity) return
      setPendingIdentityChoice({
        accountJid: bareJid,
        ...identityChoiceFromProbe(state),
        reason: recoveryNeeded ? 'local-key-unrecoverable' : 'no-local-key',
      })
    } catch (err) {
      if (client.e2ee !== manager) return
      // A probe failure is structurally different from a generic toggle
      // failure: nothing was registered, nothing was generated, nothing
      // was published. The user just needs to retry once their network /
      // server is reachable. Surfacing the right toast (instead of the
      // generic "couldn't change encryption setting") tells them it's
      // safe to try again — and keeps any existing server backup intact.
      if (err instanceof SecretKeyBackupProbeError) {
        addToast('error', t('settings.encryption.probeFailed'))
      } else {
        addToast('error', t('settings.encryption.toggleFailed'))
      }
      console.error('[Fluux] E2EE toggle failed:', err)
      setOpenpgpEnabled(!next)
    } finally {
      setIsToggling(false)
    }
  }, [openpgpEnabled, online, client, jid, setOpenpgpEnabled, addToast, t, openWebUnlockDialog])

  // --- Identity choice dialog handlers (silent-fork prevention) ---
  // Each handler resolves the `pendingIdentityChoice` state with one of
  // the three explicit recovery paths. All three end by clearing the
  // pending state and routing through the rest of the toggle flow so the
  // user lands on the same "ready" state regardless of which path was
  // taken.

  const handleIdentityChoiceRestore = useCallback(
    async (passphrase: string) => {
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | {
            restoreSecretKey?: (pp: string) => Promise<
              | { fingerprint: string }
              | {
                  needsPicker: true
                  candidates: KeyBundle[]
                  backupContext: BackupContext
                }
            >
          }
        | null
        | undefined
      if (!plugin?.restoreSecretKey) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const result = await plugin.restoreSecretKey(passphrase)
      if ('needsPicker' in result) {
        // Multi-key backup: hand off to the existing picker. The choice
        // dialog closes so the picker isn't stacked on top of it.
        setPendingKeyPicker({
          candidates: result.candidates,
          backupMessage: result.backupContext.message,
          passphrase: result.backupContext.passphrase,
          typedPassphrase: result.backupContext.typedPassphrase,
        })
        setPendingIdentityChoice(null)
        return
      }
      setFingerprint(result.fingerprint)
      setPendingIdentityChoice(null)
      addToast('success', t('settings.encryption.restoreSuccess'))
    },
    [client, t, addToast],
  )

  const handleIdentityChoiceImportFile = useCallback(async () => {
    // Mirror the existing file-import flow (handleImportFileRequest defined
    // below). Inlined here to avoid a forward-reference (the choice
    // handlers live near the toggle/probe code; the file flow lives in
    // the danger-zone block further down).
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { pickKeyFile?: () => Promise<string | null> }
      | null
      | undefined
    if (!plugin?.pickKeyFile) return
    const content = await plugin.pickKeyFile()
    if (!content) return
    setPendingImportFileArmored(content)
    // Close the choice dialog first so the passphrase dialog isn't
    // stacked. The passphrase dialog's onConfirm handler
    // (handleImportFileConfirm) will run the import.
    setPendingIdentityChoice(null)
    setShowImportFileDialog(true)
  }, [client])

  const handleIdentityChoiceReplace = useCallback(async () => {
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { retireAndGenerateIdentity?: () => Promise<{ fingerprint: string }> }
      | null
      | undefined
    if (!plugin?.retireAndGenerateIdentity) {
      throw new Error(t('settings.encryption.backupPluginUnavailable'))
    }
    const result = await plugin.retireAndGenerateIdentity()
    setFingerprint(result.fingerprint)
    setPendingIdentityChoice(null)
    addToast('success', t('settings.encryption.restoreSuccess'))
  }, [client, t, addToast])

  const handleIdentityChoiceCancel = useCallback(() => {
    // User opted out — turn the toggle back off rather than leaving
    // them in a half-registered state where the plugin sits idle.
    setPendingIdentityChoice(null)
    setOpenpgpEnabled(false)
  }, [setOpenpgpEnabled])

  const handleCopyFingerprint = useCallback(async () => {
    if (!fingerprint) return
    try {
      await navigator.clipboard.writeText(fingerprint)
      setIsCopied(true)
      setTimeout(() => setIsCopied(false), 2000)
    } catch {
      addToast('error', t('settings.encryption.copyFailed'))
    }
  }, [fingerprint, addToast, t])

  // Probe the server for an existing backup once the local plugin is
  // ready. We don't spam this — fire once per transition into `ready`
  // (or after the user has just published/restored, which we do by
  // bumping a local "needs-refresh" nonce).
  const [backupProbeNonce, setBackupProbeNonce] = useState(0)
  useEffect(() => {
    if (pluginStatus !== 'ready') {
      setBackupStatus('checking')
      setBackupHoldsOtherKey(false)
      return
    }
    let cancelled = false
    void (async () => {
      const plugin = client.e2ee?.getPlugin('openpgp') as BackupStatusReads | null | undefined
      // Never rejects: a failed read lands on `unknown`, never `absent`, and never leaves the
      // status stuck on `checking`, which hides every button (retry included).
      const result = await readBackupStatus(plugin)
      if (!cancelled) {
        setBackupStatus(result)
        setBackupHoldsOtherKey(readBackupHoldsOtherKey(plugin, result))
      }
    })()
    return () => {
      cancelled = true
    }
  // The own key is part of the reading: a restore or import that changes it re-reads the status.
  }, [pluginStatus, client, backupProbeNonce, fingerprint])

  const handleBackupConfirm = useCallback(
    async (passphrase: string) => {
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | { backupSecretKey?: (pp: string) => Promise<void> }
        | null
        | undefined
      if (!plugin?.backupSecretKey) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      await plugin.backupSecretKey(passphrase)
      setShowBackupDialog(false)
      // Re-probe now that we've published — status line should flip to
      // "backed up on server" without needing a page reload.
      setBackupProbeNonce((n) => n + 1)
      addToast('success', t('settings.encryption.backupSuccess'))
    },
    [client, addToast, t],
  )

  /**
   * Entry point for the "Back up to server" button. Publishing replaces
   * whatever is on the server and always generates a NEW passphrase
   * (BackupPassphraseDialog draws a fresh one on every open), so any
   * existing backup gets a confirmation first — the user is about to
   * invalidate a code they may have written down or configured in another
   * client. Which copy we show depends on whose backup it is: `own` when
   * the backup is the file this device confirmed for the current key,
   * `foreign` only when the backup is known to hold another key (the device's record names
   * another primary, or a check found one in it); unconfirmed identity
   * uses factual known-presence copy. With no backup there is nothing to lose; go
   * straight to the passphrase dialog.
   */
  const handleBackupRequest = useCallback(() => {
    if (backupState === 'absent') {
      // Server confirmed there is nothing to lose.
      setShowBackupDialog(true)
      return
    }
    if (backupState === 'unknown') {
      // Neither an inconclusive probe nor an unconfirmed identity tells us
      // whose backup this is. Use the warning that makes no ownership claim.
      setBackupConfirmVariant(backupUnconfirmed ? 'unconfirmed' : 'unknown')
      return
    }
    setBackupConfirmVariant(inSync ? 'own' : 'foreign')
  }, [backupState, backupUnconfirmed, inSync])

  const [showCheckCodeDialog, setShowCheckCodeDialog] = useState(false)
  // Opens the server backup with its code in memory only (FLM-411): nothing is installed,
  // published or changed, and a wrong code leaves the status as it was.
  const handleCheckCodeConfirm = useCallback(
    async (passphrase: string) => {
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | (BackupStatusReads & { checkBackupWithCode?: (pp: string) => Promise<{ outcome: 'confirmed' | 'other-key'; status: BackupStatus }> })
        | null
        | undefined
      if (!plugin?.checkBackupWithCode) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const result = await plugin.checkBackupWithCode(passphrase)
      setShowCheckCodeDialog(false)
      // The status and the file's ownership come back together; no further download. A file the
      // check found to hold another key keeps its status and gains the mismatch.
      if (result.outcome === 'confirmed') {
        setBackupStatus(result.status)
        setBackupHoldsOtherKey(readBackupHoldsOtherKey(plugin, result.status))
      } else {
        setBackupHoldsOtherKey(true)
      }
      if (result.status === 'confirmed') addToast('success', t('settings.encryption.backupCheckSuccess'))
    },
    [client, addToast, t],
  )

  const handleRestoreConfirm = useCallback(
    async (passphrase: string) => {
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | {
            restoreSecretKey?: (pp: string) => Promise<
              { fingerprint: string } | { needsPicker: true; candidates: KeyBundle[]; backupContext: BackupContext }
            >
          }
        | null
        | undefined
      if (!plugin?.restoreSecretKey) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const result = await plugin.restoreSecretKey(passphrase)
      if ('needsPicker' in result) {
        setPendingKeyPicker({
          candidates: result.candidates,
          backupMessage: result.backupContext.message,
          passphrase: result.backupContext.passphrase,
          typedPassphrase: result.backupContext.typedPassphrase,
        })
        setShowRestoreDialog(false)
        return
      }
      setFingerprint(result.fingerprint)
      setShowRestoreDialog(false)
      // A successful restore is proof the server backup exists — bump the
      // nonce so the effect re-probes instead of leaving a stale
      // `unknown`/`checking` status line telling the user we still can't
      // tell whether a backup exists.
      setBackupProbeNonce((n) => n + 1)
      addToast('success', t('settings.encryption.restoreSuccess'))
    },
    [client, addToast, t],
  )

  const handleKeyPickerConfirm = useCallback(
    async (selectedFingerprint: string) => {
      if (!pendingKeyPicker) return
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | {
            installSelectedKey?: (msg: string, pp: string, fp: string, options?: KeyInstallOptions) => Promise<{ fingerprint: string }>
          }
        | null
        | undefined
      if (!plugin?.installSelectedKey) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const info = await plugin.installSelectedKey(
        pendingKeyPicker.backupMessage,
        pendingKeyPicker.passphrase,
        selectedFingerprint,
        { typedPassphrase: pendingKeyPicker.typedPassphrase },
      )
      setFingerprint(info.fingerprint)
      setPendingKeyPicker(null)
      setPendingImportFileArmored(null)
      setBackupProbeNonce((n) => n + 1)
      addToast('success', t('settings.encryption.restoreSuccess'))
    },
    [pendingKeyPicker, client, addToast, t],
  )

  /**
   * Rotate the encryption subkey. The primary key (and therefore the
   * fingerprint peers verified) is unchanged — trust survives without a
   * re-verification ceremony. Past messages remain decryptable on this
   * device because the retired [E] is kept in the local cert.
   *
   * When a server backup is in sync with this device's current
   * fingerprint, or its identity is unconfirmed, re-wrap it with a fresh
   * passphrase as part of the same operation: leaving the server copy
   * stale would let the user click "Restore" and recover a key that
   * doesn't include the new subkey.
   *
   * Throws on failure. The two callers handle errors differently: the
   * passphrase-dialog path lets the dialog catch and surface the error
   * inline; the no-backup path catches and toasts.
   *
   * A failed backup re-publish gets its own message. By the time it fails
   * the rotation has already committed, so "couldn't rotate, try again"
   * would be wrong on both counts, and the user is standing there with a
   * passphrase they were just told to write down.
   */
  const doRotate = useCallback(
    async (passphrase: string | undefined) => {
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | { rotateEncryptionKey?: (pp?: string) => Promise<{ fingerprint: string }> }
        | null
        | undefined
      if (!plugin?.rotateEncryptionKey) {
        throw new Error(t('settings.encryption.rotatePluginUnavailable'))
      }
      try {
        await plugin.rotateEncryptionKey(passphrase)
      } catch (err) {
        if (isE2EEPluginError(err) && err.code === 'backup-publish-failed') {
          console.error('[Fluux] E2EE rotate: backup re-publish failed:', err)
          throw new Error(t('settings.encryption.rotateBackupFailed'), { cause: err })
        }
        throw err
      } finally {
        // Re-probe so the backup status reflects the freshly-published
        // ciphertext (or the fact that we now diverge from the server).
        // Also on the failure path: the rotation itself committed, so
        // whatever the status line claimed before is stale either way.
        setBackupProbeNonce((n) => n + 1)
      }
      addToast('success', t('settings.encryption.rotateSuccess'))
    },
    [client, addToast, t],
  )

  const handleRotateRequest = useCallback(() => {
    setShowRotateConfirm(true)
  }, [])

  const handleRotateConfirm = useCallback(() => {
    setShowRotateConfirm(false)
    // Unknown identity also re-publishes: the user accepted replacing a
    // possibly other-device backup rather than leaving a real one stale.
    if (backupState === 'unknown' || inSync) {
      // Generate a new backup passphrase and re-publish atomically.
      // The dialog drives its own loading + error UI from now on.
      setShowRotatePassphraseDialog(true)
    } else {
      // No backup or out-of-sync: rotate directly. Spinner on the
      // button + toast on success/failure.
      setIsRotating(true)
      doRotate(undefined)
        .catch((err) => {
          console.error('[Fluux] E2EE rotate failed:', err)
          addToast('error', t('settings.encryption.rotateFailed'))
        })
        .finally(() => setIsRotating(false))
    }
  }, [backupState, inSync, doRotate, addToast, t])

  const handleRotatePassphraseConfirm = useCallback(
    async (passphrase: string) => {
      // Let the dialog handle the loading + error state — it already
      // does for the regular backup flow.
      await doRotate(passphrase)
      setShowRotatePassphraseDialog(false)
    },
    [doRotate],
  )

  const handleDeleteKey = useCallback(
    async ({ deleteBackup }: { deleteBackup: boolean }) => {
      setIsDeleting(true)
      try {
        const plugin = client.e2ee?.getPlugin('openpgp') as
          | OwnKeyDeletionPlugin
          | null
          | undefined
        // Withdraws the key from the server, then erases it and unregisters
        // the plugin; a failed withdrawal throws and keeps the key.
        await deleteOwnKey(plugin ?? {}, {
          deleteBackup,
          unregister: () => unregisterE2EEPlugins(client),
        })
        setOpenpgpEnabled(false)
        setFingerprint(null)
        setShowDeleteConfirm(false)
        addToast('success', t('settings.encryption.deleteKeySuccess'))
      } catch (err) {
        console.error('[Fluux] E2EE delete key failed:', err)
        addToast('error', t('settings.encryption.deleteKeyFailed'))
        throw err
      } finally {
        setIsDeleting(false)
      }
    },
    [client, setOpenpgpEnabled, addToast, t],
  )

  const handleExportFileConfirm = useCallback(
    async (passphrase: string) => {
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | { exportKeyToFile?: (pp: string) => Promise<boolean> }
        | null
        | undefined
      if (!plugin?.exportKeyToFile) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const saved = await plugin.exportKeyToFile(passphrase)
      setShowExportFileDialog(false)
      if (saved) {
        addToast('success', t('settings.encryption.exportFileSuccess'))
      }
    },
    [client, addToast, t],
  )

  const handleImportFileRequest = useCallback(async () => {
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { pickKeyFile?: () => Promise<string | null> }
      | null
      | undefined
    if (!plugin?.pickKeyFile) return
    try {
      const content = await plugin.pickKeyFile()
      if (!content) return
      setPendingImportFileArmored(content)
      setShowImportFileDialog(true)
    } catch (err) {
      console.error('[Fluux] E2EE file pick failed:', err)
      addToast('error', t('settings.encryption.importFileFailed'))
    }
  }, [client, addToast, t])

  const handleImportFileConfirm = useCallback(
    async (passphrase: string) => {
      if (!pendingImportFileArmored) return
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | {
            importKeyFromFile?: (armored: string, pp: string) => Promise<
              { fingerprint: string } | { needsPicker: true; candidates: KeyBundle[]; backupContext: BackupContext }
            >
          }
        | null
        | undefined
      if (!plugin?.importKeyFromFile) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      try {
        const result = await plugin.importKeyFromFile(pendingImportFileArmored, passphrase)
        if ('needsPicker' in result) {
          setPendingKeyPicker({
            candidates: result.candidates,
            backupMessage: result.backupContext.message,
            passphrase: result.backupContext.passphrase,
            typedPassphrase: result.backupContext.typedPassphrase,
          })
          setShowImportFileDialog(false)
          return
        }
        setFingerprint(result.fingerprint)
        setShowImportFileDialog(false)
        setPendingImportFileArmored(null)
        setBackupProbeNonce((n) => n + 1)
        addToast('success', t('settings.encryption.importFileSuccess'))
      } catch (err) {
        const code = (err as { code?: string } | null)?.code
        if (code === 'unsupported-key-algorithm') {
          addToast('error', t('settings.encryption.unsupportedKeyAlgorithm'))
          setShowImportFileDialog(false)
          setPendingImportFileArmored(null)
          return
        }
        throw err
      }
    },
    [pendingImportFileArmored, client, addToast, t],
  )

  return (
    <section className="w-full">
      <SettingsSection>
      <div className="space-y-6">
        {/* Toggle block */}
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div className="flex-1 min-w-0">
              <div className="flex items-start gap-2">
                <Lock className="size-4 mt-0.5 text-fluux-muted flex-shrink-0" />
                <label className="min-w-0 text-sm font-medium text-fluux-text">
                    {t('settings.encryption.openpgpLabel')}
                </label>
              </div>
              <p className="mt-1 text-xs text-fluux-muted leading-snug">
                {t('settings.encryption.openpgpDescription')}
              </p>
            </div>
            <Toggle
              checked={openpgpEnabled}
              onChange={handleToggle}
              disabled={toggleDisabled}
              loading={isToggling}
              aria-label={t('settings.encryption.openpgpLabel')}
            />
          </div>
        </div>

        {/* PEP-unsupported banner — the server can't host the published key,
            so OpenPGP (XEP-0373) can never work on this account. Shown from
            the proactive probe, before the user even tries the toggle. */}
        {pepSupported === false && (
          <div className="flex gap-2 p-3 rounded-lg bg-fluux-yellow/10 border border-fluux-yellow/20 text-xs leading-snug">
            <AlertTriangle className="size-4 text-fluux-yellow flex-shrink-0 mt-0.5" />
            <p className="flex-1 text-fluux-text">
              {t('settings.encryption.pepUnsupportedBanner')}
            </p>
          </div>
        )}

        {/* Own-key conflict banner — shown above status when init detects a
            mismatch between the local key and what the server advertises */}
        {openpgpEnabled && <OwnKeyConflictBanner />}
        {openpgpEnabled && <TrustStateCompromisedBanner />}

        {/* Web locked banner — shown until this session's passphrase has opened the key */}
        {webLocked && (
          <div className="flex items-center justify-between gap-3 p-3 fluux-card">
            <p className="text-xs text-fluux-text leading-snug flex-1">
              {t('settings.encryption.lockedBannerBody')}
            </p>
            <button
              type="button"
              onClick={() => openWebUnlockDialog()}
              className="flex-shrink-0 px-3 py-1.5 text-sm text-white bg-fluux-brand hover:opacity-90 rounded-lg transition-colors"
            >
              {t('settings.encryption.unlockAction')}
            </button>
          </div>
        )}

        {openpgpEnabled && (
          <div className="space-y-3">
            <label className="type-section-title text-fluux-text">
              {t('settings.encryption.statusLabel')}
            </label>
            <div
              className={`p-3 space-y-2 ${
                pluginStatus === 'generation-failed' || pluginStatus === 'registration-failed'
                  ? 'rounded-lg border-2 border-fluux-red/40 bg-fluux-red/5'
                  : 'fluux-card'
              }`}
            >
              <div
                className={`text-xs ${
                  pluginStatus === 'generation-failed' || pluginStatus === 'registration-failed'
                    ? 'text-fluux-error'
                    : 'text-fluux-muted'
                }`}
              >
                {pluginStatus === 'waiting-online' &&
                  t('settings.encryption.statusWaitingOnline')}
                {pluginStatus === 'recovery-needed' && t('settings.encryption.statusRecoveryNeeded')}
                {pluginStatus === 'locked' &&
                  t('settings.encryption.statusLocked')}
                {pluginStatus === 'generating' &&
                  t('settings.encryption.statusGenerating')}
                {pluginStatus === 'checking' && t('settings.encryption.statusChecking')}
                {pluginStatus === 'ready' && t('settings.encryption.statusReady')}
                {pluginStatus === 'generation-failed' &&
                  t('settings.encryption.statusGenerationFailed')}
                {pluginStatus === 'registration-failed' && missingStore && (
                  <div className="space-y-2">
                    <p>{t('settings.encryption.storeMissing')}</p>
                    {retryError && <p role="alert">{t(retryError)}</p>}
                    <div className="flex flex-wrap gap-4">
                      <button type="button" className="underline" disabled={retryBusy}
                        onClick={() => void retryRegistration()}>{t('contacts.encryption.tryAgain')}</button>
                      <button type="button" className="underline" disabled={retryBusy}
                        onClick={() => setResetManager(client.e2ee ?? null)}>{t('settings.encryption.resetTrust')}</button>
                    </div>
                  </div>
                )}
                {pluginStatus === 'registration-failed' && profileAccess && (
                  <div className="space-y-2">
                    <p>{t(profileAccess)}</p>
                    {retryError && <p role="alert">{t(retryError)}</p>}
                    <button type="button" className="underline" disabled={retryBusy}
                      onClick={() => void retryRegistration()}>{t('contacts.encryption.tryAgain')}</button>
                  </div>
                )}
                {pluginStatus === 'registration-failed' && keychainBlocked && (
                  <div className="space-y-2">
                    <p>{t('settings.encryption.keychainRetry.locked')}</p>
                    {retryError && <p role="alert">{t(retryError)}</p>}
                    <button type="button" disabled={retryBusy} onClick={() => void retryRegistration()}
                      className="px-3 py-2 text-sm rounded-lg bg-fluux-hover text-fluux-text hover:bg-fluux-active disabled:opacity-60">
                      {t(retryBusy ? 'settings.encryption.keychainRetry.busy' : 'settings.encryption.keychainRetry.action')}
                    </button>
                  </div>
                )}
                {pluginStatus === 'registration-failed' && !keychainBlocked && !missingStore && !profileAccess &&
                  (registrationError?.code === 'pep-unsupported'
                    ? t('settings.encryption.statusPepUnsupported')
                    : t('settings.encryption.statusRegistrationFailed', {
                        code: registrationError?.code,
                      }))}
              </div>
            </div>
          </div>
        )}

        {/* Not-protected-at-rest warning — desktop with no OS keychain, so the
            key's passphrase sits in a cleartext file. Security state, not
            dismissible. */}
        {keychainBacked === false && (
          <div
            role="alert"
            className="flex gap-2 p-3 rounded-lg bg-fluux-red/10 text-xs text-fluux-error leading-snug"
          >
            <AlertTriangle className="size-4 flex-shrink-0 mt-0.5" />
            <p className="flex-1">{t('settings.encryption.notProtectedAtRest')}</p>
          </div>
        )}

        {platform().shell === 'desktop' && platform().os === 'macos' && (
          <button type="button" className="px-3 py-2 text-sm rounded-lg bg-fluux-hover text-fluux-text hover:bg-fluux-active disabled:opacity-60"
            disabled={!online || !client.e2ee?.getPlugin('openpgp') || retryBusy}
            onClick={() => setRecoveryManager(client.e2ee ?? null)}>
            {t('settings.encryption.recoveryTitle')}
          </button>
        )}

        {/* A retry must not compete with a dialog that can replace the key. */}
        {pluginStatus === 'recovery-needed' && !pendingIdentityChoice && (
          <KeychainRetryOffer plugin={client.e2ee?.getPlugin('openpgp')} onUnlocked={handleKeychainUnlocked}
            onBusyChange={setKeychainRetryBusy} />
        )}

        {/* Backup to server — only when a key actually exists to back up. */}
        {pluginStatus === 'ready' && (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5">
              <label className="type-section-title text-fluux-text">
                {t('settings.encryption.backupLabel')}
              </label>
              <button
                type="button"
                onClick={() => setBackupDescVisible((v) => !v)}
                aria-label={t('settings.encryption.backupLabel')}
                aria-expanded={backupDescVisible}
                className="text-fluux-muted hover:text-fluux-text transition-colors"
              >
                <Info className="size-3.5" />
              </button>
            </div>
            {backupDescVisible && (
              <p className="text-xs text-fluux-muted leading-snug">
                {t('settings.encryption.backupDescription')}
              </p>
            )}
            {(() => {
              // Visible states:
              //   checking  → pre-probe transient
              //   inSync    → server has a backup AND it is the exact file this
              //               device confirmed for its current key (identity record).
              //   mismatch  → the backup is known to hold another key.
              //   changed / out of date / unconfirmed → a backup exists but this
              //               device cannot vouch for it; check it with its code.
              //   unknown   → the read failed; treated as "a backup might exist"
              //               since the dangerous assumption is absence.
              // These readings choose the status line; certainty also selects
              // replacement/rotation warnings and backup acknowledgement.
              // Backup remains available after probing, even when in sync:
              // the record confirms identity, not compatible encoding (#1021).
              // Retry is only for an unknown presence probe, not unconfirmed
              // identity. Restore keeps its separate presence gate below.
              const checking = backupState === 'checking'
              return (
                <>
                  <p className="text-xs leading-snug">
                    {checking && (
                      <span className="text-fluux-muted">
                        {t('settings.encryption.backupStatusChecking')}
                      </span>
                    )}
                    {!checking && inSync && (
                      <span className="text-fluux-green">
                        {t('settings.encryption.backupStatusInSync')}
                      </span>
                    )}
                    {!checking && !inSync && backupState === 'absent' && (
                      <span className="text-fluux-muted">
                        {t('settings.encryption.backupStatusNone')}
                      </span>
                    )}
                    {!checking && backupProbe === 'present' && !inSync && (
                      <span className={backupHoldsOtherKey || backupStatus !== 'unconfirmed' ? 'text-fluux-yellow' : 'text-fluux-muted'}>
                        {t(backupHoldsOtherKey ? 'settings.encryption.backupStatusMismatch'
                          : backupStatus === 'changed' ? 'settings.encryption.backupStatusChanged'
                          : backupStatus === 'out-of-date' ? 'settings.encryption.backupStatusOutOfDate'
                          : 'settings.encryption.backupStatusUnconfirmed')}
                      </span>
                    )}
                    {!checking && backupState === 'unknown' && backupProbe === 'unknown' && (
                      <span className="text-fluux-yellow">
                        {t('settings.encryption.backupStatusUnknown')}
                      </span>
                    )}
                  </p>
                  {!checking && (
                    <div className="flex flex-wrap gap-2">
                      {/* Only a failed presence probe can be retried here; confirming identity needs its code. */}
                      {backupProbe === 'unknown' && (
                        <button
                          type="button"
                          onClick={() => setBackupProbeNonce((n) => n + 1)}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-fluux-hover hover:bg-fluux-active text-fluux-text rounded transition-colors"
                        >
                          <RefreshCw className="size-3.5" />
                          {t('settings.encryption.backupStatusRetry')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={handleBackupRequest}
                        className={`flex items-center gap-1.5 px-3 py-1.5 text-sm rounded transition-colors ${
                          backupState === 'absent'
                            ? 'bg-fluux-brand hover:bg-fluux-brand-hover text-fluux-text-on-accent'
                            : 'bg-fluux-hover hover:bg-fluux-active text-fluux-text'
                        }`}
                      >
                        <CloudUpload className="size-3.5" />
                        {t('settings.encryption.backupAction')}
                      </button>
                      {(backupStatus === 'unconfirmed' || backupStatus === 'changed' || backupStatus === 'out-of-date') && (
                        <button
                          type="button"
                          onClick={() => setShowCheckCodeDialog(true)}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-fluux-hover hover:bg-fluux-active text-fluux-text rounded transition-colors"
                        >
                          <ShieldCheck className="size-3.5" />
                          {t('settings.encryption.backupCheckAction')}
                        </button>
                      )}
                      {(backupState === 'present' || backupState === 'unknown') && (
                        <button
                          type="button"
                          onClick={() => setShowRestoreDialog(true)}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-fluux-hover hover:bg-fluux-active text-fluux-text rounded transition-colors"
                        >
                          <CloudDownload className="size-3.5" />
                          {t('settings.encryption.restoreAction')}
                        </button>
                      )}
                    </div>
                  )}

                </>
              )
            })()}
          </div>
        )}

        {openpgpEnabled && fingerprint && (
          <SettingsDisclosure title={t('settings.encryption.keyDetails')}>
            <div className="flex items-start gap-2">
              <code className="flex-1 text-xs font-mono text-fluux-text whitespace-pre-line leading-relaxed">
                {formatFingerprintMultiline(fingerprint)}
              </code>
              <button
                type="button"
                onClick={handleCopyFingerprint}
                className="p-1.5 text-fluux-muted hover:text-fluux-text rounded hover:bg-fluux-hover transition-colors tap-target"
                title={t('settings.encryption.copyFingerprint')}
                aria-label={t('settings.encryption.copyFingerprint')}
              >
                {isCopied ? (
                  <Check className="size-3.5 text-fluux-green" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </button>
            </div>
          </SettingsDisclosure>
        )}

        {pluginStatus === 'ready' && (
          <SettingsDisclosure title={t('settings.encryption.keyManagement')} stayOpen={isRotating}>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setShowExportFileDialog(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-fluux-hover hover:bg-fluux-active text-fluux-text rounded transition-colors"
              >
                <FileDown className="size-3.5" />
                {t('settings.encryption.exportFileAction')}
              </button>
              <button
                type="button"
                onClick={() => { void handleImportFileRequest() }}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-fluux-hover hover:bg-fluux-active text-fluux-text rounded transition-colors"
              >
                <FileUp className="size-3.5" />
                {t('settings.encryption.importFileAction')}
              </button>
            </div>
            {/* Rotation — primary fingerprint stays stable so peer trust survives.
                Not available on web (openpgp.js v6 key rotation is MVP-deferred). */}
            {platform().supportsKeyRotation && (
              <div className="space-y-2 pt-2 border-t border-fluux-hover">
                <div className="flex items-center gap-1.5">
                  <label className="text-sm font-medium text-fluux-text">
                    {t('settings.encryption.rotateLabel')}
                  </label>
                  <button
                    type="button"
                    onClick={() => setRotateDescVisible((v) => !v)}
                    aria-label={t('settings.encryption.rotateLabel')}
                    aria-expanded={rotateDescVisible}
                    className="text-fluux-muted hover:text-fluux-text transition-colors"
                  >
                    <Info className="size-3.5" />
                  </button>
                </div>
                {rotateDescVisible && (
                  <p className="text-xs text-fluux-muted leading-snug">
                    {t('settings.encryption.rotateDescription')}
                  </p>
                )}
                <button
                  type="button"
                  onClick={handleRotateRequest}
                  disabled={isRotating}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-fluux-hover hover:bg-fluux-active text-fluux-text rounded transition-colors disabled:opacity-50 disabled:cursor-wait"
                >
                  <RefreshCw
                    className={`size-3.5 ${isRotating ? 'animate-spin' : ''}`}
                  />
                  {t('settings.encryption.rotateAction')}
                </button>
              </div>
            )}
            {!platform().supportsKeyRotation && (
              <div className="pt-2 border-t border-fluux-hover">
                <p className="text-xs text-fluux-muted leading-snug">
                  {t('settings.encryption.rotateNotSupportedWeb')}
                </p>
              </div>
            )}

          </SettingsDisclosure>
        )}

        {/* Destructive action — only when a key actually exists to delete. */}
        {pluginStatus === 'ready' && (
          <div className="pt-2 border-t border-fluux-hover">
            <button
              type="button"
              onClick={() => setDangerZoneExpanded((v) => !v)}
              aria-expanded={dangerZoneExpanded}
              className="flex items-center gap-1.5 w-full text-left"
            >
              {dangerZoneExpanded ? (
                <ChevronDown className="size-3.5 text-fluux-muted flex-shrink-0" />
              ) : (
                <ChevronRight className="size-3.5 text-fluux-muted flex-shrink-0" />
              )}
              <span className="text-sm font-medium text-fluux-text">
                {t('settings.encryption.dangerZone')}
              </span>
            </button>
            {dangerZoneExpanded && (
              <div className="space-y-2 mt-2">
                <p className="text-xs text-fluux-muted leading-snug">
                  {t('settings.encryption.deleteKeyDescription')}
                </p>
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  disabled={isDeleting}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-fluux-red/10 hover:bg-fluux-red/20 text-fluux-error rounded transition-colors disabled:opacity-50 disabled:cursor-wait"
                >
                  <Trash2 className="size-3.5" />
                  {t('settings.encryption.deleteKey')}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      </SettingsSection>

      {showDeleteConfirm && fingerprint && (
        <DeleteOpenpgpKeyDialog
          fingerprint={fingerprint}
          backupExists={backupState === 'present' || backupState === 'unknown'}
          onConfirm={handleDeleteKey}
          onCancel={() => {
            if (!isDeleting) setShowDeleteConfirm(false)
          }}
        />
      )}

      {missingStore && resetManager && resetManager === client.e2ee && online && openpgpEnabled && (
        <ConfirmDialog title={t('settings.encryption.resetTrust')} message={t('settings.encryption.resetTrustWarning')}
          confirmLabel={t('settings.encryption.resetTrust')} busy={retryBusy}
          onConfirm={() => void retryRegistration(true)} onCancel={() => setResetManager(null)} />
      )}

      {backupConfirmVariant && (
        <ConfirmDialog
          title={t(BACKUP_CONFIRM_KEYS[backupConfirmVariant].title)}
          message={t(BACKUP_CONFIRM_KEYS[backupConfirmVariant].message)}
          confirmLabel={t(BACKUP_CONFIRM_KEYS[backupConfirmVariant].action)}
          variant="danger"
          onConfirm={() => {
            setBackupConfirmVariant(null)
            setShowBackupDialog(true)
          }}
          onCancel={() => setBackupConfirmVariant(null)}
        />
      )}

      {showBackupDialog && (
        <BackupPassphraseDialog
          onConfirm={handleBackupConfirm}
          onCancel={() => setShowBackupDialog(false)}
        />
      )}

      {showRestoreDialog && (
        <RestorePassphraseDialog
          onConfirm={handleRestoreConfirm}
          onCancel={() => setShowRestoreDialog(false)}
        />
      )}

      {showCheckCodeDialog && (
        <RestorePassphraseDialog
          hideReplaceWarning
          title={t('settings.encryption.backupCheckDialogTitle')}
          body={t('settings.encryption.backupCheckDialogBody')}
          confirmLabel={t('settings.encryption.backupCheckConfirm')}
          onConfirm={handleCheckCodeConfirm}
          onCancel={() => setShowCheckCodeDialog(false)}
        />
      )}

      {showRotateConfirm && (
        <ConfirmDialog
          title={t('settings.encryption.rotateConfirmTitle')}
          message={
            // Must stay in step with the routing predicate in
            // handleRotateConfirm (the `unknown` branch there decides
            // whether we actually re-publish). Under `unknown` this
            // deliberately overstates — "will be re-encrypted" when we only
            // know a backup might exist — because that is the safe
            // direction: the alternative is a passphrase-invalidating
            // re-publish the copy never warned about.
            backupState === 'unknown' || inSync
              ? t('settings.encryption.rotateConfirmMessageWithBackup')
              : t('settings.encryption.rotateConfirmMessage')
          }
          confirmLabel={t('settings.encryption.rotateConfirmAction')}
          variant="warning"
          onConfirm={handleRotateConfirm}
          onCancel={() => setShowRotateConfirm(false)}
        />
      )}

      {showRotatePassphraseDialog && (
        <BackupPassphraseDialog
          onConfirm={handleRotatePassphraseConfirm}
          onCancel={() => {
            if (!isRotating) setShowRotatePassphraseDialog(false)
          }}
        />
      )}

      {recoveryManager && <BackupRecoveryDialog client={client} manager={recoveryManager}
        onClose={() => setRecoveryManager(null)} onRestored={restoredFingerprint => {
          setFingerprint(restoredFingerprint)
          setRecoveryNeeded(false)
          setGenerationFailed(false)
          setRecoveryManager(null)
          useEncryptionSettingsStore.getState().notifyPluginRegistered()
          addToast('success', t('settings.encryption.restoreSuccess'))
        }} />}
      {pendingIdentityChoice && (
        <IdentityChoiceDialog
          reason={pendingIdentityChoice.reason}
          serverBackup={pendingIdentityChoice.serverBackup}
          publishedFingerprints={pendingIdentityChoice.publishedFingerprints}
          onRestoreFromServer={handleIdentityChoiceRestore}
          onImportFromFile={handleIdentityChoiceImportFile}
          onReplaceIdentity={handleIdentityChoiceReplace}
          onCancel={handleIdentityChoiceCancel}
        />
      )}

      {showExportFileDialog && (
        <BackupPassphraseDialog
          title={t('settings.encryption.exportFileDialogTitle')}
          body={t('settings.encryption.exportFileDialogBody')}
          confirmLabel={t('settings.encryption.exportFileAction')}
          onConfirm={handleExportFileConfirm}
          onCancel={() => setShowExportFileDialog(false)}
        />
      )}

      {showImportFileDialog && pendingImportFileArmored && (
        <RestorePassphraseDialog
          title={t('settings.encryption.importFileDialogTitle')}
          body={t('settings.encryption.importFileDialogBody')}
          confirmLabel={t('settings.encryption.importFileAction')}
          // Foreign keys (GnuPG / OpenKeychain) carry an arbitrary passphrase:
          // free-text entry with a reveal toggle, no autofill, trimming. A Fluux
          // backup file (Passphrase-Format: xep0373) gets the masked dashed input.
          mode="import"
          isBackupCode={parseArmorPassphraseFormat(pendingImportFileArmored) === 'xep0373'}
          onConfirm={handleImportFileConfirm}
          onCancel={() => {
            setShowImportFileDialog(false)
            setPendingImportFileArmored(null)
          }}
        />
      )}

      {pendingKeyPicker && (
        <KeyPickerDialog
          candidates={pendingKeyPicker.candidates}
          onConfirm={handleKeyPickerConfirm}
          onCancel={() => setPendingKeyPicker(null)}
        />
      )}
    </section>
  )
}

/**
 * Split a hex fingerprint into groups of 4 across two balanced lines so
 * it's easy to read and fills the available width. Works for any length:
 * 40 chars (v4/RFC 4880, SHA-1) → 10 groups, or 64 chars (v6/RFC 9580,
 * SHA-256) → 16 groups.
 */
function formatFingerprintMultiline(fp: string): string {
  const groups = fp.match(/.{1,4}/g)
  if (!groups || groups.length <= 1) return fp
  const mid = Math.ceil(groups.length / 2)
  return `${groups.slice(0, mid).join(' ')}\n${groups.slice(mid).join(' ')}`
}
