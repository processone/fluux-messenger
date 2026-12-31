import { describe, it, expect, expectTypeOf, beforeEach, afterEach, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
import type { Message, RoomMessage } from '../core/types'
import { _resetStorageScopeForTesting, setStorageScopeJid } from './storageScope'
import { selectCatchUpQuery } from './mamCatchUpUtils'
import { CHAT_SCOPE, canonicalKey, identityKeys, receiptQualifiedKey, roomScope, type RoomIdentityFields } from './messageIdentity'
import {
  _clearRetractedIdentitiesForTesting,
  noteRetractedIdentity,
  roomRetractionAliases,
} from './retractedIdentities'

/** Room-scoped bindings of the shared ladder, as the cache itself uses them. */
const roomIdentityKeys = (m: RoomIdentityFields) => identityKeys(roomScope(m.roomJid), m)
const roomCanonicalKey = (m: RoomIdentityFields) => canonicalKey(roomScope(m.roomJid), m)

// Must import after fake-indexeddb/auto
import * as messageCache from './messageCache'
import * as cacheApi from '../cache'
import { mergeRows, _contentProjectionForTesting } from './messageCache'
import type { StoredMessage, StoredRoomMessage } from './messageCache'

/**
 * Create a mock Message for testing
 */
function createMockMessage(conversationId: string, overrides: Partial<Message> = {}): Message {
  return {
    stanzaId: undefined, originId: undefined,
    type: 'chat',
    id: `msg-${Math.random().toString(36).slice(2)}`,
    conversationId,
    from: 'user@example.com',
    body: 'Test message',
    timestamp: new Date(),
    isOutgoing: false,
    ...overrides,
  }
}

/**
 * Create a mock RoomMessage for testing
 */
function createMockRoomMessage(roomJid: string, overrides: Partial<RoomMessage> = {}): RoomMessage {
  return {
    stanzaId: undefined, originId: undefined, occupantId: undefined,
    type: 'groupchat',
    id: `room-msg-${Math.random().toString(36).slice(2)}`,
    roomJid,
    from: `${roomJid}/user`,
    body: 'Test room message',
    timestamp: new Date(),
    isOutgoing: false,
    nick: 'user',
    ...overrides,
  }
}

describe('messageCache', () => {
  it('preserves public single-message save return types', () => {
    expectTypeOf(cacheApi.saveMessage).returns.toEqualTypeOf<Promise<void>>()
    expectTypeOf(cacheApi.saveMessage).returns.toEqualTypeOf<Promise<void>>()
  })

  beforeEach(async () => {
    _resetStorageScopeForTesting()
    _clearRetractedIdentitiesForTesting()
    // Reset IndexedDB completely before each test
    // This ensures test isolation with fake-indexeddb
    globalThis.indexedDB = new IDBFactory()
    // Reset the module's internal db reference
    ;(messageCache as { _resetDBForTesting?: () => void })._resetDBForTesting?.()
  })

  afterEach(async () => {
    // Clean up
    try {
      await messageCache.clearAllMessages()
    } catch {
      // Ignore errors during cleanup
    }
  })

  describe('isMessageCacheAvailable', () => {
    it('should return true when IndexedDB is available', () => {
      expect(messageCache.isMessageCacheAvailable()).toBe(true)
    })
  })

  // Plan: a forwarded copy holds the forwarded text, so a retraction removes it with the body.
  it('keeps a forwarded copy across a reload and scrubs it when the message is retracted', async () => {
    const forwarded = { author: 'Bob', text: 'Ship it', timestamp: 1000 }
    await messageCache.saveMessage('chat', createMockMessage('alice@example.com', { id: 'fwd', body: 'look', forwarded }))
    expect((await messageCache.getMessages('chat', 'alice@example.com')).find(m => m.id === 'fwd')?.forwarded).toEqual(forwarded)
    await messageCache.saveMessage('chat', createMockMessage('alice@example.com', { id: 'fwd', body: '', forwarded, isRetracted: true, retractedAt: new Date(2000) }))
    const stored = (await messageCache.getMessages('chat', 'alice@example.com')).find(m => m.id === 'fwd')
    expect(stored?.isRetracted).toBe(true)
    expect(stored?.forwarded).toBeUndefined()
  })

  it('gets mixed chat and sender-scoped room references in one batch', async () => {
    const roomJid = 'team@conference.example.com'
    await messageCache.saveMessage('chat', createMockMessage('alice@example.com', {
      id: 'chat-found',
      body: 'chat body',
    }))
    await messageCache.saveMessages('room', [
      createMockRoomMessage(roomJid, {
        id: 'shared-id',
        from: `${roomJid}/Alice`,
        nick: 'Alice',
        body: 'Alice body',
      }),
      createMockRoomMessage(roomJid, {
        id: 'shared-id',
        from: `${roomJid}/Bob`,
        nick: 'Bob',
        body: 'Bob body',
      }),
    ])

    const result = await messageCache.getMessagesByReferences(
      [
        { conversationId: 'alice@example.com', id: 'chat-found' },
        { conversationId: 'alice@example.com', id: 'chat-missing' },
      ],
      [
        { roomJid, id: 'shared-id', from: `${roomJid}/Alice` },
        { roomJid, id: 'shared-id', from: `${roomJid}/Bob` },
        { roomJid, id: 'room-missing', from: `${roomJid}/Alice` },
      ]
    )

    expect(result.chatMessages.map(message => message?.body ?? null)).toEqual(['chat body', null])
    expect(result.roomMessages.map(message => message?.body ?? null)).toEqual([
      'Alice body',
      'Bob body',
      null,
    ])
  })

  it('resolves repeated chat ids inside their own conversations', async () => {
    const alpha = 'alpha@example.com'
    const beta = 'beta@example.com'
    const id = 'reused-client-id'
    const alphaMessage = createMockMessage(alpha, {
      id,
      body: 'alpha original',
      timestamp: new Date(1000),
    })
    const betaMessage = createMockMessage(beta, {
      id,
      body: 'beta original',
      timestamp: new Date(2000),
    })
    await messageCache.saveMessages('chat', [alphaMessage, betaMessage])

    expect((await messageCache.getMessage('chat', alpha, id))?.body).toBe('alpha original')
    expect((await messageCache.getMessage('chat', beta, id))?.body).toBe('beta original')
    expect((await messageCache.getMessagesByReferences(
      [{ conversationId: alpha, id }, { conversationId: beta, id }],
      []
    )).chatMessages.map((message) => message?.body)).toEqual(['alpha original', 'beta original'])
    expect((await messageCache.getMessagesAround('chat', beta, { id }, { before: 0, after: 0 }))
      .map((message) => message.body)).toEqual(['beta original'])

    await messageCache.updateMessage('chat', beta, id, { body: 'beta updated' }, betaMessage.from)
    expect((await messageCache.getMessage('chat', alpha, id))?.body).toBe('alpha original')
    expect((await messageCache.getMessage('chat', beta, id))?.body).toBe('beta updated')

    await messageCache.deleteMessage('chat', beta, id, betaMessage.from)
    expect((await messageCache.getMessage('chat', alpha, id))?.body).toBe('alpha original')
    expect(await messageCache.getMessage('chat', beta, id)).toBeNull()
  })

  // fluux-room-nick-reuse-false-deletion: a departed occupant's row and a new
  // occupant's message share room, nick and client id, so they share the from+id
  // rung of the ladder. Only the XEP-0421 occupant-id separates them, and without
  // that guard the merge folds the newcomer into the tombstoned row and scrubs a
  // body the user never deleted.
  it('does not merge a reused nick across an occupant-id conflict', async () => {
    const roomJid = 'team@conference.example.com'
    const departed = createMockRoomMessage(roomJid, {
      id: 'collide',
      from: `${roomJid}/Alice`,
      nick: 'Alice',
      occupantId: 'occupant-departed',
      body: 'the departed occupant said this',
      isRetracted: true,
      retractedAt: new Date(1000),
    })
    const newcomer = createMockRoomMessage(roomJid, {
      id: 'collide',
      from: `${roomJid}/Alice`,
      nick: 'Alice',
      occupantId: 'occupant-newcomer',
      body: 'the new occupant said this',
    })
    // Same ladder keys — the collision is real, not an artefact of the fixture.
    expect(roomIdentityKeys(departed)).toEqual(roomIdentityKeys(newcomer))

    await messageCache.saveMessage('room', departed)
    await messageCache.saveMessage('room', newcomer)

    const stored = await messageCache.getMessages('room', roomJid)
    const original = stored.find((m) => m.occupantId === 'occupant-departed')
    const survivor = stored.find((m) => m.occupantId === 'occupant-newcomer')
    expect(stored).toHaveLength(2)
    expect(original?.body).toBe('')
    expect(original?.isRetracted).toBe(true)
    expect(survivor?.body).toBe('the new occupant said this')
    expect(survivor?.isRetracted).toBeFalsy()
  })

  it('reads every identity key back from rows stored without them', async () => {
    const conversationId = 'legacy@example.com'
    const roomJid = 'legacy@conference.example.com'
    const chatRow: StoredMessage = {
      type: 'chat', id: 'legacy-chat', conversationId, from: conversationId, body: 'hi', timestamp: 1000, isOutgoing: false,
      cacheKey: '', identityKeys: [], ids: ['legacy-chat'],
    }
    chatRow.cacheKey = messageCache.chatCacheKey(chatRow)
    chatRow.identityKeys = identityKeys(CHAT_SCOPE, chatRow)
    await messageCache.getMessages('chat', conversationId)
    const db = await openDB('fluux-message-cache')
    const tx = db.transaction(['messages-canonical', 'room-messages-canonical'], 'readwrite')
    await tx.objectStore('messages-canonical').put(chatRow as never)
    await tx.objectStore('room-messages-canonical').put(rrow({ id: 'legacy-room', roomJid, from: `${roomJid}/alice` }) as never)
    await tx.done
    db.close()

    const [chat] = await messageCache.getMessages('chat', conversationId)
    const [room] = await messageCache.getMessages('room', roomJid)

    expect(Object.keys(chat)).toEqual(expect.arrayContaining(['stanzaId', 'originId']))
    expect(Object.keys(room)).toEqual(expect.arrayContaining(['stanzaId', 'originId', 'occupantId']))
  })

  it('expands only the compatible component across mixed weaker-tier matches', async () => {
    const roomJid = 'component@conference.example.com'
    const shared = { id: 'collide', from: `${roomJid}/Alice`, nick: 'Alice' }
    const departed = createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-OLD',
      occupantId: 'occupant-departed',
    })
    const target = createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-NEW',
      occupantId: 'occupant-newcomer',
    })
    const compatible = createMockRoomMessage(roomJid, {
      ...shared,
      originId: 'ORIGIN-NEW',
      occupantId: 'occupant-newcomer',
    })

    await messageCache.getMessages('room', roomJid)
    const db = await openDB('fluux-message-cache')
    const tx = db.transaction('room-messages-canonical', 'readwrite')
    for (const message of [departed, target, compatible]) {
      await tx.store.put(rrow({
        ...message,
        timestamp: message.timestamp.getTime(),
        // Stored rows keep epoch millis, not Dates — mirror serializeRoomMessage
        // exactly so a fixture round-trips the way production does.
        retractedAt: message.retractedAt?.getTime(),
        pollClosedAt: message.pollClosedAt?.getTime(),
        receivedAt: message.receivedAt?.getTime(),
      }) as never)
    }
    await tx.done
    db.close()
    const copies = await messageCache.findMessageCopies('room', roomJid, {
      ...target,
      occupantId: undefined,
    })

    expect(copies.map((copy) => copy.message.occupantId)).toEqual([
      'occupant-newcomer',
      'occupant-newcomer',
    ])
    expect(copies.map((copy) => copy.message.stanzaId ?? copy.message.originId).sort())
      .toEqual(['ARCHIVE-NEW', 'ORIGIN-NEW'])
  })

  it('does not let an occupant-less copy bridge conflicting cached rows', async () => {
    const roomJid = 'bridge@conference.example.com'
    const shared = { id: 'collide', from: `${roomJid}/Alice`, nick: 'Alice' }
    const departed = createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-OLD',
      occupantId: 'occupant-departed',
      body: '',
      isRetracted: true,
      retractedAt: new Date(1000),
    })
    const newcomer = createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-NEW',
      occupantId: 'occupant-newcomer',
      body: 'visible newcomer body',
    })
    const ambiguousArchiveCopy = createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-NEW',
      occupantId: undefined,
      body: 'visible newcomer body',
    })

    await messageCache.saveMessage('room', departed)
    await messageCache.saveMessage('room', newcomer)
    await messageCache.saveMessage('room', ambiguousArchiveCopy)

    const stored = await messageCache.getMessages('room', roomJid)
    const visible = stored.find((message) => message.occupantId === 'occupant-newcomer')
    expect(stored).toHaveLength(2)
    expect(visible?.body).toBe('visible newcomer body')
    expect(visible?.isRetracted).toBeFalsy()
  })

  it('resolves an authoritative room tier before a fallback occupant collision', async () => {
    const roomJid = 'tiered@conference.example.com'
    const shared = { id: 'collide', from: `${roomJid}/Alice`, nick: 'Alice' }
    await messageCache.saveMessage('room', createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-OLD',
      occupantId: 'occupant-departed',
      body: 'old occupant body',
    }))
    await messageCache.saveMessage('room', createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-NEW',
      occupantId: 'occupant-newcomer',
      body: '',
      isRetracted: true,
      retractedAt: new Date(1000),
    }))
    const archiveCopy = createMockRoomMessage(roomJid, {
      ...shared,
      stanzaId: 'ARCHIVE-NEW',
      originId: 'ORIGIN-NEW',
      occupantId: undefined,
      body: 'body that must stay retracted',
    })

    expect(await messageCache.areRetractedInCache([archiveCopy])).toEqual([true])
    await messageCache.saveMessage('room', archiveCopy)

    const stored = await messageCache.getMessages('room', roomJid)
    const target = stored.find((message) => message.stanzaId === 'ARCHIVE-NEW')
    expect(stored).toHaveLength(2)
    expect(target?.originId).toBe('ORIGIN-NEW')
    expect(target?.occupantId).toBe('occupant-newcomer')
    expect(target?.isRetracted).toBe(true)
    expect(target?.body).toBe('')
  })

  // The complement: two copies of ONE message still merge. A local echo carries
  // no occupant-id, so an absent id must never be read as a conflict.
  it('still merges copies when only one carries an occupant-id', async () => {
    const roomJid = 'team@conference.example.com'
    await messageCache.saveMessage('room', createMockRoomMessage(roomJid, {
      id: 'echo', from: `${roomJid}/Alice`, nick: 'Alice', originId: 'ORIGIN-1', body: 'hello',
    }))
    await messageCache.saveMessage('room', createMockRoomMessage(roomJid, {
      id: 'echo', from: `${roomJid}/Alice`, nick: 'Alice', originId: 'ORIGIN-1',
      stanzaId: 'ARCHIVE-1', occupantId: 'occupant-alice', body: 'hello',
    }))

    const stored = await messageCache.getMessages('room', roomJid)
    expect(stored).toHaveLength(1)
    expect(stored[0].stanzaId).toBe('ARCHIVE-1')
  })

  // The delivery-channel clause (docs/MESSAGE_IDENTIFIERS.md §3) on the durable
  // side: a first delivery sharing a bare from+id key with a held row is another
  // message. The later one is preserved under a receipt-qualified key instead of
  // being folded into — or overwriting — the row already holding that key, and a
  // re-delivery attaches to exactly one of them.
  describe('a first delivery colliding with a tombstone on the from+id rung', () => {
    const roomJid = 'legacy-room@conference.example.com'
    const shared = { id: 'reused', from: `${roomJid}/alice`, nick: 'alice' }
    const ledgerScope = { kind: 'room' as const, entityId: roomJid }
    const tombstone = () => createMockRoomMessage(roomJid, {
      ...shared, body: '', isRetracted: true, retractedAt: new Date(1_500), timestamp: new Date(1_000), receivedAt: new Date(1_000),
    })
    const newcomer = () => createMockRoomMessage(roomJid, {
      ...shared, body: 'the newcomer wrote this', timestamp: new Date(2_000), receivedAt: new Date(2_000),
    })
    /** A delayed copy of `message`, received after both rows exist. */
    const redelivered = (message: RoomMessage, overrides: Partial<RoomMessage> = {}): RoomMessage =>
      ({ ...message, isDelayed: true, receivedAt: new Date(3_000), ...overrides })
    const bodies = async () => (await messageCache.getMessages('room', roomJid)).map((m) => [m.body, m.isRetracted === true])

    it('keeps both rows, the newcomer under its receipt-qualified key', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())

      expect(await bodies()).toEqual([['', true], ['the newcomer wrote this', false]])
      const db = await openDB('fluux-message-cache')
      const keys = await db.getAllKeys('room-messages-canonical')
      db.close()
      expect(keys).toContain(canonicalKey(roomScope(roomJid), tombstone()))
      expect(keys).toContain(receiptQualifiedKey(roomScope(roomJid), newcomer()))
    })

    it('re-saves the newcomer onto its own row, not a third one', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())
      await messageCache.saveMessage('room', newcomer())

      expect(await bodies()).toEqual([['', true], ['the newcomer wrote this', false]])
    })

    // A late joiner holds Alice's message as a history copy; Bob's live message
    // is still received after it.
    it('keeps a first delivery apart from a delayed tombstone too', async () => {
      await messageCache.saveMessage('room', { ...tombstone(), isDelayed: true })
      await messageCache.saveMessage('room', newcomer())

      expect(await bodies()).toEqual([['', true], ['the newcomer wrote this', false]])
    })

    it('answers the tombstone probe for the newcomer with no, and for a re-delivery with yes', async () => {
      await messageCache.saveMessage('room', tombstone())

      expect(await messageCache.areRetractedInCache([newcomer()])).toEqual([false])
      expect(await messageCache.areRetractedInCache([redelivered(newcomer())])).toEqual([true])
    })

    // The residual, pinned: a re-delivery is a copy of a row the client holds,
    // and without the newcomer's row to attach to it can only be a copy of the
    // deleted message as far as the rung can tell.
    it('still folds a re-delivery into the tombstone', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', redelivered(newcomer()))

      expect(await bodies()).toEqual([['', true]])
    })

    it('attaches a re-delivery reaching both rows to the one whose stamp is closest', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())
      await messageCache.saveMessage('room', redelivered(newcomer(), { stanzaId: 'ARCHIVE-B', timestamp: new Date(2_100) }))

      const stored = await messageCache.getMessages('room', roomJid)
      expect(stored.map((m) => [m.body, m.isRetracted === true, m.stanzaId])).toEqual([
        ['', true, undefined],
        ['the newcomer wrote this', false, 'ARCHIVE-B'],
      ])
    })

    // The merge adopts the archive stamp as the row's timestamp but keeps saying
    // when the client first received the message.
    it('keeps the first delivery\'s receipt instant through an archive-copy merge', async () => {
      await messageCache.saveMessage('room', newcomer())
      await messageCache.saveMessage('room', redelivered(newcomer(), { stanzaId: 'ARCHIVE-B', timestamp: new Date(1_800) }))

      const [row] = await messageCache.getMessages('room', roomJid)
      expect(row).toMatchObject({ stanzaId: 'ARCHIVE-B', isDelayed: false })
      expect(row.timestamp.getTime()).toBe(1_800)
      expect(row.receivedAt?.getTime()).toBe(2_000)
    })

    // Alice retracted at 1500, Bob received live at 2000, Bob's archive copy
    // stamped 1800: the ledger judges Bob's row by its receipt, not by the stamp.
    it('does not let the ledger scrub the newcomer once an earlier-stamped archive copy merged in', async () => {
      noteRetractedIdentity(ledgerScope, roomRetractionAliases(tombstone()), tombstone(), 1_500)
      await messageCache.saveMessage('room', newcomer())
      await messageCache.saveMessage('room', redelivered(newcomer(), { stanzaId: 'ARCHIVE-B', timestamp: new Date(1_800) }))

      expect(await bodies()).toEqual([['the newcomer wrote this', false]])
    })

    it('attaches a history copy of the deleted message to the tombstone, never to the newcomer', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())
      // The room replays its history into a window that no longer holds either row.
      await messageCache.saveMessage('room', redelivered(tombstone(), { body: 'the deleted text', isRetracted: false, retractedAt: undefined }))

      expect(await bodies()).toEqual([['', true], ['the newcomer wrote this', false]])
    })

    it('keeps a re-delivery equidistant from both rows as its own row', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())
      // A later session: the in-memory retraction ledger is gone, the cache remains.
      _clearRetractedIdentitiesForTesting()
      await messageCache.saveMessage('room', redelivered(newcomer(), { body: 'which one?', timestamp: new Date(1_500) }))

      expect(await bodies()).toEqual([['', true], ['which one?', false], ['the newcomer wrote this', false]])
    })

    it('does not bridge two first deliveries when an equidistant archive copy repeats', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())
      _clearRetractedIdentitiesForTesting()
      const archived = redelivered(newcomer(), {
        body: 'independent archive copy', stanzaId: 'S', timestamp: new Date(1_500),
      })
      await messageCache.saveMessage('room', archived)
      expect(await bodies()).toEqual([['', true], ['independent archive copy', false], ['the newcomer wrote this', false]])
      await messageCache.saveMessage('room', archived)
      expect(await bodies()).toEqual([['', true], ['independent archive copy', false], ['the newcomer wrote this', false]])
    })

    it('keeps the newcomer apart from the tombstone once its archive copy merged in', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())
      await messageCache.saveMessage('room', redelivered(newcomer(), { stanzaId: 'ARCHIVE-B', timestamp: new Date(2_100) }))
      await messageCache.saveMessage('room', tombstone())

      expect(await bodies()).toEqual([['', true], ['the newcomer wrote this', false]])
    })

    it('never lets an archived row\'s re-delivery reach a first delivery sharing only from+id', async () => {
      await messageCache.saveMessage('room', { ...tombstone(), stanzaId: 'ARCHIVE-A' })
      await messageCache.saveMessage('room', newcomer())
      await messageCache.saveMessage('room', redelivered(tombstone(), { body: 'the deleted text', isRetracted: false, retractedAt: undefined, stanzaId: 'ARCHIVE-A' }))

      expect(await bodies()).toEqual([['', true], ['the newcomer wrote this', false]])
    })

    it.each(['stanzaId', 'originId'] as const)('routes an owner-qualified update across rewritten IDs by %s', async (tier) => {
      const alice = { ...tombstone(), id: 'i' }
      const bob = { ...newcomer(), id: 'j', [tier]: 'S' }
      await messageCache.saveMessage('room', alice)
      await messageCache.saveMessage('room', bob)
      _clearRetractedIdentitiesForTesting()
      const archived = redelivered(bob, { id: 'i' })
      await messageCache.updateMessage('room', roomJid, 'i', { reactions: { '👍': ['bob'] } }, shared.from, undefined, archived)
      const stored = await messageCache.getMessages('room', roomJid)
      expect(stored).toHaveLength(2)
      expect(stored.find(row => row.id === 'j')).toMatchObject({ body: bob.body, reactions: { '👍': ['bob'] } })
      expect(stored.find(row => row.id === 'j')?.isRetracted).not.toBe(true)
      expect(stored.find(row => row.id === 'i')?.reactions).toBeUndefined()
      expect(await messageCache.getMessage('room', roomJid, 'i', shared.from)).toMatchObject({ id: 'i', isRetracted: true })
    })

    it('routes an update aimed at the newcomer to the newcomer row', async () => {
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())

      await messageCache.updateMessage('room', roomJid, shared.id, { reactions: { '👍': ['bob'] } }, shared.from, undefined, newcomer())

      const stored = await messageCache.getMessages('room', roomJid)
      expect(stored.find((m) => m.body === 'the newcomer wrote this')?.reactions).toEqual({ '👍': ['bob'] })
      expect(stored.find((m) => m.isRetracted)?.reactions).toBeUndefined()
      expect(stored).toHaveLength(2)
    })

    // History reconciliation gives a re-delivery the evidence of the row it
    // re-delivers, so the ledger judges Bob's copy as Bob's message.
    it('reconciles a history copy of the newcomer against the newcomer, not the tombstone', async () => {
      noteRetractedIdentity(ledgerScope, roomRetractionAliases(tombstone()), tombstone(), 1_500)
      await messageCache.saveMessage('room', tombstone())
      await messageCache.saveMessage('room', newcomer())

      const [copy] = await messageCache.reconcileHistoryMessages('room', [redelivered(newcomer(), { timestamp: new Date(2_050) })], () => [], null, true)
      expect(copy.isRetracted).toBeFalsy()
      expect(copy).toMatchObject({ isDelayed: false, receivedAt: new Date(2_000) })
      expect(messageCache.reconcileRoomRetraction(copy).isRetracted).toBeFalsy()

      const [aliceCopy] = await messageCache.reconcileHistoryMessages('room', [redelivered(tombstone(), { body: 'the deleted text', isRetracted: false, retractedAt: undefined })], () => [], null, true)
      expect(aliceCopy).toMatchObject({ isRetracted: true, body: '' })
    })

    it('does not let the session ledger tombstone a first delivery received after the retraction', async () => {
      noteRetractedIdentity(ledgerScope, roomRetractionAliases(tombstone()), tombstone(), 1_500)

      await messageCache.saveMessage('room', newcomer())

      expect(await bodies()).toEqual([['the newcomer wrote this', false]])
    })

    it('still lets the ledger win the race for a message received before the retraction', async () => {
      const original = createMockRoomMessage(roomJid, { ...shared, body: 'deleted before its write landed', timestamp: new Date(1_000), receivedAt: new Date(1_000) })
      noteRetractedIdentity(ledgerScope, roomRetractionAliases(original), original, 1_500)

      await messageCache.saveMessage('room', original)

      expect(await bodies()).toEqual([['', true]])
    })
  })

  describe('Chat Messages', () => {
    const conversationId = 'alice@example.com'

    it('should isolate messages per account scope', async () => {
      setStorageScopeJid('alice@example.com')
      await messageCache.saveMessage('chat', createMockMessage(conversationId, { id: 'shared-id', body: 'Alice message' }))

      setStorageScopeJid('bob@example.com')
      await messageCache.saveMessage('chat', createMockMessage(conversationId, { id: 'shared-id', body: 'Bob message' }))

      setStorageScopeJid('alice@example.com')
      const aliceMessage = await messageCache.getMessage('chat', conversationId, 'shared-id')
      expect(aliceMessage?.body).toBe('Alice message')

      setStorageScopeJid('bob@example.com')
      const bobMessage = await messageCache.getMessage('chat', conversationId, 'shared-id')
      expect(bobMessage?.body).toBe('Bob message')
    })

    describe('saveMessage', () => {
      it('should save a message to IndexedDB', async () => {
        const message = createMockMessage(conversationId, { id: 'msg-1' })

        await expect(messageCache.saveMessage('chat', message)).resolves.toBeUndefined()

        const retrieved = await messageCache.getMessage('chat', conversationId, 'msg-1')
        expect(retrieved).not.toBeNull()
        expect(retrieved?.id).toBe('msg-1')
        expect(retrieved?.body).toBe('Test message')
      })

      it('should handle messages with stanzaId', async () => {
        const message = createMockMessage(conversationId, {
          id: 'msg-2',
          stanzaId: 'stanza-123',
        })

        await expect(messageCache.saveMessage('chat', message)).resolves.toBeUndefined()

        const byStanzaId = await messageCache.getMessageByStanzaId('chat', conversationId, 'stanza-123')
        expect(byStanzaId).not.toBeNull()
        expect(byStanzaId?.id).toBe('msg-2')
      })

      it('should preserve Date objects', async () => {
        const timestamp = new Date('2024-01-15T10:30:00Z')
        const message = createMockMessage(conversationId, {
          id: 'msg-date',
          timestamp,
        })

        await messageCache.saveMessage('chat', message)

        const retrieved = await messageCache.getMessage('chat', conversationId, 'msg-date')
        expect(retrieved?.timestamp).toBeInstanceOf(Date)
        expect(retrieved?.timestamp.getTime()).toBe(timestamp.getTime())
      })

      it('should handle messages with reactions', async () => {
        const message = createMockMessage(conversationId, {
          id: 'msg-reactions',
          reactions: { '👍': ['alice@example.com'], '❤️': ['bob@example.com'] },
        })

        await messageCache.saveMessage('chat', message)

        const retrieved = await messageCache.getMessage('chat', conversationId, 'msg-reactions')
        expect(retrieved?.reactions).toEqual({
          '👍': ['alice@example.com'],
          '❤️': ['bob@example.com'],
        })
      })

      it('should handle messages with attachments', async () => {
        const message = createMockMessage(conversationId, {
          id: 'msg-attachment',
          attachment: {
            url: 'https://example.com/file.jpg',
            name: 'file.jpg',
            size: 12345,
            mediaType: 'image/jpeg',
          },
        })

        await messageCache.saveMessage('chat', message)

        const retrieved = await messageCache.getMessage('chat', conversationId, 'msg-attachment')
        expect(retrieved?.attachment).toBeDefined()
        expect(retrieved?.attachment?.url).toBe('https://example.com/file.jpg')
      })
    })

    describe('saveMessages', () => {
      it('should save multiple messages at once', async () => {
        const messages = [
          createMockMessage(conversationId, { id: 'batch-1' }),
          createMockMessage(conversationId, { id: 'batch-2' }),
          createMockMessage(conversationId, { id: 'batch-3' }),
        ]

        await messageCache.saveMessages('chat', messages)

        const retrieved = await messageCache.getMessages('chat', conversationId)
        expect(retrieved.length).toBe(3)
      })

      it('resolves true when the transaction commits', async () => {
        await expect(
          messageCache.saveMessages('chat', [createMockMessage(conversationId, { id: 'commit-1' })])
        ).resolves.toBe(true)
      })

      it('resolves true for an empty batch', async () => {
        await expect(messageCache.saveMessages('chat', [])).resolves.toBe(true)
      })

      it('resolves false when the write fails', async () => {
        // Break IndexedDB for this call so getDB rejects.
        messageCache._resetDBForTesting()
        const original = globalThis.indexedDB
        globalThis.indexedDB = { open: () => { throw new Error('quota exceeded') } } as unknown as IDBFactory
        try {
          await expect(
            messageCache.saveMessages('chat', [createMockMessage(conversationId, { id: 'fail-1' })])
          ).resolves.toBe(false)
        } finally {
          globalThis.indexedDB = original
          messageCache._resetDBForTesting()
        }
      })
    })

    describe('latest chat page', () => {
      const latest = { latest: true, limit: 100 }
      const read = () => messageCache.getMessages('chat', conversationId, latest)
      const seed = async (change?: (i: number) => Partial<Message>) => {
        const rows = Array.from({ length: 102 }, (_, i) => createMockMessage(conversationId, {
          id: 'm-' + i, timestamp: new Date(1000 + i), ...change?.(i),
        }))
        await messageCache.saveMessages('chat', rows)
        return rows
      }

      afterEach(() => { vi.restoreAllMocks() })

      it('reads one scoped reverse page and preserves encrypted placeholders, tombstones and fresh previews', async () => {
        const rows = await seed(i => {
          if (i === 98) return { body: '', encryptedPayload: 'sealed' }
          if (i === 99) return { body: '', unsupportedEncryption: { namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' } }
          if (i === 100) return { body: '', isRetracted: true, retractedAt: new Date(2000) }
          return {}
        })
        await messageCache.saveMessage('chat', createMockMessage('other@example.org'))
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll')
        const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor')
        const page = await read()
        expect(page.map(m => m.id)).toEqual(rows.slice(-100).map(m => m.id))
        expect(page.at(-4)?.encryptedPayload).toBe('sealed')
        expect(page.at(-3)?.unsupportedEncryption?.name).toBe('OMEMO')
        expect(page.at(-2)).toMatchObject({ isRetracted: true, retractedAt: new Date(2000) })
        expect(bulk).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 101, direction: 'prev' }))
        expect(cursor).not.toHaveBeenCalled()
        const linkPreview = { title: 'Preview', url: 'https://example.org/' }
        await messageCache.updateMessage('chat', conversationId, 'm-101', { linkPreview }, rows[101].from)
        expect((await read()).at(-1)?.linkPreview).toEqual(linkPreview)
        await messageCache.saveMessage('chat', createMockMessage(conversationId, { id: 'fresh' }))
        expect((await read()).at(-1)?.id).toBe('fresh')
      })

      it.each(['tie', 'blank'])('matches cursor ordering and refills the page on a %s', async reason => {
        await seed(i => reason === 'tie'
          ? (i === 2 ? { timestamp: new Date(1001) } : {})
          : (i === 101 ? { body: '' } : {}))
        const expected = await messageCache.getMessages('chat', conversationId, { ...latest, filter: () => true })
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll')
        const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor')
        expect(expected).toHaveLength(100)
        expect(await read()).toEqual(expected)
        expect(await read()).toEqual(expected)
        expect(bulk).toHaveBeenCalledTimes(1)
        expect(cursor).toHaveBeenCalledTimes(2)
        // The same JID in the room store must not inherit the chat fallback.
        expect(await messageCache.getMessages('room', conversationId, latest)).toEqual([])
        expect(bulk).toHaveBeenCalledTimes(2)
      })

      it('keeps filters and pagination on the cursor', async () => {
        await seed()
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll')
        const filtered = await messageCache.getMessages('chat', conversationId, { ...latest, filter: m => m.id !== 'm-101' })
        expect(filtered.map(m => m.id)).toEqual(Array.from({ length: 100 }, (_, i) => 'm-' + (i + 1)))
        for (const options of [{ ...latest, before: new Date(1100) }, { ...latest, after: new Date(1000) },
          { limit: 100 }, { latest: true }, { latest: true, limit: 101 }]) {
          await messageCache.getMessages('chat', conversationId, options)
        }
        expect(bulk).not.toHaveBeenCalled()
      })
    })

    describe('getMessages', () => {
      it('stops a filtered newest-first lookup at the first match, including tied timestamps', async () => {
        const history = Array.from({ length: 1000 }, (_, i) => createMockMessage(conversationId, {
          id: `older-${i}`, timestamp: new Date(i + 1),
        }))
        const newest = createMockMessage(conversationId, { id: 'a-preview', timestamp: new Date(2000) })
        const signal = createMockMessage(conversationId, {
          id: 'z-signal', body: '', encryptedPayload: 'sealed', timestamp: new Date(2000),
        })
        await messageCache.saveMessages('chat', [...history, newest, signal])
        const visited: string[] = []
        const result = await messageCache.getMessages('chat', conversationId, {
          latest: true, limit: 1,
          filter: message => {
            visited.push(message.id)
            return !!message.body
          },
        })
        expect(result.map(message => message.id)).toEqual([newest.id])
        expect(visited).toEqual([signal.id, newest.id])
      })

      it('should retrieve messages for a conversation', async () => {
        const messages = [
          createMockMessage(conversationId, { id: 'get-1', timestamp: new Date('2024-01-01T10:00:00Z') }),
          createMockMessage(conversationId, { id: 'get-2', timestamp: new Date('2024-01-01T11:00:00Z') }),
        ]

        await messageCache.saveMessages('chat', messages)

        const retrieved = await messageCache.getMessages('chat', conversationId)
        expect(retrieved.length).toBe(2)
        // Should be sorted by timestamp ascending
        expect(retrieved[0].id).toBe('get-1')
        expect(retrieved[1].id).toBe('get-2')
      })

      it('should return empty array for non-existent conversation', async () => {
        const retrieved = await messageCache.getMessages('chat', 'nonexistent@example.com')
        expect(retrieved).toEqual([])
      })

      it('skips legacy blank rows (empty body, no payload) left by older builds', async () => {
        await messageCache.saveMessages('chat', [
          createMockMessage(conversationId, { id: 'real-1', body: 'hello', timestamp: new Date('2024-02-01T10:00:00Z') }),
          // The stale artifact: empty body, nothing renderable.
          createMockMessage(conversationId, { id: 'blank-1', body: '', timestamp: new Date('2024-02-01T11:00:00Z') }),
        ])

        const retrieved = await messageCache.getMessages('chat', conversationId)
        expect(retrieved.map((m) => m.id)).toEqual(['real-1'])
      })

      it('keeps an empty-body retraction tombstone', async () => {
        await messageCache.saveMessages('chat', [
          createMockMessage(conversationId, { id: 'tomb-1', body: '', isRetracted: true, timestamp: new Date('2024-02-02T10:00:00Z') }),
        ])

        const retrieved = await messageCache.getMessages('chat', conversationId)
        expect(retrieved.map((m) => m.id)).toEqual(['tomb-1'])
      })

      it('should respect limit option', async () => {
        const messages = Array.from({ length: 10 }, (_, i) =>
          createMockMessage(conversationId, {
            id: `limit-${i}`,
            timestamp: new Date(Date.now() + i * 1000),
          })
        )

        await messageCache.saveMessages('chat', messages)

        const retrieved = await messageCache.getMessages('chat', conversationId, { limit: 5 })
        expect(retrieved.length).toBe(5)
      })

      it('should respect before option', async () => {
        const cutoff = new Date('2024-01-15T12:00:00Z')
        const messages = [
          createMockMessage(conversationId, { id: 'before-1', timestamp: new Date('2024-01-15T10:00:00Z') }),
          createMockMessage(conversationId, { id: 'before-2', timestamp: new Date('2024-01-15T11:00:00Z') }),
          createMockMessage(conversationId, { id: 'after-1', timestamp: new Date('2024-01-15T13:00:00Z') }),
          createMockMessage(conversationId, { id: 'after-2', timestamp: new Date('2024-01-15T14:00:00Z') }),
        ]

        await messageCache.saveMessages('chat', messages)

        const retrieved = await messageCache.getMessages('chat', conversationId, { before: cutoff })
        expect(retrieved.length).toBe(2)
        expect(retrieved.every(m => m.timestamp < cutoff)).toBe(true)
      })

      it('should respect after option', async () => {
        const cutoff = new Date('2024-01-15T12:00:00Z')
        const messages = [
          createMockMessage(conversationId, { id: 'before-1', timestamp: new Date('2024-01-15T10:00:00Z') }),
          createMockMessage(conversationId, { id: 'after-1', timestamp: new Date('2024-01-15T13:00:00Z') }),
          createMockMessage(conversationId, { id: 'after-2', timestamp: new Date('2024-01-15T14:00:00Z') }),
        ]

        await messageCache.saveMessages('chat', messages)

        const retrieved = await messageCache.getMessages('chat', conversationId, { after: cutoff })
        expect(retrieved.length).toBe(2)
        expect(retrieved.every(m => m.timestamp > cutoff)).toBe(true)
      })
    })

    describe('updateMessage', () => {
      it('should update an existing message', async () => {
        const message = createMockMessage(conversationId, { id: 'update-1', body: 'Original' })
        await messageCache.saveMessage('chat', message)

        await messageCache.updateMessage('chat', conversationId, 'update-1', {
          body: 'Updated',
          isEdited: true,
        }, message.from)

        const retrieved = await messageCache.getMessage('chat', conversationId, 'update-1')
        expect(retrieved?.body).toBe('Updated')
        expect(retrieved?.isEdited).toBe(true)
      })

      it('should update reactions', async () => {
        const message = createMockMessage(conversationId, { id: 'react-update' })
        await messageCache.saveMessage('chat', message)

        await messageCache.updateMessage('chat', conversationId, 'react-update', {
          reactions: { '🎉': ['user@example.com'] },
        }, message.from)

        const retrieved = await messageCache.getMessage('chat', conversationId, 'react-update')
        expect(retrieved?.reactions).toEqual({ '🎉': ['user@example.com'] })
      })

      it('should handle updating non-existent message gracefully', async () => {
        // Should not throw
        await expect(
          messageCache.updateMessage('chat', conversationId, 'nonexistent', { body: 'Test' }, 'user@example.com')
        ).resolves.not.toThrow()
      })
    })

    describe('updateMessageReactions', () => {
      it('should add reactions to a message found by id', async () => {
        const message = createMockMessage(conversationId, { id: 'react-1' })
        await messageCache.saveMessage('chat', message)

        const found = await messageCache.updateMessageReactions('chat', conversationId, 'react-1', 'bob@example.com', ['👍'])

        expect(found).toBe(true)
        const retrieved = await messageCache.getMessage('chat', conversationId, 'react-1')
        expect(retrieved?.reactions).toEqual({ '👍': ['bob@example.com'] })
      })

      it('should find the message by stanzaId when the reaction references the server-assigned id', async () => {
        const message = createMockMessage(conversationId, { id: 'react-2', stanzaId: 'server-stanza-id-1' })
        await messageCache.saveMessage('chat', message)

        const found = await messageCache.updateMessageReactions('chat', conversationId, 'server-stanza-id-1', 'bob@example.com', ['👍'])

        expect(found).toBe(true)
        const retrieved = await messageCache.getMessage('chat', conversationId, 'react-2')
        expect(retrieved?.reactions).toEqual({ '👍': ['bob@example.com'] })
      })

      it('should find the message by originId', async () => {
        const message = createMockMessage(conversationId, { id: 'react-origin', originId: 'origin-reaction-id' })
        await messageCache.saveMessage('chat', message)

        const found = await messageCache.updateMessageReactions('chat', conversationId, 'origin-reaction-id', 'bob@example.com', ['👍'])

        expect(found).toBe(true)
        const retrieved = await messageCache.getMessage('chat', conversationId, message.id)
        expect(retrieved?.reactions).toEqual({ '👍': ['bob@example.com'] })
      })

      it('should replace reactions from the same reactor', async () => {
        const message = createMockMessage(conversationId, { id: 'react-3', reactions: { '👍': ['bob@example.com'] } })
        await messageCache.saveMessage('chat', message)

        await messageCache.updateMessageReactions('chat', conversationId, 'react-3', 'bob@example.com', ['❤️'])

        const retrieved = await messageCache.getMessage('chat', conversationId, 'react-3')
        expect(retrieved?.reactions).toEqual({ '❤️': ['bob@example.com'] })
      })

      it('should remove all reactions from the reactor when an empty array is passed', async () => {
        const message = createMockMessage(conversationId, {
          id: 'react-4',
          reactions: { '👍': ['bob@example.com', 'carol@example.com'] },
        })
        await messageCache.saveMessage('chat', message)

        await messageCache.updateMessageReactions('chat', conversationId, 'react-4', 'bob@example.com', [])

        const retrieved = await messageCache.getMessage('chat', conversationId, 'react-4')
        expect(retrieved?.reactions).toEqual({ '👍': ['carol@example.com'] })
      })

      it('should return false when the message is not found', async () => {
        const found = await messageCache.updateMessageReactions('chat', conversationId, 'nonexistent', 'bob@example.com', ['👍'])
        expect(found).toBe(false)
      })
    })

    describe('getMessagesAround', () => {
      it('anchors on the archive-distinct row a reused client id names and keeps both rows', async () => {
        await messageCache.saveMessages('chat', [
          createMockMessage(conversationId, { id: 'reused', stanzaId: 'first', timestamp: new Date(1000) }),
          createMockMessage(conversationId, { id: 'reused', stanzaId: 'second', timestamp: new Date(2000) }),
        ])
        expect((await messageCache.getMessages('chat', conversationId)).map(message => message.stanzaId)).toEqual(['first', 'second'])
        const around = async (anchor: { id: string; stanzaId?: string }) =>
          (await messageCache.getMessagesAround('chat', conversationId, anchor, { before: 0 })).map(message => message.stanzaId)
        expect(await around({ id: 'reused' })).toEqual(['first', 'second'])
        expect(await around({ id: 'reused', stanzaId: 'first' })).toEqual(['first', 'second'])
        expect(await around({ id: 'reused', stanzaId: 'second' })).toEqual(['second'])
        expect(await around({ id: 'second' })).toEqual(['second'])
        expect(await around({ id: 'reused', stanzaId: 'absent' })).toEqual([])
        expect(await around({ id: 'wrong-client', stanzaId: 'second' })).toEqual([])
      })

      // Ten messages, one minute apart, ids a0..a9 in chronological order.
      const around = (i: number) => new Date(`2024-03-01T10:0${i}:00Z`)
      async function seedTen() {
        await messageCache.saveMessages(
          'chat', Array.from({ length: 10 }, (_, i) =>
            createMockMessage(conversationId, { id: `a${i}`, timestamp: around(i) })
          )
        )
      }

      it('loads the anchor plus context above it AND the full tail through the latest', async () => {
        await seedTen()
        // Anchor a5, two messages of context above it, tail uncapped → reach a9.
        const slice = await messageCache.getMessagesAround('chat', conversationId, { id: 'a5' }, { before: 2 })
        expect(slice.map((m) => m.id)).toEqual(['a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'])
      })

      it('honours an explicit forward cap (windowed load for search)', async () => {
        await seedTen()
        const slice = await messageCache.getMessagesAround('chat', conversationId, { id: 'a5' }, { before: 2, after: 2 })
        expect(slice.map((m) => m.id)).toEqual(['a3', 'a4', 'a5', 'a6', 'a7'])
      })

      it('returns the anchor at the head when there is no older context', async () => {
        await seedTen()
        const slice = await messageCache.getMessagesAround('chat', conversationId, { id: 'a0' }, { before: 5 })
        expect(slice[0].id).toBe('a0')
        expect(slice.map((m) => m.id)).toEqual(['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9'])
      })

      it('returns an empty array when the anchor id is not cached', async () => {
        await seedTen()
        const slice = await messageCache.getMessagesAround('chat', conversationId, { id: 'not-here' }, { before: 2 })
        expect(slice).toEqual([])
      })

      it('resolves the anchor by stanzaId when the id is a server stanza id', async () => {
        await messageCache.saveMessages('chat', [
          createMockMessage(conversationId, { id: 'sa0', timestamp: around(0) }),
          createMockMessage(conversationId, { id: 'sa1', stanzaId: 'stanza-anchor', timestamp: around(1) }),
          createMockMessage(conversationId, { id: 'sa2', timestamp: around(2) }),
        ])
        const slice = await messageCache.getMessagesAround('chat', conversationId, { id: 'stanza-anchor' }, { before: 5 })
        expect(slice.map((m) => m.id)).toEqual(['sa0', 'sa1', 'sa2'])
      })
    })
  })

  describe('Room Messages', () => {
    const roomJid = 'room@conference.example.com'

    describe('roomSaveMessage', () => {
      it('should save a room message to IndexedDB', async () => {
        const message = createMockRoomMessage(roomJid, { id: 'room-1' })

        await expect(messageCache.saveMessage('room', message)).resolves.toBeUndefined()

        const retrieved = await messageCache.getMessage('room', roomJid, 'room-1')
        expect(retrieved).not.toBeNull()
        expect(retrieved?.id).toBe('room-1')
      })

      it('should handle messages with stanzaId', async () => {
        const message = createMockRoomMessage(roomJid, {
          id: 'room-stanza',
          stanzaId: 'room-stanza-123',
        })

        await expect(messageCache.saveMessage('room', message)).resolves.toBeUndefined()

        const byStanzaId = await messageCache.getMessageByStanzaId('room', roomJid, 'room-stanza-123')
        expect(byStanzaId).not.toBeNull()
        expect(byStanzaId?.id).toBe('room-stanza')
      })

    })

    describe('roomSaveMessages', () => {
      it('should save multiple room messages at once', async () => {
        const messages = [
          createMockRoomMessage(roomJid, { id: 'room-batch-1' }),
          createMockRoomMessage(roomJid, { id: 'room-batch-2' }),
        ]

        await messageCache.saveMessages('room', messages)

        const retrieved = await messageCache.getMessages('room', roomJid)
        expect(retrieved.length).toBe(2)
      })

      it('resolves true when the transaction commits', async () => {
        await expect(
          messageCache.saveMessages('room', [createMockRoomMessage(roomJid, { id: 'room-commit-1' })])
        ).resolves.toBe(true)
      })

      it('resolves true for an empty batch', async () => {
        await expect(messageCache.saveMessages('room', [])).resolves.toBe(true)
      })

      it('resolves false when the write fails', async () => {
        messageCache._resetDBForTesting()
        const original = globalThis.indexedDB
        globalThis.indexedDB = { open: () => { throw new Error('quota exceeded') } } as unknown as IDBFactory
        try {
          await expect(
            messageCache.saveMessages('room', [createMockRoomMessage(roomJid, { id: 'room-fail-1' })])
          ).resolves.toBe(false)
        } finally {
          globalThis.indexedDB = original
          messageCache._resetDBForTesting()
        }
      })
    })

    describe('latest room page', () => {
      const latest = { latest: true, limit: 100 }
      const read = () => messageCache.getMessages('room', roomJid, latest)
      const seed = async (change?: (index: number) => Partial<RoomMessage>) => {
        const rows = Array.from({ length: 102 }, (_, i) => createMockRoomMessage(roomJid, {
          id: 'm-' + i, timestamp: new Date(1000 + i), ...change?.(i),
        }))
        await messageCache.saveMessages('room', rows)
        return rows
      }

      afterEach(() => { vi.restoreAllMocks() })

      it('reads one bounded reverse page, stays scoped and sees subsequent writes', async () => {
        const rows = await seed()
        await messageCache.saveMessage('room', createMockRoomMessage('another@example.org'))
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll')
        const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor')
        expect((await read()).map(m => m.id)).toEqual(rows.slice(-100).map(m => m.id))
        expect(bulk).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 101, direction: 'prev' }))
        expect(cursor).not.toHaveBeenCalled()
        const linkPreview = { title: 'Preview', url: 'https://example.org/' }
        await messageCache.saveMessage('room', createMockRoomMessage(roomJid, { id: 'fresh', linkPreview }))
        expect((await read()).at(-1)).toMatchObject({ id: 'fresh', linkPreview })
      })

      it.each(['tie', 'blank'])('remembers a %s fallback without caching message data', async reason => {
        const rows = await seed(i => reason === 'tie'
          ? (i === 2 ? { timestamp: new Date(1001) } : {})
          : (i === 101 ? { body: '' } : {}))
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll')
        const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor')
        const expected = rows.filter(m => m.body).slice(-100).map(m => m.id)
        expect((await read()).map(m => m.id)).toEqual(expected)
        expect((await read()).map(m => m.id)).toEqual(expected)
        expect(bulk).toHaveBeenCalledTimes(1)
        expect(cursor).toHaveBeenCalledTimes(2)
        await messageCache.saveMessage('room', createMockRoomMessage(roomJid, { id: 'newer' }))
        expect((await read()).at(-1)?.id).toBe('newer')
        bulk.mockClear()
        expect(await messageCache.getMessages('room', 'empty@example.org', latest)).toEqual([])
        expect(bulk).toHaveBeenCalledTimes(1)
      })

      it('retries with a fresh transaction if the bulk request aborts', async () => {
        const rows = await seed()
        const getAll = IDBIndex.prototype.getAll
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementationOnce(function (this: IDBIndex, ...args) {
          const request = getAll.apply(this, args)
          this.objectStore.transaction.abort()
          return request
        })
        expect((await read()).map(m => m.id)).toEqual(rows.slice(-100).map(m => m.id))
        expect(bulk).toHaveBeenCalledTimes(1)
      })

      it('retries a rejected options overload without disabling subsequent fresh reads', async () => {
        await seed()
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll').mockImplementationOnce(() => {
          throw new DOMException('Unsupported options', 'DataError')
        })
        const cursor = vi.spyOn(IDBIndex.prototype, 'openCursor')
        const first = await read()
        expect(first).toHaveLength(100)
        expect(await read()).toEqual(first)
        expect(bulk).toHaveBeenCalledTimes(2)
        expect(cursor).toHaveBeenCalledTimes(1)
      })

      it('keeps bounded history, nonstandard limits and unsupported browsers on the cursor', async () => {
        const rows = await seed()
        const bulk = vi.spyOn(IDBIndex.prototype, 'getAll')
        for (const options of [{ ...latest, before: new Date(1100) }, { ...latest, after: new Date(1000) },
          { limit: 100 }, { latest: true }, { latest: true, limit: 101 }]) {
          await messageCache.getMessages('room', roomJid, options)
        }
        const descriptor = Object.getOwnPropertyDescriptor(IDBIndex.prototype, 'getAllRecords')!
        try {
          Reflect.deleteProperty(IDBIndex.prototype, 'getAllRecords')
          expect((await read()).map(m => m.id)).toEqual(rows.slice(-100).map(m => m.id))
        } finally {
          Object.defineProperty(IDBIndex.prototype, 'getAllRecords', descriptor)
        }
        expect(bulk).not.toHaveBeenCalled()
      })
    })

    describe('roomGetMessages', () => {
      it('should retrieve messages for a room', async () => {
        const messages = [
          createMockRoomMessage(roomJid, { id: 'room-get-1', timestamp: new Date('2024-01-01T10:00:00Z') }),
          createMockRoomMessage(roomJid, { id: 'room-get-2', timestamp: new Date('2024-01-01T11:00:00Z') }),
        ]

        await messageCache.saveMessages('room', messages)

        const retrieved = await messageCache.getMessages('room', roomJid)
        expect(retrieved.length).toBe(2)
        // Should be sorted by timestamp ascending
        expect(retrieved[0].id).toBe('room-get-1')
        expect(retrieved[1].id).toBe('room-get-2')
      })

      it('should respect limit and before options', async () => {
        const cutoff = new Date('2024-01-15T12:00:00Z')
        const messages = [
          createMockRoomMessage(roomJid, { id: 'rb-1', timestamp: new Date('2024-01-15T10:00:00Z') }),
          createMockRoomMessage(roomJid, { id: 'rb-2', timestamp: new Date('2024-01-15T11:00:00Z') }),
          createMockRoomMessage(roomJid, { id: 'ra-1', timestamp: new Date('2024-01-15T13:00:00Z') }),
        ]

        await messageCache.saveMessages('room', messages)

        const retrieved = await messageCache.getMessages('room', roomJid, { before: cutoff, limit: 1 })
        expect(retrieved.length).toBe(1)
        expect(retrieved[0].timestamp < cutoff).toBe(true)
      })

      it('skips a legacy blank room row so it cannot render or seed the catch-up cursor', async () => {
        // Mirrors the reported XSF case: the newest cached row is an empty-body
        // leftover. It must be filtered so the newest returned row is the real one.
        await messageCache.saveMessages('room', [
          createMockRoomMessage(roomJid, { id: 'room-real', body: 'real text', timestamp: new Date('2024-02-01T10:00:00Z') }),
          createMockRoomMessage(roomJid, { id: 'room-blank', body: '', timestamp: new Date('2024-02-01T11:00:00Z') }),
        ])

        const retrieved = await messageCache.getMessages('room', roomJid)
        expect(retrieved.map((m) => m.id)).toEqual(['room-real'])
      })
    })

    describe('roomUpdateMessage', () => {
      it('should update an existing room message', async () => {
        const message = createMockRoomMessage(roomJid, { id: 'room-update', body: 'Original' })
        await messageCache.saveMessage('room', message)

        await messageCache.updateMessage('room', roomJid, 'room-update', {
          body: 'Updated',
          isEdited: true,
        })

        const retrieved = await messageCache.getMessage('room', roomJid, 'room-update')
        expect(retrieved?.body).toBe('Updated')
        expect(retrieved?.isEdited).toBe(true)
      })
    })

    describe('roomGetMessagesAround', () => {
      const around = (i: number) => new Date(`2024-03-01T10:0${i}:00Z`)
      async function seedTen() {
        await messageCache.saveMessages(
          'room', Array.from({ length: 10 }, (_, i) =>
            createMockRoomMessage(roomJid, { id: `r${i}`, timestamp: around(i) })
          )
        )
      }

      it('loads the anchor plus context above it AND the full tail through the latest', async () => {
        await seedTen()
        const slice = await messageCache.getMessagesAround('room', roomJid, { id: 'r5' }, { before: 2 })
        expect(slice.map((m) => m.id)).toEqual(['r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'])
      })

      it('returns an empty array when the anchor id is not cached', async () => {
        await seedTen()
        const slice = await messageCache.getMessagesAround('room', roomJid, { id: 'not-here' }, { before: 2 })
        expect(slice).toEqual([])
      })

      // A reused nick puts two rows under one client id. The anchor carries the
      // XEP-0421 occupant-id, so the slice is centred on the row the caller meant
      // rather than on whichever copy the index returns first.
      it('centres the slice on the anchor OCCUPANT, not the first same-id row', async () => {
        const nick = `${roomJid}/alice`
        await messageCache.saveMessages('room', [
          createMockRoomMessage(roomJid, { id: 'early', timestamp: around(0) }),
          createMockRoomMessage(roomJid, { id: 'shared', from: nick, occupantId: 'occupant-a', timestamp: around(1) }),
          createMockRoomMessage(roomJid, { id: 'shared', from: nick, occupantId: 'occupant-b', timestamp: around(8) }),
          createMockRoomMessage(roomJid, { id: 'late', timestamp: around(9) }),
        ])

        const onB = await messageCache.getMessagesAround(
          'room', roomJid,
          { id: 'shared', occupantId: 'occupant-b' },
          { before: 1, after: 1 }
        )
        expect(onB.map((m) => m.occupantId ?? m.id)).toEqual(['occupant-a', 'occupant-b', 'late'])

        const onA = await messageCache.getMessagesAround(
          'room', roomJid,
          { id: 'shared', occupantId: 'occupant-a' },
          { before: 1, after: 1 }
        )
        expect(onA.map((m) => m.occupantId ?? m.id)).toEqual(['early', 'occupant-a', 'occupant-b'])
      })
    })
  })

  describe('clearAllMessages', () => {
    it('should clear all messages from both stores', async () => {
      const conversationId = 'alice@example.com'
      const roomJid = 'room@example.com'

      // Add chat messages
      await messageCache.saveMessage('chat', createMockMessage(conversationId, { id: 'clear-chat' }))

      // Add room messages
      await messageCache.saveMessage(
        'room', createMockRoomMessage(roomJid, { id: 'clear-room' })
      )

      await messageCache.clearAllMessages()

      const chatMessages = await messageCache.getMessages('chat', conversationId)
      const roomMessages = await messageCache.getMessages('room', roomJid)

      expect(chatMessages.length).toBe(0)
      expect(roomMessages.length).toBe(0)
    })
  })

  describe('non-destructive E2EE save (never degrade decrypted cache)', () => {
    const conversationId = 'peer@example.com'

    it.each(['omemo', 'openpgp'])('keeps the sent %s body when the archive copy fails permanently', async protocolId => {
      const from = 'me@example.com'
      setStorageScopeJid(from)
      const sent = createMockMessage(conversationId, {
        id: 'm1', originId: 'm1', from, isOutgoing: true, body: 'hello',
        securityContext: { protocolId, trust: 'verified' },
      })
      await messageCache.saveMessage('chat', sent)
      await messageCache.saveMessages('chat', [{
        ...sent, stanzaId: 'archive-1', body: '[Encrypted message: could not decrypt]',
        securityContext: { protocolId, trust: 'untrusted', failureReason: 'unreadable' },
        contentAvailability: { state: 'failed', reason: 'unreadable' },
      }])

      const stored = await messageCache.getMessage('chat', conversationId, sent.id)
      expect(stored).toMatchObject({ body: sent.body, securityContext: sent.securityContext, stanzaId: 'archive-1' })
      expect(stored?.contentAvailability).toBeUndefined()
    })

    it('keeps a signature rejection when a cleartext copy repeats the message ID', async () => {
      setStorageScopeJid('me@example.com')
      const rejected = createMockMessage(conversationId, {
        id: 'm1', body: '[Message rejected]',
        securityContext: { protocolId: 'openpgp', trust: 'rejected', failureReason: 'signature-invalid' },
        contentAvailability: { state: 'failed', reason: 'signature-invalid' },
      })
      await messageCache.saveMessage('chat', rejected)
      await messageCache.saveMessage('chat', createMockMessage(conversationId, { id: rejected.id, body: 'A replacement' }))

      expect(await messageCache.getMessage('chat', conversationId, rejected.id)).toMatchObject({
        body: rejected.body, securityContext: rejected.securityContext, contentAvailability: rejected.contentAvailability,
      })
    })

    it('does not let an undecryptable re-ingest overwrite an already-decrypted message', async () => {
      setStorageScopeJid('me@example.com')

      // Session 1: the message was decrypted live and persisted as plaintext.
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'm1',
          body: 'Bonjour en clair',
          // no encryptedPayload — fully decrypted
        })
      )

      // Reload → fresh-session MAM catch-up re-ingests the SAME message (same
      // id) while the OpenPGP key is still locked: it arrives undecryptable,
      // carrying the encrypted placeholder. This must NOT clobber the plaintext.
      await messageCache.saveMessages('chat', [
        createMockMessage(conversationId, {
          id: 'm1',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">CIPHER</openpgp>',
        }),
      ])

      const stored = await messageCache.getMessage('chat', conversationId, 'm1')
      expect(stored?.body).toBe('Bonjour en clair')
      expect(stored?.encryptedPayload).toBeUndefined()
    })

    it('still lets a decrypted message upgrade a previously-undecryptable one', async () => {
      setStorageScopeJid('me@example.com')

      // Received while locked → stored undecryptable.
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'm2',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">CIPHER</openpgp>',
        })
      )

      // Deferred decrypt succeeds → plaintext, no stash. Upgrade must apply.
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'm2',
          body: 'Coucou déchiffré',
        })
      )

      const stored = await messageCache.getMessage('chat', conversationId, 'm2')
      expect(stored?.body).toBe('Coucou déchiffré')
      expect(stored?.encryptedPayload).toBeUndefined()
    })

    it('refreshes an undecryptable message with another undecryptable version', async () => {
      setStorageScopeJid('me@example.com')

      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'm3',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">OLD</openpgp>',
        })
      )
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'm3',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">NEW</openpgp>',
        })
      )

      const stored = await messageCache.getMessage('chat', conversationId, 'm3')
      expect(stored?.encryptedPayload).toContain('NEW')
    })

    it('does not let an unsupported-encryption fallback overwrite an already-decrypted message', async () => {
      setStorageScopeJid('me@example.com')
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, { id: 'u1', body: 'Texte clair' })
      )
      // Peer toggled their encryption off → re-ingest arrives as a fallback
      // with no ciphertext to retry. Must not clobber the decrypted plaintext.
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'u1',
          body: '[Encrypted message]',
          unsupportedEncryption: { namespace: 'urn:xmpp:openpgp:0', name: 'OpenPGP' },
        })
      )

      const stored = await messageCache.getMessage('chat', conversationId, 'u1')
      expect(stored?.body).toBe('Texte clair')
      expect(stored?.unsupportedEncryption).toBeUndefined()
    })

    it('does not let an unsupported fallback overwrite a retriable encryptedPayload message', async () => {
      setStorageScopeJid('me@example.com')
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'u2',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">CIPHER</openpgp>',
        })
      )
      // A fallback (no ciphertext) must not destroy the retriable ciphertext.
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'u2',
          body: '[Encrypted message]',
          unsupportedEncryption: { namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' },
        })
      )

      const stored = await messageCache.getMessage('chat', conversationId, 'u2')
      expect(stored?.encryptedPayload).toContain('CIPHER')
      expect(stored?.unsupportedEncryption).toBeUndefined()
    })

    it('lets a retriable encryptedPayload replace an unsupported fallback (upgrade)', async () => {
      setStorageScopeJid('me@example.com')
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'u3',
          body: '[Encrypted message]',
          unsupportedEncryption: { namespace: 'eu.siacs.conversations.axolotl', name: 'OMEMO' },
        })
      )
      // Plugin now available → ciphertext arrives and SHOULD take over so the
      // deferred retry can decrypt it.
      await messageCache.saveMessage(
        'chat', createMockMessage(conversationId, {
          id: 'u3',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">C3</openpgp>',
        })
      )

      const stored = await messageCache.getMessage('chat', conversationId, 'u3')
      expect(stored?.encryptedPayload).toContain('C3')
      expect(stored?.unsupportedEncryption).toBeUndefined()
    })
  })

  describe('getMessagesWithEncryptedPayload', () => {
    it('returns only messages that still carry an encryptedPayload, across conversations', async () => {
      setStorageScopeJid('me@example.com')
      await messageCache.saveMessage(
        'chat', createMockMessage('a@example.com', { id: 'plain', body: 'clair' })
      )
      await messageCache.saveMessage(
        'chat', createMockMessage('a@example.com', {
          id: 'enc1',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">ONE</openpgp>',
        })
      )
      await messageCache.saveMessage(
        'chat', createMockMessage('b@example.com', {
          id: 'enc2',
          body: '[OpenPGP-encrypted message]',
          encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">TWO</openpgp>',
        })
      )

      const pending = await messageCache.getMessagesWithEncryptedPayload()
      const ids = pending.map((m) => m.id).sort()
      expect(ids).toEqual(['enc1', 'enc2'])
      // Each must keep the data the deferred retry needs.
      expect(pending.every((m) => !!m.encryptedPayload && !!m.conversationId)).toBe(true)
    })

    it('returns an empty array when nothing is pending', async () => {
      setStorageScopeJid('me@example.com')
      await messageCache.saveMessage(
        'chat', createMockMessage('a@example.com', { id: 'plain', body: 'clair' })
      )
      expect(await messageCache.getMessagesWithEncryptedPayload()).toEqual([])
    })
  })

  describe('Error handling', () => {
    it('should handle getMessages on empty database gracefully', async () => {
      const messages = await messageCache.getMessages('chat', 'nonexistent@example.com')
      expect(messages).toEqual([])
    })

    it('should handle getMessage for non-existent ID', async () => {
      const message = await messageCache.getMessage('chat', 'nonexistent@example.com', 'nonexistent-id')
      expect(message).toBeNull()
    })
  })

  // The reported bug: the room's MAM catch-up `start` is derived from the newest
  // cached message (selectCatchUpQuery). When the newest cached row was a blank
  // leftover, the cursor anchored on it. This composes the two real units —
  // roomGetMessages (read-side prune) feeding selectCatchUpQuery (cursor) — to
  // prove the blank row can no longer poison the cursor.
  describe('catch-up cursor composition (blank row must not anchor the cursor)', () => {
    const cursorRoomJid = 'cursor-room@conference.example.com'
    // The real value seen in the trace: blank row is the NEWEST by timestamp.
    const realTs = new Date('2026-06-25T17:00:00.000Z')
    const blankTs = new Date('2026-06-25T17:15:14.214Z')
    // Session connected well after both, so both count as pre-session history.
    const sessionStartTime = new Date('2026-06-25T22:00:00.000Z').getTime()

    it('anchors the catch-up cursor on the newest renderable row, not the blank one', async () => {
      await messageCache.saveMessages('room', [
        createMockRoomMessage(cursorRoomJid, { id: 'cursor-real', body: 'real text', timestamp: realTs }),
        createMockRoomMessage(cursorRoomJid, { id: 'cursor-blank', body: '', timestamp: blankTs }),
      ])

      const cached = await messageCache.getMessages('room', cursorRoomJid)
      const query = selectCatchUpQuery(cached, { sessionStartTime })

      // Forward query, anchored exactly as if only the real row existed...
      expect(query.before).toBeUndefined()
      expect(query).toEqual(selectCatchUpQuery([{ timestamp: realTs }], { sessionStartTime }))
      // ...and NOT on the blank row's (newer) timestamp.
      expect(query).not.toEqual(selectCatchUpQuery([{ timestamp: blankTs }], { sessionStartTime }))
    })
  })
})

const rrow = (over: Partial<StoredRoomMessage> = {}): StoredRoomMessage => {
  const base = { type: 'groupchat', id: 'origin-1', roomJid: 'r@c', from: 'r@c/alice', body: 'hi', timestamp: 1000, isOutgoing: false, ...over } as StoredRoomMessage
  return { ...base, cacheKey: roomCanonicalKey(base), identityKeys: roomIdentityKeys(base), ids: [base.id], ...over } as StoredRoomMessage
}
const both = (a: StoredRoomMessage, b: StoredRoomMessage) => [mergeRows('room', a, b), mergeRows('room', b, a)]

describe('mergeRows (room) — commutative, associative, field-complete', () => {
  it('retains incomparable revisions and converges after archive evidence in every save order', () => {
    const rows = [
      rrow({ isEdited: true, body: 'zulu', correctionRevision: { ids: ['id:a'], supersedes: ['id:before-a'], afterArchiveTimestamp: 4000 } }),
      rrow({ isEdited: true, body: 'alpha', correctionRevision: { ids: ['id:b'], supersedes: ['id:before-b'], afterArchiveTimestamp: 1000 } }),
      rrow({ isEdited: true, body: 'charlie', correctionRevision: { ids: ['id:c'], supersedes: [], archiveTimestamp: 3000 } }),
    ]
    const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
    for (const [a, b, c] of orders) {
      const held = mergeRows('room', mergeRows('room', rows[a], rows[b]), rows[c])
      expect([held.body, ...(held.correctionAlternatives ?? []).map(candidate => candidate.body)].sort()).toEqual(['alpha', 'zulu'])
      const resolved = mergeRows('room', held, rrow({ isEdited: true, body: 'zulu', correctionRevision: {
        ...rows[0].correctionRevision!, archiveTimestamp: 5000, supersedes: ['id:before-a', 'id:b'], predecessors: [['id:b']],
      } }))
      expect(resolved.body).toBe('zulu')
      expect(resolved.correctionAlternatives).toBeUndefined()
    }
  })

  it('never downgrades decrypted content, both orders', () => {
    for (const m of both(rrow({ body: 'plaintext' }), rrow({ body: '', unsupportedEncryption: { kind: 'x' } as never }))) expect(m.body).toBe('plaintext')
  })
  it('keeps an edit from either row', () => {
    for (const m of both(rrow({ body: 'v1' }), rrow({ body: 'v2', isEdited: true, originalBody: 'v1' }))) { expect(m.isEdited).toBe(true); expect(m.body).toBe('v2') }
  })
  it('keeps a poll closure from either row', () => {
    for (const m of both(rrow({}), rrow({ pollClosed: { by: 'alice' } as never, pollClosedAt: 8000 }))) expect(m.pollClosed).toBeTruthy()
  })
  it('resolves a both-closed-with-different-records tie order-independently', () => {
    const [m1, m2] = both(
      rrow({ pollClosed: { by: 'alice' } as never, pollClosedAt: 8000 }),
      rrow({ pollClosed: { by: 'bob' } as never, pollClosedAt: 9000 })
    )
    expect(m1).toEqual(m2)
  })
  it('resolves a both-carry-a-different-deliveryError tie order-independently', () => {
    const [m1, m2] = both(
      rrow({ deliveryError: { text: 'x' } as never }),
      rrow({ deliveryError: { text: 'y' } as never })
    )
    // Both present → deterministic stableStringify-min pick, same in both orders.
    expect(m1).toEqual(m2)
    expect(m1.deliveryError).toEqual({ text: 'x' })
  })
  it('prefers the stanza-bearing timestamp, both orders', () => {
    for (const m of both(rrow({ timestamp: 5000 }), rrow({ timestamp: 4000, stanzaId: 'S' }))) expect(m.timestamp).toBe(4000)
  })
  it('unions reactions', () => {
    for (const m of both(rrow({ reactions: { a: ['alice'] } }), rrow({ reactions: { a: ['bob'], b: ['c'] } }))) { expect(new Set(m.reactions!.a)).toEqual(new Set(['alice','bob'])); expect(m.reactions!.b).toEqual(['c']) }
  })
  it('preserves a retraction from either row', () => {
    const [m] = both(rrow({}), rrow({ isRetracted: true, retractedAt: 7000 })); expect(m.isRetracted).toBe(true); expect(m.retractedAt).toBe(7000)
  })
  // isMention is set only on the live stanza path (Chat.ts) and never recomputed
  // for a MAM copy of the same message, so a merge of a live-counted row (flag
  // true) with its MAM counterpart (no flag) must not erase it. The mentioning
  // row is given a strictly LOWER decryption rank so contentOwner picks the
  // non-mentioning row as content owner in BOTH orders (contentOwner's rank
  // comparison is symmetric) — a naive `...owner` read would drop the mention
  // in both directions, which is exactly what an owner-sourced bug would do.
  // Checked in both orders because mergeRows (room) is required to be commutative.
  it('keeps isMention true from either row, in both merge orders (monotonic)', () => {
    const mentioning = rrow({ id: 'm1', isMention: true, unsupportedEncryption: { kind: 'x' } as never, body: '' })
    const mam = rrow({ id: 'm1', body: 'hi' })
    for (const m of both(mentioning, mam)) expect(m.isMention).toBe(true)
  })
  it('preserves occupant evidence when the content owner lacks it', () => {
    const tombstone = rrow({
      occupantId: 'old-occupant',
      isRetracted: true,
      body: '',
      unsupportedEncryption: { kind: 'x' } as never,
    })
    const bodyBearing = rrow({ occupantId: undefined, body: 'visible body' })

    for (const m of both(tombstone, bodyBearing)) {
      expect(m.body).toBe('visible body')
      expect(m.occupantId).toBe('old-occupant')
    }
  })
  it('clears a delivery error when either copy delivered cleanly', () => {
    expect(both(rrow({ deliveryError: { text: 'x' } as never }), rrow({}))[0].deliveryError).toBeUndefined()
  })
  it('unions identityKeys/ids and recomputes cacheKey to the highest tier', () => {
    const echo = rrow({ originId: 'O', id: 'client-1' })
    const refl = rrow({ originId: 'O', stanzaId: 'S', id: 'server-9' })
    const [m] = both(echo, refl)
    expect(m.cacheKey).toBe(roomCanonicalKey({ roomJid: 'r@c', from: 'r@c/alice', id: 'server-9', stanzaId: 'S', originId: 'O' }))
    expect(new Set(m.ids)).toEqual(new Set(['client-1','server-9']))
  })

  it('is commutative on a mixed pair with EQUAL ids', () => {
    const a = rrow({ body: 'plain', originId: 'O', id: 'client-1', timestamp: 5000, reactions: { a: ['alice'] } })
    const b = rrow({ body: '', unsupportedEncryption: { kind: 'x' } as never, stanzaId: 'S', id: 'client-1', timestamp: 4000, reactions: { a: ['bob'] } })
    expect(mergeRows('room', a, b)).toEqual(mergeRows('room', b, a))
  })

  // The tie the old contentOwner got wrong: identical id/body/rank/edit, DIFFERENT attachment.
  it('is commutative when rows tie on rank/body/id but differ in attachment', () => {
    const a = rrow({ id: 'x', body: 'same', attachment: { url: 'a://1' } as never })
    const b = rrow({ id: 'x', body: 'same', attachment: { url: 'a://2' } as never })
    expect(mergeRows('room', a, b)).toEqual(mergeRows('room', b, a))
  })

  it('is associative and order-independent across three rows', () => {
    const a = rrow({ originId: 'O', id: 'c1', timestamp: 5000, reactions: { a: ['a'] } })
    const b = rrow({ stanzaId: 'S', id: 'c2', timestamp: 4000, reactions: { r: ['b'] } })
    const c = rrow({ body: 'edited', isEdited: true, id: 'c1', timestamp: 4500, reactions: { a: ['d'] } })
    const rs = [mergeRows('room', mergeRows('room', a,b),c), mergeRows('room', a,mergeRows('room', b,c)), mergeRows('room', mergeRows('room', b,a),c), mergeRows('room', mergeRows('room', c,b),a)]
    for (const r of rs) expect(r).toEqual(rs[0])
  })

  // Direct contract check on the tiebreak's serialized input. The associativity test above
  // can't discriminate the projection from a whole-row serialization — its fixture's
  // isEdited:true row dominates by rank at every grouping, so the tiebreak is never reached.
  // This asserts the CONTRACT contentProjection relies on directly: every field mergeRows (room)
  // computes separately must be absent (those fields change value during a merge, which is
  // exactly what would break associativity if they leaked into the tiebreak serialization),
  // and representative immutable content fields must remain present.
  it('contentProjection omits every separately-merged field and keeps immutable content', () => {
    const row = rrow({
      stanzaId: 'S1',
      originId: 'O1',
      timestamp: 1234,
      reactions: { thumbsup: ['alice'] },
      isRetracted: true,
      retractedAt: 5678,
      isModerated: true,
      moderatedBy: 'mod-nick',
      moderationReason: 'spam',
      pollClosed: { by: 'alice' } as never,
      pollClosedAt: 9999,
      deliveryError: { text: 'failed' } as never,
      body: 'hello world',
      id: 'client-1',
      attachment: { url: 'a://file' } as never,
    })
    const proj = _contentProjectionForTesting(row) as Record<string, unknown>
    const projectedKeys = Object.keys(proj)

    for (const field of [
      'stanzaId', 'originId', 'timestamp', 'reactions', 'identityKeys', 'ids',
      'isRetracted', 'retractedAt', 'isModerated', 'moderatedBy', 'moderationReason',
      'pollClosed', 'pollClosedAt', 'deliveryError', 'cacheKey',
    ]) {
      expect(projectedKeys).not.toContain(field)
    }

    for (const field of ['body', 'id', 'attachment']) {
      expect(projectedKeys).toContain(field)
    }
  })

  // A control that BITES the load-bearing invariant: contentOwner's tiebreak must
  // serialize the content PROJECTION, not the whole row. The associativity test
  // above can't catch a regression to whole-row serialization (its isEdited:true row
  // dominates by rank, so the tiebreak never runs) and the contentProjection test
  // only checks the projection's SHAPE, not that contentOwner CONSUMES it — so
  // mutating contentOwner to `stableStringify(a) <= stableStringify(b)` (whole row)
  // passes both while reintroducing the associativity bug. Here three rows tie on
  // rank (all decrypted, non-empty body, isEdited:false) and differ ONLY in
  // `reactions` (a MERGED field — unioned during a merge) and `systemEvent` (a
  // CONTENT field, which contentOwner must own). The projection EXCLUDES reactions,
  // so its tiebreak sees only systemEvent and keeps row a's in EVERY grouping. A
  // whole-row tiebreak lets the unioned reactions (and the merged rows' extra keys)
  // decide first; because c's reactions are exactly a's ∪ b's keys, that choice
  // becomes grouping-dependent — e.g. (a∘b)∘c keeps a's systemEvent while a∘(b∘c)
  // keeps c's. Verified: the whole-row mutation makes this test FAIL.
  it('resolves the content winner from the projection, not the whole row (associativity control)', () => {
    const evt = (n: string) => ({ kind: 'nick-changed', oldNick: 'o', newNick: n }) as never
    const a = rrow({ body: 'same', reactions: { '1': ['n'] }, systemEvent: evt('a') })
    const b = rrow({ body: 'same', reactions: { '2': ['n'] }, systemEvent: evt('b') })
    const c = rrow({ body: 'same', reactions: { '1': ['n'], '2': ['n'] }, systemEvent: evt('c') })
    const groupings = [
      mergeRows('room', mergeRows('room', a, b), c),
      mergeRows('room', a, mergeRows('room', b, c)),
      mergeRows('room', mergeRows('room', b, a), c),
      mergeRows('room', mergeRows('room', c, b), a),
      mergeRows('room', mergeRows('room', a, c), b),
      mergeRows('room', c, mergeRows('room', a, b)),
    ]
    for (const g of groupings) {
      // Projection tiebreak keeps row a's systemEvent in every grouping (a's is the
      // lexicographically-smallest projection). A whole-row tiebreak diverges here.
      expect(g.systemEvent).toEqual(a.systemEvent)
      expect(g).toEqual(groupings[0])
    }
  })
})

describe('v4 migration — identity-resolving canonicalization (streaming)', () => {
  const JID = 'me@example.com', ROOM = 'r@c', FROM = 'r@c/alice'
  const dbName = `fluux-message-cache:${JID}`
  async function seedV3(rows: Array<Record<string, unknown>>) {
    const db = await openDB(dbName, 3, {
      upgrade(d) {
        if (!d.objectStoreNames.contains('messages')) {
          const s = d.createObjectStore('messages', { keyPath: 'id' })
          for (const [n, kp] of [['conversationId','conversationId'],['stanzaId','stanzaId'],['timestamp','timestamp'],['conv_timestamp',['conversationId','timestamp']],['encryptedPayload','encryptedPayload']] as const) s.createIndex(n, kp as never)
        }
        const r = d.createObjectStore('room-messages', { keyPath: 'cacheKey' })
        for (const [n, kp] of [['roomJid','roomJid'],['stanzaId','stanzaId'],['timestamp','timestamp'],['room_timestamp',['roomJid','timestamp']],['id','id']] as const) r.createIndex(n, kp as never)
      },
    })
    const tx = db.transaction('room-messages', 'readwrite')
    for (const row of rows) await tx.objectStore('room-messages').put(row as never)
    await tx.done; db.close()
  }
  beforeEach(() => { globalThis.indexedDB = new IDBFactory(); messageCache._resetDBForTesting(); _resetStorageScopeForTesting(); setStorageScopeJid(JID) })

  it('collapses an originId echo pair (rewritten id) into one row; both ids + stanzaId resolvable', async () => {
    await seedV3([
      { cacheKey: 'k1', originId: 'O', type: 'groupchat', id: 'client-1', roomJid: ROOM, from: FROM, body: 'hi', timestamp: 1000, isOutgoing: true },
      { cacheKey: 'k2', stanzaId: 'S', originId: 'O', type: 'groupchat', id: 'server-9', roomJid: ROOM, from: FROM, body: 'hi', timestamp: 2000, isOutgoing: true },
    ])
    const mine = (await messageCache.getMessages('room', ROOM, {})).filter((m) => m.originId === 'O')
    expect(mine).toHaveLength(1)
    expect(mine[0].timestamp.getTime()).toBe(2000)
    expect(await messageCache.getMessage('room', ROOM, 'client-1')).not.toBeNull()
    expect(await messageCache.getMessage('room', ROOM, 'server-9')).not.toBeNull()
    // Room-scoped roomGetMessageByStanzaId(roomJid, stanzaId): the merged row
    // stays resolvable by its stanzaId within its own room.
    expect(await messageCache.getMessageByStanzaId('room', ROOM, 'S')).not.toBeNull()
  })

  it('does not merge identical stanzaIds across different rooms', async () => {
    await seedV3([
      { cacheKey: 'a', stanzaId: '1', type: 'groupchat', id: 'i', roomJid: 'A@c', from: 'A@c/x', body: 'a', timestamp: 1000, isOutgoing: false },
      { cacheKey: 'b', stanzaId: '1', type: 'groupchat', id: 'i', roomJid: 'B@c', from: 'B@c/x', body: 'b', timestamp: 1000, isOutgoing: false },
    ])
    expect(await messageCache.getMessages('room', 'A@c', {})).toHaveLength(1)
    expect(await messageCache.getMessages('room', 'B@c', {})).toHaveLength(1)
  })

  it('does not downgrade a decrypted body during migration', async () => {
    await seedV3([
      { cacheKey: 'x', stanzaId: 'S1', type: 'groupchat', id: 'o2', roomJid: ROOM, from: FROM, body: '', unsupportedEncryption: { kind: 'x' }, timestamp: 3000, isOutgoing: false },
      { cacheKey: 'y', stanzaId: 'S1', type: 'groupchat', id: 'o2', roomJid: ROOM, from: FROM, body: 'decrypted', timestamp: 3000, isOutgoing: false },
    ])
    expect((await messageCache.getMessages('room', ROOM, {})).find((m) => m.stanzaId === 'S1')!.body).toBe('decrypted')
  })

  it('aborts the whole upgrade if the migration throws — DB stays at v3', async () => {
    await seedV3([{ cacheKey: 'z', stanzaId: 'S9', type: 'groupchat', id: 'o9', roomJid: ROOM, from: FROM, body: 'x', timestamp: 5000, isOutgoing: false }])
    messageCache._setMigrationFaultForTesting(true)
    await expect(messageCache.getMessages('room', ROOM, {})).resolves.toEqual([])
    messageCache._setMigrationFaultForTesting(false); messageCache._resetDBForTesting()
    const raw = await openDB(dbName)
    expect(raw.version).toBe(3)
    expect(raw.objectStoreNames.contains('room-messages-canonical')).toBe(false)
    expect(await raw.get('room-messages', 'z')).toBeTruthy()
    raw.close()
  })
})

describe('live paths — identity-resolving upsert + alias lookups + mutations', () => {
  const ROOM = 'r@c', FROM = 'r@c/alice'
  const mk = (over: Partial<RoomMessage> = {}): RoomMessage => ({ type: 'groupchat', id: 'client-1', roomJid: ROOM, from: FROM, body: 'hello', timestamp: new Date(5000), isOutgoing: true, originId: 'O', ...over }) as RoomMessage
  beforeEach(() => { globalThis.indexedDB = new IDBFactory(); messageCache._resetDBForTesting(); _resetStorageScopeForTesting() })

  it('merges a reflection (rewritten id + stanzaId) into the optimistic echo', async () => {
    await messageCache.saveMessage('room', mk())
    await messageCache.saveMessage('room', mk({ id: 'server-9', stanzaId: 'S', timestamp: new Date(4000) }))
    const mine = (await messageCache.getMessages('room', ROOM, {})).filter((m) => m.originId === 'O')
    expect(mine).toHaveLength(1); expect(mine[0].timestamp.getTime()).toBe(4000)
  })
  it('the discarded optimistic id still resolves after the merge', async () => {
    await messageCache.saveMessage('room', mk()); await messageCache.saveMessage('room', mk({ id: 'server-9', stanzaId: 'S' }))
    expect(await messageCache.getMessage('room', ROOM, 'client-1')).not.toBeNull()
    expect(await messageCache.getMessage('room', ROOM, 'server-9')).not.toBeNull()
    expect(await messageCache.getMessageByStanzaId('room', ROOM, 'S')).not.toBeNull()
  })
  it('roomUpdateMessage that ADDS a stanzaId re-keys and merges with any matching row', async () => {
    // A separate MAM copy already carries stanzaId S and NO originId — so it shares
    // no identity tier with the optimistic echo (originId O, id client-1) and the two
    // stay SEPARATE at save time. If the MAM copy also carried originId O they would
    // merge on save, making roomUpdateMessage a no-op and the re-key branch untested.
    await messageCache.saveMessage('room', mk({ id: 'server-9', stanzaId: 'S', originId: undefined }))
    // ...and the optimistic row is only now confirmed via an identity-adding update.
    await messageCache.saveMessage('room', mk()) // optimistic: originId O, no stanzaId
    await messageCache.updateMessage('room', ROOM, 'client-1', { stanzaId: 'S', originId: 'O' })
    expect((await messageCache.getMessages('room', ROOM, {})).filter((m) => m.originId === 'O')).toHaveLength(1)
  })
  it('roomUpdateMessage that ADDS an originId (canonical key UNCHANGED) still merges a row already at that originId', async () => {
    // Row 1 has stanzaId S, no originId → canonical key stanzaId:S.
    await messageCache.saveMessage('room', mk({ id: 'a1', stanzaId: 'S', originId: undefined }))
    // Row 2 is a separate copy already carrying originId O (no stanzaId).
    await messageCache.saveMessage('room', mk({ id: 'a2', originId: 'O', stanzaId: undefined }))
    // Confirm row 1 also carries originId O — its canonical key stays stanzaId:S,
    // so a key-only identityChanged check would MISS this and leave two rows.
    await messageCache.updateMessage('room', ROOM, 'a1', { originId: 'O' })
    expect((await messageCache.getMessages('room', ROOM, {})).filter((m) => m.stanzaId === 'S' || m.originId === 'O')).toHaveLength(1)
    expect(await messageCache.getMessage('room', ROOM, 'a1')).not.toBeNull()          // every alias
    expect(await messageCache.getMessage('room', ROOM, 'a2')).not.toBeNull()          // preserved
    expect(await messageCache.getMessageByStanzaId('room', ROOM, 'S')).not.toBeNull()
  })
  it('re-keys a fallback row when an occupant id is added', async () => {
    await messageCache.saveMessage('room', mk({ originId: undefined, occupantId: undefined }))

    await messageCache.updateMessage('room', ROOM, 'client-1', { occupantId: 'occupant-alice' })

    const stored = await messageCache.getMessages('room', ROOM, {})
    expect(stored).toHaveLength(1)
    expect(stored[0].occupantId).toBe('occupant-alice')
  })
  it('removes a deliberately cleared stale stanzaId alias (clearMessageStanzaId)', async () => {
    await messageCache.saveMessage('room', mk({ stanzaId: 'stale-S' })) // has stanzaId + originId O + id client-1
    await messageCache.updateMessage('room', ROOM, 'client-1', { stanzaId: undefined }) // revoke the stanzaId
    // The scoped stanza alias must be GONE — else a later message with 'stale-S' merges wrongly.
    expect(await messageCache.getMessageByStanzaId('room', ROOM, 'stale-S')).toBeNull()
    // ...but the message itself, and its other aliases, remain.
    expect(await messageCache.getMessage('room', ROOM, 'client-1')).not.toBeNull()
    expect(await messageCache.getMessages('room', ROOM, {})).toHaveLength(1)
  })
  it('roomUpdateMessageReactions resolves a pre-merge id and is authoritative (does not un-remove)', async () => {
    await messageCache.saveMessage('room', mk()); await messageCache.saveMessage('room', mk({ id: 'server-9', stanzaId: 'S' }))
    await messageCache.updateMessageReactions('room', ROOM, 'client-1', 'r@c/bob', ['👍'])
    expect((await messageCache.getMessage('room', ROOM, 'server-9'))!.reactions?.['👍']).toContain('r@c/bob')
    await messageCache.updateMessageReactions('room', ROOM, 'client-1', 'r@c/bob', []) // removal
    expect((await messageCache.getMessage('room', ROOM, 'server-9'))!.reactions?.['👍'] ?? []).not.toContain('r@c/bob')
  })
  it('roomUpdateMessageReactions resolves an origin id', async () => {
    await messageCache.saveMessage('room', mk({ id: 'origin-reaction-target', originId: 'reaction-origin' }))
    const found = await messageCache.updateMessageReactions('room', ROOM, 'reaction-origin', 'r@c/bob', ['👍'])
    expect(found).toBe(true)
    expect((await messageCache.getMessage('room', ROOM, 'origin-reaction-target'))!.reactions?.['👍']).toContain('r@c/bob')
  })
  it('roomGetMessagesAround returns each logical message once', async () => {
    await messageCache.saveMessage('room', mk({ stanzaId: 'S' }))
    expect((await messageCache.getMessagesAround('room', ROOM, { id: 'client-1' }, { before: 5, after: 5 })).filter((m) => m.originId === 'O')).toHaveLength(1)
  })
  it('roomUpdateMessageReactions on a stanza-id fallback is room-scoped — a same-stanzaId message in another room is untouched', async () => {
    // Two DIFFERENT rooms each cache a message under the SAME server-assigned
    // stanzaId (stanzaIds are per-archive, so this collision is routine). Neither
    // row is reachable via the `ids` index for this reaction (the reaction only
    // knows the stanza-id), so the lookup MUST fall through to the room-scoped
    // stanza alias — a global stanzaId index would resolve to whichever row it
    // hits first, independent of which room the reaction actually belongs to.
    const ROOM_B = 'other-room@c', FROM_B = 'other-room@c/carol'
    await messageCache.saveMessage('room', mk({ id: 'a-room-msg', stanzaId: 'DUP', originId: undefined }))
    await messageCache.saveMessage('room', {
      type: 'groupchat', id: 'b-room-msg', roomJid: ROOM_B, from: FROM_B, body: 'hi',
      timestamp: new Date(5000), isOutgoing: false, stanzaId: 'DUP',
    } as RoomMessage)

    const ok = await messageCache.updateMessageReactions('room', ROOM, 'DUP', 'r@c/bob', ['🔥'])
    expect(ok).toBe(true)

    const roomAMsg = (await messageCache.getMessages('room', ROOM, {})).find((m) => m.id === 'a-room-msg')
    const roomBMsg = (await messageCache.getMessages('room', ROOM_B, {})).find((m) => m.id === 'b-room-msg')
    expect(roomAMsg!.reactions?.['🔥']).toContain('r@c/bob')
    expect(roomBMsg!.reactions).toBeUndefined()
  })
  it('roomUpdateMessageReactions is room-scoped on the CLIENT-id path — a same-id message in another room is untouched', async () => {
    // Two rooms each cache a message under the SAME client id (ids collide across
    // rooms just like stanzaIds). Here the reaction references that client id, so
    // it resolves through the store-wide `ids` index — which must be filtered to
    // this room. ROOM_B sorts before ROOM by cacheKey, so an unscoped
    // getFromIndex('ids', …) returns ROOM_B's row first and writes the reaction to
    // the wrong room.
    const ROOM_B = 'other-room@c', FROM_B = 'other-room@c/carol'
    await messageCache.saveMessage('room', mk({ id: 'SAME', originId: undefined }))
    await messageCache.saveMessage('room', {
      type: 'groupchat', id: 'SAME', roomJid: ROOM_B, from: FROM_B, body: 'hi',
      timestamp: new Date(5000), isOutgoing: false,
    } as RoomMessage)

    const ok = await messageCache.updateMessageReactions('room', ROOM, 'SAME', 'r@c/bob', ['🔥'])
    expect(ok).toBe(true)

    const roomAMsg = (await messageCache.getMessages('room', ROOM, {})).find((m) => m.id === 'SAME')
    const roomBMsg = (await messageCache.getMessages('room', ROOM_B, {})).find((m) => m.id === 'SAME')
    expect(roomAMsg!.reactions?.['🔥']).toContain('r@c/bob')
    expect(roomBMsg!.reactions).toBeUndefined()
  })
  it('roomGetMessage is room-scoped — a same-id message in another room is not returned', async () => {
    // Same client id in two rooms; the store-wide `ids` index must be filtered to
    // the requested room. ROOM_B sorts before ROOM by cacheKey, so an unscoped
    // index `get` would return ROOM_B's row for a ROOM lookup.
    const ROOM_B = 'other-room@c'
    await messageCache.saveMessage('room', mk({ id: 'SAME', originId: undefined }))
    await messageCache.saveMessage('room', {
      type: 'groupchat', id: 'SAME', roomJid: ROOM_B, from: `${ROOM_B}/carol`, body: 'decoy',
      timestamp: new Date(5000), isOutgoing: false,
    } as RoomMessage)
    expect((await messageCache.getMessage('room', ROOM, 'SAME'))!.from).toBe(FROM)
    expect((await messageCache.getMessage('room', ROOM_B, 'SAME'))!.from).toBe(`${ROOM_B}/carol`)
  })
  it('roomGetMessage uses occupant evidence for a colliding room id and nick', async () => {
    await messageCache.saveMessage('room', mk({
      id: 'SAME',
      originId: undefined,
      occupantId: 'old-occupant',
      body: 'departed',
    }))
    await messageCache.saveMessage('room', mk({
      id: 'SAME',
      originId: undefined,
      occupantId: 'new-occupant',
      body: 'newcomer',
      timestamp: new Date(6000),
    }))

    expect((await messageCache.getMessage(
      'room', ROOM,
      'SAME',
      FROM,
      'new-occupant'
    ))?.body).toBe('newcomer')
  })
  it('does not guess between conflicting occupants without evidence', async () => {
    await messageCache.saveMessage('room', mk({
      id: 'AMBIGUOUS',
      originId: undefined,
      stanzaId: 'OLD',
      occupantId: 'old-occupant',
    }))
    await messageCache.saveMessage('room', mk({
      id: 'AMBIGUOUS',
      originId: undefined,
      stanzaId: 'NEW',
      occupantId: 'new-occupant',
      timestamp: new Date(6500),
    }))

    expect(await messageCache.getMessage('room', ROOM, 'AMBIGUOUS', FROM)).toBeNull()
  })
  it('does not inherit cached retraction state across an occupant conflict', async () => {
    await messageCache.saveMessage('room', mk({
      id: 'REUSED',
      originId: undefined,
      occupantId: 'old-occupant',
      isRetracted: true,
      body: '',
    }))
    const newcomer = mk({
      id: 'REUSED',
      originId: undefined,
      occupantId: 'new-occupant',
      body: 'visible newcomer body',
      timestamp: new Date(7000),
    })

    expect(await messageCache.areRetractedInCache([newcomer])).toEqual([false])
  })
  it('roomUpdateMessage is room-scoped — a same-id message in another room is not mutated', async () => {
    // A retraction (non-identity update) targeting ROOM must not land on ROOM_B's
    // same-id message. The assertions read each room through the room-scoped
    // roomGetMessages cursor, independent of the id resolver under test.
    const ROOM_B = 'other-room@c'
    await messageCache.saveMessage('room', mk({ id: 'SAME', originId: undefined }))
    await messageCache.saveMessage('room', {
      type: 'groupchat', id: 'SAME', roomJid: ROOM_B, from: `${ROOM_B}/carol`, body: 'hi',
      timestamp: new Date(5000), isOutgoing: false,
    } as RoomMessage)

    await messageCache.updateMessage('room', ROOM, 'SAME', { isRetracted: true })

    const a = (await messageCache.getMessages('room', ROOM, {})).find((m) => m.id === 'SAME')
    const b = (await messageCache.getMessages('room', ROOM_B, {})).find((m) => m.id === 'SAME')
    expect(a!.isRetracted).toBe(true)
    expect(b!.isRetracted).toBeFalsy()
  })
  it('roomDeleteMessage is room-scoped — a same-id message in another room survives', async () => {
    const ROOM_B = 'other-room@c'
    await messageCache.saveMessage('room', mk({ id: 'SAME', originId: undefined }))
    await messageCache.saveMessage('room', {
      type: 'groupchat', id: 'SAME', roomJid: ROOM_B, from: `${ROOM_B}/carol`, body: 'keep',
      timestamp: new Date(5000), isOutgoing: false,
    } as RoomMessage)

    await messageCache.deleteMessage('room', ROOM, 'SAME') // delete THIS room's copy

    expect((await messageCache.getMessages('room', ROOM_B, {})).some((m) => m.id === 'SAME')).toBe(true)
    expect((await messageCache.getMessages('room', ROOM, {})).some((m) => m.id === 'SAME')).toBe(false)
  })
  it('roomGetMessagesAround resolves the anchor in the REQUESTED room, not a same-id decoy elsewhere', async () => {
    // ROOM holds the real anchor (t=1000) plus later fillers. ROOM_B holds a same-id
    // decoy far in the future (t=10000) whose cacheKey sorts first. An unscoped anchor
    // lookup builds the window around t=10000, dropping the real anchor at t=1000.
    const ROOM_B = 'other-room@c'
    await messageCache.saveMessage('room', mk({ id: 'ANCH', originId: undefined, timestamp: new Date(1000) }))
    for (const [i, t] of [[1, 2000], [2, 3000], [3, 4000], [4, 5000]] as const) {
      await messageCache.saveMessage('room', mk({ id: `f${i}`, originId: undefined, timestamp: new Date(t) }))
    }
    await messageCache.saveMessage('room', {
      type: 'groupchat', id: 'ANCH', roomJid: ROOM_B, from: `${ROOM_B}/carol`, body: 'decoy',
      timestamp: new Date(10000), isOutgoing: false,
    } as RoomMessage)

    const around = await messageCache.getMessagesAround('room', ROOM, { id: 'ANCH' }, { before: 2, after: 2 })
    expect(around.some((m) => m.timestamp.getTime() === 1000)).toBe(true)
  })
})

// =============================================================================
// Archive count primitive (countUnreadInArchive / roomCountUnreadInArchive)
// =============================================================================

describe('countUnreadInArchive (chat)', () => {
  const CONV = 'alice@example.com'
  beforeEach(() => { globalThis.indexedDB = new IDBFactory(); messageCache._resetDBForTesting(); _resetStorageScopeForTesting() })

  it('counts renderable incoming messages after the pointer', async () => {
    await messageCache.saveMessages('chat', [
      createMockMessage(CONV, { id: 'm1', timestamp: new Date(1000), isOutgoing: false }),
      createMockMessage(CONV, { id: 'm2', timestamp: new Date(2000), isOutgoing: false }),
      createMockMessage(CONV, { id: 'm3', timestamp: new Date(3000), isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('chat', CONV, {
      floor: new Date(1000),
      pointer: { role: 'exact', timestamp: new Date(1000).getTime(), tiebreak: { kind: 'chat', id: 'm1' } },
    })
    expect(res).toEqual({ unread: 2 })
  })

  it('excludes outgoing messages', async () => {
    await messageCache.saveMessages('chat', [
      createMockMessage(CONV, { id: 'm1', timestamp: new Date(1000), isOutgoing: false }),
      createMockMessage(CONV, { id: 'm2', timestamp: new Date(2000), isOutgoing: true }),
      createMockMessage(CONV, { id: 'm3', timestamp: new Date(3000), isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('chat', CONV, {
      floor: new Date(1000),
      pointer: { role: 'exact', timestamp: new Date(1000).getTime(), tiebreak: { kind: 'chat', id: 'm1' } },
    })
    expect(res).toEqual({ unread: 1 })
  })

  it('excludes non-renderable (blank legacy) rows', async () => {
    await messageCache.saveMessages('chat', [
      createMockMessage(CONV, { id: 'm1', timestamp: new Date(1000), isOutgoing: false }),
      createMockMessage(CONV, { id: 'm2', timestamp: new Date(2000), isOutgoing: false, body: '' }),
      createMockMessage(CONV, { id: 'm3', timestamp: new Date(3000), isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('chat', CONV, {
      floor: new Date(1000),
      pointer: { role: 'exact', timestamp: new Date(1000).getTime(), tiebreak: { kind: 'chat', id: 'm1' } },
    })
    expect(res).toEqual({ unread: 1 })
  })

  it('same-ms: pointer at m1@t, unread m2@t later by id, counts exactly 1', async () => {
    const t = new Date(5000)
    await messageCache.saveMessages('chat', [
      createMockMessage(CONV, { id: 'm1', timestamp: t, isOutgoing: false }),
      createMockMessage(CONV, { id: 'm2', timestamp: t, isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('chat', CONV, {
      floor: t,
      pointer: { role: 'exact', timestamp: t.getTime(), tiebreak: { kind: 'chat', id: 'm1' } },
    })
    expect(res).toEqual({ unread: 1 })
  })

  it('saturates unread at unreadCap and stops the walk there', async () => {
    // `unreadCap` is freely parameterized, so the invariant needs rows > cap —
    // not a large archive. Ten rows against a cap of five: without the cursor
    // `break` this counts 10.
    await messageCache.saveMessages(
      'chat', Array.from({ length: 10 }, (_, i) => createMockMessage(CONV, { id: `m${i}`, timestamp: new Date(1000 + i), isOutgoing: false }))
    )
    const res = await messageCache.countUnreadInArchive('chat', CONV, { floor: new Date(0), unreadCap: 5 })
    expect(res!.unread).toBe(5)
  })

  it('does not saturate below unreadCap — reports the true count when rows < cap', async () => {
    await messageCache.saveMessages(
      'chat', Array.from({ length: 3 }, (_, i) => createMockMessage(CONV, { id: `m${i}`, timestamp: new Date(1000 + i), isOutgoing: false }))
    )
    const res = await messageCache.countUnreadInArchive('chat', CONV, { floor: new Date(0), unreadCap: 5 })
    expect(res!.unread).toBe(3)
  })

  it('missing tiebreak falls back to at-or-after-timestamp (over-counts, safe)', async () => {
    const t = new Date(5000)
    await messageCache.saveMessages('chat', [
      createMockMessage(CONV, { id: 'm1', timestamp: t, isOutgoing: false }),
      createMockMessage(CONV, { id: 'm2', timestamp: t, isOutgoing: false }),
      createMockMessage(CONV, { id: 'm3', timestamp: new Date(6000), isOutgoing: false }),
    ])
    // No tiebreak on the pointer (migrated legacy pointer): per isAfterBoundary,
    // a keyless boundary means at-or-after its own millisecond, so BOTH
    // m1 (the pointer's own message) and m2 (its same-ms sibling) resolve as "after"
    // the pointer — the read boundary itself gets re-counted rather than a genuinely
    // unread sibling being silently dropped. m3 (a later timestamp) counts regardless.
    const res = await messageCache.countUnreadInArchive('chat', CONV, {
      floor: t,
      pointer: { role: 'floor', timestamp: t.getTime() },
    })
    expect(res).toEqual({ unread: 3 })
  })

  it('returns null on IndexedDB error', async () => {
    messageCache._resetDBForTesting()
    const original = globalThis.indexedDB
    globalThis.indexedDB = { open: () => { throw new Error('boom') } } as unknown as IDBFactory
    try {
      const res = await messageCache.countUnreadInArchive('chat', CONV, { floor: new Date(0) })
      expect(res).toBeNull()
    } finally {
      globalThis.indexedDB = original
      messageCache._resetDBForTesting()
    }
  })
})

describe('roomCountUnreadInArchive (room)', () => {
  const ROOM = 'room@conference.example.com'
  beforeEach(() => { globalThis.indexedDB = new IDBFactory(); messageCache._resetDBForTesting(); _resetStorageScopeForTesting() })

  it('counts renderable incoming messages after the pointer', async () => {
    await messageCache.saveMessages('room', [
      createMockRoomMessage(ROOM, { id: 'm1', timestamp: new Date(1000), isOutgoing: false }),
      createMockRoomMessage(ROOM, { id: 'm2', timestamp: new Date(2000), isOutgoing: false }),
      createMockRoomMessage(ROOM, { id: 'm3', timestamp: new Date(3000), isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('room', ROOM, {
      floor: new Date(1000),
      pointer: { role: 'exact', timestamp: new Date(1000).getTime(), tiebreak: { kind: 'room', from: `${ROOM}/user`, id: 'm1' } },
    })
    expect(res).toEqual({ unread: 2 })
  })

  it('excludes outgoing messages', async () => {
    await messageCache.saveMessages('room', [
      createMockRoomMessage(ROOM, { id: 'm1', timestamp: new Date(1000), isOutgoing: false }),
      createMockRoomMessage(ROOM, { id: 'm2', timestamp: new Date(2000), isOutgoing: true }),
      createMockRoomMessage(ROOM, { id: 'm3', timestamp: new Date(3000), isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('room', ROOM, {
      floor: new Date(1000),
      pointer: { role: 'exact', timestamp: new Date(1000).getTime(), tiebreak: { kind: 'room', from: `${ROOM}/user`, id: 'm1' } },
    })
    expect(res).toEqual({ unread: 1 })
  })

  it('excludes non-renderable (blank legacy) rows', async () => {
    await messageCache.saveMessages('room', [
      createMockRoomMessage(ROOM, { id: 'm1', timestamp: new Date(1000), isOutgoing: false }),
      createMockRoomMessage(ROOM, { id: 'm2', timestamp: new Date(2000), isOutgoing: false, body: '' }),
      createMockRoomMessage(ROOM, { id: 'm3', timestamp: new Date(3000), isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('room', ROOM, {
      floor: new Date(1000),
      pointer: { role: 'exact', timestamp: new Date(1000).getTime(), tiebreak: { kind: 'room', from: `${ROOM}/user`, id: 'm1' } },
    })
    expect(res).toEqual({ unread: 1 })
  })

  it('same-ms: pointer at m1@t (from alice), unread m2@t (from bob, sorts after) counts exactly 1', async () => {
    const t = new Date(5000)
    await messageCache.saveMessages('room', [
      createMockRoomMessage(ROOM, { id: 'm1', from: `${ROOM}/alice`, timestamp: t, isOutgoing: false }),
      createMockRoomMessage(ROOM, { id: 'm2', from: `${ROOM}/bob`, timestamp: t, isOutgoing: false }),
    ])
    const res = await messageCache.countUnreadInArchive('room', ROOM, {
      floor: t,
      pointer: { role: 'exact', timestamp: t.getTime(), tiebreak: { kind: 'room', from: `${ROOM}/alice`, id: 'm1' } },
    })
    expect(res).toEqual({ unread: 1 })
  })

  /**
   * The nick `alice` was reassigned, so two occupants produced rows sharing this
   * room, `from`, client id and millisecond. Only the XEP-0421 occupant-id
   * separates them, and without it in the order key the walk compared them EQUAL
   * and dropped the second — a silently swallowed unread message.
   */
  it('same-ms, same from AND same id: counts the row the OTHER occupant wrote', async () => {
    const t = new Date(5000)
    const shared = { id: 'm1', from: `${ROOM}/alice`, timestamp: t, isOutgoing: false }
    await messageCache.saveMessages('room', [
      createMockRoomMessage(ROOM, { ...shared, stanzaId: 'arch-a', occupantId: 'occ-a' }),
      createMockRoomMessage(ROOM, { ...shared, stanzaId: 'arch-b', occupantId: 'occ-b' }),
    ])
    // Two rows, not one: conflicting occupant-ids block the merge.
    expect(await messageCache.getMessageCount('room', ROOM)).toBe(2)

    const res = await messageCache.countUnreadInArchive('room', ROOM, {
      floor: t,
      pointer: {
        role: 'exact',
        timestamp: t.getTime(),
        tiebreak: { kind: 'room', from: `${ROOM}/alice`, id: 'm1', occupantId: 'occ-a', row: '["arch-a",true]' },
      },
    })
    expect(res).toEqual({ unread: 1 })
  })

  /**
   * The same pair under a pointer written before the occupant rung existed. It
   * cannot say which row it sits on, so BOTH count: an over-count the user
   * clears by reading, never an unread message hidden for good.
   */
  it('same-ms pair under an occupant-less pointer over-counts rather than swallowing', async () => {
    const t = new Date(5000)
    const shared = { id: 'm1', from: `${ROOM}/alice`, timestamp: t, isOutgoing: false }
    await messageCache.saveMessages('room', [
      createMockRoomMessage(ROOM, { ...shared, stanzaId: 'arch-a', occupantId: 'occ-a' }),
      createMockRoomMessage(ROOM, { ...shared, stanzaId: 'arch-b', occupantId: 'occ-b' }),
    ])
    const res = await messageCache.countUnreadInArchive('room', ROOM, {
      floor: t,
      pointer: { role: 'exact', timestamp: t.getTime(), tiebreak: { kind: 'room', from: `${ROOM}/alice`, id: 'm1' } },
    })
    expect(res).toEqual({ unread: 2 })
  })

  it('missing tiebreak falls back to at-or-after-timestamp (over-counts, safe)', async () => {
    const t = new Date(5000)
    await messageCache.saveMessages('room', [
      createMockRoomMessage(ROOM, { id: 'm1', from: `${ROOM}/alice`, timestamp: t, isOutgoing: false }),
      createMockRoomMessage(ROOM, { id: 'm2', from: `${ROOM}/bob`, timestamp: t, isOutgoing: false }),
      createMockRoomMessage(ROOM, { id: 'm3', from: `${ROOM}/bob`, timestamp: new Date(6000), isOutgoing: false }),
    ])
    // Same over-count rationale as the chat case: both same-ms rows (m1, m2) resolve
    // as "after" an unresolved pointer position; m3 counts regardless of the key.
    const res = await messageCache.countUnreadInArchive('room', ROOM, { floor: t, pointer: { role: 'floor', timestamp: t.getTime() } })
    expect(res).toEqual({ unread: 3 })
  })

  it('saturates unread at unreadCap and stops the walk there', async () => {
    await messageCache.saveMessages(
      'room', Array.from({ length: 10 }, (_, i) =>
        createMockRoomMessage(ROOM, { id: `m${i}`, from: `${ROOM}/alice`, timestamp: new Date(1000 + i), isOutgoing: false })
      )
    )
    const res = await messageCache.countUnreadInArchive('room', ROOM, { floor: new Date(0), unreadCap: 5 })
    expect(res!.unread).toBe(5)
  })

  it('does not saturate below unreadCap — reports the true count when rows < cap', async () => {
    await messageCache.saveMessages(
      'room', Array.from({ length: 3 }, (_, i) =>
        createMockRoomMessage(ROOM, { id: `m${i}`, from: `${ROOM}/alice`, timestamp: new Date(1000 + i), isOutgoing: false })
      )
    )
    const res = await messageCache.countUnreadInArchive('room', ROOM, { floor: new Date(0), unreadCap: 5 })
    expect(res!.unread).toBe(3)
  })

  it('returns null on IndexedDB error', async () => {
    messageCache._resetDBForTesting()
    const original = globalThis.indexedDB
    globalThis.indexedDB = { open: () => { throw new Error('boom') } } as unknown as IDBFactory
    try {
      const res = await messageCache.countUnreadInArchive('room', ROOM, { floor: new Date(0) })
      expect(res).toBeNull()
    } finally {
      globalThis.indexedDB = original
      messageCache._resetDBForTesting()
    }
  })
})

/**
 * Cursor-range scoping.
 *
 * `conv_timestamp` / `room_timestamp` are COMPOUND indexes keyed
 * `[entityId, timestamp]`. A half-open range over a compound key is only
 * half-scoped: `upperBound([id, t])` admits every row of every entity sorting
 * BEFORE `id`, and `lowerBound([id, t])` admits every row of every entity
 * sorting AFTER it. The read loop skips foreign rows but cannot stop on them —
 * `results.length < limit` never trips once the walk has left the entity — so
 * the cursor walks the rest of the store, one awaited `continue()` per row.
 * That is the conversation-activation stall: `getMessagesAround` issues exactly
 * these two shapes, and returning ~150 rows costs a scan of the whole archive.
 *
 * The returned ROWS are correct either way (the loop skips foreign rows), so
 * asserting on them cannot catch this. These tests assert on the key range
 * handed to `openCursor`: an unscoped range is one missing a bound, or one
 * whose bounds straddle two different entity ids.
 */
describe('cursor ranges stay scoped to one entity', () => {
  const FIRST = 'aaa@example.com'
  const MIDDLE = 'mmm@example.com'
  const LAST = 'zzz@example.com'
  const PER = 200
  const BASE = Date.UTC(2026, 0, 1)
  const ANCHOR = 100

  let ranges: IDBKeyRange[] = []
  let realOpenCursor: typeof IDBIndex.prototype.openCursor
  let scope = 0

  beforeEach(() => {
    // A distinct account scope per test = a distinct database name, so no test
    // can read another's rows however the shared connection cache behaves.
    _resetStorageScopeForTesting()
    globalThis.indexedDB = new IDBFactory()
    ;(messageCache as { _resetDBForTesting?: () => void })._resetDBForTesting?.()
    setStorageScopeJid(`scope${scope++}@example.com`)

    ranges = []
    realOpenCursor = IDBIndex.prototype.openCursor
    IDBIndex.prototype.openCursor = function (
      this: IDBIndex,
      query?: IDBValidKey | IDBKeyRange | null,
      direction?: IDBCursorDirection,
    ) {
      if (query && typeof query === 'object' && 'lower' in query) ranges.push(query as IDBKeyRange)
      else ranges.push({ lower: undefined, upper: undefined } as unknown as IDBKeyRange)
      return realOpenCursor.call(this, query, direction)
    }
  })

  afterEach(() => {
    IDBIndex.prototype.openCursor = realOpenCursor
  })

  /**
   * The range must pin BOTH ends to `entityId`. A bound that is absent, or that
   * names a different entity, lets the cursor walk out of the entity's rows.
   */
  function expectScopedTo(range: IDBKeyRange | undefined, entityId: string): void {
    expect(range).toBeDefined()
    expect(Array.isArray(range!.lower)).toBe(true)
    expect(Array.isArray(range!.upper)).toBe(true)
    expect((range!.lower as unknown[])[0]).toBe(entityId)
    expect((range!.upper as unknown[])[0]).toBe(entityId)
  }

  /** Seed and CONFIRM the rows landed — a silent seeding failure would make
   *  the assertions below pass vacuously. */
  async function seedChats(): Promise<void> {
    for (const id of [FIRST, MIDDLE, LAST]) {
      await messageCache.saveMessages(
        'chat', Array.from({ length: PER }, (_, i) =>
          createMockMessage(id, { id: `${id}-${i}`, timestamp: new Date(BASE + i * 60_000) })
        )
      )
    }
    for (const id of [FIRST, MIDDLE, LAST]) {
      expect(await messageCache.getMessageCount('chat', id)).toBe(PER)
    }
  }

  async function seedRooms(): Promise<void> {
    for (const jid of [FIRST, MIDDLE, LAST]) {
      await messageCache.saveMessages(
        'room', Array.from({ length: PER }, (_, i) =>
          createMockRoomMessage(jid, { id: `${jid}-${i}`, timestamp: new Date(BASE + i * 60_000) })
        )
      )
    }
    for (const jid of [FIRST, MIDDLE, LAST]) {
      expect(await messageCache.getMessageCount('room', jid)).toBe(PER)
    }
  }

  it('scopes an `after`-only read to the conversation', async () => {
    await seedChats()

    // The uncapped tail read `getMessagesAround` issues — so the read
    // `activateConversation` issues whenever the read pointer sits below the
    // latest-100 slice. FIRST sorts before every other conversation, so an
    // unscoped lowerBound walk crosses all 400 of their rows.
    ranges = []
    const tail = await messageCache.getMessages('chat', FIRST, {
      after: new Date(BASE + ANCHOR * 60_000),
    })

    expect(tail).toHaveLength(PER - ANCHOR - 1)
    expect(tail.every((m) => m.conversationId === FIRST)).toBe(true)
    expectScopedTo(ranges[0], FIRST)
  })

  it('scopes a `before`-limited read to the conversation', async () => {
    await seedChats()

    // A limit the conversation cannot fill: only 10 rows sit at or before the
    // cutoff, so the walk never satisfies `results.length < limit` and — with an
    // unscoped upperBound — keeps descending through the 400 earlier-sorting rows.
    ranges = []
    const head = await messageCache.getMessages('chat', LAST, {
      before: new Date(BASE + 10 * 60_000),
      limit: 51,
    })

    expect(head).toHaveLength(10)
    expect(head.every((m) => m.conversationId === LAST)).toBe(true)
    expectScopedTo(ranges[0], LAST)
  })

  it('scopes room reads the same way (room_timestamp is compound too)', async () => {
    await seedRooms()

    ranges = []
    const tail = await messageCache.getMessages('room', FIRST, {
      after: new Date(BASE + ANCHOR * 60_000),
    })
    expect(tail).toHaveLength(PER - ANCHOR - 1)
    expect(tail.every((m) => m.roomJid === FIRST)).toBe(true)
    expectScopedTo(ranges[0], FIRST)

    ranges = []
    const head = await messageCache.getMessages('room', LAST, {
      before: new Date(BASE + 10 * 60_000),
      limit: 51,
    })
    expect(head).toHaveLength(10)
    expect(head.every((m) => m.roomJid === LAST)).toBe(true)
    expectScopedTo(ranges[0], LAST)
  })

  it('leaves the already-scoped read shapes alone', async () => {
    await seedChats()

    ranges = []
    const bulk = vi.spyOn(IDBIndex.prototype, 'getAll')
    try {
      await messageCache.getMessages('chat', FIRST, { limit: 100, latest: true })
      const options = bulk.mock.calls[0]?.[0] as { query?: IDBKeyRange } | undefined
      expectScopedTo(options?.query, FIRST)
    } finally {
      bulk.mockRestore()
    }

    await messageCache.getMessages('chat', FIRST, { limit: 100, latest: true, filter: () => true })
    expectScopedTo(ranges[0], FIRST)

    ranges = []
    await messageCache.getMessages('chat', FIRST, {
      after: new Date(BASE),
      before: new Date(BASE + 10 * 60_000),
    })
    expectScopedTo(ranges[0], FIRST)
  })
})

/**
 * The v5 chat-store canonicalization, on the rows a user already has.
 *
 * The upgrade rewrites the whole 1:1 archive under a new primary key, and a badly
 * scoped pass would merge or drop real messages with no way back once it has run
 * on a device. These cover both shapes it can start from — a v3 database, whose
 * ROOM store is still legacy too, and a v4 one, whose room store is already
 * canonical — and assert on the rows, not on the fact that it completed.
 */
describe('v5 migration — chat-store canonicalization', () => {
  const JID = 'me@example.com'
  const dbName = `fluux-message-cache:${JID}`
  const ALICE = 'alice@example.com'
  const BOB = 'bob@example.com'
  const ROOM = 'r@c'

  const CHAT_INDEXES = [
    ['conversationId', 'conversationId'],
    ['stanzaId', 'stanzaId'],
    ['timestamp', 'timestamp'],
    ['conv_timestamp', ['conversationId', 'timestamp']],
    ['encryptedPayload', 'encryptedPayload'],
  ] as const

  /** A legacy chat row: keyPath 'id', no cacheKey/identityKeys/ids. */
  function legacyChat(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: 'chat', id: 'c1', conversationId: ALICE, from: ALICE,
      body: 'hello', timestamp: 1000, isOutgoing: false, ...over,
    }
  }

  async function seedV3(chat: Array<Record<string, unknown>>, room: Array<Record<string, unknown>> = []) {
    const db = await openDB(dbName, 3, {
      upgrade(d) {
        const s = d.createObjectStore('messages', { keyPath: 'id' })
        for (const [n, kp] of CHAT_INDEXES) s.createIndex(n, kp as never)
        const r = d.createObjectStore('room-messages', { keyPath: 'cacheKey' })
        for (const [n, kp] of [['roomJid','roomJid'],['stanzaId','stanzaId'],['timestamp','timestamp'],['room_timestamp',['roomJid','timestamp']],['id','id']] as const) r.createIndex(n, kp as never)
      },
    })
    const tx = db.transaction(['messages', 'room-messages'], 'readwrite')
    for (const row of chat) await tx.objectStore('messages').put(row as never)
    for (const row of room) await tx.objectStore('room-messages').put(row as never)
    await tx.done; db.close()
  }

  async function seedV4(chat: Array<Record<string, unknown>>, room: Array<Record<string, unknown>> = []) {
    const db = await openDB(dbName, 4, {
      upgrade(d) {
        const s = d.createObjectStore('messages', { keyPath: 'id' })
        for (const [n, kp] of CHAT_INDEXES) s.createIndex(n, kp as never)
        const r = d.createObjectStore('room-messages-canonical', { keyPath: 'cacheKey' })
        r.createIndex('roomJid', 'roomJid')
        r.createIndex('identityKeys', 'identityKeys', { multiEntry: true })
        r.createIndex('ids', 'ids', { multiEntry: true })
        r.createIndex('timestamp', 'timestamp')
        r.createIndex('room_timestamp', ['roomJid', 'timestamp'] as never)
        r.createIndex('room_ts_from_id', ['roomJid', 'timestamp', 'from', 'id'] as never)
      },
    })
    const tx = db.transaction(['messages', 'room-messages-canonical'], 'readwrite')
    for (const row of chat) await tx.objectStore('messages').put(row as never)
    for (const row of room) await tx.objectStore('room-messages-canonical').put(row as never)
    await tx.done; db.close()
  }

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    messageCache._resetDBForTesting()
    _resetStorageScopeForTesting()
    _clearRetractedIdentitiesForTesting()
    setStorageScopeJid(JID)
  })

  it('carries every distinct row across, from a v4 database', async () => {
    await seedV4([
      legacyChat({ id: 'c1', stanzaId: 'S1', body: 'first', timestamp: 1000 }),
      legacyChat({ id: 'c2', stanzaId: 'S2', body: 'second', timestamp: 2000 }),
      legacyChat({ id: 'c3', body: 'no archive id', timestamp: 3000 }),
      legacyChat({ id: 'c4', conversationId: BOB, from: BOB, body: 'other peer', timestamp: 4000 }),
    ])

    const alice = await messageCache.getMessages('chat', ALICE, {})
    const bob = await messageCache.getMessages('chat', BOB, {})
    expect(alice.map((m) => m.body).sort()).toEqual(['first', 'no archive id', 'second'])
    expect(bob.map((m) => m.body)).toEqual(['other peer'])
    // Every row stays addressable by the client id it was stored under.
    for (const id of ['c1', 'c2', 'c3', 'c4']) {
      expect((await messageCache.getMessage('chat', id === 'c4' ? BOB : ALICE, id))?.id).toBe(id)
    }
    expect(await messageCache.getTotalMessageCount('chat')).toBe(4)
  })

  it('drains BOTH legacy stores in one upgrade, from a v3 database', async () => {
    await seedV3(
      [legacyChat({ id: 'c1', stanzaId: 'S1', body: 'chat survives' })],
      [{ cacheKey: 'k1', type: 'groupchat', id: 'r1', roomJid: ROOM, from: `${ROOM}/alice`, body: 'room survives', timestamp: 1000, isOutgoing: false }]
    )

    expect((await messageCache.getMessages('chat', ALICE, {})).map((m) => m.body)).toEqual(['chat survives'])
    expect((await messageCache.getMessages('room', ROOM, {})).map((m) => m.body)).toEqual(['room survives'])

    const raw = await openDB(dbName)
    expect(raw.version).toBe(13)
    // Both legacy stores are emptied, not merely bypassed.
    expect(await raw.count('messages' as never)).toBe(0)
    expect(await raw.count('room-messages' as never)).toBe(0)
    raw.close()
  })

  it('holds two conversations that share a client id', async () => {
    // Not reachable from a legacy seed: `keyPath: 'id'` meant only ONE of these
    // could be stored at all, which is the wider half of the same defect. Driven
    // through the live write path, where it is reachable.
    await messageCache.saveMessages('chat', [
      { type: 'chat', id: 'shared', stanzaId: undefined, originId: undefined, conversationId: ALICE, from: JID, body: 'to alice', timestamp: new Date(1000), isOutgoing: true },
      { type: 'chat', id: 'shared', stanzaId: undefined, originId: undefined, conversationId: BOB, from: JID, body: 'to bob', timestamp: new Date(2000), isOutgoing: true },
    ])
    expect((await messageCache.getMessages('chat', ALICE, {})).map((m) => m.body)).toEqual(['to alice'])
    expect((await messageCache.getMessages('chat', BOB, {})).map((m) => m.body)).toEqual(['to bob'])
  })

  it('does not merge two senders that share a client id in one conversation', async () => {
    // A 1:1 conversation holds both directions: our own outgoing copy and the
    // peer's. `from` separates them, and it is part of the fallback rung.
    await seedV4([
      legacyChat({ id: 'mine', from: JID, isOutgoing: true, body: 'mine' }),
      legacyChat({ id: 'theirs', from: ALICE, body: 'theirs' }),
    ])
    expect((await messageCache.getMessages('chat', ALICE, {})).map((m) => m.body).sort()).toEqual(['mine', 'theirs'])
  })

  it('collapses copies that agree on an archive id, keeping every id resolvable', async () => {
    await seedV4([
      legacyChat({ id: 'live', stanzaId: 'S', body: 'one message', timestamp: 1000 }),
      legacyChat({ id: 'mam', stanzaId: 'S', body: 'one message', timestamp: 2000 }),
      legacyChat({ id: 'echo', originId: 'O', body: 'another', timestamp: 3000 }),
      legacyChat({ id: 'archived', originId: 'O', body: 'another', timestamp: 4000 }),
    ])
    const rows = await messageCache.getMessages('chat', ALICE, {})
    expect(rows).toHaveLength(2)
    for (const id of ['live', 'mam', 'echo', 'archived']) {
      expect(await messageCache.getMessage('chat', ALICE, id)).not.toBeNull()
    }
    expect(await messageCache.getMessageByStanzaId('chat', ALICE, 'S')).not.toBeNull()
  })

  it('keeps two messages apart when their archive ids disagree', async () => {
    // The defect this keying closes, as it survives IN the cache: a client that
    // restarted and re-issued a client id. Under keyPath 'id' only one of these
    // could ever have been stored; seeded here as the archive delivers them.
    await seedV4([
      legacyChat({ id: 'reused', stanzaId: 'S1', body: 'first', timestamp: 1000, isRetracted: true, retractedAt: 1500 }),
      legacyChat({ id: 'reused-later', stanzaId: 'S2', body: 'second', timestamp: 9000 }),
    ])
    const rows = (await messageCache.getMessages('chat', ALICE, {})).slice().sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
    expect(rows).toHaveLength(2)
    expect(rows[1].body).toBe('second')
    expect(rows[1].isRetracted).toBeFalsy()
  })

  it('does not downgrade a decrypted body during migration', async () => {
    await seedV4([
      legacyChat({ id: 'cipher', stanzaId: 'S9', body: '', unsupportedEncryption: { kind: 'x' }, timestamp: 1000 }),
      legacyChat({ id: 'clear', stanzaId: 'S9', body: 'decrypted', timestamp: 1000 }),
    ])
    const rows = await messageCache.getMessages('chat', ALICE, {})
    expect(rows).toHaveLength(1)
    expect(rows[0].body).toBe('decrypted')
  })

  it('preserves a tombstone and never resurrects a retracted body', async () => {
    await seedV4([
      legacyChat({ id: 'gone', stanzaId: 'S3', body: '', isRetracted: true, retractedAt: 500, timestamp: 1000 }),
      legacyChat({ id: 'gone-mam', stanzaId: 'S3', body: 'the original text', timestamp: 1000 }),
    ])
    const rows = await messageCache.getMessages('chat', ALICE, {})
    expect(rows).toHaveLength(1)
    expect(rows[0].isRetracted).toBe(true)
    expect(rows[0].body).toBe('')
    expect(JSON.stringify(rows)).not.toContain('the original text')
  })

  it('aborts the whole upgrade if the migration throws — nothing is lost', async () => {
    await seedV4(
      [legacyChat({ id: 'c1', stanzaId: 'S1', body: 'still here' })],
      [{ cacheKey: 'k1', identityKeys: ['x'], ids: ['r1'], type: 'groupchat', id: 'r1', roomJid: ROOM, from: `${ROOM}/a`, body: 'room row', timestamp: 1000, isOutgoing: false }]
    )
    messageCache._setMigrationFaultForTesting(true)
    await expect(messageCache.getMessages('chat', ALICE, {})).resolves.toEqual([])

    messageCache._setMigrationFaultForTesting(false)
    messageCache._resetDBForTesting()
    const raw = await openDB(dbName)
    expect(raw.version).toBe(4)
    expect(raw.objectStoreNames.contains('messages-canonical' as never)).toBe(false)
    expect(await raw.get('messages' as never, 'c1')).toBeTruthy()
    expect(await raw.get('room-messages-canonical' as never, 'k1')).toBeTruthy()
    raw.close()

    // And the retry after the fault clears completes normally.
    messageCache._resetDBForTesting()
    expect((await messageCache.getMessages('chat', ALICE, {})).map((m) => m.body)).toEqual(['still here'])
  })
})
