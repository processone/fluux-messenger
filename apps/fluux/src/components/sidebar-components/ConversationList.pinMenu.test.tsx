/**
 * A pinned chat leaves the top bar when the chat is deleted from its row menu,
 * and stays when the person cancels the confirmation.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { chatStore, pinnedStore } from '@fluux/sdk'
import { useStore } from 'zustand'

vi.unmock('@fluux/sdk')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('./types', () => ({ useSidebarZone: () => ({ current: null }), ContactTooltipContent: () => null }))
vi.mock('../Avatar', () => ({ Avatar: () => null, TypingIndicator: () => null }))
vi.mock('../RoomAvatar', () => ({ RoomAvatar: () => null }))
vi.mock('../Tooltip', () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (s: { timeFormat: string; densityMode: string }) => unknown) =>
    selector({ timeFormat: '24h', densityMode: 'comfortable' }),
}))
vi.mock('@/hooks/useWebKeyLocked', () => ({ useWebKeyLocked: () => false }))
vi.mock('@/hooks/usePinnedConversations', () => ({ usePinAction: () => null }))
vi.mock('./MessageRequestsBanner', () => ({ MessageRequestsBanner: () => null }))
vi.mock('@/hooks', () => ({
  useContextMenu: () => ({}),
  useClickOutside: () => {},
  useMenuViewportClamp: () => ({ x: 0, y: 0 }),
  useListKeyboardNav: () => ({ selectedIndex: -1, isKeyboardNav: false, getItemProps: () => ({}), getItemAttribute: () => ({}), getContainerProps: () => ({}) }),
}))
vi.mock('@fluux/sdk/react', () => ({
  useConnectionStore: (selector: (s: { status: string }) => unknown) => selector({ status: 'online' }),
  usePinnedStore: (selector: (state: ReturnType<typeof pinnedStore.getState>) => unknown) => useStore(pinnedStore, selector),
  useChatStore: (selector: (state: ReturnType<typeof chatStore.getState>) => unknown) => useStore(chatStore, selector),
  useRosterStore: (selector: (s: { contacts: Map<string, unknown> }) => unknown) => selector({ contacts: new Map() }),
  useRoomStore: (selector: (s: { getRoom: (jid: string) => undefined }) => unknown) => selector({ getRoom: () => undefined }),
}))

import { ConversationList } from './ConversationList'

const ID = 'emma@example.test'

describe('ConversationList delete and pins', () => {
  beforeEach(() => {
    chatStore.getState().addConversation({ id: ID, name: 'Emma Wilson', type: 'chat', unreadCount: 0 })
    pinnedStore.getState().pin(ID, 'chat')
  })
  afterEach(() => {
    act(() => { chatStore.getState().reset(); pinnedStore.getState().reset() })
  })

  const openDeleteConfirm = () => {
    render(<ConversationList onSelect={vi.fn()} />)
    fireEvent.contextMenu(screen.getByText('Emma Wilson'))
    fireEvent.click(screen.getByText('conversations.delete'))
  }

  it('unpins the chat once its deletion is confirmed', () => {
    openDeleteConfirm()
    fireEvent.click(screen.getAllByText('conversations.delete').at(-1)!)
    expect(chatStore.getState().conversations.has(ID)).toBe(false)
    expect(pinnedStore.getState().pins).toEqual([])
  })

  it('keeps the pin when the deletion is cancelled', async () => {
    openDeleteConfirm()
    const cancel = screen.getByRole('button', { name: 'common.cancel' })
    fireEvent.click(cancel)
    await waitFor(() => expect(cancel).not.toBeInTheDocument())
    expect(pinnedStore.getState().pins.map((p) => p.jid)).toEqual([ID])
  })
})
