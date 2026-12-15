/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent } from '@testing-library/react'
import type { BaseMessage } from '@fluux/sdk'
import { mountBench, makeMessages, type Bench } from './mountBench'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('@/hooks', () => ({
  useMessageCopyFormatter: vi.fn(),
  useMessageRangeSelection: vi.fn(() => ({
    copySelectedIds: new Set<string>(), selectionCount: 0, isSelecting: false,
    selectAll: vi.fn(), extendTo: vi.fn(), clearSelection: vi.fn(), copySelected: vi.fn(),
  })),
}))

// Primary mouse presses hold; native touch remains outside this desktop replay.
beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('hover: hover'), media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
})

let bench: Bench
afterEach(() => { document.getSelection()?.removeAllRanges(); bench?.unmount(); bench?.scroller.uninstall() })

/** A row with the hover toolbar the interaction hold looks for. */
const renderMessage = (message: { body: string }) => (
  <div data-message-body="">{message.body}<span data-message-toolbar="" /></div>
)

function enterAtBottom(): Bench {
  bench = mountBench({ messages: makeMessages(60), renderMessage })
  bench.scroller.settle()
  bench.scroller.frames(10)
  return bench
}

function press(id: string) {
  const row = bench.element().querySelector<HTMLElement>(`[data-message-row-id="${id}"]`)!
  fireEvent.mouseDown(row, { button: 0, buttons: 1, clientX: 20, clientY: 20 })
  bench.scroller.frames(3)
}

function crossFabBoundary(row: HTMLElement) {
  const fab = bench.element().parentElement!.querySelector<HTMLElement>('[data-fab="scroll-to-bottom"]')!
  fireEvent.mouseOut(row, { relatedTarget: fab })
  fireEvent.mouseMove(fab, { clientX: 400, clientY: 500, movementX: 1 })
  // Scripted frames advance fake timers too; the no-selection control proves the release bridge expires here.
  bench.scroller.frames(20)
}

it('H1 the last message keeps its bottom in view when its reactions grow it under the pointer (47861d04)', () => {
  enterAtBottom()
  const s = bench.scroller
  expect(bench.distanceFromEnd()).toBeLessThan(1)
  const last = bench.mountedIds().at(-1)!
  press(last)
  s.setRowHeight(last, s.rowHeight(last) + 60)
  s.frames(10)
  expect(bench.distanceFromEnd()).toBeLessThan(2)
})

const quickReactionRow = (target: string, stripHeight = 0) => (message: BaseMessage) => (
  <div data-message-body="">
    {message.body}
    <span data-message-toolbar=""><button type="button" data-message-quick-reaction="👍">React with 👍</button></span>
    {message.id === target && stripHeight > 0 && <div data-msg-reactions="" style={{ height: stripHeight }}><span data-reaction-emoji="👍">👍1</span></div>}
  </div>
)

function clickQuickReaction(target: string) {
  const action = bench.element().querySelector<HTMLButtonElement>(`[data-message-row-id="${target}"] button`)!
  fireEvent.mouseDown(action, { button: 0, buttons: 1 })
  fireEvent.click(action, { detail: 1 })
}

// FLM-1313 and its review: a quick reaction should use the existing hold, not an extra scroll range.
it.each([0, 20])('H1a a penultimate quick reaction stays at the real bottom with %i px of spare room', spareRoom => {
  const messages = makeMessages(7)
  const target = messages.at(-2)!.id
  const growth = 26
  bench = mountBench({ messages, renderMessage: quickReactionRow(target) })
  const s = bench.scroller
  s.settle()
  if (spareRoom) s.setViewportHeight(s.scrollHeight + spareRoom)
  s.frames(10)
  expect(bench.distanceFromEnd()).toBe(0)
  const start = s.scrollTop
  const height = s.rowHeight(target)
  clickQuickReaction(target)
  s.setRowHeight(target, height + growth)
  bench.update({ renderMessage: quickReactionRow(target, growth) })
  s.frames(1)
  expect(bench.element()).toHaveAttribute('data-message-interaction', target)
  expect(bench.distanceFromEnd()).toBeLessThanOrEqual(1)
  expect(s.scrollTop - start).toBe(growth - spareRoom)
  expect(parseFloat(bench.element().style.paddingBottom) || 0).toBe(0)

  bench.update({ messages: makeMessages(8) })
  s.frames(3)
  expect(bench.element()).toHaveAttribute('data-message-interaction', target)
  expect(s.scrollTop - start, 'a newer arrival must not spend any unused reaction growth').toBe(growth - spareRoom)
})

it.each([
  { range: 'spacer', readerMovement: 0 },
  { range: 'spacer', readerMovement: 170 },
  { range: 'positioned rows', readerMovement: 0 },
])('H1c late reaction measurement preserves the post-release position with range from $range and $readerMovement px of reader movement', ({ range, readerMovement }) => {
  // FLM-1553 covers a spacer-led range change and reader takeover. FLM-1724 adds Chromium's
  // positioned rows extending the range before the spacer height write.
  const messages = makeMessages(7)
  const target = messages.at(-2)!.id
  const growth = 26
  const positionedOverflow = range === 'positioned rows'
  bench = mountBench({ messages, renderMessage: quickReactionRow(target) },
    positionedOverflow ? { viewportHeight: 456, includePositionedOverflow: true } : undefined,
  )
  const s = bench.scroller
  if (positionedOverflow) {
    s.setRowHeight(target, 354)
    s.frames(1)
  }
  s.settle()
  const beforeHeight = s.scrollHeight
  const beforeTop = s.scrollTop
  expect(bench.distanceFromEnd()).toBe(0)

  clickQuickReaction(target)
  expect(bench.element()).toHaveAttribute('data-message-interaction', target)
  bench.update({ renderMessage: quickReactionRow(target, growth) })
  fireEvent.mouseUp(bench.element(), { button: 0 })
  act(() => { vi.advanceTimersToNextTimer() })
  expect(bench.element()).not.toHaveAttribute('data-message-interaction')
  expect(s.scrollHeight).toBe(beforeHeight)
  expect(s.scrollTop).toBe(beforeTop)

  if (readerMovement) s.wheel(-readerMovement)
  s.setRowHeight(target, s.rowHeight(target) + growth)
  // The frame runs its pin callback before delivering the resize that expands the spacer.
  s.frame()
  expect(s.scrollHeight).toBe(beforeHeight + growth)
  if (readerMovement) {
    expect(s.scrollTop).toBe(beforeTop - readerMovement)
    s.settle()
    expect(s.scrollTop).toBe(beforeTop - readerMovement)
  } else {
    expect(bench.distanceFromEnd()).toBeLessThanOrEqual(1)
  }
})

// FLM-1313 review: padding that preserves a historical hold is not a live edge.
it('H1b a quick reaction at the padded limit leaves the reading anchor fixed', () => {
  const messages = makeMessages(7)
  const target = messages.at(-2)!.id
  const growth = 26
  bench = mountBench({ messages, renderMessage: quickReactionRow(target) })
  const s = bench.scroller
  s.settle()
  s.wheel(-20)
  s.frames(3)
  expect(bench.distanceFromEnd()).toBe(20)
  press(target)
  const start = s.scrollTop
  const before = bench.viewportTop(target)
  s.setViewportHeight(s.clientHeight + 40)
  s.frames(3)
  expect(bench.distanceFromEnd()).toBe(0)
  expect(parseFloat(bench.element().style.paddingBottom)).toBe(20)
  expect(s.scrollTop).toBe(start)

  clickQuickReaction(target)
  s.setRowHeight(target, s.rowHeight(target) + growth)
  bench.update({ renderMessage: quickReactionRow(target, growth) })
  s.frames(1)
  expect(bench.element()).toHaveAttribute('data-message-interaction', target)
  expect(bench.viewportTop(target), 'reserved scroll room must not admit live-edge compensation').toBe(before)
})

it('H2 an ongoing text selection keeps its row while crossing jump-to-latest (fd9af96b)', () => {
  enterAtBottom()
  const s = bench.scroller
  const last = bench.mountedIds().at(-1)!
  const row = bench.element().querySelector<HTMLElement>(`[data-message-row-id="${last}"]`)!
  press(last)
  const selection = document.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(row.querySelector('[data-message-body]')!)
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent(document, new Event('selectionchange'))
  bench.update({ messages: makeMessages(61) })
  s.frames(10)
  expect(bench.distanceFromEnd(), 'held: the arrival does not pull the list').toBeGreaterThan(5)

  crossFabBoundary(row)
  bench.update({ messages: makeMessages(62) })
  s.frames(10)
  expect(bench.distanceFromEnd(), 'the selection retains the row past the ordinary release delay').toBeGreaterThan(5)
})

it('H3 a press without selection releases across the same jump-to-latest boundary', () => {
  enterAtBottom()
  const s = bench.scroller
  const last = bench.mountedIds().at(-1)!
  const row = bench.element().querySelector<HTMLElement>(`[data-message-row-id="${last}"]`)!
  press(last)
  bench.update({ messages: makeMessages(61) })
  s.frames(10)
  expect(bench.distanceFromEnd()).toBeGreaterThan(5)
  crossFabBoundary(row)
  expect(bench.element()).not.toHaveAttribute('data-message-interaction')
  expect(bench.distanceFromEnd()).toBeLessThan(1)
  bench.update({ messages: makeMessages(62) })
  s.frames(10)
  expect(bench.distanceFromEnd()).toBeLessThan(1)
})
