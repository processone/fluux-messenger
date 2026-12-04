import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { getFocusableElements } from './focusable'
import {
  focusNextTabStop,
  getComposedActiveElement,
  getComposedFocusableElements,
  getTabStops,
} from './composedFocus'

// A foreground trap retains its parent's restoration if its own opener disappears.
const trapRestorers = new WeakMap<HTMLElement, () => void>()

interface FocusTrapOptions {
  /** Preferred element to focus on open; falls back to the first focusable
   *  element, then the container itself. */
  initialFocusRef?: RefObject<HTMLElement | null>
  /** Replaces default restoration; a foreground trap can retain this callback when its opener disappears. */
  restoreFocus?: (opener: HTMLElement | null) => void
  /** Gate the trap (e.g. an overlay's `open`/`isOpen` flag). Default true. */
  active?: boolean
  /** For menus hosting web components: pick the opening focus through open shadow
   *  roots, skipping inert snapshots, and listen for Tab in the capture phase. */
  includeShadowRoots?: boolean
}

/**
 * Hard focus trap for an open modal / overlay:
 *
 * - moves focus into the container when it opens,
 * - cycles Tab / Shift+Tab within the container so focus never reaches the UI
 *   beneath it,
 * - restores the opener on cleanup by default, or calls the custom restorer;
 *   the caller decides whether that cleanup should move focus.
 *
 * The keydown listener is attached to the container (not `document`), so a
 * stacked overlay wins automatically: the lower overlay's container never
 * receives the event because focus lives in the top one.
 *
 * The returned function restores the default opener early, once, and cleanup then
 * leaves focus alone. It reports whether focus now sits on the opener, which an opener that refuses
 * focus does not; a custom
 * `restoreFocus` is never called early, so it reports false.
 *
 * Complements {@link useRestoreFocus}, which reclaims focus across OS window
 * blur; this hook owns entering and leaving the trap.
 */
export function useFocusTrap<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  { initialFocusRef, restoreFocus, active = true, includeShadowRoots = false }: FocusTrapOptions = {},
) {
  const openerRef = useRef<HTMLElement | null>(null)
  const returnNowRef = useRef<() => boolean>(() => false)
  useLayoutEffect(() => {
    if (!active) return
    const container = containerRef.current
    if (!container) return

    const focusableElements = includeShadowRoots ? getComposedFocusableElements : getFocusableElements

    // Captured before we move focus, so we can restore the opener on close.
    const previouslyFocused =
      document.activeElement instanceof HTMLElement &&
      !container.contains(document.activeElement)
        ? document.activeElement
        : null
    let inheritedRestore: (() => void) | undefined
    for (let owner = previouslyFocused; owner; owner = owner.parentElement) {
      inheritedRestore = trapRestorers.get(owner)
      if (inheritedRestore) break
    }

    // A custom restorer can defer focus until explicit close. StrictMode's probe
    // then leaves focus inside the panel, so retain the first captured opener.
    if (previouslyFocused) openerRef.current = previouslyFocused

    const restoreOpener = () => {
      if (restoreFocus) restoreFocus(openerRef.current)
      else if (previouslyFocused?.isConnected) previouslyFocused.focus({ preventScroll: true })
      else inheritedRestore?.()
    }
    trapRestorers.set(container, restoreOpener)

    // An exit animation keeps the trap mounted until a timer fires, and a timer can
    // fire seconds late, so the default restoration must not wait for it. It runs once
    // at close request and is skipped at cleanup; a custom restorer keeps its own timing.
    let returned = false
    returnNowRef.current = () => {
      if (returned) return true
      if (restoreFocus || !previouslyFocused?.isConnected) return false
      previouslyFocused.focus({ preventScroll: true })
      // A connected opener can still refuse focus (disabled, hidden, inert).
      returned = document.activeElement === previouslyFocused
      return returned
    }

    // Let the container hold focus itself when it has no focusable children, so
    // focus can never fall through to the page beneath.
    if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1')

    if (!container.contains(document.activeElement)) {
      const target =
        initialFocusRef?.current ?? focusableElements(container)[0] ?? container
      target.focus({ preventScroll: true })
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      // A control inside that already used Tab (a list moving its highlight) keeps focus,
      // and a key that belongs to an IME composition is the input method's.
      if (e.key !== 'Tab' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      // WebKit may skip buttons in its native Tab order depending on the OS keyboard
      // preference, so native Tab can leave the trap from any control. The trap owns the
      // complete traversal. A control that uses Tab itself must claim it in the capture
      // phase, because this listener runs before React's bubble handlers.
      e.preventDefault()
      const activeEl = getComposedActiveElement()
      if (!focusNextTabStop(getTabStops(container, activeEl), activeEl, e.shiftKey)) container.focus()
    }

    // Shadow-aware menus host widgets (the emoji picker) that may stop Tab
    // before it bubbles, so they listen in the capture phase. Other traps keep
    // the bubble phase so a nested inner trap wraps before its outer trap.
    const capture = includeShadowRoots
    container.addEventListener('keydown', handleKeyDown, capture)

    return () => {
      container.removeEventListener('keydown', handleKeyDown, capture)
      trapRestorers.delete(container)
      returnNowRef.current = () => false
      if (returned) return
      if (restoreFocus || previouslyFocused?.isConnected) restoreOpener()
      else if (inheritedRestore) {
        // Layout cleanup precedes DOM removal; the closing panel must no longer
        // look like a foreground focus owner when its parent decides where to return.
        queueMicrotask(() => {
          const focusedModal = document.activeElement?.closest('[data-modal="true"]')
          if (focusedModal && !focusedModal.contains(container)) return
          restoreOpener()
        })
      }
    }
  }, [containerRef, initialFocusRef, restoreFocus, active, includeShadowRoots])
  return useCallback(() => returnNowRef.current(), [])
}
