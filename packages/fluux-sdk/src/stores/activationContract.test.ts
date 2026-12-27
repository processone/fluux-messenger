import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as search from '../utils/searchIndex'
import * as cache from '../utils/messageCache'
import type { MessageRowRef } from '../utils/messageIdentity'
import { chatStore } from './chatStore'
import { roomStore, _resetRoomReadStateForTesting } from './roomStore'
import { createMessage, createRoom } from './roomStore.testHelpers'
import { decideActivation } from './shared/activationDecision'
import { _resetForTesting as resetThrottles } from './shared/throttledStorage'

const A = 'a@example.org'
const B = 'b@example.org'
const C = 'c@example.org'
const target = { id: '42', ownArchiveId: '73', ownArchiveBy: 'me@example.org' }
type Target = string | MessageRowRef

// Control the await in activation, above the cache's per-entity serialization.
// This also exercises a slow continuation after a newer read of the same ID.
function deferredRead() {
  let release!: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  return { release, read: async (): Promise<never[]> => { await ready; return [] } }
}

const orders = [
  [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
]

describe.each(['chat', 'room'] as const)('%s activation contract', kind => {
  const chat = kind === 'chat'
  const store = chat ? chatStore : roomStore
  const add = (id: string) => chat
    ? chatStore.getState().addConversation({ id, name: id, type: 'chat', unreadCount: 0 })
    : roomStore.getState().addRoom(createRoom(id))
  const open = (id: string | null, jump?: Target) => chat
    ? chatStore.getState().activateConversation(id, jump)
    : roomStore.getState().activateRoom(id, jump)
  const selection = () => {
    const s = store.getState()
    return {
      active: 'activeRoomJid' in s ? s.activeRoomJid : s.activeConversationId,
      jump: s.targetMessageId,
    }
  }

  const reads: ReturnType<typeof deferredRead>[] = []
  const openings: Promise<void>[] = []
  const changes: ReturnType<typeof selection>[] = []
  let unsubscribe: () => void
  let restoreLoader: (() => void) | undefined
  function holdReads() {
    const loadMessagesFromCache = () => {
      const gate = deferredRead()
      reads.push(gate)
      return gate.read()
    }
    if (chat) {
      const original = chatStore.getState().loadMessagesFromCache
      restoreLoader = () => chatStore.setState({ loadMessagesFromCache: original })
      chatStore.setState({ loadMessagesFromCache })
    } else {
      const original = roomStore.getState().loadMessagesFromCache
      restoreLoader = () => roomStore.setState({ loadMessagesFromCache: original })
      roomStore.setState({ loadMessagesFromCache })
    }
  }
  function start(id: string, jump?: Target) {
    openings.push(open(id, jump))
  }
  async function finish(index: number) {
    reads[index].release()
    await openings[index]
  }

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory()
    cache._resetDBForTesting()
    store.getState().reset()
    _resetRoomReadStateForTesting()
    for (const id of [A, B, C]) add(id)
    if (chat) chatStore.getState().setActiveConversation(A)
    else roomStore.getState().setActiveRoom(A)
    let previous = selection()
    const observe = () => {
      const next = selection()
      if (next.active !== previous.active || next.jump !== previous.jump) changes.push(next)
      previous = next
    }
    unsubscribe = chat ? chatStore.subscribe(observe) : roomStore.subscribe(observe)
  })

  afterEach(async () => {
    unsubscribe()
    for (const read of reads) read.release()
    await Promise.all(openings)
    reads.length = openings.length = changes.length = 0
    restoreLoader?.()
    restoreLoader = undefined
    store.getState().reset()
    resetThrottles()
    cache._resetDBForTesting()
    vi.restoreAllMocks()
  })

  it.each(orders)('B₁ → C → B₂, completion order %i %i %i', async (...order) => {
    holdReads()
    const requests = [
      { destination: B, target: '42' },
      { destination: C, target: 'other' },
      { destination: B, target },
    ]
    for (const request of requests) start(request.destination, request.target)
    expect(changes).toEqual([])
    expect(reads).toHaveLength(3)
    let published = false
    for (const index of order) {
      // Compare with actual subscriber notifications, retaining the independent
      // contract below so a matching defect in both implementations still fails.
      const offset = changes.length
      const decision = decideActivation(requests[index], published ? null : requests[2], true)
      await finish(index)
      expect(changes.slice(offset)).toEqual(decision.kind === 'publish'
        ? [{ active: decision.destination, jump: decision.target }]
        : [])
      if (index === 2) published = true
      expect(changes).toEqual(published ? [{ active: B, jump: target }] : [])
      expect(store.getState()).toMatchObject({ activationTarget: B, activationPending: !published })
    }
  })

  it.each(['clear', 'reset', 'return'] as const)('discards the pending jump on %s', async action => {
    holdReads()
    const request = { destination: B, target }
    start(request.destination, request.target)
    if (action === 'reset') store.getState().reset()
    else if (action === 'clear') await open(null)
    else {
      start(A)
      if (!chat) await finish(1)
    }
    const offset = changes.length
    const decision = decideActivation(request, null, action !== 'reset')
    await finish(0)
    expect(decision.kind).toBe('discard')
    expect(changes.slice(offset)).toEqual([])
    expect(changes).toEqual(action === 'return' ? [] : [{ active: null, jump: null }])
    expect(store.getState().activationPending).toBe(false)
  })

  it('keeps the latest explicit jump and preserves the store-specific read count', async () => {
    holdReads()
    start(B, '42')
    start(B, target)
    // Only chat coalesces a targetless repeat inside the store.
    if (chat) start(B)
    expect(reads).toHaveLength(chat ? 1 : 2)
    await finish(0)
    if (!chat) {
      expect(changes).toEqual([])
      await finish(1)
    }
    expect(changes).toEqual([{ active: B, jump: target }])
  })

  function removeDestination() {
    vi.spyOn(cache, 'deleteConversationMessages').mockResolvedValue(undefined)
    vi.spyOn(search, 'removeConversation').mockResolvedValue(undefined)
    if (chat) chatStore.getState().deleteConversation(B)
    else roomStore.getState().removeRoom(B)
  }

  it('discards the pending jump when the destination is deleted and recreated', async () => {
    holdReads()
    const request = { destination: B, target }
    start(request.destination, request.target)
    removeDestination()
    if (!chat) expect(roomStore.getState()).toMatchObject({
      pendingActivation: null, activationPending: false, activationTarget: null,
    })
    add(B)
    await finish(0)
    expect(decideActivation(request, request, false)).toEqual({ kind: 'discard' })
    expect(changes).toEqual([])
    expect(store.getState()).toMatchObject({ activationPending: false, activationTarget: null })
  })

  it('leaves a newer selection pending when the previous destination is removed', async () => {
    holdReads()
    start(B, target)
    start(C, 'winner')
    removeDestination()
    await finish(0)
    expect(changes).toEqual([])
    expect(store.getState()).toMatchObject({ activationPending: true, activationTarget: C })
    await finish(1)
    expect(changes).toEqual([{ active: C, jump: 'winner' }])
  })

  it.each(['switch', 'remove'])('discards the pointer-centred read on %s', async action => {
    const row = { ...createMessage('42', B, 'bob', 'read'), stanzaId: 'archive-42' }
    if (chat) chatStore.getState().applyRemoteDisplayed(B, row.stanzaId, [
      { ...row, type: 'chat', conversationId: B, from: B },
    ])
    else roomStore.getState().applyRemoteDisplayed(B, row.stanzaId, [row])
    const gate = deferredRead()
    const started = deferredRead()
    vi.spyOn(cache, 'getMessagesAround').mockImplementationOnce(() => {
      started.release()
      return gate.read()
    })
    const opening = open(B, target)
    try {
      await Promise.race([started.read(), opening])
      expect(cache.getMessagesAround).toHaveBeenCalledOnce()
      if (action === 'switch') await open(C, 'winner')
      else removeDestination()
    } finally {
      gate.release()
      await opening
    }
    expect(changes).toEqual(action === 'switch' ? [{ active: C, jump: 'winner' }] : [])
    expect(store.getState().activationPending).toBe(false)
  })

  it.skipIf(chat)('discards the pending jump when an unjoined bookmark removal deletes the room', async () => {
    roomStore.getState().updateRoom(B, { isBookmarked: true })
    expect(roomStore.getState().rooms.get(B)).toMatchObject({ isBookmarked: true, joined: false })
    holdReads()
    start(B, target)
    roomStore.getState().removeBookmark(B)
    expect(roomStore.getState().rooms.has(B)).toBe(false)
    add(B)
    await finish(0)
    expect(changes).toEqual([])
    expect(store.getState()).toMatchObject({ activationPending: false, activationTarget: null })
  })

  it.skipIf(chat)('still publishes the jump when a joined room loses its bookmark', async () => {
    roomStore.getState().updateRoom(B, { isBookmarked: true, joined: true })
    holdReads()
    start(B, target)
    roomStore.getState().removeBookmark(B)
    expect(roomStore.getState().rooms.get(B)).toMatchObject({ joined: true, isBookmarked: false })
    await finish(0)
    expect(changes).toEqual([{ active: B, jump: target }])
  })

  it.skipIf(chat)('preserves a newer open triggered by a remote read marker', async () => {
    const row = { ...createMessage('42', B, 'bob', 'read'), stanzaId: 'archive-42' }
    await cache.saveMessages('room', [row])
    roomStore.getState().applyRemoteDisplayed(B, row.stanzaId)
    onTestFinished(roomStore.subscribe(
      state => state.roomMeta.get(B)?.readPointer,
      pointer => { if (pointer) start(C, 'winner') },
    ))
    await open(B, target)
    expect(openings).toHaveLength(1)
    await openings[0]
    expect(changes).toEqual([{ active: C, jump: 'winner' }])
  })

  it('leaves a new open intact when a subscriber starts it during publication', async () => {
    holdReads()
    const switchAgain = (id: string | null) => { if (id === B) start(C, 'winner') }
    onTestFinished(chat
      ? chatStore.subscribe(state => state.activeConversationId, switchAgain)
      : roomStore.subscribe(state => state.activeRoomJid, switchAgain))
    start(B, target)
    await finish(0)
    expect(changes).toEqual([{ active: B, jump: target }])
    expect(store.getState()).toMatchObject({ activationPending: true, activationTarget: C })
    if (!chat) expect(roomStore.getState().pendingActivation).toMatchObject({ roomJid: C })
    await finish(1)
    expect(changes).toEqual([{ active: B, jump: target }, { active: C, jump: 'winner' }])
  })

  it.skipIf(chat)('keeps a newer target when a subscriber removes the previous destination mid-activation', async () => {
    holdReads()
    start(B, target)
    let removed = false
    const off = roomStore.subscribe(state => {
      if (removed || state.activationTarget !== C) return
      removed = true
      roomStore.getState().removeRoom(B)
    })
    start(C, 'winner')
    off()
    expect(store.getState()).toMatchObject({ activationTarget: C, activationPending: true })
    await finish(1)
    await finish(0)
    expect(changes).toEqual([{ active: C, jump: 'winner' }])
  })

  it('still publishes the destination and jump together on a handled cache failure', async () => {
    const read = vi.spyOn(cache, 'getMessages').mockRejectedValueOnce(new Error('cache unavailable'))
    await open(B, '42')
    expect(read).toHaveBeenCalledOnce()
    expect(changes).toEqual([{ active: B, jump: '42' }])
    expect(store.getState().activationPending).toBe(false)
  })

  it('publishes a new target for the already active destination', async () => {
    await open(A, target)
    expect(changes).toEqual([{ active: A, jump: target }])
    expect(store.getState().activationPending).toBe(false)
  })

  // The shared policy clears the jump here, as chats do. Rooms reread the cache
  // and keep the explicit jump, so the policy cannot replace their publication.
  it('keeps the store-specific jump on a targetless reopen of the active destination', async () => {
    await open(A, target)
    expect(changes).toEqual([{ active: A, jump: target }])
    holdReads()
    const pending = [store.getState().activationPending]
    const record = (state: { activationPending: boolean }) => {
      if (state.activationPending !== pending.at(-1)) pending.push(state.activationPending)
    }
    onTestFinished(chat ? chatStore.subscribe(record) : roomStore.subscribe(record))
    const reopen = { destination: A }
    const published = chat ? [{ active: A, jump: target }, { active: A, jump: null }] : [{ active: A, jump: target }]
    start(reopen.destination)
    expect(changes).toEqual(published)
    // A macrotask drains every microtask while the room's reread stays held.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(reads).toHaveLength(chat ? 0 : 1)
    expect(pending).toEqual(chat ? [false] : [false, true])
    expect(store.getState().activationTarget).toBe(A)
    expect(changes).toEqual(published)
    if (!chat) await finish(0)
    expect(reads).toHaveLength(chat ? 0 : 1)
    expect(pending).toEqual(chat ? [false] : [false, true, false])
    expect(decideActivation(reopen, reopen, true)).toEqual({ kind: 'publish', destination: A, target: null })
    expect(changes).toEqual(published)
    expect(store.getState().targetMessageId).toEqual(chat ? null : target)
  })

  it('never sends a jump to the outgoing list even when the same message ID exists there', async () => {
    for (const id of [A, B]) {
      const row = createMessage('42', id, 'bob', id)
      if (chat) await cache.saveMessages('chat', [{ ...row, type: 'chat', conversationId: id, from: id }])
      else await cache.saveMessages('room', [row])
    }
    await store.getState().loadMessagesFromCache(A)
    expect(store.getState().messages.get(A)?.[0].id).toBe('42')
    await open(B, '42')
    expect(store.getState().messages.get(B)?.[0].id).toBe('42')
    expect(changes).toEqual([{ active: B, jump: '42' }])
  })

  it('resumes after the synced marker while preserving the explicit jump', async () => {
    const rows = ['42', '43'].map((id, i) => ({
      ...createMessage(id, B, 'bob', id, false, new Date(1000 + i)), stanzaId: 'archive-' + id,
    }))
    if (chat) await cache.saveMessages('chat', rows.map(row => ({
      ...row, type: 'chat' as const, conversationId: B, from: B,
    })))
    else await cache.saveMessages('room', rows)
    store.getState().applyRemoteDisplayed(B, 'archive-42')
    await open(B, '42')
    const state = store.getState()
    const meta = 'roomMeta' in state ? state.roomMeta : state.conversationMeta
    expect(meta.get(B)?.readPointer?.identity.messageId).toBe('42')
    expect(state.firstNewMessageMarkers.get(B)?.id).toBe('43')
    expect(state.messages.get(B)?.map(row => row.id)).toEqual(['42', '43'])
    expect(changes).toEqual([{ active: B, jump: '42' }])
  })
})
