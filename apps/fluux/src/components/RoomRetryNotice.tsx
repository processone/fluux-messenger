import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Lock } from 'lucide-react'
import type { RoomRetry } from '@/stores/roomRetryStore'

interface RoomRetryNoticeProps {
  retries: readonly RoomRetry[]
  /** Sends the text again, encrypted only. */
  onRetry: (retry: RoomRetry) => Promise<void>
  onDismiss: (retry: RoomRetry) => void
  /** The room's encryption check has not cleared sending. */
  blocked: boolean
}

/** Encrypted room messages whose delivery an interrupted connection left unconfirmed, above the composer. */
export function RoomRetryNotice({ retries, onRetry, onDismiss, blocked }: RoomRetryNoticeProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  if (retries.length === 0) return null
  const retry = async (item: RoomRetry) => {
    setBusy(true)
    try { await onRetry(item) } finally { setBusy(false) }
  }
  return (
    <ul className="mx-3 mb-1 space-y-1">
      {retries.map(item => (
        <li key={item.id} className="flex items-center gap-2 rounded-md border border-fluux-border px-2 py-1 text-xs">
          <Lock aria-hidden className="size-4 shrink-0 text-fluux-muted" />
          <span className="shrink-0 font-medium">{t('chat.deliveryUnconfirmed')}</span>
          <bdi className="min-w-0 flex-1 truncate text-fluux-muted" title={item.body}>{item.body}</bdi>
          <button type="button" disabled={busy || blocked} onClick={() => { void retry(item) }}
            className="shrink-0 font-medium text-fluux-brand hover:underline disabled:opacity-50">
            {t('chat.retry')}
          </button>
          <button type="button" disabled={busy} onClick={() => onDismiss(item)}
            className="shrink-0 text-fluux-muted hover:underline disabled:opacity-50">
            {t('common.dismiss')}
          </button>
        </li>
      ))}
    </ul>
  )
}
