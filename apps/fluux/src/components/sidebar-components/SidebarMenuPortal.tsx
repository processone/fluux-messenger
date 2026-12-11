import { useLayoutEffect, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'

interface SidebarMenuPortalProps {
  children: ReactNode
  menuRef: RefObject<HTMLDivElement | null>
  position: { x: number; y: number }
  className?: string
  keyboardAnchor?: HTMLElement | null
}

export function getKeyboardMenuPosition(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return null
  event.preventDefault()
  event.stopPropagation()
  const row = event.currentTarget.getBoundingClientRect()
  return { x: row.left, y: row.bottom }
}

/** Keep fixed sidebar menus outside the scrolling list's paint tree on iOS. */
export function SidebarMenuPortal({ children, menuRef, position, className = 'min-w-40', keyboardAnchor }: SidebarMenuPortalProps) {
  useLayoutEffect(() => {
    if (!keyboardAnchor) return
    const menu = menuRef.current
    menu?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    return () => {
      if (!menu?.contains(document.activeElement)) return
      // A pin action can move the anchor in this commit. Return to its new position, never the old index.
      requestAnimationFrame(() => {
        if (keyboardAnchor.isConnected && document.activeElement === document.body) {
          keyboardAnchor.focus({ preventScroll: true })
          keyboardAnchor.scrollIntoView({ block: 'nearest' })
        }
      })
    }
  }, [keyboardAnchor, menuRef])
  return createPortal(
    <div
      ref={menuRef}
      className={`fixed fluux-popover rounded-lg py-1 z-50 select-none ${className}`}
      style={{ left: position.x, top: position.y }}
    >
      {children}
    </div>,
    document.body,
  )
}
