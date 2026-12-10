import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { Chat } from './Chat'
import { MAM } from './MAM'
import type { ModuleDependencies } from './BaseModule'
import type { Message, Room, RoomMessage, SendMessageOptions } from '../types'
import { createMockPresenceReader, createMockStores } from '../test-utils'

const NS_FORWARD = 'urn:xmpp:forward:0'
const room = 'team@conference.example.org'
const link = 'xmpp:team@conference.example.org?join;msg=1731490000123456'
const file = { url: 'https://upload.example.org/p.png', name: 'p.png', mediaType: 'image/png', size: 10 }

// A reply and a forward are given the source message; the SDK writes the quoted text and its name.
function harness() {
  const stores = createMockStores()
  vi.mocked(stores.room.getRoom).mockImplementation(jid => jid === room ? { jid: room } as Room : undefined)
  vi.mocked(stores.connection.getOwnNickname).mockReturnValue('Alice Liddell')
  const deps: ModuleDependencies = { stores, presence: createMockPresenceReader(),
    getCurrentJid: () => 'alice@example.org/web', getXmpp: () => null,
    sendStanza: vi.fn(), sendIQ: vi.fn(), emit: vi.fn(), emitSDK: vi.fn() }
  return { chat: new Chat(deps, new MAM(deps)), sendStanza: vi.mocked(deps.sendStanza) }
}

const own: Message = { type: 'chat', conversationId: 'bob@example.org', id: 'm1', originId: 'm1', stanzaId: undefined,
  from: 'alice@example.org', body: 'Ship it', timestamp: new Date(1731490000000), isOutgoing: true }

const roomSource: RoomMessage = { type: 'groupchat', roomJid: room, id: 'g1', originId: undefined, stanzaId: undefined, occupantId: undefined,
  from: `${room}/Bob`, nick: 'Bob', body: 'Ship it', timestamp: new Date(1731490000000), isOutgoing: false }

describe('quotes written for a source message', () => {
  it('names your own message by your published nickname in a reply', async () => {
    const { chat, sendStanza } = harness()
    await chat.sendMessage('bob@example.org', 'Done', { replyTo: { message: own } })
    expect(sendStanza.mock.calls[0][0].getChildText('body')).toBe('> Alice Liddell wrote:\n> Ship it\nDone')
  })

  it('names it the same way in a forward', async () => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage('carol@example.org', own, { comment: 'Look' })
    expect(sendStanza.mock.calls[0][0].getChildText('body')).toBe('Look\n> Alice Liddell wrote:\n> Ship it')
  })

  // What the author published names them: the address in a one-to-one chat, the nickname in a room.
  it.each([
    ['the other person by address', { ...own, from: 'bob@example.org/phone', isOutgoing: false }, 'bob@example.org'],
    ['a room author by the nickname it was sent under', roomSource, 'Bob'],
  ])('names %s in a forward', async (_, source, author) => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage('carol@example.org', source)
    const stanza = sendStanza.mock.calls[0][0]
    const body = `> ${author} wrote:\n> Ship it`
    expect(stanza.getChildText('body')).toBe(body)
    expect(stanza.getChild('forwarded', NS_FORWARD)?.getChild('message')?.attrs.from).toBe(author === 'Bob' ? roomSource.from : author)
  })

  it('writes the comment, every quoted line and the room link, with the quote and link as the fallback of the copy', async () => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage('carol@example.org', { ...roomSource, body: 'Ship it\nTonight' }, { comment: 'Please review', link })
    const stanza = sendStanza.mock.calls[0][0]
    expect(stanza.getChildText('body')).toBe(`Please review\n> Bob wrote:\n> Ship it\n> Tonight\n${link}`)
    expect(stanza.getChild('forwarded', NS_FORWARD)?.getChild('message')?.getChildText('body')).toBe('Ship it\nTonight')
    // "Please review" and its newline take 14 code points; the link starts at 47 and ends the body at 105.
    expect(stanza.getChildren('fallback', 'urn:xmpp:fallback:0').map(f => [f.attrs.for, f.getChild('body')?.attrs]))
      .toEqual([[NS_FORWARD, { start: '14', end: '105' }]])
    expect(stanza.getChildren('reference', 'urn:xmpp:reference:0').map(r => r.attrs))
      .toEqual([{ xmlns: 'urn:xmpp:reference:0', type: 'data', uri: link, begin: '47', end: '105' }])
  })

  // A copy is attributed to an author address, so a source without one keeps the quoted text alone.
  it('keeps the quote alone, with no copy, when the source has no author address', async () => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage('carol@example.org', { ...own, from: '', isOutgoing: false }, { link })
    const stanza = sendStanza.mock.calls[0][0]
    expect(stanza.getChildText('body')).toContain(`> Ship it\n${link}`)
    expect(stanza.getChild('forwarded', NS_FORWARD)).toBeUndefined()
  })

  it('writes only the quote to a room, with no copy', async () => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage(room, { ...own, from: 'bob@example.org', isOutgoing: false })
    const stanza = sendStanza.mock.calls[0][0]
    expect(stanza.getChildText('body')).toBe('> bob@example.org wrote:\n> Ship it')
    expect(stanza.getChild('forwarded', NS_FORWARD)).toBeUndefined()
  })

  // A caption is quoted; a file without one is quoted by its name, so the forward still names its sender.
  it.each([
    ['its caption', 'carol@example.org', 'Ship it', 'Ship it'],
    ['its name', 'carol@example.org', '', 'p.png'],
    ['its caption in a room', room, 'Ship it', 'Ship it'],
  ])('sends a file again, quoted by %s', async (_, to, body, quoted) => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage(to, { ...own, body }, { attachment: file })
    const stanza = sendStanza.mock.calls[0][0]
    expect(stanza.getChildText('body')).toBe(`> Alice Liddell wrote:\n> ${quoted}\n${file.url}`)
    expect(stanza.getChild('x', 'jabber:x:oob')?.getChildText('url')).toBe(file.url)
  })

  // docs/URL_SCHEMES.md: a source that cannot be read is forwarded as the link only.
  it.each([
    ['undecryptable', { encryptedPayload: '<encrypted/>' }],
    ['retracted', { isRetracted: true }],
    ['in an unsupported encryption', { unsupportedEncryption: { namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' } }],
    // A decryption that failed for good leaves a placeholder body and no payload to retry.
    ['past decrypting', { body: '[OpenPGP-encrypted message — could not decrypt]',
      securityContext: { protocolId: 'openpgp', trust: 'untrusted' as const },
      contentAvailability: { state: 'failed' as const, reason: 'unreadable' as const } }],
    ['still waiting to be decrypted', { contentAvailability: { state: 'waiting' as const } }],
  ])('sends only the link, never the file, of a room message that is %s', async (_, state) => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage('carol@example.org', { ...roomSource, ...state }, { link, attachment: file })
    const stanza = sendStanza.mock.calls[0][0]
    expect(stanza.getChildText('body')).toBe(link)
    expect(stanza.getChild('x', 'jabber:x:oob')).toBeUndefined()
    expect(stanza.getChild('forwarded', NS_FORWARD)).toBeUndefined()
  })

  // docs/URL_SCHEMES.md: no Forward for a whisper or a failed message; one without content or link has none either.
  const secret: Message = { ...own, securityContext: { protocolId: 'openpgp', trust: 'verified' } }
  const secretRoom: RoomMessage = { ...roomSource, securityContext: { protocolId: 'openpgp', trust: 'verified' } }
  const whisper: RoomMessage = { ...roomSource, isPrivate: true }
  it.each([
    ['a whisper', whisper, 'carol@example.org'],
    ['a failed message', { ...own, deliveryError: { type: 'cancel' as const, condition: 'service-unavailable' } }, 'carol@example.org'],
    ['a message with nothing to quote and no link', { ...own, encryptedPayload: '<encrypted/>' }, 'carol@example.org'],
    // Protection follows the source, whatever the destination and whether a copy could be built.
    ['an encrypted message to a room', secret, room],
    ['an encrypted message to a chat that cannot be encrypted', secret, 'carol@example.org'],
    ['an encrypted file to a chat that cannot be encrypted', { ...secret, body: '' }, 'carol@example.org'],
    ['an encrypted message with no author address', { ...secret, from: '', isOutgoing: false }, 'carol@example.org'],
    ['an encrypted room message to a room', secretRoom, room],
    ['an encrypted room message to a chat that cannot be encrypted', secretRoom, 'carol@example.org'],
  ])('refuses to forward %s, sending nothing', async (_, source, to) => {
    const { chat, sendStanza } = harness()
    await expect(chat.forwardMessage(to, source, { attachment: file })).rejects.toThrow()
    expect(sendStanza).not.toHaveBeenCalled()
  })

  // A room link alone repeats nothing of the protected message.
  it.each(['carol@example.org', room])('forwards only the link of an encrypted room message with nothing to quote to %s', async to => {
    const { chat, sendStanza } = harness()
    await chat.forwardMessage(to, { ...secretRoom, body: '' }, { link })
    expect(sendStanza.mock.calls[0][0].getChildText('body')).toBe(link)
  })

  // A whisper is answered on the private room route; a public reply would show it to the room.
  it('refuses to quote a whisper in a public reply, sending nothing', async () => {
    const { chat, sendStanza } = harness()
    await expect(chat.sendMessage(room, 'Done', { replyTo: { message: whisper } })).rejects.toThrow()
    expect(sendStanza).not.toHaveBeenCalled()
  })

  // Only a whole row says whether it is a whisper, so neither send takes a projection of one. The
  // type check enforces this.
  it('accepts whole message rows as a source, never a projection of one', () => {
    type Replied = Extract<NonNullable<SendMessageOptions['replyTo']>, { message: unknown }>['message']
    type Forwarded = Parameters<Chat['forwardMessage']>[1]
    const projected = { type: 'groupchat' as const, id: 'g1', stanzaId: undefined, from: `${room}/Bob`, body: 'Ship it', isOutgoing: false }
    expectTypeOf(roomSource).toExtend<Replied>()
    expectTypeOf(roomSource).toExtend<Forwarded>()
    expectTypeOf(projected).not.toExtend<Replied>()
    expectTypeOf(projected).not.toExtend<Forwarded>()
  })

  it('quotes a cleartext room message in a room reply', async () => {
    const { chat, sendStanza } = harness()
    await chat.sendMessage(room, 'Done', { replyTo: { message: roomSource } })
    expect(sendStanza.mock.calls[0][0].getChildText('body')).toBe('> Bob wrote:\n> Ship it\nDone')
  })

  // The reply still goes out and threads; only the quote of the protected text is left out.
  it.each([
    ['chat', 'carol@example.org', secret], ['chat', room, secret],
    ['room', 'carol@example.org', secretRoom], ['room', room, secretRoom],
  ] as const)('leaves the quote of an encrypted %s message out of a cleartext reply to %s', async (_, to, source) => {
    const { chat, sendStanza } = harness()
    await chat.sendMessage(to, 'Done', { replyTo: { message: { ...source, body: 'The code is 4471' } } })
    const stanza = sendStanza.mock.calls[0][0]
    expect(stanza.getChildText('body')).toBe('Done')
    expect(stanza.getChild('reply', 'urn:xmpp:reply:0')).toBeDefined()
    expect(stanza.getChild('fallback', 'urn:xmpp:fallback:0')).toBeUndefined()
  })
})
