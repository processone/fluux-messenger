import { ConfirmDialog } from './ConfirmDialog'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import { useToastStore } from '@/stores/toastStore'

/** Starts a new encrypted session with one device whose messages no longer open. Trust stays as it is. */
export function ResetSessionButton({ onReset, detail, disabled = false }: { detail: string; onReset: () => Promise<void>; disabled?: boolean }) {
  const { t } = useTranslation()
  const addToast = useToastStore((s) => s.addToast)
  const [busy, setBusy] = useState(false)

  // Keep the exact action the user saw, even if the device list refreshes.
  const [pending, setPending] = useState<{ run: typeof onReset; detail: string } | null>(null)
  const reset = async () => {
    if (!pending || busy || disabled) return
    setBusy(true)
    try {
      await pending.run()
      addToast('success', t('contacts.encryption.resetSessionDone'))
    } catch {
      addToast('error', t('contacts.encryption.resetSessionFailed'))
    } finally {
      setPending(null)
      setBusy(false)
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setPending({ run: onReset, detail })}
        disabled={!!pending || disabled}
        className="inline-flex items-center gap-1.5 text-xs text-fluux-muted hover:text-fluux-text underline min-h-[44px] disabled:opacity-50"
      >
        <RefreshCw className={`size-3.5 ${busy ? 'animate-spin' : ''}`} />
        {t('contacts.encryption.resetSession')}
      </button>
      {pending && !disabled && (
        <ConfirmDialog
          variant="warning"
          title={t('contacts.encryption.resetSession')}
          message={`\u2066${pending.detail}\u2069 — ${t('contacts.encryption.repairPrompt')}`}
          confirmLabel={t('contacts.encryption.confirmRepair')}
          busy={busy}
          onConfirm={() => void reset()}
          onCancel={() => setPending(null)}
        />
      )}
    </>
  )
}
