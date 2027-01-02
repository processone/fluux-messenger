import { xml, type Element } from '@xmpp/client'
import { describe, it, expect, onTestFinished } from 'vitest'
import { NS_FALLBACK, NS_RETRACT } from '../core/namespaces'
import { DemoClient } from './DemoClient'
import { roomStore } from '../stores/roomStore'

describe('DemoClient groupchat echo', () => {
  it('ignores composing and paused states and echoes a real message exactly once', async () => {
    const client = new DemoClient()
    onTestFinished(() => {
      client.destroy()
      roomStore.getState().reset()
    })
    client.populateDemo({
      self: { jid: 'you@fluux.chat', nick: 'You', domain: 'fluux.chat' },
      contacts: [],
      presences: [],
      conversations: [],
      messages: new Map(),
      rooms: [],
    })
    const roomJid = 'echo@conference.fluux.chat'
    await client.rooms.joinRoom(roomJid, 'You')
    await client.rooms.joinResult(roomJid)

    await client.messages.sendChatState(roomJid, 'composing')
    expect.soft(roomStore.getState().messages.get(roomJid) ?? []).toHaveLength(0)

    await client.messages.sendChatState(roomJid, 'paused')
    expect.soft(roomStore.getState().messages.get(roomJid) ?? []).toHaveLength(0)

    const id = await client.messages.sendMessage(roomJid, 'Hello room!')
    const messages = roomStore.getState().messages.get(roomJid) ?? []
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ id, stanzaId: expect.any(String), body: 'Hello room!', isOutgoing: true })
  })

  it.each([true, false])('applies a reflected retraction without adding a row (fallback: %s)', async (withFallback) => {
    const client = new class extends DemoClient {
      sendForEcho(stanza: Element) { return this.beginStanzaSend(stanza) }
    }()
    onTestFinished(() => {
      client.destroy()
      roomStore.getState().reset()
    })
    client.populateDemo({ self: { jid: 'you@fluux.chat', nick: 'You', domain: 'fluux.chat' },
      contacts: [], presences: [], conversations: [], messages: new Map(), rooms: [] })
    const roomJid = 'echo@conference.fluux.chat'
    await client.rooms.joinRoom(roomJid, 'You')
    await client.rooms.joinResult(roomJid)
    const timestamp = new Date()
    client.emitSDK('room:message', { roomJid, isLiveArrival: false, message: {
      type: 'groupchat', roomJid, id: 'target', stanzaId: 'room-archive-id',
      originId: undefined, occupantId: undefined, from: `${roomJid}/You`, nick: 'You',
      timestamp, body: 'Delete this post', isOutgoing: true,
    } })

    await client.sendForEcho(xml('message', { to: roomJid, type: 'groupchat', id: 'retraction' },
      xml('retract', { xmlns: NS_RETRACT, id: 'room-archive-id' }),
      ...(withFallback ? [xml('body', {}, 'Retraction fallback'), xml('fallback', { xmlns: NS_FALLBACK, for: NS_RETRACT })] : []),
    ))

    const messages = roomStore.getState().messages.get(roomJid) ?? []
    expect.soft(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ id: 'target', isRetracted: true })
  })

  it('updates the original room message without echoing the edit as a second post', async () => {
    const client = new DemoClient()
    onTestFinished(() => { client.destroy(); roomStore.getState().reset() })
    client.populateDemo({ self: { jid: 'you@fluux.chat', nick: 'You', domain: 'fluux.chat' },
      contacts: [], presences: [], conversations: [], messages: new Map(), rooms: [] })
    const roomJid = 'echo@conference.fluux.chat'
    await client.rooms.joinRoom(roomJid, 'You')
    await client.rooms.joinResult(roomJid)
    const id = await client.messages.sendMessage(roomJid, 'Original post')

    const [post] = roomStore.getState().messages.get(roomJid) ?? []
    await client.messages.sendCorrection(roomJid, post, 'Edited post')

    expect(roomStore.getState().messages.get(roomJid)).toMatchObject([{ id, body: 'Edited post', isEdited: true }])
  })

  // The echo uses the shared receive parser, so a reply plus forward keeps its marker in frame.
  it('echoes a reply-plus-forward with the quote removed and the marker rebased to the shown body', async () => {
    const client = new DemoClient()
    onTestFinished(() => { client.destroy(); roomStore.getState().reset() })
    client.populateDemo({ self: { jid: 'you@fluux.chat', nick: 'You', domain: 'fluux.chat' },
      contacts: [], presences: [], conversations: [], messages: new Map(), rooms: [] })
    const roomJid = 'echo@conference.fluux.chat'
    await client.rooms.joinRoom(roomJid, 'You')
    await client.rooms.joinResult(roomJid)
    const link = `xmpp:${roomJid}?join;msg=1731490000123456`
    const quote = '> Bob wrote:\n> Ship it\n'
    const body = `Look\n${quote}${link}`
    await client.messages.sendMessage(roomJid, body, { replyTo: { message: { type: 'groupchat', id: 'earlier', stanzaId: undefined, originId: undefined, roomJid: `${roomJid}`, nick: 'Carol', occupantId: undefined, isPrivate: false, timestamp: new Date(0), from: `${roomJid}/Carol`, body: 'Question?', isOutgoing: false } },
      references: [{ type: 'data', uri: link, begin: 5 + quote.length, end: body.length, forwardFallback: { begin: 5, end: body.length } }] })
    const [echoed] = roomStore.getState().messages.get(roomJid) ?? []
    expect(echoed.body).toBe(body)
    // The reply keeps the occupant address, as the production room parsers do.
    expect(echoed.replyTo).toMatchObject({ id: 'earlier', to: `${roomJid}/Carol` })
    const ref = echoed.references![0] as { begin: number; end: number; forwardFallback: { begin: number; end: number } }
    expect(echoed.body.slice(ref.begin, ref.end)).toBe(link)
    expect(echoed.body.slice(ref.forwardFallback.begin, ref.forwardFallback.end)).toBe(quote + link)
  })
})
