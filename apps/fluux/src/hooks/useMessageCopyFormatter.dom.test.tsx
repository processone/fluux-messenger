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

function copyAcrossRows({
  virtualized,
  enabled,
  rendered = messages,
  store = messages.slice(0, 1),
}: { virtualized: boolean; enabled: boolean; rendered?: CopyMessageMeta[]; store?: CopyMessageMeta[] }) {
  const { container, getByText } = render(<>
    {rendered.map(({ id, from, date, time, body }) => (
      <div key={`${id}:${date}`}>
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
      messages: virtualized ? store : undefined,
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

const expectedCopy = {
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
}

it('takes each date from its bubble when its virtualized endpoint cannot be found in the store', () => {
  expect(copyAcrossRows({ virtualized: true, enabled: true })).toEqual(expectedCopy)
})

it('preserves both copied bubbles when non-virtualized rows reuse a client ID', () => {
  const rendered = [messages[0], { ...messages[1], id: messages[0].id }]
  expect(copyAcrossRows({ virtualized: false, enabled: true, rendered })).toEqual(expectedCopy)
})

it('does not pull an unselected message into a transcript when a virtualized endpoint ID is ambiguous', () => {
  const unselected = { ...messages[0], time: '22:40', body: 'I booked the smaller meeting room.' }
  expect(copyAcrossRows({ virtualized: true, enabled: true, store: [unselected, ...messages] })).toEqual(expectedCopy)
})

it('leaves text selection in a static preview to the browser', () => {
  expect(copyAcrossRows({ virtualized: false, enabled: false })).toEqual({ handled: false, text: undefined })
})
