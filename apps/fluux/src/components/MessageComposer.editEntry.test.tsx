// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { MessageComposer, type EditInfo } from './MessageComposer'

// FLM-1441: edit entry must place the caret even if the textarea normalizes
// the edit body to the draft it already displays.
it('focuses the textarea at the end of a normalized edit body', () => {
  const body = 'Can we review the agenda?\nBring your notes.'
  const composer = (editingMessage: EditInfo | null) => (
    <>
      <button type="button">Message actions</button>
      <MessageComposer placeholder="Edit message" editingMessage={editingMessage} onSend={async () => false} />
    </>
  )
  const { rerender } = render(composer(null))
  const input = screen.getByPlaceholderText<HTMLTextAreaElement>('Edit message')
  fireEvent.change(input, { target: { value: body } })
  input.setSelectionRange(3, 3)
  screen.getByRole('button', { name: 'Message actions' }).focus()

  rerender(composer({ id: 'agenda-message', body: body.replace('\n', '\r\n') }))

  expect(input).toHaveValue(body)
  expect(input).toHaveFocus()
  expect([input.selectionStart, input.selectionEnd]).toEqual([body.length, body.length])
})
