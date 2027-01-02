import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useConnection, type E2EEManager } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import type { RestoreResult } from '@fluux/openpgp-plugin'
import type { OpenPGPPluginBase } from '@fluux/openpgp-plugin'
import { ModalOverlay } from './ModalOverlay'
import { KeyFilePassphraseDialog, hasOwnPassphrase } from './KeyFilePassphraseDialog'
import { RestorePassphraseDialog } from './RestorePassphraseDialog'
import { KeyPickerDialog } from './KeyPickerDialog'
import { backupRecoveryError } from './backupRecoveryError'
import { BackupRecoveryFailure } from './BackupRecoveryFailure'

/** FLM-343: one account-bound flow for startup and Settings. Preview never installs;
 * even a single automatically selected key is confirmed with its fingerprint. */
export function BackupRecoveryDialog({ client, manager, onClose, onRestored }: {
  client: XMPPClient
  manager: E2EEManager
  onClose: () => void
  onRestored: (fingerprint: string) => void
}) {
  const { t } = useTranslation()
  const { jid } = useConnection()
  const [plugin] = useState(() => manager.getPlugin('openpgp') as OpenPGPPluginBase | null)
  const accountJid = manager.getAccountJid()
  const current = () => client.e2ee === manager && manager.getPlugin('openpgp') === plugin
    && manager.getAccountJid() === accountJid && jid?.split('/')[0] === accountJid
  const [source, setSource] = useState<'choose' | 'server' | 'file'>('choose')
  const [file, setFile] = useState<string | null>(null)
  const [preview, setPreview] = useState<(Extract<RestoreResult, { needsPicker: true }> & { restoreBlocked: boolean }) | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { if (!current()) onClose() })
  const assertCurrent = () => {
    if (!mounted.current || !current() || !plugin || !accountJid) throw new Error(t('settings.encryption.recoveryAccountChanged'))
  }
  const pickFile = async () => {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      assertCurrent()
      const content = await plugin!.pickKeyFile()
      assertCurrent()
      if (content) { setFile(content); setSource('file') }
    } catch (e) { if (mounted.current) setError(e) }
    finally { running.current = false; if (mounted.current) setBusy(false) }
  }
  const readBackup = async (passphrase: string) => {
    assertCurrent()
    const mode = { accountJid: accountJid! }
    const result = source === 'file'
      ? await plugin!.importKeyFromFile(file!, passphrase, mode)
      : await plugin!.restoreSecretKey(passphrase, mode)
    assertCurrent()
    if (!('needsPicker' in result)) throw new Error(t('settings.encryption.recoveryPreviewInvalid'))
    // Snapshot a previous unsettled restore only when entering this preview.
    // The current install sets the mutable guard while pending, not a restart error.
    setPreview({ ...result, restoreBlocked: plugin!.isBackupRestoreUncertain?.() === true })
  }
  const install = async (fingerprint: string) => {
    if (running.current || !preview) return
    running.current = true
    try {
      assertCurrent()
      const result = await plugin!.installSelectedKey(preview.backupContext.message,
        preview.backupContext.passphrase, fingerprint, { accountJid: accountJid!,
          ...(preview.backupContext.typedPassphrase !== undefined ? { typedPassphrase: preview.backupContext.typedPassphrase } : {}) })
      assertCurrent()
      onRestored(result.fingerprint)
    } finally { running.current = false }
  }
  if (!current()) return null
  if (preview) return <KeyPickerDialog candidates={preview.candidates} recommendedFingerprint={preview.recommendedFingerprint} onConfirm={install} onCancel={onClose}
    restoreBlocked={preview.restoreBlocked} warning={t('settings.encryption.recoveryWarning', { account: accountJid })}
    replaceWarning={source === 'file' ? t('settings.encryption.importFileWarning') : undefined} />
  const question = { title: t('settings.encryption.recoveryTitle'), confirmLabel: t('settings.encryption.recoveryPreview'),
    body: source === 'file' && hasOwnPassphrase(file!) ? t('settings.encryption.recoveryKeyFileBody')
      : t('settings.encryption.recoveryCodeBody', { account: accountJid }),
    onConfirm: readBackup, onCancel: onClose }
  if (source === 'file') return <KeyFilePassphraseDialog file={file!} hideReplaceWarning {...question} />
  if (source === 'server') return <RestorePassphraseDialog {...question} />
  return <ModalOverlay onClose={onClose} dismissable={!busy} width="max-w-lg">
    <div className="p-5 space-y-4">
      <h3 className="text-lg font-semibold text-fluux-text">{t('settings.encryption.recoveryTitle')}</h3>
      <p className="text-sm text-fluux-muted">{t(plugin?.isKeyRecoveryNeeded?.() ? 'settings.encryption.recoveryFailedBody' : 'settings.encryption.recoveryBody', { account: accountJid })}</p>
      <div className="flex flex-col gap-2">
        <button type="button" className="px-4 py-2 rounded-lg bg-fluux-brand text-white" disabled={busy} onClick={() => setSource('server')}>{t('settings.encryption.identityChoice.restoreFromServerTitle')}</button>
        <button type="button" className="px-4 py-2 rounded-lg bg-fluux-hover text-fluux-text" disabled={busy} onClick={() => void pickFile()}>{t('settings.encryption.identityChoice.importFromFileTitle')}</button>
      </div>
      <BackupRecoveryFailure failure={error ? backupRecoveryError(error, t, true) : null} />
      <button type="button" className="px-4 py-2 rounded-lg bg-fluux-hover text-fluux-text" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
    </div>
  </ModalOverlay>
}
