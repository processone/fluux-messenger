/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent } from '@testing-library/react'
import { makeMessages, mountBench, type Bench } from './mountBench'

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

let bench: Bench
beforeEach(() => { localStorage.clear(); localStorage.setItem('fluux:flags:enableMessageVirtualization', 'true') })
afterEach(() => { bench?.unmount(); bench?.scroller.uninstall() })

const DIVIDER = 'msg-58'

/**
 * The geometry Linux WebKit measured on a phone with the keyboard open: the list is 122 px tall and
 * the two new messages, with the row below them, leave 131 px under the divider's landing.
 */
function mountPhoneConversation() {
  bench = mountBench(
    { messages: makeMessages(60), firstNewMessageRow: { id: DIVIDER }, firstNewMessageCount: 2 },
    { viewportHeight: 122 },
  )
  bench.scroller.setRowHeight('msg-58', 106)
  bench.scroller.setRowHeight('msg-59', 107)
  bench.scroller.settle()
}

const pill = () => document.querySelector<HTMLElement>('[data-jump-to-last-read] button')
const dividerInRow = () => bench.element()
  .querySelector(`[data-message-row-id="${DIVIDER}"] [data-new-message-marker]`)
const scrollToBottom = () => document.querySelector<HTMLElement>('button[aria-label="chat.scrollToBottom"]')!

it('U1 Jump to last read stays at a divider that lands inside the at-bottom band, through the composer growing', () => {
  mountPhoneConversation()
  bench.scroller.readerScrollTo(bench.scroller.maxScrollTop)
  bench.scroller.settle()
  expect(pill(), 'the divider is above the view').not.toBeNull()

  fireEvent.click(pill()!)
  bench.scroller.settle()
  expect(dividerInRow()).not.toBeNull()
  expect(bench.viewportTop(DIVIDER)).toBe(0)
  expect(bench.distanceFromEnd(), 'the landing, 131 px short of the latest message').toBe(131)

  // The composer grows after the visit has settled and takes 48 px from the list.
  bench.scroller.setViewportHeight(74)
  bench.scroller.settle()
  expect(dividerInRow()).not.toBeNull()
  expect(bench.viewportTop(DIVIDER)).toBe(0)
  expect(bench.distanceFromEnd()).toBe(179)
})

it('U2 the first Scroll to bottom press goes on to the latest message when the divider lands inside the at-bottom band', () => {
  mountPhoneConversation()
  bench.scroller.readerScrollTo(2000)
  bench.scroller.settle()
  expect(bench.viewportTop(DIVIDER)!, 'the divider is below the view').toBeGreaterThan(bench.scroller.clientHeight)
  expect(scrollToBottom().closest('[inert]')).toBeNull()

  // The band hides the button, so a stop at the divider would leave no press to finish on.
  fireEvent.click(scrollToBottom())
  bench.scroller.settle()
  expect(bench.distanceFromEnd()).toBe(0)
})
