/**
 * Cross-room search hides people ignored in a room (docs/ROADMAP_2026.md,
 * Polish: filter muted users from search results).
 *
 * The muted occupant is ignored the way the members panel records it: by the
 * XEP-0421 occupant id the room stamps, with the real JID beside it. A reply is
 * judged by who wrote the message it quotes when that message is known. Older
 * history without an occupant id stays visible: who holds a nick now does not say
 * who sent it then (the reviewed choice "use verified authors; keep items from
 * unknown authors visible").
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { openDB } from 'idb'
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

const design = 'design@conference.example.test'
const emmaDesignId = 'Vb2nQ8rLx4TzMe'
const designMessage = (id: string, nick: string, body: string, minute: number, extra: Partial<RoomMessage> = {}) =>
  ({ ...message(id, nick, body, minute, extra), roomJid: design, from: `${design}/${nick}` })
const emmaDesign = designMessage('design-emma', 'Emma', 'Mockups for the standup board are ready', 20, { occupantId: emmaDesignId })
const designReply = designMessage('design-reply', 'Olivia', 'Love the standup board', 22, {
  occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: emmaDesign.stanzaId!, to: `${design}/Emma` },
})
const designRecent = designMessage('design-recent', 'Olivia', 'Standup board review at noon', 24, { occupantId: 'Pq7rT2mXw9LcBe' })
const designOlder = designMessage('design-older', 'Mia', 'Standup board sketches are in the drive', 15, { occupantId: 'Mi8aK2sLd5FgHj' })
/** Archive search in Design Review: the recent page holds the reply, the older page what it quotes. */
const designPages = () => vi.fn()
  .mockResolvedValueOnce({ messages: [designReply, designRecent].map(row => ({ ...row, isDelayed: true })), complete: false, page: { first: 'page-2' } })
  .mockResolvedValueOnce({ messages: [designOlder, emmaDesign].map(row => ({ ...row, isDelayed: true })), complete: true, page: {} })

/** Design Review discloses no JID, and Emma, muted there by occupant id, has left it. */
function joinDesignWithEmmaMuted() {
  roomStore.getState().addRoom(createRoom(design, { name: 'Design Review', joined: true }))
  ignoreStore.getState().addIgnored(design, { identifier: emmaDesignId, displayName: 'Emma' })
  searchStore.getState().setSearchScope(design)
}

const contextBodies = (indexId: string) => {
  const entry = searchStore.getState().resultContext.get(indexId)
  return entry ? [...entry.before, ...entry.after].map(line => line.body) : []
}

const shownBodies = () => {
  const { results, mamResults } = searchStore.getState()
  return [...results, ...mamResults].map(result => result.body).sort()
}

async function keep(messages: RoomMessage[]) {
  await cache.saveMessages('room', messages)
  await index.indexMessages(messages, {}, scope)
}

/** Lets fake IndexedDB finish the reads a refresh started. */
async function settle() {
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve))
}

/** Rewrites index documents in the shape written before reply targets were recorded. */
async function forgetReplyTargets() {
  const db = await openDB(`fluux-search-index:${scope}`)
  const tx = db.transaction('search-docs', 'readwrite')
  for (const doc of await tx.store.getAll()) {
    delete doc.replyTo
    await tx.store.put(doc)
  }
  await tx.done
  db.close()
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

  it('leaves out their messages and replies quoting them from local results, keeping history without an occupant id', async () => {
    await keep([emmaHistory, emmaLive, oliviaReply, oliviaPlain])
    muteEmma()

    await search('standup')

    expect(shownBodies()).toEqual([emmaHistory.body, oliviaPlain.body].sort())
  })

  it('shows the nearest visible neighbors as context lines, skipping theirs', async () => {
    const before = message('olivia-before', 'Olivia', 'Morning all', 1)
    const emmaBefore = message('emma-before', 'Emma', 'Good morning', 3, { occupantId: emmaOccupantId })
    const match = message('james-match', 'James', 'Who is taking standup notes?', 5)
    const emmaAfter = message('emma-after', 'Emma', 'Me', 6, { occupantId: emmaOccupantId })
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
    const emmaArchiveOnly = { ...message('emma-archive', 'Emma', 'Standup is cancelled on Friday', 0), occupantId: emmaOccupantId, isDelayed: true }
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

  it('keeps an archive-only reply quoting them out of later local searches', async () => {
    await cache.saveMessages('room', [emmaLive])
    const archived = [oliviaReply, oliviaPlain].map(row => ({ ...row, isDelayed: true }))
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: archived, complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.getState().setSearchScope(room)
    muteEmma()
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    for (const pending of writes) await pending

    await search('standup')

    expect(searchStore.getState().results.map(result => result.body)).toEqual([oliviaPlain.body])
  })

  it('closes the preview of a local reply once the person it quotes is muted', async () => {
    await cache.saveMessages('room', [emmaLive])
    await index.indexMessages([oliviaReply, oliviaPlain], {}, scope)
    await search('standup')
    searchStore.getState().setPreviewResult(searchStore.getState().results.find(result => result.body === oliviaReply.body)!)

    muteEmma()

    await waitForState(() => searchStore.getState().previewResult === null)
    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('hides replies to what they wrote after they left a room that discloses no JID, and keeps their nick-only history', async () => {
    joinDesignWithEmmaMuted()
    const nickOnly = designMessage('design-emma-old', 'Emma', 'Standup board colours are a first draft', 18)
    const nickOnlyReply = designMessage('design-reply-old', 'Olivia', 'The standup board draft works for me', 19, {
      replyTo: { id: nickOnly.stanzaId!, to: `${design}/Emma` },
    })
    const plain = designMessage('design-plain', 'Olivia', 'Standup board review at noon', 24)
    await keep([nickOnly, nickOnlyReply, emmaDesign, designReply, plain])

    await search('standup')

    expect(shownBodies()).toEqual([nickOnly.body, nickOnlyReply.body, plain.body].sort())
  })

  it('keeps a reply to someone else whose nick they now use', async () => {
    joinDesignWithEmmaMuted()
    roomStore.getState().addOccupant(design, { nick: 'Sam', occupantId: emmaDesignId, affiliation: 'member', role: 'participant' })
    const sam = designMessage('design-sam', 'Sam', 'Standup board copy is final', 20, { occupantId: 'Rt5yU8iOp2AsDf' })
    const reply = designMessage('design-reply', 'Olivia', 'Thanks for the standup board copy', 22, {
      replyTo: { id: sam.stanzaId!, to: `${design}/Sam` },
    })
    await keep([sam, reply])

    await search('standup')

    expect(shownBodies()).toEqual([reply.body, sam.body].sort())
  })

  it('keeps messages, older history and replies of someone whose nick they took, in a room that shows JIDs', async () => {
    const samId = 'Rt5yU8iOp2AsDf'
    roomStore.getState().addOccupant(room, { nick: 'Sam', jid: 'sam@example.test/desk', occupantId: samId, affiliation: 'member', role: 'participant' })
    roomStore.getState().removeOccupant(room, 'Sam')
    roomStore.getState().removeOccupant(room, 'Emma')
    roomStore.getState().addOccupant(room, { nick: 'Sam', jid: `${emmaJid}/phone`, occupantId: emmaOccupantId, affiliation: 'member', role: 'participant' })
    const samOld = message('sam-old', 'Sam', 'Standup notes template is pinned', 1)
    const replyOld = message('olivia-template', 'Olivia', 'The standup template helps', 3, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: samOld.stanzaId!, to: `${room}/Sam` },
    })
    const replyToGone = message('olivia-slot', 'Olivia', 'Agreed on the standup slot', 2, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: 'archive-pruned-7', to: `${room}/Sam` },
    })
    const sam = message('sam-board', 'Sam', 'Standup board copy is final', 4, { occupantId: samId })
    const reply = message('olivia-thanks', 'Olivia', 'Thanks for the standup board copy', 6, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: sam.stanzaId!, to: `${room}/Sam` },
    })
    await keep([samOld, replyOld, replyToGone, sam, reply, emmaLive, oliviaReply])
    muteEmma()

    await search('standup')

    expect(shownBodies()).toEqual([replyOld.body, replyToGone.body, reply.body, sam.body, samOld.body].sort())
  })

  it('hides their messages under a new occupant id once room presence ties it to their JID, and ignores other presence', async () => {
    const renewedId = 'Zx3cV6bNm9QwEr'
    const emmaRenewed = message('emma-renewed', 'Emma', 'Standup is on the board now', 16, { occupantId: renewedId })
    await keep([emmaRenewed, oliviaPlain])
    muteEmma()
    await search('standup')
    expect(shownBodies()).toEqual([emmaRenewed.body, oliviaPlain.body].sort())
    const searches = vi.spyOn(index, 'search')

    roomStore.getState().addOccupant(room, { nick: 'James', jid: 'james@example.test/desk', occupantId: 'Jm4wE1aRt7YuIo', affiliation: 'member', role: 'participant' })
    expect(searches).not.toHaveBeenCalled()
    roomStore.getState().addOccupant(room, { nick: 'Emma', jid: `${emmaJid}/phone`, occupantId: renewedId, affiliation: 'member', role: 'participant' })

    await waitForState(() => shownBodies().length === 1)
    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('keeps a reply quoting them hidden in later local searches once the archive showed what it quotes, in a room that shows no JID', async () => {
    joinDesignWithEmmaMuted()
    await index.indexMessages([designReply], {}, scope)
    const archived = [emmaDesign, designReply].map(row => ({ ...row, isDelayed: true }))
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: archived, complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    for (const pending of writes) await pending

    await search('standup')

    expect(shownBodies()).toEqual([])
  })

  it('hides an archive reply quoting them when from: leaves out the quoted message, then and in later local searches', async () => {
    joinDesignWithEmmaMuted()
    roomStore.getState().addOccupant(design, { nick: 'Olivia', occupantId: 'Pq7rT2mXw9LcBe', affiliation: 'member', role: 'participant' })
    const archived = [emmaDesign, designReply].map(row => ({ ...row, isDelayed: true }))
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: archived, complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.setState({ query: 'standup from:Olivia' })

    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(searchStore.getState().mamResults).toEqual([])
    for (const pending of writes) await pending

    await search('standup')
    expect(shownBodies()).toEqual([])
  })

  it('leaves out an archive reply retracted while search read who it quotes', async () => {
    const archived = [oliviaReply, oliviaPlain].map(row => ({ ...row, isDelayed: true }))
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: archived, complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.setState({ query: 'standup', searchScope: room })
    const read = index.getRoomSendersByStanzaId
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const lookups = vi.spyOn(index, 'getRoomSendersByStanzaId').mockImplementationOnce(async (...args) => {
      await held
      return read(...args)
    })

    searchStore.getState().searchMAM()
    await vi.waitFor(() => expect(lookups).toHaveBeenCalledTimes(1))
    roomStore.getState().recordPendingRetraction(room, oliviaReply.stanzaId!, `${room}/Olivia`, 'Pq7rT2mXw9LcBe')
    release()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(searchStore.getState().mamResults.map(result => result.body)).toEqual([oliviaPlain.body])
  })

  it('takes an archive reply and its preview off screen once an older archive page shows it quotes them', async () => {
    joinDesignWithEmmaMuted()
    const searchRoomMessages = designPages()
    setSearchClient({ messages: { searchRoomMessages } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.setState({ query: 'standup' })
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(shownBodies()).toEqual([designReply.body, designRecent.body].sort())
    searchStore.getState().setPreviewResult(searchStore.getState().mamResults.find(hit => hit.body === designReply.body)!)

    searchStore.getState().loadMoreMAMResults()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(searchRoomMessages).toHaveBeenLastCalledWith(expect.objectContaining({ before: 'page-2' }))
    expect(shownBodies()).toEqual([designOlder.body, designRecent.body].sort())
    expect(searchStore.getState().previewResult).toBeNull()
  })

  it('takes a reply indexed before reply targets were recorded, and its preview, off screen once an older archive page shows it quotes them', async () => {
    joinDesignWithEmmaMuted()
    await index.indexMessages([designReply], {}, scope)
    await forgetReplyTargets()
    setSearchClient({ messages: { searchRoomMessages: designPages() } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    expect(shownBodies()).toEqual([designReply.body])
    searchStore.getState().setPreviewResult(searchStore.getState().results[0])
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(shownBodies()).toEqual([designReply.body, designRecent.body].sort())
    const searches = vi.spyOn(index, 'search')

    searchStore.getState().loadMoreMAMResults()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(shownBodies()).toEqual([designOlder.body, designRecent.body].sort())
    expect(searchStore.getState().previewResult).toBeNull()
    expect(searches).not.toHaveBeenCalled()
  })

  it('takes a reply indexed before reply targets were recorded, and its preview, off screen when the archive returns only the message it quotes, over a cached copy naming only a nick, and in a later local search', async () => {
    joinDesignWithEmmaMuted()
    await keep([designReply])
    await cache.saveMessages('room', [{ ...emmaDesign, occupantId: undefined }])
    await forgetReplyTargets()
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [{ ...emmaDesign, isDelayed: true }], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    expect(shownBodies()).toEqual([designReply.body])
    searchStore.getState().setPreviewResult(searchStore.getState().results[0])
    const searches = vi.spyOn(index, 'search')

    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(shownBodies()).toEqual([])
    expect(searchStore.getState().previewResult).toBeNull()
    expect(searches).not.toHaveBeenCalled()
    for (const pending of writes) await pending
    await search('mockups')
    await search('standup')
    expect(shownBodies()).toEqual([])
  })

  it('keeps a reply to an unverified message visible when a later message of theirs carries that message\'s archive id as its own id', async () => {
    joinDesignWithEmmaMuted()
    // Older history from the nick Emma, without an occupant id: Search cannot say who sent it.
    const designOld = designMessage('design-old', 'Emma', 'Old standup board notes', 5)
    const oldReply = designMessage('design-old-reply', 'Olivia', 'Those standup board notes helped', 26, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: designOld.stanzaId!, to: `${design}/Emma` },
    })
    // The client that sent this chose the older message's archive id as its own id.
    const reused = designMessage('design-reused', 'Emma', 'Standup board colors are picked', 27, {
      occupantId: emmaDesignId, id: designOld.stanzaId!, originId: designOld.stanzaId!,
    })
    await keep([designOld, oldReply])
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [reused, oldReply].map(row => ({ ...row, isDelayed: true })), complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    expect(shownBodies()).toEqual([designOld.body, oldReply.body].sort())
    searchStore.getState().setPreviewResult(searchStore.getState().results.find(result => result.body === oldReply.body)!)

    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(shownBodies()).toEqual([designOld.body, oldReply.body].sort())
    expect(searchStore.getState().previewResult?.body).toBe(oldReply.body)
  })

  it('judges a reply by the unverified message its quote shows when only the index holds a message of theirs under the id the reply names', async () => {
    joinDesignWithEmmaMuted()
    // The cached message carries the indexed message's archive id as its own id; the quote above the reply shows it.
    const designOld = designMessage('design-old', 'Emma', 'Old standup board notes', 5, { id: emmaDesign.stanzaId!, originId: emmaDesign.stanzaId! })
    const oldReply = designMessage('design-old-reply', 'Olivia', 'Those standup board notes helped', 26, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: emmaDesign.stanzaId!, to: `${design}/Emma` },
    })
    await keep([designOld, oldReply])
    await index.indexMessages([emmaDesign], {}, scope)

    await search('standup')

    expect(shownBodies()).toEqual([designOld.body, oldReply.body].sort())
  })

  it('takes a reply and its preview off screen once the archive shows the message it names is theirs, over a cached message of someone else carrying that id as its own', async () => {
    joinDesignWithEmmaMuted()
    // Another occupant once used the nick Emma; their client chose the later message's archive id as its own id.
    const otherEmma = designMessage('design-other-emma', 'Emma', 'Board colors are picked', 5, {
      occupantId: 'Rt5yU8iOp1AsDf', id: emmaDesign.stanzaId!, originId: emmaDesign.stanzaId!,
    })
    await keep([otherEmma, designReply])
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [{ ...emmaDesign, isDelayed: true }], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    expect(shownBodies()).toEqual([designReply.body])
    searchStore.getState().setPreviewResult(searchStore.getState().results[0])

    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(shownBodies()).toEqual([])
    expect(searchStore.getState().previewResult).toBeNull()
  })

  it.each([
    ['nothing of theirs indexed yet', []],
    ['their original message, unedited and not cached, already indexed by an earlier archive search', [{ ...emmaDesign, isDelayed: true }]],
  ])('takes an archive reply to their edited message and its preview off screen once an older archive page shows the edit is theirs, and keeps it out of a later local search, with %s', async (_, indexed: RoomMessage[]) => {
    joinDesignWithEmmaMuted()
    await index.indexMessages(indexed, {}, scope)
    // The reply names the archive id the room gave Emma's edit, which the older page lists on the message it corrected.
    const editReply = designMessage('design-edit-reply', 'Olivia', 'The updated standup board looks right', 23, {
      occupantId: 'Pq7rT2mXw9LcBe', replyTo: { id: 'archive-design-emma-fix', to: `${design}/Emma` },
    })
    const emmaEdited = { ...emmaDesign, body: 'Mockups for the standup board are updated', isEdited: true, correctionStanzaIds: ['archive-design-emma-fix'] }
    setSearchClient({ messages: { searchRoomMessages: vi.fn()
      .mockResolvedValueOnce({ messages: [editReply, designRecent].map(row => ({ ...row, isDelayed: true })), complete: false, page: { first: 'page-2' } })
      .mockResolvedValueOnce({ messages: [designOlder, emmaEdited].map(row => ({ ...row, isDelayed: true })), complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.setState({ query: 'standup' })
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(shownBodies()).toEqual([editReply.body, designRecent.body].sort())
    searchStore.getState().setPreviewResult(searchStore.getState().mamResults.find(hit => hit.body === editReply.body)!)

    searchStore.getState().loadMoreMAMResults()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(shownBodies()).toEqual([designOlder.body, designRecent.body].sort())
    expect(searchStore.getState().previewResult).toBeNull()
    for (const pending of writes) await pending
    await search('mockups')
    await search('standup')
    expect(shownBodies()).toEqual([designOlder.body, designRecent.body].sort())
    // A reply naming the message's own archive id still finds her after the index learned the edit's.
    expect(await index.getRoomSendersByStanzaId(design, emmaDesign.stanzaId!, scope)).toEqual([{ occupantId: emmaDesignId, nick: 'Emma' }])
  })

  it('drops a reply quoting them from the context lines of another match once an older archive page shows what it quotes, keeping that match in the preview', async () => {
    joinDesignWithEmmaMuted()
    await keep([designReply, designRecent])
    // Only the rows the archive search fetched can then say who the reply quotes.
    vi.mocked(index.indexMessages).mockRejectedValue(new Error('QuotaExceededError'))
    setSearchClient({ messages: { searchRoomMessages: designPages() } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    await vi.waitFor(() => expect(searchStore.getState().resultContext.size).toBe(2))
    const recent = searchStore.getState().results.find(result => result.body === designRecent.body)!
    expect(contextBodies(recent.indexId)).toEqual([designReply.body])
    searchStore.getState().setPreviewResult(recent)
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    searchStore.getState().loadMoreMAMResults()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    await vi.waitFor(() => expect(contextBodies(recent.indexId)).toEqual([]))
    expect(shownBodies()).toEqual([designOlder.body, designRecent.body].sort())
    expect(searchStore.getState().previewResult?.indexId).toBe(recent.indexId)
  })

  it('uses nothing an earlier archive request fetched once the same words are searched again', async () => {
    joinDesignWithEmmaMuted()
    vi.mocked(index.indexMessages).mockRejectedValue(new Error('QuotaExceededError'))
    let release!: (page: unknown) => void
    const held = new Promise(resolve => { release = resolve })
    const searchRoomMessages = vi.fn()
      .mockResolvedValueOnce({ messages: [emmaDesign, designRecent].map(row => ({ ...row, isDelayed: true })), complete: true, page: {} })
      .mockReturnValueOnce(held)
    setSearchClient({ messages: { searchRoomMessages } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(shownBodies()).toEqual([designRecent.body])
    await search('lunch')
    await search('standup')
    searchStore.getState().searchMAM()
    await vi.waitFor(() => expect(searchRoomMessages).toHaveBeenCalledTimes(2))

    ignoreStore.getState().addIgnored(design, { identifier: 'Mi8aK2sLd5FgHj', displayName: 'Mia' })
    await settle()
    expect(shownBodies()).toEqual([])
    release({ messages: [{ ...designReply, isDelayed: true }], complete: true, page: {} })
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(shownBodies()).toEqual([designReply.body])
  })

  it('takes a local reply and its preview off screen once archive search shows it quotes them', async () => {
    joinDesignWithEmmaMuted()
    await index.indexMessages([designReply], {}, scope)
    const archived = [emmaDesign, designReply].map(row => ({ ...row, isDelayed: true }))
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: archived, complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    await search('standup')
    expect(shownBodies()).toEqual([designReply.body])
    searchStore.getState().setPreviewResult(searchStore.getState().results[0])
    const searches = vi.spyOn(index, 'search')

    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)

    expect(shownBodies()).toEqual([])
    expect(searchStore.getState().previewResult).toBeNull()
    expect(searches).not.toHaveBeenCalled()
  })

  it('drops their context lines when no visible neighbor is left', async () => {
    const emmaBefore = message('emma-before', 'Emma', 'Good morning', 3, { occupantId: emmaOccupantId })
    const match = message('james-match', 'James', 'Who is taking standup notes?', 5)
    const emmaAfter = message('emma-after', 'Emma', 'Me', 6, { occupantId: emmaOccupantId })
    await keep([emmaBefore, match, emmaAfter])
    await search('notes')
    await vi.waitFor(() => expect(searchStore.getState().resultContext.size).toBe(1))

    muteEmma()

    await vi.waitFor(() => expect(searchStore.getState().resultContext.size).toBe(0))
    expect(shownBodies()).toEqual([match.body])
  })

  it('never publishes a local search that read the index before they were muted', async () => {
    await keep([emmaLive, oliviaPlain])
    roomStore.setState(state => ({ messages: new Map(state.messages).set(room, [emmaLive, oliviaPlain]) }))
    const read = index.search
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const searches = vi.spyOn(index, 'search').mockImplementationOnce(async (...args) => {
      const found = await read(...args)
      await held
      return found
    })
    const published: string[][] = []
    const unsubscribe = searchStore.subscribe(state => published.push(state.results.map(result => result.body)))
    searchStore.getState().search('standup')
    await vi.advanceTimersByTimeAsync(300)
    await vi.waitFor(() => expect(searches).toHaveBeenCalledTimes(1))

    muteEmma()
    await waitForState(() => searchStore.getState().results.length === 1)
    release()
    await searches.mock.results[0].value
    await new Promise(resolve => setImmediate(resolve))
    unsubscribe()

    expect(published.filter(bodies => bodies.includes(emmaLive.body))).toEqual([])
    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('finds older matches past fifty newer ones they sent', async () => {
    const flood = Array.from({ length: 50 }, (_, i) =>
      message(`emma-${i}`, 'Emma', `Standup reminder ${i}`, 20 + i, { occupantId: emmaOccupantId }))
    await keep([oliviaPlain, ...flood])
    muteEmma()

    await search('standup')

    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('shows archive hits fetched while they were muted again on unmute, without the index', async () => {
    const emmaArchiveOnly = { ...message('emma-archive', 'Emma', 'Standup is cancelled on Friday', 0), occupantId: emmaOccupantId, isDelayed: true }
    const oliviaArchived = { ...oliviaPlain, isDelayed: true }
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [emmaArchiveOnly, oliviaArchived], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    vi.mocked(index.indexMessages).mockRejectedValue(new Error('QuotaExceededError'))
    searchStore.getState().setSearchScope(room)
    muteEmma()
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(shownBodies()).toEqual([oliviaPlain.body])

    ignoreStore.getState().removeIgnored(room, emmaOccupantId)

    await waitForState(() => shownBodies().length === 2)
    expect(shownBodies()).toEqual([emmaArchiveOnly.body, oliviaPlain.body].sort())
  })

  it('never brings back archive hits of an earlier search on unmute', async () => {
    const emmaArchiveOnly = { ...message('emma-archive', 'Emma', 'Standup is cancelled on Friday', 0), occupantId: emmaOccupantId, isDelayed: true }
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [emmaArchiveOnly], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    vi.mocked(index.indexMessages).mockRejectedValue(new Error('QuotaExceededError'))
    searchStore.getState().setSearchScope(room)
    muteEmma()
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(shownBodies()).toEqual([])
    await search('lunch')

    ignoreStore.getState().removeIgnored(room, emmaOccupantId)
    await settle()

    expect(shownBodies()).toEqual([])
  })

  it('keeps an archive hit they retracted while muted off screen on unmute', async () => {
    const emmaArchiveOnly = { ...message('emma-archive', 'Emma', 'Standup is cancelled on Friday', 0), occupantId: emmaOccupantId, isDelayed: true }
    const oliviaArchived = { ...oliviaPlain, isDelayed: true }
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [emmaArchiveOnly, oliviaArchived], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    vi.mocked(index.indexMessages).mockRejectedValue(new Error('QuotaExceededError'))
    searchStore.getState().setSearchScope(room)
    muteEmma()
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    roomStore.getState().recordPendingRetraction(room, emmaArchiveOnly.stanzaId!, `${room}/Emma`, emmaOccupantId)

    ignoreStore.getState().removeIgnored(room, emmaOccupantId)
    await settle()

    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('keeps an archive hit they retracted while unmute searched again off screen', async () => {
    const emmaArchiveOnly = { ...message('emma-archive', 'Emma', 'Standup is cancelled on Friday', 0), occupantId: emmaOccupantId, isDelayed: true }
    const oliviaArchived = { ...oliviaPlain, isDelayed: true }
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [emmaArchiveOnly, oliviaArchived], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    vi.mocked(index.indexMessages).mockRejectedValue(new Error('QuotaExceededError'))
    searchStore.getState().setSearchScope(room)
    muteEmma()
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    const read = index.search
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const searches = vi.spyOn(index, 'search').mockImplementationOnce(async (...args) => {
      const found = await read(...args)
      await held
      return found
    })

    ignoreStore.getState().removeIgnored(room, emmaOccupantId)
    await vi.waitFor(() => expect(searches).toHaveBeenCalledTimes(1))
    await settle()
    roomStore.getState().recordPendingRetraction(room, emmaArchiveOnly.stanzaId!, `${room}/Emma`, emmaOccupantId)
    release()
    await settle()

    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('keeps a reply they retracted off screen on unmute when an older archive page names who it quotes meanwhile', async () => {
    const jamesAgenda = { ...message('james-agenda', 'James', 'Standup agenda for Friday is in the doc', 1), occupantId: 'Jm4sP9wQe2RtYu', isDelayed: true }
    const emmaReply = {
      ...message('emma-reply', 'Emma', 'Standup agenda looks good to me', 8), occupantId: emmaOccupantId, isDelayed: true,
      replyTo: { id: jamesAgenda.stanzaId!, to: `${room}/James` },
    }
    const oliviaArchived = { ...oliviaPlain, isDelayed: true }
    setSearchClient({ messages: { searchRoomMessages: vi.fn()
      .mockResolvedValueOnce({ messages: [emmaReply, oliviaArchived], complete: false, page: { first: 'page-2' } })
      .mockResolvedValueOnce({ messages: [jamesAgenda], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    vi.mocked(index.indexMessages).mockRejectedValue(new Error('QuotaExceededError'))
    searchStore.getState().setSearchScope(room)
    muteEmma()
    await search('standup')
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    expect(shownBodies()).toEqual([oliviaPlain.body])
    roomStore.getState().recordPendingRetraction(room, emmaReply.stanzaId!, `${room}/Emma`, emmaOccupantId)
    const read = cache.areRetractedInCache
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const checks = vi.spyOn(cache, 'areRetractedInCache').mockImplementationOnce(async (...args) => {
      await held
      return read(...args)
    })

    ignoreStore.getState().removeIgnored(room, emmaOccupantId)
    await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(1))
    searchStore.getState().loadMoreMAMResults()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    release()
    await settle()

    expect(shownBodies()).toEqual([jamesAgenda.body, oliviaPlain.body].sort())
  })

  it('hides a reply indexed before reply targets were recorded once the archive returns it', async () => {
    await cache.saveMessages('room', [emmaLive])
    await index.indexMessages([oliviaReply, oliviaPlain], {}, scope)
    await forgetReplyTargets()
    setSearchClient({ messages: { searchRoomMessages: vi.fn().mockResolvedValue({ messages: [{ ...oliviaReply, isDelayed: true }], complete: true, page: {} }) } } as unknown as XMPPClient)
    connectionStore.getState().setMAMFulltextSearch(true)
    searchStore.getState().setSearchScope(room)
    muteEmma()
    await search('standup')
    expect(shownBodies()).toEqual([oliviaPlain.body, oliviaReply.body].sort())
    searchStore.getState().searchMAM()
    await waitForState(() => !searchStore.getState().isSearchingMAM)
    for (const pending of writes) await pending

    await search('standup')

    expect(shownBodies()).toEqual([oliviaPlain.body])
  })

  it('takes their results and context lines off screen as soon as they are muted', async () => {
    const match = message('james-match', 'James', 'Who is taking standup notes?', 5)
    const emmaAfter = message('emma-after', 'Emma', 'Me, notes by noon', 6, { occupantId: emmaOccupantId })
    await keep([match, emmaAfter])
    await search('notes')
    await vi.waitFor(() => expect(searchStore.getState().resultContext.size).toBe(2))

    muteEmma()

    const { results, resultContext } = searchStore.getState()
    expect(results.map(result => result.body)).toEqual([match.body])
    expect(resultContext.get(results[0].indexId)).toBeUndefined()
  })
})
