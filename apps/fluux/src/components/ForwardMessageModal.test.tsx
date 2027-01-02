import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ForwardMessageModal } from './ForwardMessageModal'
import { sendsSettled } from '@/utils/pendingSends'
import { formatShortcutKey } from '@/hooks/useKeyboardShortcuts'
import { setPlatformForTesting } from '@/platform'
import { useContactSecurityRequestStore } from '@/stores/contactSecurityRequestStore'
import { setRoomOmemo } from '@/e2ee/roomOmemoPolicy'
import { ForwardMessageProvider, useForwardMessage } from './conversation/forwardMessageContext'
import type { Message, QuotedMessage } from '@fluux/sdk'

const fixture = vi.hoisted(() => ({
  forward: vi.fn(),
  cached: vi.fn(),
  rooms: new Map(), conversations: new Map(), messages: new Map(),
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@fluux/sdk', async () => ({
  E2EEEncryptionRequiredError: (await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')).E2EEEncryptionRequiredError,
  E2EEPluginError: (await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')).E2EEPluginError,
  isE2EEPluginError: (await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')).isE2EEPluginError,
  // The shared picker filters with the SDK's own name/address matcher.
  matchNameOrJid: (await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')).matchNameOrJid,
  useRoster: () => ({ contacts: [{ jid: 'emma@fluux.chat', name: 'Emma' }, { jid: 'james@fluux.chat', name: 'James' }] }),
  forwardQuoteText: (await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')).forwardQuoteText,
  forwardRequiresEncryption: (await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')).forwardRequiresEncryption,
  // The dialog's whole send; the stanza it becomes is the SDK's (Chat.quote.test.ts, quoteWire.test.tsx).
  useXMPPContext: () => ({ client: { messages: { forwardMessage: fixture.forward } } }),
  roomStore: { getState: () => ({ rooms: fixture.rooms }) },
  getStorageScopeJid: () => 'you@fluux.chat',
  chatStore: { getState: () => ({ conversations: fixture.conversations, messages: fixture.messages, loadMessagesFromCache: fixture.cached }) },
}))
vi.mock('@fluux/sdk/react', () => ({
  useChatStore: (selector: (state: unknown) => unknown) => selector({ conversations: fixture.conversations }),
  useRoomStore: (selector: (state: unknown) => unknown) => selector({ rooms: fixture.rooms }),
  useConnectionStore: (selector: (state: unknown) => unknown) => selector({ status: 'online' }),
}))
// Keep the real ModalShell/ModalOverlay and the real ContactSelector: pending-dismissal
// regressions occur in the exit transition and focus handling, and the picker is the
// destination control under test.

// The room-link forwarding specification owns these transitions: one destination, optional
// comment, no source copy; pending/failure/cancel must not produce extra sends.
// Identities follow the existing demo contact and room fixtures.
const link = 'xmpp:design@conference.fluux.chat?join;msg=1731490000123456'
const roomJid = 'design@conference.fluux.chat'
const row = { stanzaId: undefined, originId: undefined, timestamp: new Date(1731490000000), isOutgoing: false }
const fromBobInRoom = (body: string): Extract<QuotedMessage, { type: 'groupchat' }> => ({ ...row, type: 'groupchat', roomJid, nick: 'Bob', occupantId: undefined, isPrivate: false, id: 'g1', from: `${roomJid}/Bob`, body })
const fromBob = (body: string): Message => ({ ...row, type: 'chat', conversationId: 'bob@example.org', id: 'c1', from: 'bob@example.org', body })
const encrypted = (message: QuotedMessage): QuotedMessage => ({ ...message, securityContext: { protocolId: 'openpgp', trust: 'verified' } })
// A source that cannot be read is forwarded as its link alone.
const unreadable: QuotedMessage = { ...fromBobInRoom(''), encryptedPayload: '<encrypted/>' }
/** What the dialog hands the SDK; the link, comment and file are absent unless the case has them. */
const sent = (options: { comment?: string; link?: string; attachment?: object } = {}) =>
  ({ comment: '', link: undefined, attachment: undefined, ...options })
const dan = { id: 'dan@example.org', name: 'Dan', type: 'chat', lastMessage: { timestamp: new Date() } }
const picker = () => screen.getByLabelText('chat.forwardDestination')
const suggestions = () => screen.queryByTestId('contact-suggestions')?.querySelectorAll('[role="button"]') ?? []
/** Type into the destination picker and pick the highlighted entry with Enter. */
const choose = (query: string) => {
  fireEvent.focus(picker())
  fireEvent.change(picker(), { target: { value: query } })
  fireEvent.keyDown(picker(), { key: 'Enter' })
}
const send = () => fireEvent.click(screen.getByRole('button', { name: 'chat.forwardSend' }))
function SourceRow() {
  const open = useForwardMessage()
  return <button type="button" onClick={() => open?.({ source: unreadable, link })}>Forward source row</button>
}

beforeEach(() => {
  vi.clearAllMocks()
  fixture.forward.mockReset().mockResolvedValue('sent-message')
  fixture.rooms = new Map([[roomJid, { jid: roomJid, name: 'Design', joined: true }]])
  fixture.conversations = new Map()
  fixture.messages = new Map()
  fixture.cached.mockReset().mockResolvedValue([])
})

describe('ForwardMessageModal', () => {
  it('asks before forwarding unencrypted into a closed chat whose cached messages use OMEMO', async () => {
    fixture.conversations = new Map([[dan.id, dan]])
    // Only a message that just arrived is in memory; the OMEMO history is in the cache.
    fixture.messages = new Map([[dan.id, [fromBob('Hi')]]])
    fixture.cached.mockResolvedValue([{ ...fromBob(''), unsupportedEncryption: { namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' } }])
    render(<ForwardMessageModal source={fromBob('Lunch?')} onClose={vi.fn()} />)
    choose('dan')
    send()
    const accept = await screen.findByRole('button', { name: 'chat.encryption.omemoPlaintext.send' })
    expect(fixture.cached).toHaveBeenCalledWith(dan.id, expect.objectContaining({ peek: true }))
    expect(fixture.forward).not.toHaveBeenCalled()
    fireEvent.click(accept)
    await waitFor(() => expect(fixture.forward).toHaveBeenCalledOnce())
  })

  it('narrows the picker as you type, picks with Enter and sends one link with the comment', async () => {
    const onClose = vi.fn()
    render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeDisabled()
    expect(picker()).toHaveFocus()
    expect(Array.from(suggestions(), row => row.textContent)).toEqual([
      expect.stringContaining('Emma'), expect.stringContaining('James'), expect.stringContaining('Design'),
    ])
    fireEvent.change(picker(), { target: { value: 'em' } })
    expect(Array.from(suggestions(), row => row.textContent)).toEqual([expect.stringContaining('Emma')])
    fireEvent.keyDown(picker(), { key: 'Enter' })
    expect(screen.getByLabelText('chat.forwardComment')).toHaveFocus()
    expect(picker()).toHaveValue('')
    expect(screen.getByText('Emma')).toBeInTheDocument()
    // The field under the chosen chip must not still ask for a choice.
    expect(picker()).toHaveAttribute('placeholder', '')
    fireEvent.change(screen.getByLabelText('chat.forwardComment'), { target: { value: 'Please review' } })
    send()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fixture.forward).toHaveBeenCalledExactlyOnceWith('emma@fluux.chat', unreadable, sent({ comment: 'Please review', link }))
  })

  // Requested keys: Enter sends and Shift-Enter adds a line, as in the chat composer; Cmd-Enter
  // (Ctrl-Enter off Mac) still sends, and the Send button shows the key that sends.
  it.each([['Enter', {}], ['Cmd-Enter', { metaKey: true }], ['Ctrl-Enter', { ctrlKey: true }]])('sends once with %s from the comment, never with Shift-Enter, a held key, mid-composition or without a destination', async (_, modifier) => {
    const onClose = vi.fn()
    render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    const comment = screen.getByLabelText('chat.forwardComment')
    fireEvent.keyDown(comment, { key: 'Enter', ...modifier })
    choose('em')
    fireEvent.change(comment, { target: { value: 'Please review' } })
    expect(fireEvent.keyDown(comment, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(comment, { key: 'Enter', isComposing: true })).toBe(true)
    // The auto-repeat of the Enter that picked the destination lands here: no send, no stray line.
    expect(fireEvent.keyDown(comment, { key: 'Enter', repeat: true, ...modifier })).toBe(false)
    expect(fixture.forward).not.toHaveBeenCalled()
    const button = screen.getByRole('button', { name: 'chat.forwardSend' })
    expect(button).toHaveTextContent(formatShortcutKey({ key: 'Enter' }))
    expect(button).toHaveAttribute('aria-keyshortcuts', 'Enter')
    fireEvent.keyDown(comment, { key: 'Enter', ...modifier })
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fixture.forward).toHaveBeenCalledExactlyOnceWith('emma@fluux.chat', unreadable, sent({ comment: 'Please review', link }))
  })

  // As in the chat composer, Enter adds a line on a phone; Cmd-Enter still sends, as the button shows.
  it('adds a line with Enter on a phone-width layout and sends with Cmd-Enter', async () => {
    const restorePlatform = setPlatformForTesting({ shell: 'web' })
    const width = window.innerWidth
    window.innerWidth = 390
    try {
      const onClose = vi.fn()
      render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
      const comment = screen.getByLabelText('chat.forwardComment')
      choose('em')
      fireEvent.change(comment, { target: { value: 'Please review' } })
      expect(fireEvent.keyDown(comment, { key: 'Enter' })).toBe(true)
      expect(fixture.forward).not.toHaveBeenCalled()
      const button = screen.getByRole('button', { name: 'chat.forwardSend' })
      expect(button).toHaveTextContent(formatShortcutKey({ key: 'Enter', modifiers: ['meta'] }))
      expect(button).toHaveAttribute('aria-keyshortcuts', 'Meta+Enter Control+Enter')
      fireEvent.keyDown(comment, { key: 'Enter', metaKey: true })
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(fixture.forward).toHaveBeenCalledOnce()
    } finally {
      restorePlatform()
      window.innerWidth = width
    }
  })

  it('hands the SDK the quoted source, the comment and the link', async () => {
    const onClose = vi.fn()
    const source = fromBobInRoom('Ship it\nTonight')
    render(<ForwardMessageModal link={link} source={source} onClose={onClose} />)
    fireEvent.change(picker(), { target: { value: 'em' } })
    fireEvent.keyDown(picker(), { key: 'Enter' })
    fireEvent.change(screen.getByLabelText('chat.forwardComment'), { target: { value: 'Please review' } })
    send()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fixture.forward).toHaveBeenCalledExactlyOnceWith('emma@fluux.chat', source, sent({ comment: 'Please review', link }))
  })

  describe('a room source', () => {
    const forwardTo = async (query: string, source: QuotedMessage = fromBobInRoom('Ship it')) => {
      render(<ForwardMessageModal link={link} source={source} onClose={vi.fn()} />)
      fireEvent.change(picker(), { target: { value: query } })
      fireEvent.keyDown(picker(), { key: 'Enter' })
      send()
      await waitFor(() => expect(fixture.forward).toHaveBeenCalledOnce())
    }

    it.each([['a chat', 'em', 'emma@fluux.chat'], ['a room', 'design', roomJid]])('goes to %s with its link', async (_, query, jid) => {
      await forwardTo(query)
      expect(fixture.forward).toHaveBeenCalledExactlyOnceWith(jid, fromBobInRoom('Ship it'), sent({ link }))
    })

    it('is offered when the source cannot be read', async () => {
      await forwardTo('em', unreadable)
      expect(fixture.forward).toHaveBeenCalledExactlyOnceWith('emma@fluux.chat', unreadable, sent({ link }))
    })
  })

  // FLM-153 piece 3: a one-to-one message has no link; its content is forwarded, protected if it was.
  describe('one-to-one source', () => {
    const direct = fromBob('Ship it')
    const pickAndSend = (query: string) => {
      fireEvent.change(picker(), { target: { value: query } })
      fireEvent.keyDown(picker(), { key: 'Enter' })
      send()
    }

    it.each([['a chat', 'em', 'emma@fluux.chat'], ['a room', 'design', roomJid]])('goes to %s with no link', async (_, query, jid) => {
      render(<ForwardMessageModal source={direct} onClose={vi.fn()} />)
      expect(screen.getByText('chat.forwardQuoteOnly')).toBeInTheDocument()
      pickAndSend(query)
      await waitFor(() => expect(fixture.forward).toHaveBeenCalledExactlyOnceWith(jid, direct, sent()))
    })

    it('marks an encrypted source and offers no room', async () => {
      render(<ForwardMessageModal source={encrypted(direct)} onClose={vi.fn()} />)
      expect(screen.getByText('chat.forwardEncryptedOnly')).toBeInTheDocument()
      fireEvent.focus(picker())
      expect(Array.from(suggestions(), row => row.textContent).join()).not.toContain('Design')
      pickAndSend('em')
      await waitFor(() => expect(fixture.forward).toHaveBeenCalledExactlyOnceWith('emma@fluux.chat', encrypted(direct), sent()))
    })

    // FLM-336 finding 4: the file itself goes along, never only its link or caption.
    describe('with a photo or file', () => {
      const attachment = { url: 'https://upload.example/p.png', name: 'p.png', mediaType: 'image/png', size: 10 }

      it.each([
        ['a file without a caption to a chat', 'em', 'emma@fluux.chat', fromBob('')],
        ['a file with its caption to a chat', 'em', 'emma@fluux.chat', direct],
        ['a room file to a room', 'design', roomJid, fromBobInRoom('')],
      ])('sends %s', async (_, query, jid, source) => {
        render(<ForwardMessageModal attachment={attachment} source={source} onClose={vi.fn()} />)
        pickAndSend(query)
        await waitFor(() => expect(fixture.forward).toHaveBeenCalledExactlyOnceWith(jid, source, sent({ attachment })))
      })

      it('keeps a file from an encrypted chat out of rooms', async () => {
        const source = encrypted(fromBob(''))
        render(<ForwardMessageModal attachment={attachment} source={source} onClose={vi.fn()} />)
        fireEvent.focus(picker())
        expect(Array.from(suggestions(), row => row.textContent).join()).not.toContain('Design')
        pickAndSend('em')
        await waitFor(() => expect(fixture.forward).toHaveBeenCalledExactlyOnceWith('emma@fluux.chat', source, sent({ attachment })))
      })
    })

    // A contact whose every key waits for a decision refuses the send; the dialog stays encrypted-only
    // (one send attempt, never plain text) and offers Review keys for that contact.
    it('offers Review keys for the contact when every key waits for a decision', async () => {
      const { E2EEPluginError } = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
      fixture.forward.mockRejectedValue(new E2EEPluginError('permanent', 'peer-keys-awaiting-decision', 'waiting'))
      useContactSecurityRequestStore.getState().clearContactSecurityRequest()
      const onClose = vi.fn()
      render(<ForwardMessageModal source={direct} onClose={onClose} />)
      pickAndSend('em')
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('contacts.encryption.needsDecisionDescription'))
      expect(fixture.forward).toHaveBeenCalledOnce()
      fireEvent.click(screen.getByRole('button', { name: 'chat.encryption.heldKeys.review' }))
      expect(useContactSecurityRequestStore.getState().jid).toBe('emma@fluux.chat')
      expect(onClose).toHaveBeenCalledOnce()
    })

    it('offers no Review keys for another refusal', async () => {
      const { E2EEPluginError } = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
      fixture.forward.mockRejectedValue(new E2EEPluginError('permanent', 'peer-keys-trust-pending', 'pending'))
      render(<ForwardMessageModal source={direct} onClose={vi.fn()} />)
      pickAndSend('em')
      expect(await screen.findByRole('alert')).toHaveTextContent('chat.encryption.sendBlockedTrustPending')
      expect(screen.queryByRole('button', { name: 'chat.encryption.heldKeys.review' })).toBeNull()
    })

    it('shows the encryption refusal and keeps the dialog when the destination cannot be encrypted', async () => {
      const { E2EEEncryptionRequiredError } = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
      fixture.forward.mockRejectedValue(new E2EEEncryptionRequiredError({ kind: 'direct', peer: 'emma@fluux.chat' }))
      const onClose = vi.fn()
      render(<ForwardMessageModal source={encrypted(direct)} onClose={onClose} />)
      pickAndSend('em')
      expect(await screen.findByRole('alert')).toHaveTextContent('chat.encryption.sendBlockedEncryptionRequired')
      expect(onClose).not.toHaveBeenCalled()
    })
  })

  it('keeps the highlighted recipient when a message from them arrives before Enter', async () => {
    const onClose = vi.fn()
    const { rerender } = render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    fireEvent.change(picker(), { target: { value: 'm' } })
    expect(Array.from(suggestions(), row => row.textContent)).toEqual([
      expect.stringContaining('Emma'), expect.stringContaining('James'),
    ])
    fireEvent.keyDown(picker(), { key: 'ArrowDown' })
    // James writes while the list is open; Forward re-renders from its conversations subscription.
    fixture.conversations = new Map([['james@fluux.chat', {
      id: 'james@fluux.chat', name: 'James', type: 'chat', lastMessage: { timestamp: new Date() },
    }]])
    rerender(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    fireEvent.keyDown(picker(), { key: 'Enter' })
    send()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fixture.forward).toHaveBeenCalledExactlyOnceWith('james@fluux.chat', unreadable, sent({ link }))
  })

  it('keeps the highlighted destination when a new chat joins the list before Enter', async () => {
    const onClose = vi.fn()
    const { rerender } = render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    fireEvent.change(picker(), { target: { value: 'd' } })
    expect(Array.from(suggestions(), row => row.textContent)).toEqual([expect.stringContaining('Design')])
    // A first message from someone outside the roster creates a chat sorted ahead of Design.
    fixture.conversations = new Map([[dan.id, dan]])
    rerender(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    expect(Array.from(suggestions(), row => row.textContent)).toEqual([
      expect.stringContaining('Dan'), expect.stringContaining('Design'),
    ])
    fireEvent.keyDown(picker(), { key: 'Enter' })
    send()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fixture.forward).toHaveBeenCalledExactlyOnceWith(roomJid, unreadable, sent({ link }))
  })

  it('asks for a fresh choice when the highlighted destination leaves the list', () => {
    const diego = { id: 'diego@example.org', name: 'Diego', type: 'chat' }
    fixture.conversations = new Map([[diego.id, diego]])
    const props = { link, source: unreadable, onClose: vi.fn() }
    const { rerender } = render(<ForwardMessageModal {...props} />)
    fireEvent.change(picker(), { target: { value: 'd' } })
    expect(Array.from(suggestions(), row => row.textContent)).toEqual([
      expect.stringContaining('Design'), expect.stringContaining('Diego'),
    ])
    // The highlighted room is left; Diego moves up to where Design was.
    fixture.rooms = new Map([[roomJid, { jid: roomJid, name: 'Design', joined: false }]])
    rerender(<ForwardMessageModal {...props} />)
    expect(Array.from(suggestions(), row => row.textContent)).toEqual([expect.stringContaining('Diego')])
    fireEvent.keyDown(picker(), { key: 'Enter' })
    expect(within(screen.getByRole('dialog')).queryByText('Diego')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeDisabled()
    fireEvent.keyDown(picker(), { key: 'ArrowDown' })
    fireEvent.keyDown(picker(), { key: 'Enter' })
    expect(within(screen.getByRole('dialog')).getByText('Diego')).toBeInTheDocument()
  })

  it('replaces an earlier pick and sends a link without a comment to a joined room', async () => {
    const onClose = vi.fn()
    render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    choose('emma')
    choose('des')
    // The chosen destination shows inside the dialog; the suggestion list is portalled outside it.
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.queryByText('Emma')).not.toBeInTheDocument()
    expect(dialog.getByText('Design')).toBeInTheDocument()
    send()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fixture.forward).toHaveBeenCalledExactlyOnceWith(roomJid, unreadable, sent({ link }))
  })

  // Review of the forward refusal: a forward carries a reference to its source, which a room with
  // OMEMO turned on refuses; the dialog says so rather than blaming missing encryption.
  describe('a room with OMEMO turned on', () => {
    let restorePlatform: () => void
    beforeEach(() => { restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' }) })
    afterEach(() => {
      setRoomOmemo('you@fluux.chat', roomJid, false)
      restorePlatform()
    })

    // The SDK refuses a link or a file there (Chat.sendMessage), while a quote alone goes out encrypted.
    it.each([
      ['a room message with its link', { link, source: unreadable }],
      ['a one-to-one photo', { source: fromBob('Photo from the offsite'), attachment: { url: 'https://upload.fluux.chat/offsite.jpg', name: 'offsite.jpg' } }],
    ])('says why %s cannot go there and sends nothing', (_, props) => {
      setRoomOmemo('you@fluux.chat', roomJid, true, 'omemo2')
      render(<ForwardMessageModal {...props} onClose={vi.fn()} />)
      choose('des')
      expect(screen.getByText('chat.forwardOmemoRoom')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeDisabled()
      const comment = screen.getByLabelText('chat.forwardComment')
      fireEvent.change(comment, { target: { value: 'Forwarded at the narrow width' } })
      fireEvent.keyDown(comment, { key: 'Enter' })
      send()
      expect(fixture.forward).not.toHaveBeenCalled()
      expect(comment).toHaveValue('Forwarded at the narrow width')
    })

    it('forwards a one-to-one text quote there', async () => {
      setRoomOmemo('you@fluux.chat', roomJid, true, 'omemo2')
      const onClose = vi.fn()
      const source = fromBob('Lunch at noon?')
      render(<ForwardMessageModal source={source} onClose={onClose} />)
      choose('des')
      expect(screen.queryByText('chat.forwardOmemoRoom')).toBeNull()
      fireEvent.change(screen.getByLabelText('chat.forwardComment'), { target: { value: 'For the team' } })
      send()
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(fixture.forward).toHaveBeenCalledExactlyOnceWith(roomJid, source, sent({ comment: 'For the team' }))
    })

    it('drops a refused quote’s reason once the room’s OMEMO setting changes', async () => {
      const { E2EEEncryptionRequiredError } = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
      setRoomOmemo('you@fluux.chat', roomJid, true, 'omemo2')
      fixture.forward.mockRejectedValueOnce(new E2EEEncryptionRequiredError({ kind: 'muc', room: roomJid, participants: ['bob@example.org'] }))
      render(<ForwardMessageModal source={fromBob('Lunch at noon?')} onClose={vi.fn()} />)
      choose('des')
      send()
      expect(await screen.findByRole('alert')).toHaveTextContent('chat.encryption.sendBlockedEncryptionRequired')
      act(() => setRoomOmemo('you@fluux.chat', roomJid, false))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeEnabled()
      expect(fixture.forward).toHaveBeenCalledOnce()
    })

    it('gives the reason once when OMEMO is turned on after the room was picked, and not for the next destination', async () => {
      const { E2EEEncryptionRequiredError } = await vi.importActual<typeof import('@fluux/sdk')>('@fluux/sdk')
      fixture.forward.mockImplementation(async () => {
        setRoomOmemo('you@fluux.chat', roomJid, true, 'omemo2')
        throw new E2EEEncryptionRequiredError({ kind: 'muc', room: roomJid, participants: [] })
      })
      const onClose = vi.fn()
      render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
      choose('des')
      send()
      await waitFor(() => expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeDisabled())
      expect(screen.getAllByText('chat.forwardOmemoRoom')).toHaveLength(1)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(fixture.forward).toHaveBeenCalledOnce()
      expect(onClose).not.toHaveBeenCalled()
      act(() => setRoomOmemo('you@fluux.chat', roomJid, false))
      expect(screen.queryByText('chat.forwardOmemoRoom')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      send()
      await waitFor(() => expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeDisabled())
      expect(screen.getAllByText('chat.forwardOmemoRoom')).toHaveLength(1)
      choose('emma')
      expect(screen.getByText('Emma')).toBeInTheDocument()
      expect(screen.queryByText('chat.forwardOmemoRoom')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeEnabled()
    })
  })

  it('drops a failed send’s reason once another destination is picked', async () => {
    fixture.forward.mockRejectedValueOnce(new Error('Disconnected'))
    render(<ForwardMessageModal link={link} source={unreadable} onClose={vi.fn()} />)
    choose('emma')
    send()
    expect(await screen.findByRole('alert')).toHaveTextContent('chat.forwardFailed')
    choose('james')
    expect(screen.getByText('James')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps failed selections and comments, and prevents duplicate sends while pending', async () => {
    let reject!: (error: Error) => void
    fixture.forward.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const onClose = vi.fn()
    render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    choose('emma')
    fireEvent.change(screen.getByLabelText('chat.forwardComment'), { target: { value: 'Please review' } })
    send()
    const pending = screen.getByRole('button', { name: 'chat.forwardSending' })
    expect(pending).toBeDisabled()
    fireEvent.click(pending)
    expect(fixture.forward).toHaveBeenCalledOnce()
    const acknowledged = vi.fn(async () => {})
    const settled = sendsSettled(acknowledged)
    expect(acknowledged).not.toHaveBeenCalled()
    await act(async () => {
      reject(new Error('Disconnected'))
      await settled
    })
    expect(acknowledged).toHaveBeenCalledOnce()
    await screen.findByRole('alert')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('Emma')).toBeInTheDocument()
    expect(screen.getByLabelText('chat.forwardComment')).toHaveValue('Please review')
    send()
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fixture.forward).toHaveBeenLastCalledWith('emma@fluux.chat', unreadable, sent({ comment: 'Please review', link }))
  })

  it('cancels without sending and offers no unjoined room, occupant chat or typed address', () => {
    fixture.rooms.set('engineering@conference.fluux.chat', { jid: 'engineering@conference.fluux.chat', name: 'Engineering', joined: false })
    fixture.conversations.set(`${roomJid}/Alice`, { id: `${roomJid}/Alice`, name: 'Alice', type: 'chat' })
    const onClose = vi.fn()
    render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
    fireEvent.focus(picker())
    expect(suggestions()).toHaveLength(3)
    for (const query of ['Engineering', 'Alice', 'stranger@example.org']) {
      choose(query)
      expect(suggestions()).toHaveLength(0)
      expect(screen.getByText('contacts.noContactsFound')).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(fixture.forward).not.toHaveBeenCalled()
  })

  it('does not reinterpret a departed room as a direct-chat destination', () => {
    const props = { link, source: unreadable, onClose: vi.fn() }
    const { rerender } = render(<ForwardMessageModal {...props} />)
    choose('design')
    fixture.rooms = new Map([[roomJid, { jid: roomJid, joined: false }]])
    rerender(<ForwardMessageModal {...props} />)
    expect(screen.getByRole('button', { name: 'chat.forwardSend' })).toBeDisabled()
    expect(screen.getByText('chat.forwardUnavailable')).toBeInTheDocument()
    send()
    expect(fixture.forward).not.toHaveBeenCalled()
  })

  it('keeps every dismissal from starting an exit while sending, and can dismiss after failure', async () => {
    vi.useFakeTimers()
    document.documentElement.setAttribute('data-motion', 'full')
    let reject!: (error: Error) => void
    fixture.forward.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    const onClose = vi.fn()
    try {
      const { container } = render(<ForwardMessageModal link={link} source={unreadable} onClose={onClose} />)
      choose('emma')
      send()
      fireEvent.keyDown(document.body, { key: 'Escape' })
      fireEvent.click(screen.getByRole('button', { name: 'common.close' }))
      fireEvent.click(container.querySelector('button[aria-hidden="true"]')!)
      act(() => { vi.advanceTimersByTime(200) })
      expect(container.querySelector('.modal-panel-out')).toBeNull()
      expect(onClose).not.toHaveBeenCalled()
      await act(async () => { reject(new Error('Disconnected')) })
      expect(screen.getByRole('alert')).toHaveTextContent('chat.forwardFailed')
      fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(container.querySelector('.modal-panel-out')).not.toBeNull()
      act(() => { vi.advanceTimersByTime(150) })
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
      document.documentElement.removeAttribute('data-motion')
    }
  })

  it('excludes a visitor room and rechecks speaking permission at the send boundary', async () => {
    fixture.rooms.set('engineering@conference.fluux.chat', {
      jid: 'engineering@conference.fluux.chat', name: 'Engineering', joined: true, selfOccupant: { role: 'visitor' },
    })
    fixture.conversations.set('engineering@conference.fluux.chat', {
      id: 'engineering@conference.fluux.chat', name: 'Engineering', type: 'chat',
    })
    render(<ForwardMessageModal link={link} source={unreadable} onClose={vi.fn()} />)
    choose('engineering')
    expect(suggestions()).toHaveLength(0)
    choose('design')
    // Store changed, before the subscribed render catches up with the demotion.
    fixture.rooms = new Map([[roomJid, { jid: roomJid, joined: true, selfOccupant: { role: 'visitor' } }]])
    send()
    await screen.findByRole('alert')
    expect(fixture.forward).not.toHaveBeenCalled()
    // The pick is kept, named by its address now that the room is no longer offered.
    expect(screen.getByText(roomJid)).toBeInTheDocument()
    expect(screen.getByText('chat.forwardUnavailable')).toBeInTheDocument()
  })

  it('retains selection and comment when the source row unmounts', () => {
    const view = (source: boolean, conversationId = roomJid) => (
      <ForwardMessageProvider conversationId={conversationId}>{source && <SourceRow />}</ForwardMessageProvider>
    )
    const { rerender } = render(view(true))
    fireEvent.click(screen.getByRole('button', { name: 'Forward source row' }))
    choose('emma')
    fireEvent.change(screen.getByLabelText('chat.forwardComment'), { target: { value: 'Please review' } })
    rerender(view(false))
    expect(screen.getByText('Emma')).toBeInTheDocument()
    expect(screen.getByLabelText('chat.forwardComment')).toHaveValue('Please review')
    rerender(view(false, 'team@conference.fluux.chat'))
    expect(screen.queryByLabelText('chat.forwardDestination')).not.toBeInTheDocument()
    rerender(view(false))
    expect(screen.queryByLabelText('chat.forwardDestination')).not.toBeInTheDocument()
  })

})
