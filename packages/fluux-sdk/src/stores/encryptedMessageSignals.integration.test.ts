/**
 * A reaction or retraction changes a message without showing who sent it, so on
 * an encrypted message it counts only when it was encrypted itself, or when its
 * author has a device that cannot encrypt one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { chatStore } from './chatStore'
import { savedStore } from './savedStore'
import { buildSavedMessage } from '../utils/savedMessageBuilder'
import { DeferredDecryptEngine } from '../core/e2ee/deferredDecrypt'
import type { E2EEManager } from '../core/e2ee'
import { serialize as serializePayloadEnvelope } from '../core/e2ee/payloadEnvelope'
import { createDefaultStoreBindings } from '../core/defaultStoreBindings'
import type { Message, MessageSecurityContext } from '../core/types'
import { resolveCorrectionUpdates } from '../core/types/message-internal'
import * as cache from '../utils/messageCache'
import { _clearRetractedIdentitiesForTesting } from '../utils/retractedIdentities'
import {
  OWN, PEER, authenticatedDevice, harness, managerWithPlugin, original, resident, settle, stored,
  setUpEncryptedConversation, tearDownEncryptedConversation, verified,
} from './encryptedConversation.testHelpers'

const DUMMY = 'urn:fluux:e2ee-dummy:0'
const LEGACY = 'eu.siacs.conversations.axolotl'
const locked = '<message><encrypted xmlns="urn:xmpp:omemo:2"/></message>'
const signals = {
  reaction: () => xml('reactions', { xmlns: 'urn:xmpp:reactions:0', id: 'enc-1' }, xml('reaction', {}, '👍')),
  retraction: () => xml('retract', { xmlns: 'urn:xmpp:message-retract:1', id: 'enc-1' }),
}
type Signal = keyof typeof signals
type Route = 'live' | 'archive'
const each = (Object.keys(signals) as Signal[]).flatMap(signal => (['live', 'archive'] as Route[]).map(route => ({ signal, route })))

const message = (from: string, ...children: Element[]) =>
  xml('message', { from: `${from}/web`, to: from === OWN ? PEER : OWN, type: 'chat', id: 'signal-1' }, ...children)
const cleartext = (signal: Signal, from = PEER) => message(from, signals[signal]())
const plain = (...payload: Element[]) =>
  xml('plain', { xmlns: DUMMY }, Buffer.from(serializePayloadEnvelope(payload)).toString('base64'))
const encrypted = (signal: Signal) => message(PEER, plain(signals[signal]()))

async function hold(extra: Partial<Message>, onScreen = true) {
  await cache.saveMessages('chat', [original(extra)])
  if (onScreen) await chatStore.getState().loadMessagesFromCache(PEER)
}

async function receive(stanza: Element, route: Route, manager: E2EEManager | null = null) {
  const h = harness(manager)
  if (route === 'live') {
    h.chat.handle(stanza)
    await h.chat.whenLiveDecryptsSettled()
  } else {
    h.serve([{ id: 'arch-2', message: stanza }])
    await h.mam.queryArchive({ with: PEER, before: '' })
  }
  await settle()
  return h
}

async function retry(manager: E2EEManager) {
  const stores = createDefaultStoreBindings()
  await new DeferredDecryptEngine({ getManager: () => manager, getStores: () => stores, getOwnBareJid: () => OWN, cache, updateSearchIndex: async () => {} })
    .retryForPeer(PEER)
  await settle()
}

const target = async () => (await stored()).find(row => row.id === 'enc-1')!
const onScreen = () => resident().find(row => row.id === 'enc-1')!

function expectIntact(row: Message, body = 'genuine') {
  expect(row).toMatchObject({ body })
  expect(row.isRetracted).toBeFalsy()
  expect(row.reactions).toBeUndefined()
}
function expectApplied(signal: Signal, row: Message, from = PEER) {
  if (signal === 'reaction') expect(row.reactions).toEqual({ '👍': [from] })
  else expect(row.isRetracted).toBe(true)
}

beforeEach(setUpEncryptedConversation)
afterEach(tearDownEncryptedConversation)

describe.each([['OpenPGP', verified('openpgp')], ['OMEMO 2', verified('omemo:2')]])('a cleartext signal for a message encrypted with %s', (_name, securityContext) => {
  it.each(each)('leaves the message on screen and in the cache alone ($signal, $route)', async ({ signal, route }) => {
    await hold({ securityContext })
    await receive(cleartext(signal), route)
    expectIntact(onScreen())
    expectIntact(await target())
    expect((await stored()).map(row => row.id)).toEqual(['enc-1'])
  })

  it.each(each)('leaves a message that is only in the cache alone, also once it is shown ($signal, $route)', async ({ signal, route }) => {
    await hold({ securityContext }, false)
    await receive(cleartext(signal), route)
    expectIntact(await target())
    await chatStore.getState().loadMessagesFromCache(PEER)
    await settle()
    expectIntact(onScreen())
    expectIntact(await target())
  })

  it.each(each)('leaves a message that arrives after it alone ($signal, $route)', async ({ signal, route }) => {
    await receive(cleartext(signal), route)
    chatStore.getState().addMessage(original({ securityContext }))
    await settle()
    expectIntact(onScreen())
    expectIntact(await target())
  })

  it('never shows a forged reaction, not even until the cache is read', async () => {
    await hold({ securityContext })
    chatStore.getState().updateReactions(PEER, 'enc-1', PEER, ['👍'], undefined, true)
    expectIntact(onScreen())
  })

  it.each(Object.keys(signals) as Signal[])('leaves a message on the same archive page alone (%s)', async signal => {
    const manager = await managerWithPlugin()
    const { mam, serve } = harness(manager)
    const text = message(PEER, plain(xml('body', {}, 'genuine')))
    text.attrs.id = 'enc-1'
    serve([{ id: 'arch-1', message: text }, { id: 'arch-2', message: cleartext(signal) }])
    await mam.queryArchive({ with: PEER, before: '' })
    await settle()
    expectIntact(onScreen())
    expectIntact(await target())
  })

  it.each(each)('leaves our own message alone when forged in our name ($signal, $route)', async ({ signal, route }) => {
    await hold({ from: OWN, isOutgoing: true, securityContext })
    await receive(cleartext(signal, OWN), route)
    expectIntact(onScreen())
    expectIntact(await target())
  })
})

describe('a cleartext retraction for a message that has not arrived', () => {
  it('does not stop an authenticated one from deleting it', async () => {
    const { chat } = await receive(cleartext('retraction'), 'live', await managerWithPlugin())
    chat.handle(encrypted('retraction'))
    await chat.whenLiveDecryptsSettled()
    chatStore.getState().addMessage(original({ securityContext: verified('dummy-plaintext') }))
    await settle()
    expect(onScreen().isRetracted).toBe(true)
    expect((await target()).isRetracted).toBe(true)
  })

  it('does not erase an encrypted edit waiting for the same message', async () => {
    const edit = message(PEER, plain(xml('body', {}, 'corrected'), xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'enc-1' })))
    edit.attrs.id = 'edit-1'
    const { mam, serve } = harness(await managerWithPlugin())
    serve([{ id: 'arch-3', message: edit }, { id: 'arch-2', message: cleartext('retraction') }])
    await mam.queryArchive({ with: PEER, before: '' })
    await settle()
    await cache.saveMessages('chat', [original({ securityContext: verified('dummy-plaintext') })])
    expectIntact(await target(), 'corrected')
  })
})

describe('a signal added outside the payload of an encrypted message', () => {
  it.each(each)('changes nothing and leaves the message readable ($signal, $route)', async ({ signal, route }) => {
    await hold({ securityContext: verified('dummy-plaintext') })
    const stanza = message(PEER, signals[signal](), plain(xml('body', {}, 'another genuine text')))
    await receive(stanza, route, await managerWithPlugin())
    expectIntact(await target())
    expect((await stored()).find(row => row.id === 'signal-1')).toMatchObject({ body: 'another genuine text' })
  })
})

describe('an encrypted signal', () => {
  const securityContext = verified('dummy-plaintext')

  it.each(each.flatMap(item => [true, false].map(shown => ({ ...item, shown }))))(
    'is applied when its author is trusted ($signal, $route, on screen: $shown)', async ({ signal, route, shown }) => {
      await hold({ securityContext }, shown)
      await receive(encrypted(signal), route, await managerWithPlugin('tofu'))
      expectApplied(signal, await target())
      if (shown) expectApplied(signal, onScreen())
    })

  it.each(each)('is refused when it comes from a device the user has not trusted ($signal, $route)', async ({ signal, route }) => {
    await hold({ securityContext })
    await receive(encrypted(signal), route, await managerWithPlugin('untrusted', { authenticatedDevice }))
    expectIntact(onScreen())
    expectIntact(await target())
  })

  it.each(each)('waits until its signature can be checked, then is applied ($signal, $route)', async ({ signal, route }) => {
    await hold({ securityContext })
    await receive(encrypted(signal), route, await managerWithPlugin('untrusted'))
    expectIntact(onScreen())
    expectIntact(await target())
    await retry(await managerWithPlugin('untrusted'))
    expectIntact(await target())
    await retry(await managerWithPlugin('verified'))
    expectApplied(signal, await target())
    expect((await stored()).map(row => row.id)).toEqual(['enc-1'])
  })

  it.each(each)('is refused when a retry finds it comes from an untrusted device ($signal, $route)', async ({ signal, route }) => {
    await hold({ securityContext })
    const locked = await managerWithPlugin()
    for (const method of ['decryptInbound', 'decryptArchive'] as const) vi.spyOn(locked, method).mockRejectedValue(new Error('key locked'))
    await receive(encrypted(signal), route, locked)
    await retry(await managerWithPlugin('untrusted', { authenticatedDevice }))
    expectIntact(await target())
    expect((await stored()).map(row => row.id)).toEqual(['enc-1'])
  })
})

describe('a cleartext signal from someone whose device can only encrypt text', () => {
  const securityContext: MessageSecurityContext = { ...verified('omemo:2'), cleartextSignalsFrom: [PEER] }

  it.each(each.flatMap(item => [true, false].map(shown => ({ ...item, shown }))))(
    'is applied ($signal, $route, on screen: $shown)', async ({ signal, route, shown }) => {
      await hold({ securityContext }, shown)
      await receive(cleartext(signal), route)
      expectApplied(signal, await target())
      if (shown) expectApplied(signal, onScreen())
    })

  it.each(each)('does not vouch for the other side of the conversation ($signal, $route)', async ({ signal, route }) => {
    await hold({ from: OWN, isOutgoing: true, securityContext })
    await receive(cleartext(signal, OWN), route)
    expectIntact(await target())
  })

  it.each(each)('is applied to a legacy message still waiting for decryption ($signal, $route)', async ({ signal, route }) => {
    await hold({ body: '[encrypted]', encryptedPayload: `<message from="${PEER}"><encrypted xmlns="${LEGACY}"/></message>` })
    await receive(cleartext(signal), route)
    expectApplied(signal, await target())
  })

  it.each(each)('is not assumed from a legacy envelope beside another one ($signal, $route)', async ({ signal, route }) => {
    await hold({ body: '[encrypted]', encryptedPayload: `<message from="${PEER}"><encrypted xmlns="${LEGACY}"/><encrypted xmlns="urn:xmpp:omemo:2"/></message>` })
    await receive(cleartext(signal), route)
    expectIntact(await target(), '[encrypted]')
  })

  it('still counts after the message is edited', () => {
    expect(resolveCorrectionUpdates(original({ securityContext }), { body: 'corrected', isEdited: true, securityContext: verified('omemo:2'),
      correctionRevision: { ids: ['id:edit-1'], supersedes: [] } })).toMatchObject({ body: 'corrected', securityContext })
  })

  it('is recorded on the messages we send and receive', async () => {
    const manager = await managerWithPlugin('verified', { cleartextSignalsFrom: [PEER] })
    const plugin = manager.getPlugin('dummy-plaintext')!
    const encrypt = plugin.encrypt.bind(plugin)
    vi.spyOn(plugin, 'encrypt').mockImplementation(async (...args) => ({ ...await encrypt(...args), cleartextSignalsFrom: [PEER] }))
    const { chat } = harness(manager)
    await chat.sendMessage(PEER, 'sent')
    chat.handle(message(PEER, plain(xml('body', {}, 'received'))))
    await chat.whenLiveDecryptsSettled()
    await settle()
    const rows = await stored()
    expect(rows.map(row => [row.body, row.securityContext?.cleartextSignalsFrom])).toEqual(
      expect.arrayContaining([['sent', [PEER]], ['received', [PEER]]]))
  })
})

describe('a cleartext signal for a cleartext message', () => {
  it.each(each)('is applied ($signal, $route)', async ({ signal, route }) => {
    await hold({})
    await receive(cleartext(signal), route)
    expectApplied(signal, onScreen())
    expectApplied(signal, await target())
  })
})

describe('a forged cleartext message that shares the id of an encrypted one', () => {
  const twin = (extra: Partial<Message> = {}) => original({ stanzaId: 'forged-1', body: 'forged', securityContext: undefined, ...extra })
  const genuine = async () => (await stored()).find(row => row.securityContext)

  it.each([
    { route: 'live', stanzaId: 'forged-1' }, { route: 'archive', stanzaId: 'forged-1' },
    { route: 'live', stanzaId: undefined }, { route: 'archive', stanzaId: undefined },
  ] as const)('does not take the cached encrypted one with it when it is retracted ($route, archive id $stanzaId)', async ({ route, stanzaId }) => {
    await hold({ securityContext: verified('openpgp') }, false)
    chatStore.getState().addMessage(twin({ stanzaId }))
    await receive(cleartext('retraction'), route)
    expectIntact((await genuine())!)
    // Another delivery of the encrypted message must not meet the record of that retraction.
    await cache.saveMessages('chat', [original({ securityContext: verified('openpgp') })])
    expectIntact((await genuine())!)
  })

  const legacyEnvelope = '<message xmlns="jabber:client"><encrypted xmlns="eu.siacs.conversations.axolotl"><header sid="1"/></encrypted></message>'
  it.each([
    ['a legacy OMEMO envelope', { body: '', encryptedPayload: legacyEnvelope, contentAvailability: { state: 'waiting' } }],
    ['an unsupported encryption marker', { body: '', unsupportedEncryption: { namespace: 'urn:example:unknown', name: 'Unknown' } }],
    ['a content state alone', { contentAvailability: { state: 'waiting' } }],
  ] as [string, Partial<Message>][])('is not taken for an encrypted one because it carries %s', async (_marker, marker) => {
    await hold({ securityContext: verified('openpgp') }, false)
    chatStore.getState().addMessage(twin({ stanzaId: undefined, ...marker }))
    await receive(cleartext('retraction'), 'live')
    expectIntact((await genuine())!)
    await cache.saveMessages('chat', [original({ securityContext: verified('openpgp') })])
    expectIntact((await genuine())!)
  })

  it.each([true, false])('is not taken for an encrypted one that refuses cleartext signals when it accepts them itself (loaded: %s)', async loaded => {
    await hold({ securityContext: verified('omemo:2') }, loaded)
    chatStore.getState().addMessage(twin({ body: 'relabelled', stanzaId: undefined, securityContext: { ...verified('omemo:2'), cleartextSignalsFrom: [PEER] } }))
    await settle()
    await receive(cleartext('retraction'), 'live')
    expectIntact((await stored()).find(row => row.stanzaId === 'arch-1')!)
  })

  it.each([
    ['a contact', PEER, {}],
    ['us', OWN, { isOutgoing: true, from: OWN }],
  ])('leaves a deleted message from %s deleted when it is delivered again', async (_who, _jid, sender) => {
    const row = original({ ...sender, securityContext: { ...verified('omemo:2'), cleartextSignalsFrom: [PEER] } })
    await cache.saveMessages('chat', [row])
    await cache.saveMessages('chat', [{ ...row, isRetracted: true, retractedAt: new Date() }])
    await cache.saveMessages('chat', [row])
    expect((await stored())[0]).toMatchObject({ isRetracted: true, body: '' })
  })

  it('does not redirect its retraction to the encrypted one whose archive id it took as its own id', async () => {
    await hold({ securityContext: verified('openpgp') })
    chatStore.getState().addMessage(twin({ id: 'arch-1' }))
    await settle()
    expect(resident()).toHaveLength(2)
    const update = vi.spyOn(chatStore.getState(), 'updateMessage')
    await receive(message(PEER, xml('retract', { xmlns: 'urn:xmpp:message-retract:1', id: 'arch-1' })), 'live')
    // The binding may apply this later, against other rows: it carries who was checked and how.
    expect(update).toHaveBeenCalledWith(PEER, expect.objectContaining({ id: 'arch-1', from: PEER, unauthenticated: true }),
      expect.objectContaining({ isRetracted: true }))
    update.mockRestore()
    expectIntact(resident().find(row => row.securityContext)!)
    expectIntact((await genuine())!)
  })

  it('does not take the encrypted one with it when both are held', async () => {
    await hold({ securityContext: verified('openpgp') })
    chatStore.getState().addMessage(twin())
    await settle()
    for (const id of ['enc-1', 'forged-1']) {
      const retraction = message(PEER, xml('retract', { xmlns: 'urn:xmpp:message-retract:1', id }))
      await receive(retraction, 'live')
    }
    expectIntact((await genuine())!)
    chatStore.getState().addMessage(original({ securityContext: verified('openpgp') }))
    await settle()
    expectIntact((await genuine())!)
  })

  it.each(each.flatMap(entry => [true, false].map(loaded => ({ ...entry, loaded }))))(
    'does not pass its own $signal on when an archive page repeats every id ($route, loaded $loaded)', async ({ signal, route, loaded }) => {
      const manager = await managerWithPlugin()
      await hold({ securityContext: verified('openpgp'), ownArchiveId: 'arch-1', ownArchiveBy: OWN } as Partial<Message>, loaded)
      const { mam, chat, serve } = harness(manager)
      const forged = message(PEER, xml('body', {}, 'forged'))
      forged.attrs.id = 'enc-1'
      if (route === 'archive') {
        serve([{ id: 'arch-1', message: forged }, { id: 'arch-2', message: cleartext(signal) }])
        await mam.queryArchive({ with: PEER, before: '' })
      } else {
        chat.handle(forged)
        await settle()
        chat.handle(cleartext(signal))
      }
      await settle()
      expectIntact((await genuine())!)
      chatStore.setState({ messages: new Map() })
      await chatStore.getState().loadMessagesFromCache(PEER)
      await settle()
      expectIntact(onScreen())
    })

  it('does not clear the saved copy of the encrypted one, now or when the list is read again', async () => {
    const saved = buildSavedMessage(original({ securityContext: verified('openpgp'), originId: 'origin-1', contentAvailability: { state: 'ready' } }), OWN)
    savedStore.getState().reset()
    savedStore.getState().save(saved)
    chatStore.getState().addMessage(twin({ originId: 'origin-1' }))
    await settle()
    await receive(cleartext('retraction'), 'live')
    expect(resident()[0].isRetracted).toBe(true)
    expect(savedStore.getState().entries[saved.id]).toMatchObject({ text: 'genuine' })
    savedStore.getState().reset()
    savedStore.getState().reconcileFetch([saved])
    expect(savedStore.getState().entries[saved.id]).toMatchObject({ text: 'genuine' })
  })

  it.each([true, false])('does not lend its retraction when it left memory before it was applied (encrypted one loaded: %s)', async loaded => {
    await hold({ securityContext: verified('openpgp') }, loaded)
    const selected = { id: 'enc-1', stanzaId: undefined, originId: undefined, from: PEER, unauthenticated: true }
    chatStore.getState().updateMessage(PEER, selected, { isRetracted: true, retractedAt: new Date() })
    await settle()
    expectIntact((await genuine())!)
  })

  it('does not pass its retraction on after its text was erased', async () => {
    await cache.saveMessages('chat', [twin({ stanzaId: undefined, isRetracted: true, retractedAt: new Date() })])
    expect((await target()).body).toBe('')
    _clearRetractedIdentitiesForTesting()
    await cache.saveMessages('chat', [original({ securityContext: verified('openpgp') })])
    expectIntact((await genuine())!)
  })

  it.each([
    ['a contact on our message', PEER, OWN], ['us on a message of the contact', OWN, PEER],
  ])('does not pass on a cleartext reaction it accepted from %s', async (_what, reactor, from) => {
    const sender = { from, isOutgoing: from === OWN }
    const context = { ...verified('omemo:2'), cleartextSignalsFrom: [reactor] }
    await cache.saveMessages('chat', [original({ ...sender, securityContext: verified('omemo:2') })])
    await cache.saveMessages('chat', [twin({ ...sender, body: 'relabelled', stanzaId: undefined, securityContext: context, reactions: { '👍': [reactor] } })])
    expectIntact((await stored())[0])
  })

  it.each(['cache', 'archive page'])('keeps a cleartext reaction when the same message is delivered again unread (%s)', async route => {
    const context = { ...verified('omemo:2'), cleartextSignalsFrom: [PEER] }
    await cache.saveMessages('chat', [original({ securityContext: context, reactions: { '👍': [PEER] } })])
    const again = original({ body: '', encryptedPayload: locked, contentAvailability: { state: 'waiting' } })
    if (route === 'cache') await cache.saveMessages('chat', [again])
    else expect((await cache.reconcileHistoryMessages('chat', [again], () => []))[0]).toMatchObject({ reactions: { '👍': [PEER] } })
    expect((await stored())[0]).toMatchObject({ body: 'genuine', reactions: { '👍': [PEER] } })
  })

  it('keeps a cleartext retraction when the same message is delivered again unread', async () => {
    const context = { ...verified('omemo:2'), cleartextSignalsFrom: [PEER] }
    await cache.saveMessages('chat', [original({ securityContext: context, isRetracted: true, retractedAt: new Date() })])
    _clearRetractedIdentitiesForTesting()
    await cache.saveMessages('chat', [original({ body: '', encryptedPayload: locked, contentAvailability: { state: 'waiting' } })])
    expect((await stored())[0].isRetracted).toBe(true)
  })

  describe.each(Object.keys(signals) as Signal[])('from a relabelled copy whose author may send it in cleartext (%s)', signal => {
    const accepted = signal === 'reaction' ? { reactions: { '👍': [PEER] } } : { isRetracted: true, retractedAt: new Date() }
    const copy = (extra: Partial<Message>) =>
      original({ body: 'relabelled', securityContext: { ...verified('omemo:2'), cleartextSignalsFrom: [PEER] }, ...accepted, ...extra })

    it.each([false, true].flatMap(edited => ['arch-1', undefined].flatMap(stanzaId => (['locked first', 'copy first', 'archive page'] as const)
      .map(route => ({ edited, stanzaId, route })))))('does not reach a message that was still unread ($route, edited $edited, archive id $stanzaId)', async ({ edited, stanzaId, route }) => {
      const edit = edited ? { isEdited: true, originalBody: 'before' } : {}
      const unread = original({ body: '', encryptedPayload: locked, contentAvailability: { state: 'waiting' }, ...edit })
      if (route === 'archive page') {
        await cache.saveMessages('chat', [copy({ stanzaId })])
        const [row] = await cache.reconcileHistoryMessages('chat', [unread], () => [])
        // The signal may stay with the readable copy, never with the ciphertext.
        if (row.encryptedPayload || edited) expectIntact(row, '')
      } else {
        for (const row of route === 'locked first' ? [unread, copy({ stanzaId })] : [copy({ stanzaId }), unread]) await cache.saveMessages('chat', [row])
      }
      _clearRetractedIdentitiesForTesting()
      await cache.saveMessages('chat', [original({ securityContext: verified('omemo:2'), ...edit })])
      expectIntact((await stored())[0])
    })
  })

  it('does not pass on a reaction it already carries', async () => {
    await hold({ securityContext: verified('openpgp') }, false)
    await cache.saveMessages('chat', [twin({ stanzaId: undefined, reactions: { '👍': [PEER] } })])
    expectIntact((await genuine())!)
  })

  it('still keeps a message deleted by an encrypted retraction deleted when it is delivered again', async () => {
    const manager = await managerWithPlugin()
    await hold({ securityContext: verified('dummy-plaintext') })
    await receive(encrypted('retraction'), 'live', manager)
    await cache.deleteMessage('chat', PEER, 'enc-1', PEER)
    chatStore.setState({ messages: new Map() })
    chatStore.getState().addMessage(original({ securityContext: verified('dummy-plaintext') }))
    await settle()
    expect((await target()).isRetracted).toBe(true)
  })
})
