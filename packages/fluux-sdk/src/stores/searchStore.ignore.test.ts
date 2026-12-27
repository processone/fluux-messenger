/**
 * Cross-room search hides people ignored in a room, as the room view does
 * (docs/ROADMAP_2026.md, Polish: filter muted users from search results).
 *
 * The muted occupant is ignored the way the members panel records it: by the
 * XEP-0421 occupant id the room stamps, with the real JID beside it. Older
 * history carries no occupant id, so it matches through the room's nick-to-JID
 * cache that occupant presence fills.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import type { RoomMessage } from '../core/types'
import type { XMPPClient } from '../core/XMPPClient'
import { setStorageScopeJid } from '../utils/storageScope'
import * as cache from '../utils/messageCache'
import * as index from '../utils/searchIndex'
import { connectionStore } from './connectionStore'
import { ignoreStore } from './ignoreStore'
import { roomStore } from './roomStore'
import { createRoom } from './roomStore.testHelpers'
import { searchStore, setSearchClient } from './searchStore'

const scope = 'me@example.test'
const room = 'team@conference.example.test'
const emmaOccupantId = 'kH8vS3hf2lQ0aZ'
const emmaJid = 'emma@example.test'
const muteEmma = () => ignoreStore.getState().addIgnored(room, { identifier: emmaOccupantId, displayName: 'Emma', jid: emmaJid })

function message(id: string, nick: string, body: string, minute: number, extra: Partial<RoomMessage> = {}): RoomMessage {
  return {
    type: 'groupchat', id, stanzaId: `archive-${id}`, originId: id, roomJid: room, from: `${room}/${nick}`, nick,
    occupantId: undefined, body, timestamp: new Date(Date.UTC(2026, 11, 21, 9, minute)), isOutgoing: false, ...extra,
  }
}

const emmaLive = message('emma-live', 'Emma', 'Standup moves to 3pm today', 10, { occupantId: emmaOccupantId })
const emmaHistory = message('emma-history', 'Emma', 'Standup notes are in the shared doc', 2)
const oliviaReply = message('olivia-reply', 'Olivia', 'Fine by me for standup', 12, {
  occupantId: 'Pq7rT2mXw9LcBe',
  replyTo: { id: emmaLive.stanzaId!, to: `${room}/Emma`, fallbackBody: emmaLive.body },
})
const oliviaPlain = message('olivia-plain', 'Olivia', 'I missed the standup yesterday', 14, { occupantId: 'Pq7rT2mXw9LcBe' })

function waitForState(predicate: () => boolean): Promise<void> {
  if (predicate()) return Promise.resolve()
  return new Promise(resolve => {
    const unsubscribe = searchStore.subscribe(() => {
      if (predicate()) { unsubscribe(); resolve() }
    })
  })
}

const shownBodies = () => {
  const { results, mamResults } = searchStore.getState()
  return [...results, ...mamResults].map(result => result.body).sort()
}

async function keep(messages: RoomMessage[]) {
  await cache.saveMessages('room', messages)
  await index.indexMessages(messages, {}, scope)
}

async function search(query: string) {
  searchStore.getState().search(query)
  await vi.advanceTimersByTimeAsync(300)
  await waitForState(() => !searchStore.getState().isSearching)
}

describe('search with an occupant ignored in the room', () => {
  let writes: Promise<void>[]
  beforeEach(() => {
    writes = []
    const write = index.indexMessages
    vi.spyOn(index, 'indexMessages').mockImplementation((...args) => {
      const pending = write(...args)
      writes.push(pending)
      return pending
    })
    globalThis.indexedDB = new IDBFactory()
    index._resetDBForTesting()
    cache._resetDBForTesting()
    setStorageScopeJid(scope)
    ignoreStore.getState().reset()
    roomStore.getState().reset()
    roomStore.getState().addRoom(createRoom(room, { name: 'Team', joined: true }))
    roomStore.getState().addOccupant(room, { nick: 'Emma', jid: `${emmaJid}/phone`, occupantId: emmaOccupantId, affiliation: 'member', role: 'participant' })
    roomStore.getState().addOccupant(room, { nick: 'Olivia', jid: 'olivia@example.test/laptop', occupantId: 'Pq7rT2mXw9LcBe', affiliation: 'member', role: 'participant' })
    searchStore.getState().clearSearch()
    searchStore.getState().setSearchScope(null)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(async () => {
    searchStore.getState().clearSearch()
    setSearchClient(null)
    ignoreStore.getState().reset()
    for (const pending of writes) await pending
    await index.closeSearchIndex()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('leaves out their messages, older history and replies quoting them from local results', async () => {
    await keep([emmaHistory, emmaLive, oliviaReply, oliviaPlain])
    muteEmma()

    await search('standup')

    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('shows the nearest visible neighbors as context lines, skipping theirs', async () => {
    const before = message('olivia-before', 'Olivia', 'Morning all', 1)
    const emmaBefore = message('emma-before', 'Emma', 'Good morning', 3)
    const match = message('james-match', 'James', 'Who is taking standup notes?', 5)
    const emmaAfter = message('emma-after', 'Emma', 'Me', 6)
    const after = message('olivia-after', 'Olivia', 'Thanks Emma', 7)
    await keep([before, emmaBefore, match, emmaAfter, after])
    muteEmma()

    await search('notes')
    await vi.waitFor(() => expect(searchStore.getState().resultContext.size).toBe(1))

    const [context] = searchStore.getState().resultContext.values()
    expect(context.before.map(line => line.body)).toEqual([before.body])
    expect(context.after.map(line => line.body)).toEqual([after.body])
  })

  it('leaves out their room archive results', async () => {
    const archived = [emmaLive, oliviaPlain].map(row => ({ ...row, isDelayed: true }))
    const searchRoomMessages = vi.fn().mockResolvedValue({ messages: archived, complete: true, page: {} })
    setSearchClient({ messages: { searchRoomMessages } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    muteEmma()
    searchStore.setState({ query: 'standup', searchScope: room })

    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(searchRoomMessages).toHaveBeenCalledTimes(1)
    expect(searchStore.getState().mamResults.map(result => result.body)).toEqual([oliviaPlain.body])
  })

  it('updates results kept on screen when they are muted and unmuted', async () => {
    const emmaArchiveOnly = { ...message('emma-archive', 'Emma', 'Standup is cancelled on Friday', 0), isDelayed: true }
    await keep([emmaLive, oliviaPlain])
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [emmaArchiveOnly], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.getState().setSearchScope(room)
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    for (const pending of writes) await pending
    const everyone = [emmaArchiveOnly.body, emmaLive.body, oliviaPlain.body].sort()
    expect(shownBodies()).toEqual(everyone)
    searchStore.getState().setPreviewResult(searchStore.getState().mamResults[0])

    muteEmma()
    await waitForState(() => shownBodies().length === 1)
    expect(shownBodies()).toEqual([oliviaPlain.body])
    expect(searchStore.getState().previewResult).toBeNull()

    ignoreStore.getState().removeIgnored(room, emmaOccupantId)
    await waitForState(() => shownBodies().length === everyone.length)
    expect(shownBodies()).toEqual(everyone)
    expect(searchStore.getState().query).toBe('standup')
  })
})
