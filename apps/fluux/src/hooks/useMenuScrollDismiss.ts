import { useEffect, type RefObject } from 'react'

/**
 * Whether a scroll should close an open context menu.
 *
 * A fixed menu only loses its place when the scroll moves the element it was opened from:
 * the scrolled container holds that anchor, or the whole document scrolled. Other containers
 * also scroll on their own while a menu is open — the message list re-pins to its newest
 * message after the member panel narrows it or a message arrives — and a member or sidebar
 * menu must not disappear with them. On a busy machine that re-pin used to land just after a
 * member's menu opened, so Whisper vanished before it could be chosen.
 *
 * The menu's own scrolling never closes it: a long menu scrolls inside its height limit.
 * Without a connected anchor there is nothing to compare, so the menu keeps closing on any
 * other scroll.
 */
export function scrollDismissesMenu(
  target: EventTarget | null,
  menu: Element | null,
  anchor: Element | null,
): boolean {
  if (!(target instanceof Node)) return true
  if (menu?.contains(target)) return false
  if (!anchor?.isConnected) return true
  return target.contains(anchor)
}

/**
 * Close an open context menu when a scroll moves its anchor (see `scrollDismissesMenu`).
 * Shared by `useContextMenu` (per-item menus) and `SidebarListMenuProvider` (list menus).
 */
export function useMenuScrollDismiss(
  isOpen: boolean,
  menuRef: RefObject<HTMLElement | null>,
  anchorRef: RefObject<Element | null>,
  close: () => void,
): void {
  useEffect(() => {
    if (!isOpen) return
    const openingAnchor = anchorRef.current
    const openedAt = openingAnchor?.getBoundingClientRect()
    const handleScroll = (event: Event) => {
      const anchor = anchorRef.current
      if (!scrollDismissesMenu(event.target, menuRef.current, anchor)) return
      // WebKit can deliver a scroll that already positioned the row before the menu opened.
      if (anchor?.isConnected && anchor === openingAnchor && openedAt) {
        const now = anchor.getBoundingClientRect()
        if (now.left === openedAt.left && now.top === openedAt.top) return
      }
      close()
    }
    document.addEventListener('scroll', handleScroll, { capture: true })
    return () => document.removeEventListener('scroll', handleScroll, { capture: true })
  }, [isOpen, close, menuRef, anchorRef])
}
