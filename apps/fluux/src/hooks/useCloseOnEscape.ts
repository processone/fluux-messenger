import { useLayoutEffect, useRef, type RefObject } from 'react'

interface Overlay {
  modalRef?: RefObject<HTMLElement | null>
}

// Overlays currently listening for Escape, in the order they opened. The last one is on top.
const openOverlays: Overlay[] = []

export function hasOpenKeyboardOverlay(): boolean {
  return openOverlays.length > 0 || document.querySelector('[data-modal="true"], [role="dialog"], [role="menu"], [data-keyboard-overlay]') !== null
}

// Escape presses already given to an overlay, so one press never closes two of them.
const handledEscapes = new WeakSet<Event>()

/**
 * The overlay that takes the next Escape: the one opened last. When that one is a modal,
 * the modal drawn on top takes it instead. Modals share a z-index, so the last
 * `data-modal` root in the page is drawn over the others, whatever order they opened in:
 * the startup encryption dialog is drawn over shortcut help opened after it. A menu opened
 * after that modal came from it and is drawn over it, so the last such menu goes first:
 * the image menu in the lightbox closes before the lightbox, even with shortcut help
 * opened after it and drawn behind. A modal on top that is not in the stack (it handles
 * Escape itself, or not at all) leaves it to nobody here.
 */
function escapeTarget(): Overlay | undefined {
  const top = openOverlays[openOverlays.length - 1]
  if (!top?.modalRef) return top
  const modals = document.querySelectorAll('[data-modal="true"]')
  const drawnOnTop = modals[modals.length - 1]
  let modal = openOverlays.length - 1
  while (modal >= 0 && openOverlays[modal].modalRef?.current !== drawnOnTop) modal--
  if (modal < 0) return undefined
  for (let i = openOverlays.length - 1; i > modal; i--) {
    if (!openOverlays[i].modalRef) return openOverlays[i]
  }
  return openOverlays[modal]
}

/**
 * Close an overlay when Escape is pressed, CONSUMING the event so it cannot also
 * trigger the app's window-level keyboard shortcuts.
 *
 * The shortcut layer (useKeyboardShortcuts) listens on `window`; its Escape branch
 * falls through to `onConversationEscape`, which marks the conversation read and
 * calls `scrollToBottom()`. An overlay that closes on Escape via its own document
 * listener but lets the event keep bubbling therefore fires BOTH: it closes AND
 * snaps a reader who had scrolled up into history back to the newest message
 * (the "opening an image resets my scroll position" report).
 *
 * The listener is attached to `document`, which sits inside `window` in the bubble
 * path, so `stopPropagation()` here reliably prevents the window-level handler from
 * also running — the overlay "wins" the Escape, mirroring {@link useFocusTrap}'s
 * stacked-overlay behavior. Other overlays listening on `document` are not stopped by
 * that, so the stack rule below decides which one acts.
 *
 * `enabled` (default `true`) gates the listener for overlays that stay mounted and
 * toggle open/closed via state — dropdown and bottom-sheet menus. Pass the open
 * flag so Escape is consumed ONLY while the overlay is open; when closed the event
 * must flow through untouched (e.g. to the conversation's own Escape handling).
 * Overlays that unmount when closed (lightboxes) can omit it.
 *
 * When overlays are stacked, Escape belongs to the one on top: the one opened last. A
 * context menu opened in the image lightbox closes and the lightbox stays; shortcut help
 * opened over a context menu closes and the menu stays. Each press closes one overlay.
 *
 * For a modal, pass its `data-modal="true"` root as `modalRef`. Among modals, the one
 * drawn on top is the last such root in document order, and it takes Escape even when
 * another modal opened after it (see escapeTarget). `stopPropagation()` alone cannot
 * prevent sibling document listeners from closing the rest of the stack.
 */
export function useCloseOnEscape(
  onClose: () => void,
  enabled = true,
  modalRef?: RefObject<HTMLElement | null>,
): void {
  // Read the latest onClose at key time, so a new callback identity never re-registers the
  // overlay and moves it to the top of the stack.
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => { onCloseRef.current = onClose }, [onClose])

  // A lazy dialog can be visible and focused before passive effects run. Change Escape
  // ownership in the same commit, so the first press cannot fall through that gap.
  useLayoutEffect(() => {
    if (!enabled) return
    const overlay: Overlay = { modalRef }
    openOverlays.push(overlay)
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || handledEscapes.has(e)) return
      if (escapeTarget() !== overlay) return
      handledEscapes.add(e)
      e.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      openOverlays.splice(openOverlays.indexOf(overlay), 1)
    }
  }, [enabled, modalRef])
}

/**
 * For a closing modal that has already handed focus back: while it is still the
 * overlay that takes the next Escape, consume that press before anything else sees it.
 * Window capture runs ahead of the focused control's own handlers and the app's
 * shortcuts. The stack decides ownership, so a menu opened during the exit goes first.
 */
export function useHoldEscape(active: boolean, modalRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    if (!active) return
    // A modal that handles Escape on its own panel has no entry yet.
    const added = openOverlays.some((overlay) => overlay.modalRef === modalRef) ? undefined : { modalRef }
    if (added) openOverlays.push(added)
    const consume = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || escapeTarget()?.modalRef !== modalRef) return
      handledEscapes.add(e)
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', consume, true)
    return () => {
      window.removeEventListener('keydown', consume, true)
      if (added) openOverlays.splice(openOverlays.indexOf(added), 1)
    }
  }, [active, modalRef])
}
