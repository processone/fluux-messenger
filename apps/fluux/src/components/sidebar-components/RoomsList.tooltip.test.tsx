import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { Room } from '@fluux/sdk'
import { formatConversationTime } from '@/utils/dateFormat'

// Approved sidebar design: timestamps follow previews; mentions stay by names.
// This DOM test owns slot membership. Browser geometry owns actual fit.

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))

vi.mock('@fluux/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk')>()
  return {
    ...actual,
    isMessageFromIgnoredUser: () => false,
    roomActivityTone: () => 'neutral',
    generateConsistentColorHexSync: () => '#123456',
  }
})

const h = vi.hoisted(() => ({ room: null as Room | null }))

vi.mock('@fluux/sdk/react', () => ({
  usePinnedStore: (select: (s: { pins: unknown[] }) => unknown) => select({ pins: [] }),
  useRoomStore: (selector: (s: {
    getRoom: (jid: string) => Room | null
    drafts: Map<string, string>
  }) => unknown) => selector({ getRoom: () => h.room, drafts: new Map() }),
  useChatStore: (selector: (s: unknown) => unknown) => selector({}),
  useIgnoreStore: (selector: (s: { ignoredUsers: Record<string, unknown[]> }) => unknown) =>
    selector({ ignoredUsers: {} }),
}))

vi.mock('@/hooks', () => ({
  useContextMenu: () => ({
    isOpen: false,
    longPressTriggered: { current: false },
    handleContextMenu: () => {},
    handleTouchStart: () => {},
    handleTouchEnd: () => {},
    position: { x: 0, y: 0 },
    menuRef: { current: null },
    close: () => {},
  }),
  useListKeyboardNav: () => ({}),
  useRouteSync: () => ({}),
}))

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (s: { timeFormat: string; densityMode: string }) => unknown) =>
    selector({ timeFormat: '24h', densityMode: 'comfortable' }),
}))

// Render tooltip content directly to check the row's copy and ensure there is
// only one tooltip, without depending on hover delays.
vi.mock('../Tooltip', () => ({
  Tooltip: ({ children, content }: { children: React.ReactNode; content: React.ReactNode }) => (
    <>
      {children}
      <div data-testid="tooltip-content">{content}</div>
    </>
  ),
}))

// Import AFTER mocks so RoomItem picks them up.
import { RoomItem } from './RoomsList'

const makeRoom = (over: Partial<Room> = {}): Room =>
  ({
    jid: 'team@conference.fluux.chat',
    name: 'Team',
    joined: true,
    isJoining: false,
    nickname: 'me',
    nickToJidCache: new Map(),
    occupants: new Map([['alice', {}], ['bob', {}]]),
    unreadCount: 0,
    mentionsCount: 0,
    typingUsers: new Set<string>(),
    lastMessage: null,
    avatar: undefined,
    subject: undefined,
    autojoin: false,
    isBookmarked: false,
    ...over,
  }) as unknown as Room

const noop = () => {}
const renderRoom = (room: Room) => {
  h.room = room
  return render(
    <RoomItem
      roomJid={room.jid}
      isActive={false}
      isSelected={false}
      isKeyboardNav={false}
      onSelect={noop}
      onActivate={noop}
      onJoin={noop}
      onLeave={noop}
      onEditBookmark={noop}
      onRemoveBookmark={noop}
      onToggleAutojoin={noop}
    />,
  )
}

describe('RoomItem tooltip', () => {
  it('keeps occupant details in the tooltip and the unread count on the avatar', () => {
    renderRoom(makeRoom({ unreadCount: 37 }))
    expect(screen.getByTestId('tooltip-content').textContent).toBe('2 rooms.users • me')
    expect(screen.getByText('37')).toBeInTheDocument()
  })

  it('keeps the tooltip free of unread counts when the room also has mentions', () => {
    renderRoom(makeRoom({ unreadCount: 37, mentionsCount: 3 }))
    expect(screen.getByTestId('tooltip-content').textContent).toBe('2 rooms.users • me')
    expect(screen.getByText('37')).toBeInTheDocument()
    expect(screen.getByText('@3')).toBeInTheDocument()
  })

  it('shows only the detail line when the room is fully read', () => {
    renderRoom(makeRoom({ unreadCount: 0 }))
    const tooltip = screen.getByTestId('tooltip-content')
    expect(tooltip.textContent).not.toContain('rooms.unreadMessages')
    expect(tooltip.textContent).toContain('2 rooms.users • me')
  })

  it('gives the unread badge no tooltip of its own', () => {
    renderRoom(makeRoom({ unreadCount: 37, mentionsCount: 0 }))
    expect(screen.getAllByTestId('tooltip-content')).toHaveLength(1)
  })
})

describe('RoomItem unread indicators', () => {
  it('keeps the unread count on the avatar and the timestamp after the preview', () => {
    const room = makeRoom({
      unreadCount: 37,
      mentionsCount: 0,
      lastMessage: {
        type: 'groupchat',
        id: 'm1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: 'team@conference.fluux.chat',
        from: 'team@conference.fluux.chat/alice',
        body: 'hello',
        timestamp: new Date('2026-07-24T12:00:00Z'),
        isOutgoing: false,
        nick: 'alice',
      },
    })
    renderRoom(room)

    const timestamp = screen.getByText(formatConversationTime(room.lastMessage!.timestamp, (key: string) => key, 'en', '24h'))
    const preview = screen.getByText(/hello/)
    const name = screen.getByText(room.name)
    const badge = screen.getByText('37')

    expect(timestamp).not.toBeNull()
    expect(timestamp.parentElement!.contains(preview)).toBe(true)
    expect(timestamp.parentElement!.contains(badge)).toBe(false)
    expect(name.parentElement!.contains(timestamp)).toBe(false)
    expect(badge).toHaveClass('absolute', 'rounded-full')
  })

  it('keeps the mention count beside the name, separate from the preview timestamp', () => {
    const room = makeRoom({
      unreadCount: 37,
      mentionsCount: 3,
      lastMessage: {
        type: 'groupchat',
        id: 'm1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: 'team@conference.fluux.chat',
        from: 'team@conference.fluux.chat/alice',
        body: 'hello',
        timestamp: new Date('2026-07-24T12:00:00Z'),
        isOutgoing: false,
        nick: 'alice',
      },
    })
    renderRoom(room)

    const timestamp = screen.getByText(formatConversationTime(room.lastMessage!.timestamp, (key: string) => key, 'en', '24h'))
    const preview = screen.getByText(/hello/)
    const name = screen.getByText(room.name)
    const badge = screen.getByText('@3')

    expect(name.parentElement!.contains(badge)).toBe(true)
    expect(name.parentElement!.contains(timestamp)).toBe(false)
    expect(timestamp.parentElement!.contains(preview)).toBe(true)
  })
})
