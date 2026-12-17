import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MessageBody } from './MessageBody'
import { pickChromeSampleEl } from './useRowMetrics'

function renderBody(body: string, hasOtherContent = false) {
  const { container } = render(<MessageBody body={body} senderName="Alice" senderColor="#3456ab" hasOtherContent={hasOtherContent} />)
  return container
}

// Intent: FLM-1659 enlarges only a message consisting of one displayed emoji.
describe('single emoji messages', () => {
  it('enlarges one emoji including Unicode sequences and surrounding whitespace', () => {
    for (const body of ['😊', '👩🏽‍💻', '🇫🇷', '❤️', '1️⃣', '  🎉  ']) {
      const container = renderBody(body)
      expect(container.querySelector('[data-msg-large-emoji]')?.textContent, body).toBe(body)
    }
  })

  it('keeps ordinary text, symbols, and multiple emoji at ordinary size', () => {
    for (const body of ['Thanks 😊', '😊🎉', '😊 🎉', '1', '©', '❤︎', '😊‍🎉', '/me waves 👋']) {
      const container = renderBody(body)
      expect(container.querySelector('[data-msg-large-emoji]'), body).toBeNull()
    }
  })

  it('keeps an emoji caption at ordinary size when there is other message content', () => {
    const container = renderBody('📎', true)
    expect(container.querySelector('[data-msg-text]')).toHaveTextContent('📎')
    expect(container.querySelector('[data-msg-large-emoji]')).toBeNull()
  })

  it('does not sample the extra height of a large emoji as padding for ordinary rows', () => {
    const { container, getByText } = render(<>
      <div data-msg-chrome="cont"><div><MessageBody body="😊" senderName="Alice" senderColor="#3456ab" /></div></div>
      <div data-msg-chrome="cont"><div><MessageBody body="See you tomorrow" senderName="Alice" senderColor="#3456ab" /></div></div>
    </>)
    expect(pickChromeSampleEl(container, 'cont')).toBe(getByText('See you tomorrow').closest('[data-msg-chrome]'))
  })
})
