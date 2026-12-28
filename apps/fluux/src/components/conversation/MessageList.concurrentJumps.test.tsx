import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatStore, roomStore, useChatActive, useRoomActive, XMPPProvider, type MessageRowRef } from '@fluux/sdk'
import { useChatStore, useRoomStore } from '@fluux/sdk/react'
import { FlatMessageList } from './MessageList.flat-test-utils'
import { createTestMessages } from './MessageList.test-utils'
import { scrollStateManager } from '@/utils/scrollStateManager'

vi.unmock('@fluux/sdk')
vi.unmock('@fluux/sdk/react')

const first = 'first@example.org'
const second = 'second@example.org'
const a = { id: 'shared', stanzaId: 'one' }
const b = { id: 'shared', stanzaId: 'two' }
const messages = createTestMessages(5).map((message, index) => {
  if (index === 1) return { ...message, ...a }
  if (index === 3) return { ...message, ...b }
  return message
})
const roomMessages = messages.map(message => ({ ...message, type: 'groupchat' as const }))

function Chat() {
  const id = useChatStore(s => s.activeConversationId)
  const { targetMessageId, clearTargetMessageId } = useChatActive()
  return <List id={id} target={targetMessageId} consume={clearTargetMessageId} />
}

function Room() {
  const id = useRoomStore(s => s.activeRoomJid)
  const { targetMessageId, clearTargetMessageId } = useRoomActive()
  return <List id={id} target={targetMessageId} consume={clearTargetMessageId} rows={roomMessages} />
}

function List({ id, target, consume, rows = messages }: {
  rows?: typeof messages
  id: string | null
  target: string | MessageRowRef | null
  consume: () => void
}) {
  if (!id) return null
  return (
    <FlatMessageList
      conversationId={id}
      messages={rows}
      targetMessageId={target}
      onTargetMessageConsumed={consume}
      renderMessage={message => <span>{id} / {message.body}</span>}
    />
  )
}

const originalScroll = Element.prototype.scrollIntoView
const writes: string[] = []

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.setItem('fluux:flags:enableMessageVirtualization', 'false')
  scrollStateManager.reset()
  writes.length = 0
  Element.prototype.scrollIntoView = function () { writes.push(this.textContent ?? '') }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Element.prototype.scrollIntoView = originalScroll
  chatStore.getState().reset()
  roomStore.getState().reset()
  localStorage.removeItem('fluux:flags:enableMessageVirtualization')
  vi.useRealTimers()
})

function frames(count: number) {
  for (let i = 0; i < count; i++) act(() => { vi.advanceTimersToNextFrame() })
}

describe.each(['chat', 'room'] as const)('%s message jumps', kind => {
  const chat = kind === 'chat'
  const store = chat ? chatStore : roomStore
  const target = () => store.getState().targetMessageId
  const jump = (value: string | MessageRowRef | null) => store.getState().setTargetMessageId(value)
  // Publish the active destination and its jump together, as the trackers do.
  function select(id: string, targetMessageId: MessageRowRef | null) {
    if (chat) chatStore.setState({ activeConversationId: id, targetMessageId })
    else roomStore.setState({ activeRoomJid: id, targetMessageId })
  }

  beforeEach(() => {
    select(first, null)
    render(<XMPPProvider>{chat ? <Chat /> : <Room />}</XMPPProvider>)
    act(() => jump(a))
    // One positioning frame and three stable frames. The fourth stable
    // frame completes the jump (EXPLICIT_TARGET_STABLE_FRAMES).
    frames(4)
    expect(target()).toEqual(a)
    expect(writes.at(-1)).toContain(first + ' / Test message 1')
    writes.length = 0
  })

  it('clears a completed jump once', () => {
    const clear = vi.spyOn(store.getState(), 'setTargetMessageId')
    frames(6)
    expect(target()).toBeNull()
    expect(clear).toHaveBeenCalledExactlyOnceWith(null)
  })

  it('follows a rendered replacement with the same client ID and a different archive ID', () => {
    act(() => jump(b))
    frames(1)
    expect(target()).toEqual(b)
    frames(5)
    expect(target()).toBeNull()
    expect(writes.length).toBeGreaterThan(0)
    for (const write of writes) expect(write).toContain(first + ' / Test message 3')
  })

  it('does not complete the outgoing jump in a different conversation with the same row', () => {
    act(() => select(second, a))
    frames(1)
    expect(target()).toEqual(a)
    frames(5)
    expect(target()).toBeNull()
    expect(writes.length).toBeGreaterThan(0)
    for (const write of writes) expect(write).toContain(second + ' / Test message 1')
  })

  it('can return to the same target after cancellation', () => {
    act(() => jump(null))
    frames(6)
    expect(writes).toEqual([])
    act(() => jump(a))
    frames(6)
    expect(target()).toBeNull()
    expect(writes.at(-1)).toContain(first + ' / Test message 1')
  })

  it('coalesces a repeated reference to the same row', () => {
    act(() => jump({ ...a }))
    frames(1)
    expect(target()).toBeNull()
  })

  it('can finish when an equivalent row is republished before the final frame', () => {
    act(() => {
      jump({ ...a })
      vi.advanceTimersToNextFrame()
    })
    expect(target()).toBeNull()
  })

  it('keeps a plain message ID published during the outgoing jump', () => {
    act(() => {
      jump('msg-4')
      vi.advanceTimersToNextFrame()
    })
    expect(target()).toBe('msg-4')
    frames(6)
    expect(target()).toBeNull()
    expect(writes.at(-1)).toContain(first + ' / Test message 4')
  })

  describe.each(['new row', 'new conversation'] as const)('before React commits a %s', change => {
    const next = change === 'new row' ? b : a

    beforeEach(() => {
      // Model a store write and the outstanding frame in one React batch.
      // No wall-clock delay or claim about how often browsers do this.
      act(() => {
        if (change === 'new row') jump(b)
        else select(second, a)
        expect(target()).toEqual(next)
        vi.advanceTimersToNextFrame()
      })
    })

    it('preserves the newer jump when the outgoing frame finishes', () => {
      expect(target()).toEqual(next)
      writes.length = 0
      frames(6)
      expect(target()).toBeNull()
      const expected = change === 'new row' ? first + ' / Test message 3' : second + ' / Test message 1'
      expect(writes.length).toBeGreaterThan(0)
      for (const write of writes) expect(write).toContain(expected)
    })
  })
})
