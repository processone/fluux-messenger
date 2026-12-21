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
  endAtTextStart,
  writer = 'both',
  continuation,
}: {
  virtualized: boolean
  enabled: boolean
  rendered?: CopyMessageMeta[]
  store?: CopyMessageMeta[]
  endAtTextStart?: string
  writer?: 'sender-grouped' | 'dated' | 'both'
  continuation?: 'reply' | 'hovered'
}) {
  const { container, getByText } = render(<>
    {rendered.map(({ id, from, date, time, body }, index) => {
      const rowContinuation = index === 1 ? continuation : undefined
      return (
        <div key={`${id}:${date}`}>
          <div data-date-separator={date} />
          <div data-message-id={id} data-message-from="emma@fluux.chat">
            <div data-message-id={id} data-message-from={from} data-message-date={date} data-message-time={time} data-message-body={body}>
              <div data-msg-avatar-column>
                {rowContinuation ? (
                  <span style={{ opacity: rowContinuation === 'hovered' ? 1 : 0 }}>{time}</span>
                ) : <div style={{ userSelect: 'none' }}><span>{from[0].toUpperCase()}</span></div>}
              </div>
              <div data-msg-column>
                {!rowContinuation && <div data-msg-sender><span>{from}</span><span>{time}</span></div>}
                {rowContinuation === 'reply' && (
                  <button type="button" style={{ userSelect: 'none' }}><span>{rendered[0].body}</span></button>
                )}
                <div data-message-text>{body}</div>
              </div>
            </div>
          </div>
        </div>
      )
    })}
  </>)
  if (virtualized) for (const separator of container.querySelectorAll('[data-date-separator]')) separator.remove()

  const containerRef = { current: container }
  renderHook(() => {
    useMessageCopyFormatter({
      containerRef,
      enabled: enabled && writer !== 'sender-grouped',
      locale: 'de',
      messages: virtualized ? store : undefined,
      formatForCopy: virtualized ? (message: CopyMessageMeta) => message : undefined,
    })
    useMessageCopy(containerRef, enabled && writer !== 'dated')
  })

  const bodies = container.querySelectorAll('[data-message-text]')
  const firstText = bodies[0].firstChild!
  const lastText = bodies[1].firstChild!
  const selection = window.getSelection()!
  const range = document.createRange()
  range.setStart(firstText, 0)
  if (endAtTextStart) {
    range.setEnd(getByText(endAtTextStart).firstChild!, 0)
  } else {
    range.setEnd(lastText, rendered[1].body.length)
  }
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

// FLM-2028: WebKit can end a drag before the next sender’s first character.
const reactionMessage = {
  ...messages[0],
  body: 'The reaction picker stops scrolling before it reaches the last emoji.',
}
const reply = { ...messages[1], from: 'you', body: 'I will take a look.' }

it.each([
  ['sender-grouped', false],
  ['dated', false],
  ['dated', true],
] as const)('leaves the offset-zero copy to the browser (%s writer, virtualized=%s)', (writer, virtualized) => {
  const rendered = [reactionMessage, reply]
  expect(copyAcrossRows({
    virtualized, enabled: true, rendered, store: rendered, writer, endAtTextStart: reply.from,
  })).toEqual({ handled: false, text: undefined })
})

it('formats two selected messages but omits the untouched third row from the store span', () => {
  const untouched = { ...reply, id: 'm3' }
  const rendered = [...messages, untouched]
  expect(copyAcrossRows({ virtualized: true, enabled: true, rendered, store: rendered, endAtTextStart: untouched.from })).toEqual(expectedCopy)
})

it('keeps the transcript when offset zero in the second body still selects its sender and time', () => {
  expect(copyAcrossRows({ virtualized: true, enabled: true, store: messages, endAtTextStart: messages[1].body })).toEqual(expectedCopy)
})

// A continuation has no sender header. Only its revealed gutter time counts, not its reply quote.
it('leaves copy to the browser for a continuation with a hidden time and non-selectable quote', () => {
  const answer = { ...reply, from: reactionMessage.from, date: reactionMessage.date, time: '23:57' }
  const rendered = [reactionMessage, answer]
  expect(copyAcrossRows({
    virtualized: true, enabled: true, rendered, store: rendered, continuation: 'reply', endAtTextStart: answer.body,
  })).toEqual({ handled: false, text: undefined })
})

it('keeps the transcript when the continuation contributes a selectable gutter time', () => {
  const continuation = { ...messages[1], date: messages[0].date, time: '23:57' }
  const rendered = [messages[0], continuation]
  expect(copyAcrossRows({
    virtualized: true, enabled: true, rendered, store: rendered, continuation: 'hovered', endAtTextStart: continuation.body,
  })).toEqual({ handled: true, text: expect.stringContaining(continuation.body) })
})
