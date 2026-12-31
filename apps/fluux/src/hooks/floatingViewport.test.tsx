import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { getFloatingViewport, limitFloatingHeight } from './floatingViewport'
import { useFloatingLayerBounds } from './useFloatingLayerBounds'
import { useAnchoredMenu, type MenuDirection } from './useAnchoredMenu'
import { useContextMenu } from './useContextMenu'

function caption(height: string) {
  document.documentElement.style.setProperty('--fluux-window-titlebar-height', height)
  document.documentElement.style.fontSize = '24px'
}

afterEach(() => {
  document.documentElement.style.removeProperty('--fluux-window-titlebar-height')
  for (const edge of ['top', 'right', 'bottom', 'left']) document.documentElement.style.removeProperty(`--fluux-edge-${edge}`)
  document.documentElement.style.removeProperty('font-size')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function Anchored({ direction }: { direction: MenuDirection }) {
  const menu = useAnchoredMenu(true, { direction })
  return <>
    <button type="button" ref={menu.triggerRef}>Anchor</button>
    <div ref={menu.menuRef} role="menu" style={{ left: menu.position.x, top: menu.position.y }}>Actions</div>
  </>
}

function AnchoredSubmenu() {
  const [inSubmenu, setInSubmenu] = useState(false)
  const menu = useAnchoredMenu(true)
  return <>
    <button type="button" ref={menu.triggerRef} onClick={() => setInSubmenu(true)}>Open submenu</button>
    <div ref={menu.menuRef} role="menu" data-submenu={inSubmenu || undefined} style={{ left: menu.position.x, top: menu.position.y }}>Actions</div>
  </>
}

function Floating() {
  const ref = useRef<HTMLDivElement>(null)
  useFloatingLayerBounds(ref)
  return <div ref={ref} role="listbox">Suggestions</div>
}

function Context() {
  const menu = useContextMenu()
  return <>
    <button type="button" onContextMenu={menu.handleContextMenu}>Context</button>
    {menu.isOpen && <div ref={menu.menuRef} role="menu" style={{ left: menu.position.x, top: menu.position.y }}>Actions</div>}
  </>
}

function box(top: number, height: number): DOMRect {
  return { x: 20, y: top, left: 20, right: 220, top, bottom: top + height, width: 200, height, toJSON() {} }
}

describe('floating viewport bounds', () => {
  it('resolves the shared rem caption at the current font size', () => {
    caption('2.5rem')
    expect(getFloatingViewport().top).toBe(60)
    document.documentElement.style.fontSize = '16px'
    expect(getFloatingViewport().top).toBe(40)
    caption('0px')
    expect(getFloatingViewport().top).toBe(0)
  })

  // Intent (FLM-2369 review): a layer clamps to the usable rectangle when only a side or bottom bar is present.
  it.each([
    { bar: 'bottom', value: '48px', translate: '0px -16px' },
    { bar: 'left', value: '40px', translate: '40px 0px' },
  ])('moves a local popup out of the $bar bar although no top inset exists', ({ bar, value, translate }) => {
    vi.stubGlobal('innerWidth', 400)
    vi.stubGlobal('innerHeight', 300)
    document.documentElement.style.setProperty(`--fluux-edge-${bar}`, value)
    // Usable bottom is 300 - 48 = 252, less the 8 px margin: a 100 px popup at y 160 moves up 16. Usable left is 40: x 8 moves right 40.
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue(
      bar === 'bottom' ? { ...box(160, 100) } : { ...box(40, 100), left: 8, x: 8, right: 208 })
    render(<Floating />)
    expect(screen.getByRole('listbox').style.translate).toBe(translate)
  })

  it('caps tall content while preserving smaller caller limits and restoring styles', () => {
    const element = document.createElement('div')
    document.body.append(element)
    element.style.maxHeight = '700px'
    element.style.overflowY = 'hidden'
    const restore = limitFloatingHeight(element, { width: 360, height: 600, top: 60 })
    expect(element.style.maxHeight).toBe('524px')
    expect(element.style.overflowY).toBe('auto')
    restore()
    expect(element.style.maxHeight).toBe('700px')
    expect(element.style.overflowY).toBe('hidden')
    element.style.maxHeight = '200px'
    const restoreSmaller = limitFloatingHeight(element, { width: 360, height: 600, top: 60 })
    expect(element.style.maxHeight).toBe('200px')
    restoreSmaller()
    element.remove()
  })

  it.each(['up', 'down'] as const)('renders a tall %s menu inside the caption bounds', (direction) => {
    caption('2.5rem')
    vi.stubGlobal('innerHeight', 600)
    vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue(box(100, 30))
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLDivElement) {
      return box(parseFloat(this.style.top) || 0, Math.min(700, parseFloat(this.style.maxHeight) || 700))
    })
    render(<Anchored direction={direction} />)
    const menu = screen.getByRole('menu')
    expect(menu.style.top).toBe('68px')
    expect(menu.style.maxHeight).toBe('524px')
    expect(menu.getBoundingClientRect().bottom).toBe(592)
    caption('0px')
    fireEvent.resize(window)
    expect(menu.style.top).toBe('8px')
    expect(menu.style.maxHeight).toBe('')
  })

  it('moves a menu inside the window in the same commit that makes it taller', () => {
    // Sizes measured from the room-owner menu at 360x600 and 150% text size.
    vi.stubGlobal('innerHeight', 600)
    vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue(box(32, 30))
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLDivElement) {
      return box(parseFloat(this.style.top) || 0, this.dataset.submenu ? 560 : 240)
    })
    render(<AnchoredSubmenu />)
    const menu = screen.getByRole('menu')
    expect(menu.style.top).toBe('66px')
    fireEvent.click(screen.getByRole('button', { name: 'Open submenu' }))
    expect(menu.style.top).toBe('32px')
    expect(menu.getBoundingClientRect().bottom).toBe(592)
  })

  it('renders and scrolls a tall context menu below the caption', () => {
    caption('2.5rem')
    vi.stubGlobal('innerHeight', 600)
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLDivElement) {
      return box(parseFloat(this.style.top) || 0, Math.min(700, parseFloat(this.style.maxHeight) || 700))
    })
    render(<Context />)
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Context' }), { clientX: 100, clientY: 300 })
    const menu = screen.getByRole('menu')
    expect(menu.getBoundingClientRect().top).toBe(68)
    expect(menu.getBoundingClientRect().bottom).toBe(592)
    fireEvent.scroll(menu)
    expect(menu).toBeInTheDocument()
  })

  it('constrains local popups and restores native-frame placement', () => {
    caption('2.5rem')
    vi.stubGlobal('innerHeight', 600)
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLDivElement) {
      const translateY = parseFloat(this.style.translate.split(' ')[1]) || 0
      return box(-40 + translateY, 300)
    })
    render(<Floating />)
    const popup = screen.getByRole('listbox')
    expect(popup.getBoundingClientRect().top).toBe(68)
    caption('0px')
    fireEvent.resize(window)
    expect(popup.getBoundingClientRect().top).toBe(-40)
    expect(popup.style.translate).toBe('')
    expect(popup.style.maxHeight).toBe('')
  })
})
