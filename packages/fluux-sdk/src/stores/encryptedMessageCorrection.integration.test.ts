/**
 * An edit replaces the text shown beside a message's lock, so an edit of an
 * encrypted message counts only when it was encrypted itself. These tests drive
 * the real Chat and MAM modules, store bindings, chat store and message cache.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { xml, type Element } from '@xmpp/client'
import { parse as ltxParse } from 'ltx'
import { chatStore } from './chatStore'
import { createStoreBindings, type StoreRefs } from '../bindings/storeBindings'
import type { SDKEventSource } from '../core/types/eventSource'
import { Chat } from '../core/modules/Chat'
import { MAM } from '../core/modules/MAM'
import type { ModuleDependencies } from '../core/modules/BaseModule'
import { createPresenceReader } from '../core/presenceReader'
import { E2EEEncryptionRequiredError, E2EEManager, InMemoryStorageBackend, type XMPPPrimitives } from '../core/e2ee'
import { serialize as serializePayloadEnvelope } from '../core/e2ee/payloadEnvelope'
import { DummyPlaintextPlugin } from '../core/e2ee/DummyPlaintextPlugin'
import { DeferredDecryptEngine } from '../core/e2ee/deferredDecrypt'
import { createDefaultStoreBindings } from '../core/defaultStoreBindings'
import { roomStore } from './roomStore'
import { connectionStore } from './connectionStore'
import { rosterStore } from './rosterStore'
import type { SDKEvents } from '../core/types/sdk-events'
import type { Message, MessageSecurityContext } from '../core/types'
import { resolveCorrectionUpdates, type StoredMessage } from '../core/types/message-internal'
import * as cache from '../utils/messageCache'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { _resetForTesting } from './shared/throttledStorage'
import { _clearAllTransientForTesting } from './shared/transientUnread'

const OWN = 'alice@example.org'
const PEER = 'bob@example.org'
const authenticatedDevice = { jid: PEER, deviceId: '7', fingerprint: 'ab'.repeat(32) }
const verified = (protocolId: string): MessageSecurityContext => ({ protocolId, trust: 'verified' })

const original = (extra: Partial<Message> = {}): Message => ({
  type: 'chat', id: 'enc-1', stanzaId: 'arch-1', originId: undefined, conversationId: PEER, from: PEER,
  body: 'genuine', timestamp: new Date('2026-12-20T10:00:00Z'), isOutgoing: false, ...extra,
})
const cleartextEdit = (body = 'forged') => xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id: 'edit-1' },
  xml('body', {}, body), xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'enc-1' }))
const encryptedEdit = (body = 'corrected') => xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id: 'edit-1' },
  xml('plain', { xmlns: 'urn:fluux:e2ee-dummy:0' }, Buffer.from(serializePayloadEnvelope([
    xml('body', {}, body), xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'enc-1' })])).toString('base64')))

const resident = () => chatStore.getState().messages.get(PEER) ?? []
const stored = () => cache.getMessages('chat', PEER, {}) as Promise<StoredMessage[]>
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 50))

let detach: () => void

function harness(manager: E2EEManager | null = null) {
  const handlers = new Map<keyof SDKEvents, (payload: never) => void>()
  const source: SDKEventSource = {
    subscribe(event, handler) {
      handlers.set(event, handler as (payload: never) => void)
      return () => { handlers.delete(event) }
    },
  }
  detach = createStoreBindings(source, () => ({ chat: chatStore.getState(), room: roomStore.getState(),
    connection: connectionStore.getState(), roster: rosterStore.getState() }) as StoreRefs)
  const sent: Element[] = []
  const collectors = new Map<string, (stanza: Element) => void>()
  let archive: { id: string; message: Element }[] = []
  const deps: ModuleDependencies = {
    stores: createDefaultStoreBindings(),
    presence: createPresenceReader(),
    sendStanza: async stanza => { sent.push(stanza) },
    sendIQ: async iq => {
      const queryid = iq.getChild('query', 'urn:xmpp:mam:2')!.attrs.queryid
      for (const { id, message } of archive) {
        collectors.get(queryid)?.(xml('message', {}, xml('result', { xmlns: 'urn:xmpp:mam:2', queryid, id },
          xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
            xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-12-20T10:00:00Z' }), message))))
      }
      return xml('iq', { type: 'result' }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' }))
    },
    registerMAMCollector: (id, handler) => { collectors.set(id, handler); return () => { collectors.delete(id) } },
    getCurrentJid: () => `${OWN}/desktop`,
    getXmpp: () => null,
    getE2EEManager: () => manager,
    emit: () => {},
    emitSDK: (event, payload) => { handlers.get(event)?.(payload as never) },
  }
  const mam = new MAM(deps)
  return { chat: new Chat(deps, mam), mam, sent, serve: (entries: typeof archive) => { archive = entries } }
}

async function managerWithPlugin(trust: MessageSecurityContext['trust'] = 'verified', extra: Partial<MessageSecurityContext> = {}) {
  const manager = new E2EEManager({
    storage: new InMemoryStorageBackend(),
    account: { jid: OWN },
    xmpp: {
      sendStanza: async () => {}, queryDisco: async () => ({ features: [], identities: [] }), publishPEP: async () => {},
      retractPEP: async () => {}, deletePEP: async () => {}, queryPEP: async () => [], subscribePEP: () => ({ unsubscribe() {} }),
    } as XMPPPrimitives,
  })
  const plugin = new DummyPlaintextPlugin()
  const decrypt = plugin.decrypt.bind(plugin)
  vi.spyOn(plugin, 'decrypt').mockImplementation(async (...args) => {
    const result = await decrypt(...args)
    return { ...result, securityContext: { ...result.securityContext, trust, ...extra } }
  })
  await manager.register(plugin)
  return manager
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  _resetStorageScopeForTesting()
  cache._resetDBForTesting()
  setStorageScopeJid(OWN)
  _resetForTesting()
  _clearAllTransientForTesting()
  localStorage.clear()
  chatStore.setState({
    conversationEntities: new Map(), conversationMeta: new Map(), conversations: new Map(), messages: new Map(),
    activeConversationId: PEER, windowAtLiveEdge: new Map(), pendingRetractions: new Map(),
    conversationCoverage: new Map(), conversationGaps: new Map(), mamQueryStates: new Map(),
  })
  rosterStore.getState().setContacts([{ jid: PEER, name: 'Bob', subscription: 'both', groups: [], presence: 'online' }])
  chatStore.getState().addConversation({ id: PEER, type: 'chat', name: 'Bob', unreadCount: 0 })
})
afterEach(() => { detach?.(); _resetForTesting(); cache._resetDBForTesting() })

// Both OMEMO versions share one protocol id; only legacy rows carry a replay key.
describe.each<[string, MessageSecurityContext]>([
  ['OpenPGP', verified('openpgp')],
  ['OMEMO 2', verified('omemo:2')],
  ['legacy OMEMO', { ...verified('omemo:2'), legacyReplayKey: 'key-1' }],
])('a cleartext edit of a message encrypted with %s', (_name, securityContext) => {
  const intact = { body: 'genuine', securityContext }

  it('leaves the message on screen alone and appears as a separate, unencrypted message', async () => {
    await cache.saveMessages('chat', [original(intact)])
    await chatStore.getState().loadMessagesFromCache(PEER)
    harness().chat.handle(cleartextEdit())
    await settle()
    for (const rows of [resident(), await stored()]) {
      const target = rows.find(row => row.id === 'enc-1')
      expect(target).toMatchObject(intact)
      expect(target?.isEdited).toBeFalsy()
      const separate = rows.find(row => row.id === 'edit-1')
      expect(separate).toMatchObject({ body: 'forged' })
      expect(separate?.securityContext).toBeUndefined()
    }
  })

  it('leaves a message that is only in the cache alone and appears separately', async () => {
    await cache.saveMessages('chat', [original(intact)])
    harness().chat.handle(cleartextEdit())
    await settle()
    const rows = await stored()
    expect(rows.find(row => row.id === 'enc-1')).toMatchObject(intact)
    expect(rows.find(row => row.id === 'enc-1')?.isEdited).toBeFalsy()
    expect(rows.find(row => row.id === 'edit-1')).toMatchObject({ body: 'forged' })
    expect(rows.find(row => row.id === 'edit-1')?.securityContext).toBeUndefined()
  })

  it('does not change the message when it comes from the archive', async () => {
    await cache.saveMessages('chat', [original(intact)])
    await chatStore.getState().loadMessagesFromCache(PEER)
    chatStore.getState().updateLastMessagePreview(PEER, original(intact))
    const { mam, serve } = harness()
    serve([{ id: 'arch-2', message: cleartextEdit() }])
    await mam.queryArchive({ with: PEER, before: '' })
    await settle()
    expect(chatStore.getState().conversationMeta.get(PEER)?.lastMessage).toMatchObject(intact)
    expect(resident().find(row => row.id === 'enc-1')).toMatchObject(intact)
    expect((await stored()).find(row => row.id === 'enc-1')).toMatchObject(intact)
  })

  it('does not win when the archive also returns a cleartext copy of the message', async () => {
    await cache.saveMessages('chat', [original(intact)])
    await chatStore.getState().loadMessagesFromCache(PEER)
    const { mam, serve } = harness()
    serve([
      { id: 'arch-1', message: xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id: 'enc-1' }, xml('body', {}, 'genuine')) },
      { id: 'arch-2', message: cleartextEdit() },
    ])
    await mam.queryArchive({ with: PEER, before: '' })
    await settle()
    expect((await stored()).find(row => row.id === 'enc-1')).toMatchObject(intact)
    expect(resident().find(row => row.id === 'enc-1')).toMatchObject(intact)
  })
})

describe('a cleartext copy that reuses the ids of a decrypted message', () => {
  const revision = (id: string) => ({ ids: [`id:${id}`], supersedes: [], archiveTimestamp: Date.parse('2026-12-20T10:05:00Z') })
  const edited = { isEdited: true, correctionRevision: revision('edit-1') }
  const cases = {
    'the message itself': [{}, {}],
    'its last edit': [edited, edited],
    'another edit archived at the same instant': [edited, { isEdited: true, correctionRevision: revision('edit-2') }],
  }

  // Bodies sorting on both sides of the genuine one: ties must not be settled by comparing text.
  it.each(Object.keys(cases).flatMap(name => ['aaa forged', 'zzz forged'].flatMap(body => [true, false].map(genuineFirst =>
    ({ name: name as keyof typeof cases, body, genuineFirst })))))(
    'never wins over it: $name, "$body", genuine first $genuineFirst', async ({ name, body, genuineFirst }) => {
      const [held, copy] = cases[name]
      const genuine = original({ body: 'genuine', securityContext: verified('openpgp'), ...held })
      const forged = original({ body, ...copy })
      for (const row of genuineFirst ? [genuine, forged] : [forged, genuine]) await cache.saveMessages('chat', [row])
      const rows = await stored()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ body: 'genuine', securityContext: verified('openpgp') })
    })
})

describe('edits of encrypted messages', () => {
  it('shows no lock while an edit of a verified message is waiting for its own decryption', () => {
    expect(resolveCorrectionUpdates(original({ securityContext: verified('openpgp') }), { body: '[encrypted]', isEdited: true,
      securityContext: undefined, encryptedPayload: '<openpgp/>', correctionRevision: { ids: ['id:edit-1'], supersedes: [] },
    })).toMatchObject({ encryptedPayload: '<openpgp/>', securityContext: undefined })
  })

  it('shows no lock on a cleartext edit of a message that was never decrypted', async () => {
    await cache.saveMessages('chat', [original({ body: '[encrypted]', encryptedPayload: '<openpgp/>' })])
    await chatStore.getState().loadMessagesFromCache(PEER)
    harness().chat.handle(cleartextEdit())
    await settle()
    expect(resident()[0]).toMatchObject({ body: 'forged' })
    expect(resident()[0].securityContext).toBeUndefined()
  })

  it.each(['live', 'archive'])('applies an encrypted edit received %s and shows the trust of the edit', async route => {
    await cache.saveMessages('chat', [original({ securityContext: verified('dummy-plaintext') })])
    await chatStore.getState().loadMessagesFromCache(PEER)
    const { chat, mam, serve } = harness(await managerWithPlugin('tofu'))
    if (route === 'live') {
      chat.handle(encryptedEdit())
      await chat.whenLiveDecryptsSettled()
    } else {
      serve([{ id: 'arch-2', message: encryptedEdit() }])
      await mam.queryArchive({ with: PEER, before: '' })
    }
    await settle()
    const corrected = { body: 'corrected', isEdited: true, securityContext: { protocolId: 'dummy-plaintext', trust: 'tofu' } }
    expect(resident()).toHaveLength(1)
    expect(resident()[0]).toMatchObject(corrected)
    expect((await stored())[0]).toMatchObject(corrected)
  })

  it('still applies a cleartext edit to a cleartext message', async () => {
    await cache.saveMessages('chat', [original()])
    await chatStore.getState().loadMessagesFromCache(PEER)
    harness().chat.handle(cleartextEdit('typo fixed'))
    await settle()
    expect(resident()).toHaveLength(1)
    expect(resident()[0]).toMatchObject({ body: 'typo fixed', isEdited: true })
  })

  it('leaves an encrypted room message in the cache alone and reports the refusal', async () => {
    const roomJid = 'team@conference.example.org', from = `${roomJid}/bob`
    const intact = { body: 'genuine', securityContext: verified('omemo:2') }
    await cache.saveMessages('room', [{ type: 'groupchat', id: 'enc-1', stanzaId: undefined, originId: undefined, occupantId: undefined,
      roomJid, from, nick: 'bob', timestamp: new Date('2026-12-20T10:00:00Z'), isOutgoing: false, ...intact }])
    const result = await cache.applyCorrection('room', roomJid, 'enc-1', { body: 'forged', isEdited: true,
      correctionRevision: { ids: ['id:edit-1'], supersedes: [] } }, { actorJid: from }, OWN)
    expect(result).toBe('refused')
    expect((await cache.getMessages('room', roomJid, {}))[0]).toMatchObject(intact)
  })

  it('keeps the replay key of a legacy message when a later edit brings its own security context', () => {
    const held = original({ securityContext: { ...verified('omemo:2'), legacyReplayKey: 'key-1' } })
    expect(resolveCorrectionUpdates(held, { body: 'corrected', isEdited: true, securityContext: verified('omemo:2'),
      correctionRevision: { ids: ['id:edit-1'], supersedes: [] } })).toMatchObject({
      body: 'corrected', securityContext: { ...verified('omemo:2'), legacyReplayKey: 'key-1' },
    })
  })
})

describe('a genuine legacy OMEMO message with a correction marker added outside its ciphertext', () => {
  const LEGACY = 'eu.siacs.conversations.axolotl'

  it.each(['live', 'archive'])('stays a separate message when received %s', async route => {
    const intact = { body: 'genuine', securityContext: { ...verified('dummy-plaintext'), legacyReplayKey: 'key-1' } }
    await cache.saveMessages('chat', [original(intact)])
    await chatStore.getState().loadMessagesFromCache(PEER)
    const manager = await managerWithPlugin()
    const plugin = manager.getPlugin('dummy-plaintext')!
    vi.spyOn(plugin, 'tryClaimInbound').mockImplementation(element => element.name === 'encrypted' && element.attrs.xmlns === LEGACY
      ? { protocolId: 'dummy-plaintext', stanzaElement: element } : null)
    vi.spyOn(plugin, 'decrypt').mockImplementation(async () => ({ plaintext: new TextEncoder().encode('another genuine text'),
      senderDevice: { jid: PEER, deviceId: '1' }, securityContext: { ...verified('dummy-plaintext'), legacyReplayKey: 'key-2' } }) as never)
    const { chat, mam, serve } = harness(manager)
    const redirected = xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id: 'other-1' },
      xml('encrypted', { xmlns: LEGACY }, xml('payload', {}, 'AAAA')), xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'enc-1' }))
    if (route === 'live') {
      chat.handle(redirected)
      await chat.whenLiveDecryptsSettled()
    } else {
      serve([{ id: 'arch-2', message: redirected }])
      await mam.queryArchive({ with: PEER, before: '' })
    }
    await settle()
    const rows = await stored()
    expect(rows.find(row => row.id === 'enc-1')).toMatchObject(intact)
    expect(rows.find(row => row.id === 'enc-1')?.isEdited).toBeFalsy()
    expect(rows.find(row => row.id === 'other-1')).toMatchObject({ body: 'another genuine text' })
  })
})

describe('an encrypted message with a correction marker added outside its payload', () => {
  const redirected = () => xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id: 'other-1' },
    xml('body', {}, 'readable by the server'), xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'enc-1' }),
    xml('plain', { xmlns: 'urn:fluux:e2ee-dummy:0' }, Buffer.from('another genuine text').toString('base64')),
    xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'urn:fluux:e2ee-dummy:0' }))
  const lockedManager = async () => {
    const manager = await managerWithPlugin()
    for (const method of ['decryptInbound', 'decryptArchive'] as const) vi.spyOn(manager, method).mockRejectedValue(new Error('key locked'))
    return manager
  }
  const managers = { decrypted: managerWithPlugin, 'not decryptable yet': lockedManager, 'without any encryption support loaded': async () => null }

  it.each(Object.keys(managers).flatMap(state => ['live', 'archive'].map(route => ({ state: state as keyof typeof managers, route }))))(
    'stays a separate message ($state, $route)', async ({ state, route }) => {
      const intact = { body: 'genuine', securityContext: verified('dummy-plaintext') }
      await cache.saveMessages('chat', [original(intact)])
      await chatStore.getState().loadMessagesFromCache(PEER)
      const { chat, mam, serve } = harness(await managers[state]())
      if (route === 'live') {
        chat.handle(redirected())
        await chat.whenLiveDecryptsSettled()
      } else {
        serve([{ id: 'arch-2', message: redirected() }])
        await mam.queryArchive({ with: PEER, before: '' })
      }
      await settle()
      const rows = await stored()
      expect(rows.find(row => row.id === 'enc-1')).toMatchObject(intact)
      expect(rows.find(row => row.id === 'enc-1')?.isEdited).toBeFalsy()
      const separate = rows.find(row => row.id === 'other-1')
      if (state === 'decrypted') expect(separate).toMatchObject({ body: 'another genuine text' })
      else expect(separate?.encryptedPayload).toBeTruthy()
    })
})

describe('an encrypted edit received while its key is locked', () => {
  const intact = { body: 'genuine', securityContext: verified('dummy-plaintext') }

  async function receiveLocked(route: string, message: Element, { cachedOnly = false, manager: given }: { cachedOnly?: boolean; manager?: E2EEManager } = {}) {
    await cache.saveMessages('chat', [original(intact)])
    if (!cachedOnly) await chatStore.getState().loadMessagesFromCache(PEER)
    const manager = given ?? await managerWithPlugin()
    const locks = (['decryptInbound', 'decryptArchive'] as const).map(method => vi.spyOn(manager, method).mockRejectedValue(new Error('key locked')))
    const { chat, mam, serve } = harness(manager)
    if (route === 'live') {
      chat.handle(message)
      await chat.whenLiveDecryptsSettled()
    } else {
      serve([{ id: 'arch-2', message }])
      await mam.queryArchive({ with: PEER, before: '' })
    }
    await settle()
    const unlock = async () => {
      locks.forEach(lock => lock.mockRestore())
      const stores = createDefaultStoreBindings()
      const engine = new DeferredDecryptEngine({ getManager: () => manager, getStores: () => stores, getOwnBareJid: () => OWN, cache, updateSearchIndex: async () => {} })
      await engine.retryPending()
      await settle()
    }
    return { chat, unlock }
  }

  it.each(['live', 'archive'].flatMap(route => [false, true].map(cachedOnly => ({ route, cachedOnly }))))(
    'waits as its own message, then edits its target once readable ($route, target only in the cache: $cachedOnly)', async ({ route, cachedOnly }) => {
      const { unlock } = await receiveLocked(route, encryptedEdit(), { cachedOnly })
      expect((await stored()).find(row => row.id === 'enc-1')).toMatchObject(intact)
      expect((await stored()).find(row => row.id === 'edit-1')?.encryptedPayload).toBeTruthy()

      await unlock()

      const rows = await stored()
      expect(rows.map(row => row.id)).toEqual(['enc-1'])
      expect(rows[0]).toMatchObject({ body: 'corrected', isEdited: true, originalBody: 'genuine', securityContext: verified('dummy-plaintext') })
      expect(resident().map(row => row.id)).not.toContain('edit-1')
    })

  it('becomes a message of its own when its target is unknown', async () => {
    const edit = xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id: 'edit-1' },
      xml('plain', { xmlns: 'urn:fluux:e2ee-dummy:0' }, Buffer.from(serializePayloadEnvelope([
        xml('body', {}, 'orphan text'), xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'never-seen' })])).toString('base64')))
    const { unlock } = await receiveLocked('live', edit)
    await unlock()
    const rows = await stored()
    expect(rows.find(row => row.id === 'enc-1')).toMatchObject(intact)
    expect(rows.find(row => row.id === 'edit-1')).toMatchObject({ body: 'orphan text', securityContext: verified('dummy-plaintext') })
  })

  it('becomes a message of its own when it turns out to come from an untrusted device', async () => {
    const { unlock } = await receiveLocked('live', encryptedEdit(), { manager: await managerWithPlugin('untrusted', { authenticatedDevice }) })
    await unlock()
    const rows = await stored()
    expect(rows.find(row => row.id === 'enc-1')).toMatchObject(intact)
    const separate = rows.find(row => row.id === 'edit-1')
    expect(separate).toMatchObject({ body: 'corrected', securityContext: { trust: 'untrusted' } })
    expect(separate?.encryptedPayload).toBeUndefined()
  })

  it('does not open the message to a cleartext edit meanwhile', async () => {
    const outer = encryptedEdit()
    outer.children.push(xml('replace', { xmlns: 'urn:xmpp:message-correct:0', id: 'enc-1' }))
    const { chat } = await receiveLocked('live', outer)
    const forged = cleartextEdit()
    forged.attrs.id = 'forged-1'
    chat.handle(forged)
    await settle()
    expect((await stored()).find(row => row.id === 'enc-1')).toMatchObject(intact)
  })
})

// Anyone can encrypt to a public key, so until its signature is checked an edit has no proven author.
describe('an encrypted edit whose signature cannot be checked yet', () => {
  const intact = { body: 'genuine', securityContext: verified('dummy-plaintext') }

  it.each(['live', 'archive'])('stays a separate message until its author is verified (%s)', async route => {
    await cache.saveMessages('chat', [original(intact)])
    await chatStore.getState().loadMessagesFromCache(PEER)
    const { chat, mam, serve } = harness(await managerWithPlugin('untrusted'))
    if (route === 'live') {
      chat.handle(encryptedEdit())
      await chat.whenLiveDecryptsSettled()
    } else {
      serve([{ id: 'arch-2', message: encryptedEdit() }])
      await mam.queryArchive({ with: PEER, before: '' })
    }
    await settle()
    const retry = async (manager: E2EEManager) => {
      const stores = createDefaultStoreBindings()
      await new DeferredDecryptEngine({ getManager: () => manager, getStores: () => stores, getOwnBareJid: () => OWN, cache, updateSearchIndex: async () => {} })
        .retryForPeer(PEER)
      await settle()
    }
    const expectSeparate = async () => {
      const rows = await stored()
      expect(rows.find(row => row.id === 'enc-1')).toMatchObject(intact)
      expect(rows.find(row => row.id === 'edit-1')).toMatchObject({ body: 'corrected', securityContext: { trust: 'untrusted' } })
    }
    await expectSeparate()
    await retry(await managerWithPlugin('untrusted'))
    await expectSeparate()

    await retry(await managerWithPlugin('verified'))
    const rows = await stored()
    expect(rows.map(row => row.id)).toEqual(['enc-1'])
    expect(rows[0]).toMatchObject({ body: 'corrected', isEdited: true, securityContext: verified('dummy-plaintext') })
  })
})

// The device proved which key it holds, so nothing is left to check: only the user's decision is missing.
describe('an encrypted edit from a device the user has not trusted', () => {
  const intact = { body: 'genuine', securityContext: verified('dummy-plaintext') }

  async function receiveFrom(trust: MessageSecurityContext['trust'], route: string) {
    await cache.saveMessages('chat', [original(intact)])
    await chatStore.getState().loadMessagesFromCache(PEER)
    const { chat, mam, serve } = harness(await managerWithPlugin(trust, { authenticatedDevice }))
    if (route === 'live') {
      chat.handle(encryptedEdit())
      await chat.whenLiveDecryptsSettled()
    } else {
      serve([{ id: 'arch-2', message: encryptedEdit() }])
      await mam.queryArchive({ with: PEER, before: '' })
    }
    await settle()
  }

  it.each(['live', 'archive'])('is readable as a separate message and waits for nothing (%s)', async route => {
    await receiveFrom('untrusted', route)
    for (const rows of [resident() as StoredMessage[], await stored()]) {
      const target = rows.find(row => row.id === 'enc-1')
      expect(target).toMatchObject(intact)
      expect(target?.isEdited).toBeFalsy()
      const separate = rows.find(row => row.id === 'edit-1')
      expect(separate).toMatchObject({ body: 'corrected', securityContext: { trust: 'untrusted', authenticatedDevice } })
      expect(separate?.encryptedPayload).toBeUndefined()
    }
  })

  it.each(['live', 'archive'])('leaves the message alone when its device is rejected (%s)', async route => {
    await receiveFrom('rejected', route)
    expect((await stored()).find(row => row.id === 'enc-1')).toMatchObject(intact)
  })

  it.each((['tofu', 'verified'] as const).flatMap(trust => ['live', 'archive'].map(route => ({ trust, route }))))(
    'is applied when the device is trusted ($trust, $route)', async ({ trust, route }) => {
      await receiveFrom(trust, route)
      const rows = await stored()
      expect(rows.map(row => row.id)).toEqual(['enc-1'])
      expect(rows[0]).toMatchObject({ body: 'corrected', isEdited: true, securityContext: { trust, authenticatedDevice } })
    })
})

describe('an edit whose correction marker is encrypted', () => {
  const REPLACE = 'urn:xmpp:message-correct:0'
  const sealedEdit = (...outer: Element[]) => xml('message', { from: `${PEER}/web`, to: OWN, type: 'chat', id: 'edit-1' }, ...outer,
    xml('plain', { xmlns: 'urn:fluux:e2ee-dummy:0' }, Buffer.from(serializePayloadEnvelope([
      xml('body', {}, 'corrected'), xml('replace', { xmlns: REPLACE, id: 'enc-1' })])).toString('base64')))
  const legacyEnvelope = () => xml('encrypted', { xmlns: 'eu.siacs.conversations.axolotl' }, xml('payload', {}, 'AAAA'))

  it.each([
    ['live', 'no outer marker', () => []],
    ['archive', 'no outer marker', () => []],
    ['live', 'an outer marker naming another message', () => [xml('replace', { xmlns: REPLACE, id: 'other' })]],
    ['live', 'a legacy envelope and its outer marker', () => [legacyEnvelope(), xml('replace', { xmlns: REPLACE, id: 'enc-1' })]],
    ['archive', 'a legacy envelope and its outer marker', () => [legacyEnvelope(), xml('replace', { xmlns: REPLACE, id: 'enc-1' })]],
  ] as [string, string, () => Element[]][])('replaces the message it names (%s, with %s)', async (route, _name, outer) => {
    await cache.saveMessages('chat', [original({ securityContext: verified('dummy-plaintext') }),
      original({ id: 'other', stanzaId: 'arch-0', body: 'bystander', securityContext: verified('dummy-plaintext') })])
    await chatStore.getState().loadMessagesFromCache(PEER)
    const { chat, mam, serve } = harness(await managerWithPlugin())
    if (route === 'live') {
      chat.handle(sealedEdit(...outer()))
      await chat.whenLiveDecryptsSettled()
    } else {
      serve([{ id: 'arch-2', message: sealedEdit(...outer()) }])
      await mam.queryArchive({ with: PEER, before: '' })
    }
    await settle()
    const rows = await stored()
    expect(rows).toHaveLength(2)
    expect(rows.find(row => row.id === 'enc-1')).toMatchObject({ body: 'corrected', isEdited: true })
    expect(rows.find(row => row.id === 'other')).toMatchObject({ body: 'bystander' })
  })
})

describe('an element added outside the payload under a namespace prefix', () => {
  // Parsed from text: the prefix is how the element arrives, and `getChild` resolves it.
  const withOuter = (outer: string, declared = '') => ltxParse(`<message xmlns='jabber:client' ${declared} from='${PEER}/web' to='${OWN}' type='chat' id='other-1'>` +
    `${outer}<plain xmlns='urn:fluux:e2ee-dummy:0'>${Buffer.from(serializePayloadEnvelope([xml('body', {}, 'another genuine text')])).toString('base64')}</plain></message>`) as unknown as Element

  it.each([
    ['marker', "<c:replace xmlns:c='urn:xmpp:message-correct:0' id='enc-1'/>", ''],
    ['marker declared on the message', "<c:replace id='enc-1'/>", "xmlns:c='urn:xmpp:message-correct:0'"],
    ['body', "<j:body xmlns:j='jabber:client'>forged</j:body>", ''],
  ].flatMap(([name, outer, declared]) => ['live', 'archive'].map(route => ({ name, outer, declared, route }))))(
    'changes no decrypted text ($name, $route)', async ({ outer, declared, route }) => {
      const intact = { body: 'genuine', securityContext: verified('dummy-plaintext') }
      await cache.saveMessages('chat', [original(intact)])
      await chatStore.getState().loadMessagesFromCache(PEER)
      const { chat, mam, serve } = harness(await managerWithPlugin())
      if (route === 'live') {
        chat.handle(withOuter(outer, declared))
        await chat.whenLiveDecryptsSettled()
      } else {
        serve([{ id: 'arch-2', message: withOuter(outer, declared) }])
        await mam.queryArchive({ with: PEER, before: '' })
      }
      await settle()
      const rows = await stored()
      expect(rows.find(row => row.id === 'enc-1')).toMatchObject(intact)
      expect(rows.find(row => row.id === 'other-1')).toMatchObject({ body: 'another genuine text', securityContext: verified('dummy-plaintext') })
    })
})

describe('sending an edit of an encrypted message', () => {
  const mine = original({ from: OWN, isOutgoing: true, securityContext: verified('openpgp') })

  it.each([['resident', 'row'], ['evicted', 'row'], ['resident', 'id'], ['evicted', 'id']])('refuses to send it in cleartext (%s, named by its %s)', async (placement, target) => {
    await cache.saveMessages('chat', [mine])
    if (placement === 'resident') await chatStore.getState().loadMessagesFromCache(PEER)
    const { chat, sent } = harness()
    await expect(chat.sendCorrection(PEER, target === 'row' ? mine : mine.id, 'now public')).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
    await settle()
    expect(sent).toHaveLength(0)
    expect((await stored())[0]).toMatchObject({ body: 'genuine', securityContext: verified('openpgp') })
  })

  // A message sent from this device stores its full JID, one from the archive the bare JID.
  it.each([OWN, `${OWN}/desktop`].flatMap(from => ['resident', 'evicted'].map(placement => ({ from, placement }))))(
    'is not misled by a cleartext message from the contact under the same id ($from, $placement)', async ({ from, placement }) => {
    await cache.saveMessages('chat', [original({ body: 'decoy', stanzaId: 'arch-0', timestamp: new Date('2026-12-20T09:00:00Z') }), { ...mine, from }])
    if (placement === 'resident') await chatStore.getState().loadMessagesFromCache(PEER)
    const { chat, sent } = harness()
    await expect(chat.sendCorrection(PEER, mine.id, 'now public')).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
    expect(sent).toHaveLength(0)
  })
})
