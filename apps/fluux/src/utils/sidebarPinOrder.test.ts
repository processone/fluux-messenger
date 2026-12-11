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

  it('moves room rows out of their original sections without adding left rooms or chat pins', () => {
    const design = 'design@conference.fluux.chat'
    const board = 'board@conference.fluux.chat'
    const team = 'team@conference.fluux.chat'
    const engineering = 'engineering@conference.fluux.chat'
    const quick = 'quickchat-emma-tidy-deck-a4r7@conference.fluux.chat'
    const entries = [`quick ${quick}`, `joined ${team}`, `joined ${board}`, `joined ${design}`, `bookmarked ${engineering}`]
    const pins: PinnedConversation[] = [
      { jid: engineering, kind: 'room' },
      { jid: design, kind: 'room' },
      { jid: 'alumni@conference.fluux.chat', kind: 'room' },
      { jid: board, kind: 'chat' },
    ]
    expect(roomSidebarOrder(entries, pins)).toEqual({
      ids: [engineering, design, quick, team, board],
      pinned: [{ jid: engineering, section: 'bookmarked' }, { jid: design, section: 'joined' }],
      quick: [quick], joined: [team, board], bookmarked: [],
    })
    expect(roomSidebarOrder(entries, pins.slice(1)).bookmarked).toEqual([engineering])
  })
})
