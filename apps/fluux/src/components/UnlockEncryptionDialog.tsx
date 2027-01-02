import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import type { XMPPClient } from '@fluux/sdk/core'
import { getBareJid } from '@fluux/sdk'
import { KeyFilePassphraseDialog } from './KeyFilePassphraseDialog'
import { KeyPickerDialog } from './KeyPickerDialog'
import { KeyPickerRequiredError, NoRecoveryAvailableError } from '@fluux/openpgp-plugin'
import type { KeyBundle, BackupProbeResult, BackupContext, KeyInstallOptions } from '@fluux/openpgp-plugin'
import { platform } from '@/platform'
import { wrongPassphraseMessage } from './backupRecoveryError'
import { ModalOverlay } from './ModalOverlay'
import {
  cachePassphrase,
  clearCachedPassphrase,
  getRememberPassphrasePreference,
  setRememberPassphrasePreference,
} from '@fluux/openpgp-plugin'

interface UnlockEncryptionDialogProps {
  client: XMPPClient
  onClose: (unlocked: boolean) => void
}

/**
 * Passphrase dialog for the web OpenPGP plugin.
 *
 * Auto-detects the right mode:
 * - "unlock"  — local key exists, prompt for passphrase to decrypt it
 * - "restore" — no local key but a server backup exists, offer recovery
 * - "setup"   — no local key and no backup, first-time key generation
 *
 * The plugin's `unlock(passphrase)` handles all three flows and returns
 * `{ recovered: boolean }`. It may throw `KeyPickerRequiredError` (multiple
 * backup keys found) or `NoRecoveryAvailableError` (nothing to recover from).
 *
 * Encryption is opt-in — the skip button is always visible so the user can
 * send without encryption if they choose.
 */
export function UnlockEncryptionDialog({ client, onClose }: UnlockEncryptionDialogProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const importButtonRef = useRef<HTMLButtonElement | null>(null)
  const passphraseId = useId()
  const confirmPassphraseId = useId()

  const [passphrase, setPassphrase] = useState('')
  const [confirmPassphrase, setConfirmPassphrase] = useState('')
  const [rememberPassphrase, setRememberPassphrase] = useState(getRememberPassphrasePreference)
  type DialogMode = 'unlock' | 'restore' | 'setup'
  const [mode, setMode] = useState<DialogMode | null>(null)
  const [recovered, setRecovered] = useState(false)
  const [noRecovery, setNoRecovery] = useState<{ hadLocalKey: boolean } | null>(null)
  const [importFile, setImportFile] = useState<string | null>(null)
  const [importCancelled, setImportCancelled] = useState(false)
  const [picker, setPicker] = useState<{
    candidates: KeyBundle[]
    backupContext: BackupContext
  } | null>(null)
  const [isWorking, setIsWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | {
          hasNoLocalKey?: () => Promise<boolean>
          probeSecretKeyBackup?: () => Promise<BackupProbeResult>
        }
      | null
      | undefined
    if (!plugin?.hasNoLocalKey) {
      setMode('unlock')
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const noLocal = await plugin.hasNoLocalKey!()
        if (!noLocal) {
          if (!cancelled) setMode('unlock')
          return
        }
        // Only a server-confirmed `absent` justifies offering to create a new
        // key. `unknown` means we could not rule out a backup, and guessing
        // wrong toward setup risks forking the identity; guessing wrong toward
        // restore only produces an error this dialog already handles.
        // A plugin exposing `hasNoLocalKey` but not `probeSecretKeyBackup`
        // hasn't told us anything about the server — that is not a
        // confirmed absence, so fall back to `unknown` (routes to
        // `restore`), not `absent` (routes to `setup`).
        const probe = plugin.probeSecretKeyBackup
          ? await plugin.probeSecretKeyBackup()
          : 'unknown'
        if (!cancelled) setMode(probe === 'absent' ? 'setup' : 'restore')
      } catch {
        if (!cancelled) setMode('unlock')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [client])

  useEffect(() => {
    inputRef.current?.focus()
  }, [mode])

  const handleConfirm = useCallback(async () => {
    if (!passphrase.trim()) return
    if (passphrase.length < 8) {
      setError(t('settings.encryption.unlockPassphraseTooShort'))
      return
    }
    if (mode === 'setup' && passphrase !== confirmPassphrase) {
      setError(t('settings.encryption.unlockPassphraseMismatch'))
      return
    }

    setIsWorking(true)
    setError(null)
    try {
      const plugin = client.e2ee?.getPlugin('openpgp') as
        | { unlock?: (pp: string) => Promise<{ recovered: boolean }> }
        | null
        | undefined
      if (!plugin?.unlock) {
        throw new Error(t('settings.encryption.backupPluginUnavailable'))
      }
      const result = await plugin.unlock(passphrase)
      // unlock() signals key-unlocked itself now — happy path directly, or via
      // restoreSecretKey → doInstallKey on recovery — so the SDK re-runs
      // deferred decrypts without an explicit notifyE2EEKeyUnlocked() here.
      // Persist the remember-passphrase choice and (un)cache accordingly. Only
      // meaningful on web; on Tauri the checkbox is not rendered and the jid
      // guard below makes this a no-op anyway.
      if (mode === 'unlock' && platform().keyNeedsSessionPassphrase) {
        const full = client.getJid()
        const bareJid = full ? getBareJid(full) : null
        setRememberPassphrasePreference(rememberPassphrase)
        if (bareJid) {
          if (rememberPassphrase) await cachePassphrase(bareJid, passphrase)
          else await clearCachedPassphrase(bareJid)
        }
      }
      if (result?.recovered) {
        setRecovered(true)
        setTimeout(() => onClose(true), 1500)
        return
      }
      onClose(true)
    } catch (err) {
      if (err instanceof KeyPickerRequiredError) {
        setPicker({ candidates: err.candidates, backupContext: err.backupContext })
        setIsWorking(false)
        return
      }
      if (err instanceof NoRecoveryAvailableError) {
        setNoRecovery({ hadLocalKey: err.hadLocalKey })
        setIsWorking(false)
        return
      }
      setError(wrongPassphraseMessage(err, t) ?? (err instanceof Error ? err.message : String(err)))
      setIsWorking(false)
    }
  }, [passphrase, confirmPassphrase, mode, client, onClose, t, rememberPassphrase])

  const handlePickKeyFile = useCallback(async () => {
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { pickKeyFile?: () => Promise<string | null> }
      | null
      | undefined
    const content = await plugin?.pickKeyFile?.()
    if (!content) return
    setImportFile(content)
  }, [client])

  const handleImportKeyFile = useCallback(async (filePassphrase: string) => {
    if (!importFile) return
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | {
          importKeyFromFile?: (armored: string, pp: string) => Promise<
            | { fingerprint: string }
            | { needsPicker: true; candidates: KeyBundle[]; backupContext: BackupContext }
          >
        }
      | null
      | undefined
    if (!plugin?.importKeyFromFile) {
      throw new Error(t('settings.encryption.backupPluginUnavailable'))
    }
    const result = await plugin.importKeyFromFile(importFile, filePassphrase)
    if ('needsPicker' in result) {
      setPicker({ candidates: result.candidates, backupContext: result.backupContext })
      setNoRecovery(null)
      setImportFile(null)
      return
    }
    onClose(true)
  }, [client, importFile, onClose, t])

  const title =
    mode === 'setup'
      ? t('settings.encryption.unlockDialogSetupTitle')
      : mode === 'restore'
        ? t('settings.encryption.unlockDialogRestoreTitle')
        : t('settings.encryption.unlockDialogTitle')

  const body =
    mode === 'setup'
      ? t('settings.encryption.unlockDialogSetupBody')
      : mode === 'restore'
        ? t('settings.encryption.unlockDialogRestoreBody')
        : t('settings.encryption.unlockDialogBody')

  const confirmLabel =
    mode === 'setup'
      ? t('settings.encryption.unlockSetupAction')
      : mode === 'restore'
        ? t('settings.encryption.restoreAction')
        : t('settings.encryption.unlockAction')

  // A key kept in this browser has its own passphrase, which need not be the server backup's.
  const passphraseLabel =
    mode === 'restore'
      ? t('settings.encryption.identityChoice.restorePassphraseLabel')
      : t('settings.encryption.restorePassphraseLabel')
  const passphrasePlaceholder =
    mode === 'restore'
      ? t('settings.encryption.restorePassphrasePlaceholder')
      : t('settings.encryption.unlockPassphrasePlaceholder')

  const loading = mode === null

  // The file has its own passphrase, not the one typed to unlock this browser's key.
  if (importFile) {
    return (
      <KeyFilePassphraseDialog
        file={importFile}
        verbatim
        onConfirm={handleImportKeyFile}
        onCancel={() => {
          setImportCancelled(true)
          setImportFile(null)
        }}
      />
    )
  }

  return (
    <ModalOverlay
      onClose={() => onClose(false)}
      width="max-w-md"
      panelClassName="max-h-[calc(100vh-2rem)] flex flex-col overflow-hidden"
      dismissable={!isWorking}
      // The import prompt takes this dialog's place, so a cancelled import reopens it on that button.
      focusRef={importCancelled ? importButtonRef : inputRef}
      panelProps={{
        role: 'dialog',
        'aria-modal': true,
        'aria-labelledby': 'unlock-encryption-dialog-title',
        'aria-describedby': 'unlock-encryption-dialog-body',
        'aria-busy': loading || isWorking || undefined,
      }}
    >
        <form
          onSubmit={(e) => { e.preventDefault(); void handleConfirm() }}
          className="contents"
        >
        {/* Hidden username distinguishes this entry from the XMPP login in password managers. */}
        <input type="text" name="username" autoComplete="section-openpgp username" value="openpgp-passphrase" readOnly aria-hidden="true" className="hidden" />
        <div className="px-5 pt-5 pb-3">
          <h3 id="unlock-encryption-dialog-title" className="text-lg font-semibold text-fluux-text mb-1">
            {loading ? ' ' : title}
          </h3>
          <p id="unlock-encryption-dialog-body" className="text-sm text-fluux-muted">{loading ? ' ' : body}</p>
        </div>

        <div className="flex-1 overflow-y-auto min-h-0 px-5">
          <label htmlFor={passphraseId} className="block text-sm text-fluux-text mb-1">
            {passphraseLabel}
          </label>
          <input
            id={passphraseId}
            ref={inputRef}
            type="password"
            name="passphrase"
            autoComplete={mode === 'setup' ? 'section-openpgp new-password' : 'section-openpgp current-password'}
            value={passphrase}
            disabled={isWorking || loading}
            onChange={(e) => {
              setPassphrase(e.target.value)
              if (error) setError(null)
            }}
            placeholder={passphrasePlaceholder}
            className="w-full px-3 py-2 mb-3 rounded-lg bg-fluux-bg border border-fluux-hover text-fluux-text disabled:opacity-50"
          />

          {mode === 'setup' && (
            <>
              <label htmlFor={confirmPassphraseId} className="block text-sm text-fluux-text mb-1">
                {t('settings.encryption.unlockConfirmPassphraseLabel')}
              </label>
              <input
                id={confirmPassphraseId}
                type="password"
                name="confirm-passphrase"
                autoComplete="section-openpgp new-password"
                value={confirmPassphrase}
                disabled={isWorking}
                onChange={(e) => {
                  setConfirmPassphrase(e.target.value)
                  if (error) setError(null)
                }}
                placeholder={passphrasePlaceholder}
                className="w-full px-3 py-2 mb-3 rounded-lg bg-fluux-bg border border-fluux-hover text-fluux-text disabled:opacity-50"
              />
            </>
          )}

          {mode === 'unlock' && platform().keyNeedsSessionPassphrase && (
            <label className="flex items-start gap-2 mb-3 cursor-pointer select-none">
              <input
                type="checkbox"
                aria-label={t('settings.encryption.rememberPassphrase')}
                checked={rememberPassphrase}
                disabled={isWorking || loading}
                onChange={(e) => setRememberPassphrase(e.target.checked)}
                className="mt-0.5"
              />
              <span className="text-sm text-fluux-text">
                {t('settings.encryption.rememberPassphrase')}
                <span className="block text-xs text-fluux-muted">
                  {t('settings.encryption.rememberPassphraseHint')}
                </span>
              </span>
            </label>
          )}

          {recovered && (
            <p className="text-xs text-fluux-green mb-3">
              {t('settings.encryption.unlockRecoveredNote')}
            </p>
          )}
          {noRecovery && (
            <div className="mb-3 space-y-2">
              <p className="text-xs text-fluux-text">
                {noRecovery.hadLocalKey
                  ? t('settings.encryption.unlockNoRecoveryBody')
                  : t('settings.encryption.unlockNoKeyNoBackupBody')}
              </p>
              <button
                ref={importButtonRef}
                type="button"
                onClick={() => { void handlePickKeyFile() }}
                className="px-3 py-1.5 text-sm bg-fluux-hover hover:bg-fluux-active text-fluux-text rounded transition-colors"
              >
                {t('settings.encryption.importFileAction')}
              </button>
            </div>
          )}

          {error && (
            <p className="text-xs text-fluux-error mb-3 break-words">{error}</p>
          )}
        </div>

        <div className="px-5 pb-5 pt-3 flex gap-2 justify-end">
          <button
            type="button"
            onClick={() => onClose(false)}
            disabled={isWorking}
            className="px-4 py-2 text-sm text-fluux-text bg-fluux-hover hover:bg-fluux-active rounded-lg transition-colors disabled:opacity-50"
          >
            {t('settings.encryption.unlockSkip')}
          </button>
          <button
            type="submit"
            disabled={!passphrase.trim() || isWorking || loading}
            className="flex items-center gap-1.5 px-4 py-2 text-sm text-white bg-fluux-brand hover:opacity-90 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isWorking && <Loader2 className="size-3.5 animate-spin" />}
            {loading ? '    ' : confirmLabel}
          </button>
        </div>
        </form>

      {picker && (
        <KeyPickerDialog
          candidates={picker.candidates}
          onConfirm={async (selectedFingerprint) => {
            const plugin = client.e2ee?.getPlugin('openpgp') as
              | { installSelectedKey?: (msg: string, pp: string, fp: string, options?: KeyInstallOptions) => Promise<{ fingerprint: string }> }
              | null
              | undefined
            if (!plugin?.installSelectedKey) return
            await plugin.installSelectedKey(
              picker.backupContext.message,
              picker.backupContext.passphrase,
              selectedFingerprint,
              { typedPassphrase: picker.backupContext.typedPassphrase },
            )
            setPicker(null)
            onClose(true)
          }}
          onCancel={() => setPicker(null)}
        />
      )}
    </ModalOverlay>
  )
}
