/**
 * @vitest-environment jsdom
 *
 * Structural test for the VIRTUALIZED (flag ON) MessageList render path. Uses a
 * render-all @tanstack mock (jsdom has no layout, so the real virtualizer would
 * mount nothing) — this verifies the windowed render produces the right rows and
 * header/footer items, NOT that windowing actually happens (that is verified in the
 * demo / on a real engine).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { FlatMessageList as MessageList } from './MessageList.flat-test-utils'
import type { BaseMessage, RoomMessage } from '@fluux/sdk'
import { roomMessageFixture } from '@/test-utils/roomMessages'
import { findMessageRowElement, messageRowId, messageRowReceipt } from './messageRowIdentity'
import type { MessageVirtualizer } from './messageVirtualizer'
import { appliedWrite } from './scrollWriteTestDoubles'

vi.mock('./messageRowIdentity', { spy: true })

const measureRow = vi.fn()
let shiftedIndex = -1
const rangeSelectionState = vi.hoisted(() => ({
  selectedIds: new Set<string>(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('@/hooks', () => ({
  useMessageCopyFormatter: vi.fn(),
  useMessageRangeSelection: vi.fn(() => ({
    copySelectedIds: rangeSelectionState.selectedIds,
    selectionCount: rangeSelectionState.selectedIds.size,
    isSelecting: false,
    selectAll: vi.fn(),
    extendTo: vi.fn(),
    clearSelection: vi.fn(),
    copySelected: vi.fn(),
  })),
}))

// Render-all @tanstack mock: every item mounts so the structure is assertable in jsdom.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: (opts: { count: number; getItemKey: (i: number) => string }) => ({
    getVirtualItems: () =>
      Array.from({ length: opts.count }, (_, index) => ({
        index, key: opts.getItemKey(index), start: index * 40, end: index * 40 + 40, size: 40, lane: 0,
      })),
    getTotalSize: () => opts.count * 40,
    getOffsetForIndex: (i: number) => [i * 40, 'start'] as const,
    measureElement: () => {},
    scrollToIndex: () => appliedWrite(),
  }),
}))

// Adapter mock: captures the args passed by MessageList so we can assert estimateSize.
// Returns a render-all stub so the structure tests still pass (same behaviour as the
// @tanstack/react-virtual mock, but at the adapter level).
interface CapturedItem { key: string; kind: string }
let _capturedAdapterArgs: {
  estimateSize?: (index: number) => number
  items?: readonly CapturedItem[]
} = {}
vi.mock('./tanstackMessageVirtualizer', () => ({
  useTanstackMessageVirtualizer: (args: {
    estimateSize?: (index: number) => number
    items?: readonly CapturedItem[]
  }) => {
    _capturedAdapterArgs = args
    const items = args.items ?? []
    const stub: MessageVirtualizer = {
      getVirtualItems: () =>
        items.map((_, index) => ({ index, start: index * 40 + (index === shiftedIndex ? 8 : 0), size: 40, key: items[index].key })),
      getTotalSize: () => items.length * 40,
      itemCount: items.length,
      getOffsetForMessageId: () => null,
      getIndexForMessageId: () => null,
      ensureMessageMounted: async () => {},
      measureElement: measureRow,
      scrollToOffset: () => appliedWrite(),
      scrollToIndex: () => appliedWrite(),
      beginAnimatedScrollToOffset: () => {},
    }
    return stub
  },
}))

function makeMessages(count: number): BaseMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `msg-${i}`,
    stanzaId: undefined, originId: undefined,
    from: 'user@example.com',
    body: `Body ${i}`,
    timestamp: new Date(2024, 0, 1, 12, i),
    isOutgoing: false,
    type: 'chat' as const,
  }))
}

describe('MessageList — virtualized render path (flag ON)', () => {
  it('preserves mounted direct-chat row state during archive backfill', () => {
    const first: BaseMessage = { type: 'chat', id: 'direct', stanzaId: undefined, originId: undefined, from: 'peer@example.com',
      body: 'Direct message', timestamp: new Date(1000), isOutgoing: false }
    const renderMessage = (msg: BaseMessage) => <input aria-label={msg.body} defaultValue="Local row state" />
    const { container, rerender } = render(<MessageList messages={[first]} conversationId="peer@example.com" renderMessage={renderMessage} />)
    const row = container.querySelector('.message-row')!
    const input = container.querySelector('input')!
    input.value = 'State retained'
    const backfilled = { ...first, stanzaId: 'archive-one' }
    rerender(<MessageList messages={[backfilled, backfilled]} conversationId="peer@example.com" renderMessage={renderMessage} />)
    expect(container.querySelectorAll('.message-row')).toHaveLength(1)
    expect(container.querySelector('.message-row')).toBe(row)
    expect(container.querySelector('input')).toBe(input)
    expect(input.value).toBe('State retained')
    expect(row).toHaveAttribute('data-message-row-id', messageRowId(backfilled)!)
    expect(findMessageRowElement(container, 'direct')).toBe(row)
  })

  it.each(['stanza', 'origin'] as const)('renders %s-distinct direct-chat messages that share a client ID as separate rows', identity => {
    const first: BaseMessage = { type: 'chat', id: 'direct', stanzaId: identity === 'stanza' ? 'archive-one' : undefined, originId: identity === 'origin' ? 'origin-one' : undefined, from: 'peer@example.com',
      body: 'First message', timestamp: new Date(1000), isOutgoing: false }
    const second: BaseMessage = { ...first, stanzaId: identity === 'stanza' ? 'archive-two' : undefined, originId: identity === 'origin' ? 'origin-two' : undefined, body: 'Second message', timestamp: new Date(2000) }
    const { container } = render(<MessageList messages={[first, second]} conversationId="peer@example.com"
      renderMessage={msg => <div>{msg.body}</div>} />)
    const rows = [...container.querySelectorAll<HTMLElement>('.message-row')]
    expect(rows.map(row => row.textContent)).toEqual(['First message', 'Second message'])
    expect(findMessageRowElement(container, messageRowId(first)!)).toBe(rows[0])
    expect(findMessageRowElement(container, messageRowId(second)!)).toBe(rows[1])
  })

  it.each(['body', 'timestamp'])('renders uncertain and confirmed rows with reused client IDs when %s differs', difference => {
    const first: RoomMessage = { type: 'groupchat', roomJid: 'room@example.com', from: 'room@example.com/Peer', nick: 'Peer',
      id: 'shared', originId: undefined, occupantId: 'peer', stanzaId: 'same', body: 'Uncertain row', timestamp: new Date(1000), isOutgoing: false }
    const second = roomMessageFixture({ ...first, stanzaId: 'later-archive',
      ...(difference === 'body' ? { body: 'Confirmed row' } : { timestamp: new Date(2000) }) })
    const { container, rerender } = render(<MessageList messages={[first, second]}
      conversationId={first.roomJid} renderMessage={msg => <div>{msg.body}</div>} />)
    const rows = [...container.querySelectorAll<HTMLElement>('.message-row')]
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.textContent)).toEqual([first.body, second.body])
    expect(new Set(rows.map(row => row.dataset.messageRowId)).size).toBe(2)
    expect(findMessageRowElement(container, messageRowId(first)!)).toBe(rows[0])
    expect(findMessageRowElement(container, messageRowId(second)!)).toBe(rows[1])
    rerender(<MessageList messages={[second]} conversationId={first.roomJid} renderMessage={msg => <div>{msg.body}</div>} />)
    expect(container.querySelectorAll('.message-row')).toHaveLength(1)
    expect(findMessageRowElement(container, messageRowId(first)!)).toBeNull()
    expect(findMessageRowElement(container, messageRowId(second)!)).not.toBeNull()
  })

  beforeEach(() => {
    localStorage.setItem('fluux:flags:enableMessageVirtualization', 'true')
    shiftedIndex = -1
    _capturedAdapterArgs = {}
    rangeSelectionState.selectedIds = new Set<string>()
  })
  afterEach(() => localStorage.clear())

  it('updates the previous group end through the memoized virtual wrapper on append', () => {
    const messages = makeMessages(3)
    const renderMessage = (msg: BaseMessage, index: number, group: BaseMessage[]) =>
      <span data-testid={msg.id}>{index === group.length - 1 ? 'end' : 'middle'}</span>
    const props = { conversationId: 'virtual-group-end', renderMessage }
    const view = render(<MessageList {...props} messages={messages.slice(0, 2)} />)
    const previous = view.getByTestId('msg-1')
    expect(previous).toHaveTextContent('end')
    view.rerender(<MessageList {...props} messages={messages} />)
    expect(view.getByTestId('msg-1')).toBe(previous)
    expect(previous).toHaveTextContent('middle')
    expect(view.getByTestId('msg-2')).toHaveTextContent('end')
  })

  it('skips unchanged wrappers but applies new offsets and selection without remounting', () => {
    const messages = makeMessages(3)
    const props = { messages, conversationId: 'conv-1', renderMessage: (msg: BaseMessage) => msg.body }
    const { container, rerender } = render(<MessageList {...props} />)
    const row = container.querySelector<HTMLElement>('[data-message-id="msg-1"]')!
    const wrapper = row.parentElement!
    const index = Number(wrapper.dataset.index)
    expect(measureRow).toHaveBeenCalledWith(wrapper)
    const receipt = vi.mocked(messageRowReceipt)
    expect(receipt).toHaveBeenCalledWith(messages[1])
    receipt.mockClear()
    rerender(<MessageList {...props} />)
    expect(receipt).not.toHaveBeenCalled()

    shiftedIndex = index
    rerender(<MessageList {...props} />)
    expect(wrapper.style.top).toBe(`${index * 40 + 8}px`)
    expect(receipt).not.toHaveBeenCalledWith(messages[0])
    rangeSelectionState.selectedIds = new Set(['msg-1'])
    rerender(<MessageList {...props} />)
    expect(row).toHaveAttribute('data-msg-selected')
    expect(container.querySelector('[data-message-id="msg-1"]')).toBe(row)
  })

  it('renders one windowed message-row per message, with data-message-id + body + a date separator', () => {
    const { container } = render(
      <MessageList messages={makeMessages(3)} conversationId="conv-1" renderMessage={(msg) => <div>{msg.body}</div>} />,
    )
    const rows = container.querySelectorAll('.message-row[data-message-id]')
    expect([...rows].map((r) => r.getAttribute('data-message-id'))).toEqual(['msg-0', 'msg-1', 'msg-2'])
    expect(screen.getByText('Body 0')).toBeInTheDocument()
    expect(screen.getByText('Body 2')).toBeInTheDocument()
    expect(container.querySelectorAll('[data-date-separator]')).toHaveLength(1)
  })

  it('keeps colliding client and occupant IDs distinct in virtualized rows and keys', () => {
    const first = { ...makeMessages(1)[0], type: 'groupchat' as const, occupantId: 'peer', stanzaId: 'first' }
    const second = { ...first, stanzaId: 'second', body: 'Second archive row', timestamp: new Date(2024, 0, 1, 12, 1) }
    const { container } = render(<MessageList messages={[first, { ...first }, second]}
      conversationId="room@example.com" renderMessage={msg => <div>{msg.body}</div>} />)
    const rows = [...container.querySelectorAll<HTMLElement>('.message-row')]
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map(row => row.dataset.messageRowId)).size).toBe(2)
    expect(container.textContent).toContain('Second archive row')
    const keys = _capturedAdapterArgs.items!.map(item => item.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  // Two first deliveries sharing a client id with no occupant id and no archive
  // id share one row HANDLE (the delivery-channel clause in
  // docs/MESSAGE_IDENTIFIERS.md keeps them as two rows). The virtualizer keys
  // rows, measures them and positions them by item key, so that key must still
  // tell them apart or both rows land on one slot.
  it('keys two occupant-less, archive-less rows sharing a client id separately', () => {
    const departed = { ...makeMessages(1)[0], type: 'groupchat' as const, body: 'departed' }
    const newcomer = { ...departed, body: 'newcomer', timestamp: new Date(2024, 0, 1, 12, 1) }
    const { container } = render(<MessageList messages={[departed, newcomer]}
      conversationId="room@example.com" renderMessage={msg => <div>{msg.body}</div>} />)
    const rows = [...container.querySelectorAll<HTMLElement>('.message-row')]
    expect(rows.map(row => row.textContent)).toEqual(['departed', 'newcomer'])
    expect(rows.map(row => row.dataset.messageRowId)).toEqual(['msg-0', 'msg-0'])
    const keys = _capturedAdapterArgs.items!.map(item => item.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('marks bulk-copy rows with the shared selected-message styling hook', () => {
    rangeSelectionState.selectedIds = new Set(['msg-1'])

    const { container } = render(
      <MessageList messages={makeMessages(3)} conversationId="conv-1" renderMessage={(msg) => <div>{msg.body}</div>} />,
    )

    expect(container.querySelector('[data-message-id="msg-1"]')).toHaveAttribute('data-msg-selected', '')
    expect(container.querySelector('[data-message-id="msg-0"]')).not.toHaveAttribute('data-msg-selected')
    expect(container.querySelector('[data-message-id="msg-2"]')).not.toHaveAttribute('data-msg-selected')
  })

  it('renders the load-earlier header item when history is incomplete', () => {
    render(
      <MessageList
        messages={makeMessages(2)}
        conversationId="conv-1"
        renderMessage={(msg) => <div>{msg.body}</div>}
        onScrollToTop={() => {}}
        isHistoryComplete={false}
      />,
    )
    expect(screen.getByText('chat.loadEarlierMessages')).toBeInTheDocument()
  })

  it('passes a per-index estimateSize function to the adapter when virtualized, and it routes date items to the date chrome fallback', () => {
    render(
      <MessageList
        messages={makeMessages(3)}
        conversationId="conv-1"
        renderMessage={(msg) => <div>{msg.body}</div>}
      />,
    )
    const { estimateSize, items } = _capturedAdapterArgs
    expect(typeof estimateSize).toBe('function')

    // Calling the captured estimate for a DATE item returns the date chrome fallback (48). Date is
    // pure (no canvas) — unlike a message row whose text path needs canvas — and under jsdom
    // useRowMetrics returns ROW_METRICS_FALLBACK, whose chrome.date is 48.
    const dateIndex = (items ?? []).findIndex((it) => it.kind === 'date')
    expect(dateIndex).toBeGreaterThanOrEqual(0)
    expect(estimateSize!(dateIndex)).toBe(48)
  })
})
