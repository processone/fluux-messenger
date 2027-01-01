import { describe, expect, it, vi } from 'vitest'
import type { Element } from '@xmpp/client'
import { Chat } from './Chat'
import { MAM } from './MAM'
import type { ModuleDependencies } from './BaseModule'
import type { RoomMessage } from '../types'
import { queuedRoomText } from '../e2ee/roomOmemo'
import { createMockRoom, createMockStores } from '../test-utils'
import { NS_EME, NS_HINTS, NS_STANZA_ID } from '../namespaces'

const room = 'team@conference.example.org'
const sender = 'me@example.org'
const text = 'private text https://example.org/secret'
function setup() {
  const stores = createMockStores()
  stores.room.getRoom.mockReturnValue(createMockRoom(room, { joined: true }))
  const wire: Element[] = []
  const connection = {}
  const state = { current: true, pinned: true, preflight: () => {} }
  const record = vi.fn()
  const prepareOmemoRoomText = vi.fn(async () => ({
    payload: { protocolId: 'omemo:2', stanzaElement: { name: 'encrypted', attrs: { xmlns: 'urn:xmpp:omemo:2' }, children: ['ciphertext'] } },
    isCurrent: () => state.current, onWritten: record,
  }))
  const plugin = { prepareOmemoRoomText }
  const manager = {
    getPlugin: () => plugin, getAccountJid: () => sender, isForcedPlaintext: () => false,
    getPinnedStrategy: () => state.pinned ? 'omemo:2' : null, roomOmemo: true,
  }
  const resolve = vi.fn(async () => ({
    status: 'ready', roomJid: room, account: sender, jids: [sender, 'peer@example.org'], isCurrent: () => state.current,
  }))
  const deps = {
    stores, getCurrentJid: () => sender, getXmpp: () => connection, emitSDK: vi.fn(),
    getE2EEManager: () => manager, resolveOmemoRecipients: resolve,
    sendStanza: async (s: Element, check?: () => void) => {
      state.preflight()
      check?.()
      wire.push(s)
    },
  } as unknown as ModuleDependencies
  const chat = new Chat(deps, new MAM(deps))
  return { chat, wire, state, resolve, record, prepareOmemoRoomText, stores, manager }
}

describe('pinned OMEMO rooms', () => {
  it('keeps host-protected text off the wire when the encryption manager is unavailable', async () => {
    const stores = createMockStores()
    stores.room.getRoom.mockReturnValue(createMockRoom(room, { joined: true }))
    const sendStanza = vi.fn()
    const chat = new Chat({
      stores, requiresRoomOmemo: (jid: string) => jid === room, sendStanza,
    } as unknown as ModuleDependencies, {} as MAM)
    await expect(chat.sendMessage(room, text)).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(sendStanza).not.toHaveBeenCalled()
  })

  // Private room OMEMO is desktop-only; a phone's OMEMO plugin encrypts direct chats alone.
  it('writes no room text where the host does not offer room OMEMO', async () => {
    const { chat, wire, manager, prepareOmemoRoomText } = setup()
    manager.roomOmemo = false
    await expect(chat.sendMessage(room, text, { requireOmemoRoom: true })).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(prepareOmemoRoomText).not.toHaveBeenCalled()
    expect(wire).toHaveLength(0)
  })

  it('writes one groupchat with a stable origin, no original text or public references', async () => {
    const { chat, wire, record } = setup()
    const onSent = vi.fn()
    const id = await chat.sendMessage(room, text, { onSent })
    expect(wire).toHaveLength(1)
    expect(wire[0].attrs).toMatchObject({ to: room, type: 'groupchat', id })
    expect(wire[0].getChild('encrypted', 'urn:xmpp:omemo:2')).toBeDefined()
    expect(wire[0].getChild('origin-id', NS_STANZA_ID)?.attrs.id).toBe(id)
    expect(wire[0].getChild('store', NS_HINTS)).toBeDefined()
    expect(wire[0].getChild('encryption', NS_EME)?.attrs.namespace).toBe('urn:xmpp:omemo:2')
    expect(wire[0].toString()).not.toContain('secret')
    expect(onSent).toHaveBeenCalledWith({ encrypted: true })
    expect(record).toHaveBeenCalledTimes(1)
  })

  // Review finding: an interrupted connection never replays this stanza, so its text stays with it for a fresh send.
  it('keeps the text with the written stanza', async () => {
    const { chat, wire } = setup()
    await chat.sendMessage(room, text)
    expect(queuedRoomText(wire[0])).toBe(text)
  })

  it('rebuilds once when membership changes while wrapping the keys', async () => {
    const { chat, prepareOmemoRoomText, resolve, wire, record } = setup()
    const discarded = vi.fn()
    prepareOmemoRoomText.mockResolvedValueOnce({
      payload: { protocolId: 'omemo:2', stanzaElement: { name: 'encrypted', attrs: { xmlns: 'urn:xmpp:omemo:2' }, children: ['stale'] } },
      isCurrent: () => false, onWritten: discarded,
    })
    await chat.sendMessage(room, text)
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(wire).toHaveLength(1)
    expect(wire[0].toString()).not.toContain('stale')
    expect(discarded).not.toHaveBeenCalled()
    expect(record).toHaveBeenCalledTimes(1)
  })

  it('blocks stale coverage at the last transport check without recording first use', async () => {
    const { chat, state, wire, record } = setup()
    state.preflight = () => { state.current = false }
    await expect(chat.sendMessage(room, text)).rejects.toThrow()
    expect(wire).toHaveLength(0)
    expect(record).not.toHaveBeenCalled()
  })

  it('never sends unsupported attachments in cleartext', async () => {
    const { chat, wire } = setup()
    await expect(chat.sendMessage(room, text, { attachment: { url: 'https://example.org/file', name: 'file', size: 2, mediaType: 'text/plain' } })).rejects.toThrow()
    expect(wire).toHaveLength(0)
  })

  it('serializes sends and rebuilds coverage for a retry with its original id', async () => {
    const { chat, wire, resolve, prepareOmemoRoomText } = setup()
    const sent = await Promise.all([chat.sendMessage(room, 'first'), chat.sendMessage(room, 'second')])
    await chat.resendMessage(room, 'first', sent[0], undefined, undefined, undefined, true)
    expect(resolve).toHaveBeenCalledTimes(3)
    expect(prepareOmemoRoomText).toHaveBeenCalledTimes(3)
    expect(wire.map(s => s.attrs.id)).toEqual([...sent, sent[0]])
    expect(wire.every(s => s.attrs.type === 'groupchat')).toBe(true)
  })

  it('preserves the caller’s encryption requirement without a room pin', async () => {
    const { chat, wire, state } = setup()
    state.pinned = false
    await expect(chat.sendMessage(room, text, { requireOmemoRoom: true }))
      .rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(wire).toHaveLength(0)
  })

  it('does not downgrade a protected retry after a pin is removed', async () => {
    const { chat, wire, state } = setup()
    state.pinned = false
    await expect(chat.resendMessage(room, text, 'old', undefined, undefined, undefined, true)).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(wire).toHaveLength(0)
  })
})

// Review finding: after room protection is turned off, editing a message sent encrypted must not
// publish its replacement text to the room in cleartext.
describe('room corrections', () => {
  const own = `${room}/testuser`
  const encryptedRow: RoomMessage = {
    type: 'groupchat', id: 'sent-1', originId: 'sent-1', stanzaId: undefined, occupantId: undefined,
    roomJid: room, from: own, nick: 'testuser', body: 'private text',
    timestamp: new Date('2027-01-01T10:00:00Z'), isOutgoing: true,
    securityContext: { protocolId: 'omemo:2', trust: 'tofu' },
  }
  const { securityContext: _, ...plainRow } = encryptedRow
  // Rows the store holds for the room, found by reference and the sender they were sent under.
  const storeRows = (stores: ReturnType<typeof setup>['stores'], rows: RoomMessage[]) => {
    const getMessageByReference = vi.fn(async (_room: string, reference: string, _additional: unknown, from: string) => {
      const found = rows.filter(row => row.from === from && (row.id === reference || row.originId === reference))
      return found.length === 1 ? found[0] : null
    })
    Object.assign(stores.room, { getMessageByReference })
    return getMessageByReference
  }

  it('refuses to correct an encrypted row once the room is no longer protected', async () => {
    const { chat, wire, state, stores } = setup()
    state.pinned = false
    const getMessageByReference = storeRows(stores, [encryptedRow])
    await expect(chat.sendCorrection(room, 'sent-1', 'edited private text')).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(getMessageByReference).toHaveBeenCalledWith(room, 'sent-1', [], own)
    expect(wire).toHaveLength(0)
  })

  // A client id can repeat across occupants; only our own row decides what the correction may disclose.
  it('refuses to correct our encrypted row when another occupant has a cleartext row with the same id', async () => {
    const { chat, wire, state, stores } = setup()
    state.pinned = false
    const theirs: RoomMessage = { ...plainRow, from: `${room}/bob`, nick: 'bob', isOutgoing: false, occupantId: 'occ-bob' }
    stores.room.getMessage.mockReturnValue(theirs)
    storeRows(stores, [encryptedRow, theirs])
    await expect(chat.sendCorrection(room, encryptedRow, 'edited private text')).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(wire).toHaveLength(0)
  })

  it.each([
    ['cannot be found', []],
    ['shares its id with another row of ours', [plainRow, { ...encryptedRow, originId: 'sent-2' }]],
  ])('refuses to correct a row that %s', async (_case, rows) => {
    const { chat, wire, state, stores } = setup()
    state.pinned = false
    storeRows(stores, rows)
    await expect(chat.sendCorrection(room, 'sent-1', 'edited text')).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(wire).toHaveLength(0)
  })

  it.each([
    ['sent by someone else under our nickname', { isOutgoing: false }],
    ['with another origin id than the selected row', { originId: 'other-origin' }],
    ['with another occupant id than the selected row', { occupantId: 'occ-other' }],
  ])('refuses to correct a cleartext row %s', async (_case, found) => {
    const { chat, wire, state, stores } = setup()
    state.pinned = false
    const selected: RoomMessage = { ...plainRow, occupantId: 'occ-me' }
    storeRows(stores, [{ ...selected, ...found }])
    await expect(chat.sendCorrection(room, selected, 'edited text')).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(wire).toHaveLength(0)
  })

  it('corrects a selected cleartext row that left the resident window under its own sender', async () => {
    const { chat, wire, state, stores } = setup()
    state.pinned = false
    const selected: RoomMessage = { ...plainRow, id: 'client-1', originId: 'origin-1', from: `${room}/oldnick`, nick: 'oldnick' }
    const getMessageByReference = storeRows(stores, [selected])
    await chat.sendCorrection(room, selected, 'edited public text')
    expect(getMessageByReference).toHaveBeenCalledWith(room, 'client-1', [], `${room}/oldnick`)
    expect(wire).toHaveLength(1)
    expect(wire[0].getChild('replace')?.attrs.id).toBe('origin-1')
    expect(wire[0].getChildText('body')).toBe('edited public text')
  })

  it('corrects our cleartext row in the room even when another occupant whispered with the same id', async () => {
    const { chat, wire, state, stores } = setup()
    state.pinned = false
    stores.room.getMessage.mockReturnValue({ ...plainRow, from: `${room}/bob`, nick: 'bob', isOutgoing: false, isPrivate: true, whisperWith: 'bob' })
    storeRows(stores, [plainRow])
    await chat.sendCorrection(room, 'sent-1', 'edited public text')
    expect(wire).toHaveLength(1)
    expect(wire[0].attrs).toMatchObject({ to: room, type: 'groupchat' })
    expect(wire[0].getChildText('body')).toBe('edited public text')
  })

  it('accepts no correction while the room is protected', async () => {
    const { chat, wire, stores } = setup()
    storeRows(stores, [plainRow])
    await expect(chat.sendCorrection(room, 'sent-1', 'edited text')).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(wire).toHaveLength(0)
  })

  it('writes no correction when the room becomes protected while the original is looked up', async () => {
    const { chat, wire, state, stores } = setup()
    state.pinned = false
    Object.assign(stores.room, { getMessageByReference: vi.fn(async () => { state.pinned = true; return plainRow }) })
    await expect(chat.sendCorrection(room, 'sent-1', 'edited text')).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(wire).toHaveLength(0)
  })
})
