// Intent (FLM-347): a long pointer menu scrolls inside its own height limit without closing.
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, renderHook } from '@testing-library/react'
import { scrollDismissesMenu, useMenuScrollDismiss } from './useMenuScrollDismiss'

describe('scrollDismissesMenu', () => {
  it('keeps a menu open while it scrolls itself', () => {
    const menu = document.createElement('div')
    const row = document.createElement('button')
    menu.appendChild(row)
    document.body.append(menu)
    expect(scrollDismissesMenu(menu, menu, null)).toBe(false)
    expect(scrollDismissesMenu(row, menu, null)).toBe(false)
    menu.remove()
  })

  it('still closes when the scroll moves the element the menu opened from', () => {
    const list = document.createElement('div')
    const anchor = document.createElement('div')
    const menu = document.createElement('div')
    list.appendChild(anchor)
    document.body.append(list, menu)
    expect(scrollDismissesMenu(list, menu, anchor)).toBe(true)
    list.remove(); menu.remove()
  })
})

// FLM-1426: a queued WebKit scroll notification cannot close a menu whose row stayed put.
it('keeps the menu open on an ancestor scroll with unchanged anchor geometry', () => {
  const list = document.createElement('div')
  const anchor = document.createElement('button')
  anchor.textContent = 'Design Review'
  list.appendChild(anchor)
  const menu = document.createElement('div')
  document.body.append(list, menu)
  const close = vi.fn()
  const anchorRef = { current: anchor }
  const menuRef = { current: menu }
  const { unmount } = renderHook(() => useMenuScrollDismiss(true, menuRef, anchorRef, close))
  try {
    fireEvent.scroll(list)
    expect(close).not.toHaveBeenCalled()
  } finally {
    unmount()
    list.remove()
    menu.remove()
  }
})
