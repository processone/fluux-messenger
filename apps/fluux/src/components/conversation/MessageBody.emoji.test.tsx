import { render, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { buildRoomMessageLink, XMPPProvider, type Message } from '@fluux/sdk'
import { MessageBody } from './MessageBody'
import { MessageBubble } from './MessageBubble'
import { estimateRowHeight, type RowEstimatorContext } from './rowHeightEstimator'
import { pickChromeSampleEl } from './useRowMetrics'

vi.unmock('@fluux/sdk/react')

const sample: Message = {
  type: 'chat', id: 'alice-1', conversationId: 'alice@example.org', from: 'alice@example.org/phone',
  body: '😊', stanzaId: undefined, originId: undefined, timestamp: new Date('2026-05-01T10:00:00Z'), isOutgoing: false,
}

function bubble(message: Message) {
  return <MessageBubble message={message} senderName="Alice" senderColor="#3456ab" avatarIdentifier={message.conversationId}
    showAvatar={false} isLastOutgoing={false} myReactions={[]} onReaction={() => {}} getReactorName={id => id}
    onReply={() => {}} onEdit={() => {}} onDelete={async () => {}} formatTime={() => '10:00'} timeFormat="24h" />
}

describe('single emoji messages', () => {
  it('enlarges one emoji including newer and multi-code-point emoji', () => {
    for (const body of ['🫩', '⌚', '😊', '👩🏽‍💻', '🇫🇷', '❤️', '1️⃣', '1⃣', '  🎉  ']) {
      const { container, unmount } = render(bubble({ ...sample, body }))
      const emoji = container.querySelector<HTMLElement>('[data-msg-large-emoji]')
      expect(emoji?.textContent, body).toBe(body)
      expect(emoji?.style.fontSize, body).toBe('2em')
      unmount()
    }
  })

  it('keeps ordinary text, symbols, and multiple emoji at ordinary size', () => {
    for (const body of ['Thanks 😊', '😊🎉', '😊 🎉', '1', '©', '❤︎', '🏽', '🇫', '😊‍🎉', '/me waves 👋']) {
      const { container, unmount } = render(bubble({ ...sample, body }))
      expect(container.querySelector('[data-msg-large-emoji]'), body).toBeNull()
      unmount()
    }
  })

  it('enlarges a standalone emoji but not the same emoji caption on a file', () => {
    const caption = { ...sample, id: 'alice-2', body: '📎', attachment: {
      url: 'https://upload.example.org/release-notes.pdf', name: 'release-notes.pdf', mediaType: 'application/pdf',
    } }
    const standalone = { ...sample, body: '📎' }
    const { getByRole } = render(<>
      <section aria-label="Standalone message">{bubble(standalone)}</section>
      <section aria-label="File message">{bubble(caption)}</section>
    </>)
    const file = within(getByRole('region', { name: 'File message' }))
    const plain = within(getByRole('region', { name: 'Standalone message' }))
    expect(file.getByText('release-notes.pdf')).toBeInTheDocument()
    expect(plain.getByText('📎')).toHaveAttribute('data-msg-large-emoji')
    expect(file.getByText('📎')).not.toHaveAttribute('data-msg-large-emoji')
  })

  it('keeps an emoji caption small when a room preview comes from a data reference rather than the body', () => {
    const uri = buildRoomMessageLink('team@conference.example.org', '1731490000123456')
    const { getByText, getByRole } = render(<XMPPProvider>{bubble({ ...sample, references: [{ type: 'data', uri }] })}</XMPPProvider>)
    expect(getByRole('link', { name: /Join the room to see it/ })).toHaveAttribute('href', uri)
    expect(getByText('😊')).not.toHaveAttribute('data-msg-large-emoji')
  })

  it('does not sample the extra height of a large emoji as padding for ordinary rows', () => {
    const { container, getByText } = render(<>
      <div data-msg-chrome="cont"><div><MessageBody body="😊" largeEmoji senderName="Alice" senderColor="#3456ab" /></div></div>
      <div data-msg-chrome="cont"><div><MessageBody body="See you tomorrow" senderName="Alice" senderColor="#3456ab" /></div></div>
    </>)
    expect(pickChromeSampleEl(container, 'cont')).toBe(getByText('See you tomorrow').closest('[data-msg-chrome]'))
  })

  it.each([['😊', 50], ['\n\n😊', 138], ['\r\n\r\n😊', 138]])('reserves the enlarged line height for %j before the row mounts', (body, expected) => {
    const context: RowEstimatorContext = {
      fontSpec: { fontFamily: 'Inter, sans-serif', fontSizePx: 16, fontWeight: 400, fontStyle: 'normal', lineHeightPx: 22, letterSpacingPx: 0, whiteSpace: 'pre-wrap' },
      contentWidthPx: 560, lineBoxPx: 22,
      chrome: { header: 40, continuation: 6, reactionsRow: 28, newMarker: 48, date: 48, loadEarlierHeader: 52, footer: 40 },
    }
    expect(estimateRowHeight({
      kind: 'message', key: sample.id, message: { ...sample, body }, showAvatar: false, isFirstNew: false, indexInGroup: 1, groupMessages: [],
    }, context)).toBe(expected)
  })
})
