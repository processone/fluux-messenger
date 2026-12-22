/**
 * @vitest-environment jsdom
 *
 * The width tag of the persistent row-height cache in the virtualized MessageList, with the real
 * row-metrics sampler and the real cache module. Intent: a conversation's cached heights are kept
 * while the mounted window moves between short own replies and long incoming rows, and are
 * cleared only when the real content width changes.
 *
 * jsdom has no layout, so the rows mirror MessageBubble's markup (content column, chrome box, text)
 * and carry widths and heights read from the demo app in Chromium: at 1280px wide the content
 * column is 888px, a four-line incoming row 70px and an own continuation row 24px; at 1000px wide
 * the column is 608px. Every text box spans the content column.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import type { BaseMessage } from '@fluux/sdk'
import { RoomHeightSnapshot } from './RoomHeightSnapshot'
import { FlatMessageList as MessageList } from './MessageList.flat-test-utils'
import type { MessageVirtualizer } from './messageVirtualizer'
import { appliedWrite } from './scrollWriteTestDoubles'
import {
  __clearHeightCache,
  getCachedHeight,
  getConversationWidthBucket,
  HEIGHT_CACHE_STORAGE_KEY,
} from './messageHeightCache'
import { useSettingsStore } from '@/stores/settingsStore'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('@/hooks', () => ({
  useMessageCopyFormatter: vi.fn(),
  useMessageRangeSelection: vi.fn(() => ({
    copySelectedIds: new Set<string>(),
    selectionCount: 0,
    isSelecting: false,
    selectAll: vi.fn(),
    extendTo: vi.fn(),
    clearSelection: vi.fn(),
    copySelected: vi.fn(),
  })),
}))

interface AdapterArgs {
  items: readonly { key: string }[]
  onMeasured?: (key: string, size: number) => void
  sampleEstimateMetrics?: () => void
  initialMeasurements?: ReadonlyMap<string, number>
}
let adapter: AdapterArgs
let adapterCalls: AdapterArgs[] = []
/** The mounted window: which item indices the virtualizer double renders. */
let isMounted: (index: number) => boolean = () => true

// Windowing double: the real adapter mounts nothing in jsdom. It hands MessageList's own
// measurement and sampling callbacks to the test, which plays the adapter's part.
vi.mock('./tanstackMessageVirtualizer', () => ({
  useTanstackMessageVirtualizer: (args: AdapterArgs) => {
    adapterCalls.push(args)
    adapter = args
    const stub: MessageVirtualizer = {
      getVirtualItems: () => args.items.flatMap((item, index) =>
        isMounted(index) ? [{ index, start: index * 40, size: 40, key: item.key }] : []),
      getTotalSize: () => args.items.length * 40,
      itemCount: args.items.length,
      getOffsetForMessageId: () => null,
      getIndexForMessageId: () => null,
      ensureMessageMounted: async () => {},
      measureElement: () => {},
      scrollToOffset: () => appliedWrite(),
      scrollToIndex: () => appliedWrite(),
      beginAnimatedScrollToOffset: () => {},
    }
    return stub
  },
}))

const CONVERSATION = 'ava@fluux.chat'
const COLUMN_AT_1280_PX = 888
const INCOMING_ROW_PX = 70
const OWN_ROW_PX = 24
const LONG_BODY = 'A comfortable reading column keeps a long conversation easy to follow. '.repeat(4)

/** 40 incoming long messages, then 60 short own replies: the newest window holds only own replies. */
const MESSAGES: BaseMessage[] = Array.from({ length: 100 }, (_, i) => ({
  id: `own-case-${i}`,
  stanzaId: undefined, originId: undefined,
  from: i >= 40 ? 'me@fluux.chat' : CONVERSATION,
  body: i >= 40 ? `short own reply ${i}` : LONG_BODY,
  timestamp: new Date(2026, 10, 13, 9, 0, i),
  isOutgoing: i >= 40,
  type: 'chat' as const,
}))

let columnPx = COLUMN_AT_1280_PX

function mockSettledRowHeight(height: number): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, columnPx, height))
}

function setClientWidth(node: HTMLElement | null, read: () => number): void {
  if (node) Object.defineProperty(node, 'clientWidth', { configurable: true, get: read })
}

/** MessageBubble's width-bearing structure: every text box spans the content column. */
function renderMessage(message: BaseMessage) {
  return (
    <div data-msg-column="" ref={node => setClientWidth(node, () => columnPx)}>
      <div data-msg-chrome="cont">
        <div data-msg-text="" ref={node => setClientWidth(node, () => columnPx)}>
          {message.body}
        </div>
      </div>
    </div>
  )
}

const list = (row = renderMessage) => (
  <MessageList messages={MESSAGES} conversationId={CONVERSATION} renderMessage={row} />
)

function itemIndices(own: boolean): number[] {
  return adapter.items.flatMap((item, index) => {
    const message = MESSAGES.find(m => m.id === item.key)
    return message && message.isOutgoing === own ? [index] : []
  })
}

/**
 * Mount (or re-measure) a window in the adapter's order: each row's measurement arrives first,
 * then the sampler runs once for the batch (the adapter queues it in a microtask).
 */
function showWindow(view: ReturnType<typeof render>, indices: number[], heightPx: number): void {
  const visible = new Set(indices)
  isMounted = index => visible.has(index)
  view.rerender(list())
  for (const index of indices) adapter.onMeasured!(adapter.items[index].key, heightPx)
  adapter.sampleEstimateMetrics!()
}

describe('MessageList height cache width tag', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('fluux:flags:enableMessageVirtualization', 'true')
    __clearHeightCache()
    columnPx = COLUMN_AT_1280_PX
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.hasAttribute('data-message-list') ? columnPx + 104 : 0
    })
    isMounted = () => true
    adapterCalls = []
  })
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  const room = (jid: string) => (
    <>
      <span data-current-room>{jid}</span>
      <RoomHeightSnapshot jid={jid}>
        <MessageList key={jid} messages={MESSAGES} conversationId={jid} renderMessage={renderMessage} />
      </RoomHeightSnapshot>
    </>
  )

  it('captures outgoing rows once before sibling mutations and retains the unmount fallback', () => {
    const view = render(room(CONVERSATION))
    adapter.sampleEstimateMetrics!()
    const first = view.container.querySelector<HTMLElement>('[data-index]')!
    const observed: string[] = []
    vi.spyOn(first, 'getBoundingClientRect').mockImplementation(() => {
      observed.push(view.container.querySelector('[data-current-room]')!.textContent!)
      return new DOMRect(0, 0, columnPx, 71.5)
    })
    view.rerender(room(CONVERSATION))
    expect(observed).toEqual([])
    view.rerender(room('next'))
    expect(observed).toEqual([CONVERSATION])
    expect(getCachedHeight(CONVERSATION, adapter.items[0].key, useSettingsStore.getState().fontSize)).toBe(71.5)
    adapter.sampleEstimateMetrics!()
    const next = view.container.querySelector<HTMLElement>('[data-index]')!
    const read = vi.spyOn(next, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, columnPx, 50))
    view.unmount()
    expect(read).toHaveBeenCalledOnce()
  })

  it('refreshes settled heights after pagehide when the reader returns and then changes rooms', () => {
    const view = render(room(CONVERSATION))
    adapter.sampleEstimateMetrics!()
    const key = adapter.items[0].key
    const scale = useSettingsStore.getState().fontSize
    const row = view.container.querySelector<HTMLElement>('[data-index]')!
    const read = vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, columnPx, 57))
    window.dispatchEvent(new Event('pagehide'))
    expect(getCachedHeight(CONVERSATION, key, scale)).toBe(57)
    read.mockReturnValue(new DOMRect(0, 0, columnPx, 83.5))
    view.rerender(room('next'))
    expect(getCachedHeight(CONVERSATION, key, scale)).toBe(83.5)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('retries in layout cleanup when the outgoing pane had no valid width before mutation', () => {
    mockSettledRowHeight(73)
    const view = render(room(CONVERSATION))
    adapter.sampleEstimateMetrics!()
    const key = adapter.items[0].key
    const scroller = view.container.querySelector<HTMLElement>('[data-message-list]')!
    const widths = vi.fn().mockReturnValueOnce(0).mockReturnValue(columnPx + 104)
    setClientWidth(scroller, widths)
    view.rerender(room('next'))
    expect(widths).toHaveBeenCalledTimes(2)
    expect(getCachedHeight(CONVERSATION, key, useSettingsStore.getState().fontSize)).toBe(73)
  })

  // Regression from compiling MessageList: a render-phase state update must not
  // delay the seed until the next pass. The real adapter/library consumes it on
  // its first call, before building its measurement cache. Use the same measured
  // Chromium row fixture and real persisted cache as the width-tag checks above.
  it('supplies persisted row heights on the first adapter call when reopening', () => {
    mockSettledRowHeight(INCOMING_ROW_PX)
    const view = render(list())
    const incoming = itemIndices(false).slice(0, 19)
    const key = adapter.items[incoming[0]].key
    const scale = useSettingsStore.getState().fontSize
    showWindow(view, incoming, INCOMING_ROW_PX)
    const measuredHeight = getCachedHeight(CONVERSATION, key, scale)
    expect(measuredHeight).toBeDefined()
    view.unmount()
    expect(localStorage.getItem(HEIGHT_CACHE_STORAGE_KEY)).not.toBeNull()

    // A fresh page has only the persisted payload, not the in-memory heights.
    __clearHeightCache()
    const firstReopenCall = adapterCalls.length
    render(list())
    expect(adapterCalls[firstReopenCall].initialMeasurements?.get(key)).toBe(measuredHeight)
  })

  it('seeds the next open from a same-width snapshot with no ordinary text mounted', () => {
    // FLM-1756: a settled snapshot must still work when only retraction notices are mounted.
    mockSettledRowHeight(OWN_ROW_PX)
    const view = render(list())
    showWindow(view, itemIndices(false).slice(0, 19), INCOMING_ROW_PX)
    const retracted = itemIndices(true).slice(-19)
    const key = adapter.items[retracted[0]].key
    isMounted = index => retracted.includes(index)
    view.rerender(list(() => <div data-msg-column="">This message was retracted</div>))
    view.unmount()

    const firstReopenCall = adapterCalls.length
    render(list())
    expect(adapterCalls[firstReopenCall].initialMeasurements?.get(key)).toBe(OWN_ROW_PX)
  })

  it('persists a window of own replies under the real width bucket when the list unmounts', () => {
    mockSettledRowHeight(OWN_ROW_PX)
    const view = render(list())
    const scale = useSettingsStore.getState().fontSize
    const incoming = itemIndices(false).slice(0, 19)
    const own = itemIndices(true).slice(-37)
    const firstIncomingKey = adapter.items[incoming[0]].key

    showWindow(view, incoming, INCOMING_ROW_PX)
    // A window of own replies that is sampled but not yet measured, then left: the snapshot taken on
    // unmount persists it under the real width.
    isMounted = index => own.includes(index)
    view.rerender(list())
    adapter.sampleEstimateMetrics!()
    view.unmount()

    const persisted = JSON.parse(localStorage.getItem(HEIGHT_CACHE_STORAGE_KEY)!)
    expect(persisted.conversations[CONVERSATION].bucket).toBe(880)
    expect(getConversationWidthBucket(CONVERSATION)).toBe(880)
    expect(getCachedHeight(CONVERSATION, firstIncomingKey, scale)).toBe(INCOMING_ROW_PX)
  })
})
