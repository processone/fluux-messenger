// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import { FlatMessageList as MessageList } from './MessageList.flat-test-utils'
import { createTestMessages } from './MessageList.test-utils'
import { scrollStateManager } from '@/utils/scrollStateManager'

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

function Bubble({ id }: { id: string }) {
  if (id === 'msg-2') throw new Error('malformed message')
  return <p>{id}</p>
}

describe('MessageList row isolation', () => {
  beforeEach(() => {
    scrollStateManager.reset()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('replaces a row that fails to render and keeps its neighbours', () => {
    const { container, getByText } = render(
      <MessageList
        messages={createTestMessages(5)}
        conversationId="row-error-conv"
        renderMessage={(m) => <Bubble id={m.id} />}
        staticMode
      />,
    )

    expect(getByText('msg-1')).toBeInTheDocument()
    expect(getByText('msg-3')).toBeInTheDocument()
    const broken = container.querySelector('[data-message-id="msg-2"]')
    expect(broken?.querySelector('[data-testid="message-render-error"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-testid="message-render-error"]')).toHaveLength(1)
  })

  it('updates the previous last row when a message extends its group and renderMessage is unchanged', () => {
    const messages = createTestMessages(3)
    const renderMessage = (m: { id: string }, index: number, group: unknown[]) =>
      <p data-testid={m.id}>{index === group.length - 1 ? 'end' : 'middle'}</p>
    const view = render(
      <MessageList messages={messages.slice(0, 2)} conversationId="row-end-conv" renderMessage={renderMessage} staticMode />,
    )
    expect(view.getByTestId(messages[1].id).textContent).toBe('end')
    view.rerender(
      <MessageList messages={messages} conversationId="row-end-conv" renderMessage={renderMessage} staticMode />,
    )
    expect(view.getByTestId(messages[1].id).textContent).toBe('middle')
    expect(view.getByTestId(messages[2].id).textContent).toBe('end')
  })

  // FLM-6 finding: the virtualizer renders the list several times per arrival with unchanged rows.
  it('does not re-render rows when the list re-renders with the same renderMessage', () => {
    const messages = createTestMessages(5)
    const renderMessage = vi.fn((m: { id: string }) => <p>{m.id}</p>)
    const view = render(
      <MessageList messages={messages} conversationId="row-memo-conv" renderMessage={renderMessage} staticMode />,
    )
    const afterMount = renderMessage.mock.calls.length
    expect(afterMount).toBeGreaterThanOrEqual(5)

    view.rerender(
      <MessageList messages={messages} conversationId="row-memo-conv" renderMessage={renderMessage} staticMode />,
    )
    expect(renderMessage.mock.calls.length).toBe(afterMount)

    view.rerender(
      <MessageList messages={messages} conversationId="row-memo-conv" renderMessage={(m) => renderMessage(m)} staticMode />,
    )
    expect(renderMessage.mock.calls.length).toBe(afterMount + 5)
  })
})
