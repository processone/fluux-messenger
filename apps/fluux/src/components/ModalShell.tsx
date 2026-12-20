import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { Tooltip } from './Tooltip'
import { ModalOverlay } from './ModalOverlay'

interface ModalShellProps {
  title: React.ReactNode
  dialogLabel?: string
  closeInTabOrder?: boolean
  align?: 'center' | 'top'
  onClose: () => void
  /** Cancel in-flight work before the dismiss animation starts. */
  onDismissRequest?: () => void
  /** Block every dismissal before the exit transition while an operation runs. */
  dismissable?: boolean
  /** Tailwind width class for the panel, e.g. 'max-w-sm' (default), 'max-w-md', 'w-80' */
  width?: string
  /** Extra classes on the panel div, e.g. 'max-h-[80vh]' */
  panelClassName?: string
  /** Where focus lands on open. `'panel'` avoids ringing a content control in a
   *  read-only modal; defaults to `'auto'` (first focusable child). See
   *  {@link ModalOverlay}. */
  initialFocus?: 'auto' | 'panel'
  /** Override the default return to the opener for a picker with a disappearing opener. */
  restoreFocus?: (opener: HTMLElement | null) => void
  children: React.ReactNode
}

/**
 * Standard titled modal: a {@link ModalOverlay} (glass panel + scrim + transition
 * + focus restore + Escape) with a header carrying the title and a close button.
 * Use this for the common case; reach for ModalOverlay directly only when the
 * header is bespoke (e.g. the verify-peer dialog).
 */
export function ModalShell({
  title,
  dialogLabel,
  closeInTabOrder = false,
  align,
  onClose,
  onDismissRequest,
  dismissable = true,
  width = 'max-w-sm',
  panelClassName,
  initialFocus,
  restoreFocus,
  children,
}: ModalShellProps) {
  const { t } = useTranslation()

  return (
    <ModalOverlay onDismissRequest={onDismissRequest} align={align} onClose={onClose} dismissable={dismissable} onEscape={dismissable ? undefined : () => {}} width={width} panelClassName={panelClassName} initialFocus={initialFocus} restoreFocus={restoreFocus} panelProps={dialogLabel ? { role: 'dialog', 'aria-modal': true, 'aria-label': dialogLabel } : undefined}>
      {({ close }) => (
        <>
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-fluux-hover flex-shrink-0">
            <h2 className="text-lg font-semibold text-fluux-text">{title}</h2>
            <Tooltip content={t('common.close')}>
              <button
                type="button"
                onClick={close}
                disabled={!dismissable}
                aria-label={t('common.close')}
                // Unless the caller opts in, Escape is the keyboard dismissal and the X is
                // kept out of the tab order (and thus the focus trap's initial
                // target) so opening a modal never lands focus here — which would
                // otherwise draw the focus ring and pop this tooltip unprompted.
                tabIndex={closeInTabOrder ? undefined : -1}
                className="p-1 text-fluux-muted hover:text-fluux-text rounded hover:bg-fluux-hover tap-target"
              >
                <X className="size-4" />
              </button>
            </Tooltip>
          </div>

          {children}
        </>
      )}
    </ModalOverlay>
  )
}
