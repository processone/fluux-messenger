import { useId, useState } from 'react'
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
  const headingId = useId()
  const [expanded, setExpanded] = useState<string | null>(null)
  if (retries.length === 0) return null
  // One retry at a time: each send is followed by a fresh room check.
  const sending = retries.some(item => item.sending)
  return (
    <section aria-labelledby={headingId} className="mx-3 mb-1 rounded-md border border-fluux-border px-2 py-1 text-xs">
      <p id={headingId} className="flex items-center gap-1.5 font-medium">
        <Lock aria-hidden className="size-4 shrink-0 text-fluux-muted" />
        {t('chat.deliveryUnconfirmed')}
      </p>
      <ul className="max-h-36 overflow-y-auto">
        {retries.map(item => {
          const open = expanded === item.id
          return (
            <li key={item.id} className="flex items-start gap-2 py-0.5">
              <button type="button" aria-expanded={open} onClick={() => setExpanded(open ? null : item.id)}
                className="min-w-0 flex-1 text-start text-fluux-muted hover:text-fluux-text">
                {/* Tailwind emits `block` after `line-clamp-2`, so `block` on the collapsed text would undo its clamp. */}
                <bdi className={`break-words ${open ? 'block whitespace-pre-wrap' : 'line-clamp-2'}`}>{item.body}</bdi>
              </button>
              <button type="button" disabled={sending || blocked} onClick={() => { void onRetry(item) }}
                className="shrink-0 font-medium text-fluux-brand hover:underline disabled:opacity-50">
                {t('chat.retry')}
              </button>
              <button type="button" disabled={item.sending} onClick={() => onDismiss(item)}
                className="shrink-0 text-fluux-muted hover:underline disabled:opacity-50">
                {t('common.dismiss')}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
