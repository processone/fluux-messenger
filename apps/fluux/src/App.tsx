import { useState, useEffect, useCallback, useRef } from 'react'
import { Routes, Route, Navigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useForgetWrapOnAccountChange } from '@/hooks/useForgetWrapOnAccountChange'
import { useWrapIdentityAliases } from '@/hooks/useWrapIdentityAliases'
import { useConnectionStatus, useXMPPContext } from '@fluux/sdk'
import type { E2EEManager } from '@fluux/sdk'
import { useE2EEPluginRegistration } from './hooks/useE2EEPluginRegistration'
import { isKeyLocked, parseArmorPassphraseFormat } from '@fluux/openpgp-plugin'
import { attemptCachedUnlockOrPrompt } from '@/e2ee/silentRestore'
import { probeRemoteIdentityState, identityChoiceFromProbe, pepReaderFor, type BackupProbeResult, type RestoreResult } from '@fluux/openpgp-plugin'
import type { OpenPGPPluginBase } from '@fluux/openpgp-plugin'
import { isOpenpgpEnabled } from './stores/encryptionSettingsStore'
import { useToastStore } from './stores/toastStore'
import { useAppUpdateStore } from './stores/appUpdateStore'
import { UnlockEncryptionDialog } from './components/UnlockEncryptionDialog'
import { BackupRecoveryDialog } from './components/BackupRecoveryDialog'
import { KeyPickerDialog } from './components/KeyPickerDialog'
import { IdentityChoiceDialog } from './components/IdentityChoiceDialog'
import { KeychainRetryOffer } from './components/KeychainRetryPanel'
import { RestorePassphraseDialog } from './components/RestorePassphraseDialog'
import { useWebUnlockDialogStore } from './stores/webUnlockDialogStore'
import { detectRenderLoop } from '@/utils/renderLoopDetector'
import { LoginScreen } from './components/LoginScreen'
import { ChatLayout } from './components/ChatLayout'
import { TabBlockedScreen } from './components/TabBlockedScreen'
import { UpdateModal } from './components/UpdateModal'
import { useSessionPersistence } from './hooks/useSessionPersistence'
import { getSession } from '@/utils/sessionStorage'
import { useTabCoordination } from './hooks/useTabCoordination'
import { useFullscreen } from './hooks/useFullscreen'
import { useTauriCloseHandler } from './hooks/useTauriCloseHandler'
import { useTauriFocusRestore } from './hooks/useTauriFocusRestore'
import { useAutoUpdate } from './hooks'
import { SETTINGS_ROUTE_PATH } from './hooks/useRouteSync'
import { useIgnoreSync } from './hooks/useIgnoreSync'
import { useExternalLinkHandler } from './hooks/useExternalLinkHandler'
import { usePlatformState } from './hooks/usePlatformState'
import { useFinishSendsInBackground } from './hooks/useFinishSendsInBackground'
import { useMcpBridge } from './hooks/useMcpBridge'
import { useAccountScopeRehydration } from './hooks/useAccountScopeRehydration'
import { useNativeContextMenuSuppression } from './hooks/useNativeContextMenuSuppression'
import { useWindowBehaviorSync } from './hooks/useWindowBehaviorSync'
import { endPushSession } from './hooks/useNativePush'
import { clearLocalData } from './utils/clearLocalData'
import { startMemoryProbe } from './utils/memoryProbe'
import { startSystemNotificationEffect } from '@/effects/systemNotificationEffect'
import { markConnectActive } from './utils/reconnectIntent'
import { platform } from './platform'
import { useCustomWindowChrome } from './platform/windowChrome'
import { installStartupCleanup } from './utils/startupRecovery'

// Fixed title bar height for macOS traffic lights (only used in Tauri on macOS)
const TITLEBAR_HEIGHT = 28

/**
 * Window drag strip for the screens that have no AppBar (sign-in, reconnect,
 * tab-blocked).
 */
function TitleBar() {
  const isFullscreen = useFullscreen()
  const customChrome = useCustomWindowChrome()

  // Frameless window (Windows): the strip is the only caption these screens
  // have. WindowControls draws the buttons over its inline end.
  if (customChrome) {
    return (
      <div
        data-tauri-drag-region
        className="fixed top-0 inset-x-0 bg-transparent"
        style={{ height: 'var(--fluux-window-titlebar-height)', zIndex: 9999 }}
      />
    )
  }

  // Reserves room for the macOS traffic lights; Linux keeps a native title
  // bar, so there is nothing to draw.
  if (!platform().overlaysNativeWindowControls || isFullscreen) return null

  return (
    <div
      data-tauri-drag-region
      className="fixed top-0 inset-x-0 bg-transparent"
      style={{ height: TITLEBAR_HEIGHT, zIndex: 9999 }}
    />
  )
}

function App() {
  // Detect render loops before they freeze the UI
  detectRenderLoop('App')

  const { status, jid: accountJid } = useConnectionStatus()
  useForgetWrapOnAccountChange(status, accountJid)
  useWrapIdentityAliases()
  const { client } = useXMPPContext()
  useEffect(() => installStartupCleanup(() => client.disconnect()), [client])
  useMcpBridge(client)
  const { t } = useTranslation()
  const addToast = useToastStore((s) => s.addToast)
  const tabCoordination = useTabCoordination(() => {
    // When another tab takes over, disconnect this client
    void client.disconnect()
  })
  useTauriCloseHandler()
  useTauriFocusRestore()
  useIgnoreSync()
  useExternalLinkHandler()
  useNativeContextMenuSuppression()
  useWindowBehaviorSync()
  // Must stay mounted even during the full-screen auto-reconnect spinner:
  // native keepalive / wake listeners are what unstick reconnect after long sleep.
  const { displayActive } = usePlatformState()
  useFinishSendsInBackground(client)
  useAccountScopeRehydration()
  const update = useAutoUpdate({ autoCheck: true })

  // Route system notifications: transient → toast, persistent → status line.
  useEffect(() => startSystemNotificationEffect(), [])

  // Opt-in memory/blob-pool probe (no-op unless localStorage['fluux:mem-probe']='1').
  // Diagnostic for the SM-resume avatar blob-URL leak class — see utils/memoryProbe.ts.
  useEffect(() => startMemoryProbe(), [])

  // Listen for --clear-storage CLI flag (Tauri only)
  // This clears all local data on startup when the flag is passed
  useEffect(() => {
    if (!platform().hasCommandLineFlags) return

    let disposed = false
    let unlisten: (() => void) | null = null

    const onClearStorageRequested = () => {
      void (async () => {
        console.log('[CLI] Clearing local storage due to --clear-storage flag')
        await endPushSession(client.push)
        try {
          await client.disconnect()
        } catch {
          // Ignore disconnect errors during forced cleanup
        }
        await clearLocalData({ allAccounts: true })
        window.location.reload()
      })()
    }

    const setupListener = async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event')
        const stop = await listen('clear-storage-requested', onClearStorageRequested)

        // Component unmounted before async listener setup completed.
        if (disposed) {
          stop()
        } else {
          unlisten = stop
        }
      } catch (err) {
        console.error('[CLI] Failed to register clear-storage listener:', err)
      }
    }

    void setupListener()

    return () => {
      disposed = true
      unlisten?.()
      unlisten = null
    }
  }, [client])

  // Track if we've shown the update modal this session (don't show again after dismiss)
  const [showUpdateModal, setShowUpdateModal] = useState(false)
  const [updateDismissed, setUpdateDismissed] = useState(false)

  // Show update modal when update is first detected (only once per session)
  useEffect(() => {
    if (update.available && !updateDismissed && !showUpdateModal) {
      setShowUpdateModal(true)
    }
  }, [update.available, updateDismissed, showUpdateModal])

  // Mirror desktop (Tauri) update availability into the shared app-update store so
  // the sidebar rail button can surface it and reopen this modal on click. The
  // platform action is registered here so the store stays free of Tauri specifics.
  useEffect(() => {
    useAppUpdateStore.getState().setDesktopUpdateAvailable(
      update.available && update.updaterEnabled,
      () => setShowUpdateModal(true),
    )
  }, [update.available, update.updaterEnabled])

  const handleUpdateDismiss = () => {
    // Only close the modal and stop it auto-reshowing this session — deliberately
    // do NOT wipe the update state, so the persistent rail button can reopen this
    // modal later (it renders only while `update.available` is true).
    setShowUpdateModal(false)
    setUpdateDismissed(true)
  }

  const showWebUnlockDialog = useWebUnlockDialogStore((s) => s.isOpen)
  const openWebUnlockDialog = useWebUnlockDialogStore((s) => s.openWebUnlockDialog)
  const closeWebUnlockDialog = useWebUnlockDialogStore((s) => s.closeWebUnlockDialog)
  // Set when auto-init detects a server-side OpenPGP identity for this
  // account but no local key. Forces the user through IdentityChoiceDialog
  // instead of the standard unlock dialog (which would otherwise reach
  // ensureKeyMaterial, hit the crypto guard, and surface an opaque error).
  // Keeping this state lifted here matches the existing pattern for
  // showWebUnlockDialog: App is the single owner of the connect-time
  // E2EE bootstrap flow.
  const [pendingIdentityChoice, setPendingIdentityChoice] = useState<{
    manager: E2EEManager
    accountJid: string
    serverBackup: BackupProbeResult
    publishedFingerprints: string[]
    // Why the dialog opened — drives the intro copy. `no-local-key` is the
    // fresh-device/new-browser case; `local-key-unrecoverable` is a present
    // but unreadable key (keychain/key desync, corruption, missing
    // passphrase) that the storage atomicity fix now surfaces for recovery.
    reason?: 'no-local-key' | 'local-key-unrecoverable'
  } | null>(null)
  // Holds the armored file content while the user types the file
  // passphrase. Decoupled from `pendingIdentityChoice` so the choice
  // dialog can dismiss as soon as the file is picked.
  const [pendingImportFile, setPendingImportFile] = useState<{ content: string; manager: E2EEManager } | null>(null)

  // Startup reconnect (tab session, remembered FAST token or keychain password).
  // `startupPending` is true from the first render while one is coming or in
  // flight, so the login form is never painted ahead of it; it ends with the
  // connection online or the startup's real outcome (see useSessionPersistence).
  const { startupPending } = useSessionPersistence(tabCoordination.claimConnection)

  useEffect(() => {
    if (status === 'online') {
      // Re-arm auto-reconnect: reaching 'online' means the user is connected on
      // purpose (manual login, keychain auto-connect, or a reload reconnect), so
      // future reloads should reconnect. This is the single chokepoint that
      // clears a prior logout's intent — it can only run on a transition INTO
      // 'online', never during logout (disconnect() flips status first).
      markConnectActive()
      // Mark that we've been online this session. LoginScreen reads this flag
      // to detect post-disconnect transitions and trigger a webview reload
      // (workaround for WRY losing native event delivery on macOS).
      // Uses '__wry_' prefix so clearLocalData() won't remove it (it only
      // clears 'fluux:' prefixed keys).
      sessionStorage.setItem('__wry_was_online', '1')
    }
  }, [status])

  const [recoveryManager, setRecoveryManager] = useState<E2EEManager | null>(null)
  const recoveryOffers = useRef(new WeakSet<object>())
  const [startupPicker, setStartupPicker] = useState<{
    manager: E2EEManager
    result: Extract<RestoreResult, { needsPicker: true }>
  } | null>(null)

  const handleE2EERegistered = useCallback(async (manager: E2EEManager) => {
    if (!isOpenpgpEnabled()) return
    // Only a macOS desktop secret-store refusal uses guided backup recovery.
    // Recognized desync/corruption, missing keys and other platforms retain
    // the existing IdentityChoiceDialog:
    //
    //   - `local-key-unrecoverable`: a local key exists but couldn't
    //     be unlocked (keychain/key desync, corruption, missing
    //     passphrase). The plugin stays registered and flags this so
    //     we don't dead-end on an opaque registration failure.
    //   - `no-local-key`: no local key while the server already
    //     advertises an identity (fresh device / cleared browser).
    //     Silent generation would fork the identity, so we route to a
    //     deliberate choice instead.
    const accountJid = manager.getAccountJid()
    const plugin = manager.getPlugin('openpgp') as
      | {
          hasNoLocalKey?: () => Promise<boolean>
          isKeyRecoveryNeeded?: () => boolean
          isKeyStorageUnavailable?: () => boolean
        }
      | null
      | undefined
    if (accountJid && plugin) {
      try {
        const recoveryNeeded = plugin.isKeyRecoveryNeeded?.() === true
        if (plugin.isKeyStorageUnavailable?.() && platform().shell === 'desktop' && platform().os === 'macos') {
          if (client.e2ee !== manager) return
          if (!recoveryOffers.current.has(plugin)) {
            recoveryOffers.current.add(plugin)
            setRecoveryManager(manager)
          }
          return
        }
        const hasNoLocal =
          !recoveryNeeded && plugin.hasNoLocalKey
            ? await plugin.hasNoLocalKey()
            : false
        if (client.e2ee !== manager) return
        // An unrecoverable local key always needs a decision (even with
        // no server backup, the user still needs import/replace). A
        // missing local key only needs one when the server holds an
        // identity to reconcile against.
        if (recoveryNeeded || hasNoLocal) {
          const state = await probeRemoteIdentityState(pepReaderFor(client), accountJid)
          if (client.e2ee !== manager) return
          if (recoveryNeeded || state.hasServerIdentity) {
            setPendingIdentityChoice({
              manager,
              accountJid,
              ...identityChoiceFromProbe(state),
              reason: recoveryNeeded
                ? 'local-key-unrecoverable'
                : 'no-local-key',
            })
            return
          }
        }
      } catch {
        // Probe failure (transient network, server down): fall through.
        // For an unrecoverable key we still open the dialog so the user
        // isn't stranded. The probe result stays `'unknown'` rather than
        // collapsing to "no backup": all three recovery paths remain
        // offered, and restore re-queries the server itself.
        if (client.e2ee !== manager) return
        if (plugin.isKeyRecoveryNeeded?.() === true) {
          setPendingIdentityChoice({
            manager,
            accountJid,
            ...identityChoiceFromProbe(null),
            reason: 'local-key-unrecoverable',
          })
          return
        }
      }
    }
    // Web-only: a stored-but-locked key needs the session passphrase.
    // Try the opt-in 24h cache first so the user skips re-entry; fall back
    // to the interactive dialog on miss or any failure (e.g. rotated key).
    if (client.e2ee !== manager) return
    if (platform().keyNeedsSessionPassphrase && isKeyLocked()) {
      await attemptCachedUnlockOrPrompt({
        accountJid,
        getUnlockPlugin: () =>
          (client.e2ee === manager ? manager.getPlugin('openpgp') : null) as
            | { unlock?: (pp: string) => Promise<{ recovered: boolean }> }
            | null
            | undefined,
        openDialog: () => {
          if (client.e2ee === manager) openWebUnlockDialog()
        },
      })
    }
  }, [client, openWebUnlockDialog])

  useE2EEPluginRegistration(client, handleE2EERegistered)

  // --- Identity-choice handlers (web first-login safety net) ---
  // Each resolves `pendingIdentityChoice` with one explicit recovery
  // path. Failures stay inside the dialog (the dialog's try/catch
  // surfaces the error to the user); success closes the dialog and
  // emits a toast. Toast strings reuse settings.encryption.restoreSuccess
  // — the user-visible outcome is identical regardless of which path
  // ran (the account is now usable for E2EE).

  const handleIdentityRestoreFromServer = useCallback(
    async (passphrase: string) => {
      const manager = pendingIdentityChoice?.manager
      if (!manager || client.e2ee !== manager) throw new Error(t('settings.encryption.recoveryAccountChanged'))
      const plugin = manager.getPlugin('openpgp') as
        | {
            restoreSecretKey?: (pp: string) => Promise<RestoreResult>
          }
        | null
        | undefined
      if (!plugin?.restoreSecretKey) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const result = await plugin.restoreSecretKey(passphrase)
      if (!manager || client.e2ee !== manager) return
      if ('needsPicker' in result) {
        setStartupPicker({ manager, result })
        setPendingIdentityChoice(null)
        return
      }
      setPendingIdentityChoice(null)
      // The plugin signals key-unlocked itself now (it re-runs deferred
      // decrypts via the SDK), so no notifyE2EEKeyUnlocked() call is needed.
      addToast('success', t('settings.encryption.restoreSuccess'))
    },
    [client, pendingIdentityChoice, t, addToast],
  )

  const handleIdentityImportFromFile = useCallback(async () => {
    const manager = pendingIdentityChoice?.manager
    if (!manager || client.e2ee !== manager) throw new Error(t('settings.encryption.recoveryAccountChanged'))
    const plugin = manager.getPlugin('openpgp') as
      | { pickKeyFile?: () => Promise<string | null> }
      | null
      | undefined
    if (!plugin?.pickKeyFile) return
    const content = await plugin.pickKeyFile()
    if (!content || !manager || client.e2ee !== manager) return
    // Close the choice dialog and hand off to the passphrase dialog.
    setPendingIdentityChoice(null)
    setPendingImportFile({ content, manager })
  }, [client, pendingIdentityChoice, t])

  const handleImportFilePassphrase = useCallback(
    async (passphrase: string) => {
      if (!pendingImportFile || client.e2ee !== pendingImportFile.manager) return
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | {
            importKeyFromFile?: (armored: string, pp: string) => Promise<RestoreResult>
          }
        | null
        | undefined
      if (!plugin?.importKeyFromFile) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const result = await plugin.importKeyFromFile(pendingImportFile.content, passphrase)
      if (client.e2ee !== pendingImportFile.manager) return
      if ('needsPicker' in result) {
        setStartupPicker({ manager: pendingImportFile.manager, result })
        setPendingImportFile(null)
        return
      }
      setPendingImportFile(null)
      addToast('success', t('settings.encryption.restoreSuccess'))
    },
    [client, pendingImportFile, t, addToast],
  )

  const handleIdentityReplaceIdentity = useCallback(async () => {
    const manager = pendingIdentityChoice?.manager
    if (!manager || client.e2ee !== manager) throw new Error(t('settings.encryption.recoveryAccountChanged'))
    const plugin = manager.getPlugin('openpgp') as
      | { retireAndGenerateIdentity?: () => Promise<unknown> }
      | null
      | undefined
    if (!plugin?.retireAndGenerateIdentity) {
      throw new Error(t('settings.encryption.backupPluginUnavailable'))
    }
    await plugin.retireAndGenerateIdentity()
    if (client.e2ee !== manager) return
    setPendingIdentityChoice(null)
    addToast('success', t('settings.encryption.restoreSuccess'))
  }, [client, pendingIdentityChoice, t, addToast])

  // FLM-304: the macOS keychain retry inside the choice unlocked the existing key.
  // Only the choice that asked closes; a newer one opened meanwhile stays.
  const handleIdentityKeychainUnlocked = useCallback((choice: NonNullable<typeof pendingIdentityChoice>) => {
    if (client.e2ee !== choice.manager) return
    setPendingIdentityChoice(current => current === choice ? null : current)
    addToast('success', t('settings.encryption.keychainRetry.success'))
  }, [client, t, addToast])

  // Check if we have a stored session (for reconnect scenarios)
  const hasSession = getSession() !== null

  // Startup reconnect, before the attempt has started: a brief full-screen
  // spinner. Once the attempt is in flight (status leaves 'disconnected') the
  // client has switched to the account and hydrated its local cache, so
  // ChatLayout shows the cached conversations with the inline reconnect
  // indicator instead. The startup owner (useSessionPersistence) ends
  // `startupPending` on online or on the startup's real outcome, so a wake
  // from sleep later never comes back here.
  if (startupPending && status === 'disconnected' && displayActive) {
    return (
      <>
        <TitleBar />
        <div className="edge-top flex h-screen items-center justify-center bg-fluux-bg">
          <div className="text-center">
            <div className="animate-spin rounded-full size-8 border-b-2 border-fluux-brand mx-auto mb-4" />
            <p className="text-fluux-muted">{t('status.reconnecting')}</p>
          </div>
        </div>
      </>
    )
  }

  // Show tab coordination screen when blocked or taken over (web only)
  if (platform().needsTabCoordination && (tabCoordination.blocked || tabCoordination.takenOver)) {
    return (
      <>
        <TitleBar />
        <TabBlockedScreen
          takenOver={tabCoordination.takenOver}
          onTakeOver={tabCoordination.takeOver}
        />
      </>
    )
  }

  // Route to LoginScreen for settled, non-recoverable connection states.
  //
  // 'disconnected' (user logout / cancel-reconnect) and 'error' (terminal
  // auth/conflict/initial-failure) are stable end states, so we always leave
  // ChatLayout for them. A *transient* drop uses 'reconnecting'/'verifying' and
  // keeps a stored session; those intentionally stay on ChatLayout so the
  // inline reconnect indicator shows and the user keeps their place. The
  // remaining `!hasSession` case covers a fresh login still in 'connecting'.
  //
  // Never while the startup reconnect is pending: its 'connecting' has no
  // session yet, and its 'error' may still be followed by the one permitted
  // keychain fallback. The startup owner clears `startupPending` exactly when
  // an error is final, a reconnect was cancelled or the user logged out, and
  // the status-keyed gate below then routes to the login form as before.
  //
  // Keying the terminal cases on `status` (which App subscribes to) is what
  // makes this reactive. A sessionStorage write from clearSession() does NOT
  // re-render App, so a gate that depended only on `!hasSession` could strand a
  // logged-out user on a stale ChatLayout whenever the post-disconnect store
  // reset left status/jid/error unchanged (it already does after disconnect()).
  // The status transition emitted by disconnect() is the reliable re-render trigger.
  if (!startupPending && (status === 'disconnected' || status === 'error' || (status !== 'online' && !hasSession))) {
    return (
      <>
        <TitleBar />
        <LoginScreen claimConnection={tabCoordination.claimConnection} />
      </>
    )
  }

  // Show main chat interface when online, reconnecting, or while the startup
  // reconnect is in flight (cached conversations, inline indicator).
  // Routes are defined but ChatLayout still handles view logic internally
  return (
    <>
      {/* No overlay TitleBar here: the desktop AppBar (rendered inside ChatLayout)
          hosts the macOS traffic lights, is the title bar of the frameless
          Windows window, and is the window drag region. The thin overlay
          TitleBar is kept only on the login / reconnect screens, which have no
          AppBar. */}
      <Routes>
        {/* Phase 1: All routes render ChatLayout, which handles view internally */}
        {/* Phase 2 will move view selection logic to route components */}
        <Route path="/messages/:jid?" element={<ChatLayout />} />
        <Route path="/rooms/:jid?" element={<ChatLayout />} />
        <Route path="/contacts/:jid?" element={<ChatLayout />} />
        <Route path="/archive/:jid?" element={<ChatLayout />} />
        <Route path="/events" element={<ChatLayout />} />
        <Route path="/search" element={<ChatLayout />} />
        <Route path="/saved" element={<ChatLayout />} />
        <Route path="/admin/*" element={<ChatLayout />} />
        <Route path={SETTINGS_ROUTE_PATH} element={<ChatLayout />} />
        {/* Default redirect to messages */}
        <Route path="/" element={<Navigate to="/messages" replace />} />
        {/* Catch-all for unknown routes */}
        <Route path="*" element={<Navigate to="/messages" replace />} />
      </Routes>
      {/* Update modal - shown on app launch when update is available */}
      {/* Disabled on Linux - users update through their distro package manager */}
      {showUpdateModal && update.available && update.updaterEnabled && (
        <UpdateModal
          state={update}
          onDownload={update.downloadAndInstall}
          onRelaunch={update.relaunchApp}
          onDismiss={handleUpdateDismiss}
        />
      )}
      {showWebUnlockDialog && (
        <UnlockEncryptionDialog
          client={client}
          onClose={() => closeWebUnlockDialog()}
        />
      )}
      {recoveryManager && <BackupRecoveryDialog client={client} manager={recoveryManager}
        onClose={() => setRecoveryManager(null)} onRestored={() => {
          setRecoveryManager(null)
          addToast('success', t('settings.encryption.restoreSuccess'))
        }} />}
      {startupPicker && client.e2ee === startupPicker.manager && <KeyPickerDialog
        candidates={startupPicker.result.candidates} onCancel={() => setStartupPicker(null)}
        onConfirm={async fingerprint => {
          const { manager, result } = startupPicker
          if (client.e2ee !== manager) return
          const plugin = manager.getPlugin('openpgp') as OpenPGPPluginBase
          await plugin.installSelectedKey(result.backupContext.message, result.backupContext.passphrase, fingerprint,
            { typedPassphrase: result.backupContext.typedPassphrase })
          if (client.e2ee !== manager) return
          setStartupPicker(null)
          addToast('success', t('settings.encryption.restoreSuccess'))
        }} />}
      {pendingIdentityChoice && client.e2ee === pendingIdentityChoice.manager && (
        <IdentityChoiceDialog
          reason={pendingIdentityChoice.reason}
          serverBackup={pendingIdentityChoice.serverBackup}
          publishedFingerprints={pendingIdentityChoice.publishedFingerprints}
          onRestoreFromServer={handleIdentityRestoreFromServer}
          onImportFromFile={handleIdentityImportFromFile}
          onReplaceIdentity={handleIdentityReplaceIdentity}
          onCancel={() => setPendingIdentityChoice(null)}
          advanced={pendingIdentityChoice.reason === 'local-key-unrecoverable' ? ({ onBusyChange }) => (
            <KeychainRetryOffer
              plugin={pendingIdentityChoice.manager.getPlugin('openpgp')}
              hintAction={t('settings.encryption.identityChoice.importFromFileTitle')}
              onBusyChange={onBusyChange}
              onUnlocked={() => handleIdentityKeychainUnlocked(pendingIdentityChoice)}
            />
          ) : undefined}
        />
      )}
      {pendingImportFile && client.e2ee === pendingImportFile.manager && (
        <RestorePassphraseDialog
          title={t('settings.encryption.importFileDialogTitle')}
          body={t('settings.encryption.importFileDialogBody')}
          confirmLabel={t('settings.encryption.importFileAction')}
          // Foreign keys (GnuPG / OpenKeychain) carry an arbitrary passphrase:
          // free-text entry with a reveal toggle, no autofill, trimming. A Fluux
          // backup file (Passphrase-Format: xep0373) gets the masked dashed input.
          mode="import"
          isBackupCode={parseArmorPassphraseFormat(pendingImportFile.content) === 'xep0373'}
          onConfirm={handleImportFilePassphrase}
          onCancel={() => setPendingImportFile(null)}
        />
      )}
    </>
  )
}

export default App
