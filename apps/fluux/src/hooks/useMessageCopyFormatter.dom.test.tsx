/** @vitest-environment jsdom */
import { render, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import type { CopyMessageMeta } from '@/utils/buildCopyText'
import { useMessageCopy } from './useMessageCopy'
import { useMessageCopyFormatter } from './useMessageCopyFormatter'

const messages = [
  { id: 'm1', from: 'Emma Wilson', time: '23:56', date: '2026-12-09', body: 'I left the draft agenda in the shared folder.' },
  { id: 'm2', from: 'Emma Wilson', time: '00:01', date: '2026-12-10', body: 'I added the budget review to the agenda.' },
] satisfies CopyMessageMeta[]

function copyAcrossRows({ virtualized, enabled }: { virtualized: boolean; enabled: boolean }) {
  const { container, getByText } = render(<>
    {messages.map(({ id, from, date, time, body }) => (
      <div key={id}>
        <div data-date-separator={date} />
        <div data-message-id={id} data-message-from="emma@fluux.chat">
          <div data-message-id={id} data-message-from={from} data-message-date={date} data-message-time={time} data-message-body={body}>{body}</div>
        </div>
      </div>
    ))}
  </>)
  if (virtualized) for (const separator of container.querySelectorAll('[data-date-separator]')) separator.remove()

  const containerRef = { current: container }
  renderHook(() => {
    useMessageCopyFormatter({
      containerRef,
      enabled,
      locale: 'de',
      messages: virtualized ? messages.slice(0, 1) : undefined,
      formatForCopy: virtualized ? (message: CopyMessageMeta) => message : undefined,
    })
    useMessageCopy(containerRef, enabled)
  })

  const firstText = getByText(messages[0].body).firstChild!
  const lastText = getByText(messages[1].body).firstChild!
  const selection = window.getSelection()!
  const range = document.createRange()
  range.setStart(firstText, 0)
  range.setEnd(lastText, messages[1].body.length)
  selection.removeAllRanges()
  selection.addRange(range)

  const clipboard = new Map<string, string>()
  const event = new Event('copy', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { setData: (type: string, value: string) => clipboard.set(type, value) } })
  firstText.parentElement!.dispatchEvent(event)
  selection.removeAllRanges()
  return { handled: event.defaultPrevented, text: clipboard.get('text/plain') }
}

it.each([
  { path: 'non-virtualized rows', virtualized: false },
  { path: 'a virtualized selection with a missing store endpoint and no mounted date separators', virtualized: true },
])('copies both visible date groups in the reader’s language with $path', ({ virtualized }) => {
  expect(copyAcrossRows({ virtualized, enabled: true })).toEqual({
    handled: true,
    text: [
      '— Mittwoch, 9. Dezember 2026 —',
      'Emma Wilson 23:56',
      'I left the draft agenda in the shared folder.',
      '',
      '— Donnerstag, 10. Dezember 2026 —',
      'Emma Wilson 00:01',
      'I added the budget review to the agenda.',
    ].join('\n'),
  })
})

it('leaves text selection in a static preview to the browser', () => {
  expect(copyAcrossRows({ virtualized: false, enabled: false })).toEqual({ handled: false, text: undefined })
})
