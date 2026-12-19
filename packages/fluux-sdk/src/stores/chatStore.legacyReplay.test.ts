import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { chatReadTracker, chatStore, registerChatReadContextLoader } from './chatStore'
import { deserializeReadPointer, makeReadPointer } from './shared/readPointer'
import { deserializeGaps, serializeGaps } from './shared/mamGap'
import { search, indexMessages, removeMessage as removeSearchMessage, clearSearchIndex } from '../utils/searchIndex'
import type { Message, SDKEvents } from '../core/types'
import * as cache from '../utils/messageCache'
import { createDefaultStoreBindings } from '../core/defaultStoreBindings'
import { E2EEManager, InMemoryStorageBackend } from '../core/e2ee'
import { DeferredDecryptEngine } from '../core/e2ee/deferredDecrypt'
import { DummyPlaintextPlugin } from '../core/e2ee/DummyPlaintextPlugin'
import { serialize } from '../core/e2ee/payloadEnvelope'
import { COULD_NOT_DECRYPT_BODY, restoreArchiveSignalContext } from '../core/e2ee/stanzaDecrypt'
import { MAM } from '../core/modules/MAM'
import { createPresenceReader } from '../core/presenceReader'
import { setStorageScopeJid } from '../utils/storageScope'

const account = 'alice@example.com'
const contact = 'bob@example.com'
const history: Message = {
  type: 'chat', conversationId: contact, from: contact, isOutgoing: false,
  id: 'bob-desktop-471', originId: 'bob-desktop-471', stanzaId: '2123821875608347',
  ownArchiveId: '2123821875608347', ownArchiveBy: account,
  body: 'I left the tickets at reception.', timestamp: new Date('2026-12-18T18:24:11Z'),
  securityContext: { protocolId: 'omemo:2', trust: 'tofu', legacyReplayKey: 'sJBOeZ5USh5RKK8yB+FTMMqDcd6OZZ44nGPg9SVJ5ow=' },
}

const repeat: Message = {
  ...history, id: 'bob-desktop-588', originId: 'bob-desktop-588', stanzaId: '2123821883945001',
  ownArchiveId: '2123821883945001', timestamp: new Date('2026-12-18T18:24:19Z'),
}

beforeEach(() => {
  setStorageScopeJid(account)
  chatStore.getState().reset()
  chatStore.getState().addConversation({ id: contact, name: 'Bob', type: 'chat', unreadCount: 0 })
})
afterEach(async () => {
  chatStore.getState().reset()
  vi.restoreAllMocks()
  await cache.clearAllMessages()
  await clearSearchIndex(account)
  setStorageScopeJid(null)
})

it('keeps the saved archive row when the same authenticated legacy delivery arrives live under new IDs (FLM-1870)', async () => {
  expect(await cache.saveMessages('chat', [history])).toBe(true)
  expect(chatStore.getState().messages.get(contact)).toBeUndefined()
  await new Promise<void>(onAccepted => chatStore.getState().addMessage(repeat, { onAccepted }))
  expect(chatStore.getState().lastArrivedMessage.get(contact)).toBeUndefined()
  expect(chatStore.getState().conversations.get(contact)?.unreadCount).toBe(0)
  expect(await cache.getMessages('chat', contact)).toMatchObject([{ id: history.id, ownArchiveId: history.ownArchiveId, body: history.body }])
})


it.each(['on the same page', 'on revisit'])('keeps one archived row %s without losing the page cursor (FLM-1870)', async (mode) => {
  const later: Message = {
    ...repeat, id: 'bob-desktop-589', originId: 'bob-desktop-589', stanzaId: '2123821887034153',
    ownArchiveId: '2123821887034153', timestamp: new Date('2026-12-18T18:24:22Z'),
    body: 'I’ll meet you by the entrance.', securityContext: undefined,
  }
  const revisit = mode === 'on revisit'
  if (revisit) expect(await cache.saveMessages('chat', [history])).toBe(true)
  const rsmFirst = (revisit ? repeat : history).ownArchiveId
  chatStore.getState().mergeMAMMessages(contact, revisit ? [repeat, later] : [history, repeat, later],
    { first: rsmFirst, last: later.ownArchiveId }, false, 'backward')

  await vi.waitFor(async () => expect((await cache.getMessages('chat', contact)).map(row => row.id)).toContain(later.id))
  const rows = await cache.getMessages('chat', contact)
  expect(rows.map(({ id, ownArchiveId }) => [id, ownArchiveId])).toEqual([
    [history.id, history.ownArchiveId], [later.id, later.ownArchiveId],
  ])
  expect(chatStore.getState().getMAMQueryState(contact)).toMatchObject({ oldestFetchedId: rsmFirst, isHistoryComplete: false })
})

const pending = { ...repeat, body: COULD_NOT_DECRYPT_BODY, securityContext: undefined,
  encryptedPayload: '<plain xmlns="urn:fluux:e2ee-dummy:0">Y2lwaGVydGV4dA==</plain>' }

async function recoveryEngine() {
  const manager = new E2EEManager({ storage: new InMemoryStorageBackend(), account: { jid: account }, xmpp: {
    sendStanza: async () => {}, queryDisco: async () => ({ features: [], identities: [] }),
    publishPEP: async () => {}, retractPEP: async () => {}, deletePEP: async () => {},
    queryPEP: async () => [], subscribePEP: () => ({ unsubscribe() {} }),
  } })
  await manager.register(new DummyPlaintextPlugin())
  vi.spyOn(manager, 'decryptArchive').mockResolvedValue({
    status: 'ok', plaintext: new TextEncoder().encode(serialize([xml('body', {}, history.body!)])),
    senderDevice: { jid: contact, deviceId: '41' }, securityContext: history.securityContext!,
  })
  const stores = createDefaultStoreBindings()
  const engine = new DeferredDecryptEngine({ getManager: () => manager, getStores: () => stores,
    getOwnBareJid: () => account, cache, updateSearchIndex: async () => {}, removeSearchMessage })
  return { engine, stores, manager }
}

function markRepeatAsDisplayed(previous = history) {
  const meta = chatStore.getState().conversationMeta.get(contact)!
  chatStore.setState({ conversationMeta: new Map([[contact, {
    ...meta, pendingRemoteDisplayedStanzaId: repeat.ownArchiveId, readPointer: makeReadPointer(previous, 'chat'),
  }]]) })
}

it.each(['resident', 'cached'])('recovers the displayed position but not a second row from a %s waiting legacy copy (FLM-1870)', async (location) => {
  expect(await cache.saveMessages('chat', [history, pending])).toBe(true)
  if (location === 'resident') chatStore.setState({ messages: new Map([[contact, [history, pending]]]) })
  markRepeatAsDisplayed()
  const { engine } = await recoveryEngine()
  expect(await engine.retryPending()).toBe(0)
  expect(chatStore.getState().conversationMeta.get(contact)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  expect(chatStore.getState().conversationMeta.get(contact)?.readPointer?.identity).toMatchObject({ archiveId: repeat.ownArchiveId })
  expect((await cache.getMessages('chat', contact)).map(({ id, body }) => [id, body])).toEqual([[history.id, history.body]])
  if (location === 'resident') expect(chatStore.getState().messages.get(contact)?.map(row => row.id)).toEqual([history.id])
})


const legacy = 'eu.siacs.conversations.axolotl'

function legacyRepeatStanza(to = account) {
  return xml('message', { from: contact, to, type: 'chat', id: repeat.id },
    xml('encrypted', { xmlns: legacy }, xml('header', { sid: '600125587' },
      xml('key', { rid: '445710346' }, 'Mwoh'), xml('iv', {}, '4pEg')), xml('payload', {}, 'zqPUb2xwZQ')),
    xml('body', {}, 'I sent an encrypted message.'))
}

const waitingLegacy: Message = { ...pending, encryptedPayload: legacyRepeatStanza().toString(), contentAvailability: { state: 'waiting' } }

async function consumedLegacyEngine() {
  const recovery = await recoveryEngine()
  const { manager } = recovery
  const plugin = manager.getPlugin('dummy-plaintext')!
  vi.spyOn(manager, 'claimInbound').mockImplementation(element => element.attrs.xmlns === legacy
    ? { plugin, payload: { protocolId: plugin.descriptor.id, stanzaElement: element } } : null)
  vi.mocked(manager.decryptArchive).mockResolvedValue({
    status: 'control-message', senderDevice: { jid: contact, deviceId: '600125587' },
    securityContext: { protocolId: 'omemo:2', trust: 'tofu', legacyReplayCandidate: history.securityContext!.legacyReplayKey },
  })
  return recovery
}

it.each(['resident', 'cached', 'indexing'])('removes the archive placeholder from history and search (%s, FLM-1870 native revisit)', async (location) => {
  const waiting = waitingLegacy
  expect(await cache.saveMessages('chat', [history, waiting])).toBe(true)
  if (location === 'resident') chatStore.setState({ messages: new Map([[contact, [history, waiting]]]) })
  await indexMessages([history, waiting])
  expect((await search('decrypt')).map(hit => hit.messageId)).toContain(waiting.id)
  let releaseIndex!: () => void
  let startIndex!: () => void
  const held = new Promise<void>(resolve => { releaseIndex = resolve })
  const started = new Promise<void>(resolve => { startIndex = resolve })
  const areRetracted = cache.areRetractedInCache
  if (location === 'indexing') vi.spyOn(cache, 'areRetractedInCache').mockImplementationOnce(async (...args) => {
    startIndex()
    await held
    return areRetracted(...args)
  })
  const indexing = location === 'indexing' ? indexMessages([waiting]) : undefined
  if (indexing) await started
  markRepeatAsDisplayed()
  const { engine } = await consumedLegacyEngine()

  try {
    expect(await engine.retryPending()).toBe(0)
  } finally {
    releaseIndex()
    await indexing
  }
  await vi.waitFor(async () => expect((await search('decrypt')).map(hit => hit.messageId)).not.toContain(waiting.id))
  expect((await search('reception')).map(hit => hit.messageId)).toContain(history.id)
  const rows = await cache.getMessages('chat', contact)
  expect(rows.map(({ id, ownArchiveId, body }) => [id, ownArchiveId, body])).toEqual([[history.id, history.ownArchiveId, history.body]])
  if (location === 'resident') expect(chatStore.getState().messages.get(contact)?.map(row => row.id)).toEqual([history.id])
  expect(chatStore.getState().conversationMeta.get(contact)?.readPointer).toMatchObject({
    positionOnly: true, identity: { archiveId: repeat.ownArchiveId },
  })
})

it('indexes a readable OpenPGP archive search result while signature verification is pending (FLM-1870)', async () => {
  const armor = readFileSync(resolve(process.cwd(), '../openpgp-plugin/src/fixtures/sequoia_alice_to_bob.asc'), 'utf8')
  const ciphertext = armor.trim().split(/\r?\n/).filter(line => /^[A-Za-z0-9+/]/.test(line) && !line.includes(':')).join('')
  const result: Message = {
    ...history, body: 'Hello from Sequoia — cross-library interop test',
    encryptedPayload: xml('message', { from: contact, to: account, id: history.id },
      xml('openpgp', { xmlns: 'urn:xmpp:openpgp:0' }, ciphertext)).toString(),
    contentAvailability: { state: 'verification' }, securityContext: { protocolId: 'openpgp', trust: 'untrusted' },
  }
  expect(await cache.getMessages('chat', contact)).toEqual([])
  await indexMessages([result])
  expect(await search('interop')).toMatchObject([{ messageId: history.id, ownArchiveId: history.ownArchiveId, body: result.body }])
})

it.each(['resident', 'cached'])('waits for an in-flight archive write before admitting a %s recovery (FLM-1870)', async location => {
  expect(await cache.saveMessages('chat', [pending])).toBe(true)
  if (location === 'resident') chatStore.setState({ messages: new Map([[contact, [pending]]]) })
  const save = cache.saveMessages
  let writing!: () => void
  const started = new Promise<void>(resolve => { writing = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(cache, 'saveMessages').mockImplementationOnce(async (_kind, rows) => {
    writing()
    await gate
    return save('chat', rows as Message[])
  })
  chatStore.getState().mergeMAMMessages(contact, [history], { first: history.ownArchiveId, last: history.ownArchiveId }, false, 'forward')
  await started
  const { engine, stores } = await recoveryEngine()
  const admit = stores.chat.admitLegacyChatRecovery!
  let startedRecovery!: () => void
  const recovering = new Promise<void>(resolve => { startedRecovery = resolve })
  vi.spyOn(stores.chat, 'admitLegacyChatRecovery').mockImplementation((...args) => {
    startedRecovery()
    return admit(...args)
  })
  const write = vi.spyOn(cache, 'recoverLegacyChatMessage')
  const recovery = engine.retryPending()
  try {
    await recovering
    expect((await cache.getMessages('chat', contact)).map(row => row.body)).toEqual([COULD_NOT_DECRYPT_BODY])
    expect(write).not.toHaveBeenCalled()
  } finally {
    release()
  }
  expect(await recovery).toBe(0)
  expect((await cache.getMessages('chat', contact)).map(({ id, body }) => [id, body])).toEqual([[history.id, history.body]])
})


const successor: Message = {
  ...repeat, id: 'bob-desktop-589', originId: 'bob-desktop-589', stanzaId: '2123821887034153',
  ownArchiveId: '2123821887034153', timestamp: new Date('2026-12-18T18:24:22Z'),
  body: 'I’ll meet you by the entrance.', securityContext: undefined,
}

function replayArchive(firstUnread?: Message, ordinaryPage = false, beforeSuccessor?: () => Promise<void>, afterSuccessor?: Message, manager?: E2EEManager, repeatRecipient = account) {
  const marker = repeat.ownArchiveId!
  const ns = 'urn:xmpp:mam:2'
  const rsm = 'http://jabber.org/protocol/rsm'
  const collectors = new Map<string, (stanza: Element) => void>()
  const cursors: string[] = []
  const mam = new MAM({ getE2EEManager: () => manager ?? null, stores: createDefaultStoreBindings(), presence: createPresenceReader(),
    getCurrentJid: () => account, getXmpp: () => null, sendStanza: async () => {}, emit() {}, emitSDK(event, payload) {
      if (event === 'chat:history-messages') {
        const page = payload as SDKEvents['chat:history-messages']
        chatStore.getState().mergeMAMMessages(contact, page.messages, page.page, page.complete, page.direction, { isFetchLatest: page.isFetchLatest })
      }
    },
    registerMAMCollector(queryId, fn) { collectors.set(queryId, fn); return () => { collectors.delete(queryId) } },
    async sendIQ(iq) {
      const query = iq.getChild('query', ns)!
      const before = query.getChild('set', rsm)?.getChildText('before')
      const after = query.getChild('set', rsm)?.getChildText('after')
      const row = before === marker ? history : after === history.ownArchiveId ? repeat : after === marker ? firstUnread
        : ordinaryPage ? repeat : undefined
      cursors.push(after ? `after:${after}` : before ? `before:${before}` : 'latest')
      if (after === marker) await beforeSuccessor?.()
      const rows = row ? (after === marker && afterSuccessor ? [row, afterSuccessor] : [row]) : []
      for (const row of rows) {
        const consumed = manager && row === repeat
        const stanza = consumed ? legacyRepeatStanza(repeatRecipient)
          : xml('message', { from: contact, to: account, type: 'chat', id: row.id }, xml('body', {}, row.body!))
        if (!consumed) restoreArchiveSignalContext(stanza, row.securityContext)
        collectors.get(query.attrs.queryid)!(xml('message', { from: account },
          xml('result', { xmlns: ns, id: row.ownArchiveId!, queryid: query.attrs.queryid },
            xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
              xml('delay', { xmlns: 'urn:xmpp:delay', stamp: row.timestamp.toISOString() }), stanza))))
      }
      return xml('iq', { type: 'result' }, xml('fin', { xmlns: ns, complete: String(!row || (ordinaryPage && before === '')) },
        xml('set', { xmlns: rsm }, ...(row ? [xml('first', {}, row.ownArchiveId!), xml('last', {}, rows.at(-1)!.ownArchiveId!)] : []))))
    },
  })
  return { mam, marker, cursors }
}

it.each(['exact lookup and opening', 'ordinary catch-up'])('places a later marker from an archive repeat with mixed-case recipient through %s (FLM-1870)', async (mode) => {
  expect(await cache.saveMessages('chat', [history, waitingLegacy])).toBe(true)
  const { engine, manager } = await consumedLegacyEngine()
  expect(await engine.retryPending()).toBe(0)
  expect((await cache.getMessages('chat', contact)).map(row => row.ownArchiveId)).toEqual([history.ownArchiveId])
  markRepeatAsDisplayed()
  const ordinary = mode === 'ordinary catch-up'
  const { mam, marker, cursors } = replayArchive(undefined, ordinary, undefined, undefined, manager, 'alice@EXAMPLE.com')
  if (ordinary) {
    await mam.catchUpConversationHistory(contact, [], { stitchReadPointer: true })
    expect(cursors).toEqual(['latest'])
  } else {
    const found = await mam.lookUpArchivedMessage(contact, false, marker)
    expect(found).toMatchObject({ kind: 'found', positionOnly: { ownArchiveId: marker, ownArchiveBy: account, from: contact } })
    expect(found).not.toHaveProperty('row')
    await mam.loadConversationReadContext(contact, marker, () => true)
    expect(cursors.at(-1)).toBe(`after:${marker}`)
  }
  expect(chatStore.getState().conversationMeta.get(contact)?.readPointer).toMatchObject({
    positionOnly: true, identity: { archiveId: marker },
  })
  expect((await cache.getMessages('chat', contact)).map(row => row.ownArchiveId)).toEqual([history.ownArchiveId])
})

it.each(['generic control', 'no matching retained copy'])('does not place a legacy displayed marker without replay evidence (%s, FLM-1870)', async (mode) => {
  if (mode === 'generic control') expect(await cache.saveMessages('chat', [history])).toBe(true)
  const { manager } = await consumedLegacyEngine()
  if (mode === 'generic control') vi.mocked(manager.decryptArchive).mockResolvedValue({
    status: 'control-message', senderDevice: { jid: contact, deviceId: '600125587' },
    securityContext: { protocolId: 'omemo:2', trust: 'untrusted' },
  })
  const { mam, marker } = replayArchive(undefined, false, undefined, undefined, manager)
  expect(await mam.lookUpArchivedMessage(contact, false, marker)).toEqual({ kind: 'found', timestamp: repeat.timestamp })
})

it('uses a suppressed archive copy to locate a displayed marker without creating a row (FLM-1870)', async () => {
  expect(await cache.saveMessages('chat', [history])).toBe(true)
  markRepeatAsDisplayed()
  const { mam, marker, cursors } = replayArchive()
  const found = await mam.lookUpArchivedMessage(contact, false, marker)
  expect(found).toMatchObject({ kind: 'found', positionOnly: { ownArchiveId: marker } })
  expect(found).not.toHaveProperty('row')
  await mam.loadConversationReadContext(contact, marker, () => true)
  expect(cursors.at(-1)).toBe(`after:${marker}`)
  expect(chatStore.getState().conversationMeta.get(contact)?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  expect(chatStore.getState().conversationMeta.get(contact)?.readPointer?.identity).toMatchObject({ archiveId: marker })
  expect((await cache.getMessages('chat', contact)).map(row => row.ownArchiveId)).toEqual([history.ownArchiveId])
})


it('settles a replay marker on a complete ordinary catch-up page without marking it purged (FLM-1870)', async () => {
  expect(await cache.saveMessages('chat', [history])).toBe(true)
  markRepeatAsDisplayed()
  const { mam, marker, cursors } = replayArchive(undefined, true)
  await mam.catchUpConversationHistory(contact, [], { stitchReadPointer: true })
  expect(cursors).toEqual(['latest'])
  const meta = chatStore.getState().conversationMeta.get(contact)
  expect(meta?.pendingRemoteDisplayedStanzaId).toBeUndefined()
  expect(meta?.readPointer).toMatchObject({ positionOnly: true, identity: { archiveId: marker } })
  expect((await cache.getMessages('chat', contact)).map(row => row.ownArchiveId)).toEqual([history.ownArchiveId])
})

it('does not purge a verified ordinary-page marker while its placement is staged for opening (FLM-1870)', async () => {
  expect(await cache.saveMessages('chat', [history])).toBe(true)
  markRepeatAsDisplayed()
  const { mam, marker, cursors } = replayArchive(undefined, true)
  chatReadTracker.beginChatOpening(contact)
  try {
    await mam.catchUpConversationHistory(contact, [], { stitchReadPointer: true })
    expect(cursors).toEqual(['latest'])
    expect(chatStore.getState().conversationMeta.get(contact)?.pendingRemoteDisplayedStanzaId).toBe(marker)
    expect(chatReadTracker.chatOpeningEvidence(contact)?.pointer?.identity).toMatchObject({ archiveId: marker })
  } finally { chatReadTracker.cancelChatOpening() }
})

it.each(['later', 'same', 'live then same', 'live then later', 'existing gap without cursor', 'existing gap with older cursor', 'existing gap with canonical merge'])('lands on the first unread successor outside the latest page on opening and reopening (%s timestamp, FLM-1870)', async (mode) => {
  const firstUnread = mode.endsWith('later') ? successor : { ...successor, timestamp: repeat.timestamp }
  const newest = Array.from({ length: 101 }, (_, index): Message => {
    const id = String(2123821900000000 + index)
    return { ...firstUnread, id: `bob-desktop-${591 + index}`, originId: undefined, stanzaId: id, ownArchiveId: id,
      timestamp: new Date(+firstUnread.timestamp + 1000 * (index + 1)) }
  })
  const tied = { ...firstUnread, id: 'bob-desktop-590', originId: 'bob-desktop-590',
    ownArchiveId: '2123821887034152', stanzaId: '2123821887034152' }
  const older = { ...history, id: 'bob-desktop-470', originId: 'bob-desktop-470',
    ownArchiveId: '2123821861000000', stanzaId: '2123821861000000', securityContext: undefined }
  const moved = mode.endsWith('canonical merge') ? { ...tied, id: 'bob-phone-671', originId: undefined,
    ownArchiveId: '2123821887034154', stanzaId: '2123821887034154' } : undefined
  const liveCopy = moved && { ...moved, timestamp: new Date(+repeat.timestamp - 1) }
  if (liveCopy) expect(await cache.saveMessages('chat', [liveCopy])).toBe(true)
  const previous = mode.startsWith('live') ? older : history
  expect(await cache.saveMessages('chat', [previous, tied, ...newest])).toBe(true)
  markRepeatAsDisplayed(previous)
  const existingGap = mode.startsWith('existing gap')
  const gap = { start: +repeat.timestamp, end: +newest[0].timestamp, endId: newest[0].stanzaId,
    ...(mode.endsWith('older cursor') && { startId: '2123821883945000' }) }
  if (existingGap) {
    if (gap.startId) {
      const earlier = { ...tied, id: 'bob-desktop-577', originId: undefined, ownArchiveId: gap.startId, stanzaId: gap.startId }
      expect(await cache.saveMessages('chat', [earlier])).toBe(true)
    }
    chatStore.setState({ conversationGaps: deserializeGaps(JSON.stringify([[contact, [gap]]])) })
  }
  const { mam, marker } = replayArchive(firstUnread, false, mode.startsWith('live') ? async () => {
    await new Promise<void>(onAccepted => chatStore.getState().addMessage(history, { onAccepted }))
    await vi.waitFor(async () => expect(await cache.getMessage('chat', contact, history.id)).toMatchObject({ id: history.id }))
  } : undefined, moved)
  const unregister = registerChatReadContextLoader(() => true, async (id, displayed, current, signal) => {
    const apply = await mam.loadConversationReadContext(id, displayed, current, undefined, signal, { nextPage: async () => true })
    if (typeof apply === 'function') await apply(current)
  })
  try {
    await chatStore.getState().activateConversation(contact)
  } finally { unregister() }
  if (moved) expect(await cache.readChatMessageByArchiveId(contact, moved.ownArchiveId!)).toMatchObject({
    id: moved.id, timestamp: liveCopy!.timestamp,
  })
  const assertLanding = () => {
    expect(chatStore.getState().firstNewMessageMarkers.get(contact)).toMatchObject({ id: firstUnread.id })
    expect(chatStore.getState().openingReadAnchor?.row).toMatchObject({ id: firstUnread.id })
    expect(chatStore.getState().conversationMeta.get(contact)?.readPointer).toMatchObject({ positionOnly: true, identity: { archiveId: marker } })
    expect(chatStore.getState().messages.get(contact)?.some(row => row.ownArchiveId === marker)).toBe(false)
    if (existingGap) {
      const heldGap = chatStore.getState().conversationGaps.get(contact)?.find(gap => gap.start === +repeat.timestamp)
      expect(heldGap?.startId).toBe(gap.startId)
      expect(heldGap?.endId).toBe(gap.endId)
    }
  }
  assertLanding()
  await chatStore.getState().activateConversation(null)
  const meta = chatStore.getState().conversationMeta.get(contact)!
  const readPointer = deserializeReadPointer(JSON.parse(JSON.stringify(meta.readPointer)))
  chatStore.setState({ conversationMeta: new Map([[contact, { ...meta, readPointer }]]),
    conversationGaps: deserializeGaps(serializeGaps(chatStore.getState().conversationGaps)) })
  await chatStore.getState().activateConversation(contact)
  assertLanding()
})

it('uses only committed rows for the detached page, its search entries and its gap edges (FLM-1870)', async () => {
  const original = cache.saveAdmittedChatMessages
  vi.spyOn(cache, 'saveAdmittedChatMessages').mockImplementationOnce(async (rows, beforeCommit) => {
    // The competing write commits after the detached preflight and before its admission transaction.
    expect(await cache.saveMessages('chat', [history])).toBe(true)
    await indexMessages([history], {}, account)
    return original(rows, beforeCommit)
  })
  const rows = [repeat, successor]
  expect(await chatStore.getState().saveDateLookupPage(contact, rows, false)).toBe(true)
  expect(rows.map(row => row.id)).toEqual([successor.id])
  expect((await cache.getMessages('chat', contact)).map(row => row.id)).toEqual([history.id, successor.id])
  expect(chatStore.getState().conversationGaps.get(contact)).toEqual([
    expect.objectContaining({ start: +successor.timestamp, startId: successor.stanzaId }),
  ])
  expect((await search('tickets')).map(row => row.messageId)).toEqual([history.id])
})


it.each(['competing', 'already admitted'])('applies a detached retraction without creating a tombstone for a %s replay (FLM-1870)', async (mode) => {
  if (mode === 'already admitted') expect(await cache.saveMessages('chat', [repeat])).toBe(true)
  const pending = [{ targetId: repeat.id, actorJid: contact, retractedAt: +successor.timestamp }]
  chatStore.setState({ pendingRetractions: new Map([[contact, pending]]) })
  const rows = await chatStore.getState().reconcileHistoryMessages([repeat])
  expect(rows[0]).toMatchObject({ isRetracted: true })
  if (mode === 'competing') {
    const commit = cache.commitChatReplayRetractions
    vi.spyOn(cache, 'commitChatReplayRetractions').mockImplementationOnce(async (...args) => {
      expect(await cache.saveMessages('chat', [history])).toBe(true)
      return commit(...args)
    })
  }
  expect(await chatStore.getState().saveDateLookupPage(contact, rows, true)).toBe(true)
  const observed = (await cache.getMessages('chat', contact)).map(row => [row.id, row.body, row.isRetracted === true])
  expect(observed).toEqual(mode === 'competing' ? [[history.id, history.body, false]] : [[repeat.id, '', true]])
})
