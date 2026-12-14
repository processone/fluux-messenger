import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { Tooltip } from './Tooltip'
import { ModalOverlay } from './ModalOverlay'
import { type ShortcutDefinition, formatShortcutKey } from '@/hooks/useKeyboardShortcuts'

interface ShortcutHelpProps {
  shortcuts: ShortcutDefinition[]
  onClose: () => void
}

export function ShortcutHelp({ shortcuts, onClose }: ShortcutHelpProps) {
  const { t } = useTranslation()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const headingId = useId()

  const groupedShortcuts = shortcuts.filter((shortcut) => !shortcut.hidden).reduce((acc, shortcut) => {
    const section = shortcut.helpSection ?? shortcut.category
    if (!acc[section]) {
      acc[section] = []
    }
    acc[section].push(shortcut)
    return acc
  }, {} as Record<string, ShortcutDefinition[]>)

  const categoryTitles: Record<string, string> = {
    general: t('shortcuts.general'),
    pins: t('pins.group'),
    navigation: t('shortcuts.navigation'),
    actions: t('shortcuts.actions'),
  }

  const categoryOrder = ['general', 'pins', 'navigation', 'actions']

  return (
    // Escape closes this dialog through the overlay's own handler, so it joins the overlay
    // stack: opened over a context menu, it closes first and the menu stays (see
    // useCloseOnEscape).
    <ModalOverlay
      focusRef={headingRef}
      panelProps={{ role: 'dialog', 'aria-modal': true, 'aria-labelledby': headingId }}
      onClose={onClose}
      width="max-w-lg"
      panelClassName="max-h-[80vh] overflow-hidden flex flex-col"
    >
      {({ close }) => (
        <>
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-fluux-border">
          <h2 ref={headingRef} id={headingId} tabIndex={-1} className="no-focus-ring text-lg font-semibold text-fluux-text">{t('shortcuts.title')}</h2>
          <Tooltip content={t('common.close')} position="left">
            <button
              type="button"
              onClick={close}
              className="p-1.5 rounded hover:bg-fluux-hover text-fluux-muted hover:text-fluux-text transition-colors"
              aria-label={t('common.close')}
            >
              <X className="size-5" />
            </button>
          </Tooltip>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-6">
          {categoryOrder.map((category) => {
            const categoryShortcuts = groupedShortcuts[category]
            if (!categoryShortcuts || categoryShortcuts.length === 0) return null

            return (
              <div key={category}>
                <h3 className="text-xs font-semibold text-fluux-muted uppercase tracking-wider mb-3">
                  {categoryTitles[category] || category}
                </h3>
                <div className="space-y-2">
                  {categoryShortcuts.map((shortcut, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between py-1.5"
                    >
                      <span className="text-fluux-text">{t(shortcut.description)}</span>
                      <kbd className="px-2 py-1 bg-fluux-bg rounded text-sm font-mono text-fluux-muted border border-fluux-border">
                        {formatShortcutKey(shortcut)}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-fluux-border text-center">
          <span className="text-sm text-fluux-muted">
            {t('shortcuts.pressEscToClose')}
          </span>
        </div>
        </>
      )}
    </ModalOverlay>
  )
}
