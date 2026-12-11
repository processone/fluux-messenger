import { scrollAnchorUp } from '@/test-utils/scroll'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { useCloseOnEscape } from '@/hooks/useCloseOnEscape'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MenuButton,
  SidebarListMenuPortal,
  SidebarListMenuProvider,
  useSidebarListMenu,
} from './SidebarListMenu'

// Keep the real positioning and outside-click hooks without loading unrelated hooks.
vi.mock('@/hooks', async () => ({
  ...await import('@/hooks/useClickOutside'),
  ...await import('@/hooks/useMenuViewportClamp'),
}))

const conversation = { id: 'olivia', name: 'Olivia Park' }

function List() {
  const { getItemMenuProps, targetItem, menuRef, close } = useSidebarListMenu<typeof conversation>()
  return (
    <>
      <button type="button" {...getItemMenuProps(conversation)}>{conversation.name}</button>
      <SidebarListMenuPortal>
        <MenuButton icon={null} label="Archiver" onClick={close} />
        <MenuButton icon={null} label="Supprimer" onClick={close} />
        <output>{targetItem?.id}</output>
        <button type="button" onClick={() => menuRef.current?.focus()}>Focus menu</button>
      </SidebarListMenuPortal>
    </>
  )
}

function renderList() {
  return render(
    <>
      <div data-testid="scrolling-list" style={{ overflowY: 'auto', height: 518, marginTop: 78 }}>
        <SidebarListMenuProvider><List /></SidebarListMenuProvider>
      </div>
      <div data-testid="message-list" style={{ overflowY: 'auto', height: 518 }} />
    </>,
  )
}

afterEach(() => vi.useRealTimers())

describe('sidebar menu — issue #1790', () => {
  it('escapes the scrolling list while preserving the anchor, target, ref and action', () => {
    const { unmount } = renderList()
    expect(screen.queryByRole('button', { name: 'Archiver' })).not.toBeInTheDocument()
    fireEvent.contextMenu(screen.getByText(conversation.name), { clientX: 215, clientY: 552 })
    const archive = screen.getByRole('button', { name: 'Archiver' })
    const menu = archive.parentElement!
    // Issue #1790's native reproduction: a fixed menu in this scroll tree is clipped in iOS WebKit,
    // even though its bounds fit the viewport and DOM hit-testing reports success.
    // This checks the containment correction; native screenshot checks own paint.
    expect(menu.parentElement).toBe(document.body)
    expect(screen.getByTestId('scrolling-list')).not.toContainElement(menu)
    expect(menu).toHaveStyle({ left: '215px', top: '552px' })
    expect(menu).toHaveTextContent(conversation.id)
    // The provider's ref must still point at the portaled element.
    const focus = vi.spyOn(menu, 'focus')
    fireEvent.click(screen.getByRole('button', { name: 'Focus menu' }))
    expect(focus).toHaveBeenCalledOnce()
    fireEvent.mouseDown(archive)
    expect(archive).toBeInTheDocument()
    fireEvent.click(archive)
    expect(menu).not.toBeInTheDocument()
    fireEvent.contextMenu(screen.getByText(conversation.name), { clientX: 215, clientY: 552 })
    unmount()
    expect(screen.queryByRole('button', { name: 'Supprimer' })).not.toBeInTheDocument()
  })

  it('keeps long-press opening and outside dismissal across the portal boundary', () => {
    vi.useFakeTimers()
    renderList()
    fireEvent.touchStart(screen.getByText(conversation.name), {
      touches: [{ clientX: 215, clientY: 552 }],
    })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.touchEnd(screen.getByText(conversation.name))
    expect(screen.getByRole('button', { name: 'Supprimer' })).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('button', { name: 'Supprimer' })).not.toBeInTheDocument()
  })

  it('still dismisses when its original list scrolls', () => {
    renderList()
    fireEvent.contextMenu(screen.getByText(conversation.name), { clientX: 215, clientY: 552 })
    expect(screen.getByRole('button', { name: 'Archiver' })).toBeInTheDocument()
    scrollAnchorUp(screen.getByTestId('scrolling-list'), screen.getByRole('button', { name: conversation.name }))
    expect(screen.queryByRole('button', { name: 'Archiver' })).not.toBeInTheDocument()
  })

  // The captain's ruling on review R1: "Escape closes the menu first". The conversation's own
  // Escape listens on window and must only run once no menu is open.
  it('closes on Escape without passing it to the conversation, which gets the next Escape', () => {
    const conversationEscape = vi.fn()
    const onWindowKey = (e: KeyboardEvent) => { if (e.key === 'Escape') conversationEscape() }
    window.addEventListener('keydown', onWindowKey)
    try {
      renderList()
      fireEvent.contextMenu(screen.getByText(conversation.name), { clientX: 215, clientY: 552 })
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(screen.queryByRole('button', { name: 'Archiver' })).not.toBeInTheDocument()
      expect(conversationEscape).not.toHaveBeenCalled()
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(conversationEscape).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', onWindowKey)
    }
  })

  // A message list re-pinning to a new message must not take a sidebar menu with it.
  it('stays open while another list scrolls itself, after right-click or long press', () => {
    vi.useFakeTimers()
    renderList()
    fireEvent.contextMenu(screen.getByText(conversation.name), { clientX: 215, clientY: 552 })
    fireEvent.scroll(screen.getByTestId('message-list'))
    expect(screen.getByRole('button', { name: 'Archiver' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Archiver' }))
    fireEvent.touchStart(screen.getByText(conversation.name), { touches: [{ clientX: 215, clientY: 552 }] })
    act(() => vi.advanceTimersByTime(500))
    fireEvent.touchEnd(screen.getByText(conversation.name))
    fireEvent.scroll(screen.getByTestId('message-list'))
    expect(screen.getByRole('button', { name: 'Archiver' })).toBeInTheDocument()
    scrollAnchorUp(screen.getByTestId('scrolling-list'), screen.getByRole('button', { name: conversation.name }))
    expect(screen.queryByRole('button', { name: 'Archiver' })).not.toBeInTheDocument()
  })
})

// The captain's ruling on review R3: with stacked overlays, Escape closes only the one on top.
// The sidebar menu sits at the end of the page, after the help dialog, so "on top" must mean
// "opened last", not "last in the page".
function Help({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useCloseOnEscape(onClose, true, ref)
  return <div ref={ref} data-modal="true">Keyboard shortcuts</div>
}

describe('sidebar menu with shortcut help stacked', () => {
  it('closes help opened over the menu first, then the menu', () => {
    const closeHelp = vi.fn()
    const Page = ({ help }: { help: boolean }) => (
      <>
        {help && <Help onClose={closeHelp} />}
        <SidebarListMenuProvider><List /></SidebarListMenuProvider>
      </>
    )
    const { rerender } = render(<Page help={false} />)
    fireEvent.contextMenu(screen.getByText(conversation.name), { clientX: 215, clientY: 552 })
    rerender(<Page help />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(closeHelp).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Archiver' })).toBeInTheDocument()
    rerender(<Page help={false} />)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: 'Archiver' })).not.toBeInTheDocument()
  })

  it('closes a menu opened over an open dialog and leaves the dialog open', () => {
    const closeHelp = vi.fn()
    render(<><Help onClose={closeHelp} /><SidebarListMenuProvider><List /></SidebarListMenuProvider></>)
    fireEvent.contextMenu(screen.getByText(conversation.name), { clientX: 215, clientY: 552 })
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: 'Archiver' })).not.toBeInTheDocument()
    expect(closeHelp).not.toHaveBeenCalled()
  })
})
