/**
 * A reaction or retraction on a room message someone selected, driven through the whole SDK path:
 * Chat module → wire stanza, SDK event → store binding → room store → cache.
 *
 * A client ID carries no uniqueness guarantee (docs/MESSAGE_IDENTIFIERS.md): another occupant, a
 * restarted client or a whisper can share it with the selected row. The action must reach the row
 * that was chosen, keep a whisper's private audience, and be refused when the reference it would
 * send also names another message.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { localStorageMock } from '../core/sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
})

import { XMPPClient, bindStoresForTesting } from '../core/XMPPClient'
import { createMockElement, createMockXmppClient, type MockXmppClient } from '../core/test-utils'
import { createDefaultStoreBindings } from '../core/defaultStoreBindings'
import { AmbiguousMessageTargetError, WhisperCounterpartGoneError } from '../core/errors'
import type { RoomMessage } from '../core/types'
import { chatStore } from './chatStore'
import { connectionStore } from './connectionStore'
import { rosterStore } from './rosterStore'
import { roomStore } from './roomStore'
import { createRoom, roomWindow, seedRoomWindow } from './roomStore.testHelpers'
import * as messageCache from '../utils/messageCache'
import * as searchIndex from '../utils/searchIndex'
import { _clearRetractedIdentitiesForTesting } from '../utils/retractedIdentities'
import { _resetStorageScopeForTesting, setStorageScopeJid } from '../utils/storageScope'

let mockXmppClientInstance: MockXmppClient

vi.mock('@xmpp/client', () => ({
  client: vi.fn(() => mockXmppClientInstance),
  xml: vi.fn((name: string, attrs?: Record<string, string>, ...children: unknown[]) => ({
    name,
    attrs: attrs || {},
    children,
    toString: () => `<${name}/>`,
  })),
}))

vi.mock('@xmpp/debug', () => ({ default: vi.fn() }))

import { client as xmppClientFactory } from '@xmpp/client'

const ME = 'me@example.com'
const ROOM = 'team@conference.example.com'
const SHARED_ID = 'client-7'

type SentElement = { name: string; attrs: Record<string, string>; children: SentElement[] }
type IncomingChild = { name: string; attrs: Record<string, string>; text?: string; children: IncomingChild[] }

function row(fields: Partial<RoomMessage> & Pick<RoomMessage, 'from' | 'body'>): RoomMessage {
  const nick = fields.from.slice(ROOM.length + 1)
  return {
    type: 'groupchat', roomJid: ROOM, nick, id: SHARED_ID, timestamp: new Date(Date.UTC(2026, 8, 24, 12)),
    stanzaId: undefined, originId: undefined, occupantId: undefined, isOutgoing: nick === 'me', ...fields,
  }
}

const mine = (fields: Partial<RoomMessage> & Pick<RoomMessage, 'body'>) => row({ from: `${ROOM}/me`, ...fields })

/** Let the stores' fire-and-forget durable writes settle; fake-indexeddb completes each on a macrotask. */
async function settle(): Promise<void> {
  for (let i = 0; i < 60; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('a room action on a selected message', () => {
  let xmppClient: XMPPClient
  let bindings: ReturnType<typeof createDefaultStoreBindings>

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory()
    localStorageMock.clear()
    _resetStorageScopeForTesting()
    messageCache._resetDBForTesting()
    searchIndex._resetDBForTesting()
    _clearRetractedIdentitiesForTesting()
    chatStore.getState().reset()
    connectionStore.getState().reset()
    rosterStore.getState().reset()
    roomStore.getState().reset()
    mockXmppClientInstance = createMockXmppClient()
    vi.mocked(xmppClientFactory).mockReturnValue(mockXmppClientInstance as never)
    xmppClient = new XMPPClient({ debug: false })
    bindings = createDefaultStoreBindings()
    bindStoresForTesting(xmppClient, bindings)

    const connected = xmppClient.connect({ jid: ME, password: 'secret', server: 'example.com', skipDiscovery: true })
    mockXmppClientInstance._emit('online')
    await connected
    setStorageScopeJid(ME)
    await searchIndex.initSearchIndex(ME)

    roomStore.getState().addRoom(createRoom(ROOM, {
      nickname: 'me',
      joined: true,
      occupants: new Map([['bob', { nick: 'bob', affiliation: 'member', role: 'participant' }]]),
    }))
    roomStore.getState().setActiveRoom(ROOM)
    await settle()
    mockXmppClientInstance.send.mockClear()
  })

  afterEach(async () => {
    xmppClient.destroy()
    await searchIndex.closeSearchIndex()
    roomStore.getState().reset()
    vi.clearAllMocks()
  })

  async function hold(resident: RoomMessage[], saved: RoomMessage[] = resident): Promise<void> {
    await messageCache.saveMessages('room', saved)
    seedRoomWindow(ROOM, resident)
    await settle()
  }

  function sent(child: string): SentElement[] {
    return mockXmppClientInstance.send.mock.calls
      .map(([stanza]) => stanza as SentElement)
      .filter(stanza => stanza.name === 'message' && stanza.children.some(element => element?.name === child))
  }

  const reference = (stanza: SentElement, child: string) => stanza.children.find(element => element?.name === child)?.attrs.id
  const byBody = (messages: readonly RoomMessage[], body: string) => messages.find(message => message.body === body)
  const byNick = (messages: readonly RoomMessage[], nick: string) => messages.find(message => message.from === `${ROOM}/${nick}`)
  const saved = async () => messageCache.getMessages('room', ROOM)

  /** The sent element as a received one: the mocked `xml` keeps text as string children. */
  function incoming(element: SentElement): IncomingChild {
    const parts = [element.children ?? []].flat(2) as Array<SentElement | string | null | undefined | false>
    const text = parts.filter((part): part is string => typeof part === 'string').join('')
    return {
      name: element.name, attrs: element.attrs, ...(text && { text }),
      children: parts.filter((part): part is SentElement => !!part && typeof part === 'object').map(incoming),
    }
  }

  /**
   * Become another occupant's client, holding its own rows (`resident` of them in the window), and
   * receive what this one sent, as the room (or, for a whisper, the occupant) delivers it: from my
   * room JID.
   */
  async function receiveAs(nick: string, rows: RoomMessage[], stanza: SentElement, resident = rows): Promise<void> {
    roomStore.getState().reset()
    await messageCache.clearAllMessages()
    _clearRetractedIdentitiesForTesting()
    roomStore.getState().addRoom(createRoom(ROOM, {
      nickname: nick,
      joined: true,
      occupants: new Map([['me', { nick: 'me', affiliation: 'member', role: 'participant' }]]),
    }))
    roomStore.getState().setActiveRoom(ROOM)
    await hold(resident, rows)
    deliver(stanza)
    await settle()
  }

  function deliver(stanza: SentElement): void {
    mockXmppClientInstance._emit('stanza', createMockElement('message', { ...stanza.attrs, from: `${ROOM}/me`, to: ME }, incoming(stanza).children))
  }

  /** Apply `change` to the room while the send waits on the saved rows. */
  function duringLookup(change: () => void): void {
    const room = bindings.room
    const read = room.getReferenceCandidates!
    room.getReferenceCandidates = async (roomJid, reference) => {
      const rows = await read(roomJid, reference)
      change()
      return rows
    }
  }

  it('retracts my own row, not another occupant\'s row with the same client ID, here and where it is received', async () => {
    const carol = row({ from: `${ROOM}/carol`, body: 'carol wrote this', stanzaId: 'archive-carol' })
    const selected = mine({ body: 'I wrote this', originId: SHARED_ID, stanzaId: 'archive-mine' })
    await hold([carol, selected])

    await xmppClient.messages.sendRetraction(ROOM, selected)
    await settle()

    const retractions = sent('retract')
    expect(retractions).toHaveLength(1)
    expect(retractions[0].attrs).toMatchObject({ to: ROOM, type: 'groupchat' })
    expect(reference(retractions[0], 'retract')).toBe('archive-mine')
    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(byNick(messages, 'me')?.isRetracted).toBe(true)
      expect(byNick(messages, 'carol')).toMatchObject({ body: 'carol wrote this' })
      expect(byNick(messages, 'carol')?.isRetracted).toBeFalsy()
    }

    // Bob's client lists Carol's row first.
    await receiveAs('bob', [carol, { ...selected, isOutgoing: false }], retractions[0])

    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(byNick(messages, 'me')?.isRetracted).toBe(true)
      expect(byNick(messages, 'carol')).toMatchObject({ body: 'carol wrote this' })
      expect(byNick(messages, 'carol')?.isRetracted).toBeFalsy()
    }
  })

  it('keeps a reaction on a whisper private when a public row shares its client ID, here and where it is received', async () => {
    const publicRow = row({ from: `${ROOM}/carol`, body: 'said to everyone', stanzaId: 'archive-carol' })
    const whisper = row({ from: `${ROOM}/bob`, body: 'said to me alone', originId: 'origin-whisper', isPrivate: true, whisperWith: 'bob' })
    await hold([publicRow, whisper])

    await xmppClient.messages.sendReaction(ROOM, whisper, ['👍'])
    await settle()

    const reactions = sent('reactions')
    expect(reactions).toHaveLength(1)
    expect(reactions[0].attrs).toMatchObject({ to: `${ROOM}/bob`, type: 'chat' })
    expect(reference(reactions[0], 'reactions')).toBe('origin-whisper')
    expect(byBody(roomWindow(ROOM), 'said to me alone')?.reactions).toEqual({ '👍': ['me'] })
    expect(byBody(roomWindow(ROOM), 'said to everyone')?.reactions).toBeUndefined()

    await receiveAs('bob', [publicRow, { ...whisper, isOutgoing: true, whisperWith: 'me' }], reactions[0])

    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(byBody(messages, 'said to me alone')?.reactions).toEqual({ '👍': ['me'] })
      expect(byBody(messages, 'said to everyone')?.reactions).toBeUndefined()
    }
  })

  it('retracts a whisper of mine only where it was whispered, not a room message its reference names', async () => {
    const whisper = mine({ body: 'whispered to bob', originId: 'origin-mine', isPrivate: true, whisperWith: 'bob' })
    await hold([whisper])

    await xmppClient.messages.sendRetraction(ROOM, whisper)
    await settle()

    const retractions = sent('retract')
    expect(retractions).toHaveLength(1)
    expect(retractions[0].attrs).toMatchObject({ to: `${ROOM}/bob`, type: 'chat' })
    expect(reference(retractions[0], 'retract')).toBe('origin-mine')
    expect(roomWindow(ROOM).find(message => message.isPrivate)?.isRetracted).toBe(true)

    // Bob's client also holds a room message of mine whose client ID is the whisper's reference.
    const roomMessage = mine({ body: 'said to the room', id: 'origin-mine', stanzaId: 'archive-room', isOutgoing: false })
    await receiveAs('bob', [roomMessage, { ...whisper, isOutgoing: false, whisperWith: 'me' }], retractions[0])

    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(messages.find(message => message.isPrivate)?.isRetracted).toBe(true)
      expect(messages.find(message => !message.isPrivate)).toMatchObject({ body: 'said to the room' })
      expect(messages.find(message => !message.isPrivate)?.isRetracted).toBeFalsy()
    }
  })

  it.each(['reaction', 'retraction'] as const)('does not whisper a %s to whoever took the recipient\'s place while the saved rows were read', async action => {
    roomStore.getState().addOccupant(ROOM, { nick: 'bob', affiliation: 'member', role: 'participant', occupantId: 'occ-bob' })
    const privately = { isPrivate: true, whisperWith: 'bob', whisperWithOccupantId: 'occ-bob', originId: 'origin-whisper' } as const
    const whisper = action === 'reaction'
      ? row({ from: `${ROOM}/bob`, occupantId: 'occ-bob', body: 'whispered with bob', ...privately })
      : mine({ body: 'whispered with bob', ...privately })
    await hold([whisper])
    duringLookup(() => {
      roomStore.getState().removeOccupant(ROOM, 'bob')
      roomStore.getState().addOccupant(ROOM, { nick: 'bob', affiliation: 'member', role: 'participant', occupantId: 'occ-other' })
    })

    const send = action === 'reaction' ? xmppClient.messages.sendReaction(ROOM, whisper, ['👍']) : xmppClient.messages.sendRetraction(ROOM, whisper)
    await expect(send).rejects.toBeInstanceOf(WhisperCounterpartGoneError)
    await settle()

    expect(sent('reactions')).toHaveLength(0)
    expect(sent('retract')).toHaveLength(0)
    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(byBody(messages, 'whispered with bob')?.reactions).toBeUndefined()
      expect(byBody(messages, 'whispered with bob')?.isRetracted).toBeFalsy()
    }
  })

  it('keeps a reaction on a whisper that leaves the window during the send off the room message that shares its client ID', async () => {
    const publicRow = row({ from: `${ROOM}/bob`, id: 'public-1', originId: SHARED_ID, body: 'said to everyone', stanzaId: 'archive-bob' })
    const whisper = row({ from: `${ROOM}/bob`, body: 'said to me alone', originId: 'origin-whisper', isPrivate: true, whisperWith: 'bob' })
    await hold([publicRow, whisper])
    duringLookup(() => seedRoomWindow(ROOM, [publicRow]))

    await xmppClient.messages.sendReaction(ROOM, whisper, ['👍'])
    await settle()

    expect(sent('reactions')).toHaveLength(1)
    expect(byBody(await saved(), 'said to me alone')?.reactions).toEqual({ '👍': ['me'] })
    for (const messages of [roomWindow(ROOM), await saved()]) expect(byBody(messages, 'said to everyone')?.reactions).toBeUndefined()
  })

  it('retracts where it is saved a whisper of mine that leaves the window during the send, and nothing else', async () => {
    const roomMessage = mine({ id: 'public-mine', originId: SHARED_ID, body: 'said to the room', stanzaId: 'archive-mine' })
    const whisper = mine({ body: 'whispered to bob', originId: 'origin-mine', isPrivate: true, whisperWith: 'bob' })
    await hold([roomMessage, whisper])
    duringLookup(() => seedRoomWindow(ROOM, [roomMessage]))

    await xmppClient.messages.sendRetraction(ROOM, whisper)
    await settle()

    expect(sent('retract')).toHaveLength(1)
    const rows = await saved()
    expect(rows.find(message => message.isPrivate)?.isRetracted).toBe(true)
    for (const messages of [roomWindow(ROOM), rows]) {
      expect(byBody(messages, 'said to the room')?.isRetracted).toBeFalsy()
    }
  })

  it.each(['reaction', 'retraction'] as const)('keeps a %s on a selected row that left the window, not a resident row with its client ID', async action => {
    const sibling = mine({ body: 'my other message' })
    const selected = mine({ body: 'my selected message', stanzaId: 'archive-selected' })
    await hold([sibling], [selected])

    if (action === 'reaction') await xmppClient.messages.sendReaction(ROOM, selected, ['👍'])
    else await xmppClient.messages.sendRetraction(ROOM, selected)
    await settle()

    const stanzas = sent(action === 'reaction' ? 'reactions' : 'retract')
    expect(stanzas).toHaveLength(1)
    expect(reference(stanzas[0], action === 'reaction' ? 'reactions' : 'retract')).toBe('archive-selected')
    expect(byBody(roomWindow(ROOM), 'my other message')?.reactions).toBeUndefined()
    expect(byBody(roomWindow(ROOM), 'my other message')?.isRetracted).toBeFalsy()
    const stored = (await saved()).find(message => message.stanzaId === 'archive-selected')
    if (action === 'reaction') expect(stored?.reactions).toEqual({ '👍': ['me'] })
    else expect(stored?.isRetracted).toBe(true)
  })

  it('keeps my reaction on the row its archive ID names when the room echoes it and another row has that ID as client ID', async () => {
    const selected = row({ from: `${ROOM}/bob`, id: 'bob-1', body: 'bob wrote this', stanzaId: 'archive-7' })
    const other = row({ from: `${ROOM}/carol`, id: 'archive-7', body: 'carol wrote this' })
    await hold([other, selected])

    await xmppClient.messages.sendReaction(ROOM, selected, ['👍'])
    await settle()
    const [reaction] = sent('reactions')
    expect(reference(reaction, 'reactions')).toBe('archive-7')
    mockXmppClientInstance._emit('stanza', createMockElement('message', { ...reaction.attrs, from: `${ROOM}/me`, to: ME }, incoming(reaction).children))
    await settle()

    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(byBody(messages, 'bob wrote this')?.reactions).toEqual({ '👍': ['me'] })
      expect(byBody(messages, 'carol wrote this')?.reactions).toBeUndefined()
    }
  })

  /** A refused action sends nothing and changes no row, resident or saved. */
  async function expectRefused(
    action: Promise<unknown>,
    reason: AmbiguousMessageTargetError['reason'],
    rows: { resident: string[]; saved: string[] },
  ): Promise<void> {
    await expect(action).rejects.toMatchObject({ name: 'AmbiguousMessageTargetError', reason })
    await settle()
    expect(sent('retract')).toHaveLength(0)
    expect(sent('reactions')).toHaveLength(0)
    const kept = await saved()
    for (const [messages, bodies] of [[roomWindow(ROOM), rows.resident], [kept, rows.saved]] as const) {
      expect(messages).toHaveLength(bodies.length)
      for (const body of bodies) {
        expect(byBody(messages, body), body).toBeDefined()
        expect(byBody(messages, body)?.isRetracted, body).toBeFalsy()
        expect(byBody(messages, body)?.reactions, body).toBeUndefined()
      }
    }
  }

  const act = (action: 'reaction' | 'retraction', target: RoomMessage | string) => action === 'reaction'
    ? xmppClient.messages.sendReaction(ROOM, target, ['👍'])
    : xmppClient.messages.sendRetraction(ROOM, target)

  it.each(['reaction', 'retraction'] as const)('refuses a %s on a row whose client ID another of my messages shares', async action => {
    const earlier = mine({ body: 'my earlier message', stanzaId: 'archive-earlier', originId: 'origin-earlier' })
    const selected = mine({ body: 'my pending message', originId: 'origin-pending' })
    // The cache keeps one row per author and client ID, so only the earlier one is saved.
    await hold([earlier, selected], [earlier])

    await expectRefused(act(action, selected), 'indistinguishable',
      { resident: ['my earlier message', 'my pending message'], saved: ['my earlier message'] })
  })

  it.each(['reaction', 'retraction'] as const)('refuses a %s on one of two rows nothing tells apart', async action => {
    const first = mine({ body: 'first copy' })
    const second = mine({ body: 'second copy' })
    await hold([first, second], [first])

    await expectRefused(act(action, second), 'indistinguishable', { resident: ['first copy', 'second copy'], saved: ['first copy'] })
  })

  it.each(['reaction', 'retraction'] as const)('refuses a %s on a row whose client ID a saved message of mine shares', async action => {
    const earlier = mine({ body: 'my saved message', stanzaId: 'archive-saved', originId: 'origin-saved', timestamp: new Date(Date.UTC(2026, 8, 20)) })
    const selected = mine({ body: 'my pending message', originId: 'origin-pending' })
    await hold([selected], [earlier])

    // A retraction of a room message without its archive ID is refused before the saved rows are read.
    await expectRefused(act(action, selected), action === 'retraction' ? 'unarchived' : 'indistinguishable',
      { resident: ['my pending message'], saved: ['my saved message'] })
  })

  it('refuses, saying why, to retract a room message of mine the room has not given an archive ID', async () => {
    const selected = mine({ body: 'my pending message', originId: 'origin-pending' })
    await hold([selected])

    await expectRefused(act('retraction', selected), 'unarchived', { resident: ['my pending message'], saved: ['my pending message'] })
  })

  it.each([
    ['the archive ID of a saved message of mine', 'archive-9', `${ROOM}/me`, true],
    ['the client ID of a saved message of mine', SHARED_ID, `${ROOM}/me`, false],
    ['the archive ID of another occupant\'s saved message', 'archive-9', `${ROOM}/bob`, false],
  ] as const)('retracts by a bare reference only when it is %s', async (_case, referenceId, from, sends) => {
    await hold([], [row({ from, body: 'a saved message', stanzaId: 'archive-9', timestamp: new Date(Date.UTC(2026, 8, 20)) })])

    if (sends) {
      await act('retraction', referenceId)
      await settle()
      expect(sent('retract').map(stanza => reference(stanza, 'retract'))).toEqual(['archive-9'])
    } else {
      await expectRefused(act('retraction', referenceId), 'unarchived', { resident: [], saved: ['a saved message'] })
    }
  })

  it.each((['reaction', 'retraction'] as const).flatMap(action => (['me', 'carol'] as const)
    .flatMap(author => (['in the window', 'only saved'] as const).map(where => [action, author, where] as const))))(
    'refuses a %s by a bare reference that is my shown message\'s client ID and the archive ID of another message by %s (%s)',
    async (action, author, where) => {
      const shown = mine({ id: 'archive-9', body: 'my shown message', stanzaId: 'archive-shown' })
      const named = row({ from: `${ROOM}/${author}`, id: 'client-named', body: 'the message with that archive ID', stanzaId: 'archive-9', timestamp: new Date(Date.UTC(2026, 8, 20)) })
      await hold(where === 'in the window' ? [named, shown] : [shown], [named, shown])

      await expectRefused(act(action, 'archive-9'), 'indistinguishable', {
        resident: where === 'in the window' ? ['the message with that archive ID', 'my shown message'] : ['my shown message'],
        saved: ['the message with that archive ID', 'my shown message'],
      })
    })

  it('refuses a row whose client ID a saved row of mine still answers to after taking another', async () => {
    const earlier = mine({ id: 'client-0', body: 'my saved message', stanzaId: 'archive-saved', timestamp: new Date(Date.UTC(2026, 8, 20)) })
    await hold([], [{ ...earlier, id: SHARED_ID }])
    await hold([], [earlier])
    expect((await saved()).map(message => message.id)).toEqual(['client-0'])
    const selected = mine({ body: 'my pending message', originId: 'origin-pending' })
    seedRoomWindow(ROOM, [selected])

    await expectRefused(act('reaction', selected), 'indistinguishable', { resident: ['my pending message'], saved: ['my saved message'] })
  })

  it('refuses a reaction whose client ID another occupant\'s saved row still answers to as its origin ID', async () => {
    const bob = row({ from: `${ROOM}/bob`, id: 'bob-1', body: 'bob wrote this', originId: 'a-origin-bob', stanzaId: 'archive-bob', timestamp: new Date(Date.UTC(2026, 8, 20)) })
    await hold([], [bob])
    await hold([], [{ ...bob, originId: SHARED_ID }])
    const selected = mine({ body: 'my pending message' })
    seedRoomWindow(ROOM, [selected])

    await expectRefused(act('reaction', selected), 'indistinguishable', { resident: ['my pending message'], saved: ['bob wrote this'] })
  })

  it('refuses, saying why, when the saved rows cannot be read', async () => {
    const selected = mine({ body: 'my pending message', originId: 'origin-pending' })
    await hold([selected])
    bindings.room.getReferenceCandidates = async () => null

    await expectRefused(act('reaction', selected), 'unchecked', { resident: ['my pending message'], saved: ['my pending message'] })
  })

  const received = (child: string, xmlns: string, children: unknown[] = []): SentElement => ({
    name: 'message', attrs: { type: 'groupchat', to: ROOM, id: `${child}-stanza` },
    children: [{ name: child, attrs: { xmlns, id: SHARED_ID }, children }],
  } as SentElement)
  const receivedRetraction = (privately: boolean): SentElement => {
    const stanza = received('retract', 'urn:xmpp:message-retract:1')
    return privately ? { ...stanza, attrs: { ...stanza.attrs, type: 'chat', to: `${ROOM}/bob` } } : stanza
  }
  // A room retraction by client ID is never applied; a whisper's is, where the saved history shows one message.
  const audiences = [['room messages', false], ['whispers', true]] as const
  const to = (privately: boolean) => (privately ? { isPrivate: true, whisperWith: 'me' } : {}) as Partial<RoomMessage>

  it.each([
    ['its client ID', {}, false],
    ['its origin ID', { id: 'client-other', originId: SHARED_ID }, false],
    ['its archive ID', { id: 'client-other', stanzaId: SHARED_ID }, true],
    ['an edit\'s archive ID', { id: 'client-other', stanzaId: 'archive-first', correctionStanzaIds: [SHARED_ID] }, true],
  ] as const)('applies a received retraction of my only room message only when it names %s', async (_case, fields, applied) => {
    for (const where of ['in the window', 'only saved']) {
      const post = mine({ body: 'my room post', isOutgoing: false, ...fields })
      await receiveAs('bob', [post], received('retract', 'urn:xmpp:message-retract:1'), where === 'in the window' ? [post] : [])

      const shown = (messages: readonly RoomMessage[]) => messages.map(message => message.isRetracted ? 'deleted' : message.body)
      const expected = applied ? 'deleted' : 'my room post'
      expect(shown(roomWindow(ROOM)), where).toEqual(where === 'in the window' ? [expected] : [])
      expect(shown(await saved()), where).toEqual([expected])
      expect(roomStore.getState().pendingRetractions.get(ROOM) ?? [], where).toHaveLength(applied ? 0 : 1)
    }
  })

  it.each([
    ['mine', 'a cache write'], ['mine', 'a later archive page'], ['carol\'s', 'a cache write'], ['carol\'s', 'a later archive page'],
  ] as const)('keeps a message of %s whose origin ID a received room retraction names, and deletes my message with that archive ID arriving in %s', async (author, arrival) => {
    const lookalike = row({ from: `${ROOM}/${author === 'mine' ? 'me' : 'carol'}`, id: 'client-lookalike', originId: SHARED_ID,
      stanzaId: 'archive-lookalike', body: 'the lookalike', isOutgoing: false })
    const target = mine({ id: 'client-target', stanzaId: SHARED_ID, body: 'my deleted message', isOutgoing: false,
      timestamp: new Date(Date.UTC(2026, 8, 24, 11)), isDelayed: true })
    await receiveAs('bob', [lookalike], received('retract', 'urn:xmpp:message-retract:1'))
    expect(byBody(roomWindow(ROOM), 'the lookalike')?.isRetracted).toBeFalsy()

    if (arrival === 'a cache write') await messageCache.saveMessages('room', [target])
    else roomStore.getState().mergeRoomMAMMessages(ROOM, [target], { first: SHARED_ID, last: SHARED_ID, count: 1 }, true, 'backward')
    await settle()

    const shown = (messages: readonly RoomMessage[]) => messages.map(message => [message.id, message.isRetracted ? 'deleted' : message.body])
    expect(shown(await saved())).toEqual(expect.arrayContaining([['client-lookalike', 'the lookalike'], ['client-target', 'deleted']]))
    expect(await saved()).toHaveLength(2)
    expect(shown(roomWindow(ROOM))).toEqual(arrival === 'a cache write'
      ? [['client-lookalike', 'the lookalike']]
      : expect.arrayContaining([['client-lookalike', 'the lookalike'], ['client-target', 'deleted']]))
  })

  it.each(audiences)('retracts neither of two %s of mine a received retraction names by client ID, and keeps it pending', async (_case, privately) => {
    const first = mine({ body: 'my first message', stanzaId: 'archive-first', timestamp: new Date(Date.UTC(2026, 8, 20)), isOutgoing: false, ...to(privately) })
    const second = mine({ body: 'my second message', stanzaId: 'archive-second', isOutgoing: false, ...to(privately) })

    await receiveAs('bob', [first, second], receivedRetraction(privately))

    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(messages.map(message => [message.body, !!message.isRetracted])).toEqual([['my first message', false], ['my second message', false]])
    }
    expect(roomStore.getState().pendingRetractions.get(ROOM)).toEqual([expect.objectContaining({ targetId: SHARED_ID })])

    // The first message leaves the window; the second, read back alone, is still not the one it names.
    seedRoomWindow(ROOM, [])
    await roomStore.getState().loadMessagesFromCache(ROOM, { limit: 1 })
    await settle()
    expect(roomWindow(ROOM).map(message => [message.body, !!message.isRetracted])).toEqual([['my second message', false]])
    expect((await saved()).map(message => [message.body, !!message.isRetracted])).toEqual([['my first message', false], ['my second message', false]])
  })

  it.each(audiences)('retracts neither of two %s of mine a received retraction names by client ID when only one is in the window', async (_case, privately) => {
    const first = mine({ body: 'my first message', stanzaId: 'archive-first', timestamp: new Date(Date.UTC(2026, 8, 20)), isOutgoing: false, ...to(privately) })
    const second = mine({ body: 'my second message', stanzaId: 'archive-second', isOutgoing: false, ...to(privately) })

    await receiveAs('bob', [first, second], receivedRetraction(privately), [second])

    expect(roomWindow(ROOM).map(message => [message.body, !!message.isRetracted])).toEqual([['my second message', false]])
    expect((await saved()).map(message => [message.body, !!message.isRetracted])).toEqual([['my first message', false], ['my second message', false]])
    expect(roomStore.getState().pendingRetractions.get(ROOM)).toEqual([expect.objectContaining({ targetId: SHARED_ID })])
  })

  it('deletes no message saved later by a received retraction whose check of the saved rows failed', async () => {
    vi.spyOn(messageCache, 'getRoomReferenceCandidates').mockResolvedValueOnce(null)
    await receiveAs('bob', [], received('retract', 'urn:xmpp:message-retract:1'))
    expect(roomStore.getState().pendingRetractions.get(ROOM)).toHaveLength(1)

    const first = mine({ body: 'my first message', stanzaId: 'archive-first', timestamp: new Date(Date.UTC(2026, 8, 20)), isOutgoing: false })
    const second = mine({ body: 'my second message', stanzaId: 'archive-second', isOutgoing: false })
    await messageCache.saveMessages('room', [first, second])

    expect((await saved()).map(message => [message.body, !!message.isRetracted])).toEqual([['my first message', false], ['my second message', false]])
  })

  it.each(audiences)('retracts neither of two %s of mine when the other joins the window while a received retraction reads the saved rows', async (_case, privately) => {
    const first = mine({ body: 'my first message', stanzaId: 'archive-first', timestamp: new Date(Date.UTC(2026, 8, 20)), isOutgoing: false, ...to(privately) })
    const second = mine({ body: 'my second message', stanzaId: 'archive-second', isOutgoing: false, ...to(privately) })
    const read = messageCache.getRoomReferenceCandidates
    vi.spyOn(messageCache, 'getRoomReferenceCandidates').mockImplementationOnce(async (...args) => {
      const rows = await read(...args)
      // Resident only, as a message the room asks clients not to store.
      seedRoomWindow(ROOM, [first, second])
      return rows
    })

    await receiveAs('bob', [second], receivedRetraction(privately))

    expect(roomWindow(ROOM).map(message => [message.body, !!message.isRetracted])).toEqual([['my first message', false], ['my second message', false]])
    expect((await saved()).map(message => [message.body, !!message.isRetracted])).toEqual([['my second message', false]])
    expect(roomStore.getState().pendingRetractions.get(ROOM)).toEqual([expect.objectContaining({ targetId: SHARED_ID })])
  })

  it('retracts neither of two messages of mine a received retraction names by client ID while an archive page holding one of them loads', async () => {
    const shown = mine({ body: 'my message on screen', stanzaId: 'archive-shown', isOutgoing: false })
    const paged = mine({ body: 'my message on the loading page', stanzaId: 'archive-paged', timestamp: new Date(Date.UTC(2026, 8, 20)), isOutgoing: false })

    // The check sees only the message on screen, the one message it names.
    await receiveAs('bob', [shown], received('retract', 'urn:xmpp:message-retract:1'), [shown])
    // The page is handed over: its row joins the window and the saved rows.
    await messageCache.saveMessages('room', [paged])
    seedRoomWindow(ROOM, [paged, ...roomWindow(ROOM)])
    await settle()

    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(messages.map(message => [message.body, !!message.isRetracted])).toEqual([['my message on the loading page', false], ['my message on screen', false]])
    }
    expect(roomStore.getState().pendingRetractions.get(ROOM)).toEqual([expect.objectContaining({ targetId: SHARED_ID })])
  })

  it('keeps a whisper whose first delivery arrives, with the origin ID a received whisper retraction names, while the retraction reads the saved rows', async () => {
    const read = messageCache.getRoomReferenceCandidates
    let release = () => {}
    vi.spyOn(messageCache, 'getRoomReferenceCandidates').mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { release = resolve })
      return read(...args)
    })
    roomStore.getState().recordPendingRetraction(ROOM, 'origin-later', `${ROOM}/bob`, undefined, undefined, undefined, true)
    await settle()
    const later = row({ from: `${ROOM}/bob`, id: 'client-later', originId: 'origin-later', body: 'whispered after the retraction',
      isPrivate: true, whisperWith: 'bob', receivedAt: new Date(Date.now() + 1000) })
    roomStore.getState().addMessage(ROOM, later)
    await settle()
    release()
    await settle()

    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(messages.map(message => [message.body, !!message.isRetracted])).toEqual([['whispered after the retraction', false]])
    }
  })

  // A whisper's retraction, which is applied below the archive ID, so the check is what keeps it.
  it('deletes and settles nothing when a pending retraction\'s saved rows come back while another account is active', async () => {
    const post = mine({ body: 'my saved post', isOutgoing: false, isPrivate: true, whisperWith: 'bob' })
    await hold([], [post])
    const read = messageCache.getRoomReferenceCandidates
    let release = () => {}
    vi.spyOn(messageCache, 'getRoomReferenceCandidates').mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { release = resolve })
      return read(...args)
    })
    roomStore.getState().recordPendingRetraction(ROOM, SHARED_ID, `${ROOM}/me`, undefined, undefined, undefined, true)
    await settle()

    const [record] = roomStore.getState().pendingRetractions.get(ROOM)!
    setStorageScopeJid('other@example.com')
    roomStore.getState().switchAccount('other@example.com')
    // The other account waits on the same reference, so only the account check stops the old read.
    roomStore.setState(state => ({ pendingRetractions: new Map(state.pendingRetractions).set(ROOM, [record]) }))
    release()
    await settle()

    expect((await messageCache.getRoomReferenceCandidates(ROOM, SHARED_ID, ME))?.map(({ row }) => !!row.isRetracted)).toEqual([false])
    setStorageScopeJid(ME)
    roomStore.getState().switchAccount(ME)
    expect(roomStore.getState().pendingRetractions.get(ROOM)).toEqual([expect.objectContaining({ targetId: SHARED_ID })])
  })

  it.each(['in the window', 'only saved'] as const)('keeps a whisper of mine as the room preview when a retraction deletes my room message that shares its client ID (%s)', async where => {
    const post = mine({ body: 'my room post', stanzaId: 'archive-post', isOutgoing: false })
    const whisper = mine({ body: 'my whisper to bob', isPrivate: true, whisperWith: 'bob', timestamp: new Date(Date.UTC(2026, 8, 24, 13)) })
    await hold(where === 'in the window' ? [post] : [], [post])
    roomStore.getState().updateLastMessagePreview(ROOM, whisper)

    roomStore.getState().recordPendingRetraction(ROOM, 'archive-post', `${ROOM}/me`)
    await settle()

    expect((await saved()).map(message => [message.id, !!message.isRetracted])).toEqual([[SHARED_ID, true]])
    for (const preview of [roomStore.getState().rooms.get(ROOM)?.lastMessage, roomStore.getState().roomMeta.get(ROOM)?.lastMessage]) {
      expect(preview).toMatchObject({ body: 'my whisper to bob' })
      expect(preview?.isRetracted).toBeFalsy()
    }
  })

  it('retracts where it is saved only the window row a pending retraction names by archive ID, not an older saved row of mine with its client ID', async () => {
    const older = mine({ body: 'my older message', timestamp: new Date(Date.UTC(2026, 8, 20)), isOutgoing: false })
    const archived = mine({ body: 'my archived post', stanzaId: 'archive-7', isOutgoing: false })
    await hold([archived], [older])

    roomStore.getState().recordPendingRetraction(ROOM, 'archive-7', `${ROOM}/me`)
    await settle()

    expect(roomWindow(ROOM).map(message => [message.body, !!message.isRetracted])).toEqual([['my archived post', true]])
    expect((await saved()).map(message => [message.body, !!message.isRetracted])).toEqual([['my older message', false]])
  })

  it.each([
    ['to bob that another origin ID sets apart', 'bob'],
    ['to someone else', 'carol'],
  ] as const)('retracts a selected whisper without an archive ID where it is saved, not a saved whisper of mine %s that still answers to its client ID', async (_case, whisperWith) => {
    const earlier = mine({ body: 'my earlier whisper', originId: 'origin-earlier', isPrivate: true, whisperWith, timestamp: new Date(Date.UTC(2026, 8, 20)) })
    await hold([], [earlier])
    await hold([], [{ ...earlier, id: 'client-0' }])
    const selected = mine({ body: 'whispered to bob', originId: 'origin-bob', isPrivate: true, whisperWith: 'bob' })
    seedRoomWindow(ROOM, [selected])

    await xmppClient.messages.sendRetraction(ROOM, selected)
    await settle()

    expect(sent('retract')).toHaveLength(1)
    expect(roomWindow(ROOM).map(message => [message.body, !!message.isRetracted])).toEqual([['whispered to bob', true]])
    expect((await saved()).map(message => [message.body, message.id, !!message.isRetracted])).toEqual([['my earlier whisper', 'client-0', false]])
  })

  it('applies no received reaction whose client ID names a resident message and another saved one', async () => {
    const carol = row({ from: `${ROOM}/carol`, body: 'carol wrote this', stanzaId: 'archive-carol' })
    const dave = row({ from: `${ROOM}/dave`, body: 'dave wrote this', stanzaId: 'archive-dave', timestamp: new Date(Date.UTC(2026, 8, 20)) })

    await receiveAs('bob', [carol, dave], received('reactions', 'urn:xmpp:reactions:0', [{ name: 'reaction', attrs: {}, children: ['👍'] }]), [carol])

    expect(roomWindow(ROOM).map(message => [message.body, message.reactions])).toEqual([['carol wrote this', undefined]])
    expect((await saved()).map(message => [message.body, message.reactions])).toEqual([['dave wrote this', undefined], ['carol wrote this', undefined]])
  })

  it('applies an occupant\'s reactions in the order they arrive when the first waits on the saved rows', async () => {
    const carol = row({ from: `${ROOM}/carol`, body: 'carol wrote this', stanzaId: 'archive-carol' })
    await hold([carol])
    const shown: unknown[] = []
    const stopWatching = roomStore.subscribe(state => {
      const reactions = byBody(state.messages.get(ROOM) ?? [], 'carol wrote this')?.reactions
      if (reactions !== shown.at(-1)) shown.push(reactions)
    })
    const writes = vi.spyOn(messageCache, 'updateMessageReactions')

    void roomStore.getState().updateReactions(ROOM, SHARED_ID, 'bob', ['👍'])
    void roomStore.getState().updateReactions(ROOM, 'archive-carol', 'bob', [])
    await settle()
    stopWatching()

    expect(shown).toEqual([{ '👍': ['bob'] }, undefined])
    expect(writes.mock.calls.map(([, , target, , emojis]) => [(target as RoomMessage).body, emojis])).toEqual([['carol wrote this', ['👍']], ['carol wrote this', []]])
    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(messages.map(message => [message.body, message.reactions])).toEqual([['carol wrote this', undefined]])
    }
  })

  it('refuses a bare client ID that names two rows', async () => {
    const rows = [
      row({ from: `${ROOM}/carol`, body: 'carol wrote this', stanzaId: 'archive-carol' }),
      mine({ body: 'I wrote this', originId: SHARED_ID }),
    ]
    await hold(rows)

    await expectRefused(act('retraction', SHARED_ID), 'indistinguishable',
      { resident: ['carol wrote this', 'I wrote this'], saved: ['carol wrote this', 'I wrote this'] })
  })

  it.each(['reaction', 'retraction'] as const)('refuses a %s by client ID on a whisper that leaves the window while the saved rows are read', async action => {
    const whisper = mine({ body: 'whispered to bob', originId: SHARED_ID, isPrivate: true, whisperWith: 'bob' })
    await hold([whisper])
    duringLookup(() => seedRoomWindow(ROOM, []))

    await expectRefused(act(action, SHARED_ID), 'unchecked', { resident: [], saved: ['whispered to bob'] })
  })

  it.each([
    ['another person', 'mallory@example.com/laptop', false],
    ['the same person', 'bob@example.com/phone', true],
  ] as const)('whispers a reaction only while the nick still belongs to the same occupant: %s takes it during the read', async (_case, jid, sends) => {
    roomStore.getState().addOccupant(ROOM, { nick: 'bob', affiliation: 'member', role: 'participant', jid: 'bob@example.com/phone' })
    const whisper = row({ from: `${ROOM}/bob`, body: 'whispered with bob', originId: 'origin-whisper', isPrivate: true, whisperWith: 'bob' })
    await hold([whisper])
    duringLookup(() => roomStore.getState().addOccupant(ROOM, { nick: 'bob', affiliation: 'member', role: 'participant', jid }))

    const send = xmppClient.messages.sendReaction(ROOM, whisper, ['👍'])
    if (!sends) {
      await expectRefused(send, 'unchecked', { resident: ['whispered with bob'], saved: ['whispered with bob'] })
      return
    }
    await send
    await settle()
    expect(sent('reactions').map(stanza => stanza.attrs.to)).toEqual([`${ROOM}/bob`])
  })

  it.each(['in the window', 'only saved'] as const)('keeps a whisper reaction on the whisper where a room message there carries its reference as archive ID (%s)', async where => {
    const whisper = row({ from: `${ROOM}/bob`, body: 'said to me alone', originId: 'origin-whisper', isPrivate: true, whisperWith: 'bob' })
    await hold([whisper])
    await xmppClient.messages.sendReaction(ROOM, whisper, ['👍'])
    await settle()
    const [reaction] = sent('reactions')
    expect(reaction.attrs).toMatchObject({ to: `${ROOM}/bob`, type: 'chat' })

    // Only Bob's client holds a room message whose archive ID is the whisper's origin ID.
    const publicRow = row({ from: `${ROOM}/carol`, id: 'carol-1', body: 'said to everyone', stanzaId: 'origin-whisper' })
    const bobRows = [publicRow, { ...whisper, isOutgoing: true, whisperWith: 'me' }]
    await receiveAs('bob', bobRows, reaction, where === 'in the window' ? bobRows : [])

    for (const messages of where === 'in the window' ? [roomWindow(ROOM), await saved()] : [await saved()]) {
      expect(byBody(messages, 'said to me alone')?.reactions).toEqual({ '👍': ['me'] })
      expect(byBody(messages, 'said to everyone')?.reactions).toBeUndefined()
    }
  })

  it('keeps my reaction on an offscreen row its archive ID names when the room echoes it and a resident row has that ID as client ID', async () => {
    const selected = row({ from: `${ROOM}/bob`, id: 'bob-1', body: 'bob wrote this', stanzaId: 'archive-7' })
    const other = row({ from: `${ROOM}/carol`, id: 'archive-7', body: 'carol wrote this' })
    await hold([other], [other, selected])

    await xmppClient.messages.sendReaction(ROOM, selected, ['👍'])
    await settle()
    const [reaction] = sent('reactions')
    expect(reference(reaction, 'reactions')).toBe('archive-7')
    deliver(reaction)
    await settle()

    expect(byBody(await saved(), 'bob wrote this')?.reactions).toEqual({ '👍': ['me'] })
    for (const messages of [roomWindow(ROOM), await saved()]) expect(byBody(messages, 'carol wrote this')?.reactions).toBeUndefined()
  })

  it.each(['in the window', 'only saved'] as const)('refuses to retract my row by a client ID that another occupant\'s message carries as archive ID (%s)', async where => {
    const carol = row({ from: `${ROOM}/carol`, id: 'carol-1', body: 'carol wrote this', stanzaId: SHARED_ID })
    const selected = mine({ body: 'I wrote this' })
    await hold(where === 'in the window' ? [carol, selected] : [selected], [carol, selected])

    await expectRefused(act('retraction', selected), where === 'in the window' ? 'indistinguishable' : 'unarchived', {
      resident: where === 'in the window' ? ['carol wrote this', 'I wrote this'] : ['I wrote this'],
      saved: ['carol wrote this', 'I wrote this'],
    })
  })

  it.each(['in the window', 'only saved'] as const)('keeps a deferred whisper retraction off a room message that carries its reference as archive ID (%s)', async where => {
    const whisper = mine({ id: 'whisper-1', originId: 'shared-ref', body: 'whispered to bob', isPrivate: true, whisperWith: 'bob' })
    await hold([whisper])
    await xmppClient.messages.sendRetraction(ROOM, whisper)
    await settle()
    const [whisperRetraction] = sent('retract')

    const carol = row({ from: `${ROOM}/carol`, id: 'carol-1', body: 'carol wrote this', stanzaId: 'shared-ref' })
    await receiveAs('bob', [carol], whisperRetraction, where === 'in the window' ? [carol] : [])
    roomStore.getState().addMessage(ROOM, { ...whisper, isOutgoing: false, whisperWith: 'me' })
    await settle()

    // Below the whisper's archive ID, the later whisper is left as it is too.
    for (const messages of [roomWindow(ROOM), await saved()]) {
      expect(messages.map(message => [message.body, !!message.isRetracted])).toEqual(expect.arrayContaining([['whispered to bob', false]]))
      expect(byBody(messages, 'carol wrote this')?.isRetracted).toBeFalsy()
    }
    expect(roomStore.getState().pendingRetractions.get(ROOM)).toEqual([expect.objectContaining({ targetId: 'shared-ref', isPrivate: true })])
  })

  it.each(['reaction', 'retraction'] as const)('saves a %s on a selected archive row only to that row, not to a saved row of the same author without its archive ID', async action => {
    const author = action === 'reaction' ? `${ROOM}/bob` : `${ROOM}/me`
    const legacy = row({ from: author, body: 'legacy message' })
    const selected = row({ from: author, body: 'selected message', stanzaId: 'archive-selected' })
    await hold([selected], [legacy])

    await act(action, selected)
    await settle()

    const stored = byBody(await saved(), 'legacy message')
    expect(stored).toBeDefined()
    expect(stored?.isRetracted).toBeFalsy()
    expect(stored?.reactions).toBeUndefined()
    const shown = roomWindow(ROOM).find(message => message.stanzaId === 'archive-selected')!
    if (action === 'reaction') expect(shown.reactions).toEqual({ '👍': ['me'] })
    else expect(shown.isRetracted).toBe(true)
  })

  it.each(['reaction', 'retraction'] as const)('saves a %s on an offscreen selected row that is saved under another client ID', async action => {
    const author = action === 'reaction' ? `${ROOM}/bob` : `${ROOM}/me`
    const stored = row({ from: author, id: 'client-0', body: 'selected message', stanzaId: 'archive-selected' })
    await hold([], [stored])

    await act(action, { ...stored, id: 'client-9' })
    await settle()

    const row0 = (await saved()).find(message => message.stanzaId === 'archive-selected')
    if (action === 'reaction') expect(row0?.reactions).toEqual({ '👍': ['me'] })
    else expect(row0?.isRetracted).toBe(true)
  })
})
