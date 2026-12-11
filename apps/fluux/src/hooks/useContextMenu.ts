import { iosHaptic } from '@/platform/ios/haptics'
import { useState, useRef, useEffect, useCallback } from 'react'
import { useClickOutside } from './useClickOutside'
import { useMenuViewportClamp } from './useMenuViewportClamp'
import { useMenuScrollDismiss } from './useMenuScrollDismiss'
import { useCloseOnEscape } from './useCloseOnEscape'

export interface ContextMenuState {
  /** Whether the context menu is currently open */
  isOpen: boolean
  /** Position where the menu should be rendered */
  position: { x: number; y: number }
  /** Ref to attach to the menu element (for click-outside detection and positioning) */
  menuRef: React.RefObject<HTMLDivElement | null>
  /** Whether a long press was triggered (use to prevent click after long press) */
  longPressTriggered: React.RefObject<boolean>
  /** Close the menu */
  close: () => void
  /** Handler for right-click on desktop */
  handleContextMenu: (e: React.MouseEvent) => void
  /** Handler for touch start (long-press detection) */
  handleTouchStart: (e: React.TouchEvent) => void
  /** Cancel a pending hold; consume the opening release after a long press. */
  handleTouchEnd: (event?: React.TouchEvent) => void
}

interface UseContextMenuOptions {
  /** Long press duration in ms (default: 500) */
  longPressDuration?: number
}

/**
 * Hook for managing context menu state with support for:
 * - Right-click on desktop
 * - Long-press on mobile/touch devices
 * - Click-outside to close
 *
 * @example
 * ```tsx
 * function MyComponent() {
 *   const menu = useContextMenu()
 *
 *   const handleClick = () => {
 *     if (menu.isOpen || menu.longPressTriggered.current) return
 *     // normal click action
 *   }
 *
 *   return (
 *     <>
 *       <div
 *         onClick={handleClick}
 *         onContextMenu={menu.handleContextMenu}
 *         onTouchStart={menu.handleTouchStart}
 *         onTouchEnd={menu.handleTouchEnd}
 *         onTouchMove={menu.handleTouchEnd}
 *         onTouchCancel={menu.handleTouchEnd}
 *       >
 *         Right-click or long-press me
 *       </div>
 *
 *       {menu.isOpen && (
 *         <div
 *           ref={menu.menuRef}
 *           style={{ position: 'fixed', left: menu.position.x, top: menu.position.y }}
 *         >
 *           <button onClick={() => { menu.close(); doAction(); }}>Action</button>
 *         </div>
 *       )}
 *     </>
 *   )
 * }
 * ```
 */
export function useContextMenu(options: UseContextMenuOptions = {}): ContextMenuState & {
  keyboardAnchor: HTMLElement | null
  openAt: (position: { x: number; y: number }, anchor: Element | null, keyboard?: boolean) => void
} {
  const { longPressDuration = 500 } = options

  const [isOpen, setIsOpen] = useState(false)
  const [position, setPosition] = useState({ x: 0, y: 0 })
  const [keyboardAnchor, setKeyboardAnchor] = useState<HTMLElement | null>(null)

  const menuRef = useRef<HTMLDivElement>(null)
  const longPressTimeout = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressTriggered = useRef(false)
  // Store the click position separately from the adjusted position
  const clickPosition = useRef({ x: 0, y: 0 })
  // The element the menu was opened from; only scrolls that move it close the menu.
  const anchorRef = useRef<Element | null>(null)

  useEffect(() => () => { if (longPressTimeout.current) clearTimeout(longPressTimeout.current) }, [])

  // Close menu
  const close = useCallback(() => setIsOpen(false), [])

  // Click outside to close
  useClickOutside(menuRef, close, isOpen)

  // Close when a scroll moves the anchor, not when an unrelated list scrolls itself.
  useMenuScrollDismiss(isOpen, menuRef, anchorRef, close)

  // Escape closes the open menu first and goes no further, so it cannot also jump the
  // conversation to its newest message. When overlays are stacked, Escape goes to the one
  // on top: a menu in the lightbox closes before the lightbox, and shortcut help opened
  // over a menu closes before the menu (see useCloseOnEscape).
  useCloseOnEscape(close, isOpen)

  // Adjust position after menu renders to keep it within the viewport
  useMenuViewportClamp(isOpen, menuRef, clickPosition, position, setPosition)

  const openAt = useCallback((pos: { x: number; y: number }, anchor: Element | null, keyboard = false) => {
    anchorRef.current = anchor
    setKeyboardAnchor(keyboard && anchor instanceof HTMLElement ? anchor : null)
    clickPosition.current = pos
    setPosition(pos)
    setIsOpen(true)
  }, [])

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    openAt({ x: e.clientX, y: e.clientY }, e.currentTarget)
  }, [openAt])

  // Long-press start (mobile)
  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    if (longPressTimeout.current) clearTimeout(longPressTimeout.current)
    longPressTriggered.current = false
    if (e.touches.length !== 1) return
    const touch = e.touches[0]
    // currentTarget is only set while the event dispatches, so read it before the timer.
    const anchor = e.currentTarget instanceof Element ? e.currentTarget : null
    longPressTimeout.current = setTimeout(() => {
      longPressTriggered.current = true
      openAt({ x: touch.clientX, y: touch.clientY }, anchor)
      iosHaptic('contextMenu')
    }, longPressDuration)
  }, [longPressDuration, openAt])

  // Cancel long-press on move or end
  const handleTouchEnd = useCallback((event?: React.TouchEvent) => {
    // Consume release before its click can target an action portaled under the finger.
    if (event?.type === 'touchend' && longPressTriggered.current) event.preventDefault()
    if (longPressTimeout.current) {
      clearTimeout(longPressTimeout.current)
      longPressTimeout.current = null
    }
  }, [])

  return {
    isOpen,
    position,
    menuRef,
    longPressTriggered,
    keyboardAnchor,
    openAt,
    close,
    handleContextMenu,
    handleTouchStart,
    handleTouchEnd,
  }
}
