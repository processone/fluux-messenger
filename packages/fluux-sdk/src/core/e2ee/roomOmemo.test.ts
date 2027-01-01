import 'fake-indexeddb/auto'
import { roomStore } from '../../stores/roomStore'
import { _resetDBForTesting, saveMessage } from '../../utils/messageCache'
import { setStorageScopeJid } from '../../utils/storageScope'
import { xml } from '@xmpp/client'
import { expect, it, vi } from 'vitest'
import { createMockRoom, createMockStores } from '../test-utils'
import type { E2EEManager } from './E2EEManager'
import { decryptStanzaInPlace, readStashedEncryptedPayload } from './stanzaDecrypt'
import { NS_MUC_USER, NS_STANZA_ID } from '../namespaces'

const room = 'team@conference.example.org'
const author = 'author@example.org'
function setup(version = 'omemo2') {
  const stanza = xml('message', { from: room + '/nick', type: 'groupchat', id: 'm' },
    xml('body', {}, 'public fallback'), xml('encrypted', { xmlns: version === 'legacy' ? 'eu.siacs.conversations.axolotl' : 'urn:xmpp:omemo:2' }, 'sealed'),
    xml('stanza-id', { xmlns: NS_STANZA_ID, by: room, id: 'archive' }))
  const plugin = { descriptor: { id: 'omemo:2' } }
  const decrypt = vi.fn(async () => ({
    plaintext: new TextEncoder().encode('private text'),
    securityContext: { protocolId: 'omemo:2', trust: 'tofu', authenticatedDevice: { jid: author, deviceId: '1', fingerprint: 'fp' } },
  }))
  const manager = {
    getAccountJid: () => 'me@example.org', roomOmemo: true,
    claimInbound: (el: { name: string }) => el.name === 'encrypted' ? { plugin, payload: { stanzaElement: el } } : null,
    decryptArchive: decrypt, decryptInbound: decrypt,
  } as unknown as E2EEManager
  return { stanza, manager, decrypt }
}

// Private room OMEMO is desktop-only: a phone registers the OMEMO plugin for direct chats, and room text keeps its fallback body.
it.each([['live', 'omemo2'], ['archive', 'legacy']] as const)(
  'reads %s %s room ciphertext as unsupported where the host does not offer room OMEMO', async (source, version) => {
    const { stanza, manager, decrypt } = setup(version)
    Object.assign(manager, { roomOmemo: false })
    stanza.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: author })))
    const result = await decryptStanzaInPlace(stanza, manager, room, source)
    expect(decrypt).not.toHaveBeenCalled()
    expect(result.unsupportedEncryption?.namespace).toBe(version === 'legacy' ? 'eu.siacs.conversations.axolotl' : 'urn:xmpp:omemo:2')
    expect(stanza.getChildText('body')).toBe('public fallback')
    expect(readStashedEncryptedPayload(stanza)).toBeUndefined()
  })

it('uses current presence instead of an author supplied by a live message', async () => {
  const { stanza, manager, decrypt } = setup()
  const stores = createMockStores()
  const joined = createMockRoom(room, { joined: true })
  joined.occupants.set('nick', { nick: 'nick', jid: author, affiliation: 'member', role: 'participant' })
  stores.room.getRoom.mockReturnValue(joined)
  stanza.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: manager.getAccountJid() })))
  await decryptStanzaInPlace(stanza, manager, room, 'live', { roomStore: stores.room })
  expect(decrypt).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ roomSender: author }))
})

it('leaves archived room ciphertext retryable without an archived real JID', async () => {
  const { stanza, manager, decrypt } = setup()
  const result = await decryptStanzaInPlace(stanza, manager, room, 'archive')
  expect(decrypt).not.toHaveBeenCalled()
  expect(stanza.getChildText('body')).not.toBe('public fallback')
  expect(result.contentAvailability?.state).toBe('waiting')
  expect(readStashedEncryptedPayload(stanza)).toContain('sealed')
})

it('uses the archived real JID and a room target, independent of current occupants', async () => {
  const { stanza, manager, decrypt } = setup()
  stanza.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: author + '/resource' })))
  await decryptStanzaInPlace(stanza, manager, room, 'archive')
  expect(decrypt).toHaveBeenCalledWith(expect.anything(), { kind: 'muc', room, participants: [] },
    expect.objectContaining({ roomSender: author, presenceHidden: true }))
  expect(stanza.getChildText('body')).toBe('private text')
})

it('opens overlapping copies of the same room archive entry once', async () => {
  const { stanza, manager, decrypt } = setup()
  const copy = setup().stanza
  await Promise.all([stanza, copy].map(async message => {
    message.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: author })))
    await decryptStanzaInPlace(message, manager, room, 'archive')
    expect(message.getChildText('body')).toBe('private text')
  }))
  expect(decrypt).toHaveBeenCalledTimes(1)
})

it('restores a previously authenticated room row by archive ID without reopening the session', async () => {
  const { stanza, manager, decrypt } = setup()
  stanza.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: author })))
  setStorageScopeJid(manager.getAccountJid())
  try {
    await saveMessage('room', {
      type: 'groupchat', from: room + '/nick', nick: 'nick', id: 'm', isOutgoing: false,
      originId: undefined, occupantId: undefined, roomJid: room, stanzaId: 'archive', body: 'saved text', timestamp: new Date(),
      securityContext: { protocolId: 'omemo:2', trust: 'tofu', authenticatedDevice: { jid: author, deviceId: '1', fingerprint: 'fp' } },
    })
    _resetDBForTesting()
    await decryptStanzaInPlace(stanza, manager, room, 'archive', { roomStore: roomStore.getState() })
    expect(decrypt).not.toHaveBeenCalled()
    expect(stanza.getChildText('body')).toBe('saved text')
  } finally {
    _resetDBForTesting()
    setStorageScopeJid(null)
  }
})

// A saved row is reused only for the author it was authenticated for, so another member's entry cannot borrow its text.
it('opens a room archive entry again when its saved row was authenticated for another author', async () => {
  const { stanza, manager, decrypt } = setup()
  // The message cache keeps rows between tests, so this entry has its own IDs.
  stanza.attrs.id = 'm-other'
  stanza.getChild('stanza-id', NS_STANZA_ID)!.attrs.id = 'archive-other'
  stanza.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: author })))
  setStorageScopeJid(manager.getAccountJid())
  try {
    await saveMessage('room', {
      type: 'groupchat', from: room + '/nick', nick: 'nick', id: 'm-other', isOutgoing: false,
      originId: undefined, occupantId: undefined, roomJid: room, stanzaId: 'archive-other', body: 'saved text', timestamp: new Date(),
      securityContext: { protocolId: 'omemo:2', trust: 'tofu', authenticatedDevice: { jid: 'other@example.org', deviceId: '2', fingerprint: 'fp2' } },
    })
    _resetDBForTesting()
    await decryptStanzaInPlace(stanza, manager, room, 'archive', { roomStore: roomStore.getState() })
    expect(decrypt).toHaveBeenCalledOnce()
    expect(stanza.getChildText('body')).toBe('private text')
  } finally {
    _resetDBForTesting()
    setStorageScopeJid(null)
  }
})

it.each(['legacy', 'omemo2'])('offers %s repair only for a live author and waits for confirmation', async version => {
  const stores = createMockStores()
  const joined = createMockRoom(room, { joined: true })
  joined.omemoEligible = true
  joined.occupants.set('nick', { nick: 'nick', jid: author, affiliation: 'member', role: 'participant' })
  stores.room.getRoom.mockReturnValue(joined)
  const { manager } = setup(version)
  const senderDevice = { jid: author, deviceId: '7', version }
  const offer = vi.fn()
  Object.assign(manager, { sessionRepairs: { offer } })
  manager.decryptInbound = manager.decryptArchive = vi.fn().mockResolvedValue({
    status: 'broken-session', senderDevice, securityContext: { protocolId: 'omemo:2', trust: 'untrusted' },
  })
  manager.repairSession = vi.fn().mockResolvedValue(true)
  manager.getDiagnosticLogger = vi.fn().mockReturnValue({ warn: vi.fn() })
  const options = { roomStore: stores.room, canRepairRoomSession: (jid: string) => jid === author }
  const archive = setup(version).stanza
  archive.children.push(xml('x', { xmlns: NS_MUC_USER }, xml('item', { jid: author })))
  await decryptStanzaInPlace(archive, manager, room, 'archive', options)
  await decryptStanzaInPlace(setup(version).stanza, manager, room, 'live', { ...options, canRepairRoomSession: () => false })
  expect(offer).not.toHaveBeenCalled()
  await decryptStanzaInPlace(setup(version).stanza, manager, room, 'live', options)
  expect(manager.repairSession).not.toHaveBeenCalled()
  expect(offer).toHaveBeenCalledExactlyOnceWith(room, senderDevice, expect.any(Function))
})
