import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Key, Loader2, Star } from 'lucide-react'
import type { KeyBundle } from '@fluux/openpgp-plugin'
import { BackupRecoveryFailure } from './BackupRecoveryFailure'
import { backupRecoveryError } from './backupRecoveryError'
import { ModalOverlay } from './ModalOverlay'

interface KeyPickerDialogProps {
  restoreBlocked?: boolean
  warning?: string
  /** What installing the selected key costs, shown under `warning`. */
  replaceWarning?: string
  recommendedFingerprint?: string
  candidates: KeyBundle[]
  onConfirm: (fingerprint: string) => Promise<void>
  onCancel: () => void
}

export function KeyPickerDialog({ restoreBlocked = false, warning, replaceWarning, recommendedFingerprint, candidates, onConfirm, onCancel }: KeyPickerDialogProps) {
  const { t, i18n } = useTranslation()

  const sorted = [...candidates].sort((a, b) => {
    const da = a.createdAt ? new Date(a.createdAt).getTime() : 0
    const db = b.createdAt ? new Date(b.createdAt).getTime() : 0
    return db - da
  })
  const recommendation = sorted.find(bundle => bundle.fingerprint === recommendedFingerprint)?.fingerprint ?? sorted[0]?.fingerprint ?? ''
  const [selected, setSelected] = useState(recommendation)
  const [isInstalling, setIsInstalling] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const failure = error ? backupRecoveryError(error, t, !!warning) : null
  const blocked = restoreBlocked || failure?.uncertain === true

  const handleConfirm = useCallback(async () => {
    if (!selected || blocked) return
    setIsInstalling(true)
    setError(null)
    try {
      await onConfirm(selected)
    } catch (err) {
      setError(err)
      setIsInstalling(false)
    }
  }, [onConfirm, selected, blocked])

  const formatDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleDateString(i18n.language, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
    } catch {
      return iso.slice(0, 10)
    }
  }

  return (
    <ModalOverlay
      onClose={onCancel}
      width="max-w-md"
      panelClassName="max-h-[calc(100vh-2rem)] flex flex-col overflow-hidden"
      dismissable={!isInstalling}
    >
        <div className="px-5 pt-5 pb-3">
          <h3 className="text-lg font-semibold text-fluux-text mb-1">
            {t(warning ? 'settings.encryption.recoveryConfirmTitle' : 'settings.encryption.keyPicker.title')}
          </h3>
          {warning && <p className="text-sm text-fluux-muted mb-3">{warning}</p>}
          {replaceWarning && <p className="text-sm font-medium text-fluux-text mb-3">{replaceWarning}</p>}
          <p className="text-sm text-fluux-muted">
            {t(warning ? 'settings.encryption.recoveryConfirmBody' : 'settings.encryption.keyPicker.body')}
          </p>
        </div>

        <div className="flex-1 overflow-y-auto min-h-0 px-5">
          <div className="space-y-2 mb-4">
            {sorted.map((bundle) => (
              <label
                key={bundle.fingerprint}
                className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                  selected === bundle.fingerprint
                    ? 'border-fluux-brand bg-fluux-brand/10'
                    : 'border-fluux-border bg-fluux-bg hover:border-fluux-active'
                } ${isInstalling ? 'opacity-50 cursor-not-allowed' : ''}`}
              >
                <input
                  type="radio"
                  name="key-picker"
                  value={bundle.fingerprint}
                  checked={selected === bundle.fingerprint}
                  disabled={isInstalling || blocked}
                  onChange={() => setSelected(bundle.fingerprint)}
                  className="accent-fluux-brand"
                />
                <Key className="size-4 text-fluux-muted flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className={`text-xs font-mono text-fluux-text ${warning ? 'break-all' : 'truncate'}`}>
                      {warning ? bundle.fingerprint.toUpperCase() : `…${bundle.fingerprint.slice(-8).toUpperCase()}`}
                    </span>
                    {bundle.fingerprint === recommendation && (
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-fluux-brand">
                        <Star className="size-3" />
                        {t('settings.encryption.keyPicker.recommended')}
                      </span>
                    )}
                  </div>
                  {bundle.createdAt && (
                    <span className="text-[11px] text-fluux-muted">
                      {t('settings.encryption.keyPicker.created')}{' '}
                      {formatDate(bundle.createdAt)}
                    </span>
                  )}
                </div>
              </label>
            ))}
          </div>

          <BackupRecoveryFailure failure={failure} blocked={blocked} />
        </div>

        <div className="px-5 pb-5 pt-3 flex gap-2 justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={isInstalling}
            className="px-4 py-2 text-sm text-fluux-text bg-fluux-hover hover:bg-fluux-active rounded-lg transition-colors disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!selected || isInstalling || blocked}
            className="flex items-center gap-1.5 px-4 py-2 text-sm text-white bg-fluux-brand hover:opacity-90 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isInstalling && <Loader2 className="size-3.5 animate-spin" />}
            {t('settings.encryption.keyPicker.confirm')}
          </button>
        </div>
    </ModalOverlay>
  )
}
