import { useEffect, useRef } from 'react'
import { useFloatingLayerBounds } from '@/hooks/useFloatingLayerBounds'
import { useTranslation } from 'react-i18next'
import { useHasHover } from '@/hooks'
import { useCloseOnEscape } from '@/hooks/useCloseOnEscape'
import { useSettingsStore, type ThemeMode } from '@/stores/settingsStore'
import data from '@emoji-mart/data'
import { Picker } from 'emoji-mart'
import { pickerLabels } from '@/emoji-search/labels'
import { resolveEmojiSearchLocale } from '@/emoji-search/packLoader'
import { loadLocalizedEmojiSearch } from '@/emoji-search/search'

interface EmojiPickerProps {
  onSelect: (emoji: string) => void
  onClose: () => void
  /** Fit a constrained touch menu, adapting the number of emoji columns. */
  dynamicWidth?: boolean
  /** Fit a held message's available space without scrolling its conversation. */
  maxHeight?: number
  /** The enclosing menu can own Escape to return to its parent view. */
  closeOnEscape?: boolean
  /** Contain wheel gestures here or let the enclosing menu finish scrolling clipped rows. */
  wheelBoundary?: 'grid' | 'menu'
}

function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'system') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }
  return mode
}

export function EmojiPicker({ onSelect, onClose, dynamicWidth = false, maxHeight, closeOnEscape = true, wheelBoundary }: EmojiPickerProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  useFloatingLayerBounds(containerRef, !dynamicWidth)
  const { i18n } = useTranslation()
  const locale = resolveEmojiSearchLocale(i18n.resolvedLanguage)
  const themeMode = useSettingsStore((s) => s.themeMode)
  const theme = resolveTheme(themeMode)
  // Only auto-focus the search on devices with a real keyboard. On touch the
  // emoji-mart search field would summon the on-screen keyboard, which covers
  // the emoji grid (especially inside the mobile reaction bottom sheet).
  const hasHover = useHasHover()

  // Callers pass fresh inline onSelect/onClose closures every render. Read onSelect
  // through a ref so the mount effect below does NOT depend on its identity —
  // otherwise a parent re-render while the picker is open (background presence/
  // typing/MAM churn re-rendering the message bubble) would tear down and
  // rebuild the emoji-mart web component, which reads as a flicker ("menu
  // disappears and reappears") and swallows the in-flight emoji click.
  // useCloseOnEscape reads the latest onClose the same way.
  const onSelectRef = useRef(onSelect)
  useEffect(() => {
    onSelectRef.current = onSelect
  })

  useEffect(() => {
    if (!containerRef.current) return

    // emoji-mart Picker is a web component — mount it imperatively
    const picker = new Picker({
      data,
      theme,
      onEmojiSelect: (emoji: { native: string }) => onSelectRef.current(emoji.native),
      searchPosition: 'sticky',
      previewPosition: 'none',
      skinTonePosition: 'search',
      perLine: 8,
      dynamicWidth,
      maxFrequentRows: 1,
      i18n: pickerLabels(locale),
      autoFocus: hasHover,
    })

    const container = containerRef.current
    const element = picker as unknown as HTMLElement
    if (dynamicWidth) element.style.width = '100%'
    if (maxHeight !== undefined) {
      element.style.minHeight = '0'
      element.style.maxHeight = `${maxHeight}px`
    }
    if (wheelBoundary) {
      // Stop the wheel before native list listeners or React portal bubbling can end
      // the message interaction, without cancelling the browser's default action.
      element.addEventListener('wheel', event => event.stopPropagation(), { passive: true })
      if (wheelBoundary === 'grid') {
        // Default scrolling can still chain to the conversation at an emoji-mart grid edge.
        picker.injectStyles('.scroll { overscroll-behavior-y: contain; }')
      }
    }
    container.appendChild(element)
    void loadLocalizedEmojiSearch(locale).then(onSearch => {
      // A late pack must not affect a replacement picker after a language switch.
      if (onSearch && element.isConnected) picker.update({ onSearch })
    })

    return () => element.remove()
  }, [theme, locale, hasHover, dynamicWidth, maxHeight, wheelBoundary])

  // Escape closes the picker when it is the overlay on top. Shortcut help opened over
  // the picker closes first and the picker stays (see useCloseOnEscape).
  useCloseOnEscape(onClose, closeOnEscape)

  return <div ref={containerRef} className={dynamicWidth ? 'w-full min-w-0' : undefined}
    onKeyDownCapture={(event) => {
      if (maxHeight === undefined || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
      const input = event.nativeEvent.composedPath()[0]
      if (!(input instanceof HTMLInputElement) || input.type !== 'search') return
      // The widget owns arrow navigation, but its unhandled defaults can scroll the conversation.
      if (event.key === 'Home') {
        event.preventDefault()
        const anchor = input.selectionDirection === 'backward' ? input.selectionEnd : input.selectionStart
        input.setSelectionRange(0, event.shiftKey ? anchor : 0, event.shiftKey ? 'backward' : 'none')
      } else if (event.key === 'End') {
        event.preventDefault()
        const anchor = input.selectionDirection === 'backward' ? input.selectionEnd : input.selectionStart
        input.setSelectionRange(event.shiftKey ? anchor : input.value.length, input.value.length, event.shiftKey ? 'forward' : 'none')
      } else if (
        event.key === 'ArrowUp' || event.key === 'ArrowDown' ||
        event.key === 'PageUp' || event.key === 'PageDown'
      ) {
        event.preventDefault()
      }
    }} />
}
