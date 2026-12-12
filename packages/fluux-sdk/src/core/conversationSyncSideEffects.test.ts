/**
 * Tests for conversation sync side effects.
 *
 * Verifies debounced publishing of the conversation list to PEP:
 * - Publishes after store changes with debounce
 * - Skips redundant publishes (snapshot comparison)
 * - Keeps the session baseline across an SM resumption
 * - Cancels timers on disconnect
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'

// Mock localStorage before importing stores
import { localStorageMock, sessionPhase } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
})

// Mock messageCache to prevent IndexedDB operations
vi.mock('../utils/messageCache', () => ({
  saveMessageWithResult: vi.fn().mockResolvedValue(true),
  saveMessage: vi.fn().mockResolvedValue(undefined),
  saveMessages: vi.fn().mockResolvedValue(undefined),
  getMessages: vi.fn().mockResolvedValue([]),
  getMessage: vi.fn().mockResolvedValue(null),
  getMessageByStanzaId: vi.fn().mockResolvedValue(null),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  deleteMessage: vi.fn().mockResolvedValue(undefined),
  deleteConversationMessages: vi.fn().mockResolvedValue(undefined),
  clearAllMessages: vi.fn().mockResolvedValue(undefined),
  isMessageCacheAvailable: vi.fn().mockReturnValue(false),
  getOldestMessageTimestamp: vi.fn().mockResolvedValue(null),
  getMessageCount: vi.fn().mockResolvedValue(0),
}))

import { setupConversationSyncSideEffects } from './conversationSyncSideEffects'
import { RequestTimeoutError } from './errors'
import { connectionStore } from '../stores/connectionStore'
import { chatStore } from '../stores/chatStore'
import { createMockClient, simulateFreshSession, simulateSmResumption } from './sideEffects.testHelpers'

describe('setupConversationSyncSideEffects', () => {
  let mockClient: ReturnType<typeof createMockClient>
  let cleanup: () => void

  beforeEach(() => {
    vi.useFakeTimers()
    connectionStore.getState().reset()
    chatStore.getState().reset()
    mockClient = createMockClient()
    // The module lives under the client's internal group, so the double does too.
    ;(mockClient as any).internal.conversationSync = {
      fetchConversations: vi.fn().mockResolvedValue([]),
      publishConversations: vi.fn().mockResolvedValue(undefined),
    }
    ;(mockClient as any).internal.refreshConversationList = vi.fn().mockResolvedValue(undefined)
    localStorageMock.clear()
  })

  afterEach(() => {
    cleanup?.()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  describe('publishing on store changes', () => {
    it('should publish after conversation is added with debounce', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      // Add a conversation
      chatStore.getState().addConversation({
        id: 'alice@example.com',
        name: 'Alice',
        type: 'chat',
        unreadCount: 0,
      })

      // Should not publish immediately
      expect((mockClient as any).internal.conversationSync.publishConversations).not.toHaveBeenCalled()

      // Advance past debounce (3 seconds)
      await vi.advanceTimersByTimeAsync(3_000)

      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)
      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ jid: 'alice@example.com', archived: false }),
        ])
      )
    })

    it('publishes during unrelated chat activity that keeps the store changing', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)
      simulateFreshSession(mockClient)

      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })
      // Typing notifications change chatStore without touching the list.
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(1_000)
        chatStore.getState().setTyping('alice@example.com', 'alice@example.com', i % 2 === 0)
      }

      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)
    })

    it('retries a failed publish without waiting for another list change', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)
      simulateFreshSession(mockClient)
      const publish = (mockClient as any).internal.conversationSync.publishConversations
      publish.mockRejectedValueOnce(new Error('pep unavailable'))

      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(30_000)
      expect(publish).toHaveBeenCalledTimes(2)
    })

    it('should debounce multiple rapid changes into a single publish', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      // Rapidly add multiple conversations
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })
      chatStore.getState().addConversation({
        id: 'bob@example.com', name: 'Bob', type: 'chat', unreadCount: 0,
      })
      chatStore.getState().addConversation({
        id: 'carol@example.com', name: 'Carol', type: 'chat', unreadCount: 0,
      })

      // Advance past debounce
      await vi.advanceTimersByTimeAsync(3_000)

      // Should have published once with all three conversations
      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)
      const publishedList = (mockClient as any).internal.conversationSync.publishConversations.mock.calls[0][0]
      expect(publishedList).toHaveLength(3)
    })

    it('should publish when a conversation is archived', async () => {
      // Start with a conversation
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      // Archive it
      chatStore.getState().archiveConversation('alice@example.com')

      await vi.advanceTimersByTimeAsync(3_000)

      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)
      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ jid: 'alice@example.com', archived: true }),
        ])
      )
    })

    it('should publish when a conversation is unarchived', async () => {
      // Start with an archived conversation
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })
      chatStore.getState().archiveConversation('alice@example.com')

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      // Unarchive it
      chatStore.getState().unarchiveConversation('alice@example.com')

      await vi.advanceTimersByTimeAsync(3_000)

      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)
      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ jid: 'alice@example.com', archived: false }),
        ])
      )
    })

    it('should publish when a conversation is deleted', async () => {
      // Start with two conversations
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })
      chatStore.getState().addConversation({
        id: 'bob@example.com', name: 'Bob', type: 'chat', unreadCount: 0,
      })

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      // Delete one
      chatStore.getState().deleteConversation('alice@example.com')

      await vi.advanceTimersByTimeAsync(3_000)

      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)
      const publishedList = (mockClient as any).internal.conversationSync.publishConversations.mock.calls[0][0]
      expect(publishedList).toHaveLength(1)
      expect(publishedList[0].jid).toBe('bob@example.com')
    })
  })

  it('waits for a server baseline while archive discovery changes the local list', async () => {
    cleanup = setupConversationSyncSideEffects(mockClient)
    connectionStore.getState().setStatus('online')
    mockClient._emit('sessionPhase', sessionPhase.fresh())
    mockClient._emit('freshSessionInputsReady', sessionPhase.current())
    chatStore.getState().addConversation({
      id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
    })
    await vi.advanceTimersByTimeAsync(4_000)
    expect(mockClient.internal.conversationSync.publishConversations).not.toHaveBeenCalled()

    chatStore.getState().archiveConversation('alice@example.com')
    mockClient._emit('conversationListReady', [])
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mockClient.internal.conversationSync.publishConversations).toHaveBeenCalledExactlyOnceWith([
      { jid: 'alice@example.com', archived: true },
    ])
  })

  it('does not reuse a previous session baseline or a pending publish timer', async () => {
    cleanup = setupConversationSyncSideEffects(mockClient)
    simulateFreshSession(mockClient)
    chatStore.getState().addConversation({
      id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
    })
    await vi.advanceTimersByTimeAsync(1_000)
    mockClient._emit('sessionPhase', sessionPhase.fresh())
    chatStore.getState().archiveConversation('alice@example.com')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(mockClient.internal.conversationSync.publishConversations).not.toHaveBeenCalled()
  })

  describe('snapshot comparison', () => {
    it('should not publish if conversation list has not changed', async () => {
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient, [{ jid: 'alice@example.com', archived: false }])
      await vi.advanceTimersByTimeAsync(5_000)

      expect((mockClient as any).internal.conversationSync.publishConversations).not.toHaveBeenCalled()
    })
  })

  it('uses a live server list to publish local conversations missing from that list', async () => {
    chatStore.getState().addConversation({ id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 })
    cleanup = setupConversationSyncSideEffects(mockClient)
    connectionStore.getState().setStatus('online')
    mockClient._emit('sessionPhase', sessionPhase.fresh())
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mockClient.internal.conversationSync.publishConversations).not.toHaveBeenCalled()
    mockClient._emit('conversationListReady', [])
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mockClient.internal.conversationSync.publishConversations).toHaveBeenCalledExactlyOnceWith([
      { jid: 'alice@example.com', archived: false },
    ])
  })

  it('does not let an old publish acknowledgement replace a newer server baseline', async () => {
    const publish = vi.spyOn(mockClient.internal.conversationSync, 'publishConversations')
    publish.mockImplementationOnce(() => new Promise(resolve => setTimeout(resolve, 5_000)))
    cleanup = setupConversationSyncSideEffects(mockClient)
    simulateFreshSession(mockClient)
    chatStore.getState().addConversation({ id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(publish).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(4_000)
    mockClient._emit('conversationListReady', [])
    await vi.advanceTimersByTimeAsync(3_000)
    expect(publish).toHaveBeenCalledTimes(2)
    expect(publish).toHaveBeenLastCalledWith([{ jid: 'alice@example.com', archived: false }])
  })

  describe('SM resumption', () => {
    const publish = () => (mockClient as any).internal.conversationSync.publishConversations
    const refresh = () => (mockClient as any).internal.refreshConversationList

    function startSessionWithAlice() {
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)
      simulateFreshSession(mockClient, [{ jid: 'alice@example.com', archived: false }])
    }

    it('publishes archive changes made in a resumed session (#1589)', async () => {
      startSessionWithAlice()
      connectionStore.getState().setStatus('disconnected')
      simulateSmResumption(mockClient)

      chatStore.getState().archiveConversation('alice@example.com')
      await vi.advanceTimersByTimeAsync(3_000)

      expect(publish()).toHaveBeenCalledTimes(1)
      expect(publish()).toHaveBeenCalledWith([{ jid: 'alice@example.com', archived: true }])
      expect(refresh()).not.toHaveBeenCalled()
    })

    it('publishes archive changes made while the stream was disconnected', async () => {
      startSessionWithAlice()
      connectionStore.getState().setStatus('disconnected')

      chatStore.getState().archiveConversation('alice@example.com')
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish()).not.toHaveBeenCalled()

      simulateSmResumption(mockClient)
      await vi.advanceTimersByTimeAsync(3_000)

      expect(publish()).toHaveBeenCalledWith([{ jid: 'alice@example.com', archived: true }])
    })

    it('does not carry the baseline into a fresh session', async () => {
      startSessionWithAlice()
      connectionStore.getState().setStatus('disconnected')
      connectionStore.getState().setStatus('online')
      mockClient._emit('sessionPhase', sessionPhase.fresh())
      mockClient._emit('sessionPhase', sessionPhase.resumed())

      chatStore.getState().archiveConversation('alice@example.com')
      await vi.advanceTimersByTimeAsync(3_000)

      expect(publish()).not.toHaveBeenCalled()
    })

    it('leaves the list to the fresh session a resumption turns into', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateSmResumption(mockClient)
      mockClient._emit('sessionPhase', sessionPhase.fresh())
      await vi.advanceTimersByTimeAsync(0)

      expect(refresh()).not.toHaveBeenCalled()
    })

    it('fetches the list when resuming without a session baseline', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateSmResumption(mockClient)
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })
      await vi.advanceTimersByTimeAsync(3_000)

      expect(refresh()).toHaveBeenCalledTimes(1)
      expect(publish()).not.toHaveBeenCalled()

      mockClient._emit('conversationListReady', [])
      await vi.advanceTimersByTimeAsync(3_000)

      expect(publish()).toHaveBeenCalledWith([{ jid: 'alice@example.com', archived: false }])
    })
  })

  describe('confirmation of reconnect archive choices', () => {
    const bob = 'bob@example.com'
    const carol = 'carol@example.com'
    const dave = 'dave@example.com'
    const baseline = [{ jid: bob, archived: true }, { jid: carol, archived: false }]
    const archived = (id: string) => chatStore.getState().isArchived(id)
    function receive(list: typeof baseline, readOrder?: number) {
      chatStore.getState().mergeServerConversations(list.map(({ jid, archived }) => ({ id: jid, name: jid, type: 'chat', archived })), readOrder)
      mockClient._emit('conversationListReady', list, readOrder)
    }
    function start(list = baseline) {
      cleanup = setupConversationSyncSideEffects(mockClient)
      simulateFreshSession(mockClient, list)
      receive(list)
      const { finish } = chatStore.getState().beginReconnectArchiveCapture()
      return { finish, publish: vi.mocked(mockClient.internal.conversationSync.publishConversations) }
    }

    it('releases a choice that returned to the authoritative flag without publishing', async () => {
      const { finish, publish } = start()
      chatStore.getState().unarchiveConversation(bob)
      chatStore.getState().archiveConversation(bob)
      finish()

      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).not.toHaveBeenCalled()
      receive([{ jid: bob, archived: false }, baseline[1]])

      expect(archived(bob)).toBe(false)
    })

    it('publishes the matching choice when an older write could still change the server flag', async () => {
      const { finish, publish } = start()
      let completeOlder!: () => void
      publish.mockReturnValueOnce(new Promise<void>(resolve => { completeOlder = resolve }))
      chatStore.getState().unarchiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      chatStore.getState().archiveConversation(bob)
      finish()

      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(2, baseline)
      completeOlder()
      await vi.advanceTimersByTimeAsync(0)

      receive([{ jid: bob, archived: false }, { jid: carol, archived: true }])
      expect(archived(bob)).toBe(false)
      expect(archived(carol)).toBe(true)
    })

    it.each(['unanswered', 'rejected'] as const)('handles the %s result of Archive when Unarchive matches the old baseline', async outcome => {
      const active = [{ jid: bob, archived: false }, baseline[1]]
      const { finish, publish } = start(active)
      let server = active
      let failArchive!: (error: Error) => void
      publish.mockImplementationOnce(async list => {
        if (outcome === 'unanswered') server = list
        await new Promise<void>((_, reject) => { failArchive = reject })
      }).mockImplementation(async list => { server = list })
      chatStore.getState().archiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(1, baseline)
      chatStore.getState().unarchiveConversation(bob)
      const rejection = Object.assign(new Error('forbidden'), { name: 'StanzaError' })
      failArchive(outcome === 'unanswered' ? new RequestTimeoutError(30_000) : rejection)
      finish()

      await vi.advanceTimersByTimeAsync(3_000)

      if (outcome === 'unanswered') expect(publish).toHaveBeenNthCalledWith(2, active)
      else expect(publish).toHaveBeenCalledTimes(1)
      expect(server).toEqual(active)
    })

    it('does not repair an identical list after a lost reply if there is no protected choice', async () => {
      const active = [{ jid: bob, archived: false }, baseline[1]]
      const { finish, publish } = start(active)
      finish()
      publish.mockRejectedValueOnce(new RequestTimeoutError(30_000))
      chatStore.getState().archiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(1, baseline)
      receive(active)
      await vi.advanceTimersByTimeAsync(33_000)
      expect(publish).toHaveBeenCalledTimes(1)
    })

    it('coalesces an outstanding repair and keeps the bounded retry delay under repeated identical notifications', async () => {
      const active = [{ jid: bob, archived: false }, baseline[1]]
      const { finish, publish } = start(active)
      const timeout = new RequestTimeoutError(30_000)
      let loseReply!: (error: Error) => void
      publish.mockRejectedValue(timeout)
        .mockRejectedValueOnce(timeout)
        .mockReturnValueOnce(new Promise<void>((_, reject) => { loseReply = reject }))
      chatStore.getState().archiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      chatStore.getState().unarchiveConversation(bob)
      receive(baseline)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(2, active)

      chatStore.getState().archiveConversation(bob)
      chatStore.getState().unarchiveConversation(bob)
      for (let i = 0; i < 3; i++) {
        receive(active)
        await vi.advanceTimersByTimeAsync(3_000)
      }
      expect(publish).toHaveBeenCalledTimes(2)
      finish()
      loseReply(timeout)
      await vi.advanceTimersByTimeAsync(0)

      for (let i = 0; i < 9; i++) {
        receive(active)
        await vi.advanceTimersByTimeAsync(3_000)
      }
      expect(publish).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(3, active)
      for (let i = 0; i < 40; i++) {
        receive(active)
        await vi.advanceTimersByTimeAsync(3_000)
      }
      expect(publish).toHaveBeenCalledTimes(5)
    })

    it.each(['only rejected', 'previously published'] as const)('distinguishes a matching notification for a payload that was %s', async previous => {
      const active = [{ jid: bob, archived: false }, baseline[1]]
      const { finish, publish } = start()
      if (previous === 'previously published') {
        chatStore.getState().unarchiveConversation(bob)
        await vi.advanceTimersByTimeAsync(3_000)
        receive(baseline)
      }
      publish.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { name: 'StanzaError' }))
      chatStore.getState().unarchiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      chatStore.getState().archiveConversation(bob)
      chatStore.getState().unarchiveConversation(bob)
      finish()
      receive(active)
      receive(baseline)
      expect(archived(bob)).toBe(previous === 'only rejected')
    })

    it.each(['before', 'after'] as const)('uses the read requested %s the lost reply only if it resolves the uncertainty', async when => {
      const active = [{ jid: bob, archived: false }, baseline[1]]
      const { finish, publish } = start(active)
      let loseReply!: (error: Error) => void
      publish.mockReturnValueOnce(new Promise<void>((_, reject) => { loseReply = reject }))
      chatStore.getState().archiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(1, baseline)
      chatStore.getState().unarchiveConversation(bob)
      const readBeforeLoss = when === 'before' ? chatStore.getState().beginReconnectArchiveCapture() : undefined
      loseReply(new RequestTimeoutError(30_000))
      await vi.advanceTimersByTimeAsync(0)
      const read = readBeforeLoss ?? chatStore.getState().beginReconnectArchiveCapture()
      receive(active, read.readOrder)
      read.finish()
      finish()

      await vi.advanceTimersByTimeAsync(3_000)
      if (when === 'before') expect(publish).toHaveBeenNthCalledWith(2, active)
      else expect(publish).toHaveBeenCalledTimes(1)
    })

    it('does not republish a choice already confirmed by a current read that matches an older echo', async () => {
      const { finish, publish } = start()
      const active = [{ jid: bob, archived: false }, baseline[1]]
      chatStore.getState().unarchiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledExactlyOnceWith(active)
      const capture = chatStore.getState().beginReconnectArchiveCapture()
      receive(active, capture.readOrder)
      chatStore.getState().archiveConversation(bob)
      chatStore.getState().unarchiveConversation(bob)
      capture.finish()
      finish()

      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledTimes(1)
      receive(baseline)
      expect(archived(bob)).toBe(true)
    })

    it.each(['before', 'after'] as const)('protects the latest tap from older echoes arriving %s IQ acknowledgement', async (when) => {
      const { finish, publish } = start()
      let completeFirst!: () => void
      let completeSecond!: () => void
      publish.mockReturnValueOnce(new Promise<void>(resolve => { completeFirst = resolve }))
      publish.mockReturnValueOnce(new Promise<void>(resolve => { completeSecond = resolve }))
      const first = [{ jid: bob, archived: false }, baseline[1]]
      const second = [...baseline, { jid: dave, archived: false }]
      chatStore.getState().unarchiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(1, first)
      chatStore.getState().archiveConversation(bob)
      chatStore.getState().addConversation({ id: dave, name: 'Dave', type: 'chat', unreadCount: 0 })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(2, second)
      chatStore.getState().unarchiveConversation(bob)
      finish()

      if (when === 'after') {
        completeFirst()
        completeSecond()
        await vi.advanceTimersByTimeAsync(0)
      }
      receive(first)
      receive(second)
      receive([second[0], { jid: carol, archived: true }, second[2]])
      expect(archived(bob)).toBe(false)
      expect(archived(carol)).toBe(true)
      if (when === 'before') {
        completeFirst()
        completeSecond()
      }

      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenNthCalledWith(3, [{ jid: bob, archived: false }, { jid: carol, archived: true }, second[2]])
    })
  })

  describe('disconnect handling', () => {
    it('should cancel pending timer on disconnect', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      // Add a conversation (starts debounce timer)
      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })

      // Disconnect before debounce fires
      await vi.advanceTimersByTimeAsync(1_000)
      connectionStore.getState().setStatus('disconnected')

      // Advance past original debounce time
      await vi.advanceTimersByTimeAsync(5_000)

      // Should not have published because disconnect cancelled the timer
      expect((mockClient as any).internal.conversationSync.publishConversations).not.toHaveBeenCalled()
    })

    it('should not publish when disconnected even if timer fires', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })

      // Go offline
      connectionStore.getState().setStatus('disconnected')

      // Advance past debounce
      await vi.advanceTimersByTimeAsync(5_000)

      expect((mockClient as any).internal.conversationSync.publishConversations).not.toHaveBeenCalled()
    })
  })

  describe('reconnect cycle', () => {
    it('should re-enable publishing after disconnect and reconnect', async () => {
      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      // First session
      simulateFreshSession(mockClient)

      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })

      await vi.advanceTimersByTimeAsync(3_000)
      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)

      // Disconnect
      connectionStore.getState().setStatus('disconnected')

      // Reconnect
      simulateFreshSession(mockClient)

      // Add another conversation
      chatStore.getState().addConversation({
        id: 'bob@example.com', name: 'Bob', type: 'chat', unreadCount: 0,
      })

      await vi.advanceTimersByTimeAsync(3_000)
      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(2)
    })
  })

  describe('error handling', () => {
    it('should not crash if publish fails', async () => {
      ;(mockClient as any).internal.conversationSync.publishConversations.mockRejectedValue(
        new Error('network error')
      )

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupConversationSyncSideEffects(mockClient)

      simulateFreshSession(mockClient)

      chatStore.getState().addConversation({
        id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0,
      })

      await vi.advanceTimersByTimeAsync(3_000)

      // Should not throw — error is silently caught
      expect((mockClient as any).internal.conversationSync.publishConversations).toHaveBeenCalledTimes(1)
    })
  })
})
