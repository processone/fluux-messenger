import { describe, expect, it, vi } from 'vitest'
import { Chat } from './Chat'
import { MAM } from './MAM'
import type { ModuleDependencies } from './BaseModule'
import type { Message } from '../types'
import { createMockPresenceReader, createMockStores } from '../test-utils'

// A reply and a forward are given the source message; the SDK writes the quoted text and its name.
function harness() {
  const stores = createMockStores()
  vi.mocked(stores.connection.getOwnNickname).mockReturnValue('Alice Liddell')
  const deps: ModuleDependencies = { stores, presence: createMockPresenceReader(),
    getCurrentJid: () => 'alice@example.org/web', getXmpp: () => null,
    sendStanza: vi.fn(), sendIQ: vi.fn(), emit: vi.fn(), emitSDK: vi.fn() }
  return { chat: new Chat(deps, new MAM(deps)), sendStanza: vi.mocked(deps.sendStanza) }
}

const own: Message = { type: 'chat', conversationId: 'bob@example.org', id: 'm1', originId: 'm1', stanzaId: undefined,
  from: 'alice@example.org', body: 'Ship it', timestamp: new Date(1731490000000), isOutgoing: true }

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

  // An encrypted source never reaches a room, which cannot be encrypted to.
  it('refuses to forward an encrypted one-to-one message to a room, sending nothing', async () => {
    const { chat, sendStanza } = harness()
    const secret: Message = { ...own, securityContext: { protocolId: 'openpgp', trust: 'verified' } }
    vi.spyOn(chat, 'conversationKind').mockReturnValue('groupchat')
    await expect(chat.forwardMessage('team@conference.example.org', secret)).rejects.toThrow()
    expect(sendStanza).not.toHaveBeenCalled()
  })
})
