import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
import { chatStore } from './chatStore'
import { clearSavedLocalData, savedStore } from './savedStore'
import type { Message } from '../core/types'
import { buildSavedMessage } from '../utils/savedMessageBuilder'
import { cachedDeletions } from '../utils/savedLatestCopy'
import { localStorageMock } from '../core/sideEffects.testHelpers'
import * as cache from '../utils/messageCache'
import { _clearRetractedIdentitiesForTesting, chatRetractionAliases, ensureRetractionLedger, persistRetractionLedger } from '../utils/retractedIdentities'
import { retractChatMessageInStorage } from './shared/retractionStorage'
import { reconcileCorrectionHandoff } from './shared/correctionHandoff'
import * as ledger from '../utils/retractionLedgerStore'
import { cancel as cancelChatSnapshot, flushKey } from './shared/throttledStorage'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'
import { UNCONFIRMED_DELIVERY_ERROR } from '../utils/xmppError'
import { createMockClientWithSDKEvents, createMockStoreRefs } from '../core/test-utils'
import { createStoreBindings, type StoreRefs } from '../bindings/storeBindings'
import { InboundRecovery } from '../core/modules/inboundRecovery'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const forward = <F extends (...args: never[]) => unknown>(fn: F) => fn as unknown as (...args: unknown[]) => ReturnType<F>

let holdSnapshot: (() => Promise<void>) | undefined
vi.mock('../utils/messageCache', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/messageCache')>()
  return {
    ...actual,
    getMessages: async (...args: Parameters<typeof actual.getMessages>) => {
      const rows = await forward(actual.getMessages)(...args)
      await holdSnapshot?.()
      return rows
    },
    getMessagesAround: async (...args: Parameters<typeof actual.getMessagesAround>) => {
      const rows = await forward(actual.getMessagesAround)(...args)
      await holdSnapshot?.()
      return rows
    },
  }
})

const CHAT = 'bob@example.com'
const ACCOUNT = 'alice@example.com'
const CHAT_SNAPSHOT = `xmpp-chat-storage:${ACCOUNT}`
const TRAVEL_ATTACHMENT = { url: 'https://files.example.com/train-tickets.pdf', name: 'Train tickets.pdf', mediaType: 'application/pdf', size: 62314 }
const lost = (overrides: Partial<Message> = {}): Message => ({
  type: 'chat', id: 'lost-1', stanzaId: undefined, originId: 'lost-1', conversationId: CHAT, from: 'alice@example.com',
  body: 'Private words', timestamp: new Date(1000), isOutgoing: true, ...overrides,
})
const serverError = { type: 'cancel' as const, condition: 'service-unavailable' }
const mark = () => chatStore.getState().markUnconfirmedDelivery(CHAT, 'lost-1')
const saved = () => cache.getMessage('chat', CHAT, 'lost-1')

async function recordRetractionBeforeTargetIsCached(reference: string) {
  const scrub = vi.spyOn(cache, 'scrubChatArchiveSignals')
  try {
    chatStore.getState().recordPendingRetraction(CHAT, reference, ACCOUNT)
    await vi.waitFor(() => expect(scrub).toHaveBeenCalled())
    await scrub.mock.results[0].value
    expect(chatStore.getState().pendingRetractions.get(CHAT)).toMatchObject([{ targetId: reference }])
  } finally {
    scrub.mockRestore()
  }
}

const shown = () => chatStore.getState().messages.get(CHAT)?.find(row => row.id === 'lost-1')

function reopenChatSnapshot() {
  flushKey(CHAT_SNAPSHOT)
  setStorageScopeJid('carol@example.com')
  chatStore.getState().switchAccount('carol@example.com')
  _clearRetractedIdentitiesForTesting()
  setStorageScopeJid(ACCOUNT)
  chatStore.getState().switchAccount(ACCOUNT)
}

async function leaveDisplacedOutgoingSource() {
  const message = lost({ body: 'Here are the train tickets', attachment: TRAVEL_ATTACHMENT })
  chatStore.getState().updateLastMessagePreview(CHAT, message)
  flushKey(CHAT_SNAPSHOT)
  chatStore.getState().switchAccount(ACCOUNT)
  const write = vi.spyOn(cache, 'updateChatMessageIf').mockResolvedValueOnce('failed')
  const marking = mark()
  const newer = lost({ id: 'later-plan', originId: 'later-plan', timestamp: new Date(2000), body: 'I will wait by the clock' })
  chatStore.getState().updateLastMessagePreview(CHAT, newer)
  try {
    await expect(marking).resolves.toBe(false)
  } finally {
    write.mockRestore()
  }
  flushKey(CHAT_SNAPSHOT)
  expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(message.body)
  expect(await saved()).toBeNull()
  return message
}
/** Pause the next history read after it took its snapshot, until `release` runs. */
const pauseHydration = () => {
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  let reachedSnapshot!: () => void
  const reached = new Promise<void>(resolve => { reachedSnapshot = resolve })
  holdSnapshot = async () => {
    holdSnapshot = undefined
    reachedSnapshot()
    await released
  }
  return { reached, release }
}

beforeEach(() => {
  holdSnapshot = undefined
  globalThis.indexedDB = new IDBFactory()
  cache._resetDBForTesting()
  _clearRetractedIdentitiesForTesting()
  ledger._resetRetractionLedgerStoreForTesting()
  _resetStorageScopeForTesting()
  setStorageScopeJid('alice@example.com')
  chatStore.getState().reset()
  chatStore.getState().addConversation({ id: CHAT, name: 'Bob', type: 'chat', unreadCount: 0 })
})
afterEach(() => { vi.restoreAllMocks(); holdSnapshot = undefined; cache._resetDBForTesting() })

describe('marking a message the server never confirmed', () => {
  it('marks a row that is only in the saved history, durably', async () => {
    await cache.saveMessages('chat', [lost()])

    await expect(mark()).resolves.toBe(true)

    expect((await saved())?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
    await chatStore.getState().loadMessagesFromCache(CHAT)
    expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
  })

  it('shows the mark on a row whose latest history load was already running', async () => {
    await cache.saveMessages('chat', [lost()])
    const { reached, release } = pauseHydration()
    const loading = chatStore.getState().loadMessagesFromCache(CHAT)
    await reached

    const marking = mark()
    release()
    await loading

    await expect(marking).resolves.toBe(true)
    expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
    expect((await saved())?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
  })

  it('shows the mark on a row whose load around a message was already running', async () => {
    await cache.saveMessages('chat', [lost()])
    const { reached, release } = pauseHydration()
    const loading = chatStore.getState().loadMessagesAroundFromCache(CHAT, { id: 'lost-1', originId: 'lost-1' })
    await reached

    const marking = mark()
    release()
    await loading

    await expect(marking).resolves.toBe(true)
    expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
  })

  it('leaves a saved row that has its archive id, and settles', async () => {
    await cache.saveMessages('chat', [lost({ stanzaId: 'archive-1' })])

    await expect(mark()).resolves.toBe(true)

    expect((await saved())?.deliveryError).toBeUndefined()
  })

  it('keeps an error the server returned on a saved row, and settles', async () => {
    await cache.saveMessages('chat', [lost({ deliveryError: serverError })])

    await expect(mark()).resolves.toBe(true)

    expect((await saved())?.deliveryError).toEqual(serverError)
  })

  it('does not overwrite a sidebar preview that already has its archive id', async () => {
    await cache.saveMessages('chat', [lost()])
    const meta = new Map(chatStore.getState().conversationMeta)
    meta.set(CHAT, { ...meta.get(CHAT)!, lastMessage: lost({ stanzaId: 'archive-1' }) })
    chatStore.setState({ conversationMeta: meta })

    await expect(mark()).resolves.toBe(true)

    expect((await saved())?.deliveryError).toBeUndefined()
    expect(chatStore.getState().conversationMeta.get(CHAT)?.lastMessage?.deliveryError).toBeUndefined()
  })

  it('reports false when the saved row could not be updated, so the mark is tried again', async () => {
    await cache.saveMessages('chat', [lost()])
    vi.spyOn(cache, 'updateChatMessageIf').mockResolvedValue('failed')

    await expect(mark()).resolves.toBe(false)

    expect((await saved())?.deliveryError).toBeUndefined()
  })

  const withPreview = (row: Message) => {
    const meta = new Map(chatStore.getState().conversationMeta)
    meta.set(CHAT, { ...meta.get(CHAT)!, lastMessage: row })
    chatStore.setState({ conversationMeta: meta })
  }

  it.each([
    ['a displayed row', () => chatStore.setState({ messages: new Map([[CHAT, [lost({ deliveryError: serverError })]]]) })],
    ['a sidebar preview', () => withPreview(lost({ deliveryError: serverError }))],
  ])('saves a server error that only %s holds before settling', async (_copy, display) => {
    await cache.saveMessages('chat', [lost()])
    display()

    await expect(mark()).resolves.toBe(true)

    expect((await saved())?.deliveryError).toEqual(serverError)
  })

  it('saves a sidebar preview with its server error when it is the only copy', async () => {
    withPreview(lost({ deliveryError: serverError }))

    await expect(mark()).resolves.toBe(true)

    expect((await saved())?.deliveryError).toEqual(serverError)
  })

  it.each([
    ['a displayed row', () => chatStore.setState({ messages: new Map([[CHAT, [lost({ deliveryError: serverError })]]]) })],
    ['a sidebar preview', () => withPreview(lost({ deliveryError: serverError }))],
  ])('keeps the record when the server error on %s cannot be saved', async (_copy, display) => {
    await cache.saveMessages('chat', [lost()])
    display()
    vi.spyOn(cache, 'updateChatMessageIf').mockResolvedValue('failed')

    await expect(mark()).resolves.toBe(false)

    expect((await saved())?.deliveryError).toBeUndefined()
  })

  it('does not save a server error that a Retry cleared while the write was queued', async () => {
    await cache.saveMessages('chat', [lost()])
    chatStore.setState({ messages: new Map([[CHAT, [lost({ deliveryError: serverError })]]]) })
    const write = cache.updateChatMessageIf
    vi.spyOn(cache, 'updateChatMessageIf').mockImplementation(async (...args) => {
      chatStore.getState().updateMessage(CHAT, 'lost-1', { deliveryError: undefined })
      return write(...args)
    })

    await expect(mark()).resolves.toBe(false)

    await vi.waitFor(async () => expect((await saved())?.deliveryError).toBeUndefined())
    expect(shown()?.deliveryError).toBeUndefined()
  })

  it('settles when no copy of the message exists', async () => {
    await expect(mark()).resolves.toBe(true)
  })

  it('saves a resident row that was never written, with its mark', async () => {
    chatStore.setState({ messages: new Map([[CHAT, [lost()]]]) })

    await expect(mark()).resolves.toBe(true)

    expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
    expect((await saved())?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
    chatStore.setState({ messages: new Map() })
    await chatStore.getState().loadMessagesFromCache(CHAT)
    expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
  })

  it.each(['first save', 'retry after a failed save', 'reload before a save'])('recovers a replaced preview-only message on %s', async mode => {
    const attachment = { url: 'https://files.example.com/train-tickets.pdf', name: 'Train tickets.pdf', mediaType: 'application/pdf', size: 62314 }
    const message = lost({ body: 'Here are the train tickets', attachment })
    const meta = new Map(chatStore.getState().conversationMeta)
    meta.set(CHAT, { ...meta.get(CHAT)!, lastMessage: message })
    chatStore.setState({ conversationMeta: meta })
    flushKey('xmpp-chat-storage:alice@example.com')
    expect(await saved()).toBeNull()

    _clearRetractedIdentitiesForTesting()
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const load = ledger.loadRetractions
    vi.spyOn(ledger, 'loadRetractions').mockImplementation(async scope => {
      await held
      return load(scope)
    })
    chatStore.getState().switchAccount('alice@example.com')
    expect(chatStore.getState().conversations.get(CHAT)?.lastMessage).toMatchObject({ id: message.id, body: '', attachment: undefined })

    const failing = mode === 'retry after a failed save'
      ? vi.spyOn(cache, 'updateChatMessageIf').mockResolvedValueOnce('failed')
      : undefined
    const marking = mark()
    try {
      const newer = lost({ id: 'later-plan', originId: 'later-plan', timestamp: new Date(2000), body: 'I will wait by the clock' })
      chatStore.getState().addMessage(newer)
      expect(chatStore.getState().conversations.get(CHAT)?.lastMessage?.id).toBe(newer.id)
      expect(await saved()).toBeNull()
      const reloading = mode === 'reload before a save'
      if (reloading) {
        flushKey('xmpp-chat-storage:alice@example.com')
        setStorageScopeJid('carol@example.com')
        chatStore.getState().switchAccount('carol@example.com')
        expect(chatStore.getState().conversations.has(CHAT)).toBe(false)
        setStorageScopeJid('alice@example.com')
        chatStore.getState().switchAccount('alice@example.com')
        expect(chatStore.getState().conversations.get(CHAT)?.lastMessage?.id).toBe(newer.id)
        expect(await saved()).toBeNull()
      }
      release()
      await expect(marking).resolves.toBe(!failing && !reloading)
      if (failing || reloading) {
        expect(await saved()).toBeNull()
        flushKey('xmpp-chat-storage:alice@example.com')
        await chatStore.persist.rehydrate()
        await expect(mark()).resolves.toBe(true)
      }
      chatStore.getState().switchAccount('alice@example.com')
      await chatStore.getState().loadMessagesFromCache(CHAT)
      expect(shown()).toMatchObject({ body: message.body, attachment, deliveryError: UNCONFIRMED_DELIVERY_ERROR })
      expect(chatStore.getState().conversations.get(CHAT)?.lastMessage?.id).toBe(newer.id)
      expect(chatStore.getState().previewDeliverySources.size).toBe(0)
    } finally {
      release()
      await marking
    }
  })

  it.each([ACCOUNT, CHAT])('reconciles an outgoing retry with a pending retraction restored for %s', async actorJid => {
    const message = await leaveDisplacedOutgoingSource()
    // This is the crash boundary: the snapshot has the pending event, but its ledger replacement did not commit.
    const persist = vi.spyOn(ledger, 'persistRetractions').mockRejectedValue(new Error('ledger write interrupted'))
    chatStore.getState().recordPendingRetraction(CHAT, message.id, actorJid)
    if (actorJid === ACCOUNT) await vi.waitFor(() => expect(persist).toHaveBeenCalled())
    expect(await ledger.loadRetractions(ACCOUNT)).toHaveLength(0)
    reopenChatSnapshot()
    persist.mockRestore()
    expect(chatStore.getState().pendingRetractions.get(CHAT)).toEqual([expect.objectContaining({ targetId: message.id, actorJid })])
    expect(await saved()).toBeNull()
    if (actorJid === ACCOUNT) {
      const put = ledger.persistRetractions
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let reached!: () => void
      const waiting = new Promise<void>(resolve => { reached = resolve })
      vi.spyOn(ledger, 'persistRetractions').mockImplementation(async (...args) => {
        reached()
        await gate
        return put(...args)
      })
      const marking = mark()
      try {
        await Promise.race([waiting, marking])
        expect(await saved()).toBeNull()
        expect(chatStore.getState().pendingRetractions.get(CHAT)).toHaveLength(1)
        release()
        await expect(marking).resolves.toBe(true)
        expect(await saved()).toBeNull()
        expect(await ledger.loadRetractions(ACCOUNT)).toHaveLength(1)
        expect(chatStore.getState().pendingRetractions.has(CHAT)).toBe(false)
      } finally {
        release()
        await marking
      }
    } else {
      await expect(mark()).resolves.toBe(true)
      expect(await saved()).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
    }
  })

  it.each(['archive page', 'archive preview', 'retraction'] as const)('removes the saved retry content on %s without another mark', async outcome => {
    const message = await leaveDisplacedOutgoingSource()
    reopenChatSnapshot()
    expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(TRAVEL_ATTACHMENT.url)
    if (outcome === 'retraction') {
      chatStore.getState().recordPendingRetraction(CHAT, message.id, ACCOUNT)
    } else {
      const archived = { ...message, stanzaId: 'confirmed-travel-plan' }
      if (outcome === 'archive page') chatStore.getState().mergeMAMMessages(CHAT, [archived], {}, true, 'backward')
      else chatStore.getState().updateLastMessagePreview(CHAT, archived)
    }
    await vi.waitFor(() => {
      const snapshot = localStorage.getItem(CHAT_SNAPSHOT)
      expect(snapshot).not.toContain(message.body)
      expect(snapshot).not.toContain(TRAVEL_ATTACHMENT.url)
    })
    reopenChatSnapshot()
    expect(chatStore.getState().previewDeliverySources.size).toBe(0)
    if (outcome === 'archive page') expect(await saved()).toMatchObject({ stanzaId: 'confirmed-travel-plan' })
    if (outcome === 'retraction') {
      expect(await saved()).toBeNull()
      expect(await ledger.loadRetractions(ACCOUNT)).toHaveLength(1)
    }
  })

  it('keeps outgoing retry content after a compatibility mask until an authorized retraction commits', async () => {
    const message = await leaveDisplacedOutgoingSource()
    const stanzaId = 'desk-37'
    const archiveId = 'travel-plan-archive-25'
    await retractChatMessageInStorage(CHAT, lost({ id: 'old-travel-plan', stanzaId, originId: undefined }), {}, ACCOUNT)
    await cache.saveMessages('chat', [{ ...message, stanzaId, ownArchiveId: archiveId, ownArchiveBy: ACCOUNT }])
    expect(await saved()).toMatchObject({ isRetracted: true, body: '' })
    await expect(mark()).resolves.toBe(false)
    expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(TRAVEL_ATTACHMENT.url)

    chatStore.getState().recordPendingRetraction(CHAT, stanzaId, ACCOUNT)
    await vi.waitFor(() => {
      expect(localStorage.getItem(CHAT_SNAPSHOT)).not.toContain(TRAVEL_ATTACHMENT.url)
    })
    expect((await ledger.loadRetractions(ACCOUNT)).find(record => record.ownArchive?.id === archiveId)?.ownArchive?.by).toBe(ACCOUNT)
  })

  it.each(['deletion', 'confirmed archive page'] as const)('cleans retry content after %s commits but the snapshot rewrite fails', async outcome => {
    const message = await leaveDisplacedOutgoingSource()
    const setItem = localStorageMock.setItem.getMockImplementation()!
    let rejectRedaction = true
    let rejected!: () => void
    const failed = new Promise<void>(resolve => { rejected = resolve })
    const writes = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (rejectRedaction && key === CHAT_SNAPSHOT && !value.includes(TRAVEL_ATTACHMENT.url)) {
        rejected()
        throw new Error('Chat snapshot redaction interrupted')
      }
      setItem(key, value)
    })
    try {
      const archived = { ...message, stanzaId: 'confirmed-travel-plan' }
      if (outcome === 'deletion') chatStore.getState().recordPendingRetraction(CHAT, message.id, ACCOUNT)
      else chatStore.getState().mergeMAMMessages(CHAT, [archived], {}, true, 'backward')
      await failed
      if (outcome === 'deletion') {
        expect(await ledger.loadRetractions(ACCOUNT)).toHaveLength(1)
        await vi.waitFor(() => expect(chatStore.getState().pendingRetractions.has(CHAT)).toBe(false))
      } else {
        expect(await saved()).toMatchObject({ stanzaId: archived.stanzaId, body: message.body, attachment: TRAVEL_ATTACHMENT })
      }
      expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(message.body)
      expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(TRAVEL_ATTACHMENT.url)
      // Cancel the dead renderer's scheduled write before restoring its saved snapshot.
      cancelChatSnapshot(CHAT_SNAPSHOT)
      reopenChatSnapshot()
      rejectRedaction = false
      await vi.waitFor(() => {
        expect(localStorage.getItem(CHAT_SNAPSHOT)).not.toContain(message.body)
        expect(localStorage.getItem(CHAT_SNAPSHOT)).not.toContain(TRAVEL_ATTACHMENT.url)
      })
      if (outcome === 'deletion') expect(await saved()).toBeNull()
      else expect(await saved()).toMatchObject({ stanzaId: archived.stanzaId, body: message.body, attachment: TRAVEL_ATTACHMENT })
    } finally {
      writes.mockRestore()
    }
  })

  it.each(['legacy delivery', 'legacy deletion', 'different origin'] as const)('keeps the only retry copy through a reused client ID and %s', async mode => {
    const message = await leaveDisplacedOutgoingSource()
    const legacy = { ...message, originId: mode === 'different origin' ? 'different-trip' : undefined,
      stanzaId: 'different-trip-in-archive', body: 'I booked a later train', attachment: undefined,
      isRetracted: mode === 'legacy deletion' }
    await cache.saveMessages('chat', [legacy])
    reopenChatSnapshot()
    await vi.waitFor(() => expect(chatStore.getState().conversations.get(CHAT)?.lastMessage?.body).toBe('I will wait by the clock'))
    expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(message.body)
    if (mode === 'legacy delivery') {
      chatStore.getState().updateLastMessagePreview(CHAT, legacy)
      await expect(mark()).resolves.toBe(false)
      expect(await cache.getMessage('chat', CHAT, legacy.id, legacy)).toMatchObject({ body: legacy.body })
    }
    expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(message.body)
    expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(TRAVEL_ATTACHMENT.url)
  })

  it.each(['failed read', 'restored mark', 'partial cache load', 'date page lookup'] as const)('keeps archive precedence when a lower-tier copy returns after a %s', async mode => {
    const message = await leaveDisplacedOutgoingSource()
    const archived = lost({ id: 'alternate-travel-update', originId: 'original-archive-row', stanzaId: message.id,
      timestamp: new Date(1500), body: 'The service is running late' })
    await cache.saveMessages('chat', [archived])
    const read = IDBDatabase.prototype.transaction
    let rejected!: () => void
    const failed = new Promise<void>(resolve => { rejected = resolve })
    let rejectLookups = 1
    const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
      if (rejectLookups && this.name === `fluux-message-cache:${ACCOUNT}` && args[0] === 'messages-canonical' && args[1] !== 'readwrite') {
        rejectLookups--
        rejected()
        throw new Error('Archive target lookup temporarily unavailable')
      }
      return read.apply(this, args)
    })
    try {
      chatStore.getState().recordPendingRetraction(CHAT, message.id, ACCOUNT)
      await failed
      expect(await cache.getMessage('chat', CHAT, archived.id, archived)).toMatchObject({ body: archived.body })
      expect(cache.reconcileVerifiedChatRetraction(message, ACCOUNT).isRetracted).not.toBe(true)
      expect(await ledger.loadRetractions(ACCOUNT)).toHaveLength(0)
      expect(localStorage.getItem(CHAT_SNAPSHOT)).toContain(TRAVEL_ATTACHMENT.url)
      if (mode !== 'failed read') {
        reopenChatSnapshot()
        expect(chatStore.getState().pendingRetractions.get(CHAT)).toMatchObject([{ targetId: message.id }])
      }
      if (mode === 'restored mark') {
        await expect(mark()).resolves.toBe(true)
        expect(await saved()).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
        expect(chatStore.getState().pendingRetractions.get(CHAT)).toMatchObject([{ targetId: message.id }])
      }
      // Neither window contains the authoritative archive row.
      if (mode === 'partial cache load') {
        await cache.saveMessages('chat', [{ ...message, timestamp: new Date(1700) }])
        await chatStore.getState().loadMessagesFromCache(CHAT, { limit: 1 })
        expect(chatStore.getState().messages.get(CHAT)?.map(row => row.id)).toEqual([message.id])
      } else if (mode === 'date page lookup') {
        const page = await chatStore.getState().reconcileHistoryMessages([{ ...message, stanzaId: 'original-trip-in-archive' }])
        expect(page[0].isRetracted).not.toBe(true)
        expect(await chatStore.getState().saveDateLookupPage(CHAT, page, false)).toBe(true)
      } else {
        if (mode === 'failed read') rejectLookups = 1
        chatStore.getState().addMessage(message)
      }
      await vi.waitFor(async () => {
        if (mode !== 'date page lookup') {
          expect(shown()).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
          expect(shown()?.isRetracted).not.toBe(true)
        }
        expect(await cache.getMessage('chat', CHAT, archived.id, archived)).toMatchObject({ isRetracted: true, body: '' })
        expect(chatStore.getState().pendingRetractions.has(CHAT)).toBe(false)
      }, { timeout: 3000 })
      expect(await saved()).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
    } finally {
      transactions.mockRestore()
    }
  })

  it('rechecks a genuine earlier miss when another renderer saves the authoritative archive row', async () => {
    const message = lost({ body: 'Here are the train tickets', attachment: TRAVEL_ATTACHMENT })
    const archived = lost({ id: 'alternate-travel-update', originId: 'original-archive-row', stanzaId: message.id,
      timestamp: new Date(500), body: 'The service is running late' })
    await saved()
    await recordRetractionBeforeTargetIsCached(message.id)
    // The other renderer has no in-memory pending alias, but writes to the same account cache.
    setStorageScopeJid('carol@example.com')
    await cache.saveMessages('chat', [archived])
    setStorageScopeJid(ACCOUNT)
    const writer = await openDB('fluux-message-cache:carol@example.com')
    const reader = await openDB(`fluux-message-cache:${ACCOUNT}`)
    try {
      const [row] = await writer.getAll('messages-canonical')
      await reader.put('messages-canonical', row)
    } finally {
      writer.close()
      reader.close()
    }
    await cache.saveMessageWithResult('chat', message)
    expect(await saved()).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
    await chatStore.getState().loadMessagesFromCache(CHAT, { limit: 1 })
    expect(shown()).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
    expect(shown()?.isRetracted).not.toBe(true)
    expect(await cache.getMessage('chat', CHAT, archived.id, archived)).toMatchObject({ isRetracted: true, body: '' })
    expect(chatStore.getState().pendingRetractions.has(CHAT)).toBe(false)
  })

  it.each(['cache page', 'archive page', 'sidebar preview'] as const)('withholds the body and attachment while the %s checks a deferred deletion', async source => {
    const message = lost({ stanzaId: 'archived-trip', body: 'Here are the train tickets', attachment: TRAVEL_ATTACHMENT })
    await recordRetractionBeforeTargetIsCached(message.id)
    reopenChatSnapshot()
    chatStore.setState({ activeConversationId: CHAT })
    if (source === 'cache page') await cache.saveMessageWithResult('chat', message)
    const read = cache.readChatRetractionTargets
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const lookup = vi.spyOn(cache, 'readChatRetractionTargets').mockImplementation(async (...args) => {
      await gate
      return read(...args)
    })
    const observed: Array<Message | undefined> = []
    const unsubscribe = chatStore.subscribe(state => {
      observed.push(state.messages.get(CHAT)?.find(row => row.id === message.id), state.conversationMeta.get(CHAT)?.lastMessage)
    })
    try {
      const state = chatStore.getState()
      const loading = source === 'cache page' ? state.loadMessagesFromCache(CHAT)
        : source === 'archive page' ? state.mergeMAMMessages(CHAT, [message], {}, true, 'backward')
          : state.updateLastMessagePreview(CHAT, message)
      await vi.waitFor(() => expect(lookup).toHaveBeenCalled())
      expect(shown()?.body).not.toBe(message.body)
      expect(shown()?.attachment).toBeUndefined()
      expect(chatStore.getState().conversations.get(CHAT)?.lastMessage?.body).not.toBe(message.body)
      expect(chatStore.getState().conversations.get(CHAT)?.lastMessage?.attachment).toBeUndefined()
      release()
      await loading
      await vi.waitFor(() => {
        const row = source === 'sidebar preview' ? chatStore.getState().conversations.get(CHAT)?.lastMessage : shown()
        expect(row).toMatchObject({ isRetracted: true, body: '' })
      })
      expect(observed.some(row => row && (row.body === message.body || row.attachment?.url === TRAVEL_ATTACHMENT.url))).toBe(false)
    } finally {
      release()
      lookup.mockRestore()
      unsubscribe()
    }
  })

  it.each(['sidebar preview', 'restored sidebar', 'cache peek'] as const)('redacts an exact stanza ID restored from disk before returning a %s', async surface => {
    const message = lost({ stanzaId: 'trip-in-archive', body: 'Here are the train tickets', attachment: TRAVEL_ATTACHMENT })
    if (surface === 'restored sidebar') chatStore.getState().updateLastMessagePreview(CHAT, message)
    await recordRetractionBeforeTargetIsCached(message.stanzaId!)
    const revealed: string[] = []
    const unsubscribe = chatStore.subscribe(state => {
      const preview = state.conversations.get(CHAT)?.lastMessage
      if (preview?.id === message.id) revealed.push(preview.body, preview.attachment?.url ?? '')
    })
    try {
      reopenChatSnapshot()
      expect(chatStore.getState().pendingRetractions.get(CHAT)).toMatchObject([{ targetId: message.stanzaId }])
      if (surface !== 'cache peek') {
        if (surface === 'sidebar preview') chatStore.getState().updateLastMessagePreview(CHAT, message)
        await vi.waitFor(() => expect(chatStore.getState().conversations.get(CHAT)?.lastMessage).toMatchObject({ isRetracted: true, body: '' }))
      } else {
        await cache.saveMessageWithResult('chat', message)
        const [row] = await chatStore.getState().loadMessagesFromCache(CHAT, { peek: true })
        expect(row).toMatchObject({ isRetracted: true, body: '' })
        expect(row.attachment).toBeUndefined()
      }
      expect(revealed).not.toContain(message.body)
      expect(revealed).not.toContain(TRAVEL_ATTACHMENT.url)
    } finally {
      unsubscribe()
    }
  })

  it('rechecks archive precedence after a resumed arrival waits for its duplicate lookup', async () => {
    const message = lost({ from: CHAT, isOutgoing: false, isDelayed: true, stanzaId: 'trip-in-archive',
      body: 'Here are the train tickets', attachment: TRAVEL_ATTACHMENT })
    chatStore.getState().recordPendingRetraction(CHAT, message.id, CHAT)
    reopenChatSnapshot()
    chatStore.setState({ activeConversationId: CHAT })
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const find = cache.findMessageCopies
    const duplicates = vi.spyOn(cache, 'findMessageCopies').mockImplementation(async (...[, id, row, scope]) => {
      if (!('conversationId' in row)) throw new Error('Expected only chat lookups')
      if (row.id === message.id) await blocked
      const copies = await find('chat', id, row, scope)
      return copies.filter((copy): copy is cache.ChatMessageCopy => 'conversationId' in copy.message)
    })
    const authoritative = { ...message, id: 'alternate-travel-update', originId: 'alternate-trip', stanzaId: message.id,
      body: 'The service is running late', attachment: undefined }
    try {
      chatStore.getState().addMessage(message, { resentAfterResume: true })
      await vi.waitFor(() => expect(duplicates).toHaveBeenCalledWith('chat', CHAT, message, ACCOUNT))
      expect(shown()).toBeUndefined()
      await cache.saveMessages('chat', [authoritative])
      release()
      await vi.waitFor(async () => {
        expect(shown()).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
        expect(await cache.getMessage('chat', CHAT, message.id, message)).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
        expect(await cache.getMessage('chat', CHAT, authoritative.id, authoritative)).toMatchObject({ isRetracted: true, body: '' })
      })
    } finally {
      release()
      duplicates.mockRestore()
    }
  })

  it.each(['a different archive ID', 'a shared bare stanza ID'] as const)('rechecks archive precedence on a provisional date page with %s', async fixture => {
    const message = lost({ stanzaId: 'trip-in-archive', ownArchiveId: 'trip-in-archive', ownArchiveBy: ACCOUNT,
      originId: 'outbound-trip', body: 'Here are the train tickets', attachment: TRAVEL_ATTACHMENT })
    await recordRetractionBeforeTargetIsCached(message.id)
    reopenChatSnapshot()
    const page = await chatStore.getState().reconcileHistoryMessages([message])
    expect(page[0]).toMatchObject({ isRetracted: true, body: '' })
    const sharesBareId = fixture === 'a shared bare stanza ID'
    const authoritative = lost({ id: 'alternate-travel-update', originId: sharesBareId ? message.id : 'alternate-trip',
      stanzaId: sharesBareId ? message.stanzaId : message.id, ownArchiveId: 'alternate-trip-archive', ownArchiveBy: ACCOUNT,
      body: 'The service is running late' })
    await cache.saveMessages('chat', [authoritative])
    expect(await chatStore.getState().saveDateLookupPage(CHAT, page, false)).toBe(true)
    expect(page[0]).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
    const expectRecoverableRows = async () => {
      expect(await cache.getMessage('chat', CHAT, message.id, message)).toMatchObject({
        ownArchiveId: message.ownArchiveId, body: message.body, attachment: TRAVEL_ATTACHMENT,
      })
      const target = await cache.getMessage('chat', CHAT, authoritative.id, authoritative)
      expect(target).toMatchObject({ ownArchiveId: authoritative.ownArchiveId, isRetracted: true, body: '' })
      expect(target?.attachment).toBeUndefined()
    }
    await expectRecoverableRows()
    expect(await cachedDeletions([buildSavedMessage(message, ACCOUNT)], ACCOUNT)).toEqual(new Set())

    cache._resetDBForTesting()
    reopenChatSnapshot()
    await expectRecoverableRows()
    const rows = await chatStore.getState().loadMessagesFromCache(CHAT, { peek: true })
    expect(rows.find(row => row.ownArchiveId === message.ownArchiveId)).toMatchObject({ body: message.body, attachment: TRAVEL_ATTACHMENT })
    expect(rows.find(row => row.ownArchiveId === authoritative.ownArchiveId)).toMatchObject({ isRetracted: true, body: '' })
  })

  // FLM-1236: a staged retraction must not bypass the detached page's gap persistence.
  it('keeps both history gaps when a date jump lands on a previously uncached tombstone', async () => {
    const earlier = lost({ id: 'rail-outbound', originId: 'outbound', stanzaId: 'archive-outbound',
      timestamp: new Date('2026-07-14T10:00:00Z'), body: 'I booked the outbound train' })
    const landing = lost({ stanzaId: 'archive-connection', timestamp: new Date('2026-07-16T10:00:00Z'),
      body: 'Change trains at Central' })
    const later = lost({ id: 'rail-return', originId: 'return', stanzaId: 'archive-return',
      timestamp: new Date('2026-07-18T10:00:00Z'), body: 'I booked the return train' })
    await cache.saveMessages('chat', [earlier, later])
    await recordRetractionBeforeTargetIsCached(landing.id)
    reopenChatSnapshot()

    const page = await chatStore.getState().reconcileHistoryMessages([landing])
    expect(await saved()).toBeNull()
    expect(await chatStore.getState().saveDateLookupPage(CHAT, page, false)).toBe(true)
    expect(await saved()).toMatchObject({ isRetracted: true, body: '' })

    reopenChatSnapshot()
    expect(chatStore.getState().conversationGaps.get(CHAT)).toEqual([
      { start: +earlier.timestamp, end: +landing.timestamp, startId: earlier.stanzaId, endId: landing.stanzaId },
      { start: +landing.timestamp, end: +later.timestamp, startId: landing.stanzaId, endId: later.stanzaId },
    ])
  })

  // XEP-SAVED_MESSAGES.md §5: a verified deletion republishes the independent Saved copy without its text.
  it.each(['live arrival', 'date jump'] as const)('queues only the qualified Saved deletion after a %s commits a pending retraction', async path => {
    const target = lost({ stanzaId: 'archive-platform', ownArchiveId: 'archive-platform', ownArchiveBy: ACCOUNT,
      body: 'Use the old station entrance' })
    const companion = lost({ stanzaId: 'archive-clock', ownArchiveId: 'archive-clock', ownArchiveBy: ACCOUNT,
      originId: 'clock-plan', body: 'Wait by the clock' })
    const deletedItem = buildSavedMessage(target, ACCOUNT)
    const intactItem = buildSavedMessage(companion, ACCOUNT)
    clearSavedLocalData(ACCOUNT, false)
    try {
      await recordRetractionBeforeTargetIsCached(target.id)
      reopenChatSnapshot()
      savedStore.getState().reconcileFetch([intactItem, deletedItem])
      expect(savedStore.getState().pending).toEqual({})
      expect(await saved()).toBeNull()

      if (path === 'date jump') {
        const page = await chatStore.getState().reconcileHistoryMessages([target])
        expect(await chatStore.getState().saveDateLookupPage(CHAT, page, false)).toBe(true)
      } else {
        chatStore.getState().addMessage(target)
      }
      await vi.waitFor(async () => expect(await saved()).toMatchObject({ isRetracted: true, body: '' }))
      await vi.waitFor(() => expect(savedStore.getState().entries[deletedItem.id]).toMatchObject({ text: '', deleted: true }))
      expect(savedStore.getState().pending).toEqual({ [deletedItem.id]: 'publish' })
      expect(savedStore.getState().entries[intactItem.id]).toEqual(intactItem)
    } finally {
      clearSavedLocalData(ACCOUNT, false)
    }
  })

  it('keeps an unrelated legacy Saved entry with a reused client ID on arrival, fetch, and notification', async () => {
    const target = lost({ stanzaId: 'archive-platform', ownArchiveId: 'archive-platform', ownArchiveBy: ACCOUNT,
      timestamp: new Date('2026-07-16T10:00:00Z'), body: 'Use the old station entrance' })
    const legacy = buildSavedMessage(lost({ originId: undefined, timestamp: new Date('2026-07-14T10:00:00Z'),
      body: 'Bring the printed timetable' }), ACCOUNT)
    const qualified = buildSavedMessage(target, ACCOUNT)
    clearSavedLocalData(ACCOUNT, false)
    try {
      await recordRetractionBeforeTargetIsCached(target.id)
      reopenChatSnapshot()
      savedStore.getState().reconcileFetch([legacy])
      chatStore.getState().addMessage(target)
      await vi.waitFor(async () => expect(await saved()).toMatchObject({ isRetracted: true, body: '' }))
      await vi.waitFor(() => expect(chatStore.getState().pendingRetractions.has(CHAT)).toBe(false))
      expect(savedStore.getState().entries[legacy.id]).toEqual(legacy)
      expect(savedStore.getState().pending).toEqual({})

      const deleted = await cachedDeletions([legacy, qualified], ACCOUNT)
      expect([...deleted]).toEqual([qualified.id])
      const expectOnlyTargetDeleted = () => {
        expect(savedStore.getState().entries[qualified.id]).toMatchObject({ text: '', deleted: true })
        expect(savedStore.getState().entries[legacy.id]).toEqual(legacy)
        expect(savedStore.getState().pending).toEqual({ [qualified.id]: 'publish' })
      }
      savedStore.getState().reset()
      savedStore.getState().reconcileFetch([legacy, qualified], undefined, deleted)
      expectOnlyTargetDeleted()

      savedStore.getState().reset()
      savedStore.getState().reconcileFetch([legacy])
      savedStore.getState().applyNotify({ upserts: [qualified], removedIds: [] }, deleted)
      expectOnlyTargetDeleted()
    } finally {
      clearSavedLocalData(ACCOUNT, false)
    }
  })

  it.each(['fetch', 'notification', 'pending queue'])('uses only qualified ledger identity to redact Saved text on %s', async path => {
    const target = lost({ stanzaId: 'desk-37', ownArchiveId: 'ticket-89', ownArchiveBy: ACCOUNT,
      originId: undefined, body: 'Use the old station entrance' })
    const otherTarget = lost({ id: 'station-map', stanzaId: 'desk-37', ownArchiveId: 'ticket-90', ownArchiveBy: ACCOUNT,
      originId: undefined, body: 'Use the old station map' })
    const originOnlyTarget = lost({ id: 'meeting-plan', stanzaId: 'desk-38', originId: 'message-meeting-plan',
      body: 'Use the old meeting point' })
    const foreignIdCollision = buildSavedMessage(lost({ id: 'timetable', originId: undefined, stanzaId: 'desk-37',
      ownArchiveId: 'desk-37', ownArchiveBy: ACCOUNT, body: 'Bring the printed timetable' }), ACCOUNT)
    const unqualifiedIdCollision = buildSavedMessage(lost({ id: 'platform', originId: undefined, stanzaId: 'desk-38',
      ownArchiveId: 'desk-38', ownArchiveBy: ACCOUNT, body: 'Wait at platform four' }), ACCOUNT)
    const otherAuthority = buildSavedMessage(lost({ id: 'directions', originId: undefined, ownArchiveId: 'ticket-89',
      ownArchiveBy: CHAT, body: 'I will wait outside the station' }), ACCOUNT)
    const otherAuthor = buildSavedMessage({ ...originOnlyTarget, from: CHAT, isOutgoing: false, body: 'Take the earlier train' }, ACCOUNT)
    const proven = [
      buildSavedMessage({ ...target, id: 'archived-platform' }, ACCOUNT),
      buildSavedMessage(otherTarget, ACCOUNT),
      buildSavedMessage({ ...originOnlyTarget, ownArchiveId: 'meeting-89', ownArchiveBy: ACCOUNT }, ACCOUNT),
    ]
    const intact = [foreignIdCollision, unqualifiedIdCollision, otherAuthority, otherAuthor]
    const items = [...intact, ...proven]
    clearSavedLocalData(ACCOUNT, false)
    try {
      if (path === 'pending queue') {
        for (const item of items) expect(savedStore.getState().save(item)).toBe(true)
        savedStore.getState().reset()
      }
      await retractChatMessageInStorage(CHAT, { ...target, ownArchiveId: undefined, ownArchiveBy: undefined }, {}, ACCOUNT)
      await retractChatMessageInStorage(CHAT, target, {}, ACCOUNT)
      await retractChatMessageInStorage(CHAT, otherTarget, {}, ACCOUNT)
      await retractChatMessageInStorage(CHAT, originOnlyTarget, {}, ACCOUNT)
      expect(await persistRetractionLedger(ACCOUNT)).toBe(true)
      expect(await cache.getMessages('chat', CHAT)).toEqual([])

      savedStore.getState().reset()
      _clearRetractedIdentitiesForTesting()
      expect(await ensureRetractionLedger(ACCOUNT)).toBe(true)
      if (path === 'fetch') savedStore.getState().reconcileFetch(items)
      else if (path === 'notification') savedStore.getState().applyNotify({ upserts: items, removedIds: [] })
      else savedStore.getState().hydratePending()

      for (const item of intact) {
        expect(savedStore.getState().entries[item.id]).toEqual(item)
        expect(savedStore.getState().pending[item.id]).toBe(path === 'pending queue' ? 'publish' : undefined)
      }
      for (const item of proven) {
        expect(savedStore.getState().entries[item.id]).toMatchObject({ text: '', deleted: true })
        expect(savedStore.getState().pending[item.id]).toBe('publish')
      }
    } finally {
      clearSavedLocalData(ACCOUNT, false)
    }
  })

  it('does not use a raw replay mask as Saved deletion evidence from the cache or the ledger', async () => {
    const retired = lost({ stanzaId: 'desk-37', originId: undefined, body: 'Use the old station entrance' })
    const accountCopy = lost({ id: 'timetable', stanzaId: 'desk-37', originId: 'timetable-revised',
      ownArchiveId: 'desk-37', ownArchiveBy: ACCOUNT, body: 'Bring the printed timetable' })
    const intact = buildSavedMessage(accountCopy, ACCOUNT)
    const originOnly = buildSavedMessage({ ...accountCopy, ownArchiveId: undefined, ownArchiveBy: undefined }, ACCOUNT)
    clearSavedLocalData(ACCOUNT, false)
    try {
      await retractChatMessageInStorage(CHAT, retired, {}, ACCOUNT)
      await cache.saveMessages('chat', [accountCopy])
      await cache.saveMessages('chat', [{ ...accountCopy, body: 'Bring the printed timetable and the ticket' }])
      const replayed = await cache.getMessageByStanzaId('chat', CHAT, 'desk-37')
      expect(replayed).toMatchObject({ isRetracted: true, body: '' })
      const resident = reconcileCorrectionHandoff(accountCopy, replayed!, ACCOUNT)
      expect(resident).toMatchObject({ isRetracted: true, body: '' })
      await cache.saveMessages('chat', [resident!])
      expect(await persistRetractionLedger(ACCOUNT)).toBe(true)
      _clearRetractedIdentitiesForTesting()
      expect(await ensureRetractionLedger(ACCOUNT)).toBe(true)

      savedStore.getState().reconcileFetch([originOnly])
      expect(savedStore.getState().entries[originOnly.id]).toEqual(originOnly)
      expect(savedStore.getState().pending).toEqual({})
      expect(await cachedDeletions([intact], ACCOUNT)).toEqual(new Set())
      savedStore.getState().reconcileFetch([intact])
      expect(savedStore.getState().entries[intact.id]).toEqual(intact)
      await chatStore.getState().loadMessagesFromCache(CHAT)
      const update = vi.spyOn(cache, 'updateMessage')
      try {
        chatStore.getState().updateMessage(CHAT, accountCopy, { deliveryError: UNCONFIRMED_DELIVERY_ERROR })
        await vi.waitFor(() => expect(update).toHaveBeenCalled())
        await update.mock.results[0].value
        expect(savedStore.getState().entries[intact.id]).toEqual(intact)
        expect(await cachedDeletions([intact], ACCOUNT)).toEqual(new Set())
      } finally {
        update.mockRestore()
      }

      const cached = await cache.getMessageByStanzaId('chat', CHAT, 'desk-37')
      expect(cached).not.toBeNull()
      await retractChatMessageInStorage(CHAT, cached!, {}, ACCOUNT)
      expect(await persistRetractionLedger(ACCOUNT)).toBe(true)
      const deleted = await cachedDeletions([intact], ACCOUNT)
      expect([...deleted]).toEqual([intact.id])
      expect(savedStore.getState().entries[intact.id]).toMatchObject({ text: '', deleted: true })
      expect(savedStore.getState().pending).toEqual({ [intact.id]: 'publish' })
    } finally {
      clearSavedLocalData(ACCOUNT, false)
    }
  })

  // FLM-1236: learning a new archive identity must not certify a legacy deletion for Saved.
  it.each(['managed duplicate', 'archive merge', 'archive-only cache patch'] as const)('does not turn a legacy tombstone into Saved proof during %s', async via => {
    const stanzaId = 'desk-37'
    const legacy = lost({ id: 'old-timetable', stanzaId, originId: undefined, body: '', isRetracted: true, retractedAt: new Date(2000) })
    const arrival = lost({ id: 'new-timetable', stanzaId, originId: 'updated-timetable', ownArchiveId: stanzaId, ownArchiveBy: ACCOUNT,
      body: 'Bring the printed timetable', timestamp: new Date(3000) })
    const originOnly = buildSavedMessage({ ...arrival, ownArchiveId: undefined, ownArchiveBy: undefined }, ACCOUNT)
    const archived = buildSavedMessage(arrival, ACCOUNT)
    await cache.saveMessages('chat', [legacy])
    await chatStore.getState().loadMessagesFromCache(CHAT)
    expect(chatStore.getState().messages.get(CHAT)).toMatchObject([{ isRetracted: true }])

    if (via === 'managed duplicate') {
      const recovery = new InboundRecovery(() => {})
      recovery.deliver('travel-stream', 1, arrival, () => chatStore.getState().addMessage(arrival))
      flushKey(CHAT_SNAPSHOT)
      await vi.waitFor(() => expect(recovery.through('travel-stream', 1)).toBe(1))
    } else if (via === 'archive merge') {
      await cache.deleteConversationMessages('chat', CHAT)
      chatStore.getState().mergeMAMMessages(CHAT, [arrival], { first: arrival.ownArchiveId }, true, 'backward')
    } else {
      await expect(cache.updateMessageWithResult('chat', CHAT, legacy.id, {
        ownArchiveId: arrival.ownArchiveId, ownArchiveBy: ACCOUNT,
      }, ACCOUNT, ACCOUNT, legacy)).resolves.toBe('updated')
    }

    await vi.waitFor(async () => expect(await cache.getMessageByStanzaId('chat', CHAT, stanzaId)).toMatchObject({
      ownArchiveId: arrival.ownArchiveId, ownArchiveBy: ACCOUNT, body: '', isRetracted: true,
      ...(via === 'archive-only cache patch' ? {} : { originId: arrival.originId }),
    }))
    expect(await cachedDeletions([originOnly, archived], ACCOUNT)).toEqual(new Set())
  })

  it('keeps a ledger-only Saved deletion after a stale renderer rewrites and removes its older record', async () => {
    const original = lost({ id: 'station-entrance', stanzaId: 'desk-48', originId: undefined, body: 'Use the north entrance' })
    const archived = { ...original, ownArchiveId: 'station-archive-15', ownArchiveBy: ACCOUNT }
    const item = buildSavedMessage({ ...archived, id: 'archived-station-entrance' }, ACCOUNT)
    clearSavedLocalData(ACCOUNT, false)
    try {
      await retractChatMessageInStorage(CHAT, original, {}, ACCOUNT)
      expect(await persistRetractionLedger(ACCOUNT)).toBe(true)
      const [legacy] = await ledger.loadRetractions(ACCOUNT)
      expect(legacy).toBeDefined()
      await retractChatMessageInStorage(CHAT, archived, {}, ACCOUNT)
      expect(await persistRetractionLedger(ACCOUNT)).toBe(true)
      expect(await cache.getMessages('chat', CHAT)).toEqual([])

      const expectRedactionAfterReload = async () => {
        _clearRetractedIdentitiesForTesting()
        expect(await ensureRetractionLedger(ACCOUNT)).toBe(true)
        savedStore.getState().reset()
        savedStore.getState().reconcileFetch([item])
        expect(savedStore.getState().entries[item.id]).toMatchObject({ text: '', deleted: true })
        expect(savedStore.getState().pending).toEqual({ [item.id]: 'publish' })
      }
      await ledger.persistRetractions(ACCOUNT, [{ ...legacy, aliases: [
        ...new Set([...legacy.aliases, ...chatRetractionAliases({ ...original, id: 'relayed-station-entrance' })]),
      ] }], [])
      await expectRedactionAfterReload()
      await ledger.persistRetractions(ACCOUNT, [], [legacy.key])
      await expectRedactionAfterReload()
    } finally {
      clearSavedLocalData(ACCOUNT, false)
    }
  })

  it('does not return or save a date page whose deferred deletion lookup stays unavailable', async () => {
    const message = lost({ stanzaId: 'archived-trip', body: 'Here are the train tickets', attachment: TRAVEL_ATTACHMENT })
    await recordRetractionBeforeTargetIsCached(message.id)
    reopenChatSnapshot()
    const read = IDBDatabase.prototype.transaction
    let rejected = 0
    const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
      if (this.name === `fluux-message-cache:${ACCOUNT}` && args[0] === 'messages-canonical' && args[1] !== 'readwrite') {
        rejected++
        throw new DOMException('The archive could not be read', 'InvalidStateError')
      }
      return read.apply(this, args)
    })
    try {
      await expect(chatStore.getState().reconcileHistoryMessages([message]).then(rows =>
        chatStore.getState().saveDateLookupPage(CHAT, rows, false),
      )).rejects.toThrow('Could not verify a pending chat retraction')
      expect(rejected).toBe(2)
    } finally {
      transactions.mockRestore()
    }
    expect(await saved()).toBeNull()
    expect(chatStore.getState().pendingRetractions.get(CHAT)).toMatchObject([{ targetId: message.id }])
  })

  it('keeps the record when the only copy cannot be saved, and still shows the mark', async () => {
    chatStore.setState({ messages: new Map([[CHAT, [lost()]]]) })
    vi.spyOn(cache, 'updateChatMessageIf').mockResolvedValue('failed')

    await expect(mark()).resolves.toBe(false)

    expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
  })

  it('does not write a message meant to stay out of history', async () => {
    chatStore.setState({ messages: new Map([[CHAT, [{ ...lost(), noLocalStore: true } as Message]]]) })

    await expect(mark()).resolves.toBe(true)

    expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
    expect(await saved()).toBeNull()
  })

  /** Run `arrive` after the store has checked its copies and just before the guarded history write. */
  const justBeforeWrite = (arrive: () => Promise<unknown>) => {
    const write = cache.updateChatMessageIf
    vi.spyOn(cache, 'updateChatMessageIf').mockImplementation(async (...args) => {
      await arrive()
      return write(...args)
    })
  }

  it('does not replace a server error committed just before the write', async () => {
    await cache.saveMessages('chat', [lost()])
    justBeforeWrite(() => cache.updateMessage('chat', CHAT, 'lost-1', { deliveryError: serverError }, lost().from))

    await expect(mark()).resolves.toBe(true)

    expect((await saved())?.deliveryError).toEqual(serverError)
  })

  it('does not mark an archived copy committed just before the write', async () => {
    await cache.saveMessages('chat', [lost()])
    justBeforeWrite(() => cache.saveMessages('chat', [lost({ stanzaId: 'archive-1' })]))

    await expect(mark()).resolves.toBe(true)

    const row = await saved()
    expect(row?.stanzaId).toBe('archive-1')
    expect(row?.deliveryError).toBeUndefined()
  })

  it('a Retry pressed while the mark is being written wins, in the row and in history', async () => {
    await cache.saveMessages('chat', [lost({ deliveryError: UNCONFIRMED_DELIVERY_ERROR })])
    await chatStore.getState().loadMessagesFromCache(CHAT)
    const write = cache.updateChatMessageIf
    vi.spyOn(cache, 'updateChatMessageIf').mockImplementation(async (...args) => {
      const written = await write(...args)
      chatStore.getState().updateMessage(CHAT, 'lost-1', { deliveryError: undefined })
      return written
    })

    await mark()

    await vi.waitFor(async () => expect((await saved())?.deliveryError).toBeUndefined())
    expect(shown()?.deliveryError).toBeUndefined()
  })

  describe('through the SDK error binding', () => {
    let unbind: () => void
    let client: ReturnType<typeof createMockClientWithSDKEvents>
    beforeEach(() => {
      client = createMockClientWithSDKEvents()
      unbind = createStoreBindings(client, () => ({
        ...createMockStoreRefs(), chat: chatStore.getState(),
      }) as unknown as StoreRefs)
    })
    afterEach(() => unbind())
    const report = (onSettled: (settled: boolean) => void) =>
      client.emit('chat:message-unconfirmed', { conversationId: CHAT, messageId: 'lost-1', onSettled })
    const serverRejects = () =>
      client.emit('chat:message-error', { conversationId: CHAT, messageId: 'lost-1', error: serverError })

    it('keeps a queued mark when the error cannot reach a row that is only in saved history', async () => {
      await cache.saveMessages('chat', [lost()])
      const { reached, release } = pauseHydration()
      const loading = chatStore.getState().loadMessagesFromCache(CHAT)
      await reached
      const onSettled = vi.fn()

      report(onSettled)
      serverRejects()
      release()
      await loading

      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith(true))
      expect((await saved())?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
      expect(shown()?.deliveryError).toEqual(UNCONFIRMED_DELIVERY_ERROR)
    })

    it('lets the error replace a queued mark when it reaches the displayed row', async () => {
      await cache.saveMessages('chat', [lost()])
      await chatStore.getState().loadMessagesFromCache(CHAT)
      const { reached, release } = pauseHydration()
      const loading = chatStore.getState().loadMessagesFromCache(CHAT)
      await reached
      const onSettled = vi.fn()

      report(onSettled)
      serverRejects()
      release()
      await loading

      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith(true))
      await vi.waitFor(async () => expect((await saved())?.deliveryError).toEqual(serverError))
      expect(shown()?.deliveryError).toEqual(serverError)
    })

    /** The history write of the server's error fails, as a full or unavailable browser store would. */
    const errorSaveFails = () => vi.spyOn(cache, 'updateMessage').mockRejectedValue(new Error('write failed'))

    it('saves the error itself when the error\'s own write fails while the mark is queued', async () => {
      await cache.saveMessages('chat', [lost()])
      await chatStore.getState().loadMessagesFromCache(CHAT)
      const { reached, release } = pauseHydration()
      const loading = chatStore.getState().loadMessagesFromCache(CHAT)
      await reached
      errorSaveFails()
      const onSettled = vi.fn()

      report(onSettled)
      serverRejects()
      release()
      await loading

      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith(true))
      expect((await saved())?.deliveryError).toEqual(serverError)
      expect(shown()?.deliveryError).toEqual(serverError)
    })

    it('keeps the record when neither the error nor the mark can be saved', async () => {
      await cache.saveMessages('chat', [lost()])
      await chatStore.getState().loadMessagesFromCache(CHAT)
      const { reached, release } = pauseHydration()
      const loading = chatStore.getState().loadMessagesFromCache(CHAT)
      await reached
      errorSaveFails()
      vi.spyOn(cache, 'updateChatMessageIf').mockResolvedValue('failed')
      const onSettled = vi.fn()

      report(onSettled)
      serverRejects()
      release()
      await loading

      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith(false))
      expect((await saved())?.deliveryError).toBeUndefined()
    })

    it('keeps the record when an error arrives during the write and its save fails, and saves it on the next report', async () => {
      await cache.saveMessages('chat', [lost()])
      await chatStore.getState().loadMessagesFromCache(CHAT)
      errorSaveFails()
      const write = cache.updateChatMessageIf
      const writing = vi.spyOn(cache, 'updateChatMessageIf').mockImplementationOnce(async (...args) => {
        serverRejects()
        return write(...args)
      })
      const first = vi.fn()

      report(first)

      await vi.waitFor(() => expect(first).toHaveBeenCalledWith(false))
      expect((await saved())?.deliveryError).toBeUndefined()
      writing.mockRestore()

      const second = vi.fn()
      report(second)

      await vi.waitFor(() => expect(second).toHaveBeenCalledWith(true))
      expect((await saved())?.deliveryError).toEqual(serverError)
    })
  })

  it('a Retry cancels a mark queued behind a history load', async () => {
    await cache.saveMessages('chat', [lost({ deliveryError: UNCONFIRMED_DELIVERY_ERROR })])
    await chatStore.getState().loadMessagesFromCache(CHAT)
    const { reached, release } = pauseHydration()
    const loading = chatStore.getState().loadMessagesFromCache(CHAT)
    await reached
    const marking = mark()

    chatStore.getState().updateMessage(CHAT, 'lost-1', { deliveryError: undefined })
    release()
    await loading

    // History holds neither the mark nor an answer, so this mark reports nothing as settled.
    await expect(marking).resolves.toBe(false)
    await vi.waitFor(async () => expect((await saved())?.deliveryError).toBeUndefined())
    expect(shown()?.deliveryError).toBeUndefined()
    await chatStore.getState().loadMessagesFromCache(CHAT)
    expect(shown()?.deliveryError).toBeUndefined()
  })
})
