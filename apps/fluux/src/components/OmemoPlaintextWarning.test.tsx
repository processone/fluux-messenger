// A chat protected by OMEMO on another client must not silently continue in cleartext here.
import { createRef, type ComponentProps } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { chatStore } from '@fluux/sdk/stores'
import { setPlatformForTesting } from '@/platform'
import { MessageInput } from './ChatView'
import type { MessageComposerHandle } from './MessageComposer'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'en' } }),
}))
vi.mock('@fluux/sdk', async original => ({
  ...await original<typeof import('@fluux/sdk')>(),
  chatStore: (await vi.importActual<typeof import('@fluux/sdk/stores')>('@fluux/sdk/stores')).chatStore,
}))
vi.unmock('@fluux/sdk/react')

const draft = 'See you at noon'
let peer: string
let count = 0
let restorePlatform: () => void
const sendMessage = vi.fn()
const uploadFile = vi.fn()

const manager = (over: Partial<Record<'isForcedPlaintext' | 'canEncryptTo' | 'assertPlaintextPermitted', unknown>> = {}) =>
  ({ e2ee: { getPlugin: () => null, isForcedPlaintext: () => false, canEncryptTo: async () => false, assertPlaintextPermitted: async () => {}, ...over } }) as unknown as Pick<XMPPClient, 'e2ee'>

const received = (namespace?: string): Message => ({
  type: 'chat', id: 'm1', stanzaId: undefined, originId: undefined, conversationId: peer, from: peer,
  body: 'fallback', timestamp: new Date('2026-12-22T10:00:00Z'), isOutgoing: false,
  ...(namespace && { unsupportedEncryption: { namespace, name: 'OMEMO' } }),
})
const open = (message: Message) => chatStore.setState({ messages: new Map([[peer, [message]]]) })

function props(over: Partial<ComponentProps<typeof MessageInput>> = {}): ComponentProps<typeof MessageInput> {
  return {
    composerRef: createRef<MessageComposerHandle>(), conversationId: peer, conversationName: 'Emma', type: 'chat',
    replyingTo: null, onCancelReply: vi.fn(), editingMessage: null, onCancelEdit: vi.fn(), sendMessage,
    encryptionClient: manager(), sendCorrection: vi.fn(), retractMessage: vi.fn(), sendChatState: vi.fn(),
    isArchived: () => false, unarchiveConversation: vi.fn(), clearFirstNewMessageId: vi.fn(),
    getDraft: chatStore.getState().getDraft, setDraft: chatStore.getState().setDraft, clearDraft: chatStore.getState().clearDraft,
    contactsByJid: new Map(), sendEasterEgg: vi.fn(), isConnected: true, encryptionState: { kind: 'disabled' }, ...over,
  }
}
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'chat.send' }))
const accept = () => screen.findByRole('button', { name: 'chat.encryption.omemoPlaintext.send' })
const dialogButton = () => screen.queryByRole('button', { name: 'chat.encryption.omemoPlaintext.send' })

beforeEach(() => {
  peer = `emma${++count}@fluux.chat` // consent lasts for the page, so each case has its own contact
  restorePlatform = setPlatformForTesting({ shell: 'web' })
  sendMessage.mockReset().mockResolvedValue('sent')
  uploadFile.mockReset().mockResolvedValue({ url: 'https://upload.example.org/a.txt', name: 'a.txt' })
  chatStore.setState({ drafts: new Map([[peer, draft]]), messages: new Map() })
})
afterEach(() => restorePlatform())

describe('unencrypted send in a chat that uses OMEMO', () => {
  it.each(['eu.siacs.conversations.axolotl', 'urn:xmpp:omemo:2'])('asks first for %s, then once per chat', async (namespace) => {
    open(received(namespace))
    render(<MessageInput {...props()} />)
    submit()
    const button = await accept()
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.click(button)
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Second message' } })
    submit()
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2))
    expect(dialogButton()).toBeNull()
  })

  it('keeps the draft and uploads nothing when refused, and asks again next time', async () => {
    open(received('eu.siacs.conversations.axolotl'))
    render(<MessageInput {...props({ uploadFile, pendingAttachment: { file: new File(['x'], 'a.txt') } })} />)
    submit()
    await accept()
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue(draft))
    expect(uploadFile).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    await waitFor(() => expect(dialogButton()).toBeNull())
    submit()
    expect(await accept()).toBeVisible()
  })

  it('sends nothing and saves the draft when the user leaves the chat while asked', async () => {
    open(received('eu.siacs.conversations.axolotl'))
    const view = render(<MessageInput {...props()} />)
    submit()
    await accept()
    view.rerender(<MessageInput {...props({ conversationId: 'oliver@fluux.chat' })} />)
    await waitFor(() => expect(dialogButton()).toBeNull())
    await waitFor(() => expect(chatStore.getState().getDraft(peer)).toBe(draft))
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it.each<[string, () => Partial<ComponentProps<typeof MessageInput>>, string | undefined]>([
    ['the chat has no OMEMO message', () => ({}), undefined],
    ['another unsupported method was used', () => ({}), 'jabber:x:encrypted'],
    ['OpenPGP encrypts the message', () => ({ encryptionClient: manager({ canEncryptTo: async () => true }) }), 'eu.siacs.conversations.axolotl'],
    ['the SDK will refuse the send itself', () => ({ encryptionClient: manager({ assertPlaintextPermitted: async () => { throw new Error('required') } }) }), 'eu.siacs.conversations.axolotl'],
    ['the user turned encryption off here', () => ({ encryptionClient: manager({ isForcedPlaintext: () => true }) }), 'eu.siacs.conversations.axolotl'],
  ])('does not ask when %s', async (_, over, namespace) => {
    open(received(namespace))
    render(<MessageInput {...props(over())} />)
    submit()
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(dialogButton()).toBeNull()
  })

  it('leaves the desktop to its own guard', async () => {
    restorePlatform()
    restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    open(received('eu.siacs.conversations.axolotl'))
    render(<MessageInput {...props()} />)
    submit()
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    expect(dialogButton()).toBeNull()
  })
})
