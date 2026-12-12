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
    ;(mockClient as any).internal.refreshConversationList = vi.fn().mockResolvedValue(false)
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

  it('does not let the acknowledgement replace a live baseline received during a write', async () => {
    const publish = vi.mocked(mockClient.internal.conversationSync.publishConversations)
    let complete!: () => void
    publish.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve }))
    cleanup = setupConversationSyncSideEffects(mockClient)
    simulateFreshSession(mockClient)
    chatStore.getState().addConversation({ id: 'alice@example.com', name: 'Alice', type: 'chat', unreadCount: 0 })
    await vi.advanceTimersByTimeAsync(3_000)
    mockClient._emit('conversationListReady', [])
    complete()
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
    const baseline = [{ jid: bob, archived: true }, { jid: carol, archived: false }]
    const active = [{ jid: bob, archived: false }, baseline[1]]
    const archived = (id: string) => chatStore.getState().isArchived(id)
    const timeout = new RequestTimeoutError(30_000)
    function receive(list: typeof baseline, source?: 'reconnect' | 'readback') {
      chatStore.getState().mergeServerConversations(list.map(({ jid, archived }) => ({ id: jid, name: jid, type: 'chat', archived })), source === 'readback' ? true : undefined)
      mockClient._emit('conversationListReady', list, source)
    }
    function start(list = baseline) {
      cleanup = setupConversationSyncSideEffects(mockClient)
      simulateFreshSession(mockClient, list)
      receive(list, 'reconnect')
      const { finish } = chatStore.getState().beginReconnectArchiveCapture()
      return {
        finish,
        publish: vi.mocked(mockClient.internal.conversationSync.publishConversations),
        read: vi.mocked(mockClient.internal.refreshConversationList),
      }
    }

    it('releases a choice that returned to the authoritative flag without publishing', async () => {
      const { finish, publish, read } = start()
      chatStore.getState().unarchiveConversation(bob)
      chatStore.getState().archiveConversation(bob)
      finish()

      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
      receive(active)
      expect(archived(bob)).toBe(false)
    })

    it('serializes changes and folds a newer tap and an untouched remote archive into the next write', async () => {
      const { finish, publish, read } = start()
      let complete!: () => void
      publish.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve }))
      const remote = [active[0], { jid: carol, archived: true }]
      read.mockImplementationOnce(async () => { receive(remote, 'readback'); return true })
      chatStore.getState().unarchiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledExactlyOnceWith(active)
      chatStore.getState().archiveConversation(bob)
      finish()
      receive(remote)
      expect(archived(bob)).toBe(true)
      expect(archived(carol)).toBe(true)
      await vi.advanceTimersByTimeAsync(12_000)
      expect(publish).toHaveBeenCalledTimes(1)
      expect(read).not.toHaveBeenCalled()

      complete()
      await vi.advanceTimersByTimeAsync(6_000)
      expect(read).toHaveBeenCalledExactlyOnceWith('readback')
      expect(publish).toHaveBeenNthCalledWith(2, [baseline[0], remote[1]])
      receive(active)
      expect(archived(bob)).toBe(false)
    })

    it.each(['queued local Archive', 'remote Archive before echo', 'remote Archive before a mixed readback'] as const)(
      'carries a %s across the actual sent replacement', async change => {
        const { finish, publish, read } = start()
        const mixedReadback = change === 'remote Archive before a mixed readback'
        const dave = { jid: 'dave@example.com', archived: true }
        const wanted = [active[0], { jid: carol, archived: true }]
        if (mixedReadback) wanted.push(dave)
        let server = baseline
        let commitFirst!: () => void
        publish.mockImplementationOnce(list => new Promise(resolve => {
          commitFirst = () => {
            server = list
            if (!mixedReadback) receive(server)
            resolve()
          }
        })).mockImplementation(async list => { server = list })
        read.mockImplementation(async () => {
          if (mixedReadback) server = [...server, dave]
          receive(server, 'readback')
          return true
        })

        chatStore.getState().unarchiveConversation(bob)
        finish()
        await vi.advanceTimersByTimeAsync(3_000)
        expect(publish).toHaveBeenCalledExactlyOnceWith(active)
        if (change === 'queued local Archive') {
          chatStore.getState().archiveConversation(carol)
          receive(baseline)
        } else {
          server = [baseline[0], wanted[1]]
          receive(server)
        }
        expect(archived(carol)).toBe(true)
        await vi.advanceTimersByTimeAsync(3_000)
        expect(publish).toHaveBeenCalledTimes(1)

        commitFirst()
        expect(server).toEqual(active)
        expect(archived(carol)).toBe(true)
        await vi.advanceTimersByTimeAsync(3_000)
        expect(read).toHaveBeenCalledExactlyOnceWith('readback')
        expect(archived(carol)).toBe(true)
        if (mixedReadback) expect(archived(dave.jid)).toBe(true)
        await vi.advanceTimersByTimeAsync(3_000)
        expect(publish).toHaveBeenNthCalledWith(2, wanted)
        expect(server).toEqual(wanted)
        expect(archived(bob)).toBe(false)
        receive(active)
        expect(archived(carol)).toBe(false)
      },
    )

    it.each(['alone', 'with another flag still pending'] as const)('applies a remote reversal immediately after readback confirms an Archive %s', async mode => {
      const otherPending = mode !== 'alone'
      const dave = { jid: 'dave@example.com', archived: false }
      const carolArchived = { jid: carol, archived: true }
      const initial = otherPending ? [...baseline, dave] : baseline
      const { finish, publish, read } = start(initial)
      let server = initial
      let sent = initial
      let complete!: () => void
      publish.mockImplementationOnce(list => new Promise(resolve => {
        sent = list
        complete = () => resolve()
      })).mockImplementation(async list => { server = list })
      read.mockImplementationOnce(async () => {
        server = [sent[0], carolArchived, ...sent.slice(2)]
        receive(server, 'readback')
        return true
      })

      chatStore.getState().unarchiveConversation(bob)
      finish()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledExactlyOnceWith(otherPending ? [...active, dave] : active)
      receive([baseline[0], carolArchived, ...(otherPending ? [{ ...dave, archived: true }] : [])])
      expect(archived(carol)).toBe(true)
      complete()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(read).toHaveBeenCalledExactlyOnceWith('readback')
      expect(publish).toHaveBeenCalledTimes(1)

      server = sent
      receive(server)
      expect(archived(carol)).toBe(false)
      if (otherPending) expect(archived(dave.jid)).toBe(true)
      await vi.advanceTimersByTimeAsync(3_000)
      if (otherPending) expect(publish).toHaveBeenNthCalledWith(2, [...active, { ...dave, archived: true }])
      else expect(publish).toHaveBeenCalledTimes(1)
      expect(server).toEqual(otherPending ? [...active, { ...dave, archived: true }] : active)
    })

    it('does not let the first Unarchive reply or echo confirm the newest Unarchive tap', async () => {
      const { finish, publish, read } = start()
      let complete!: () => void
      publish.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve }))
      read.mockImplementationOnce(async () => { receive(baseline, 'readback'); return true })
      chatStore.getState().unarchiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      chatStore.getState().archiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledExactlyOnceWith(active)
      chatStore.getState().unarchiveConversation(bob)
      finish()
      receive(active)
      complete()
      await vi.advanceTimersByTimeAsync(0)

      receive(baseline)
      expect(archived(bob)).toBe(false)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(read).toHaveBeenCalledExactlyOnceWith('readback')
      expect(publish).toHaveBeenNthCalledWith(2, active)
    })

    it('reads back a matching notification rather than finishing the choice on an ambiguous echo', async () => {
      const { finish, publish, read } = start()
      chatStore.getState().unarchiveConversation(bob)
      finish()
      receive(active)
      read.mockImplementationOnce(async () => { receive(active, 'readback'); return true })
      await vi.advanceTimersByTimeAsync(3_000)
      expect(read).toHaveBeenCalledExactlyOnceWith('readback')
      expect(publish).not.toHaveBeenCalled()
      receive(baseline)
      expect(archived(bob)).toBe(true)
    })

    it.each(['committed', 'not committed', 'rejected'] as const)('checks a %s Archive before deduplicating the next Unarchive', async outcome => {
      const { finish, publish, read } = start(active)
      let server = active
      let failArchive!: (error: Error) => void
      publish.mockImplementationOnce(async list => {
        if (outcome === 'committed') server = list
        await new Promise<void>((_, reject) => { failArchive = reject })
      }).mockImplementation(async list => { server = list })
      read.mockImplementation(async () => { receive(server, 'readback'); return true })
      chatStore.getState().archiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(publish).toHaveBeenCalledExactlyOnceWith(baseline)
      chatStore.getState().unarchiveConversation(bob)
      finish()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(read).not.toHaveBeenCalled()
      const rejection = Object.assign(new Error('forbidden'), { name: 'StanzaError' })
      failArchive(outcome === 'rejected' ? rejection : timeout)
      await vi.advanceTimersByTimeAsync(33_000)

      expect(server).toEqual(active)
      if (outcome === 'rejected') expect(read).not.toHaveBeenCalled()
      else expect(read).toHaveBeenCalledExactlyOnceWith('readback')
      if (outcome === 'committed') expect(publish).toHaveBeenNthCalledWith(2, active)
      else expect(publish).toHaveBeenCalledTimes(1)
      receive(baseline)
      expect(archived(bob)).toBe(true)
    })

    it('deduplicates a matching list after a lost reply when no reconnect choice needs protection', async () => {
      const { finish, publish, read } = start(active)
      finish()
      publish.mockRejectedValueOnce(timeout)
      chatStore.getState().archiveConversation(bob)
      await vi.advanceTimersByTimeAsync(3_000)
      receive(active)
      await vi.advanceTimersByTimeAsync(33_000)
      expect(publish).toHaveBeenCalledExactlyOnceWith(baseline)
      expect(read).not.toHaveBeenCalled()
    })

    it('does not shorten or refill the bounded retry sequence when identical notifications arrive', async () => {
      const { finish, publish, read } = start()
      publish.mockRejectedValue(timeout)
      read.mockImplementation(async () => { receive(baseline, 'readback'); return true })
      chatStore.getState().unarchiveConversation(bob)
      finish()
      await vi.advanceTimersByTimeAsync(3_000)
      for (let i = 0; i < 9; i++) {
        receive(baseline)
        await vi.advanceTimersByTimeAsync(3_000)
      }
      expect(read).not.toHaveBeenCalled()
      expect(publish).toHaveBeenCalledExactlyOnceWith(active)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(read).toHaveBeenCalledExactlyOnceWith('readback')
      for (let i = 0; i < 50; i++) {
        receive(baseline)
        await vi.advanceTimersByTimeAsync(3_000)
      }
      expect(publish).toHaveBeenCalledTimes(4)
      expect(read).toHaveBeenCalledTimes(3)
      expect(archived(bob)).toBe(false)
    })

    it.each(['resumed', 'fresh'] as const)('checks an interrupted write again after a %s session starts', async session => {
      const { finish, publish, read } = start()
      let complete!: () => void
      publish.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve }))
      read.mockImplementationOnce(async () => { receive(baseline, 'readback'); return true })
      chatStore.getState().unarchiveConversation(bob)
      finish()
      await vi.advanceTimersByTimeAsync(3_000)
      connectionStore.getState().setStatus('disconnected')
      if (session === 'resumed') {
        simulateSmResumption(mockClient)
        receive(active)
      } else {
        simulateFreshSession(mockClient, active)
        receive(active, 'reconnect')
      }
      await vi.advanceTimersByTimeAsync(3_000)
      expect(read).not.toHaveBeenCalled()
      expect(publish).toHaveBeenCalledExactlyOnceWith(active)
      complete()
      await vi.advanceTimersByTimeAsync(0)
      receive(baseline)
      expect(archived(bob)).toBe(false)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(read).toHaveBeenCalledExactlyOnceWith('readback')
      expect(publish).toHaveBeenNthCalledWith(2, active)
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
