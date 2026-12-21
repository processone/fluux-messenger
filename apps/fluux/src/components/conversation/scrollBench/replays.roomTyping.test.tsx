/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { expect, it, vi } from 'vitest'
import { RoomMessageList } from '@/components/RoomView'
import { getTeamRoom } from '@/demo/rooms/teamChat'
import { selectRoomInitialLoading } from '../roomLoadingState'
import { ScriptedScroller } from './scriptedScroller'

vi.mock('../roomLoadingState', { spy: true })

// The room clearance regression measured a 46 → 62 px band and a 428 → 412 px scrollport.
it('clears the pressed room action and its original tail on a names-only typing commit', () => {
  const { room, occupants, messages: history } = getTeamRoom()
  room.occupants = new Map(occupants.map(occupant => [occupant.nick, occupant]))
  const messages = history.filter(message => message.body && !message.attachment && !message.isPrivate).slice(0, 7)
  const actionMessage = messages.at(-2)!
  const tailMessage = messages.at(-1)!
  const noAction = () => {}
  const noWrite = async () => {}
  const props: Omit<ComponentProps<typeof RoomMessageList>, 'typingUsers'> = {
    room, messages, listHandleRef: { current: null }, contactsByJid: new Map(),
    sendReaction: noWrite, votePoll: noWrite, closePoll: async () => null, onReply: noAction, onEdit: noAction,
    lastOutgoingMessageId: null, activeReactionPickerMessageId: null, onReactionPickerChange: noAction,
    retractMessage: noWrite, moderateMessage: noWrite, selectedMessageId: null, hasKeyboardSelection: false,
    showToolbarForSelection: false, clearFirstNewMessageId: noAction, membershipPhase: 'joined', setAffiliation: noWrite,
  }
  const layout = new ScriptedScroller({ viewportHeight: 428, width: 494, defaultRowHeight: 94, structuralRowHeight: 8 })
  const matchMedia = window.matchMedia.bind(window)
  vi.stubGlobal('matchMedia', (query: string) => query.includes('hover: hover')
    ? { ...matchMedia(query), matches: true }
    : matchMedia(query))
  layout.install()
  try {
    const view = render(<RoomMessageList {...props} typingUsers={['Emma']} />)
    fireEvent.keyDown(document, { key: 'Tab' })
    layout.settle()
    const list = layout.scroller!
    const band = view.container.querySelector('[data-typing-band]')!
    const row = list.querySelector<HTMLElement>(`[data-message-id="${actionMessage.id}"]`)!
    const tail = list.querySelector(`[data-message-id="${tailMessage.id}"]`)!
    const control = within(row.querySelector<HTMLElement>('[data-message-toolbar]')!)
      .getByRole('button', { name: /more options|chat\.moreOptions/i })
    let bandHeight = 46
    vi.spyOn(band, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, layout.clientHeight, layout.width, bandHeight))
    vi.spyOn(control, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(433, row.getBoundingClientRect().top - 29, 28, 28))
    expect(list.scrollTop).toBe(layout.maxScrollTop)
    fireEvent.mouseDown(control, { button: 0, buttons: 1 })
    expect(list).toHaveAttribute('data-message-interaction', row.getAttribute('data-message-row-id'))
    expect(band).toHaveTextContent('Emma is typing')
    // A scroll write can re-window MessageList without re-rendering RoomTimeline.
    const timelineRenders = () => vi.mocked(selectRoomInitialLoading).mock.calls.length
    const rendersBefore = timelineRenders()
    expect(rendersBefore).toBeGreaterThan(0)
    const tailBefore = tail.getBoundingClientRect().bottom
    const controlBefore = control.getBoundingClientRect().top
    expect(tailBefore).toBeLessThanOrEqual(list.clientHeight)

    bandHeight = 62
    layout.setViewportHeight(412)
    const requiredShift = tailBefore - list.clientHeight
    expect(requiredShift, 'the uncorrected tail would be clipped').toBeGreaterThan(0)
    view.rerender(<RoomMessageList {...props} typingUsers={['Emmanuelle Catherine Wilson – International infrastructure coordination']} />)

    // No frame ran: the bench has not delivered the viewport resize yet.
    expect(band).toHaveTextContent('Emmanuelle Catherine Wilson')
    expect(timelineRenders()).toBe(rendersBefore)
    expect(list).toHaveAttribute('data-message-interaction', row.getAttribute('data-message-row-id'))
    expect(tail).toBeInTheDocument()
    expect(control).toBeInTheDocument()
    expect.soft(tail.getBoundingClientRect().bottom, 'original tail before resize delivery').toBe(list.clientHeight)
    const action = control.getBoundingClientRect()
    expect.soft(action.top, 'original control moves only by the required clearance').toBe(controlBefore - requiredShift)
    expect(action.top).toBeGreaterThanOrEqual(0)
    expect(action.bottom).toBeLessThanOrEqual(list.clientHeight)
  } finally {
    cleanup()
    vi.restoreAllMocks()
    layout.uninstall()
  }
})
