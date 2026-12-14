import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { chatStore, roomStore, type Conversation } from '@fluux/sdk'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { useViewNavigation } from '@/hooks/useViewNavigation'
import { setPlatformForTesting } from '@/platform'
import { ArchiveList, ConversationList } from './ConversationList'
import { RoomsList } from './RoomsList'

vi.unmock('@fluux/sdk/react')
// Selecting local rows uses the real stores and router; this fixture has no XMPP session.
vi.mock('@fluux/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@fluux/sdk')>(),
  useEvents: () => ({ strangerConversations: {}, mucInvitations: [] }),
  useBlocking: () => ({}),
  useRoomActions: () => ({}),
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))

const chat = { id: 'emma@fluux.chat', name: 'Emma Wilson', type: 'chat', unreadCount: 0 } satisfies Conversation
const roomId = 'design@conference.fluux.chat'

function ChatList({ archived = false }: { archived?: boolean }) {
  const { navigateToView } = useViewNavigation(null)
  const List = archived ? ArchiveList : ConversationList
  return <List onSelect={jid => navigateToView('messages', jid)} />
}

function RouteReading() {
  return <output>{useLocation().pathname}</output>
}

afterEach(() => {
  cleanup()
  chatStore.getState().reset()
  roomStore.getState().reset()
})

const lists = [
  { name: 'Messages', List: ChatList, path: '/messages', id: chat.id, attribute: 'data-conv-id', menu: 'pins.pinChat' },
  { name: 'Archive', List: () => <ChatList archived />, path: '/messages', id: chat.id, attribute: 'data-conv-id', menu: 'pins.pinChat' },
  { name: 'Rooms', List: RoomsList, path: '/rooms', id: roomId, attribute: 'data-room-jid', menu: 'rooms.joinRoom' },
] as const

for (const { name, List, path, id, attribute, menu } of lists) {
  it.each(['mouse', 'Enter'] as const)('keeps %s selection and keyboard menu focus on iOS ' + name + ' after a moved touch', async input => {
    const restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    try {
      chatStore.getState().addConversation(chat)
      if (name === 'Archive') chatStore.getState().archiveConversation(chat.id)
      roomStore.getState().addRoom({ jid: roomId, name: 'Design Review', joined: false, isBookmarked: true, autojoin: false,
        unreadCount: 0, mentionsCount: 0, typingUsers: new Set(), nickname: 'you', occupants: new Map() })
      const { container } = render(<MemoryRouter initialEntries={[path]}><List /><RouteReading /></MemoryRouter>)
      const row = container.querySelector<HTMLElement>(`[${attribute}="${id}"]`)
      if (!row) throw new Error(`Missing ${name} fixture row`)
      const touch = { identifier: 124, clientX: 254, clientY: 198 }
      const moved = { ...touch, clientX: touch.clientX + 43 }
      fireEvent.touchStart(row, { touches: [touch], changedTouches: [touch] })
      fireEvent.touchMove(row, { touches: [moved], changedTouches: [moved] })
      expect(fireEvent.touchEnd(row, { changedTouches: [moved] })).toBe(false)
      expect(screen.getByRole('status').textContent).toBe(path)
      expect(row).not.toHaveClass('bg-fluux-sidebar-item-active')

      if (input === 'mouse') fireEvent.click(row, { detail: 1 })
      else {
        row.focus()
        fireEvent.keyDown(row, { key: 'Enter' })
      }
      expect(screen.getByRole('status').textContent).toBe(`${path}/${encodeURIComponent(id)}`)
      await waitFor(() => expect(row).toHaveClass('bg-fluux-sidebar-item-active'))
      row.focus()
      fireEvent.keyDown(row, { key: 'F10', shiftKey: true })
      await waitFor(() => expect(screen.getByRole('button', { name: menu })).toHaveFocus())
    } finally {
      restore()
    }
  })
}
