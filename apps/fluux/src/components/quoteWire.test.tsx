/* eslint-disable @typescript-eslint/triple-slash-reference -- the app's type-check lacks the SDK's ambient module declaration */
/// <reference path="../../../../packages/fluux-sdk/src/types/xmpp-xml.d.ts" />
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import type { Element } from '@xmpp/client'
import type { Message, RoomMessage } from '@fluux/sdk'
import { useRoomStore } from '@fluux/sdk/react'
import { Chat } from '../../../../packages/fluux-sdk/src/core/modules/Chat'
import { MAM } from '../../../../packages/fluux-sdk/src/core/modules/MAM'
import { createMockPresenceReader, createMockStores } from '../../../../packages/fluux-sdk/src/core/test-utils'
import { MessageInput } from './ChatView'
import { RoomMessageInput } from './RoomView'
import { MessageBubble, type MessageBubbleProps } from './conversation/MessageBubble'
import { ForwardMessageProvider } from './conversation/forwardMessageContext'

// What leaves the app when it replies to or forwards a message, from the composers or the Forward
// dialog through the real Chat module. Clients that cannot render a reply or a copy show this text,
// so the body and the XEP-0428 ranges are typed here and must not move when their writer does.

const session = vi.hoisted(() => ({
  chat: undefined as unknown,
  composer: undefined as undefined | { onSend: (text: string) => Promise<boolean> },
  stored: undefined as unknown,
}))
const send = (to: string, body: string, options?: unknown) => (session.chat as Chat).sendMessage(to, body, options as never)

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('./MessageComposer', () => ({
  MessageComposer: (props: { onSend: (text: string) => Promise<boolean> }) => { session.composer = props; return null },
  MESSAGE_INPUT_BASE_CLASSES: '',
  MESSAGE_INPUT_TEXT_CLASSES: '',
  MESSAGE_INPUT_OVERLAY_CLASSES: '',
}))
vi.mock('./Avatar', () => ({ Avatar: () => null, getConsistentTextColor: () => 'rgb(1,2,3)' }))
vi.mock('./conversation/RoomMessageLinkPreview', () => ({ RoomMessageLinkPreview: () => null }))
vi.mock('@/hooks/useNavigateToTarget', () => ({ useNavigateToTarget: () => ({ navigateToConversation: vi.fn() }) }))
// The private names below must never reach a stanza.
vi.mock('@fluux/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@fluux/sdk')>()),
  useRoster: () => ({ contacts: [{ jid: 'bob@example.org', name: 'Bob from accounting' }, { jid: 'emma@fluux.chat', name: 'Emma' }] }),
  useXMPP: () => ({ client: { profile: { fetchProfileDetails: vi.fn().mockResolvedValue(null) } } }),
  useChatActions: () => ({ sendMessage: send }),
  useRoomActions: () => ({ sendMessage: send }),
  useRoomModeration: () => ({}),
  useRoomManagement: () => ({}),
  // The row as storage holds it when Send is pressed.
  resolveRoomMessageSnapshot: async () => session.stored,
  useXMPPContext: () => ({ client: { messages: { forwardMessage: (...args: Parameters<Chat['forwardMessage']>) => (session.chat as Chat).forwardMessage(...args) } } }),
  chatStore: { subscribe: () => () => {}, getState: () => ({ conversations: new Map(), messages: new Map() }) },
  roomStore: { getState: () => ({ rooms: new Map([['ops@conference.fluux.chat', { joined: true }]]) }) },
}))

const roomJid = 'design@conference.fluux.chat'
const sendStanza = vi.fn()

beforeEach(() => {
  sendStanza.mockReset()
  const stores = createMockStores()
  vi.mocked(stores.room.getRoom).mockImplementation(jid => jid.endsWith('@conference.fluux.chat') ? { jid, nickname: 'alice' } as never : undefined)
  const deps = { stores, presence: createMockPresenceReader(), getCurrentJid: () => 'alice@example.org/web', getXmpp: () => null,
    sendStanza, sendIQ: vi.fn(), emit: vi.fn(), emitSDK: vi.fn() } as never
  session.chat = new Chat(deps, new MAM(deps))
  const rooms = new Map([['ops@conference.fluux.chat', { jid: 'ops@conference.fluux.chat', name: 'Ops', joined: true }]])
  vi.mocked(useRoomStore).mockImplementation(((selector: (state: unknown) => unknown) => selector({ rooms, roomRuntime: new Map() })) as typeof useRoomStore)
})

const source = { stanzaId: undefined, originId: undefined, timestamp: new Date('2026-05-01T10:00:00Z'), isOutgoing: false }
const fromBob: Message = { ...source, type: 'chat', id: 'c1', conversationId: 'bob@example.org', from: 'bob@example.org/phone',
  body: 'Ship it 🚀\nTonight', ownArchiveId: 'own-9', ownArchiveBy: 'alice@example.org' }

async function sent() {
  await waitFor(() => expect(sendStanza).toHaveBeenCalledOnce())
  const stanza = sendStanza.mock.calls[0][0] as Element
  expect(String(stanza)).not.toContain('accounting')
  const children = (name: string) => stanza.getChildren(name).map(String)
  return { to: stanza.attrs.to, body: stanza.getChildText('body'), fallback: children('fallback'),
    reply: children('reply'), reference: children('reference'), forwarded: children('forwarded') }
}

function forward(message: Message | RoomMessage, conversationId: string, destination: string) {
  const props: MessageBubbleProps = {
    message, showAvatar: true, isLastOutgoing: false, senderName: 'Bob from accounting', senderColor: 'rgb(1,1,1)',
    avatarIdentifier: conversationId, myReactions: [], onReaction: vi.fn(), getReactorName: vi.fn(id => id),
    onReply: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn().mockResolvedValue(undefined), formatTime: () => '10:00', timeFormat: '24h', supportsMAM: true,
  }
  render(<ForwardMessageProvider conversationId={conversationId}><MessageBubble {...props} /></ForwardMessageProvider>)
  fireEvent.click(screen.getAllByRole('button', { name: 'chat.forwardMessageLink' })[0])
  fireEvent.change(screen.getByLabelText('chat.forwardDestination'), { target: { value: destination } })
  fireEvent.keyDown(screen.getByLabelText('chat.forwardDestination'), { key: 'Enter' })
  fireEvent.change(screen.getByLabelText('chat.forwardComment'), { target: { value: 'Look 🔗' } })
  fireEvent.click(screen.getByRole('button', { name: 'chat.forwardSend' }))
}

describe('quotes on the wire', () => {
  it('replies with the quote above the answer, marked as the reply fallback', async () => {
    const props = {
      composerRef: { current: null }, conversationId: 'bob@example.org', conversationName: 'Bob', type: 'chat',
      replyingTo: fromBob, onCancelReply: vi.fn(), editingMessage: null, onCancelEdit: vi.fn(), sendMessage: send,
      sendChatState: vi.fn(async () => {}), isArchived: () => false, setDraft: vi.fn(), getDraft: () => '', clearDraft: vi.fn(),
      clearFirstNewMessageId: vi.fn(), contactsByJid: new Map([['bob@example.org', { jid: 'bob@example.org', name: 'Bob from accounting' }]]),
      sendEasterEgg: vi.fn(async () => {}), isConnected: true, encryptionState: { kind: 'disabled' },
    } as unknown as ComponentProps<typeof MessageInput>
    render(<MessageInput {...props} />)
    await session.composer!.onSend('On it')

    expect(await sent()).toEqual({
      to: 'bob@example.org',
      body: '> bob@example.org wrote:\n> Ship it 🚀\n> Tonight\nOn it',
      fallback: ['<fallback xmlns="urn:xmpp:fallback:0" for="urn:xmpp:reply:0"><body start="0" end="47"/></fallback>'],
      reply: ['<reply xmlns="urn:xmpp:reply:0" id="c1" to="bob@example.org/phone"/>'],
      reference: [],
      forwarded: [],
    })
  })

  // The captain's goal: the SDK writes all quoted text. A quote keeps the protection of the text it
  // repeats, though a later revision was stored before Send.
  it.each([
    ['protected', { protocolId: 'openpgp', trust: 'verified' as const }, 'On it', []],
    ['ordinary', undefined, '> Bob wrote:\n> The code is 4471\nOn it',
      ['<fallback xmlns="urn:xmpp:fallback:0" for="urn:xmpp:reply:0"><body start="0" end="32"/></fallback>']],
  ])('replies to %s room text as it was staged', async (_, securityContext, body, fallback) => {
    const replied: RoomMessage = { ...source, type: 'groupchat', id: 'g1', roomJid, nick: 'Bob', occupantId: undefined,
      from: `${roomJid}/Bob`, body: 'The code is 4471', securityContext }
    session.stored = { ...replied, body: 'Never mind', securityContext: undefined, isEdited: true, stanzaId: '1731490000123456' }
    const props = {
      roomJid, sendMessage: send, replyingTo: replied, onCancelReply: vi.fn(), editingMessage: null, onCancelEdit: vi.fn(),
      sendCorrection: vi.fn(), retractMessage: vi.fn(), sendChatState: vi.fn(async () => {}), sendWhisperChatState: vi.fn(),
      sendEasterEgg: vi.fn(), sendPoll: vi.fn(), isConnected: true, sendWhisper: vi.fn(), whisperTarget: null,
    } as unknown as ComponentProps<typeof RoomMessageInput>
    render(<RoomMessageInput {...props} />)
    await session.composer!.onSend('On it')

    expect(await sent()).toEqual({
      to: roomJid,
      body,
      fallback,
      reply: [`<reply xmlns="urn:xmpp:reply:0" id="1731490000123456" to="${roomJid}/Bob"/>`],
      reference: [],
      forwarded: [],
    })
  })

  it('forwards a room message to a room with its link, marking the quote and link as one fallback', async () => {
    forward({ ...source, type: 'groupchat', id: 'g1', roomJid, nick: 'Bob', occupantId: undefined, from: `${roomJid}/Bob`, stanzaId: '1731490000123456', body: 'Ship it\nTonight' },
      roomJid, 'ops')

    const link = 'xmpp:design@conference.fluux.chat?join;msg=1731490000123456'
    expect(await sent()).toEqual({
      to: 'ops@conference.fluux.chat',
      body: `Look 🔗\n> Bob wrote:\n> Ship it\n> Tonight\n${link}`,
      fallback: ['<fallback xmlns="urn:xmpp:fallback:0" for="urn:fluux:forward-quote:0"><body start="7" end="99"/></fallback>'],
      reply: [],
      reference: [`<reference xmlns="urn:xmpp:reference:0" begin="40" end="99" type="data" uri="${link}"/>`],
      forwarded: [],
    })
  })

  it('forwards a one-to-one message to a chat with a structured copy the quote stands in for', async () => {
    forward(fromBob, 'bob@example.org', 'em')

    expect(await sent()).toEqual({
      to: 'emma@fluux.chat',
      body: 'Look 🔗\n> bob@example.org wrote:\n> Ship it 🚀\n> Tonight',
      fallback: ['<fallback xmlns="urn:xmpp:fallback:0" for="urn:xmpp:forward:0"><body start="7" end="53"/></fallback>'],
      reply: [],
      reference: [],
      forwarded: ['<forwarded xmlns="urn:xmpp:forward:0"><delay xmlns="urn:xmpp:delay" stamp="2026-05-01T10:00:00.000Z"/>'
        + '<message xmlns="jabber:client" from="bob@example.org" type="chat" id="c1"><body>Ship it 🚀\nTonight</body>'
        + '<stanza-id xmlns="urn:xmpp:sid:0" id="own-9" by="alice@example.org"/></message></forwarded>'],
    })
  })
})
