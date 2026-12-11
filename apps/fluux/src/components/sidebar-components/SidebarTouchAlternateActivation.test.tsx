import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { chatStore, roomStore, type Conversation } from '@fluux/sdk'
import { afterEach, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { setPlatformForTesting } from '@/platform'
import { ConversationItem } from './ConversationList'
import { RoomItem } from './RoomsList'
import { MenuButton, SidebarListMenuPortal, SidebarListMenuProvider } from './SidebarListMenu'

vi.unmock('@fluux/sdk')
vi.unmock('@fluux/sdk/react')
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))

const chat = { id: 'emma@fluux.chat', name: 'Emma Wilson', type: 'chat', unreadCount: 0 } satisfies Conversation
const roomId = 'design@conference.fluux.chat'
const noop = () => {}

afterEach(() => {
  cleanup()
  chatStore.getState().reset()
  roomStore.getState().reset()
})

function Selection({ kind }: { kind: 'chat' | 'room' }) {
  const [selected, select] = useState('')
  return (
    <>
      {kind === 'chat' ? (
        <SidebarListMenuProvider<Conversation>>
          <ConversationItem conversationId={chat.id} data-conv-id={chat.id} isActive={selected === chat.id} onClick={select} />
          <SidebarListMenuPortal><MenuButton label="Pin chat" icon={null} onClick={noop} /></SidebarListMenuPortal>
        </SidebarListMenuProvider>
      ) : (
        <RoomItem
          roomJid={roomId} data-room-jid={roomId} isActive={selected === roomId} isSelected={false} isKeyboardNav={false}
          onSelect={select} onActivate={noop} onJoin={noop} onLeave={noop} onEditBookmark={noop}
          onRemoveBookmark={noop} onToggleAutojoin={noop}
        />
      )}
      <output>{selected}</output>
    </>
  )
}

it.each(['chat', 'room'] as const)('keeps click activation and keyboard menu focus on the iOS %s row after a moved touch', async kind => {
  const restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
  try {
    chatStore.getState().addConversation(chat)
    roomStore.getState().addRoom({ jid: roomId, name: 'Design Review', joined: false, isBookmarked: true, autojoin: false, unreadCount: 0, mentionsCount: 0, typingUsers: new Set(), nickname: 'you', occupants: new Map() })
    const { container } = render(<Selection kind={kind} />)
    const id = kind === 'chat' ? chat.id : roomId
    const row = container.querySelector<HTMLElement>(kind === 'chat' ? '[data-conv-id]' : '[data-room-jid]')!
    const touch = { identifier: 124, clientX: 254, clientY: 198 }
    const moved = { ...touch, clientX: touch.clientX + 43 }
    fireEvent.touchStart(row, { touches: [touch], changedTouches: [touch] })
    fireEvent.touchMove(row, { touches: [moved], changedTouches: [moved] })
    expect(fireEvent.touchEnd(row, { changedTouches: [moved] })).toBe(false)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()

    fireEvent.click(row, { detail: 1 })
    expect(screen.getByRole('status')).toHaveTextContent(id)
    row.focus()
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true })
    const firstItem = screen.getByRole('button', { name: kind === 'chat' ? 'Pin chat' : 'rooms.joinRoom' })
    await waitFor(() => expect(firstItem).toHaveFocus())
    expect(screen.getByRole('status')).toHaveTextContent(id)
  } finally {
    restore()
  }
})
