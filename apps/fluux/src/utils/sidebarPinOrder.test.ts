import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatStore, pinnedStore, type PinnedConversation } from '@fluux/sdk'
import { messageSidebarOrder, roomSidebarOrder } from './sidebarPinOrder'

vi.unmock('@fluux/sdk')

// FLM-1426: slot eligible conversations into the account order without sorting the rest or creating rows.
describe('sidebar pin order', () => {
  afterEach(() => { chatStore.getState().reset(); pinnedStore.getState().reset() })

  it('uses account order without bringing archived chats back or changing unpinned order', () => {
    const chats = chatStore.getState()
    const pins = pinnedStore.getState()
    const emma = 'emma@fluux.chat'
    const james = 'james@fluux.chat'
    const sophia = 'sophia@fluux.chat'
    const ava = 'ava@fluux.chat'
    const contacts = [[emma, 'Emma Wilson'], [james, 'James Chen'], [sophia, 'Sophia Rodriguez'], [ava, 'Ava Martinez']] as const
    contacts.forEach(([id, name]) => chats.addConversation({ id, name, type: 'chat', unreadCount: 0 }))
    pins.pin(`${sophia}/phone`, 'chat')
    pins.pin(ava, 'chat')
    pins.pin(james, 'room')
    const order = () => messageSidebarOrder(chats.conversationSidebarIds(), pinnedStore.getState().pins)
    expect(order()).toEqual([sophia, ava, emma, james])
    chats.archiveConversation(sophia)
    expect(order()).toEqual([ava, emma, james])
    expect(chats.archivedConversationSidebarIds()).toEqual([sophia])
    expect(pinnedStore.getState().pins[0]).toEqual({ jid: sophia, kind: 'chat' })
    pins.unpin(ava)
    expect(order()).toEqual([emma, james, ava])
  })

  // FLM-1602: each room pin goes first in its own section, not ahead of the other sections.
  it('keeps pins in their room sections and uses the same order for navigation', () => {
    const design = 'design@conference.fluux.chat'
    const board = 'board@conference.fluux.chat'
    const team = 'team@conference.fluux.chat'
    const announcements = 'announcements@conference.fluux.chat'
    const engineering = 'engineering@conference.fluux.chat'
    const quick = 'quickchat-emma-tidy-deck-a4r7@conference.fluux.chat'
    const entries = [
      `quick ${quick}`, `joined ${team}`, `joined ${board}`, `joined ${design}`,
      `bookmarked ${announcements}`, `bookmarked ${engineering}`,
    ]
    const pins: PinnedConversation[] = [
      { jid: engineering, kind: 'room' },
      { jid: design, kind: 'room' },
      { jid: board, kind: 'room' },
      { jid: quick, kind: 'room' },
      { jid: 'alumni@conference.fluux.chat', kind: 'room' },
      { jid: team, kind: 'chat' },
    ]
    expect(roomSidebarOrder(entries, pins)).toEqual({
      ids: [quick, design, board, team, engineering, announcements],
      quick: [quick], joined: [design, board, team], bookmarked: [engineering, announcements],
    })
    expect(roomSidebarOrder(entries, pins.slice(1)).bookmarked).toEqual([announcements, engineering])
  })
})
