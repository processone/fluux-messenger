import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import { useToastStore } from '@/stores/toastStore'

/** Starts a new encrypted session with one device whose messages no longer open. Trust stays as it is. */
export function ResetSessionButton({ onReset, disabled = false }: { onReset: () => Promise<void>; disabled?: boolean }) {
  const { t } = useTranslation()
  const addToast = useToastStore((s) => s.addToast)
  const [busy, setBusy] = useState(false)

  const reset = async () => {
    setBusy(true)
    try {
      await onReset()
      addToast('success', t('contacts.encryption.resetSessionDone'))
    } catch {
      addToast('error', t('contacts.encryption.resetSessionFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      onClick={() => void reset()}
      disabled={busy || disabled}
      className="inline-flex items-center gap-1.5 text-xs text-fluux-muted hover:text-fluux-text underline min-h-[44px] disabled:opacity-50"
    >
      <RefreshCw className={`size-3.5 ${busy ? 'animate-spin' : ''}`} />
      {t('contacts.encryption.resetSession')}
    </button>
  )
}
