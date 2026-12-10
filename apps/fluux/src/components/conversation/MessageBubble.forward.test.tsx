import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { forwardQuoteText, forwardRequiresEncryption, type BaseMessage, type FileAttachment } from '@fluux/sdk'
import { MessageBubble, type MessageBubbleProps } from './MessageBubble'
import { composeForward } from '../../../../../packages/fluux-sdk/src/utils/forwardMessage'
import { ForwardMessageProvider } from './forwardMessageContext'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('date-fns', async importOriginal => ({ ...(await importOriginal<typeof import('date-fns')>()), format: vi.fn(() => '14:30') }))
vi.mock('../Avatar', () => ({ Avatar: () => <div data-testid="avatar" />, getConsistentTextColor: () => 'rgb(1,2,3)' }))
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (s: { densityMode: string }) => unknown) => selector({ densityMode: 'comfortable' }),
}))
// The preview's own source lookup is covered by RoomMessageLinkPreview.test; here it only reports whether it shows the source.
const preview = vi.hoisted(() => ({ report: undefined as undefined | ((shown: boolean) => void) }))
vi.mock('./RoomMessageLinkPreview', () => ({
  RoomMessageLinkPreview: ({ onSourceShown }: { onSourceShown?: (shown: boolean) => void }) => {
    preview.report = onSourceShown
    return <div data-testid="source-preview" />
  },
}))

// The picker itself is covered by ForwardMessageModal.test; here it only reports what the row asked to forward.
const modal = vi.hoisted(() => ({ props: undefined as undefined | { link?: string; source: BaseMessage; attachment?: FileAttachment } }))
// What the SDK would quote of the row handed to the dialog, and whether it may leave encryption. The
// name it is quoted under is written at send time (Chat.quote.test.ts).
const quotedText = () => modal.props && forwardQuoteText(modal.props.source, modal.props.attachment)
const isProtected = () => modal.props && forwardRequiresEncryption(modal.props.source)
vi.mock('../ForwardMessageModal', () => ({
  ForwardMessageModal: (props: NonNullable<typeof modal.props>) => { modal.props = props; return null },
}))

vi.mock('@/hooks/useNavigateToTarget', () => ({ useNavigateToTarget: () => ({ navigateToConversation: vi.fn() }) }))
vi.mock('./EncryptedPlaceholder', () => ({ EncryptedPlaceholder: () => <div /> }))

const link = 'xmpp:design@conference.fluux.chat?join;msg=1731490000123456'
const forward = composeForward('Please review', link, { author: 'Bob', text: 'Ship it' })

function bubble(message: Partial<BaseMessage> = {}): MessageBubbleProps {
  return {
    message: { stanzaId: undefined, originId: undefined, type: 'chat', id: 'fwd', from: 'alice@example.com',
      body: forward.body, references: forward.references, timestamp: new Date('2026-05-01T10:00:00Z'), isOutgoing: false, ...message } as MessageBubbleProps['message'],
    showAvatar: true, isLastOutgoing: false, senderName: 'Alice', senderColor: 'rgb(1,1,1)',
    avatarIdentifier: 'alice@example.com', myReactions: [], onReaction: vi.fn(), getReactorName: vi.fn(id => id),
    onReply: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn().mockResolvedValue(undefined), formatTime: () => '14:30', timeFormat: '24h',
  }
}

// Approved forward plan: the quote and link stay, labelled, until the source is readable.
describe('forwarded message quote and link', () => {
  it('keeps the quote and link visible and labelled while the source is not shown', () => {
    render(<MessageBubble {...bubble()} />)
    expect(screen.getByText(/Ship it/)).toBeTruthy()
    expect(screen.getByText('chat.forwardQuotedCopy')).toBeTruthy()
  })

  it('hides the quote and link, keeping the comment, once the source is shown, and restores them if it stops', () => {
    render(<MessageBubble {...bubble()} />)
    act(() => preview.report!(true))
    expect(screen.queryByText(/Ship it/)).toBeNull()
    expect(screen.queryByText('chat.forwardQuotedCopy')).toBeNull()
    expect(screen.getByText('Please review')).toBeTruthy()
    act(() => preview.report!(false))
    expect(screen.getByText(/Ship it/)).toBeTruthy()
  })

  it('renders no empty text row when the whole body was fallback', () => {
    const only = composeForward('', link, { author: 'Bob', text: 'Ship it' })
    const { container } = render(<MessageBubble {...bubble({ body: only.body, references: only.references })} />)
    act(() => preview.report!(true))
    expect(screen.queryByText(/Ship it/)).toBeNull()
    expect(container.querySelector('[data-forward-quoted-copy]')).toBeNull()
  })

  it('leaves an ordinary message with a pasted link untouched', () => {
    render(<MessageBubble {...bubble({ body: `see ${link}`, references: [{ type: 'data', uri: link, begin: 4, end: 4 + link.length }] })} />)
    expect(screen.queryByText('chat.forwardQuotedCopy')).toBeNull()
  })
})

// Piece 2 of the forward plan: a received structured copy is shown, labelled and attributed to the claimed author.
describe('standalone forwarded copy', () => {
  const forwarded = { author: 'Bob', text: 'Ship it\nTonight', timestamp: Date.UTC(2026, 4, 1, 9, 0) }

  it('shows the copy beside the forwarder\'s comment and no second preview of the same link', () => {
    const { container } = render(<MessageBubble {...bubble({ body: `Please review\n${link}`, references: undefined, forwarded })} />)
    expect(screen.getByText('Please review', { exact: false })).toBeTruthy()
    const copy = container.querySelector('[data-forwarded-copy]')!
    expect(copy.textContent).toContain('chat.forwardedFromLabel')
    expect(copy.textContent).toContain('Ship it')
    expect(copy.textContent).toContain('14:30')
    expect(screen.queryByTestId('source-preview')).toBeNull()
  })

  it('shows the text as plain text, never as markup', () => {
    const { container } = render(<MessageBubble {...bubble({ forwarded: { author: 'Bob', text: '<img src=x onerror=alert(1)>' }, references: undefined })} />)
    expect(container.querySelector('[data-forwarded-copy] img')).toBeNull()
    expect(container.querySelector('[data-forwarded-copy]')!.textContent).toContain('<img src=x')
  })

  // FLM-336 finding 8: a link inside the copy is clickable like one in an ordinary message, through the whole bubble.
  it('draws a link in the copy as a link, and following it or its menu does not open the original', () => {
    const { container } = render(<MessageBubble {...bubble({ forwarded: { author: 'Bob', text: 'Docs at https://example.org/docs' }, references: undefined })} />)
    const anchor = container.querySelector('[data-forwarded-copy] a')!
    expect(anchor.getAttribute('href')).toBe('https://example.org/docs')
    expect(anchor.getAttribute('target')).toBe('_blank')
    fireEvent.click(anchor)
    fireEvent.contextMenu(anchor)
    fireEvent.click(screen.getByText('chat.copyLink'))
    expect(screen.queryByText('chat.forwardedOriginNotFound')).toBeNull()
  })

  // Review: a deletion removes the copied text from view even while the resident row still holds it.
  it('hides the copy once the message is retracted', () => {
    const { container } = render(<MessageBubble {...bubble({ forwarded, references: undefined, isRetracted: true })} />)
    expect(container.querySelector('[data-forwarded-copy]')).toBeNull()
    expect(screen.queryByText(/Ship it/)).toBeNull()
  })
})

// FLM-153 piece 3: Forward is offered on a one-to-one message with readable content, not on unreadable ones.
describe('forward on a one-to-one message', () => {
  const renderDirect = (message: Partial<BaseMessage>) => {
    modal.props = undefined
    return render(<ForwardMessageProvider conversationId="alice@example.com">
      <MessageBubble {...bubble({ body: 'Ship it', references: undefined, ...message })} /></ForwardMessageProvider>)
  }

  // FLM-336 finding 5: the quote names the sender by address, never by the private contact-list name.
  it('offers Forward and passes the message and no link', () => {
    renderDirect({ from: 'alice@example.com/phone' })
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
    expect(modal.props?.link).toBeUndefined()
    expect(modal.props?.source).toMatchObject({ type: 'chat', id: 'fwd', from: 'alice@example.com/phone', timestamp: new Date('2026-05-01T10:00:00Z') })
    expect(quotedText()).toBe('Ship it')
  })

  it('passes a message you sent as your own', () => {
    renderDirect({ from: 'me@example.com/laptop', isOutgoing: true })
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
    expect(modal.props?.source).toMatchObject({ from: 'me@example.com/laptop', isOutgoing: true })
  })

  it('passes a room message under its occupant address, never the displayed contact-list name', () => {
    modal.props = undefined as typeof modal.props
    render(<ForwardMessageProvider conversationId="room@conference.example.com">
      <MessageBubble {...bubble({ type: 'groupchat', from: 'room@conference.example.com/Alicia', body: 'Ship it', references: undefined, stanzaId: '1731490000123456', roomJid: 'room@conference.example.com' } as Partial<BaseMessage>)} supportsMAM /></ForwardMessageProvider>)
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
    expect(modal.props?.source).toMatchObject({ type: 'groupchat', from: 'room@conference.example.com/Alicia' })
  })

  it('marks a message from an encrypted chat so it can only go into an encrypted chat', () => {
    renderDirect({ securityContext: { protocolId: 'openpgp', trust: 'verified' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
    expect(isProtected()).toBe(true)
  })

  // The captain's ruling: a message holding a copy forwards its comment and the copied text as one quote, with no nested copy.
  describe('message holding a structured copy', () => {
    const forwarded = { author: 'Carol', from: 'carol@example.org', text: 'Ship it\nTonight', timestamp: 1, fallback: { begin: 5, end: 5 + '> Carol wrote:\n> Ship it'.length, text: '> Carol wrote:\n> Ship it' } }
    it('forwards the displayed comment and the attributed copied text, without the hidden quote', () => {
      renderDirect({ body: 'Look\n> Carol wrote:\n> Ship it', forwarded })
      fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
      expect(quotedText()).toBe('Look\nCarol wrote:\nShip it\nTonight')
    })

    it('offers Forward on a copy-only message and forwards the attributed copied text', () => {
      renderDirect({ body: '', forwarded: { author: 'Carol', text: 'Ship it' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
      expect(quotedText()).toBe('Carol wrote:\nShip it')
    })

    it('keeps the protection flag of an encrypted copy-only message', () => {
      renderDirect({ body: '', forwarded: { author: 'Carol', text: 'Ship it' }, securityContext: { protocolId: 'openpgp', trust: 'verified' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
      expect(isProtected()).toBe(true)
    })
  })

  // FLM-336 finding 4: a photo or file goes along as the file, in a one-to-one chat as well as a room.
  describe('message with a photo or file', () => {
    const attachment = { url: 'https://upload.example/p.png', name: 'p.png', mediaType: 'image/png' }
    const open = () => fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])

    it('offers Forward on a file without a caption and quotes its name, so the sender is named', () => {
      renderDirect({ body: '', attachment })
      open()
      expect(modal.props?.attachment).toEqual(attachment)
      expect(quotedText()).toBe('p.png')
    })

    it('passes the caption as the quote beside the file', () => {
      renderDirect({ body: 'Look at this', attachment })
      open()
      expect(modal.props?.attachment).toEqual(attachment)
      expect(quotedText()).toBe('Look at this')
    })

    it('quotes the last part of the address when the file has no name', () => {
      renderDirect({ body: '', attachment: { url: 'https://upload.example/a/b.pdf?x=1' } })
      open()
      expect(quotedText()).toBe('b.pdf')
    })

    it('marks an encrypted file even without a caption', () => {
      renderDirect({ body: '', attachment, securityContext: { protocolId: 'openpgp', trust: 'verified' } })
      open()
      expect(isProtected()).toBe(true)
    })

    it.each([
      ['retracted', { isRetracted: true }],
      ['undecryptable', { encryptedPayload: '<encrypted/>' }],
      ['failed to send', { deliveryError: 'x' }],
      ['past decrypting', { contentAvailability: { state: 'failed', reason: 'unreadable' } }],
    ])('offers no Forward on a %s file', (_name, message) => {
      renderDirect({ body: '', attachment, ...message } as Partial<BaseMessage>)
      expect(screen.queryAllByRole('button', { name: 'chat.forwardMessageLink' })).toHaveLength(0)
    })
  })

  // docs/URL_SCHEMES.md: a room message that cannot be read is forwarded as its link only.
  it('hands the picker no file of a room message whose decryption failed for good', () => {
    modal.props = undefined as typeof modal.props
    const attachment = { url: 'https://upload.example/p.png', name: 'p.png', mediaType: 'image/png' }
    render(<ForwardMessageProvider conversationId="room@conference.example.com">
      <MessageBubble {...bubble({ type: 'groupchat', from: 'room@conference.example.com/Alicia', body: '', references: undefined, attachment, contentAvailability: { state: 'failed', reason: 'unreadable' }, stanzaId: '1731490000123456', roomJid: 'room@conference.example.com' } as Partial<BaseMessage>)} supportsMAM /></ForwardMessageProvider>)
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
    expect(modal.props?.link).toContain(';msg=1731490000123456')
    expect(modal.props?.attachment).toBeUndefined()
  })

  // A decryption can fail or succeed while the row is on screen.
  const attachment = { url: 'https://upload.example/p.png', name: 'p.png', mediaType: 'image/png' }
  const failed = { state: 'failed' as const, reason: 'unreadable' as const }
  it.each([
    ['takes the file back once a mounted room row turns unreadable', undefined, failed, undefined],
    ['hands over the file once a mounted room row becomes readable', failed, undefined, attachment],
  ])('%s', (_, before, after, expected) => {
    modal.props = undefined as typeof modal.props
    const props = bubble({ type: 'groupchat', from: 'room@conference.example.com/Alicia', body: '', references: undefined, attachment, contentAvailability: before, stanzaId: '1731490000123456', roomJid: 'room@conference.example.com' } as Partial<BaseMessage>)
    const row = (message: MessageBubbleProps['message']) => <ForwardMessageProvider conversationId="room@conference.example.com">
      <MessageBubble {...props} message={message} supportsMAM /></ForwardMessageProvider>
    const view = render(row(props.message))
    view.rerender(row({ ...props.message, contentAvailability: after }))
    fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
    expect(modal.props?.link).toContain(';msg=1731490000123456')
    expect(modal.props?.attachment).toEqual(expected)
  })

  it.each([
    ['retracted', { isRetracted: true }],
    ['undecryptable', { encryptedPayload: '<encrypted/>' }],
    ['failed to send', { deliveryError: 'x' }],
    ['without text', { body: '' }],
  ])('offers no Forward on a %s message', (_name, message) => {
    renderDirect(message as Partial<BaseMessage>)
    expect(screen.queryAllByRole('button', { name: 'chat.forwardMessageLink' })).toHaveLength(0)
  })

  // FLM-403: a forwarded file is drawn inside the forward quote, once, and its clicks do not open the original.
  describe('forwarded file inside the quote', () => {
    const attachment = { url: 'https://upload.example/p.png', name: 'p.png', mediaType: 'image/png' }
    const forwardedFile = { forwarded: { author: 'Bob', text: 'Look at this' }, references: undefined, attachment }

    it('draws the image inside the forwarded copy, and only once', () => {
      const { container } = render(<MessageBubble {...bubble(forwardedFile)} />)
      const card = container.querySelector('[data-forwarded-copy]')!
      expect(card.querySelectorAll('img')).toHaveLength(1)
      expect(container.querySelectorAll('img[src*="upload.example"]')).toHaveLength(1)
    })

    it('keeps the file outside the card when the message is not a forwarded copy', () => {
      const { container } = render(<MessageBubble {...bubble({ attachment, references: undefined })} />)
      expect(container.querySelector('[data-forwarded-copy]')).toBeNull()
      expect(container.querySelectorAll('img[src*="upload.example"]')).toHaveLength(1)
    })

    it('keeps the file visible when the copy is not drawn', () => {
      const { container } = render(<MessageBubble {...bubble({ ...forwardedFile, isRetracted: false, encryptedPayload: '<encrypted/>' })} />)
      expect(container.querySelector('[data-forwarded-copy]')).toBeNull()
      expect(container.querySelectorAll('img[src*="upload.example"]')).toHaveLength(1)
    })
  })
})
