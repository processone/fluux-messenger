import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { roomStore, _resetRoomArchiveSavesForTesting, _resetRoomReadStateForTesting } from './roomStore'
import { subscribeDiagnostics } from '../diagnostics/channel'
import { connectionStore } from './connectionStore'
import type { Room, RoomMessage, RoomMetadata } from '../core/types'
import { resolveNotifyLevel } from '../core/notifyLevel'
import { isNoLocalStore } from '../core/types/message-internal'
import { createRoom, createMessage, roomWindow } from './roomStore.testHelpers'
import { makeReadPointer, type ReadPointer } from './shared/readPointer'
import {
  flush as flushThrottledStorage,
  _resetForTesting as _resetThrottledStorageForTesting,
} from './shared/throttledStorage'
import { _resetStorageScopeForTesting, setStorageScopeJid, getStorageScopeJid } from '../utils/storageScope'
import { setResidentWindowSize } from './shared/residentWindow'
import { getMAMQueryState } from './shared/mamState'
import { ignoreStore } from './ignoreStore'
import { _clearAllTransientForTesting, transientCounts } from './shared/transientUnread'
import { _clearRetractedIdentitiesForTesting } from '../utils/retractedIdentities'
import {
  reportViewport,
  currentViewportGeneration,
  _clearAllViewportEvidenceForTesting,
  type EvidenceKey,
} from './shared/viewportEvidence'

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {}
  return {
    getItem: vi.fn((key: string) => store[key] || null),
    setItem: vi.fn((key: string, value: string) => {
      store[key] = value
    }),
    removeItem: vi.fn((key: string) => {
      delete store[key]
    }),
    clear: vi.fn(() => {
      store = {}
    }),
    get _store() {
      return store
    },
  }
})()

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
})

// Mock messageCache to verify IndexedDB operations
vi.mock('../utils/messageCache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/messageCache')>()
  const roomGetMessages = vi.fn().mockResolvedValue([])
  return {
    ...actual,
    isMessageCacheAvailable: vi.fn().mockReturnValue(true),
    saveMessage: vi.fn().mockResolvedValue(undefined),
    saveMessageWithResult: vi.fn().mockResolvedValue(true),
    saveMessages: vi.fn().mockResolvedValue(true),
    getMessages: roomGetMessages,
    // The typed read serves what roomGetMessages is mocked to return, as a readable cache.
    readMessages: vi.fn((...args: Parameters<typeof actual.readMessages>) =>
      roomGetMessages(...args).then((value: RoomMessage[]) => ({ status: 'ok' as const, value }))),
    getMessagesAround: vi.fn().mockResolvedValue([]),
    updateMessage: vi.fn().mockResolvedValue(undefined),
    updateMessageWithResult: vi.fn().mockResolvedValue('updated'),
    deleteConversationMessages: vi.fn().mockResolvedValue(undefined),
  }
})

// Import the mocked module for assertions
import * as messageCache from '../utils/messageCache'
import * as searchIndex from '../utils/searchIndex'
import { exactPosition } from './shared/readState'

/**
 * The durable half of a retraction resolves the identity ladder before it writes,
 * so its cache calls land a few microtasks after the synchronous store update.
 */
async function flushRetractionStorage(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

/**
 * Simulate the view reporting "genuinely at the live edge" for the
 * CURRENT activation generation — mirrors what `RoomView`'s `reportLiveEdge`
 * callback does in the real app after `setActiveRoom` runs. Requires the REAL
 * `setActiveRoom` to have run first (it is the sole caller of
 * `beginViewportGeneration`) — a raw `roomStore.setState({ activeRoomJid })`
 * bypass never begins a generation, so a report against it is (correctly)
 * rejected as stale/unknown.
 */
function reportAtLiveEdge(roomJid: string): void {
  const key: EvidenceKey = { kind: 'room', entityId: roomJid, accountScope: getStorageScopeJid() ?? '' }
  reportViewport(key, currentViewportGeneration(key), 'at-edge')
}


describe('roomStore', () => {
  beforeEach(() => {
    _resetStorageScopeForTesting()
    // Persisted room maps are throttled per key (leading + trailing, 1000 ms).
    // A window left open by the previous test would coalesce this test's FIRST
    // write and leave the assertions reading a stale row.
    _resetThrottledStorageForTesting()
    // Room read state is durable (#1081): wiping roomMeta below is not enough,
    // or the next addRoom restores the previous test's pointer from storage.
    _resetRoomReadStateForTesting()
    // Reset store state before each test
    roomStore.setState({
      rooms: new Map(),
      roomEntities: new Map(),
      roomMeta: new Map(),
      roomRuntime: new Map(), messages: new Map(), lastArrivedMessage: new Map(), windowAtLiveEdge: new Map(),
      activeRoomJid: null,
      drafts: new Map(),
      mamQueryStates: new Map(),
      roomGaps: new Map(),
      roomCoverage: new Map(),
    })
    vi.clearAllMocks()
    // clearAllMocks does NOT reset implementations: a test that mocks a
    // rejecting/false-resolving roomSaveMessages would leak it into every
    // later test. Re-assert the factory default here so ordering can't matter.
    vi.mocked(messageCache.saveMessages).mockResolvedValue(true)
    // A failed save poisons the per-room chain by design — drop it between tests.
    _resetRoomArchiveSavesForTesting()
    // The transient overlay is a module-level Map outside any store — several
    // fixtures below reuse the same room jid + message id across `it()`
    // blocks, which would otherwise resolve to an already-noted entry.
    _clearAllTransientForTesting()
    // Viewport evidence is ALSO a module-level Map outside any store —
    // same leakage risk across `it()` blocks reusing the same room jid.
    _clearAllViewportEvidenceForTesting()
  })

  describe('message eviction on deactivation (memory windowing)', () => {
    it('evicts the previous room messages from RAM when switching away, keeping meta', () => {
      const roomA = 'a@conference.example.com'
      const roomB = 'b@conference.example.com'
      const msgs = [
        createMessage('m1', roomA, 'nick', 'hello'),
        createMessage('m2', roomA, 'nick', 'world'),
      ]
      roomStore.getState().addRoom(createRoom(roomA, { joined: true, lastMessage: msgs[1]
}), msgs)
      roomStore.getState().addRoom(createRoom(roomB, { joined: true }))
      roomStore.setState({ activeRoomJid: roomA })

      // Sanity: A is resident before switching away.
      expect(roomStore.getState().messages.get(roomA)).toHaveLength(2)

      roomStore.getState().setActiveRoom(roomB)

      // A's messages are evicted from both mirrors (rooms + roomRuntime)...
      expect(roomStore.getState().messages.get(roomA)).toEqual([])
      expect(roomWindow(roomA)).toEqual([])
      // ...but its sidebar preview / identity are preserved.
      expect(roomStore.getState().rooms.get(roomA)?.lastMessage).toEqual(msgs[1])
      expect(roomStore.getState().rooms.get(roomA)?.joined).toBe(true)
      expect(roomStore.getState().activeRoomJid).toBe(roomB)
    })

    it('keeps the newly-activated room messages resident', () => {
      const roomA = 'a@conference.example.com'
      const msgs = [createMessage('m1', roomA, 'nick', 'hello')]
      roomStore.getState().addRoom(createRoom(roomA, { joined: true
}), msgs)
      roomStore.setState({ activeRoomJid: null })

      // Activating A (no previous active room) must not evict A.
      roomStore.getState().setActiveRoom(roomA)

      expect(roomStore.getState().messages.get(roomA)).toHaveLength(1)
      expect(roomStore.getState().activeRoomJid).toBe(roomA)
    })
  })

  describe('addRoom', () => {
    it('should add a room to the store', () => {
      const room = createRoom('test@conference.example.com')

      roomStore.getState().addRoom(room)

      expect(roomStore.getState().rooms.size).toBe(1)
      expect(roomStore.getState().rooms.get('test@conference.example.com')).toBeDefined()
    })

    it('should preserve existing rooms when adding new ones', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com'))

      expect(roomStore.getState().rooms.size).toBe(2)
    })
  })

  describe('supportsModeration entity propagation (F3 / XEP-0425)', () => {
    it('propagates supportsModeration to the room entity on addRoom', () => {
      roomStore.getState().addRoom({ ...createRoom('mod@conference.example.com'), supportsModeration: true })
      expect(roomStore.getState().roomEntities.get('mod@conference.example.com')?.supportsModeration).toBe(true)
    })

    it('updates supportsModeration on the entity via updateRoom', () => {
      roomStore.getState().addRoom({ ...createRoom('mod@conference.example.com'), supportsModeration: undefined })
      roomStore.getState().updateRoom('mod@conference.example.com', { supportsModeration: false })
      expect(roomStore.getState().roomEntities.get('mod@conference.example.com')?.supportsModeration).toBe(false)
    })
  })

  describe('anonymity flag entity propagation (F6)', () => {
    it('propagates isNonAnonymous/isPrivate to the room entity on addRoom', () => {
      roomStore.getState().addRoom({ ...createRoom('r@conference.example.com'), isNonAnonymous: true, isPrivate: false })
      const entity = roomStore.getState().roomEntities.get('r@conference.example.com')
      expect(entity?.isNonAnonymous).toBe(true)
      expect(entity?.isPrivate).toBe(false)
    })

    it('updates isNonAnonymous/isPrivate on the entity via updateRoom', () => {
      roomStore.getState().addRoom(createRoom('r@conference.example.com'))
      roomStore.getState().updateRoom('r@conference.example.com', { isNonAnonymous: true, isPrivate: true })
      const entity = roomStore.getState().roomEntities.get('r@conference.example.com')
      expect(entity?.isNonAnonymous).toBe(true)
      expect(entity?.isPrivate).toBe(true)
    })
  })

  describe('updateRoom', () => {
    it('should update an existing room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { name: 'Test' }))

      roomStore.getState().updateRoom('test@conference.example.com', { name: 'Updated Name' })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.name).toBe('Updated Name')
    })

    it('should not create a room if it does not exist', () => {
      roomStore.getState().updateRoom('nonexistent@conference.example.com', { name: 'Test' })

      expect(roomStore.getState().rooms.size).toBe(0)
    })

    it('should clear occupants when rejoining a room (prevents stale data)', () => {
      // Setup: room with existing occupants from previous session
      const staleOccupants = new Map([
        ['alice', { nick: 'alice', affiliation: 'member' as const, role: 'participant' as const }],
        ['bob', { nick: 'bob', affiliation: 'member' as const, role: 'participant' as const }],
      ])
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        occupants: staleOccupants,
        selfOccupant: { nick: 'me', affiliation: 'member' as const, role: 'participant' as const },
        typingUsers: new Set(['alice']),
      }))

      // Verify stale data exists
      const roomBefore = roomStore.getState().rooms.get('test@conference.example.com')
      expect(roomBefore?.occupants.size).toBe(2)
      expect(roomBefore?.selfOccupant).toBeDefined()
      expect(roomBefore?.typingUsers.size).toBe(1)

      // When rejoining, clear occupants (as XMPPClient.joinRoom does)
      roomStore.getState().updateRoom('test@conference.example.com', {
        isJoining: true,
        occupants: new Map(),
        selfOccupant: undefined,
        typingUsers: new Set(),
      })

      // Verify occupants are cleared
      const roomAfter = roomStore.getState().rooms.get('test@conference.example.com')
      expect(roomAfter?.occupants.size).toBe(0)
      expect(roomAfter?.selfOccupant).toBeUndefined()
      expect(roomAfter?.typingUsers.size).toBe(0)
      expect(roomAfter?.isJoining).toBe(true)
    })
  })

  describe('removeRoom', () => {
    it('should remove a room from the store', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().removeRoom('test@conference.example.com')

      expect(roomStore.getState().rooms.size).toBe(0)
    })

    it('removes the room arrival with the room', () => {
      const roomJid = 'test@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid))
      roomStore.getState().addMessage(
        roomJid,
        createMessage('msg1', roomJid, 'alice', 'Hello!'),
        { isLiveArrival: true },
      )
      expect(roomStore.getState().lastArrivedMessage.has(roomJid)).toBe(true)

      roomStore.getState().removeRoom(roomJid)

      expect(roomStore.getState().lastArrivedMessage.has(roomJid)).toBe(false)
    })

    it('purges the removed room from the search index', () => {
      const purge = vi.spyOn(searchIndex, 'removeConversation').mockResolvedValue()
      try {
        roomStore.getState().addRoom(createRoom('test@conference.example.com'))
        roomStore.getState().removeRoom('test@conference.example.com')
        expect(purge).toHaveBeenCalledWith('room', 'test@conference.example.com')
      } finally { purge.mockRestore() }
    })
  })

  describe('setRoomJoined', () => {
    it('should update the joined status of a room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: false }))

      roomStore.getState().setRoomJoined('test@conference.example.com', true)

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.joined).toBe(true)
    })
  })

  // ==================== Bookmark Tests ====================

  describe('setBookmark', () => {
    it('should create a new room from bookmark if room does not exist', () => {
      roomStore.getState().setBookmark('newroom@conference.example.com', {
        name: 'New Room',
        nick: 'mynick',
        autojoin: true,
        password: 'secret',
      })

      const room = roomStore.getState().rooms.get('newroom@conference.example.com')
      expect(room).toBeDefined()
      expect(room?.name).toBe('New Room')
      expect(room?.nickname).toBe('mynick')
      expect(room?.isBookmarked).toBe(true)
      expect(room?.autojoin).toBe(true)
      expect(room?.password).toBe('secret')
      expect(room?.joined).toBe(false)
      expect(roomWindow('newroom@conference.example.com')).toEqual([])
      expect(room?.unreadCount).toBe(0)
    })

    it('should update existing room with bookmark info', () => {
      // First add a room that was joined manually
      roomStore.getState().addRoom(createRoom('existing@conference.example.com', {
        name: 'Existing Room',
        nickname: 'oldnick',
        joined: true,
        isBookmarked: false,
      }))

      // Now bookmark it
      roomStore.getState().setBookmark('existing@conference.example.com', {
        name: 'Bookmarked Name',
        nick: 'newnick',
        bookmarkNick: 'newnick',
        autojoin: true,
      })

      const room = roomStore.getState().rooms.get('existing@conference.example.com')
      expect(room?.name).toBe('Bookmarked Name')
      // Fluux is still in the room as oldnick: presence, leaving and its own
      // messages use that nickname, so the bookmark's is recorded beside it.
      expect(room?.nickname).toBe('oldnick')
      expect(roomStore.getState().roomEntities.get('existing@conference.example.com')?.nickname).toBe('oldnick')
      expect(room?.bookmarkNick).toBe('newnick')
      expect(room?.isBookmarked).toBe(true)
      expect(room?.autojoin).toBe(true)
      expect(room?.joined).toBe(true) // Should preserve joined status
    })

    it('should join a room it is not in with the bookmark nickname', () => {
      roomStore.getState().addRoom(createRoom('existing@conference.example.com', {
        nickname: 'oldnick',
        isBookmarked: true,
      }))

      roomStore.getState().setBookmark('existing@conference.example.com', {
        name: 'Existing Room',
        nick: 'newnick',
        bookmarkNick: 'newnick',
      })

      const room = roomStore.getState().rooms.get('existing@conference.example.com')
      expect(room?.nickname).toBe('newnick')
      expect(room?.bookmarkNick).toBe('newnick')
    })

    it('should use existing name if bookmark name is empty', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        name: 'Original Name',
      }))

      roomStore.getState().setBookmark('test@conference.example.com', {
        name: '',
        nick: 'nick',
      })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.name).toBe('Original Name')
    })

    it('should use existing nickname if bookmark nick is empty', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        nickname: 'originalnick',
      }))

      roomStore.getState().setBookmark('test@conference.example.com', {
        name: 'Test',
        nick: '',
      })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.nickname).toBe('originalnick')
    })
  })

  describe('removeBookmark', () => {
    it('should remove bookmark flag from joined room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
        isBookmarked: true,
        autojoin: true,
        password: 'secret',
      }))

      roomStore.getState().removeBookmark('test@conference.example.com')

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room).toBeDefined() // Room should still exist
      expect(room?.isBookmarked).toBe(false)
      expect(room?.autojoin).toBeUndefined()
      expect(room?.password).toBeUndefined()
      expect(room?.joined).toBe(true) // Should still be joined
    })

    it('should remove room entirely if not joined and no longer bookmarked', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: false,
        isBookmarked: true,
      }))

      roomStore.getState().removeBookmark('test@conference.example.com')

      expect(roomStore.getState().rooms.get('test@conference.example.com')).toBeUndefined()
      expect(roomStore.getState().rooms.size).toBe(0)
    })

    it('should do nothing if room does not exist', () => {
      roomStore.getState().removeBookmark('nonexistent@conference.example.com')

      expect(roomStore.getState().rooms.size).toBe(0)
    })

    it('should clear notifyAllPersistent when removing bookmark', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
        isBookmarked: true,
      }))
      // Set persistent notify
      roomStore.getState().setNotifyAll('test@conference.example.com', true, true)

      roomStore.getState().removeBookmark('test@conference.example.com')

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAllPersistent).toBeUndefined()
    })
  })

  describe('setNotifyAll', () => {
    it('should set session-only notifyAll when persistent is false', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))

      roomStore.getState().setNotifyAll('test@conference.example.com', true, false)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAll).toBe(true)
      expect(room?.notifyAllPersistent).toBeUndefined()
    })

    it('should set persistent notifyAll when persistent is true', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))

      roomStore.getState().setNotifyAll('test@conference.example.com', true, true)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAll).toBeUndefined()
      expect(room?.notifyAllPersistent).toBe(true)
    })

    it('should toggle session-only notifyAll off', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))

      roomStore.getState().setNotifyAll('test@conference.example.com', true, false)
      roomStore.getState().setNotifyAll('test@conference.example.com', false, false)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAll).toBe(false)
    })

    it('should toggle persistent notifyAll off', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))

      roomStore.getState().setNotifyAll('test@conference.example.com', true, true)
      roomStore.getState().setNotifyAll('test@conference.example.com', false, true)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAllPersistent).toBe(false)
    })

    it('should not override persistent setting when setting session-only', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))

      // First set persistent
      roomStore.getState().setNotifyAll('test@conference.example.com', true, true)
      // Then set session-only
      roomStore.getState().setNotifyAll('test@conference.example.com', false, false)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      // Session-only should be set
      expect(room?.notifyAll).toBe(false)
      // Persistent should be preserved
      expect(room?.notifyAllPersistent).toBe(true)
    })
  })

  describe('setRoomJoined', () => {
    it('should reset session-only notifyAll when leaving room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))
      roomStore.getState().setNotifyAll('test@conference.example.com', true, false)

      roomStore.getState().setRoomJoined('test@conference.example.com', false)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAll).toBeUndefined()
    })

    it('should preserve persistent notifyAll when leaving room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
        isBookmarked: true,
      }))
      roomStore.getState().setNotifyAll('test@conference.example.com', true, true)

      roomStore.getState().setRoomJoined('test@conference.example.com', false)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAllPersistent).toBe(true)
    })

    it('should NOT set lastInteractedAt when joining room with messages', () => {
      // MUC history arrives before the join confirmation, so roomWindow('test@conference.example.com') may
      // already have content. But these are history messages, not user interaction.
      // Only setActiveRoom (user clicking) should set lastInteractedAt.
      const messageTime = new Date(Date.now() - 30 * 60 * 1000) // 30 minutes ago

      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: false,
      }), [{
        type: 'groupchat',
        id: 'msg1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'test@conference.example.com/user',
        roomJid: 'test@conference.example.com',
        nick: 'user',
        body: 'Hello',
        timestamp: messageTime,
        isOutgoing: false,
      }])

      roomStore.getState().setRoomJoined('test@conference.example.com', true)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      const meta = roomStore.getState().roomMeta.get('test@conference.example.com')

      // lastInteractedAt should remain undefined - sorting falls back to lastMessage.timestamp
      expect(room?.lastInteractedAt).toBeUndefined()
      expect(meta?.lastInteractedAt).toBeUndefined()
    })

    it('should NOT set lastInteractedAt when joining room with no messages', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: false,
      }))

      roomStore.getState().setRoomJoined('test@conference.example.com', true)

      const room = roomStore.getState().rooms.get('test@conference.example.com')

      expect(room?.lastInteractedAt).toBeUndefined()
    })

    it('should preserve existing lastInteractedAt when joining or leaving', () => {
      const interactionTime = new Date(Date.now() - 60 * 60 * 1000) // 1 hour ago

      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
        lastInteractedAt: interactionTime,
      }))

      // Leave
      roomStore.getState().setRoomJoined('test@conference.example.com', false)
      let room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.lastInteractedAt?.getTime()).toBe(interactionTime.getTime())

      // Rejoin
      roomStore.getState().setRoomJoined('test@conference.example.com', true)
      room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.lastInteractedAt?.getTime()).toBe(interactionTime.getTime())
    })
  })

  describe('setBookmark with a notify level', () => {
    it('should set notifyAllPersistent when bookmark has notify level all', () => {
      roomStore.getState().setBookmark('test@conference.example.com', {
        name: 'Test Room',
        nick: 'user',
        notifyLevel: 'all',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAllPersistent).toBe(true)
    })

    it('should update existing room notifyAllPersistent from bookmark', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))

      roomStore.getState().setBookmark('test@conference.example.com', {
        name: 'Test Room',
        nick: 'user',
        notifyLevel: 'all',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyAllPersistent).toBe(true)
    })

    it('should save Off from a bookmark pushed by another session, in room and metadata', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))

      roomStore.getState().setBookmark('test@conference.example.com', { name: 'Test Room', nick: 'user', notifyLevel: 'none' })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.notifyOffPersistent).toBe(true)
      expect(room?.notifyAllPersistent).toBe(false)
      expect(roomStore.getState().roomMeta.get('test@conference.example.com')?.notifyOffPersistent).toBe(true)
    })

    it('should clear Off when the bookmark is removed from a joined room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: true }))
      roomStore.getState().setBookmark('test@conference.example.com', { name: 'Test Room', nick: 'user', notifyLevel: 'none' })

      roomStore.getState().removeBookmark('test@conference.example.com')

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.notifyOffPersistent).toBeUndefined()
    })
  })

  describe('setNotifyLevel', () => {
    const JID = 'test@conference.example.com'
    beforeEach(() => {
      roomStore.getState().addRoom(createRoom(JID, { joined: true }))
    })

    it('a saved choice replaces the session choice', () => {
      roomStore.getState().setNotifyLevel(JID, 'all', false)
      roomStore.getState().setNotifyLevel(JID, 'none', true)

      const room = roomStore.getState().rooms.get(JID)
      expect(room?.notifyAll).toBeUndefined()
      expect(room?.notifyOff).toBeUndefined()
      expect(room?.notifyOffPersistent).toBe(true)
      expect(resolveNotifyLevel(room)).toBe('none')
    })

    it('a session choice overrides the saved one until the room is left', () => {
      roomStore.getState().setNotifyLevel(JID, 'none', true)
      roomStore.getState().setNotifyLevel(JID, 'all', false)
      expect(resolveNotifyLevel(roomStore.getState().rooms.get(JID))).toBe('all')

      roomStore.getState().setRoomJoined(JID, false)
      expect(resolveNotifyLevel(roomStore.getState().rooms.get(JID))).toBe('none')
    })
  })

  describe('setSelfOccupant', () => {
    it('should update nickname with server-reflected value', () => {
      // Add room with initial nickname (as stored when joining)
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
        nickname: 'MyNickname', // Initial case
      }))

      // Server reflects back with different case (some servers normalize)
      roomStore.getState().setSelfOccupant('test@conference.example.com', {
        nick: 'mynickname', // Server-reflected (different case)
        affiliation: 'member',
        role: 'participant',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      const entity = roomStore.getState().roomEntities.get('test@conference.example.com')

      // Nickname should be updated to match server's version
      expect(room?.nickname).toBe('mynickname')
      expect(entity?.nickname).toBe('mynickname')
      expect(room?.selfOccupant?.nick).toBe('mynickname')
    })

    it('should set selfOccupant correctly', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
        nickname: 'user',
      }))

      roomStore.getState().setSelfOccupant('test@conference.example.com', {
        nick: 'user',
        affiliation: 'owner',
        role: 'moderator',
        jid: 'me@example.com/resource',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.selfOccupant).toEqual({
        nick: 'user',
        affiliation: 'owner',
        role: 'moderator',
        jid: 'me@example.com/resource',
      })
    })
  })

  describe('joinedRooms', () => {
    it('should return only joined rooms', () => {
      roomStore.getState().addRoom(createRoom('joined1@conference.example.com', { joined: true }))
      roomStore.getState().addRoom(createRoom('joined2@conference.example.com', { joined: true }))
      roomStore.getState().addRoom(createRoom('notjoined@conference.example.com', { joined: false }))

      const joined = roomStore.getState().joinedRooms()

      expect(joined.length).toBe(2)
      expect(joined.map(r => r.jid)).toContain('joined1@conference.example.com')
      expect(joined.map(r => r.jid)).toContain('joined2@conference.example.com')
      expect(joined.map(r => r.jid)).not.toContain('notjoined@conference.example.com')
    })

    it('should return empty array when no rooms are joined', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { joined: false }))

      expect(roomStore.getState().joinedRooms()).toEqual([])
    })
  })

  describe('bookmarkedRooms', () => {
    it('should return only bookmarked rooms', () => {
      roomStore.getState().addRoom(createRoom('bookmarked1@conference.example.com', { isBookmarked: true }))
      roomStore.getState().addRoom(createRoom('bookmarked2@conference.example.com', { isBookmarked: true }))
      roomStore.getState().addRoom(createRoom('notbookmarked@conference.example.com', { isBookmarked: false }))

      const bookmarked = roomStore.getState().bookmarkedRooms()

      expect(bookmarked.length).toBe(2)
      expect(bookmarked.map(r => r.jid)).toContain('bookmarked1@conference.example.com')
      expect(bookmarked.map(r => r.jid)).toContain('bookmarked2@conference.example.com')
    })

    it('should return empty array when no rooms are bookmarked', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { isBookmarked: false }))

      expect(roomStore.getState().bookmarkedRooms()).toEqual([])
    })
  })

  describe('allRooms', () => {
    it('should return all rooms that are either bookmarked or joined', () => {
      roomStore.getState().addRoom(createRoom('joined@conference.example.com', {
        joined: true,
        isBookmarked: false,
      }))
      roomStore.getState().addRoom(createRoom('bookmarked@conference.example.com', {
        joined: false,
        isBookmarked: true,
      }))
      roomStore.getState().addRoom(createRoom('both@conference.example.com', {
        joined: true,
        isBookmarked: true,
      }))

      const all = roomStore.getState().allRooms()

      expect(all.length).toBe(3)
      expect(all.map(r => r.jid)).toContain('joined@conference.example.com')
      expect(all.map(r => r.jid)).toContain('bookmarked@conference.example.com')
      expect(all.map(r => r.jid)).toContain('both@conference.example.com')
    })

    it('should not include rooms that are neither joined nor bookmarked', () => {
      // This shouldn't happen in practice, but let's test the filter
      roomStore.getState().addRoom(createRoom('orphan@conference.example.com', {
        joined: false,
        isBookmarked: false,
      }))

      const all = roomStore.getState().allRooms()

      expect(all.length).toBe(0)
    })

    it('should return empty array when store is empty', () => {
      expect(roomStore.getState().allRooms()).toEqual([])
    })

    it('should sort rooms by lastInteractedAt (most recent first)', () => {
      const now = new Date()
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000)
      const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000)

      roomStore.getState().addRoom(createRoom('oldest@conference.example.com', {
        joined: true,
        lastInteractedAt: twoHoursAgo,
      }))
      roomStore.getState().addRoom(createRoom('newest@conference.example.com', {
        joined: true,
        lastInteractedAt: now,
      }))
      roomStore.getState().addRoom(createRoom('middle@conference.example.com', {
        joined: true,
        lastInteractedAt: oneHourAgo,
      }))

      const all = roomStore.getState().allRooms()

      expect(all.length).toBe(3)
      expect(all[0].jid).toBe('newest@conference.example.com')
      expect(all[1].jid).toBe('middle@conference.example.com')
      expect(all[2].jid).toBe('oldest@conference.example.com')
    })

    it('should fall back to lastMessage timestamp when lastInteractedAt is not set', () => {
      const now = new Date()
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000)

      roomStore.getState().addRoom(createRoom('with-interaction@conference.example.com', {
        joined: true,
        lastInteractedAt: oneHourAgo, // User opened 1 hour ago
      }))
      roomStore.getState().addRoom(createRoom('with-message@conference.example.com', {
        joined: true,
        // No lastInteractedAt - should use lastMessage timestamp
        lastMessage: {
          type: 'groupchat',
          id: 'msg1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          from: 'with-message@conference.example.com/user',
          roomJid: 'with-message@conference.example.com',
          nick: 'user',
          body: 'Hello',
          timestamp: now, // Recent message
          isOutgoing: false,
        },
      }))

      const all = roomStore.getState().allRooms()

      expect(all.length).toBe(2)
      // Room with recent message but no interaction should be first (fallback to lastMessage)
      expect(all[0].jid).toBe('with-message@conference.example.com')
      expect(all[1].jid).toBe('with-interaction@conference.example.com')
    })

    it('should move non-muted room to top when messages arrive', () => {
      const now = new Date()
      const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000)
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000)

      // Room-b was interacted with more recently
      roomStore.getState().addRoom(createRoom('room-a@conference.example.com', {
        joined: true,
        lastInteractedAt: twoHoursAgo,
      }))
      roomStore.getState().addRoom(createRoom('room-b@conference.example.com', {
        joined: true,
        lastInteractedAt: oneHourAgo,
      }))

      // New message arrives in non-active room-a — should bubble it to top
      roomStore.getState().addMessage('room-a@conference.example.com', {
        type: 'groupchat',
        id: 'new-msg',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'room-a@conference.example.com/otheruser',
        roomJid: 'room-a@conference.example.com',
        nick: 'otheruser',
        body: 'New message!',
        timestamp: now,
        isOutgoing: false,
      })

      const all = roomStore.getState().allRooms()
      expect(all[0].jid).toBe('room-a@conference.example.com')
      expect(all[0].lastInteractedAt?.getTime()).toBe(now.getTime())
      expect(all[1].jid).toBe('room-b@conference.example.com')
    })

    it('should NOT move muted room to top when messages arrive', () => {
      const now = new Date()
      const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000)
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000)

      // Room-a is muted, room-b is not
      roomStore.getState().addRoom(createRoom('room-a@conference.example.com', {
        joined: true,
        lastInteractedAt: twoHoursAgo,
        muted: true,
      }))
      roomStore.getState().addRoom(createRoom('room-b@conference.example.com', {
        joined: true,
        lastInteractedAt: oneHourAgo,
      }))

      // New message arrives in muted room-a — should NOT change order
      roomStore.getState().addMessage('room-a@conference.example.com', {
        type: 'groupchat',
        id: 'new-msg',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'room-a@conference.example.com/otheruser',
        roomJid: 'room-a@conference.example.com',
        nick: 'otheruser',
        body: 'New message!',
        timestamp: now,
        isOutgoing: false,
      })

      const all = roomStore.getState().allRooms()
      // Muted room stays in place
      expect(all[0].jid).toBe('room-b@conference.example.com')
      expect(all[1].jid).toBe('room-a@conference.example.com')
      expect(all[1].lastInteractedAt?.getTime()).toBe(twoHoursAgo.getTime())
    })

    it('should move muted room to top when user opens it', () => {
      const now = new Date()
      const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000)
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000)
      const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000)

      roomStore.getState().addRoom(createRoom('room-a@conference.example.com', {
        joined: true,
        lastInteractedAt: twoHoursAgo,
        muted: true,
      }), [{
        type: 'groupchat',
        id: 'msg1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'room-a@conference.example.com/user',
        roomJid: 'room-a@conference.example.com',
        nick: 'user',
        body: 'Recent message',
        timestamp: fiveMinAgo,
        isOutgoing: false,
      }])
      roomStore.getState().addRoom(createRoom('room-b@conference.example.com', {
        joined: true,
        lastInteractedAt: oneHourAgo,
      }))

      // Verify room-a is below room-b initially
      expect(roomStore.getState().allRooms()[0].jid).toBe('room-b@conference.example.com')

      // User opens the muted room — should update lastInteractedAt
      roomStore.getState().setActiveRoom('room-a@conference.example.com')

      const all = roomStore.getState().allRooms()
      expect(all[0].jid).toBe('room-a@conference.example.com')
      expect(all[0].lastInteractedAt?.getTime()).toBe(fiveMinAgo.getTime())
    })

    it('should move active room to top when message arrives', () => {
      const now = new Date()
      const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000)
      const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000)

      // Room-b was interacted with more recently
      roomStore.getState().addRoom(createRoom('room-a@conference.example.com', {
        joined: true,
        lastInteractedAt: twoHoursAgo,
      }))
      roomStore.getState().addRoom(createRoom('room-b@conference.example.com', {
        joined: true,
        lastInteractedAt: oneHourAgo,
      }))

      // Room-a is the active room
      roomStore.setState({ activeRoomJid: 'room-a@conference.example.com' })

      // New message arrives in active room-a
      roomStore.getState().addMessage('room-a@conference.example.com', {
        type: 'groupchat',
        id: 'new-msg',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'room-a@conference.example.com/otheruser',
        roomJid: 'room-a@conference.example.com',
        nick: 'otheruser',
        body: 'New message!',
        timestamp: now,
        isOutgoing: false,
      })

      const all = roomStore.getState().allRooms()
      // Active room should move to top because lastInteractedAt was updated
      expect(all[0].jid).toBe('room-a@conference.example.com')
      expect(all[0].lastInteractedAt?.getTime()).toBe(now.getTime())
      expect(all[1].jid).toBe('room-b@conference.example.com')
    })
  })

  describe('setActiveRoom lastInteractedAt', () => {
    it('should set lastInteractedAt to last message timestamp when room is opened', () => {
      const messageTime = new Date(Date.now() - 30 * 60 * 1000) // 30 minutes ago

      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
      }), [{
        type: 'groupchat',
        id: 'msg1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'test@conference.example.com/user',
        roomJid: 'test@conference.example.com',
        nick: 'user',
        body: 'Hello',
        timestamp: messageTime,
        isOutgoing: false,
      }])

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.lastInteractedAt).toBeUndefined()

      roomStore.getState().setActiveRoom('test@conference.example.com')

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      const meta = roomStore.getState().roomMeta.get('test@conference.example.com')

      // lastInteractedAt should be set to last message timestamp, not current time
      expect(room?.lastInteractedAt).toBeDefined()
      expect(room?.lastInteractedAt!.getTime()).toBe(messageTime.getTime())

      // Also check metadata is updated
      expect(meta?.lastInteractedAt).toBeDefined()
      expect(meta?.lastInteractedAt!.getTime()).toBe(messageTime.getTime())
    })

    it('should NOT set lastInteractedAt when room has no messages (prevents jumping to top)', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true, // No messages

      }), [])

      roomStore.getState().setActiveRoom('test@conference.example.com')

      const room = roomStore.getState().rooms.get('test@conference.example.com')

      // Should NOT set lastInteractedAt when no messages - this prevents rooms
      // from jumping to top when opened before messages have loaded
      expect(room?.lastInteractedAt).toBeUndefined()
    })

    it('should update lastInteractedAt on new message for non-muted room even when not active', () => {
      const oldMessageTime = new Date(Date.now() - 60 * 60 * 1000) // 1 hour ago
      const newMessageTime = new Date(Date.now() - 5 * 60 * 1000) // 5 minutes ago

      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        joined: true,
      }), [{
        type: 'groupchat',
        id: 'msg1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'test@conference.example.com/user',
        roomJid: 'test@conference.example.com',
        nick: 'user',
        body: 'Old message',
        timestamp: oldMessageTime,
        isOutgoing: false,
      }])

      // Open room first time
      roomStore.getState().setActiveRoom('test@conference.example.com')
      expect(roomStore.getState().rooms.get('test@conference.example.com')?.lastInteractedAt?.getTime()).toBe(oldMessageTime.getTime())

      // Close room
      roomStore.getState().setActiveRoom(null)

      // Add new message — non-muted room should update lastInteractedAt immediately
      roomStore.getState().addMessage('test@conference.example.com', {
        type: 'groupchat',
        id: 'msg2',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        from: 'test@conference.example.com/otheruser',
        roomJid: 'test@conference.example.com',
        nick: 'otheruser',
        body: 'New message',
        timestamp: newMessageTime,
        isOutgoing: false,
      })

      // lastInteractedAt should already reflect the new message
      expect(roomStore.getState().rooms.get('test@conference.example.com')?.lastInteractedAt?.getTime()).toBe(newMessageTime.getTime())
    })
  })

  describe('quickChatRooms', () => {
    it('should return only quick chat rooms', () => {
      roomStore.getState().addRoom(createRoom('quickchat1@conference.example.com', {
        joined: true,
        isQuickChat: true,
      }))
      roomStore.getState().addRoom(createRoom('quickchat2@conference.example.com', {
        joined: true,
        isQuickChat: true,
      }))
      roomStore.getState().addRoom(createRoom('regular@conference.example.com', {
        joined: true,
        isBookmarked: true,
        isQuickChat: false,
      }))

      const quickChats = roomStore.getState().quickChatRooms()

      expect(quickChats.length).toBe(2)
      expect(quickChats.map(r => r.jid)).toContain('quickchat1@conference.example.com')
      expect(quickChats.map(r => r.jid)).toContain('quickchat2@conference.example.com')
      expect(quickChats.map(r => r.jid)).not.toContain('regular@conference.example.com')
    })

    it('should return empty array when no quick chats exist', () => {
      roomStore.getState().addRoom(createRoom('regular@conference.example.com', {
        joined: true,
        isBookmarked: true,
      }))

      expect(roomStore.getState().quickChatRooms()).toEqual([])
    })

    it('should return empty array when store is empty', () => {
      expect(roomStore.getState().quickChatRooms()).toEqual([])
    })

    it('should include quick chats regardless of joined state', () => {
      // Quick chats should always be joined, but test the filter works on isQuickChat
      roomStore.getState().addRoom(createRoom('quickchat@conference.example.com', {
        joined: true,
        isQuickChat: true,
      }))

      const quickChats = roomStore.getState().quickChatRooms()

      expect(quickChats.length).toBe(1)
      expect(quickChats[0].isQuickChat).toBe(true)
    })
  })

  // ==================== Message Tests ====================

  describe('addMessage', () => {
    it('publishes only accepted live arrivals', () => {
      const roomJid = 'test@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid))
      const message = createMessage('msg1', roomJid, 'alice', 'Hello!')

      roomStore.getState().addMessage(roomJid, message, { isLiveArrival: true })

      const afterArrival = roomStore.getState().lastArrivedMessage
      expect(afterArrival.get(roomJid)).toEqual(message)

      roomStore.getState().addMessage(roomJid, message, { isLiveArrival: true })

      expect(roomStore.getState().lastArrivedMessage).toBe(afterArrival)

      roomStore.getState().addMessage(
        roomJid,
        createMessage('archived', roomJid, 'alice', 'Earlier message'),
        { isLiveArrival: false, incrementUnread: false },
      )

      expect(roomStore.getState().lastArrivedMessage).toBe(afterArrival)
    })

    it('keeps the live-arrival signal out of persisted room state', () => {
      localStorageMock.clear()
      setStorageScopeJid('alice@example.com')
      const roomJid = 'test@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid))
      roomStore.getState().addMessage(
        roomJid,
        createMessage('msg1', roomJid, 'alice', 'Hello!'),
      )
      flushThrottledStorage()

      const persistedPayloads = Object.values(localStorageMock._store).map((value) => JSON.parse(value))
      const ownsArrivalField = (value: unknown): boolean => {
        if (typeof value !== 'object' || value === null) return false
        if (Object.prototype.hasOwnProperty.call(value, 'lastArrivedMessage')) return true
        return Object.values(value).some(ownsArrivalField)
      }

      expect(persistedPayloads.length).toBeGreaterThan(0)
      expect(persistedPayloads.some(ownsArrivalField)).toBe(false)
    })

    it('should add a message to a room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')

      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(roomWindow('test@conference.example.com').length).toBe(1)
      expect(roomWindow('test@conference.example.com')[0].body).toBe('Hello!')
    })

    it('should increment unread count for non-active rooms', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.setState({ activeRoomJid: 'other@conference.example.com' })

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')
      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(1)
    })

    it('should not increment unread count for active room AND at the live edge', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      // Use the REAL setActiveRoom (not a raw activeRoomJid setState) so it
      // actually begins a viewport-evidence generation, then report the live edge for it.
      roomStore.getState().setActiveRoom('test@conference.example.com')
      reportAtLiveEdge('test@conference.example.com')

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')
      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(0)
    })

    it('advances a visible same-id arrival to the arriving occupant row', () => {
      const roomJid = 'visible-collision@conference.example.com'
      const departed = {
        ...createMessage('shared', roomJid, 'alice', 'departed', false, new Date(1_000)),
        occupantId: 'occupant-a',
      }
      const newcomer = {
        ...createMessage('shared', roomJid, 'alice', 'newcomer', false, new Date(2_000)),
        occupantId: 'occupant-b',
      }
      connectionStore.setState({ windowVisible: true })
      roomStore.getState().addRoom(
        createRoom(roomJid, { readPointer: makeReadPointer(departed, 'room') }),
        [departed],
      )
      roomStore.getState().setActiveRoom(roomJid)
      reportAtLiveEdge(roomJid)

      roomStore.getState().addMessage(roomJid, newcomer)

      expect(roomStore.getState().roomMeta.get(roomJid)?.readPointer?.identity).toMatchObject({
        messageId: 'shared',
        occupantId: 'occupant-b',
      })
    })

    it('parks a hidden-window same-id arrival on the arriving occupant row', () => {
      const roomJid = 'hidden-collision@conference.example.com'
      const departed = {
        ...createMessage('shared', roomJid, 'alice', 'departed', false, new Date(1_000)),
        occupantId: 'occupant-a',
      }
      const newcomer = {
        ...createMessage('shared', roomJid, 'alice', 'newcomer', false, new Date(2_000)),
        occupantId: 'occupant-b',
      }
      roomStore.getState().addRoom(
        createRoom(roomJid, { readPointer: makeReadPointer(departed, 'room') }),
        [departed],
      )
      roomStore.getState().setActiveRoom(roomJid)
      connectionStore.setState({ windowVisible: false })

      try {
        roomStore.getState().addMessage(roomJid, newcomer)
        expect(roomStore.getState().firstNewMessageMarkers.get(roomJid)).toEqual({
          id: 'shared',
          occupantId: 'occupant-b',
        })
      } finally {
        connectionStore.setState({ windowVisible: true })
      }
    })

    it('increments unread count when room is active but the viewport has never reported (Task 11 regression control)', () => {
      // The negative control this task exists for: active is NOT enough on its own
      // anymore. Without a live-edge report, an active room must behave like any
      // other unseen arrival.
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().setActiveRoom('test@conference.example.com')

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')
      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(1)
    })

    it('should not increment unread count for outgoing messages', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const message = createMessage('msg1', 'test@conference.example.com', 'me', 'Hello!', true)
      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(0)
    })

    // The outgoing early return is gone — an outgoing message only
    // clears unread state via `userSeesMessage`, same as any visible message.
    // "Sending a message" only means something as evidence of reading when the
    // room is genuinely active AND at the live edge, so the fixture must drive
    // that through the real activation path (raw `setState` never begins a
    // viewport generation, so a report against it would be rejected as stale).
    it('should clear unread count when sending outgoing message while active at the live edge', () => {
      // Room starts with unread messages
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        unreadCount: 5,
        mentionsCount: 2,
      }))
      roomStore.getState().setActiveRoom('test@conference.example.com')
      // `setActiveRoom` -> `activateRoom` synchronously runs `onActivate`, which
      // unconditionally zeroes `mentionsCount` (clearing the mention badge on
      // open is pre-existing, unrelated behaviour — see notificationState.ts).
      // Re-seed a nonzero value here, after activation and before the message,
      // so that zeroing can't masquerade as the effect this test is pinning.
      // (No public setter touches only `mentionsCount`; mutate both `rooms` and
      // `roomMeta` directly, mirroring how the store itself keeps them in sync.)
      {
        const jid = 'test@conference.example.com'
        const { rooms, roomMeta } = roomStore.getState()
        const room = rooms.get(jid)
        const meta = roomMeta.get(jid)
        if (!room || !meta) throw new Error('expected room/meta to exist after setActiveRoom')
        const newRooms = new Map(rooms)
        newRooms.set(jid, { ...room, mentionsCount: 2 })
        const newMeta = new Map(roomMeta)
        newMeta.set(jid, { ...meta, mentionsCount: 2 })
        roomStore.setState({ rooms: newRooms, roomMeta: newMeta })
      }
      reportAtLiveEdge('test@conference.example.com')

      // Send an outgoing message
      const message = createMessage('msg1', 'test@conference.example.com', 'me', 'My reply', true)
      roomStore.getState().addMessage('test@conference.example.com', message)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      // Sending a message clears unread state - user is engaging with the room.
      // This pins the `userSeesMessage` branch's unconditional mentions-clear
      // (notificationState.ts `onMessageReceived`, the `userSeesMessage` return).
      // It does NOT prove the `!msg.isOutgoing` guard on `newMentionsCount` in the
      // final/unseen branch — that guard is covered separately by
      // 'never increments mentions for an outgoing message' in
      // notificationState.test.ts.
      expect(room?.unreadCount).toBe(0)
      expect(room?.mentionsCount).toBe(0)
    })

    // Regression test for room-pointer-count-divergence: an automated review
    // pass fixed a stale-count bug by making unreadCount conditional on
    // whether the pointer moved, which (for THIS exact scenario — outgoing
    // message, pointer advances, count is genuinely 0) threw away the fresh
    // `0` and kept the seeded `5`. The real fix commits `updated.readPointer`
    // in the same write as `unreadCount`, so the two can never disagree about
    // which position the count is relative to. Seeds a DISTINGUISHING nonzero
    // count (7, not 0) and asserts BOTH sides of the atomic write — a test
    // that only checked the count could pass even with the pointer commit
    // reverted (the conditional-count bug's own regression test proves that);
    // a test that only checked the pointer would miss the count regression
    // entirely.
    it('advances the read pointer atomically with clearing unread count on an outgoing message', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        unreadCount: 7,
      }))
      // Only reaches `userSeesMessage` — and so only advances the
      // pointer/clears the count — once the room is genuinely active at the
      // live edge (real activation path, not raw `setState`).
      roomStore.getState().setActiveRoom('test@conference.example.com')
      reportAtLiveEdge('test@conference.example.com')

      const message = createMessage('msg-outgoing', 'test@conference.example.com', 'me', 'My reply', true)
      roomStore.getState().addMessage('test@conference.example.com', message)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      const meta = roomStore.getState().roomMeta.get('test@conference.example.com')
      expect(room?.unreadCount).toBe(0)
      expect(room?.readPointer?.identity.messageId).toBe('msg-outgoing')
      expect(meta?.unreadCount).toBe(0)
      expect(meta?.readPointer?.identity.messageId).toBe('msg-outgoing')
    })

    // The NEGATIVE control for the two tests above, and the vector
    // #1081 exists to close. `isOutgoing` in a MUC is attributed by NICK, so a
    // reflection of somebody else's message (or of our own message sent from
    // another device) can arrive flagged outgoing at a room the user is not
    // even looking at. Before D1, `onMessageReceived`'s outgoing early return
    // read that as "I sent this, so I have read up to here": it zeroed the
    // count and dragged the forward-only pointer onto the reflection, past
    // everything genuinely unread — permanently.
    //
    // Store-level on purpose: `isActive` / `windowVisible` / `viewportAtLiveEdge`
    // are supplied HERE, not by the pure function, so a wiring regression that
    // handed `onMessageReceived` a "user sees it" context for a backgrounded
    // room would leave every notificationState test green.
    it('does NOT move the read pointer or clear unread for a nick-misattributed reflection at a BACKGROUNDED room', () => {
      const jid = 'test@conference.example.com'
      const priorSeen = { id: 'prior-seen', timestamp: new Date('2024-01-15T09:00:00Z') }
      roomStore.getState().addRoom(createRoom(jid, {
        unreadCount: 4,
        readPointer: makeReadPointer({ ...priorSeen, from: `${jid}/alice` }, 'room'),
      }))
      // Backgrounded: never activated, so `isActive` is false. Deliberately NOT
      // driven by a raw `setState({ activeRoomJid })` — the real store action is
      // what begins a viewport generation, and this fixture's whole point is
      // that no such generation exists for this room.
      expect(roomStore.getState().activeRoomJid).toBeNull()

      // The reflection is NEWER than the seeded pointer, so nothing but D1
      // itself stops it: the forward-only guard would happily let it through.
      roomStore.getState().addMessage(jid, createMessage(
        'reflected-from-another-device', jid, 'me', 'sent from my phone', true,
        new Date('2024-01-15T10:00:00Z')
      ))

      const room = roomStore.getState().rooms.get(jid)
      const meta = roomStore.getState().roomMeta.get(jid)
      // Both assertions are reversals: pre-D1 these were 'reflected-from-another-device' and 0.
      expect(meta?.readPointer?.identity.messageId).toBe('prior-seen')
      expect(meta?.unreadCount).toBe(4)
      expect(room?.readPointer?.identity.messageId).toBe('prior-seen')
      expect(room?.unreadCount).toBe(4)
    })

    it('should not increment unread count for delayed (historical) messages', () => {
      // Regression test: delayed messages from room history on join should not show as unread
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const message = {
        ...createMessage('msg1', 'test@conference.example.com', 'alice', 'Historical message'),
        isDelayed: true,
      }
      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(0)
    })

    it('should not increment mentions count for delayed (historical) messages', () => {
      // Regression test: mentions in historical messages should not trigger badge
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const message = {
        ...createMessage('msg1', 'test@conference.example.com', 'alice', '@myNick hello'),
        isDelayed: true,
        isMention: true,
      }
      roomStore.getState().addMessage('test@conference.example.com', message, { incrementMentions: true })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.mentionsCount).toBe(0)
    })

    it('should deduplicate messages by stanzaId', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const msg1: RoomMessage = {
        type: 'groupchat',
        id: 'msg-1',
        originId: undefined, occupantId: undefined,
        stanzaId: 'server-id-123',
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/alice',
        nick: 'alice',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Same stanzaId, different message id (server duplicate)
      const msg2: RoomMessage = {
        type: 'groupchat',
        id: 'msg-2',
        originId: undefined, occupantId: undefined,
        stanzaId: 'server-id-123',
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/alice',
        nick: 'alice',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      roomStore.getState().addMessage('test@conference.example.com', msg1)
      roomStore.getState().addMessage('test@conference.example.com', msg2)

      expect(roomWindow('test@conference.example.com').length).toBe(1)
      expect(roomWindow('test@conference.example.com')[0].id).toBe('msg-1')
    })

    it('should deduplicate messages by from + id when no stanzaId', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const msg1: RoomMessage = {
        type: 'groupchat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/alice',
        nick: 'alice',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Same from + id: the history copy of msg1 on rejoin. A re-delivery marks
      // itself with a XEP-0203 delay stamp, and that is what lets the from+id
      // rung recognise it.
      const msg2: RoomMessage = {
        type: 'groupchat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/alice',
        nick: 'alice',
        body: 'Hello!',
        timestamp: new Date(msg1.timestamp.getTime() + 60_000),
        isOutgoing: false,
        isDelayed: true,
      }

      roomStore.getState().addMessage('test@conference.example.com', msg1)
      roomStore.getState().addMessage('test@conference.example.com', msg2)

      expect(roomWindow('test@conference.example.com').length).toBe(1)
    })

    // The delivery-channel clause (docs/MESSAGE_IDENTIFIERS.md §3): a room
    // broadcasts a message once, so a second live message with no delay stamp is a
    // new message that reused the client id, not a copy — a departed occupant's
    // id, re-issued by whoever holds the nick now.
    it('keeps a second first delivery sharing from + id as its own row', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      const first = { ...createMessage('reused', 'test@conference.example.com', 'alice', 'from the first alice', false, new Date(1_000)), receivedAt: new Date(1_000) }
      const second = { ...createMessage('reused', 'test@conference.example.com', 'alice', 'from the second alice', false, new Date(2_000)), receivedAt: new Date(2_000) }

      roomStore.getState().addMessage('test@conference.example.com', first)
      roomStore.getState().addMessage('test@conference.example.com', second)

      expect(roomWindow('test@conference.example.com').map((m) => m.body)).toEqual(['from the first alice', 'from the second alice'])
    })

    // A late joiner holds the first message as a history copy; the live message
    // with the reused client id is received after it and is still a new message.
    it('keeps a first delivery apart from a delayed row sharing from + id', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      const viaHistory = { ...createMessage('reused', 'test@conference.example.com', 'alice', 'from the first alice', false, new Date(1_000)), isDelayed: true, receivedAt: new Date(1_500) }
      const live = { ...createMessage('reused', 'test@conference.example.com', 'alice', 'from the second alice', false, new Date(2_000)), receivedAt: new Date(2_000) }

      roomStore.setState((state) => ({ messages: new Map(state.messages).set('test@conference.example.com', [viaHistory]) }))
      roomStore.getState().addMessage('test@conference.example.com', live)

      expect(roomWindow('test@conference.example.com').map((m) => m.body)).toEqual(['from the first alice', 'from the second alice'])
    })

    it('should deduplicate messages by originId (XEP-0359)', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      // Outgoing message stored locally with originId
      const msg1: RoomMessage = {
        type: 'groupchat',
        id: 'client-uuid-1',
        stanzaId: undefined, occupantId: undefined,
        originId: 'client-uuid-1',
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/me',
        nick: 'me',
        body: 'Hello room!',
        timestamp: new Date(),
        isOutgoing: true,
      }

      // MUC echo with stanzaId + matching originId but different id
      const msg2: RoomMessage = {
        type: 'groupchat',
        id: 'different-id',
        occupantId: undefined,
        originId: 'client-uuid-1',
        stanzaId: 'muc-stanza-456',
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/me',
        nick: 'me',
        body: 'Hello room!',
        timestamp: new Date(),
        isOutgoing: true,
      }

      roomStore.getState().addMessage('test@conference.example.com', msg1)
      roomStore.getState().addMessage('test@conference.example.com', msg2)

      expect(roomWindow('test@conference.example.com').length).toBe(1)
      expect(roomWindow('test@conference.example.com')[0].id).toBe('client-uuid-1')
    })

    it('should allow same message id from different senders', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const msg1: RoomMessage = {
        type: 'groupchat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/alice',
        nick: 'alice',
        body: 'Hello from Alice!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Same id but different sender (not a duplicate)
      const msg2: RoomMessage = {
        type: 'groupchat',
        id: 'msg-same-id',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/bob',
        nick: 'bob',
        body: 'Hello from Bob!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      roomStore.getState().addMessage('test@conference.example.com', msg1)
      roomStore.getState().addMessage('test@conference.example.com', msg2)

      expect(roomWindow('test@conference.example.com').length).toBe(2)
    })

    it('should not increment unreadCount for duplicate messages', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const msg1: RoomMessage = {
        type: 'groupchat',
        id: 'msg-1',
        originId: undefined, occupantId: undefined,
        stanzaId: 'server-id-123',
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/alice',
        nick: 'alice',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      const msg2: RoomMessage = {
        type: 'groupchat',
        id: 'msg-2',
        originId: undefined, occupantId: undefined,
        stanzaId: 'server-id-123',
        roomJid: 'test@conference.example.com',
        from: 'test@conference.example.com/alice',
        nick: 'alice',
        body: 'Hello!',
        timestamp: new Date(),
        isOutgoing: false,
      }

      roomStore.getState().addMessage('test@conference.example.com', msg1)
      roomStore.getState().addMessage('test@conference.example.com', msg2)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.unreadCount).toBe(1) // Only incremented once
    })

    it('should leave the read pointer undefined when inactive room gets first message', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      // Room is inactive (activeRoomJid is not set)

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')
      roomStore.getState().addMessage('test@conference.example.com', message)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.readPointer).toBeUndefined() // Marker placed via unreadCount on activate
    })

    it('should preserve the read pointer when inactive room gets new message', () => {
      const existing: ReadPointer = { order: { role: 'floor', timestamp: new Date('2025-01-15T08:00:00Z').getTime() }, identity: { state: 'local', messageId: 'older' } }
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        readPointer: existing,
      }))
      // Room is inactive

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')
      roomStore.getState().addMessage('test@conference.example.com', message)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.readPointer).toEqual(existing) // Preserved
    })

    // Was 'should update lastReadAt to message timestamp when active room gets
    // new message'. That behaviour is deliberately gone with #1081: this path
    // advanced `lastReadAt` (the derivation FLOOR) while leaving the position
    // the room actually held put, so the floor ran ahead of the read position
    // and later derivations under-counted.
    //
    // roomStore.addMessage now DOES advance the room's read position — but
    // only when `onMessageReceived` decides the user genuinely saw the
    // message (outgoing, or active+focused+at-the-live-edge), matching its
    // chatStore twin (see the outgoing-message tests above for the positive
    // case). This test's room is active but never reports live-edge viewport
    // evidence (no `reportAtLiveEdge` call), so it stays in the "user doesn't
    // see the message" branch and the pointer is correctly left untouched.
    it('should NOT move the read pointer when an active room gets a new message without live-edge evidence', () => {
      const existing: ReadPointer = { order: { role: 'floor', timestamp: new Date('2025-01-15T08:00:00Z').getTime() }, identity: { state: 'local', messageId: 'older' } }
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        readPointer: existing,
      }))
      roomStore.setState({ activeRoomJid: 'test@conference.example.com' })

      const msgTimestamp = new Date('2025-01-15T10:30:00Z')
      const message = {
        ...createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!'),
        timestamp: msgTimestamp,
      }
      roomStore.getState().addMessage('test@conference.example.com', message)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.readPointer).toEqual(existing)
    })

    it('should save message to IndexedDB when noLocalStore is false', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')

      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(messageCache.saveMessageWithResult).toHaveBeenCalled()
    })

    it('should not save message to IndexedDB when noLocalStore is true (XEP-0334)', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      const message = { ...createMessage('msg1', 'test@conference.example.com', 'alice', 'Ephemeral'), noLocalStore: true }

      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(messageCache.saveMessageWithResult).not.toHaveBeenCalled()
    })

    it('should set noLocalStore=true on messages for Quick Chat rooms', () => {
      roomStore.getState().addRoom(createRoom('quickchat@conference.example.com', { isQuickChat: true }))
      const message = createMessage('msg1', 'quickchat@conference.example.com', 'alice', 'Quick chat message')

      roomStore.getState().addMessage('quickchat@conference.example.com', message)

      // Message should not be saved to IndexedDB
      expect(messageCache.saveMessageWithResult).not.toHaveBeenCalled()

      // But message should still be in memory with noLocalStore flag
      expect(roomWindow('quickchat@conference.example.com').length).toBe(1)
      expect(isNoLocalStore(roomWindow('quickchat@conference.example.com')[0])).toBe(true)
    })

    it('should still add noLocalStore message to in-memory store', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      const message = { ...createMessage('msg1', 'test@conference.example.com', 'alice', 'Ephemeral'), noLocalStore: true }

      roomStore.getState().addMessage('test@conference.example.com', message)

      expect(roomWindow('test@conference.example.com').length).toBe(1)
      expect(roomWindow('test@conference.example.com')[0].body).toBe('Ephemeral')
    })

    it('should still increment unreadCount for noLocalStore messages', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      const message = { ...createMessage('msg1', 'test@conference.example.com', 'alice', 'Ephemeral'), noLocalStore: true }

      roomStore.getState().addMessage('test@conference.example.com', message)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.unreadCount).toBe(1)
    })

    describe('Task 9 — transient overlay wiring', () => {
      const ROOM = 'overlay@conference.example.com'

      it('registers a renderable noLocalStore message in the transient overlay, not just the badge', () => {
        roomStore.getState().addRoom(createRoom(ROOM))
        const message = { ...createMessage('m1', ROOM, 'alice', 'Ephemeral'), noLocalStore: true, originId: 'orig-1' }

        roomStore.getState().addMessage(ROOM, message)

        expect(roomStore.getState().rooms.get(ROOM)?.unreadCount).toBe(1)
        // Proves the entry actually landed in the overlay — not merely a bare
        // `+1` somewhere else — by querying the overlay's own primitive
        // directly, the same one the archive-derived recompute reads.
        expect(
          transientCounts({ accountScope: getStorageScopeJid() ?? '', kind: 'room', entityId: ROOM }, undefined).unread
        ).toBe(1)
      })

      it('does not increment unreadCount again when the same logical message is re-delivered under a higher identity tier', () => {
        roomStore.getState().addRoom(createRoom(ROOM))
        // The local echo: only an origin-id (client-assigned, XEP-0359).
        const local = { ...createMessage('m1', ROOM, 'alice', 'Ephemeral'), noLocalStore: true, originId: 'orig-1' }
        roomStore.getState().addMessage(ROOM, local)
        expect(roomStore.getState().rooms.get(ROOM)?.unreadCount).toBe(1)

        // Simulate the resident window having evicted the local echo (memory
        // windowing / a backgrounded room) — the overlay itself is NEVER
        // cleared on deactivation, so it is the only thing standing between
        // this redelivery and a double count. Without this eviction, the
        // TIMELINE's own dedupe (appendLive, keyed off the SAME tiered
        // identity) would already catch the duplicate before the overlay's
        // `added` gate is ever consulted — making the control hollow.
        roomStore.setState((state) => {
          const rooms = new Map(state.rooms)
          return { rooms, messages: new Map(state.messages).set(ROOM, []) }
        })

        // The MUC's real-time reflection of the SAME message: shares the
        // origin-id alias with the local echo, but now ALSO carries a
        // server-assigned stanza-id — a HIGHER identity tier. `noteTransient`
        // resolves this to the SAME logical entry (`added: false`), so the
        // badge must not double-count it.
        const reflected = { ...local, stanzaId: 'stanza-1' }
        roomStore.getState().addMessage(ROOM, reflected)

        expect(roomStore.getState().rooms.get(ROOM)?.unreadCount).toBe(1)
      })

      it('schedules an archive recount when noteTransient reports a coalesce (requiresRecount)', () => {
        roomStore.getState().addRoom(createRoom(ROOM))
        const from = `${ROOM}/alice`
        // Two DISTINCT noLocalStore entries, each known under only ONE tier.
        const first = { ...createMessage('a', ROOM, 'alice', 'Ephemeral'), noLocalStore: true, originId: 'O' }
        const second = { ...createMessage('b', ROOM, 'alice', 'Ephemeral'), noLocalStore: true, stanzaId: 'S' }
        roomStore.getState().addMessage(ROOM, first)
        roomStore.getState().addMessage(ROOM, second)
        expect(
          transientCounts({ accountScope: getStorageScopeJid() ?? '', kind: 'room', entityId: ROOM }, undefined).unread
        ).toBe(2)

        const recomputeSpy = vi.spyOn(roomStore.getState(), 'recomputeUnreadForRoom').mockResolvedValue(undefined)

        // A THIRD delivery carrying BOTH the origin-id and the stanza-id
        // bridges the two previously-separate entries into one — a coalesce
        // (`added: false, requiresRecount: true`). The live path cannot
        // safely apply a synchronous delta for this case (see noteTransient's
        // doc) — only the archive-derived recompute can fold it back in.
        const bridge = { ...createMessage('c', ROOM, 'alice', 'Ephemeral'), noLocalStore: true, originId: 'O', stanzaId: 'S', from }
        roomStore.getState().addMessage(ROOM, bridge)

        expect(recomputeSpy).toHaveBeenCalledWith(ROOM)
        // The two entries are now one — the overlay's own count reflects it
        // even before any recompute resolves.
        expect(
          transientCounts({ accountScope: getStorageScopeJid() ?? '', kind: 'room', entityId: ROOM }, undefined).unread
        ).toBe(1)

        recomputeSpy.mockRestore()
      })

      it('prunes the overlay entry once markReadToNewest passes it (memory bound, not correctness)', () => {
        roomStore.getState().addRoom(createRoom(ROOM))
        const message = { ...createMessage('m1', ROOM, 'alice', 'Ephemeral'), noLocalStore: true }
        roomStore.getState().addMessage(ROOM, message)
        const key = { accountScope: getStorageScopeJid() ?? '', kind: 'room' as const, entityId: ROOM }
        expect(transientCounts(key, undefined).unread).toBe(1)

        roomStore.getState().markReadToNewest(ROOM)

        expect(transientCounts(key, undefined).unread).toBe(0)
      })

      it('removes the overlay entry when the message is retracted, and schedules a recount', () => {
        roomStore.getState().addRoom(createRoom(ROOM))
        const message = { ...createMessage('m1', ROOM, 'alice', 'Ephemeral'), noLocalStore: true }
        roomStore.getState().addMessage(ROOM, message)
        const key = { accountScope: getStorageScopeJid() ?? '', kind: 'room' as const, entityId: ROOM }
        expect(transientCounts(key, undefined).unread).toBe(1)

        const recomputeSpy = vi.spyOn(roomStore.getState(), 'recomputeUnreadForRoom').mockResolvedValue(undefined)

        roomStore.getState().updateMessage(ROOM, 'm1', { isRetracted: true, retractedAt: new Date() })

        expect(transientCounts(key, undefined).unread).toBe(0)
        expect(recomputeSpy).toHaveBeenCalledWith(ROOM)

        recomputeSpy.mockRestore()
      })

      it('clears the outgoing account transient overlay on switchAccount, and the current account on reset', () => {
        // Prime lastRoomTransientScope: the very first switchAccount call in a
        // session has nothing prior to clear (see its doc) — this establishes
        // 'alice' as the tracked scope before the transition under test.
        setStorageScopeJid('alice@example.com')
        roomStore.getState().switchAccount('alice@example.com')
        roomStore.getState().addRoom(createRoom(ROOM))
        const aliceMsg = { ...createMessage('m1', ROOM, 'bob', 'Ephemeral'), noLocalStore: true }
        roomStore.getState().addMessage(ROOM, aliceMsg)
        const aliceKey = { accountScope: 'alice@example.com', kind: 'room' as const, entityId: ROOM }
        expect(transientCounts(aliceKey, undefined).unread).toBe(1)

        setStorageScopeJid('carol@example.com')
        roomStore.getState().switchAccount('carol@example.com')

        expect(transientCounts(aliceKey, undefined).unread).toBe(0)

        // reset() (logout): nothing flips the scope beforehand, so it tears
        // down whatever getStorageScopeJid() currently names (carol).
        roomStore.getState().addRoom(createRoom(ROOM))
        const carolMsg = { ...createMessage('m2', ROOM, 'dave', 'Ephemeral'), noLocalStore: true }
        roomStore.getState().addMessage(ROOM, carolMsg)
        const carolKey = { accountScope: 'carol@example.com', kind: 'room' as const, entityId: ROOM }
        expect(transientCounts(carolKey, undefined).unread).toBe(1)

        roomStore.getState().reset()

        expect(transientCounts(carolKey, undefined).unread).toBe(0)

        _resetStorageScopeForTesting()
      })
    })

    describe('lastMessage preview — delayed arrivals must not regress the sidebar', () => {
      // MUC twin of the chatStore regression. The preview was derived from the
      // appended array with NO timestamp gate, so a delayed arrival older than
      // the current preview dragged the sidebar backwards — and roomMeta is
      // persisted, so it survived a reload.
      //
      // The reachable route is not join-time history replay (that is
      // oldest-to-newest, and MUC.ts requests maxstanzas=0 on MAM-capable rooms,
      // so it self-corrects). It is MAM.fetchRoomMessageById: a live
      // <poll-closed> whose original poll is not resident triggers a deferred
      // MAM {ids} fetch, which emits `room:message` carrying the ORIGINAL POLL —
      // isDelayed, previewable (isPreviewableMessage is true for msg.poll), and
      // older than the poll-closed by construction. appendLive cannot dedupe it
      // because the resident array is empty off the active room.
      const ROOM = 'test@conference.example.com'

      function delayed(id: string, body: string, at: string): RoomMessage {
        return { ...createMessage(id, ROOM, 'alice', body), timestamp: new Date(at), isDelayed: true }
      }

      /** Fresh-run shape: preview persisted, resident array EMPTY. */
      function seedPersistedPreview(preview: RoomMessage): void {
        roomStore.getState().addRoom(createRoom(ROOM, { joined: true, lastMessage: preview }))
        const meta = roomStore.getState().roomMeta.get(ROOM)
        if (meta) {
          roomStore.setState({
            roomMeta: new Map(roomStore.getState().roomMeta).set(ROOM, { ...meta, lastMessage: preview }),
          })
        }
      }

      it('keeps the newer preview when an older delayed message arrives', async () => {
        seedPersistedPreview(delayed('closed-1', 'Poll closed', '2026-07-18T12:00:00Z'))

        roomStore.getState().addMessage(ROOM, delayed('poll-1', 'Original poll', '2026-07-18T09:00:00Z'))
        await roomStore.getState().waitForMessageArrivals(ROOM)

        expect(roomStore.getState().rooms.get(ROOM)?.lastMessage?.body).toBe('Poll closed')
        expect(roomStore.getState().roomMeta.get(ROOM)?.lastMessage?.body).toBe('Poll closed')
      })

      it('does not drag lastInteractedAt backwards with the preview', async () => {
        // lastInteractedAt is derived from the preview timestamp — a regressed
        // preview would also demote the room's sidebar ordering.
        seedPersistedPreview(delayed('closed-1', 'Poll closed', '2026-07-18T12:00:00Z'))

        roomStore.getState().addMessage(ROOM, delayed('poll-1', 'Original poll', '2026-07-18T09:00:00Z'))
        await roomStore.getState().waitForMessageArrivals(ROOM)

        const lastInteractedAt = roomStore.getState().rooms.get(ROOM)?.lastInteractedAt
        expect(lastInteractedAt?.getTime()).toBe(new Date('2026-07-18T12:00:00Z').getTime())
      })

      it('still stores the older delayed message in the timeline', async () => {
        seedPersistedPreview(delayed('closed-1', 'Poll closed', '2026-07-18T12:00:00Z'))

        roomStore.getState().addMessage(ROOM, delayed('poll-1', 'Original poll', '2026-07-18T09:00:00Z'))
        await roomStore.getState().waitForMessageArrivals(ROOM)

        const bodies = (roomWindow(ROOM) ?? []).map((m) => m.body)
        expect(bodies).toContain('Original poll')
      })

      it('advances the preview across a replay burst sharing one second-precision delay stamp', async () => {
        const stamp = '2026-07-18T09:00:00Z'
        seedPersistedPreview(delayed('burst-1', 'Burst 1', stamp))

        roomStore.getState().addMessage(ROOM, delayed('burst-2', 'Burst 2', stamp))
        roomStore.getState().addMessage(ROOM, delayed('burst-3', 'Burst 3', stamp))
        await roomStore.getState().waitForMessageArrivals(ROOM)

        expect(roomStore.getState().rooms.get(ROOM)?.lastMessage?.body).toBe('Burst 3')
      })

      it('advances the preview for a live message newer than the persisted preview', () => {
        seedPersistedPreview(delayed('old-1', 'Older', '2026-07-18T09:00:00Z'))

        roomStore.getState().addMessage(ROOM, {
          ...createMessage('live-1', ROOM, 'bob', 'Fresh live message'),
          timestamp: new Date('2026-07-18T12:00:00Z'),
        })

        expect(roomStore.getState().rooms.get(ROOM)?.lastMessage?.body).toBe('Fresh live message')
      })

      it('still skips an ignored sender when the candidate is newer', () => {
        // The ignored-sender scan must survive the new timestamp gate.
        seedPersistedPreview(delayed('old-1', 'Visible', '2026-07-18T09:00:00Z'))
        ignoreStore.getState().addIgnored(ROOM, { identifier: 'spammer', displayName: 'spammer' })

        roomStore.getState().addMessage(ROOM, {
          ...createMessage('spam-1', ROOM, 'spammer', 'Spam'),
          timestamp: new Date('2026-07-18T12:00:00Z'),
        })

        expect(roomStore.getState().rooms.get(ROOM)?.lastMessage?.body).toBe('Visible')
      })
    })
  })

  describe('clearMessageStanzaId', () => {
    const ROOM = 'test@conference.example.com'

    it('strips a stale stanzaId from the in-memory message, the preview, and IndexedDB', () => {
      roomStore.getState().addRoom(createRoom(ROOM, { joined: true }))
      const msg = { ...createMessage('m1', ROOM, 'me', 'sent', true), stanzaId: 'uuid-sent', originId: 'uuid-sent' }
      roomStore.getState().addMessage(ROOM, msg)

      roomStore.getState().clearMessageStanzaId(ROOM, 'uuid-sent')

      expect(roomWindow(ROOM)[0].stanzaId).toBeUndefined()
      expect(roomStore.getState().roomMeta.get(ROOM)?.lastMessage?.stanzaId).toBeUndefined()
      expect(messageCache.updateMessage).toHaveBeenCalledWith(
        'room',
        ROOM,
        'm1',
        { stanzaId: undefined },
        `${ROOM}/me`,
        undefined,
        expect.objectContaining({ id: 'm1', stanzaId: 'uuid-sent' }),
      )
    })

    it('keeps same-millisecond rows in cache order once a stanzaId is cleared, so a later arrival lands after them', () => {
      roomStore.getState().addRoom(createRoom(ROOM, { joined: true }))
      const at = new Date(5_000)
      const base = { ...createMessage('m', ROOM, 'alice', '', false, at) }
      const first = { ...base, body: 'first', stanzaId: 'a-1' }
      const second = { ...base, body: 'second', stanzaId: 'b-2' }
      roomStore.setState({ messages: new Map([[ROOM, [first, second]]]) })

      roomStore.getState().clearMessageStanzaId(ROOM, 'b-2')
      roomStore.getState().addMessage(ROOM, { ...createMessage('later', ROOM, 'alice', 'later', false, new Date(6_000)) })

      expect(roomWindow(ROOM).map(message => message.body)).toEqual(['second', 'first', 'later'])
    })

    it('is a no-op when no message carries the given stanzaId', () => {
      roomStore.getState().addRoom(createRoom(ROOM, { joined: true }))
      const msg = { ...createMessage('m1', ROOM, 'alice', 'real'), stanzaId: 'archive-1' }
      roomStore.getState().addMessage(ROOM, msg)
      vi.mocked(messageCache.updateMessage).mockClear()

      roomStore.getState().clearMessageStanzaId(ROOM, 'not-present')

      expect(roomWindow(ROOM)[0].stanzaId).toBe('archive-1')
      expect(messageCache.updateMessage).not.toHaveBeenCalled()
    })
  })

  describe('getRoomLastTimestamp', () => {
    const ROOM = 'test@conference.example.com'

    it('returns the meta lastMessage timestamp in epoch ms', () => {
      roomStore.getState().addRoom(createRoom(ROOM, { joined: true }))
      const ts = new Date('2026-05-14T09:00:00.000Z')
      roomStore.getState().addMessage(ROOM, { ...createMessage('m1', ROOM, 'alice', 'hi'), timestamp: ts })

      expect(roomStore.getState().getRoomLastTimestamp(ROOM)).toBe(ts.getTime())
    })

    it('falls back to the combined rooms map when no meta entry exists', () => {
      const ts = new Date('2026-05-14T09:00:00.000Z')
      const lastMessage = { ...createMessage('m1', ROOM, 'alice', 'hi'), timestamp: ts }
      roomStore.setState({
        roomMeta: new Map(),
        rooms: new Map([[ROOM, createRoom(ROOM, { lastMessage })]]),
      })

      expect(roomStore.getState().getRoomLastTimestamp(ROOM)).toBe(ts.getTime())
    })

    it('returns undefined when the room has no last message', () => {
      roomStore.getState().addRoom(createRoom(ROOM, { joined: true }))
      expect(roomStore.getState().getRoomLastTimestamp(ROOM)).toBeUndefined()
      expect(roomStore.getState().getRoomLastTimestamp('unknown@conference.example.com')).toBeUndefined()
    })
  })

  describe('markAsRead', () => {
    it('should reset unread count to zero', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { unreadCount: 5 }))

      roomStore.getState().markAsRead('test@conference.example.com')

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(0)
    })

    it('should also reset mentions count to zero', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        unreadCount: 5,
        mentionsCount: 3,
      }))

      roomStore.getState().markAsRead('test@conference.example.com')

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.mentionsCount).toBe(0)
    })

    it('should advance the read pointer to the last message (resets new messages marker)', () => {
      // markAsRead resets counts AND advances the read pointer to the newest
      // loaded message, which clears the "new messages" marker on return.
      const msgTimestamp = new Date('2025-01-15T10:30:00Z')
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        unreadCount: 2,
        mentionsCount: 1,
        readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-15T08:00:00Z').getTime() }, identity: { state: 'local', messageId: 'older' } },
      }))
      roomStore.getState().addMessage('test@conference.example.com', {
        ...createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello'),
        timestamp: msgTimestamp,
      })
      // The pointer advance now also requires viewport evidence that the
      // reader is genuinely at the live edge. Activate through the REAL store action
      // (sole caller of beginViewportGeneration) so the report lands on the current
      // generation — a raw setState would leave it stale and silently ignored.
      roomStore.getState().setActiveRoom('test@conference.example.com')
      reportAtLiveEdge('test@conference.example.com')

      roomStore.getState().markAsRead('test@conference.example.com')

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.readPointer).toMatchObject({ order: { role: 'exact', timestamp: msgTimestamp.getTime() }, identity: { state: 'local', messageId: 'msg1' } })
    })

    // Replaces 'should set lastReadAt to current time when no messages exist'
    // (#1081): with nothing loaded there is no message the user can be said to
    // have read up to, and there is no wall-clock read time left to invent one.
    it('should not invent a read position when no messages exist', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        unreadCount: 1,
      }))

      roomStore.getState().markAsRead('test@conference.example.com')

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.unreadCount).toBe(0)
      expect(room?.readPointer).toBeUndefined()
    })

    it('should advance the read pointer even when unreadCount is already 0', () => {
      // Bug fix: when switching to a room with 0 unread but a stale read
      // position, the "new messages" marker would show incorrectly
      const msgTimestamp = new Date('2025-01-15T10:30:00Z')

      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        unreadCount: 0, // Already read
        mentionsCount: 0,
        readPointer: { order: { role: 'floor', timestamp: new Date('2025-01-15T08:00:00Z').getTime() }, identity: { state: 'local', messageId: 'older' } },
      }))

      // Add a newer message
      roomStore.getState().addMessage('test@conference.example.com', {
        ...createMessage('msg1', 'test@conference.example.com', 'alice', 'New message'),
        timestamp: msgTimestamp,
      })

      // Viewport evidence for the CURRENT activation generation is now a
      // precondition of the advance (see the fixture note above).
      roomStore.getState().setActiveRoom('test@conference.example.com')
      reportAtLiveEdge('test@conference.example.com')

      // markAsRead should advance the pointer onto the new message
      roomStore.getState().markAsRead('test@conference.example.com')

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.readPointer).toMatchObject({ order: { role: 'exact', timestamp: msgTimestamp.getTime() }, identity: { state: 'local', messageId: 'msg1' } })
    })

    it('should not trigger state update when called twice at the same read position (regression test for infinite loop)', () => {
      // Regression test: Date objects were compared by reference (!==) instead of value (.getTime())
      // This caused infinite re-render loops because new Date() !== new Date() is always true
      const msgTimestamp = new Date('2025-01-15T10:30:00Z')
      roomStore.getState().addRoom(createRoom('test@conference.example.com', {
        unreadCount: 1,
        mentionsCount: 1,
      }))
      roomStore.getState().addMessage('test@conference.example.com', {
        ...createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello'),
        timestamp: msgTimestamp,
      })

      // Viewport evidence for the CURRENT activation generation is now a
      // precondition of the advance (see the fixture note above).
      roomStore.getState().setActiveRoom('test@conference.example.com')
      reportAtLiveEdge('test@conference.example.com')

      // First call - should update state (unreadCount > 0)
      roomStore.getState().markAsRead('test@conference.example.com')
      const roomAfterFirst = roomStore.getState().rooms.get('test@conference.example.com')
      expect(roomAfterFirst?.unreadCount).toBe(0)
      expect(roomAfterFirst?.mentionsCount).toBe(0)
      expect(roomAfterFirst?.readPointer).toMatchObject({ order: { role: 'exact', timestamp: msgTimestamp.getTime() }, identity: { state: 'local', messageId: 'msg1' } })

      // Capture rooms Map reference after first markAsRead
      const roomsMapAfterFirst = roomStore.getState().rooms

      // Second call - should NOT update rooms (same timestamp, already read)
      roomStore.getState().markAsRead('test@conference.example.com')
      const roomsMapAfterSecond = roomStore.getState().rooms

      // Rooms Map reference should be the same (no unnecessary update)
      // This prevents infinite re-render loops in React when using selectors
      expect(roomsMapAfterSecond).toBe(roomsMapAfterFirst)

      // Room object should also be the same reference
      const roomAfterSecond = roomStore.getState().rooms.get('test@conference.example.com')
      expect(roomAfterSecond).toBe(roomAfterFirst)
    })
  })

  describe('markReadToNewest / markAllRoomsRead', () => {
    it('advances the pointer to the newest message, zeroes counts, clears the divider', () => {
      const roomJid = 'test@conference.example.com'
      const messages = [
        createMessage('m1', roomJid, 'alice', 'first', false, new Date(1_000)),
        createMessage('m2', roomJid, 'alice', 'second', false, new Date(2_000)),
        createMessage('m3', roomJid, 'alice', 'third', false, new Date(3_000)),
      ]
      roomStore.getState().addRoom(createRoom(roomJid, {
        joined: true,
        lastMessage: messages[2],
        unreadCount: 2,
        mentionsCount: 1,
        readPointer: { order: { role: 'floor', timestamp: new Date(messages[0].timestamp).getTime() }, identity: { state: 'local', messageId: 'm1' } },
      }), messages)
      roomStore.setState((state) => {
        const newMarkers = new Map(state.firstNewMessageMarkers)
        newMarkers.set(roomJid, { id: 'm2' })
        return { firstNewMessageMarkers: newMarkers }
      })

      roomStore.getState().markReadToNewest(roomJid)

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.readPointer?.identity.messageId).toBe('m3')
      expect(meta?.unreadCount).toBe(0)
      expect(meta?.mentionsCount).toBe(0)
      expect(roomStore.getState().firstNewMessageMarkers.has(roomJid)).toBe(false)
    })

    it('is a no-op (same Map references) when the room is already read to newest', () => {
      const roomJid = 'test@conference.example.com'
      const messages = [
        createMessage('m1', roomJid, 'alice', 'first', false, new Date(1_000)),
        createMessage('m2', roomJid, 'alice', 'second', false, new Date(2_000)),
        createMessage('m3', roomJid, 'alice', 'third', false, new Date(3_000)),
      ]
      roomStore.getState().addRoom(createRoom(roomJid, {
        joined: true,
        lastMessage: messages[2],
        unreadCount: 2,
        mentionsCount: 1,
        readPointer: { order: { role: 'floor', timestamp: new Date(messages[0].timestamp).getTime() }, identity: { state: 'local', messageId: 'm1' } },
      }), messages)
      roomStore.setState((state) => {
        const newMarkers = new Map(state.firstNewMessageMarkers)
        newMarkers.set(roomJid, { id: 'm2' })
        return { firstNewMessageMarkers: newMarkers }
      })

      // First call actually advances the pointer and clears the divider.
      roomStore.getState().markReadToNewest(roomJid)

      const { roomMeta, rooms } = roomStore.getState()

      // Second call: room is already fully read, nothing should change.
      roomStore.getState().markReadToNewest(roomJid)

      const stateAfter = roomStore.getState()
      expect(stateAfter.roomMeta).toBe(roomMeta)
      expect(stateAfter.rooms).toBe(rooms)
    })

    it('advances to the newest occupant when room rows share a client id', () => {
      const roomJid = 'collision@conference.example.com'
      const departed = {
        ...createMessage('shared', roomJid, 'alice', 'departed', false, new Date(1_000)),
        occupantId: 'occupant-a',
      }
      const newcomer = {
        ...createMessage('shared', roomJid, 'alice', 'newcomer', false, new Date(2_000)),
        occupantId: 'occupant-b',
      }
      roomStore.getState().addRoom(
        createRoom(roomJid, {
          joined: true,
          lastMessage: newcomer,
          readPointer: makeReadPointer(departed, 'room'),
        }),
        [departed, newcomer],
      )

      roomStore.getState().markReadToNewest(roomJid)

      expect(roomStore.getState().roomMeta.get(roomJid)?.readPointer?.identity).toMatchObject({
        messageId: 'shared',
        occupantId: 'occupant-b',
      })
    })

    it('falls back to lastMessage for an evicted (non-active) room', () => {
      const roomJid = 'evicted@conference.example.com'
      const m9 = createMessage('m9', roomJid, 'alice', 'latest before eviction')
      roomStore.getState().addRoom(createRoom(roomJid, {
        joined: true,
        lastMessage: m9,
        unreadCount: 3,
        mentionsCount: 1,
      }), [])
      // Simulate eviction: runtime messages array is empty (non-active room).
      roomStore.setState((state) => {
        return { messages: new Map(state.messages).set(roomJid, []) }
      })

      roomStore.getState().markReadToNewest(roomJid)

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.readPointer?.identity.messageId).toBe('m9')
      expect(meta?.unreadCount).toBe(0)
      expect(meta?.mentionsCount).toBe(0)
    })

    it('markAllRoomsRead marks every joined room with unread, skips clean and unjoined rooms', () => {
      const unreadJoined = 'unread-joined@conference.example.com'
      const cleanJoined = 'clean-joined@conference.example.com'
      const unreadUnjoined = 'unread-unjoined@conference.example.com'

      const unreadMsgs = [createMessage('u1', unreadJoined, 'alice', 'hi')]
      const cleanMsgs = [createMessage('c1', cleanJoined, 'alice', 'hi')]
      const unjoinedMsgs = [createMessage('j1', unreadUnjoined, 'alice', 'hi')]

      roomStore.getState().addRoom(createRoom(unreadJoined, {
        joined: true, lastMessage: unreadMsgs[0], unreadCount: 2,
      }), unreadMsgs)
      roomStore.getState().addRoom(createRoom(cleanJoined, {
        joined: true, lastMessage: cleanMsgs[0], unreadCount: 0, mentionsCount: 0,
      }), cleanMsgs)
      roomStore.getState().addRoom(createRoom(unreadUnjoined, {
        joined: false, lastMessage: unjoinedMsgs[0], unreadCount: 5,
      }), unjoinedMsgs)

      roomStore.getState().markAllRoomsRead()

      expect(roomStore.getState().roomMeta.get(unreadJoined)?.unreadCount).toBe(0)
      expect(roomStore.getState().roomMeta.get(unreadJoined)?.readPointer?.identity.messageId).toBe('u1')
      // Clean room was already at 0 — no change expected (and no crash).
      expect(roomStore.getState().roomMeta.get(cleanJoined)?.unreadCount).toBe(0)
      // Unjoined room is skipped even though it has unread messages.
      expect(roomStore.getState().roomMeta.get(unreadUnjoined)?.unreadCount).toBe(5)
      expect(roomStore.getState().roomMeta.get(unreadUnjoined)?.readPointer).toBeUndefined()
    })
  })

  describe('mentions tracking', () => {
    it('should increment mentions count when incrementMentions option is true', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.setState({ activeRoomJid: 'other@conference.example.com' })

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hey @testuser!')
      roomStore.getState().addMessage('test@conference.example.com', message, { incrementMentions: true })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.mentionsCount).toBe(1)
    })

    it('should not increment mentions count for active room AND at the live edge', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      // Use the REAL setActiveRoom so a viewport-evidence generation
      // actually begins, then report the live edge for it.
      roomStore.getState().setActiveRoom('test@conference.example.com')
      reportAtLiveEdge('test@conference.example.com')

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hey @testuser!')
      roomStore.getState().addMessage('test@conference.example.com', message, { incrementMentions: true })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.mentionsCount).toBe(0)
    })

    it('should not increment mentions count for outgoing messages', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      const message = createMessage('msg1', 'test@conference.example.com', 'me', 'Hey @testuser!', true)
      roomStore.getState().addMessage('test@conference.example.com', message, { incrementMentions: true })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.mentionsCount).toBe(0)
    })

    it('should not increment unread when incrementUnread is false', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.setState({ activeRoomJid: 'other@conference.example.com' })

      const message = createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello!')
      roomStore.getState().addMessage('test@conference.example.com', message, { incrementUnread: false })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(0)
    })
  })

  describe('totalMentionsCount', () => {
    it('should return total mentions count across all joined rooms', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        mentionsCount: 2,
      }))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com', {
        joined: true,
        mentionsCount: 3,
      }))
      roomStore.getState().addRoom(createRoom('room3@conference.example.com', {
        joined: true,
        mentionsCount: 1,
      }))

      expect(roomStore.getState().totalMentionsCount()).toBe(6)
    })

    it('should not count mentions from non-joined rooms', () => {
      roomStore.getState().addRoom(createRoom('joined@conference.example.com', {
        joined: true,
        mentionsCount: 2,
      }))
      roomStore.getState().addRoom(createRoom('notjoined@conference.example.com', {
        joined: false,
        isBookmarked: true,
        mentionsCount: 5, // Should not be counted
      }))

      expect(roomStore.getState().totalMentionsCount()).toBe(2)
    })

    it('should return 0 when no rooms have mentions', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        mentionsCount: 0,
      }))

      expect(roomStore.getState().totalMentionsCount()).toBe(0)
    })

    it('should return 0 when no rooms exist', () => {
      expect(roomStore.getState().totalMentionsCount()).toBe(0)
    })
  })

  describe('totalNotifiableUnreadCount', () => {
    it('should only count unread from rooms with notifyAll enabled', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        unreadCount: 5,
        notifyAll: true, // Session-only notifyAll
      }))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com', {
        joined: true,
        unreadCount: 3,
        // No notifyAll - should not count
      }))
      roomStore.getState().addRoom(createRoom('room3@conference.example.com', {
        joined: true,
        unreadCount: 2,
        notifyAllPersistent: true, // Persistent notifyAll
      }))

      expect(roomStore.getState().totalNotifiableUnreadCount()).toBe(7) // 5 + 2, not 3
    })

    it('should not count unread from non-joined rooms with notifyAll', () => {
      roomStore.getState().addRoom(createRoom('joined@conference.example.com', {
        joined: true,
        unreadCount: 4,
        notifyAll: true,
      }))
      roomStore.getState().addRoom(createRoom('notjoined@conference.example.com', {
        joined: false,
        isBookmarked: true,
        unreadCount: 10,
        notifyAllPersistent: true,
      }))

      expect(roomStore.getState().totalNotifiableUnreadCount()).toBe(4)
    })

    it('should return 0 when no rooms have notifyAll enabled', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        unreadCount: 5,
      }))

      expect(roomStore.getState().totalNotifiableUnreadCount()).toBe(0)
    })

    it('should return 0 when no rooms exist', () => {
      expect(roomStore.getState().totalNotifiableUnreadCount()).toBe(0)
    })
  })

  describe('roomTabIndicator', () => {
    it("returns 'none' when there are no rooms", () => {
      expect(roomStore.getState().roomTabIndicator()).toBe('none')
    })

    it("returns 'neutral' for plain unread in a non-muted joined room", () => {
      roomStore.getState().addRoom(createRoom('r1@conference.example.com', {
        joined: true,
        unreadCount: 3,
      }))
      expect(roomStore.getState().roomTabIndicator()).toBe('neutral')
    })

    it("returns 'accent' when a room has a mention", () => {
      roomStore.getState().addRoom(createRoom('r1@conference.example.com', {
        joined: true,
        unreadCount: 3,
        mentionsCount: 1,
      }))
      expect(roomStore.getState().roomTabIndicator()).toBe('accent')
    })

    it("returns 'accent' for unread in a notifyAll room (no mention)", () => {
      roomStore.getState().addRoom(createRoom('r1@conference.example.com', {
        joined: true,
        unreadCount: 2,
        notifyAllPersistent: true,
      }))
      expect(roomStore.getState().roomTabIndicator()).toBe('accent')
    })

    it('lets accent win over neutral across rooms', () => {
      roomStore.getState().addRoom(createRoom('plain@conference.example.com', {
        joined: true,
        unreadCount: 5,
      }))
      roomStore.getState().addRoom(createRoom('mention@conference.example.com', {
        joined: true,
        unreadCount: 1,
        mentionsCount: 1,
      }))
      expect(roomStore.getState().roomTabIndicator()).toBe('accent')
    })

    it("keeps muted rooms silent, even with a mention ('none')", () => {
      roomStore.getState().addRoom(createRoom('muted@conference.example.com', {
        joined: true,
        unreadCount: 4,
        mentionsCount: 2,
        muted: true,
      }))
      expect(roomStore.getState().roomTabIndicator()).toBe('none')
    })

    it('ignores non-joined rooms', () => {
      roomStore.getState().addRoom(createRoom('bookmarked@conference.example.com', {
        joined: false,
        isBookmarked: true,
        unreadCount: 9,
        mentionsCount: 3,
      }))
      expect(roomStore.getState().roomTabIndicator()).toBe('none')
    })
  })

  describe('setActiveRoom', () => {
    it('should set the active room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().setActiveRoom('test@conference.example.com')

      expect(roomStore.getState().activeRoomJid).toBe('test@conference.example.com')
    })

    // This used to protect
    // "activating a room force-zeroes unreadCount". That behaviour is removed —
    // the canonical count is derived exclusively from the archive
    // (recomputeUnreadForRoom) and converges to 0 only through the
    // live-edge convergence, never as a side effect of merely opening the room.
    // This test now protects the opposite: setActiveRoom must leave the count
    // untouched.
    it('does not zero unreadCount when becoming active (count is archive-derived)', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { unreadCount: 3 }))

      roomStore.getState().setActiveRoom('test@conference.example.com')

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.unreadCount).toBe(3)
    })

    it('should allow clearing active room with null', () => {
      roomStore.setState({ activeRoomJid: 'test@conference.example.com' })

      roomStore.getState().setActiveRoom(null)

      expect(roomStore.getState().activeRoomJid).toBeNull()
    })
  })

  // Twin of chatStore's "floor-derived divider plumbing" suite
  // D5). Both controls use a POINTERLESS room, because `computeFloor` is
  // pointer-wins and a pointer would make the deliberate break inert.
  describe('floor-derived divider plumbing (PR C, D5)', () => {
    const RJID = 'floor@conference.example.com'
    const rmsg = (id: string, ts: number): RoomMessage =>
      createMessage(id, RJID, 'alice', 'hi', false, new Date(ts))

    /** Pointerless meta whose ONLY boundary is the join watermark. */
    function seedPointerlessFloor(jid: string, messages: RoomMessage[]): void {
      roomStore.setState((s) => {
        const roomMeta = new Map(s.roomMeta)
        const existing = roomMeta.get(jid)
        const meta: RoomMetadata = {
          ...(existing ?? { unreadCount: 0, mentionsCount: 0, typingUsers: new Set<string>() }),
          unreadCount: 2,
          readPointer: undefined,
          historyFloor: new Date(2000),
        }
        roomMeta.set(jid, meta)

        const rooms = new Map(s.rooms)
        const room = rooms.get(jid)
        if (room) rooms.set(jid, { ...room, readPointer: undefined, historyFloor: new Date(2000) })

        return { roomMeta, messages: new Map(s.messages).set(jid, messages), rooms }
      })
    }

    // `unreadCount` is deliberately 2 while THREE messages sit after the floor:
    // the divider is no longer positioned by counting back N from the end (the
    // deleted ladder would answer 'm3' here), so a stale count must not move it.
    it('activation positions a pointerless room divider from historyFloor', () => {
      roomStore.getState().addRoom(createRoom(RJID))
      seedPointerlessFloor(RJID, [rmsg('m1', 1000), rmsg('m2', 2000), rmsg('m3', 3000), rmsg('m4', 4000)])

      // The REAL activation path — a raw setState never begins a viewport
      // generation and never runs the notification transition.
      roomStore.getState().setActiveRoom(RJID)

      // m2 shares the floor's exact millisecond and still counts as after it —
      // `isAfterBoundary` applies the same keyless-boundary rule as the count.
      expect(roomStore.getState().roomMeta.get(RJID)?.readPointer).toBeUndefined()
      expect(roomStore.getState().firstNewMessageMarkers.get(RJID)).toEqual({ id:'m2' })
    })

    it('resync repositions a pointerless room divider using historyFloor', () => {
      const JID = 'floor-resync@conference.example.com'
      roomStore.getState().addRoom(createRoom(JID))
      seedPointerlessFloor(JID, [
        createMessage('m1', JID, 'alice', 'hi', false, new Date(1000)),
        createMessage('m2', JID, 'alice', 'hi', false, new Date(2000)),
        createMessage('m3', JID, 'alice', 'hi', false, new Date(3000)),
      ])
      // Parked on the WRONG message, so the assertion is a reversal, not a no-op.
      roomStore.setState((s) => ({
        firstNewMessageMarkers: new Map(s.firstNewMessageMarkers).set(JID, { id: 'm3' }),
      }))

      roomStore.getState().resyncDividerToReadPointer(JID)

      expect(roomStore.getState().firstNewMessageMarkers.get(JID)).toEqual({ id:'m2' })
    })
  })

  describe('activateRoom', () => {
    afterEach(() => {
      // Restore the factory default so later tests get a clean resolved-[] mock
      vi.mocked(messageCache.getMessages).mockReset()
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
    })

    it('should hydrate messages from cache before marking the room active', async () => {
      const roomJid = 'test@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid))
      const cached: RoomMessage = {
        type: 'groupchat',
        id: 'cached-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Cached history',
        timestamp: new Date(),
        isOutgoing: false,
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue([cached])

      // Snapshot the in-memory messages at the exact moment activation happens —
      // the unread marker is computed from them, so they must be loaded first
      let messagesAtActivation: RoomMessage[] | undefined
      const unsubscribe = roomStore.subscribe(
        (state) => state.activeRoomJid,
        (activeJid) => {
          if (activeJid === roomJid) {
            messagesAtActivation = roomWindow(roomJid)
          }
        }
      )

      await roomStore.getState().activateRoom(roomJid)
      unsubscribe()

      expect(roomStore.getState().activeRoomJid).toBe(roomJid)
      expect(messagesAtActivation?.map((m) => m.id)).toEqual(['cached-1'])
    })

    it('reports the cache boundary and release without room identifiers', async () => {
      const jid = 'timed@conference.example.com'
      roomStore.getState().addRoom(createRoom(jid))
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
      const events: unknown[] = []
      const stop = subscribeDiagnostics(event => {
        if (event.kind === 'room-open-stage') events.push(event)
      })
      try {
        await roomStore.getState().activateRoom(jid)
        await roomStore.getState().activateRoom(null)
      } finally {
        stop()
      }
      expect(events).toEqual(['start', 'cache-start', 'cache-end', 'activate', 'cancel'].map(stage => ({
        kind: 'room-open-stage', stage, activation: expect.any(Number),
      })))
    })

    it('should deactivate immediately without touching the cache when passed null', async () => {
      roomStore.setState({ activeRoomJid: 'test@conference.example.com' })
      vi.clearAllMocks()

      await roomStore.getState().activateRoom(null)

      expect(roomStore.getState().activeRoomJid).toBeNull()
      expect(messageCache.getMessages).not.toHaveBeenCalled()
    })

    it('publishes the row reference in the first destination snapshot and clears it on a plain switch', async () => {
      const source = 'source@conference.example.com'
      const destination = 'destination@conference.example.com'
      const target = { id: 'shared', stanzaId: 'archive', occupantId: 'author' }
      for (const jid of [source, destination]) roomStore.getState().addRoom(createRoom(jid))
      roomStore.getState().setActiveRoom(source)
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
      const changes: unknown[] = []
      const unsubscribe = roomStore.subscribe((state, previous) => {
        if (state.activeRoomJid !== previous.activeRoomJid || state.targetMessageId !== previous.targetMessageId) {
          changes.push([state.activeRoomJid, state.targetMessageId])
        }
      })
      try {
        await roomStore.getState().activateRoom(destination, target)
        await roomStore.getState().activateRoom(destination, 'another')
        await roomStore.getState().activateRoom(source)
      } finally {
        unsubscribe()
      }
      expect(changes).toEqual([[destination, target], [destination, 'another'], [source, null]])
    })

    it('drops a pending jump on account reset', async () => {
      const jid = 'room@conference.example.com'
      roomStore.getState().addRoom(createRoom(jid))
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
      const opening = roomStore.getState().activateRoom(jid, 'cancelled')
      roomStore.getState().reset()
      await opening
      expect(roomStore.getState()).toMatchObject({ activeRoomJid: null, targetMessageId: null })
    })

    it('should drop a stale activation that resolves after a newer one', async () => {
      roomStore.getState().addRoom(createRoom('slow@conference.example.com'))
      roomStore.getState().addRoom(createRoom('fast@conference.example.com'))

      let resolveSlow: (value: RoomMessage[]) => void = () => {}
      vi.mocked(messageCache.getMessages).mockImplementation((_kind, roomJid, _options?) =>
        roomJid === 'slow@conference.example.com'
          ? new Promise((resolve) => { resolveSlow = resolve })
          : Promise.resolve([])
      )

      const stale = roomStore.getState().activateRoom('slow@conference.example.com', 'stale')
      const fresh = roomStore.getState().activateRoom('fast@conference.example.com', 'winner')
      await fresh
      resolveSlow([])
      await stale

      expect(roomStore.getState().targetMessageId).toBe('winner')
      expect(roomStore.getState().activeRoomJid).toBe('fast@conference.example.com')
    })

    it('flags activationPending while the cache read is in flight, then clears it', async () => {
      const roomJid = 'test@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid))

      // Hold the cache read open so we can observe the in-flight window — this is
      // the gap during which ChatLayout would otherwise flash the empty state.
      let resolveRead: (value: RoomMessage[]) => void = () => {}
      vi.mocked(messageCache.getMessages).mockReturnValue(
        new Promise((resolve) => { resolveRead = resolve })
      )

      expect(roomStore.getState().activationPending).toBe(false)

      const activation = roomStore.getState().activateRoom(roomJid)

      // Synchronously after the call: read is in flight, active room not set yet
      expect(roomStore.getState().activationPending).toBe(true)
      expect(roomStore.getState().activeRoomJid).toBeNull()

      resolveRead([])
      await activation

      // Once the active room lands the flag clears, atomically with activation
      expect(roomStore.getState().activationPending).toBe(false)
      expect(roomStore.getState().activeRoomJid).toBe(roomJid)
    })

    it('does not flag activationPending when deactivating with null', async () => {
      roomStore.setState({ activeRoomJid: 'test@conference.example.com' })

      await roomStore.getState().activateRoom(null)

      expect(roomStore.getState().activationPending).toBe(false)
      expect(roomStore.getState().activeRoomJid).toBeNull()
    })

    it('returns to the list immediately and ignores a cancelled activation when its cache read finishes', async () => {
      const roomJid = 'slow@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid))
      let release: (messages: RoomMessage[]) => void = () => {}
      vi.mocked(messageCache.getMessages).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      const markers = new Map(roomStore.getState().firstNewMessageMarkers)
      const opening = roomStore.getState().activateRoom(roomJid)

      await roomStore.getState().activateRoom(null)
      expect(roomStore.getState().activationPending).toBe(false)
      expect(roomStore.getState().activeRoomJid).toBeNull()

      release([{ type: 'groupchat', id: 'cached', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid, from: `${roomJid}/alice`, nick: 'alice', body: 'Cached history', timestamp: new Date(), isOutgoing: false }])
      await opening
      expect(roomStore.getState().activeRoomJid).toBeNull()
      expect(roomStore.getState().firstNewMessageMarkers).toEqual(markers)
    })

    it('activateRoom reloads the window around a pointer deeper than the latest slice', async () => {
      // Arrange: cache holds 300 messages; the latest-100 slice (returned by
      // loadMessagesFromCache) does NOT contain the message the read pointer names
      // ('msg-150') — the reader left off deep in history. Seeding
      // roomMeta.readPointer directly mimics a persisted read pointer
      // from a prior session (no live activation has run yet in this test).
      // KEYED, as every newly written pointer is: `makeReadPointer` always
      // writes the cache order key and `deserializeReadPointer` reads it back.
      // Without it, `isAfterBoundary` treats every row at the keyless pointer's
      // millisecond as after the boundary, so the divider would
      // correctly-but-conservatively land on msg-150 itself.
      const roomJid = 'test@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
      roomStore.setState((state) => {
        const meta = new Map(state.roomMeta)
        meta.set(roomJid, {
          ...meta.get(roomJid)!,
          readPointer: { order: { role: 'exact', timestamp: new Date(150 * 60_000).getTime(), tiebreak: { kind: 'room', from: `${roomJid}/alice`, id: 'msg-150' } }, identity: { state: 'local', messageId: 'msg-150' } },
        })
        return { roomMeta: meta }
      })

      // Base offsets in minutes-since-epoch so message order matches id order
      // (msg-149 < msg-150 < msg-151 < ... < msg-299) with no collisions.
      const roomMsgAt = (id: string, offsetMinutes: number): RoomMessage => ({
        type: 'groupchat',
        id,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: id,
        timestamp: new Date(offsetMinutes * 60_000),
        isOutgoing: false,
      })

      const latestSlice: RoomMessage[] = Array.from({ length: 100 }, (_, i) => roomMsgAt(`msg-${200 + i}`, 200 + i))
      const aroundSlice: RoomMessage[] = [
        roomMsgAt('msg-149', 149),
        roomMsgAt('msg-150', 150),
        roomMsgAt('msg-151', 151),
      ]
      vi.mocked(messageCache.getMessages).mockResolvedValue(latestSlice)
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue(aroundSlice)

      await roomStore.getState().activateRoom(roomJid)

      expect(messageCache.getMessagesAround).toHaveBeenCalledWith(
        'room',
        roomJid,
        { id: 'msg-150' },
        expect.any(Object)
      )
      const resident = roomStore.getState().messages.get(roomJid)
      expect(resident?.some((m) => m.id === 'msg-150')).toBe(true)
      expect(roomStore.getState().firstNewMessageMarkers.get(roomJid)).toEqual({ id:'msg-151' })
    })
  })

  describe('activeRoom', () => {
    it('should return the active room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { name: 'Test Room' }))
      roomStore.setState({ activeRoomJid: 'test@conference.example.com' })

      const active = roomStore.getState().activeRoom()

      expect(active?.jid).toBe('test@conference.example.com')
      expect(active?.name).toBe('Test Room')
    })

    it('should return undefined when no room is active', () => {
      expect(roomStore.getState().activeRoom()).toBeUndefined()
    })
  })

  describe('activeMessages', () => {
    it('should return messages from active room', () => {
      const messages = [
        createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello'),
        createMessage('msg2', 'test@conference.example.com', 'bob', 'Hi there'),
      ]
      roomStore.getState().addRoom(createRoom('test@conference.example.com'), messages)
      roomStore.setState({ activeRoomJid: 'test@conference.example.com' })

      const activeMessages = roomStore.getState().activeMessages()

      expect(activeMessages.length).toBe(2)
      expect(activeMessages[0].body).toBe('Hello')
      expect(activeMessages[1].body).toBe('Hi there')
    })

    it('should return empty array when no room is active', () => {
      expect(roomStore.getState().activeMessages()).toEqual([])
    })
  })

  describe('reset', () => {
    it('should clear all rooms and active room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.setState({ activeRoomJid: 'test@conference.example.com' })

      roomStore.getState().reset()

      expect(roomStore.getState().rooms.size).toBe(0)
      expect(roomStore.getState().activeRoomJid).toBeNull()
    })

    // Source: a room's Siri suggestion opened on launch waits for this flag;
    // another account's rooms must not count as this account's bookmarks.
    it('forgets that the bookmarks loaded on logout and on account switch', () => {
      roomStore.getState().markBookmarksLoaded()
      roomStore.getState().reset()
      expect(roomStore.getState().bookmarksLoaded).toBe(false)

      roomStore.getState().markBookmarksLoaded()
      roomStore.getState().switchAccount('other@example.com')
      expect(roomStore.getState().bookmarksLoaded).toBe(false)
    })
  })

  // ==================== Occupant Tests ====================

  describe('mergeRoomMAMMessages gap tracking (persisted roomGaps)', () => {
    const jid = 'room@conference.example.com'

    it('records a persisted GapInterval when a forward catch-up ends incomplete', async () => {
      const recent: RoomMessage = {
        type: 'groupchat', id: 'recent', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'recent', timestamp: new Date('2026-06-10T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().addRoom(createRoom(jid), [recent])

      const fetched: RoomMessage = {
        type: 'groupchat', id: 'edge', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'edge', timestamp: new Date('2026-05-14T09:00:00Z'), isOutgoing: false,
      }
      // Forward catch-up truncated (complete=false) at the edge message.
      roomStore.getState().mergeRoomMAMMessages(jid, [fetched], {}, false, 'forward', { extras: { walkOriginTs: 0 } })

      // Formation defers until the page is durably cached.
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.get(jid)).toEqual([{
          start: new Date('2026-05-14T09:00:00Z').getTime(), // newest fetched
          end: new Date('2026-06-10T00:00:00Z').getTime(),   // oldest held above the gap
        }])
      })
    })

    it('clears the persisted gap when a forward catch-up completes', () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{ start: 1000, end: 5000 }]]]) })

      roomStore.getState().mergeRoomMAMMessages(jid, [], {}, true, 'forward', { extras: { walkOriginTs: 1000 } })

      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
    })

    it('plants a seam when a fetch-latest page lands disjoint above held history', async () => {
      const held: RoomMessage = {
        type: 'groupchat', id: 'held', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'held', timestamp: new Date('2026-07-06T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().addRoom(createRoom(jid, { joined: true, lastMessage: held
}), [held])

      const fetched: RoomMessage = {
        type: 'groupchat', id: 'fresh', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z'), isOutgoing: false,
      }
      // backward + isFetchLatest=true = a `before:''` fetch-latest page
      roomStore.getState().mergeRoomMAMMessages(jid, [fetched], {}, true, 'backward', { preserveGapMarker: false, isFetchLatest: true })

      // Formation defers until the page is durably cached.
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.get(jid)).toEqual([{
          start: new Date('2026-07-06T00:00:00Z').getTime(),
          end: new Date('2026-07-15T00:00:00Z').getTime(),
        }])
      })
      // Proven resident boundary → coverage is NOT flagged unproven (no over-suppression).
      expect(roomStore.getState().getRoomMAMQueryState(jid).coverageBottomUnproven).not.toBe(true)
    })

    it('does NOT plant a seam when the fetch-latest page overlaps held history (dedupe)', () => {
      const held: RoomMessage = {
        type: 'groupchat', id: 'shared', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'shared', timestamp: new Date('2026-07-14T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().addRoom(createRoom(jid, { joined: true, lastMessage: held
}), [held])

      const fresh: RoomMessage = {
        type: 'groupchat', id: 'fresh', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z'), isOutgoing: false,
      }
      const dupe: RoomMessage = { ...held } // same id → dedupe hit → connection proof
      roomStore.getState().mergeRoomMAMMessages(jid, [dupe, fresh], {}, true, 'backward', { preserveGapMarker: false, isFetchLatest: true })

      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
    })

    it('seeds and persists the coverage record when a forward catch-up completes', async () => {
      // End-to-end wiring for the bootstrap: before this, a record could only be
      // born from a `before:''` fetch-latest, which only happens on an entity's
      // first-ever sync — so every already-cached room never got one and Phase B
      // fell back to the raw cache bottom.
      const held: RoomMessage = {
        type: 'groupchat', id: 'held', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'held', timestamp: new Date('2026-07-20T00:00:00Z'), isOutgoing: false,
        stanzaId: 'local-edge',
      }
      roomStore.getState().addRoom(createRoom(jid, { joined: true, lastMessage: held
}), [held])
      expect(roomStore.getState().getRoomCoverage(jid)).toBeUndefined()

      const fetched: RoomMessage = {
        type: 'groupchat', id: 'caught-up', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'caught up', timestamp: new Date('2026-07-21T00:00:00Z'), isOutgoing: false,
        stanzaId: 'newer',
      }
      // Forward catch-up resumed from 'local-edge' and reached live.
      const lookup = vi.spyOn(messageCache, 'resolveArchivePosition').mockResolvedValue(exactPosition(held, 'room'))
      try {
        roomStore.getState().mergeRoomMAMMessages(jid, [fetched], { first: 'newer' }, true, 'forward', { preserveGapMarker: false, isFetchLatest: false, extras: { initialAfter: 'local-edge' } })

        await vi.waitFor(() => {
          expect(roomStore.getState().getRoomCoverage(jid)).toEqual({ bottomId: 'local-edge', countBottomId: 'local-edge' })
        })
        // ...and it reached localStorage, so it survives the next fresh session.
        const persisted = Object.entries(localStorageMock._store)
          .find(([k]) => k.startsWith('fluux-room-coverage'))
        expect(persisted?.[1]).toContain('local-edge')
      } finally { lookup.mockRestore() }
    })

    it('does NOT mark the visible timeline complete when a Phase B deep probe reaches the archive start below the resident window', () => {
      // Reproduces the "cannot scroll back past the activation slice" regression.
      // The resident window is the latest-N activation slice (July). Phase B — a
      // BACKGROUND read-pointer stitch — seeds from the true cache bottom
      // (January, thousands of messages BELOW the resident window) and walks down
      // until the server reports complete=true at the archive start.
      //
      // That completion is real, but it describes the ARCHIVE bottom, not the
      // user's visible timeline. Folding it into isHistoryComplete makes the UI
      // draw "Beginning of conversation" at the top of the July slice and disable
      // load-more, stranding all the older history that is already cached.
      const residentTop: RoomMessage = {
        type: 'groupchat', id: 'july-top', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'resident window top', timestamp: new Date('2026-07-13T14:21:40Z'),
        isOutgoing: false, stanzaId: 'july-top-archive-id',
      }
      roomStore.getState().addRoom(createRoom(jid, {
        joined: true, lastMessage: residentTop,
      }), [residentTop])

      // A Phase B page from January: it resumed from the cache-bottom cursor,
      // NOT from the resident window's oldest message, and hit the archive start.
      const januaryPage: RoomMessage = {
        type: 'groupchat', id: 'jan-first', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'first message ever', timestamp: new Date('2026-01-26T15:12:00Z'),
        isOutgoing: false, stanzaId: 'jan-first-archive-id',
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [januaryPage], { first: 'jan-first-archive-id' }, true, 'backward', { preserveGapMarker: false, isFetchLatest: false, extras: { initialBefore: 'cache-bottom-archive-id' } })

      // The user's timeline still starts at the July slice — older history exists
      // both on the server and in the local cache, so load-more must stay enabled.
      expect(roomStore.getState().getRoomMAMQueryState(jid).isHistoryComplete).toBe(false)
    })

    it('DOES mark the timeline complete when scroll-back resumes from the resident bottom and reaches the archive start', () => {
      // Control for the Phase B case above: this is the genuine "user scrolled to
      // the very beginning" path — fetchOlderHistory paginates from the resident
      // window's own oldest archive id, so complete=true really does mean the
      // visible timeline reached the start. The fix must not suppress this.
      const residentBottom: RoomMessage = {
        type: 'groupchat', id: 'oldest-resident', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'oldest resident', timestamp: new Date('2026-02-01T00:00:00Z'),
        isOutgoing: false, stanzaId: 'oldest-resident-archive-id',
      }
      roomStore.getState().addRoom(createRoom(jid, {
        joined: true, lastMessage: residentBottom,
      }), [residentBottom])

      const firstEver: RoomMessage = {
        type: 'groupchat', id: 'jan-first', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'first message ever', timestamp: new Date('2026-01-26T15:12:00Z'),
        isOutgoing: false, stanzaId: 'jan-first-archive-id',
      }
      // Cursor IS the resident window's oldest archive id → contiguous page.
      roomStore.getState().mergeRoomMAMMessages(jid, [firstEver], { first: 'jan-first-archive-id' }, true, 'backward', { preserveGapMarker: false, isFetchLatest: false, extras: { initialBefore: 'oldest-resident-archive-id' } })

      expect(roomStore.getState().getRoomMAMQueryState(jid).isHistoryComplete).toBe(true)
    })

    it('does NOT plant a seam for a plain backward pagination page (isFetchLatest omitted)', () => {
      const held: RoomMessage = {
        type: 'groupchat', id: 'held', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'held', timestamp: new Date('2026-07-06T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().addRoom(createRoom(jid, { joined: true, lastMessage: held
}), [held])
      const older: RoomMessage = {
        type: 'groupchat', id: 'older', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'older', timestamp: new Date('2026-07-01T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [older], {}, false, 'backward')

      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
    })

    it('does not plant a seam from a preview timestamp when the resident array is empty; flags coverage unproven instead (finding 10)', () => {
      const held: RoomMessage = {
        type: 'groupchat', id: 'held', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'held', timestamp: new Date('2026-07-06T00:00:00Z'), isOutgoing: false,
      }
      // Fresh-run shape: resident array EMPTY, preview (meta.lastMessage) persisted.
      // The preview may be an unarchived message → it must NOT anchor a seam.
      roomStore.getState().addRoom(createRoom(jid, { joined: true, lastMessage: held }))

      const fetched: RoomMessage = {
        type: 'groupchat', id: 'fresh', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [fetched], {}, true, 'backward', { preserveGapMarker: false, isFetchLatest: true })

      // No spurious seam from the (possibly unarchived) preview.
      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
      // Coverage flagged unproven so the seeder won't treat cache-oldest as contiguous.
      expect(roomStore.getState().getRoomMAMQueryState(jid).coverageBottomUnproven).toBe(true)
    })

    it('survives an unrelated later merge that does not re-affirm the flag (finding 10 follow-up: setMAMQueryCompleted must not wipe it)', () => {
      const held: RoomMessage = {
        type: 'groupchat', id: 'held', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'held', timestamp: new Date('2026-07-06T00:00:00Z'), isOutgoing: false,
      }
      // Fresh-run shape: resident array EMPTY, preview persisted. Room stays
      // non-active so the resident array is never populated by either merge.
      roomStore.getState().addRoom(createRoom(jid, { joined: true, lastMessage: held }))

      const fetched: RoomMessage = {
        type: 'groupchat', id: 'fresh', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [fetched], {}, true, 'backward', { preserveGapMarker: false, isFetchLatest: true })
      expect(roomStore.getState().getRoomMAMQueryState(jid).coverageBottomUnproven).toBe(true)

      // Second, unrelated merge: ordinary backward pagination (isFetchLatest
      // omitted). Hits neither coverage-proving branch (resident stays empty,
      // no gap was recorded) — must NOT touch coverageBottomUnproven.
      const older: RoomMessage = {
        type: 'groupchat', id: 'older', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'older', timestamp: new Date('2026-07-01T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [older], {}, false, 'backward')

      // The flag must survive across the unrelated merge.
      expect(roomStore.getState().getRoomMAMQueryState(jid).coverageBottomUnproven).toBe(true)
    })

    it('does NOT flag coverage unproven for a brand-new empty room whose first fetch-latest is contiguous-to-live', () => {
      // No preview, nothing held below — genuinely contiguous-to-live; must NOT
      // be suppressed (Phase B can still seed from it).
      roomStore.getState().addRoom(createRoom(jid, { joined: true }))

      const fetched: RoomMessage = {
        type: 'groupchat', id: 'fresh', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'fresh', timestamp: new Date('2026-07-15T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [fetched], {}, true, 'backward', { preserveGapMarker: false, isFetchLatest: true })

      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
      expect(roomStore.getState().getRoomMAMQueryState(jid).coverageBottomUnproven).toBeFalsy()
    })

    it('backward closure: a scroll-up page reaching into the gap shrinks it; crossing clears it', async () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        end: new Date('2026-07-14T00:00:00Z').getTime(),
      }]]]) })

      const mid: RoomMessage = {
        type: 'groupchat', id: 'mid', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'mid', timestamp: new Date('2026-07-10T00:00:00Z'), isOutgoing: false,
      }
      const upper: RoomMessage = {
        type: 'groupchat', id: 'upper', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'upper', timestamp: new Date('2026-07-14T06:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [mid, upper], {}, false, 'backward')
      // The shrink is a hole-reducing transition of an existing gap: it is
      // deferred until the page is durably cached (crash-window safety).
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.get(jid)).toEqual([{
          start: new Date('2026-07-06T00:00:00Z').getTime(),
          end: new Date('2026-07-10T00:00:00Z').getTime(),
        }])
      })

      const below: RoomMessage = {
        type: 'groupchat', id: 'below', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'below', timestamp: new Date('2026-07-05T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [below, mid], {}, false, 'backward')
      // Clearance is deferred until the page is durably cached (crash-window
      // safety); the mocked roomSaveMessages resolves immediately, so waitFor.
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
      })
    })

    it('backward CLEARANCE with persistable messages is deferred until the page is durably cached', async () => {
      // Crash window: the gap deletion is persisted (localStorage) while
      // roomSaveMessages to IndexedDB is fire-and-forget. A crash in between
      // leaves cache [old][HOLE][new] with no marker. The deletion must wait
      // for the durable write.
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        end: new Date('2026-07-14T00:00:00Z').getTime(),
      }]]]) })

      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((resolve) => { resolveSave = resolve })
      )

      const below: RoomMessage = {
        type: 'groupchat', id: 'below', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'below', timestamp: new Date('2026-07-05T00:00:00Z'), isOutgoing: false,
      }
      const above: RoomMessage = {
        type: 'groupchat', id: 'above', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'above', timestamp: new Date('2026-07-14T06:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [below, above], {}, false, 'backward')

      // Immediately after the merge — and while the write is pending — the
      // gap must still be recorded (in the map AND in localStorage).
      expect(roomStore.getState().roomGaps.has(jid)).toBe(true)
      await Promise.resolve()
      expect(roomStore.getState().roomGaps.has(jid)).toBe(true)

      resolveSave(true)
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
      })
    })

    it('forward ADVANCE of an existing gap is deferred until the page is durably cached', async () => {
      // Persisting the advance (startId → page.last) synchronously, while the
      // IndexedDB write is still in flight, opens a crash window: a crash in
      // between resumes `after: page.last` and skips the page forever.
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        startId: 'old-cursor',
      }]]]) })

      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((resolve) => { resolveSave = resolve })
      )

      const m: RoomMessage = {
        type: 'groupchat', id: 'fwd', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z'), isOutgoing: false,
      }
      // Incomplete forward page: gap start moves up and startId advances to page.last.
      roomStore.getState().mergeRoomMAMMessages(jid, [m], { last: 'new-cursor' }, false, 'forward', { extras: { walkOriginTs: new Date('2026-07-06T00:00:00Z').getTime() } })

      // Advance must NOT be visible while the write is pending.
      expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('old-cursor')
      await Promise.resolve()
      expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('old-cursor')

      resolveSave(true)
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('new-cursor')
      })
    })

    it('gap transition is dropped when the durable write reports failure', async () => {
      // A quota-exceeded / aborted transaction resolves false (never throws):
      // the cursor must NOT advance past data that was never stored.
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        startId: 'old-cursor',
      }]]]) })
      vi.mocked(messageCache.saveMessages).mockResolvedValue(false)

      const m: RoomMessage = {
        type: 'groupchat', id: 'fwd', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [m], { last: 'new-cursor' }, false, 'forward')
      await Promise.resolve()
      await Promise.resolve()
      expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('old-cursor')
    })

    it('gap FORMATION with persistable messages is deferred too (its startId is this page\'s page.last)', async () => {
      // A formed forward gap carries page.last as startId — a
      // cursor INTO this very page. Publishing it before the write commits
      // has exactly the deletion/advance crash window.
      roomStore.getState().addRoom(createRoom(jid))
      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((resolve) => { resolveSave = resolve })
      )

      const m: RoomMessage = {
        type: 'groupchat', id: 'fwd', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [m], { last: 'c1' }, false, 'forward', { extras: { walkOriginTs: 0 } })

      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
      await Promise.resolve()
      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)

      resolveSave(true)
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('c1')
      })
    })

    it('a later page cannot advance the gap past an earlier page whose write failed (per-room save chain)', async () => {
      // Room forward catch-up merges page by page, each with its
      // own IndexedDB transaction. If page N's write fails but page N+1's
      // succeeds, N+1's deferred advance must NOT apply — the cursor would
      // leap over the never-stored page N.
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{
        start: new Date('2026-07-01T00:00:00Z').getTime(),
        startId: 'cursor-0',
      }]]]) })

      let resolveN!: (ok: boolean) => void
      let resolveN1!: (ok: boolean) => void
      vi.mocked(messageCache.saveMessages)
        .mockReturnValueOnce(new Promise<boolean>((r) => { resolveN = r }))
        .mockReturnValueOnce(new Promise<boolean>((r) => { resolveN1 = r }))

      const mN: RoomMessage = {
        type: 'groupchat', id: 'n', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'n', timestamp: new Date('2026-07-02T00:00:00Z'), isOutgoing: false,
      }
      const mN1: RoomMessage = {
        type: 'groupchat', id: 'n1', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'n1', timestamp: new Date('2026-07-03T00:00:00Z'), isOutgoing: false,
      }
      // Page N then page N+1, both in flight before either write settles.
      roomStore.getState().mergeRoomMAMMessages(jid, [mN], { last: 'cursor-N' }, false, 'forward')
      roomStore.getState().mergeRoomMAMMessages(jid, [mN1], { last: 'cursor-N1' }, false, 'forward')

      resolveN(false)
      resolveN1(true)
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()

      // Frozen at the pre-walk cursor: page N was never stored.
      expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('cursor-0')
    })

    it('sequential successful pages advance the gap fully; overlapping ones lag but never skip', async () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{
        start: new Date('2026-07-01T00:00:00Z').getTime(),
        startId: 'cursor-0',
      }]]]) })

      const mN: RoomMessage = {
        type: 'groupchat', id: 'n', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'n', timestamp: new Date('2026-07-02T00:00:00Z'), isOutgoing: false,
      }
      const mN1: RoomMessage = {
        type: 'groupchat', id: 'n1', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'n1', timestamp: new Date('2026-07-03T00:00:00Z'), isOutgoing: false,
      }
      // Real-world shape: the IDB write resolves before the next page's merge
      // (network RTT >> IDB commit) → each advance lands.
      roomStore.getState().mergeRoomMAMMessages(jid, [mN], { last: 'cursor-N' }, false, 'forward', { extras: { walkOriginTs: new Date('2026-07-01T00:00:00Z').getTime() } })
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('cursor-N')
      })
      roomStore.getState().mergeRoomMAMMessages(jid, [mN1], { last: 'cursor-N1' }, false, 'forward', { extras: { walkOriginTs: new Date('2026-07-01T00:00:00Z').getTime() } })
      await vi.waitFor(() => {
        expect(roomStore.getState().roomGaps.get(jid)?.[0]?.startId).toBe('cursor-N1')
      })
    })

    it('gap FORMATION is dropped when the durable write reports failure', async () => {
      roomStore.getState().addRoom(createRoom(jid))
      vi.mocked(messageCache.saveMessages).mockResolvedValue(false)

      const m: RoomMessage = {
        type: 'groupchat', id: 'fwd', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [m], { last: 'c1' }, false, 'forward')
      await Promise.resolve()
      await Promise.resolve()
      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
    })

    it('fetch-latest establishes the coverage record and it survives resetRoomMAMStates (fresh session)', async () => {
      roomStore.getState().addRoom(createRoom(jid))
      const m: RoomMessage = {
        type: 'groupchat', id: 'm1', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a', stanzaId: 'sid-1',
        body: 'm1', timestamp: new Date('2026-07-15T00:00:00Z'), isOutgoing: false,
      }
      const lookup = vi.spyOn(messageCache, 'resolveArchivePosition').mockResolvedValue(exactPosition(m, 'room'))
      try {
        roomStore.getState().mergeRoomMAMMessages(jid, [m], { first: 'sid-1', last: 'sid-1' }, false, 'backward', { preserveGapMarker: false, isFetchLatest: true, extras: { initialBefore: '', fetchLatestTopId: 'sid-1' } })
        await vi.waitFor(() => {
          expect(roomStore.getState().getRoomCoverage(jid)).toEqual({ bottomId: 'sid-1', topId: 'sid-1', countBottomId: 'sid-1' })
        })
        roomStore.getState().resetRoomMAMStates()
        expect(roomStore.getState().getRoomCoverage(jid)).toEqual({ bottomId: 'sid-1', topId: 'sid-1', countBottomId: 'sid-1' })
      } finally { lookup.mockRestore() }
    })

    it('signal-only give-up (zero messages) records coverage immediately (nothing to persist)', () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.getState().mergeRoomMAMMessages(jid, [], { first: 'p5-first', last: 'p5-last' }, false, 'backward', { preserveGapMarker: false, isFetchLatest: true, extras: { initialBefore: '', fetchLatestTopId: 'p1-last' } })
      expect(roomStore.getState().getRoomCoverage(jid)).toEqual({ bottomId: 'p5-first', topId: 'p1-last', countBottomId: null })
    })

    it('coverage bottom advance with persistable messages defers until the durable write commits', async () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomCoverage: new Map([[jid, { bottomId: 'deep', topId: 'top' }]]) })
      let resolveSave!: (committed: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(new Promise<boolean>((r) => { resolveSave = r }))

      const older: RoomMessage = {
        type: 'groupchat', id: 'old', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a', stanzaId: 'deeper',
        body: 'old', timestamp: new Date('2026-07-01T00:00:00Z'), isOutgoing: false,
      }
      // Plain backward page resumed id-exactly from the coverage bottom.
      roomStore.getState().mergeRoomMAMMessages(jid, [older], { first: 'deeper' }, false, 'backward', { preserveGapMarker: false, isFetchLatest: false, extras: { initialBefore: 'deep' } })
      expect(roomStore.getState().getRoomCoverage(jid)?.bottomId).toBe('deep')
      resolveSave(true)
      await vi.waitFor(() => {
        expect(roomStore.getState().getRoomCoverage(jid)?.bottomId).toBe('deeper')
      })
    })

    it.each([
      ['a background room', false],
      ['the active room', true],
    ])('a coverage advance carried only by no-local-store messages lands in memory as well as on disk (%s)', (_label, active) => {
      roomStore.getState().addRoom(createRoom(jid))
      if (active) roomStore.getState().setActiveRoom(jid)
      roomStore.setState({ roomCoverage: new Map([[jid, { bottomId: 'deep' }]]) })

      const older = {
        type: 'groupchat', id: 'old', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a', stanzaId: 'deeper',
        body: 'old', timestamp: new Date('2026-07-01T00:00:00Z'), isOutgoing: false, noLocalStore: true,
      } as RoomMessage
      // Nothing persistable and no save in flight: the transition applies immediately.
      roomStore.getState().mergeRoomMAMMessages(jid, [older], { first: 'deeper' }, false, 'backward', { preserveGapMarker: false, isFetchLatest: false, extras: { initialBefore: 'deep' } })

      const persisted = Object.entries(localStorageMock._store)
        .filter(([key]) => key.startsWith('fluux-room-coverage'))
        .map(([, value]) => value)
      expect(persisted.some((value) => value.includes('deeper'))).toBe(true)
      expect(roomStore.getState().getRoomCoverage(jid)?.bottomId).toBe('deeper')
    })

    it('coverage advance is dropped when the durable write reports failure', async () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomCoverage: new Map([[jid, { bottomId: 'deep' }]]) })
      vi.mocked(messageCache.saveMessages).mockResolvedValue(false)

      const older: RoomMessage = {
        type: 'groupchat', id: 'old', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a', stanzaId: 'deeper',
        body: 'old', timestamp: new Date('2026-07-01T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [older], { first: 'deeper' }, false, 'backward', { preserveGapMarker: false, isFetchLatest: false, extras: { initialBefore: 'deep' } })
      await Promise.resolve()
      await Promise.resolve()
      expect(roomStore.getState().getRoomCoverage(jid)?.bottomId).toBe('deep')
    })

    it('clearRoomCoverage with ifBottomId only clears a matching record', () => {
      roomStore.setState({ roomCoverage: new Map([[jid, { bottomId: 'x' }]]) })
      roomStore.getState().clearRoomCoverage(jid, 'other')
      expect(roomStore.getState().getRoomCoverage(jid)).toBeDefined()
      roomStore.getState().clearRoomCoverage(jid, 'x')
      expect(roomStore.getState().getRoomCoverage(jid)).toBeUndefined()
    })

    it('removeRoom drops the room gap and coverage entries (its IDB messages are deleted)', () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({
        roomGaps: new Map([[jid, [{ start: 1000, startId: 'x' }]]]),
        roomCoverage: new Map([[jid, { bottomId: 'b' }]]),
      })
      roomStore.getState().removeRoom(jid)
      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
      expect(roomStore.getState().getRoomCoverage(jid)).toBeUndefined()
    })

    it('reset clears the persisted coverage storage alongside the gap storage', () => {
      roomStore.setState({ roomCoverage: new Map([[jid, { bottomId: 'b' }]]) })
      roomStore.getState().reset()
      expect(roomStore.getState().roomCoverage.size).toBe(0)
      const coverageKeys = Object.keys(localStorageMock._store).filter((k) => k.startsWith('fluux-room-coverage'))
      expect(coverageKeys).toHaveLength(0)
    })

    it('a deferred commit captured before switchAccount never lands in the new account state', async () => {
      // The chain is cleared on switch, but a gate captured
      // BEFORE the switch still resolves — its apply must be epoch-guarded.
      roomStore.getState().addRoom(createRoom(jid))
      let resolveSave!: (ok: boolean) => void
      vi.mocked(messageCache.saveMessages).mockReturnValue(
        new Promise<boolean>((r) => { resolveSave = r })
      )
      const m: RoomMessage = {
        type: 'groupchat', id: 'fwd', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'fwd', timestamp: new Date('2026-07-07T00:00:00Z'), isOutgoing: false,
      }
      // Formation deferred on the held write.
      roomStore.getState().mergeRoomMAMMessages(jid, [m], { last: 'c1' }, false, 'forward')

      roomStore.getState().switchAccount('other@example.com')
      resolveSave(true)
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve()

      // The stale formation must NOT materialize in the fresh account state.
      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
      expect(roomStore.getState().getRoomCoverage(jid)).toBeUndefined()
    })

    it('windowed context fetches (preserveGapMarker) never touch the coverage record', () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomCoverage: new Map([[jid, { bottomId: 'deep' }]]) })
      const island: RoomMessage = {
        type: 'groupchat', id: 'island', originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a', stanzaId: 'island-id',
        body: 'island', timestamp: new Date('2026-06-01T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [island], { first: 'island-id' }, true, 'backward', { preserveGapMarker: true, isFetchLatest: true, extras: { initialBefore: '' } })
      expect(roomStore.getState().getRoomCoverage(jid)).toEqual({ bottomId: 'deep' })
    })

    it('backward CLEARANCE with zero new persistable messages deletes immediately', () => {
      // Nothing new to persist → no crash window → no reason to defer.
      const above: RoomMessage = {
        type: 'groupchat', id: 'above', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'above', timestamp: new Date('2026-07-14T06:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().addRoom(createRoom(jid), [above])
      roomStore.setState({ roomGaps: new Map([[jid, [{ start: new Date('2026-07-06T00:00:00Z').getTime() }]]]) })

      // complete=true from above the gap, but the page is all duplicates.
      roomStore.getState().mergeRoomMAMMessages(jid, [{ ...above }], {}, true, 'backward')

      expect(roomStore.getState().roomGaps.has(jid)).toBe(false)
    })

    it('backward closure: an older-region page below the gap leaves it untouched', () => {
      roomStore.getState().addRoom(createRoom(jid))
      const gap = {
        start: new Date('2026-07-06T00:00:00Z').getTime(),
        end: new Date('2026-07-14T00:00:00Z').getTime(),
      }
      roomStore.setState({ roomGaps: new Map([[jid, [gap]]]) })

      const ancient: RoomMessage = {
        type: 'groupchat', id: 'ancient', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'ancient', timestamp: new Date('2026-07-01T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [ancient], {}, true, 'backward')
      expect(roomStore.getState().roomGaps.get(jid)).toEqual([gap])
    })

    it('a signal-only incomplete forward page preserves the persisted gap and advances its coverage cursor', () => {
      // All-signal page (reactions/receipts only): zero displayable messages
      // but page.last IS set. The gap must survive (the page proves nothing
      // about the hole) with startId advanced to the last fetched archive id.
      roomStore.getState().addRoom(createRoom(jid))
      const start = new Date('2026-07-06T00:00:00Z').getTime()
      roomStore.setState({ roomGaps: new Map([[jid, [{ start, startId: 'old' }]]]) })

      roomStore.getState().mergeRoomMAMMessages(jid, [], { last: 'sig-99' }, false, 'forward', { extras: { walkOriginTs: start } })

      expect(roomStore.getState().roomGaps.get(jid)).toEqual([{ start, startId: 'sig-99' }])
    })

    it('leaves the persisted gap untouched when preserveGapMarker is set (bounded repair)', () => {
      roomStore.getState().addRoom(createRoom(jid))
      roomStore.setState({ roomGaps: new Map([[jid, [{ start: 1000, end: 5000 }]]]) })

      // A bounded force repair completes within its window — must not clear an older gap.
      roomStore.getState().mergeRoomMAMMessages(jid, [], {}, true, 'forward', { preserveGapMarker: true })

      expect(roomStore.getState().roomGaps.get(jid)).toEqual([{ start: 1000, end: 5000 }])
    })

    it('scopes persisted gaps to the user JID (no cross-account leak)', async () => {
      localStorageMock.clear() // isolate from other tests' unscoped writes
      setStorageScopeJid('alice@example.com')
      try {
        const recent: RoomMessage = {
          type: 'groupchat', id: 'recent', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
          body: 'recent', timestamp: new Date('2026-06-10T00:00:00Z'), isOutgoing: false,
        }
        roomStore.getState().addRoom(createRoom(jid), [recent])
        const fetched: RoomMessage = {
          type: 'groupchat', id: 'edge', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
          body: 'edge', timestamp: new Date('2026-05-14T09:00:00Z'), isOutgoing: false,
        }
        roomStore.getState().mergeRoomMAMMessages(jid, [fetched], {}, false, 'forward', { extras: { walkOriginTs: 0 } })

        // Formation defers until the page is durably cached.
        await vi.waitFor(() => {
          expect(roomStore.getState().roomGaps.has(jid)).toBe(true)
        })
        // Stored under the per-account key — NOT the bare key, NOT another account's key.
        expect(localStorageMock._store['fluux-room-gaps:alice@example.com']).toBeDefined()
        expect(localStorageMock._store['fluux-room-gaps']).toBeUndefined()
        expect(localStorageMock._store['fluux-room-gaps:bob@example.com']).toBeUndefined()
      } finally {
        _resetStorageScopeForTesting()
      }
    })

    it('clearRoomGapAnchor strips a MATCHING startId, keeps start, and persists the healed gap', () => {
      const start = new Date('2026-07-06T00:00:00Z').getTime()
      roomStore.setState({ roomGaps: new Map([[jid, [{ start, startId: 'purged' }]]]) })

      roomStore.getState().clearRoomGapAnchor(jid, 'purged')

      expect(roomStore.getState().roomGaps.get(jid)).toEqual([{ start }])
      // Persisted immediately: the heal must survive a reload, otherwise the
      // next session re-anchors on the purged id and re-degrades.
      //
      // Address the unscoped row this test writes rather than the first key
      // that happens to match the prefix: the mock store still holds
      // `fluux-room-gaps:alice@example.com` from an earlier test, that key was
      // inserted first, and it never contained 'purged' — so the `find` made
      // the assertion below pass without reading this test's row at all.
      const persisted = localStorageMock._store['fluux-room-gaps']
      expect(persisted).toBeDefined()
      expect(persisted).not.toContain('purged')
    })

    it('clearRoomGapAnchor does NOT strip a non-matching startId (anchor already advanced)', () => {
      roomStore.setState({ roomGaps: new Map([[jid, [{ start: 1000, startId: 'newer' }]]]) })

      roomStore.getState().clearRoomGapAnchor(jid, 'purged')

      expect(roomStore.getState().roomGaps.get(jid)).toEqual([{ start: 1000, startId: 'newer' }])
    })

    it('persists roomGaps to localStorage so the marker survives a reload', async () => {
      const recent: RoomMessage = {
        type: 'groupchat', id: 'recent', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/b`, nick: 'b',
        body: 'recent', timestamp: new Date('2026-06-10T00:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().addRoom(createRoom(jid), [recent])
      const fetched: RoomMessage = {
        type: 'groupchat', id: 'edge', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid: jid, from: `${jid}/a`, nick: 'a',
        body: 'edge', timestamp: new Date('2026-05-14T09:00:00Z'), isOutgoing: false,
      }
      roomStore.getState().mergeRoomMAMMessages(jid, [fetched], {}, false, 'forward', { extras: { walkOriginTs: 0 } })

      // Formation defers until the page is durably cached.
      //
      // Address the exact row this test writes. Scanning every value in the
      // mock store made this hollow: an earlier test in this describe merges
      // the SAME fetched message under `fluux-room-gaps:alice@example.com`, and
      // the mock store is never cleared between tests, so `.some()` was
      // satisfied by that stale row whether or not this test persisted anything.
      await vi.waitFor(() => {
        const persisted = localStorageMock._store['fluux-room-gaps']
        expect(persisted).toBeDefined()
        // Serialized as epoch ms, not as an ISO string.
        expect(persisted).not.toContain('2026-05-14')
        expect(persisted).toContain(String(new Date('2026-05-14T09:00:00Z').getTime()))
      })
    })
  })

  describe('addOccupant', () => {
    it('should add an occupant to a room', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        affiliation: 'member',
        role: 'participant',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.occupants.size).toBe(1)
      expect(room?.occupants.get('alice')?.nick).toBe('alice')
    })

    it('preserves a fetched avatar across a presence update (unchanged hash)', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      // Occupant joins, carrying only the XEP-0153 avatar hash from presence.
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'zoidberg',
        affiliation: 'member',
        role: 'participant',
        avatarHash: 'hash123',
      })

      // Async XEP-0398 fetch resolves the blob URL onto the occupant + cache.
      roomStore.getState().updateOccupantAvatar('test@conference.example.com', 'zoidberg', 'blob:zoidberg', 'hash123')
      expect(roomStore.getState().rooms.get('test@conference.example.com')?.occupants.get('zoidberg')?.avatar).toBe('blob:zoidberg')

      // A later presence update (e.g. status change) carries only the hash, never the blob.
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'zoidberg',
        affiliation: 'member',
        role: 'participant',
        show: 'away',
        avatarHash: 'hash123',
      })

      // The occupant must keep its resolved avatar — otherwise the members list drops to a letter.
      const occ = roomStore.getState().rooms.get('test@conference.example.com')?.occupants.get('zoidberg')
      expect(occ?.avatar).toBe('blob:zoidberg')
      expect(occ?.show).toBe('away')
    })

    it('preserves a fetched avatar across a presence update with no hash', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'zoidberg', affiliation: 'member', role: 'participant', avatarHash: 'hash123',
      })
      roomStore.getState().updateOccupantAvatar('test@conference.example.com', 'zoidberg', 'blob:zoidberg', 'hash123')

      // Presence update with no vcard-temp:x:update at all (avatarHash undefined).
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'zoidberg', affiliation: 'member', role: 'participant', show: 'dnd',
      })

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.occupants.get('zoidberg')?.avatar).toBe('blob:zoidberg')
    })

    it('drops the avatar when the presence hash changes (a fresh one will be fetched)', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'zoidberg', affiliation: 'member', role: 'participant', avatarHash: 'hash123',
      })
      roomStore.getState().updateOccupantAvatar('test@conference.example.com', 'zoidberg', 'blob:zoidberg', 'hash123')

      // Presence carries a NEW hash → the old blob is stale and must not be kept.
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'zoidberg', affiliation: 'member', role: 'participant', avatarHash: 'hash999',
      })

      const occ = roomStore.getState().rooms.get('test@conference.example.com')?.occupants.get('zoidberg')
      expect(occ?.avatar).toBeUndefined()
      expect(occ?.avatarHash).toBe('hash999')
    })

    it('maintains an O(1) live occupant-id index across nick changes and leaves', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice-old',
        occupantId: 'occ-alice',
        affiliation: 'member',
        role: 'participant',
      })
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice-new',
        occupantId: 'occ-alice',
        affiliation: 'member',
        role: 'participant',
      })

      expect(
        roomStore.getState().rooms
          .get('test@conference.example.com')
          ?.occupantIdToNick?.get('occ-alice')
      ).toBe('alice-new')

      // A delayed unavailable presence for the old nick must not erase the
      // current alias established by the nick-change presence.
      roomStore.getState().removeOccupant(
        'test@conference.example.com',
        'alice-old',
      )
      expect(
        roomStore.getState().rooms
          .get('test@conference.example.com')
          ?.occupantIdToNick?.get('occ-alice')
      ).toBe('alice-new')

      roomStore.getState().removeOccupant(
        'test@conference.example.com',
        'alice-new',
      )
      expect(
        roomStore.getState().rooms
          .get('test@conference.example.com')
          ?.occupantIdToNick?.has('occ-alice')
      ).toBe(false)
    })

    it('indexes occupants already present when a room is added', () => {
      roomStore.getState().addRoom(createRoom(
        'test@conference.example.com',
        {
          occupants: new Map([
            ['Alice', {
              nick: 'Alice',
              occupantId: 'occ-alice',
              affiliation: 'member',
              role: 'participant',
            }],
          ]),
        },
      ))

      expect(
        roomStore.getState().rooms
          .get('test@conference.example.com')
          ?.occupantIdToNick?.get('occ-alice')
      ).toBe('Alice')
    })
  })

  describe('updateOccupantAvatars (batch)', () => {
    it('applies multiple avatar updates in a single state notification', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().batchAddOccupants('test@conference.example.com', [
        { nick: 'alice', occupantId: 'occ-alice', affiliation: 'member', role: 'participant', avatarHash: 'ha' },
        { nick: 'bob', affiliation: 'member', role: 'participant', avatarHash: 'hb' },
      ])

      let notifications = 0
      const unsub = roomStore.subscribe(() => { notifications++ })
      roomStore.getState().updateOccupantAvatars('test@conference.example.com', [
        { nick: 'alice', occupantId: 'occ-alice', avatar: 'blob:alice', avatarHash: 'ha' },
        { nick: 'bob', avatar: 'blob:bob', avatarHash: 'hb' },
      ])
      unsub()

      expect(notifications).toBe(1)
      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.occupants.get('alice')?.avatar).toBe('blob:alice')
      expect(room?.occupants.get('bob')?.avatar).toBe('blob:bob')
      // nick→avatar cache must be updated so message rows keep avatars after occupants leave
      expect(room?.nickToAvatarCache?.get('alice')).toBe('blob:alice')
      expect(room?.nickToAvatarCache?.get('bob')).toBe('blob:bob')
      expect(room?.occupantIdToAvatarCache?.get('occ-alice')).toBe('blob:alice')
    })

    it('skips unknown occupants while applying known ones', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().batchAddOccupants('test@conference.example.com', [
        { nick: 'alice', affiliation: 'member', role: 'participant' },
      ])

      roomStore.getState().updateOccupantAvatars('test@conference.example.com', [
        { nick: 'ghost', avatar: 'blob:ghost', avatarHash: 'hg' },
        { nick: 'alice', avatar: 'blob:alice', avatarHash: 'ha' },
      ])

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.occupants.get('alice')?.avatar).toBe('blob:alice')
      expect(room?.occupants.has('ghost')).toBe(false)
    })

    it('hydrates an offline occupant-id avatar without inventing a live occupant', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().updateOccupantAvatars('test@conference.example.com', [
        {
          occupantId: 'offline-occ',
          avatar: 'blob:offline',
          avatarHash: 'offline-hash',
        },
      ])

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.occupants.size).toBe(0)
      expect(room?.occupantIdToAvatarCache?.get('offline-occ')).toBe('blob:offline')
    })

    it('does not apply a late avatar fetch to a recycled nickname', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        occupantId: 'new-person',
        affiliation: 'member',
        role: 'participant',
      })

      roomStore.getState().updateOccupantAvatars('test@conference.example.com', [
        {
          nick: 'alice',
          occupantId: 'old-person',
          avatar: 'blob:old-person',
          avatarHash: 'old-hash',
        },
      ])

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.occupants.get('alice')?.avatar).toBeUndefined()
      expect(room?.nickToAvatarCache?.get('alice')).toBeUndefined()
      expect(room?.occupantIdToAvatarCache?.get('old-person')).toBe('blob:old-person')
    })

    it('threads occupant-id through the singular avatar update helper', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        occupantId: 'occ-alice',
        affiliation: 'member',
        role: 'participant',
      })

      roomStore.getState().updateOccupantAvatar(
        'test@conference.example.com',
        'alice',
        'blob:alice',
        'hash-alice',
        'occ-alice',
      )

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.occupants.get('alice')?.avatar).toBe('blob:alice')
      expect(room?.occupantIdToAvatarCache?.get('occ-alice')).toBe('blob:alice')
    })

    it('does nothing for an unknown room', () => {
      let notifications = 0
      const unsub = roomStore.subscribe(() => { notifications++ })
      roomStore.getState().updateOccupantAvatars('missing@conference.example.com', [
        { nick: 'alice', avatar: 'blob:alice', avatarHash: 'ha' },
      ])
      unsub()
      expect(notifications).toBe(0)
    })
  })

  describe('removeOccupant', () => {
    it('should remove an occupant from a room', () => {
      const occupants = new Map([['alice', { nick: 'alice', affiliation: 'member' as const, role: 'participant' as const }]])
      roomStore.getState().addRoom(createRoom('test@conference.example.com', { occupants }))

      roomStore.getState().removeOccupant('test@conference.example.com', 'alice')

      expect(roomStore.getState().rooms.get('test@conference.example.com')?.occupants.size).toBe(0)
    })
  })

  // ==================== Nick→JID Cache Tests ====================

  describe('nickToJidCache', () => {
    it('should cache nick→jid mapping when occupant has real JID', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        jid: 'alice@example.com/resource',
        affiliation: 'member',
        role: 'participant',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.nickToJidCache?.get('alice')).toBe('alice@example.com')
    })

    it('should not create cache for occupants without real JID (anonymous rooms)', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        // No jid - anonymous room
        affiliation: 'member',
        role: 'participant',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.nickToJidCache).toBeUndefined()
    })

    it('should preserve cache when occupant leaves', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      // Occupant joins with real JID
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        jid: 'alice@example.com/mobile',
        affiliation: 'member',
        role: 'participant',
      })

      // Occupant leaves
      roomStore.getState().removeOccupant('test@conference.example.com', 'alice')

      // Cache should still have the mapping
      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.occupants.has('alice')).toBe(false)
      expect(room?.nickToJidCache?.get('alice')).toBe('alice@example.com')
    })

    it('should update cache when occupant rejoins with different resource', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      // First join
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        jid: 'alice@example.com/mobile',
        affiliation: 'member',
        role: 'participant',
      })

      // Rejoin with different resource (same bare JID)
      roomStore.getState().addOccupant('test@conference.example.com', {
        nick: 'alice',
        jid: 'alice@example.com/desktop',
        affiliation: 'member',
        role: 'participant',
      })

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      // Should still be bare JID
      expect(room?.nickToJidCache?.get('alice')).toBe('alice@example.com')
    })
  })

  // ==================== Reaction Tests ====================

  describe('updateReactions', () => {
    // A client ID reference waits for the saved history to show no archive row carries it as its archive ID.
    it('should add reactions to a message', async () => {
      const messages = [createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello')]
      roomStore.getState().addRoom(createRoom('test@conference.example.com'), messages)

      roomStore.getState().updateReactions('test@conference.example.com', 'msg1', 'bob', ['👍', '❤️'])

      await vi.waitFor(() => expect(roomWindow('test@conference.example.com')[0].reactions).toEqual({ '👍': ['bob'], '❤️': ['bob'] }))
    })

    it('should replace reactions from the same reactor', async () => {
      const messages = [createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello')]
      messages[0].reactions = { '👍': ['bob'] }
      roomStore.getState().addRoom(createRoom('test@conference.example.com'), messages)

      roomStore.getState().updateReactions('test@conference.example.com', 'msg1', 'bob', ['❤️'])

      await vi.waitFor(() => expect(roomWindow('test@conference.example.com')[0].reactions).toEqual({ '❤️': ['bob'] }))
    })

    it('should remove all reactions when empty array is passed', async () => {
      const messages = [createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello')]
      messages[0].reactions = { '👍': ['bob'] }
      roomStore.getState().addRoom(createRoom('test@conference.example.com'), messages)

      roomStore.getState().updateReactions('test@conference.example.com', 'msg1', 'bob', [])

      await vi.waitFor(() => expect(roomWindow('test@conference.example.com')[0].reactions).toBeUndefined())
    })

    it('should find message by stanzaId when reaction references server-assigned ID', () => {
      const messages = [createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello')]
      messages[0].stanzaId = 'server-stanza-id-123'
      roomStore.getState().addRoom(createRoom('test@conference.example.com'), messages)

      const persist = vi.spyOn(messageCache, 'updateMessageReactions')

      // Reaction references the stanzaId (as other clients like Gajim may do)
      roomStore.getState().updateReactions('test@conference.example.com', 'server-stanza-id-123', 'bob', ['👍'])

      expect(roomWindow('test@conference.example.com')[0].reactions).toEqual({ '👍': ['bob'] })
      // Saved on the one row that carries that archive ID.
      expect(persist).toHaveBeenCalledWith(
        'room',
        'test@conference.example.com',
        expect.objectContaining({ id: 'msg1', stanzaId: 'server-stanza-id-123' }),
        'bob',
        ['👍'],
      )
    })

    it('should find message by originId when a reaction references the sender id', async () => {
      const messages = [createMessage('muc-rewritten-id', 'test@conference.example.com', 'alice', 'Hello')]
      messages[0].originId = 'sender-origin-uuid'
      messages[0].stanzaId = 'server-stanza-id-789'
      roomStore.getState().addRoom(createRoom('test@conference.example.com'), messages)

      // Reaction references the sender-assigned origin-id (e.g. a corrected message)
      roomStore.getState().updateReactions('test@conference.example.com', 'sender-origin-uuid', 'bob', ['👍'])

      await vi.waitFor(() => expect(roomWindow('test@conference.example.com')[0].reactions).toEqual({ '👍': ['bob'] }))
    })

    it('should replace reactions when referenced by stanzaId', () => {
      const messages = [createMessage('msg1', 'test@conference.example.com', 'alice', 'Hello')]
      messages[0].stanzaId = 'server-stanza-id-456'
      roomStore.getState().addRoom(createRoom('test@conference.example.com'), messages)

      // First reaction via stanzaId
      roomStore.getState().updateReactions('test@conference.example.com', 'server-stanza-id-456', 'bob', ['👍'])
      // Bob changes reaction (still via stanzaId)
      roomStore.getState().updateReactions('test@conference.example.com', 'server-stanza-id-456', 'bob', ['❤️'])

      expect(roomWindow('test@conference.example.com')[0].reactions).toEqual({ '❤️': ['bob'] })
    })

    it.each(['switchAccount', 'removeRoom'] as const)('applies a reaction after %s without waiting on a lookup started before it', async (change) => {
      const roomJid = 'test@conference.example.com'
      const lookup = vi.spyOn(messageCache, 'getRoomReferenceCandidates').mockReturnValueOnce(new Promise(() => {}))
      roomStore.getState().addRoom(createRoom(roomJid), [createMessage('msg1', roomJid, 'alice', 'Hello')])
      void roomStore.getState().updateReactions(roomJid, 'msg1', 'bob', ['👍'])
      await vi.waitFor(() => expect(lookup).toHaveBeenCalled())

      if (change === 'switchAccount') roomStore.getState().switchAccount('other@example.com')
      else roomStore.getState().removeRoom(roomJid)
      roomStore.getState().addRoom(createRoom(roomJid), [{ ...createMessage('msg2', roomJid, 'alice', 'Hi'), stanzaId: 'archive-2' }])
      void roomStore.getState().updateReactions(roomJid, 'archive-2', 'bob', ['👍'])

      expect(roomWindow(roomJid)[0].reactions).toEqual({ '👍': ['bob'] })
    })
  })

  describe('setTyping', () => {
    it('should add a user to typing set when isTyping is true', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().setTyping('test@conference.example.com', 'alice', true)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.typingUsers.has('alice')).toBe(true)
    })

    it('should remove a user from typing set when isTyping is false', () => {
      roomStore.getState().addRoom(
        createRoom('test@conference.example.com', {
          typingUsers: new Set(['alice', 'bob']),
        })
      )

      roomStore.getState().setTyping('test@conference.example.com', 'alice', false)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.typingUsers.has('alice')).toBe(false)
      expect(room?.typingUsers.has('bob')).toBe(true)
    })

    it('should handle multiple users typing', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().setTyping('test@conference.example.com', 'alice', true)
      roomStore.getState().setTyping('test@conference.example.com', 'bob', true)
      roomStore.getState().setTyping('test@conference.example.com', 'charlie', true)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.typingUsers.size).toBe(3)
      expect(room?.typingUsers.has('alice')).toBe(true)
      expect(room?.typingUsers.has('bob')).toBe(true)
      expect(room?.typingUsers.has('charlie')).toBe(true)
    })

    it('should do nothing for non-existent room', () => {
      roomStore.getState().setTyping('nonexistent@conference.example.com', 'alice', true)

      expect(roomStore.getState().rooms.size).toBe(0)
    })

    it('should not duplicate user when setting typing true twice', () => {
      roomStore.getState().addRoom(createRoom('test@conference.example.com'))

      roomStore.getState().setTyping('test@conference.example.com', 'alice', true)
      roomStore.getState().setTyping('test@conference.example.com', 'alice', true)

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.typingUsers.size).toBe(1)
    })
  })

  describe('removeOccupant clears typing', () => {
    it('should remove user from typingUsers when occupant leaves', () => {
      const occupants = new Map([
        ['alice', { jid: 'room@conf/alice', nick: 'alice', affiliation: 'member' as const, role: 'participant' as const }],
      ])
      roomStore.getState().addRoom(
        createRoom('test@conference.example.com', {
          occupants,
          typingUsers: new Set(['alice']),
        })
      )

      roomStore.getState().removeOccupant('test@conference.example.com', 'alice')

      const room = roomStore.getState().rooms.get('test@conference.example.com')
      expect(room?.typingUsers.has('alice')).toBe(false)
      expect(room?.occupants.has('alice')).toBe(false)
    })
  })

  describe('draft management', () => {
    beforeEach(() => {
      // Reset drafts state and localStorage mock
      localStorageMock.clear()
      vi.clearAllMocks()
      roomStore.setState({ drafts: new Map() })
    })

    it('should save a draft for a room', () => {
      roomStore.getState().setDraft('room1@conference.example.com', 'Hello room!')

      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('Hello room!')
    })

    it('should return empty string for room without draft', () => {
      expect(roomStore.getState().getDraft('nonexistent@conference.example.com')).toBe('')
    })

    it('should update existing draft when setting new text', () => {
      roomStore.getState().setDraft('room1@conference.example.com', 'First draft')
      roomStore.getState().setDraft('room1@conference.example.com', 'Updated draft')

      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('Updated draft')
    })

    it('should maintain separate drafts for different rooms', () => {
      roomStore.getState().setDraft('room1@conference.example.com', 'Message for Room 1')
      roomStore.getState().setDraft('room2@conference.example.com', 'Message for Room 2')
      roomStore.getState().setDraft('room3@conference.example.com', 'Message for Room 3')

      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('Message for Room 1')
      expect(roomStore.getState().getDraft('room2@conference.example.com')).toBe('Message for Room 2')
      expect(roomStore.getState().getDraft('room3@conference.example.com')).toBe('Message for Room 3')
    })

    it('should delete draft when setting empty string', () => {
      roomStore.getState().setDraft('room1@conference.example.com', 'Some text')
      roomStore.getState().setDraft('room1@conference.example.com', '')

      const state = roomStore.getState()
      expect(state.drafts.has('room1@conference.example.com')).toBe(false)
      expect(state.getDraft('room1@conference.example.com')).toBe('')
    })

    it('should delete draft when setting whitespace-only string', () => {
      roomStore.getState().setDraft('room1@conference.example.com', 'Some text')
      roomStore.getState().setDraft('room1@conference.example.com', '   ')

      const state = roomStore.getState()
      expect(state.drafts.has('room1@conference.example.com')).toBe(false)
    })

    it('should clear draft for a specific room', () => {
      roomStore.getState().setDraft('room1@conference.example.com', 'Draft for Room 1')
      roomStore.getState().setDraft('room2@conference.example.com', 'Draft for Room 2')

      roomStore.getState().clearDraft('room1@conference.example.com')

      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('')
      expect(roomStore.getState().getDraft('room2@conference.example.com')).toBe('Draft for Room 2')
    })

    it('should not throw when clearing non-existent draft', () => {
      expect(() => {
        roomStore.getState().clearDraft('nonexistent@conference.example.com')
      }).not.toThrow()
    })

    it('should clear all drafts on reset', () => {
      roomStore.getState().setDraft('room1@conference.example.com', 'Draft for Room 1')
      roomStore.getState().setDraft('room2@conference.example.com', 'Draft for Room 2')

      roomStore.getState().reset()

      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('')
      expect(roomStore.getState().getDraft('room2@conference.example.com')).toBe('')
      expect(roomStore.getState().drafts.size).toBe(0)
    })

    it('should preserve drafts when switching active room', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com'))
      roomStore.getState().setDraft('room1@conference.example.com', 'Draft for Room 1')

      // Switch active room
      roomStore.getState().setActiveRoom('room2@conference.example.com')

      // Draft should still be preserved for Room 1
      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('Draft for Room 1')
    })

    it('should load account-scoped drafts when switching account', () => {
      localStorageMock._store['fluux-room-drafts:alice@example.com'] = JSON.stringify([
        ['room1@conference.example.com', 'Alice draft'],
      ])

      roomStore.getState().switchAccount('alice@example.com')

      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('Alice draft')
    })

    it('should clear room state when switching account', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().setDraft('room1@conference.example.com', 'Draft for Room 1')

      roomStore.getState().switchAccount('bob@example.com')

      expect(roomStore.getState().rooms.size).toBe(0)
      expect(roomStore.getState().drafts.size).toBe(0)
    })

    // localStorage persistence tests
    describe('localStorage persistence', () => {
      it('should persist draft to localStorage when setting', () => {
        roomStore.getState().setDraft('room1@conference.example.com', 'My draft message')

        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'fluux-room-drafts',
          JSON.stringify([['room1@conference.example.com', 'My draft message']])
        )
      })

      it('should persist multiple drafts to localStorage', () => {
        roomStore.getState().setDraft('room1@conference.example.com', 'Draft 1')
        roomStore.getState().setDraft('room2@conference.example.com', 'Draft 2')

        // The second setDraft coalesced behind the first; without this the last
        // call is the leading-edge blob holding only 'Draft 1'.
        flushThrottledStorage()
        // Last call should contain both drafts
        const lastCall = localStorageMock.setItem.mock.calls.at(-1)
        expect(lastCall?.[0]).toBe('fluux-room-drafts')
        const storedData = JSON.parse(lastCall?.[1] ?? '[]')
        expect(storedData).toHaveLength(2)
        expect(storedData).toContainEqual(['room1@conference.example.com', 'Draft 1'])
        expect(storedData).toContainEqual(['room2@conference.example.com', 'Draft 2'])
      })

      it('should update localStorage when clearing a draft', () => {
        // Set two drafts
        roomStore.getState().setDraft('room1@conference.example.com', 'Draft 1')
        roomStore.getState().setDraft('room2@conference.example.com', 'Draft 2')
        vi.clearAllMocks()

        // Clear one draft
        roomStore.getState().clearDraft('room1@conference.example.com')

        // The clear is the mutation under test and it coalesced behind the two
        // setDraft calls above, so force its trailing write out.
        flushThrottledStorage()
        // localStorage should be updated with only the remaining draft
        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'fluux-room-drafts',
          JSON.stringify([['room2@conference.example.com', 'Draft 2']])
        )
      })

      it('should update localStorage when setting empty draft', () => {
        roomStore.getState().setDraft('room1@conference.example.com', 'Initial draft')
        vi.clearAllMocks()

        roomStore.getState().setDraft('room1@conference.example.com', '')

        // Coalesced behind the initial setDraft's leading edge.
        flushThrottledStorage()
        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'fluux-room-drafts',
          JSON.stringify([])
        )
      })

      it('should remove localStorage key on reset', () => {
        roomStore.getState().setDraft('room1@conference.example.com', 'Draft to clear')
        vi.clearAllMocks()

        roomStore.getState().reset()

        expect(localStorageMock.removeItem).toHaveBeenCalledWith('fluux-room-drafts')
      })

      it('should load drafts from localStorage on store initialization', () => {
        // Note: The store is already initialized, so we test the loadDraftsFromStorage
        // behavior indirectly by verifying localStorage.getItem is called with the right key
        // The actual initialization happens when the module is loaded.
        // This test validates the storage key is correct by checking what setItem uses.
        roomStore.getState().setDraft('test@conference.example.com', 'Test')
        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'fluux-room-drafts',
          expect.any(String)
        )
      })
    })
  })

  describe('message routing safety', () => {
    // These tests ensure messages are sent to the correct room
    // and drafts don't accidentally get sent to wrong rooms

    it('should keep draft isolated to its room when switching', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com'))

      // Set draft for Room 1 while viewing it
      roomStore.getState().setActiveRoom('room1@conference.example.com')
      roomStore.getState().setDraft('room1@conference.example.com', 'Secret message for Room 1 only')

      // Switch to Room 2
      roomStore.getState().setActiveRoom('room2@conference.example.com')

      // Room 1's draft should be intact
      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('Secret message for Room 1 only')
      // Room 2 should have no draft
      expect(roomStore.getState().getDraft('room2@conference.example.com')).toBe('')
    })

    it('should not mix up drafts between rooms', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room3@conference.example.com'))

      // Set drafts for multiple rooms
      roomStore.getState().setDraft('room1@conference.example.com', 'PRIVATE: Room 1 draft')
      roomStore.getState().setDraft('room2@conference.example.com', 'PRIVATE: Room 2 draft')

      // Switch between rooms multiple times
      roomStore.getState().setActiveRoom('room1@conference.example.com')
      roomStore.getState().setActiveRoom('room3@conference.example.com')
      roomStore.getState().setActiveRoom('room2@conference.example.com')
      roomStore.getState().setActiveRoom('room1@conference.example.com')

      // All drafts should still be correctly associated
      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('PRIVATE: Room 1 draft')
      expect(roomStore.getState().getDraft('room2@conference.example.com')).toBe('PRIVATE: Room 2 draft')
      expect(roomStore.getState().getDraft('room3@conference.example.com')).toBe('')
    })

    it('should add message to correct room regardless of active room', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com'))

      // View Room 1
      roomStore.getState().setActiveRoom('room1@conference.example.com')

      // Add message to Room 2 (e.g., incoming message)
      const msgForRoom2 = createMessage('msg1', 'room2@conference.example.com', 'alice', 'Message for Room 2')
      roomStore.getState().addMessage('room2@conference.example.com', msgForRoom2)

      // Message should be in Room 2, not Room 1
      expect(roomWindow('room2@conference.example.com').length).toBe(1)
      expect(roomWindow('room1@conference.example.com').length).toBe(0)
    })

    it('should correctly track which room has unread messages', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com'))

      // View Room 1, genuinely at the live edge.
      roomStore.getState().setActiveRoom('room1@conference.example.com')
      reportAtLiveEdge('room1@conference.example.com')

      // Messages to inactive room should increment unread
      roomStore.getState().addMessage(
        'room2@conference.example.com',
        createMessage('msg1', 'room2@conference.example.com', 'alice', 'Hi from Room 2')
      )
      roomStore.getState().addMessage(
        'room2@conference.example.com',
        createMessage('msg2', 'room2@conference.example.com', 'bob', 'Another message')
      )

      // Messages to active room should not increment unread
      roomStore.getState().addMessage(
        'room1@conference.example.com',
        createMessage('msg3', 'room1@conference.example.com', 'charlie', 'Hi Room 1')
      )

      expect(roomStore.getState().rooms.get('room2@conference.example.com')?.unreadCount).toBe(2)
      expect(roomStore.getState().rooms.get('room1@conference.example.com')?.unreadCount).toBe(0)
    })

    it('should maintain draft-message association across rapid switching', () => {
      // Simulate rapid conversation switching to ensure no race conditions
      roomStore.getState().addRoom(createRoom('room1@conference.example.com'))
      roomStore.getState().addRoom(createRoom('room2@conference.example.com'))

      // Rapid switches with drafts
      roomStore.getState().setActiveRoom('room1@conference.example.com')
      roomStore.getState().setDraft('room1@conference.example.com', 'Typing to room 1...')
      roomStore.getState().setActiveRoom('room2@conference.example.com')
      roomStore.getState().setDraft('room2@conference.example.com', 'Now typing to room 2...')
      roomStore.getState().setActiveRoom('room1@conference.example.com')
      roomStore.getState().setActiveRoom('room2@conference.example.com')
      roomStore.getState().setActiveRoom('room1@conference.example.com')

      // Verify drafts are still correctly mapped
      expect(roomStore.getState().getDraft('room1@conference.example.com')).toBe('Typing to room 1...')
      expect(roomStore.getState().getDraft('room2@conference.example.com')).toBe('Now typing to room 2...')
    })
  })

  describe('roomsWithUnreadCount', () => {
    it('should return 0 when no rooms exist', () => {
      expect(roomStore.getState().roomsWithUnreadCount()).toBe(0)
    })

    it('should return 0 when rooms have no unread and no mentions', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        unreadCount: 0,
        mentionsCount: 0,
      }))

      expect(roomStore.getState().roomsWithUnreadCount()).toBe(0)
    })

    it('should count rooms with mentions', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        unreadCount: 0,
        mentionsCount: 2,
      }))

      expect(roomStore.getState().roomsWithUnreadCount()).toBe(1)
    })

    it('should count rooms with notifyAll enabled and unread messages', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        unreadCount: 5,
        mentionsCount: 0,
        notifyAll: true,
      }))

      expect(roomStore.getState().roomsWithUnreadCount()).toBe(1)
    })

    it('should count rooms with notifyAllPersistent enabled and unread messages', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        unreadCount: 3,
        mentionsCount: 0,
        notifyAllPersistent: true,
      }))

      expect(roomStore.getState().roomsWithUnreadCount()).toBe(1)
    })

    it('should NOT count rooms with unread but no notifyAll and no mentions', () => {
      // This was the bug: rooms with unreadCount but no mentions and no notifyAll
      // should NOT contribute to the badge count
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        unreadCount: 10,
        mentionsCount: 0,
        notifyAll: false,
        notifyAllPersistent: false,
      }))

      expect(roomStore.getState().roomsWithUnreadCount()).toBe(0)
    })

    it('should only count joined rooms', () => {
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: false, // Not joined
        unreadCount: 5,
        mentionsCount: 3,
      }))

      expect(roomStore.getState().roomsWithUnreadCount()).toBe(0)
    })

    it('should count multiple qualifying rooms correctly', () => {
      // Room with mentions
      roomStore.getState().addRoom(createRoom('room1@conference.example.com', {
        joined: true,
        mentionsCount: 1,
      }))
      // Room with notifyAll and unread
      roomStore.getState().addRoom(createRoom('room2@conference.example.com', {
        joined: true,
        unreadCount: 5,
        notifyAll: true,
      }))
      // Room with unread but no notifyAll (should NOT count)
      roomStore.getState().addRoom(createRoom('room3@conference.example.com', {
        joined: true,
        unreadCount: 10,
      }))
      // Room not joined (should NOT count)
      roomStore.getState().addRoom(createRoom('room4@conference.example.com', {
        joined: false,
        mentionsCount: 5,
      }))

      expect(roomStore.getState().roomsWithUnreadCount()).toBe(2)
    })
  })

  describe('getMessage', () => {
    it('should find message by id', () => {
      const roomJid = 'room@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))

      const message = createMessage('msg-123', roomJid, 'alice', 'Hello')
      roomStore.getState().addMessage(roomJid, message)

      const found = roomStore.getState().getMessage(roomJid, 'msg-123')
      expect(found).toBeDefined()
      expect(found?.body).toBe('Hello')
    })

    it('should find message by stanzaId (for MAM corrections)', () => {
      const roomJid = 'room@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))

      const message: RoomMessage = {
        type: 'groupchat',
        id: 'original-uuid',
        originId: undefined, occupantId: undefined,
        stanzaId: 'mam-archive-id-12345',
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Original message',
        timestamp: new Date(),
        isOutgoing: false,
      }
      roomStore.getState().addMessage(roomJid, message)

      // Should find by stanzaId when correction references the MAM archive ID
      const found = roomStore.getState().getMessage(roomJid, 'mam-archive-id-12345')
      expect(found).toBeDefined()
      expect(found?.body).toBe('Original message')
      expect(found?.id).toBe('original-uuid')
    })

    it('should return undefined when message not found', () => {
      const roomJid = 'room@conference.example.com'
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))

      const found = roomStore.getState().getMessage(roomJid, 'nonexistent')
      expect(found).toBeUndefined()
    })
  })

  describe('reference stability (prevents infinite re-renders)', () => {
    // These tests ensure computed selectors return stable array references
    // when empty, preventing Zustand from triggering infinite re-renders.
    // Using toBe() checks reference equality, not just value equality.

    it('activeMessages() should return same reference when no active room', () => {
      const result1 = roomStore.getState().activeMessages()
      const result2 = roomStore.getState().activeMessages()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('activeMessages() should return same reference when active room has no messages', () => {
      roomStore.getState().addRoom(createRoom('room@conference.example.com'))
      roomStore.getState().setActiveRoom('room@conference.example.com')

      const result1 = roomStore.getState().activeMessages()
      const result2 = roomStore.getState().activeMessages()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('joinedRooms() should return same reference when no rooms joined', () => {
      const result1 = roomStore.getState().joinedRooms()
      const result2 = roomStore.getState().joinedRooms()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('joinedRooms() should return same reference when rooms exist but none joined', () => {
      roomStore.getState().addRoom(createRoom('room@conference.example.com', { joined: false }))

      const result1 = roomStore.getState().joinedRooms()
      const result2 = roomStore.getState().joinedRooms()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('bookmarkedRooms() should return same reference when no bookmarks', () => {
      const result1 = roomStore.getState().bookmarkedRooms()
      const result2 = roomStore.getState().bookmarkedRooms()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('allRooms() should return same reference when no rooms', () => {
      const result1 = roomStore.getState().allRooms()
      const result2 = roomStore.getState().allRooms()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('quickChatRooms() should return same reference when no quick chats', () => {
      const result1 = roomStore.getState().quickChatRooms()
      const result2 = roomStore.getState().quickChatRooms()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })

    it('quickChatRooms() should return same reference when rooms exist but none are quick chats', () => {
      roomStore.getState().addRoom(createRoom('room@conference.example.com', { joined: true }))

      const result1 = roomStore.getState().quickChatRooms()
      const result2 = roomStore.getState().quickChatRooms()
      expect(result1).toBe(result2)
      expect(result1).toHaveLength(0)
    })
  })

  describe('mergeRoomMAMMessages', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
      // These tests exercise the foreground merge-into-RAM path (scroll-up /
      // active-room catch-up), so the room must be the active one. Background
      // catch-up of a NON-active room (IDB + preview, no RAM) is covered below.
      roomStore.setState({ activeRoomJid: roomJid })
    })

    it('background catch-up of a NON-active room persists to IndexedDB + preview but not RAM', () => {
      // roomJid is NOT the active room here (background catch-up of another room).
      roomStore.setState({ activeRoomJid: 'other@conference.example.com' })
      vi.mocked(messageCache.saveMessages).mockClear()

      const mam: RoomMessage[] = [
        { type: 'groupchat', id: 'bg-1', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid, from: `${roomJid}/bob`, nick: 'bob', body: 'caught up 1', timestamp: new Date('2024-02-01T10:00:00Z'), isOutgoing: false },
        { type: 'groupchat', id: 'bg-2', stanzaId: undefined, originId: undefined, occupantId: undefined, roomJid, from: `${roomJid}/bob`, nick: 'bob', body: 'caught up 2', timestamp: new Date('2024-02-01T10:01:00Z'), isOutgoing: false },
      ]

      roomStore.getState().mergeRoomMAMMessages(roomJid, mam, {}, true, 'forward')

      // Persisted to IndexedDB (durable history)...
      expect(messageCache.saveMessages).toHaveBeenCalled()
      // ...sidebar preview updated...
      expect(roomStore.getState().rooms.get(roomJid)?.lastMessage?.id).toBe('bg-2')
      // ...but the resident array is NOT populated (only the active room is in RAM).
      expect(roomWindow(roomJid)).toEqual([])
      expect(roomStore.getState().messages.get(roomJid)).toEqual([])
    })

    it('should merge older MAM messages at the start with direction backward', () => {
      // Add a recent message first
      const recentMessage: RoomMessage = {
        type: 'groupchat',
        id: 'recent-msg',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Recent message',
        timestamp: new Date('2024-01-15T15:00:00Z'),
        isOutgoing: false,
      }
      roomStore.getState().addMessage(roomJid, recentMessage)

      // Merge older MAM messages (pagination / scroll up)
      const olderMamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'mam-old-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/bob`,
          nick: 'bob',
          body: 'Old message 1',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
        },
        {
          type: 'groupchat',
          id: 'mam-old-2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/charlie`,
          nick: 'charlie',
          body: 'Old message 2',
          timestamp: new Date('2024-01-15T11:00:00Z'),
          isOutgoing: false,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(
        roomJid,
        olderMamMessages,
        { count: 2 },
        true,
        'backward'
      )

      const messages = roomWindow(roomJid) || []
      expect(messages.length).toBe(3)
      // Oldest messages at the start
      expect(messages[0].body).toBe('Old message 1')
      expect(messages[1].body).toBe('Old message 2')
      // Recent message at the end
      expect(messages[messages.length - 1].body).toBe('Recent message')
    })

    it('should append newer MAM messages when direction is forward (catch-up scenario)', () => {
      // This tests the catch-up scenario: user has old messages locally,
      // MAM fetches newer messages that occurred while offline.
      // Direction 'forward' is used when start= filter is set

      // Add an old message that we already have locally
      const oldMessage: RoomMessage = {
        type: 'groupchat',
        id: 'old-local-msg',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Old local message',
        timestamp: new Date('2024-01-15T08:00:00Z'),
        isOutgoing: false,
      }
      roomStore.getState().addMessage(roomJid, oldMessage)

      // MAM catches up with newer messages (direction='forward')
      const newerMamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'mam-new-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/bob`,
          nick: 'bob',
          body: 'New message 1',
          timestamp: new Date('2024-01-15T14:00:00Z'),
          isOutgoing: false,
        },
        {
          type: 'groupchat',
          id: 'mam-new-2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/charlie`,
          nick: 'charlie',
          body: 'New message 2',
          timestamp: new Date('2024-01-15T15:00:00Z'),
          isOutgoing: false,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(
        roomJid,
        newerMamMessages,
        { count: 2 },
        true,
        'forward'
      )

      const messages = roomWindow(roomJid) || []
      expect(messages.length).toBe(3)
      // Old local message at the start
      expect(messages[0].body).toBe('Old local message')
      // Newer MAM messages at the end, sorted by timestamp
      expect(messages[1].body).toBe('New message 1')
      expect(messages[2].body).toBe('New message 2')
      // Last message (for sidebar preview) should be the newest
      expect(messages[messages.length - 1].body).toBe('New message 2')
    })

    it('should correctly sort messages when forward MAM includes out-of-order timestamps', () => {
      // Edge case: MAM might return messages that interleave with existing ones

      // Existing messages at 10:00 and 14:00
      roomStore.getState().addMessage(roomJid, {
        type: 'groupchat',
        id: 'existing-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Existing at 10:00',
        timestamp: new Date('2024-01-15T10:00:00Z'),
        isOutgoing: false,
      })
      roomStore.getState().addMessage(roomJid, {
        type: 'groupchat',
        id: 'existing-2',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/bob`,
        nick: 'bob',
        body: 'Existing at 14:00',
        timestamp: new Date('2024-01-15T14:00:00Z'),
        isOutgoing: false,
      })

      // MAM returns messages at 12:00 and 16:00 (interleaved)
      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'mam-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/charlie`,
          nick: 'charlie',
          body: 'MAM at 12:00',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: false,
        },
        {
          type: 'groupchat',
          id: 'mam-2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/dave`,
          nick: 'dave',
          body: 'MAM at 16:00',
          timestamp: new Date('2024-01-15T16:00:00Z'),
          isOutgoing: false,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(
        roomJid,
        mamMessages,
        { count: 2 },
        true,
        'forward'
      )

      const messages = roomWindow(roomJid) || []
      expect(messages.length).toBe(4)
      // Should be sorted chronologically
      expect(messages[0].body).toBe('Existing at 10:00')
      expect(messages[1].body).toBe('MAM at 12:00')
      expect(messages[2].body).toBe('Existing at 14:00')
      expect(messages[3].body).toBe('MAM at 16:00')
      // Newest message is last
      expect(messages[messages.length - 1].body).toBe('MAM at 16:00')
    })
  })

  describe('mergeRoomMAMMessages badge hydration', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
      // Background catch-up hydration only applies to a NON-active room —
      // point activeRoomJid elsewhere unless a test explicitly marks roomJid active.
      roomStore.setState({ activeRoomJid: 'other@conference.example.com' })
    })

    // A forward merge into a non-active room no longer writes a
    // page-scoped count synchronously — it schedules recomputeUnreadForRoom
    // (fire-and-forget), which derives the badge from the durable archive
    // instead (see roomStore.archiveUnread.test.ts for the exact-outcome
    // path). With no mamQueryStates/roomCoverage seeded here, that derivation
    // defers, so the count stays at its seeded stale value (5) rather than
    // snapping to this page's own tally (2 unread / 1 mention) — a nonzero,
    // distinguishing seed (not the tautological 0 -> 0) proves the
    // page-scoped write is really gone, not merely absent by coincidence.
    it('forward merge into a non-active room defers the count until coverage is proven (no page-scoped write)', async () => {
      roomStore.setState((state) => {
        const meta = new Map(state.roomMeta)
        meta.set(roomJid, {
          ...meta.get(roomJid)!,
          unreadCount: 5,
          mentionsCount: 2,
          readPointer: { order: { role: 'floor', timestamp: new Date('2024-01-15T09:30:00Z').getTime() }, identity: { state: 'local', messageId: 'm1' } },
        })
        const rooms = new Map(state.rooms)
        rooms.set(roomJid, { ...rooms.get(roomJid)!, unreadCount: 5, mentionsCount: 2 })
        return { roomMeta: meta, rooms }
      })

      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'm1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/alice`,
          nick: 'alice',
          body: 'Already read',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
        {
          type: 'groupchat',
          id: 'm2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/bob`,
          nick: 'bob',
          body: '@me hi',
          timestamp: new Date('2024-01-15T10:01:00Z'),
          isOutgoing: false,
          isDelayed: true,
          isMention: true,
        },
        {
          type: 'groupchat',
          id: 'm3',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/charlie`,
          nick: 'charlie',
          body: 'Also new',
          timestamp: new Date('2024-01-15T10:02:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, true, 'forward')

      // Let the fire-and-forget archive recount run to completion.
      await new Promise((resolve) => setTimeout(resolve, 0))

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.unreadCount).toBe(5)
      expect(meta?.mentionsCount).toBe(2)
      // Combined map mirrors meta.
      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.unreadCount).toBe(5)
      expect(room?.mentionsCount).toBe(2)
    })

    // Was 'snaps the pointer (fresh-join guard)'. That snap is gone:
    // a merge inferring "you have read everything I just downloaded" writes the
    // forward-only pointer past history the user never saw, and there is no way
    // back. A pointerless room now counts from its `historyFloor` creation
    // watermark instead, so backfilled history older than the join still
    // contributes nothing — without touching the read position.
    it('forward merge into a room with NO read state leaves it pointerless (no fresh-join snap)', () => {
      // No readPointer seeded — fresh room, never read.
      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'f1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/alice`,
          nick: 'alice',
          body: 'History 1',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
        {
          type: 'groupchat',
          id: 'f2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/bob`,
          nick: 'bob',
          body: 'History 2',
          timestamp: new Date('2024-01-15T10:01:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
        {
          type: 'groupchat',
          id: 'f3',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/charlie`,
          nick: 'charlie',
          body: 'History 3',
          timestamp: new Date('2024-01-15T10:02:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, true, 'forward')

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.unreadCount).toBe(0)
      expect(meta?.mentionsCount).toBe(0)
      expect(meta?.readPointer).toBeUndefined()
      expect(roomStore.getState().rooms.get(roomJid)?.readPointer).toBeUndefined()
    })

    it('backward merge does not touch counts', () => {
      roomStore.setState((state) => {
        const meta = new Map(state.roomMeta)
        meta.set(roomJid, {
          ...meta.get(roomJid)!,
          readPointer: { order: { role: 'floor', timestamp: new Date('2024-01-15T09:30:00Z').getTime() }, identity: { state: 'local', messageId: 'm1' } },
          unreadCount: 5,
          mentionsCount: 1,
        })
        return { roomMeta: meta }
      })

      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'older-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/alice`,
          nick: 'alice',
          body: 'Older history',
          timestamp: new Date('2024-01-15T09:00:00Z'),
          isOutgoing: false,
          isDelayed: true,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, true, 'backward')

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.unreadCount).toBe(5)
      expect(meta?.mentionsCount).toBe(1)
    })

    it('forward merge into the ACTIVE room does not touch counts', () => {
      roomStore.setState({ activeRoomJid: roomJid })
      roomStore.setState((state) => {
        const meta = new Map(state.roomMeta)
        meta.set(roomJid, {
          ...meta.get(roomJid)!,
          readPointer: { order: { role: 'floor', timestamp: new Date('2024-01-15T09:30:00Z').getTime() }, identity: { state: 'local', messageId: 'm1' } },
          unreadCount: 0,
          mentionsCount: 0,
        })
        return { roomMeta: meta }
      })

      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'm2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/bob`,
          nick: 'bob',
          body: '@me hi',
          timestamp: new Date('2024-01-15T10:01:00Z'),
          isOutgoing: false,
          isDelayed: true,
          isMention: true,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, true, 'forward')

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.unreadCount).toBe(0)
      expect(meta?.mentionsCount).toBe(0)
    })
  })

  describe('mergeRoomMAMMessages gap tracking', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
    })

    it('should set forwardGapTimestamp when forward catch-up is incomplete', () => {
      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'mam-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/alice`,
          nick: 'alice',
          body: 'Message 1',
          timestamp: new Date('2024-01-15T10:00:00Z'),
          isOutgoing: false,
        },
        {
          type: 'groupchat',
          id: 'mam-2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/bob`,
          nick: 'bob',
          body: 'Message 2',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: false,
        },
      ]

      // Forward, incomplete (complete=false)
      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, false, 'forward')

      const mamState = roomStore.getState().getRoomMAMQueryState(roomJid)
      expect(mamState.isCaughtUpToLive).toBe(false)
      expect(mamState.forwardGapTimestamp).toBe(new Date('2024-01-15T12:00:00Z').getTime())
    })

    it('should clear forwardGapTimestamp when forward catch-up completes', () => {
      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'mam-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/alice`,
          nick: 'alice',
          body: 'Message',
          timestamp: new Date('2024-01-15T14:00:00Z'),
          isOutgoing: false,
        },
      ]

      // First: incomplete sets gap
      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, false, 'forward')
      expect(roomStore.getState().getRoomMAMQueryState(roomJid).forwardGapTimestamp).toBeDefined()

      // Second: complete clears gap
      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, true, 'forward')
      const mamState = roomStore.getState().getRoomMAMQueryState(roomJid)
      expect(mamState.isCaughtUpToLive).toBe(true)
      expect(mamState.forwardGapTimestamp).toBeUndefined()
    })

    it('should not set forwardGapTimestamp for empty MAM results', () => {
      // Forward, incomplete, but no messages — no gap timestamp to compute
      roomStore.getState().mergeRoomMAMMessages(roomJid, [], {}, false, 'forward')

      const mamState = roomStore.getState().getRoomMAMQueryState(roomJid)
      expect(mamState.isCaughtUpToLive).toBe(false)
      expect(mamState.forwardGapTimestamp).toBeUndefined()
    })

    it('should not set forwardGapTimestamp for backward queries', () => {
      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'mam-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/alice`,
          nick: 'alice',
          body: 'Old message',
          timestamp: new Date('2024-01-10T10:00:00Z'),
          isOutgoing: false,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, { first: 'mam-1' }, false, 'backward')

      const mamState = roomStore.getState().getRoomMAMQueryState(roomJid)
      expect(mamState.forwardGapTimestamp).toBeUndefined()
    })

    it('should use the newest message timestamp for gap position', () => {
      const mamMessages: RoomMessage[] = [
        {
          type: 'groupchat',
          id: 'mam-1',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/alice`,
          nick: 'alice',
          body: 'Earlier',
          timestamp: new Date('2024-01-15T08:00:00Z'),
          isOutgoing: false,
        },
        {
          type: 'groupchat',
          id: 'mam-2',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/bob`,
          nick: 'bob',
          body: 'Latest',
          timestamp: new Date('2024-01-15T16:00:00Z'),
          isOutgoing: false,
        },
        {
          type: 'groupchat',
          id: 'mam-3',
          stanzaId: undefined, originId: undefined, occupantId: undefined,
          roomJid,
          from: `${roomJid}/carol`,
          nick: 'carol',
          body: 'Middle',
          timestamp: new Date('2024-01-15T12:00:00Z'),
          isOutgoing: false,
        },
      ]

      roomStore.getState().mergeRoomMAMMessages(roomJid, mamMessages, {}, false, 'forward')

      const mamState = roomStore.getState().getRoomMAMQueryState(roomJid)
      // Should pick the newest timestamp (16:00), not the last in array order
      expect(mamState.forwardGapTimestamp).toBe(new Date('2024-01-15T16:00:00Z').getTime())
    })
  })

  describe('updateLastMessagePreview', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().reset()
      const room: Room = {
        jid: roomJid,
        name: 'Test Room',
        nickname: 'testuser',
        joined: true,
        isJoining: false,
        isBookmarked: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      }
      roomStore.getState().addRoom(room)
    })

    it('replaces an encrypted preview with the resolved copy at the same timestamp', () => {
      const encrypted: RoomMessage = {
        type: 'groupchat', id: 'encrypted-preview', stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid, from: `${roomJid}/alice`, nick: 'alice', body: '[Encrypted message: could not decrypt]',
        timestamp: new Date('2024-01-15T10:00:00Z'), isOutgoing: false, encryptedPayload: '<openpgp/>',
      }
      roomStore.getState().updateLastMessagePreview(roomJid, encrypted)
      const resolved = { ...encrypted, body: 'Recovered content', encryptedPayload: undefined }
      roomStore.getState().updateLastMessagePreview(roomJid, resolved)
      expect(roomStore.getState().roomMeta.get(roomJid)?.lastMessage).toEqual(resolved)
      expect(roomStore.getState().rooms.get(roomJid)?.lastMessage).toEqual(resolved)
      roomStore.getState().updateLastMessagePreview(roomJid, encrypted)
      expect(roomStore.getState().roomMeta.get(roomJid)?.lastMessage).toEqual(resolved)
    })

    it('should update lastMessage when room has no previous lastMessage', () => {
      const lastMessage: RoomMessage = {
        type: 'groupchat',
        id: 'preview-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Latest message',
        timestamp: new Date('2024-01-15T10:00:00Z'),
        isOutgoing: false,
      }

      roomStore.getState().updateLastMessagePreview(roomJid, lastMessage)

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.lastMessage?.body).toBe('Latest message')

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.lastMessage?.body).toBe('Latest message')
    })

    it('should update lastMessage when new message is newer', () => {
      // Set initial lastMessage
      const oldMessage: RoomMessage = {
        type: 'groupchat',
        id: 'old-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Old message',
        timestamp: new Date('2024-01-15T09:00:00Z'),
        isOutgoing: false,
      }
      roomStore.getState().updateLastMessagePreview(roomJid, oldMessage)

      // Update with newer message
      const newMessage: RoomMessage = {
        type: 'groupchat',
        id: 'new-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/bob`,
        nick: 'bob',
        body: 'New message',
        timestamp: new Date('2024-01-15T10:00:00Z'),
        isOutgoing: false,
      }
      roomStore.getState().updateLastMessagePreview(roomJid, newMessage)

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.lastMessage?.body).toBe('New message')
    })

    it('should NOT update lastMessage when new message is older', () => {
      // Set initial lastMessage
      const newMessage: RoomMessage = {
        type: 'groupchat',
        id: 'new-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'New message',
        timestamp: new Date('2024-01-15T10:00:00Z'),
        isOutgoing: false,
      }
      roomStore.getState().updateLastMessagePreview(roomJid, newMessage)

      // Try to update with older message
      const oldMessage: RoomMessage = {
        type: 'groupchat',
        id: 'old-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/bob`,
        nick: 'bob',
        body: 'Old message',
        timestamp: new Date('2024-01-15T09:00:00Z'),
        isOutgoing: false,
      }
      roomStore.getState().updateLastMessagePreview(roomJid, oldMessage)

      // Should still have the new message
      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.lastMessage?.body).toBe('New message')
    })

    it('should do nothing for non-existent room', () => {
      const message: RoomMessage = {
        type: 'groupchat',
        id: 'preview-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: 'nonexistent@conference.example.com',
        from: 'nonexistent@conference.example.com/alice',
        nick: 'alice',
        body: 'Message',
        timestamp: new Date(),
        isOutgoing: false,
      }

      // Should not throw
      roomStore.getState().updateLastMessagePreview('nonexistent@conference.example.com', message)

      // Room should not be created
      expect(roomStore.getState().rooms.get('nonexistent@conference.example.com')).toBeUndefined()
    })
  })

  describe('loadPreviewFromCache', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().reset()
      vi.mocked(messageCache.getMessages).mockReset()
      const room: Room = {
        jid: roomJid,
        name: 'Test Room',
        nickname: 'testuser',
        joined: true,
        isJoining: false,
        isBookmarked: false,
        supportsMAM: false, // Non-MAM room
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      }
      roomStore.getState().addRoom(room)
    })

    it('should load latest message from cache and set as lastMessage', async () => {
      const cachedMessage: RoomMessage = {
        type: 'groupchat',
        id: 'cached-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Cached message',
        timestamp: new Date('2024-01-15T10:00:00Z'),
        isOutgoing: false,
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue([cachedMessage])

      const result = await roomStore.getState().loadPreviewFromCache(roomJid)

      expect(result).toEqual(cachedMessage)
      expect(messageCache.getMessages).toHaveBeenCalledWith('room', roomJid, {
        limit: 10,
        latest: true,
      })

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.lastMessage?.body).toBe('Cached message')
    })

    it('should return null when no cached messages exist', async () => {
      vi.mocked(messageCache.getMessages).mockResolvedValue([])

      const result = await roomStore.getState().loadPreviewFromCache(roomJid)

      expect(result).toBeNull()

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.lastMessage).toBeUndefined()
    })

    it('should not overwrite newer lastMessage with older cached message', async () => {
      // Set a newer lastMessage first
      const newerMessage: RoomMessage = {
        type: 'groupchat',
        id: 'new-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/bob`,
        nick: 'bob',
        body: 'Newer message',
        timestamp: new Date('2024-01-15T12:00:00Z'),
        isOutgoing: false,
      }
      roomStore.getState().updateLastMessagePreview(roomJid, newerMessage)

      // Try to load older cached message
      const olderCachedMessage: RoomMessage = {
        type: 'groupchat',
        id: 'old-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: 'Older cached',
        timestamp: new Date('2024-01-15T08:00:00Z'),
        isOutgoing: false,
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue([olderCachedMessage])

      await roomStore.getState().loadPreviewFromCache(roomJid)

      // Should still have the newer message
      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.lastMessage?.body).toBe('Newer message')
    })

    it('should return null for non-existent room', async () => {
      const result = await roomStore.getState().loadPreviewFromCache('nonexistent@conference.example.com')

      expect(result).toBeNull()
      expect(messageCache.getMessages).not.toHaveBeenCalled()
    })
  })

  describe('hydratePreviewsFromCache', () => {
    const roomA = 'a@conference.example.com'
    const roomB = 'b@conference.example.com'

    function makeMsg(roomJid: string, iso: string, body: string): RoomMessage {
      return {
        type: 'groupchat',
        id: `${roomJid}-${iso}`,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body,
        timestamp: new Date(iso),
        isOutgoing: false,
      }
    }

    function addBookmarkedRoom(jid: string): void {
      roomStore.getState().addRoom({
        jid,
        name: jid,
        nickname: 'me',
        joined: false,
        isJoining: false,
        isBookmarked: true,
        supportsMAM: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      })
    }

    beforeEach(() => {
      roomStore.getState().reset()
      vi.mocked(messageCache.getMessages).mockReset()
      vi.mocked(messageCache.isMessageCacheAvailable).mockReturnValue(true)
    })

    // Restore the shared cache mocks so overrides here don't leak into later blocks.
    afterEach(() => {
      vi.mocked(messageCache.getMessages).mockReset()
      vi.mocked(messageCache.getMessages).mockResolvedValue([])
      vi.mocked(messageCache.isMessageCacheAvailable).mockReturnValue(true)
    })

    it('orders the sidebar from cache at launch and only writes the store ONCE', async () => {
      // Added in A-then-B order with no lastMessage -> both would sort at epoch 0.
      addBookmarkedRoom(roomA)
      addBookmarkedRoom(roomB)
      expect(roomStore.getState().rooms.get(roomA)?.lastMessage).toBeUndefined()
      expect(roomStore.getState().rooms.get(roomB)?.lastMessage).toBeUndefined()

      // B's newest cached message is more recent than A's.
      vi.mocked(messageCache.getMessages).mockImplementation((_kind, jid, _options?) =>
        Promise.resolve(
          jid === roomB
            ? [makeMsg(roomB, '2024-01-15T12:00:00Z', 'newer')]
            : [makeMsg(roomA, '2024-01-15T09:00:00Z', 'older')],
        ),
      )

      let writes = 0
      const unsub = roomStore.subscribe(() => { writes++ })
      await roomStore.getState().hydratePreviewsFromCache()
      unsub()

      // Both previews populated from cache...
      expect(roomStore.getState().rooms.get(roomA)?.lastMessage?.body).toBe('older')
      expect(roomStore.getState().rooms.get(roomB)?.lastMessage?.body).toBe('newer')
      // ...and B (most recent) now sorts above A, without ever opening a room.
      expect(roomStore.getState().allRooms().map((r) => r.jid)).toEqual([roomB, roomA])
      // Batched: a single store write regardless of room count (one sidebar re-sort).
      expect(writes).toBe(1)
    })

    it('never downgrades a fresher preview already set by join/catch-up', async () => {
      addBookmarkedRoom(roomA)
      const fresh = makeMsg(roomA, '2024-01-15T15:00:00Z', 'fresh from join')
      roomStore.getState().updateLastMessagePreview(roomA, fresh)

      // Cache only has an older message.
      vi.mocked(messageCache.getMessages).mockResolvedValue([
        makeMsg(roomA, '2024-01-15T08:00:00Z', 'stale cache'),
      ])

      let writes = 0
      const unsub = roomStore.subscribe(() => { writes++ })
      await roomStore.getState().hydratePreviewsFromCache()
      unsub()

      expect(roomStore.getState().rooms.get(roomA)?.lastMessage?.body).toBe('fresh from join')
      // Nothing to update -> no store write at all.
      expect(writes).toBe(0)
    })

    it('is a no-op when the message cache is unavailable', async () => {
      addBookmarkedRoom(roomA)
      vi.mocked(messageCache.isMessageCacheAvailable).mockReturnValue(false)

      await roomStore.getState().hydratePreviewsFromCache()

      expect(messageCache.getMessages).not.toHaveBeenCalled()
    })
  })

  describe('loadMessagesAroundFromCache', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().reset()
      vi.mocked(messageCache.getMessagesAround).mockReset()
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([])
      roomStore.getState().addRoom({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'testuser',
        joined: true,
        isJoining: false,
        isBookmarked: false,
        supportsMAM: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      })
    })

    function roomMsgAt(id: string, minute: number): RoomMessage {
      return {
        type: 'groupchat',
        id,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: id,
        timestamp: new Date(`2024-03-01T10:0${minute}:00Z`),
        isOutgoing: false,
      }
    }

    it('does not publish a saved-anchor slice after its positioning request is cancelled', async () => {
      const latest = roomMsgAt('newer-5', 5)
      roomStore.setState({ messages: new Map([[roomJid, [latest]]]) })
      let finish!: (rows: RoomMessage[]) => void
      vi.mocked(messageCache.getMessagesAround).mockImplementationOnce(() => new Promise<RoomMessage[]>(resolve => { finish = resolve }))
      const request = new AbortController()
      const pending = roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'anchor' }, undefined, request.signal)
      await vi.waitFor(() => expect(messageCache.getMessagesAround).toHaveBeenCalledTimes(1))
      request.abort()
      finish([roomMsgAt('old-3', 3), roomMsgAt('anchor', 4), latest])
      await pending
      expect(roomWindow(roomJid)?.map(row => row.id)).toEqual([latest.id])
    })

    it('hydrates the resident array with the cache slice that contains the anchor', async () => {
      const slice = [roomMsgAt('old-3', 3), roomMsgAt('anchor', 4), roomMsgAt('newer-5', 5)]
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue(slice)

      const returned = await roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'anchor' })

      expect(messageCache.getMessagesAround).toHaveBeenCalledWith('room', roomJid, { id: 'anchor' }, expect.any(Object))
      const resident = roomWindow(roomJid)
      expect(resident?.map((m) => m.id)).toEqual(['old-3', 'anchor', 'newer-5'])
      expect(returned.map((m) => m.id)).toEqual(['old-3', 'anchor', 'newer-5'])
    })

    it('keeps the anchor resident when more than the window bound of cached messages are newer', async () => {
      const latest = [roomMsgAt('newer-7', 7), roomMsgAt('newer-8', 8), roomMsgAt('newer-9', 9)]
      roomStore.setState({ messages: new Map([[roomJid, latest]]) })
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([
        roomMsgAt('old-3', 3), roomMsgAt('anchor', 4), roomMsgAt('newer-5', 5), roomMsgAt('newer-6', 6),
        ...latest.map((m) => ({ ...m })),
      ])
      setResidentWindowSize(3)
      try {
        await roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'anchor' })
      } finally {
        setResidentWindowSize(5000)
      }

      expect(roomWindow(roomJid)?.map((m) => m.id)).toEqual(['old-3', 'anchor', 'newer-5'])
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
    })

    // Opening a room at its read pointer used to read every newer cached row, though
    // the resident window cannot hold more than its bound.
    it('bounds the newer rows it reads to one resident window and leaves the live edge when it hits the bound', async () => {
      const latest = roomMsgAt('newer-9', 9)
      roomStore.setState({ messages: new Map([[roomJid, [latest]]]) })
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([
        roomMsgAt('anchor', 4), roomMsgAt('newer-5', 5), roomMsgAt('newer-6', 6), roomMsgAt('newer-7', 7),
      ])
      setResidentWindowSize(3)
      try {
        await roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'anchor' })
      } finally {
        setResidentWindowSize(5000)
      }

      expect(messageCache.getMessagesAround).toHaveBeenCalledWith('room', roomJid, { id: 'anchor' }, { after: 3 })
      // The bounded slice stopped short of the resident newest message, so it must not sit past a gap.
      expect(roomWindow(roomJid)?.map((m) => m.id)).toEqual(['anchor', 'newer-5', 'newer-6'])
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
    })

    // Spam compaction keeps a hidden row as the slice's last row; a bounded slice that ends on tied
    // timestamps with hidden rows would then end the window short of the unread row after them.
    it('repeats the read unbounded when hidden-row compaction would leave the bounded window short', async () => {
      const spam = (id: string, minute: number): RoomMessage => ({
        ...roomMsgAt(id, minute), isRetracted: true, isModerated: true, moderationReason: 'spam', body: '',
      })
      const latest = roomMsgAt('latest', 7)
      roomStore.setState({ messages: new Map([[roomJid, [latest]]]) })
      // after: 3 returns exactly three newer rows, all hidden; the unread row ties with them but lies past the cap.
      const bounded = [roomMsgAt('anchor', 3), spam('spam-a', 4), spam('spam-b', 4), spam('spam-c', 4)]
      vi.mocked(messageCache.getMessagesAround)
        .mockResolvedValueOnce(bounded)
        .mockResolvedValueOnce([...bounded, roomMsgAt('unread', 4), latest])
      setResidentWindowSize(3)
      try {
        await roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'anchor' })
      } finally {
        setResidentWindowSize(5000)
      }

      expect(vi.mocked(messageCache.getMessagesAround).mock.calls.map(call => call[3]?.after)).toEqual([3, undefined])
      expect(roomWindow(roomJid)?.map((m) => m.id)).toEqual(['anchor', 'unread', 'latest'])
    })

    it('keeps a caller-chosen newer bound and the live edge when the cache tail is shorter than the window', async () => {
      vi.mocked(messageCache.getMessagesAround).mockResolvedValue([roomMsgAt('anchor', 4), roomMsgAt('newer-5', 5)])
      await roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'anchor' }, { before: 0, after: 10 })
      expect(messageCache.getMessagesAround).toHaveBeenCalledWith('room', roomJid, { id: 'anchor' }, { before: 0, after: 10 })
      vi.mocked(messageCache.getMessagesAround).mockClear()
      await roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'anchor' })
      expect(messageCache.getMessagesAround).toHaveBeenCalledWith('room', roomJid, { id: 'anchor' }, { after: 5000 })
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).not.toBe(false)
    })
  })

  describe('loadOlderMessagesFromCache (sliding window)', () => {
    const roomJid = 'room@conference.example.com'
    // Mirrors roomStore's RESIDENT_WINDOW_SIZE (formerly MAX_MESSAGES_PER_ROOM).
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      roomStore.getState().reset()
      vi.mocked(messageCache.getMessages).mockReset()
      roomStore.getState().addRoom({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'testuser',
        joined: true,
        isJoining: false,
        isBookmarked: false,
        supportsMAM: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      })
    })

    function roomMsgAt(id: string, minuteOffset: number): RoomMessage {
      return {
        type: 'groupchat',
        id,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: id,
        // minuteOffset is relative to a fixed epoch so older-batch ids sort before resident ids.
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    it('slides the window: keeps the just-loaded older batch and evicts the newest tail', async () => {
      // Seed the room at the resident cap - minutes 50..5049 so ids are 'resident-0'..'resident-4999'.
      const resident: RoomMessage[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(roomMsgAt(`resident-${i}`, 50 + i))
      }
      roomStore.setState((state) => {
        return { messages: new Map(state.messages).set(roomJid, resident) }
      })

      // Cache returns 50 messages older than the current oldest resident message (minute 50).
      const olderBatch: RoomMessage[] = []
      for (let i = 0; i < 50; i++) {
        olderBatch.push(roomMsgAt(`older-${i}`, i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(olderBatch)

      await roomStore.getState().loadOlderMessagesFromCache(roomJid, 50)

      // Window size is preserved...
      expect(roomWindow(roomJid).length).toBe(RESIDENT_WINDOW_SIZE)
      // ...but the just-loaded older batch is now resident (oldest id is from the older batch)...
      expect(roomWindow(roomJid)[0].id).toBe('older-0')
      // ...which means the window slid: the newest 50 resident messages were evicted.
      expect(roomWindow(roomJid).some((m) => m.id === 'resident-4999')).toBe(false)
      expect(roomWindow(roomJid)[roomWindow(roomJid).length - 1].id).toBe('resident-4949')
    })
  })

  describe('windowAtLiveEdge gating (sliding window)', () => {
    const roomJid = 'room@conference.example.com'
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      roomStore.getState().reset()
      vi.mocked(messageCache.getMessages).mockReset()
      vi.mocked(messageCache.saveMessageWithResult).mockClear()
      roomStore.getState().addRoom({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'testuser',
        joined: true,
        isJoining: false,
        isBookmarked: false,
        supportsMAM: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      })
    })

    function roomMsgAt(id: string, minuteOffset: number): RoomMessage {
      return {
        type: 'groupchat',
        id,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: id,
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    // Seed the room at the resident cap and slide the window up so its newest tail is evicted.
    function seedSlidWindow() {
      const resident: RoomMessage[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(roomMsgAt(`resident-${i}`, 50 + i))
      }
      roomStore.setState((state) => {
        return { messages: new Map(state.messages).set(roomJid, resident) }
      })

      const olderBatch: RoomMessage[] = []
      for (let i = 0; i < 50; i++) {
        olderBatch.push(roomMsgAt(`older-${i}`, i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(olderBatch)
    }

    it('a fresh room seeded via addRoom is at the live edge', () => {
      // Absent means at the live edge — the same convention chatStore's map uses.
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid) ?? true).toBe(true)
    })

    it('appends a live message when the window is at the live edge (default)', () => {
      const live = roomMsgAt('live-1', 10000)
      roomStore.getState().addMessage(roomJid, live)

      const room = roomStore.getState().getRoom(roomJid)!
      expect(roomWindow(roomJid).some((m) => m.id === 'live-1')).toBe(true)
      expect(room.lastMessage?.id).toBe('live-1')
    })

    it('sets windowAtLiveEdge false after a load-older that evicts the newest tail', async () => {
      seedSlidWindow()
      await roomStore.getState().loadOlderMessagesFromCache(roomJid, 50)
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
    })

    it('does not append a live message when the window has slid off the live edge, but still persists to cache and updates meta', async () => {
      seedSlidWindow()
      await roomStore.getState().loadOlderMessagesFromCache(roomJid, 50)
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)

      vi.mocked(messageCache.saveMessageWithResult).mockClear()
      const before = roomWindow(roomJid)
      const live = roomMsgAt('live-1', 10000)
      roomStore.getState().addMessage(roomJid, live)

      const room = roomStore.getState().getRoom(roomJid)!
      // Resident array is unchanged (no false-adjacency gap appended)...
      expect(roomWindow(roomJid).some((m) => m.id === 'live-1')).toBe(false)
      expect(roomWindow(roomJid).length).toBe(before.length)
      expect(roomWindow(roomJid)[roomWindow(roomJid).length - 1].id).toBe(before[before.length - 1].id)
      // ...but the message is still persisted to IndexedDB...
      expect(messageCache.saveMessageWithResult).toHaveBeenCalledWith('room', expect.objectContaining({ id: 'live-1' }))
      // ...and meta (sidebar preview + unread badge) still update.
      expect(room.lastMessage?.id).toBe('live-1')
      expect(roomStore.getState().roomMeta.get(roomJid)?.lastMessage?.id).toBe('live-1')
      expect(room.unreadCount).toBe(1)
    })

    it('keeps a parked window on a latest-N load, which only jump-to-latest replaces', async () => {
      seedSlidWindow()
      await roomStore.getState().loadOlderMessagesFromCache(roomJid, 50)
      const parked = roomWindow(roomJid)

      vi.mocked(messageCache.getMessages).mockResolvedValue([roomMsgAt('latest-1', 9000)])
      await roomStore.getState().loadMessagesFromCache(roomJid, { limit: 100 })
      expect(roomWindow(roomJid)).toBe(parked)
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)

      await roomStore.getState().recenterToLatest(roomJid)
      expect(roomWindow(roomJid).at(-1)?.id).toBe('latest-1')
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
    })

    it('recenters an emptied window to the live edge on a latest-N load', async () => {
      roomStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false) }))

      vi.mocked(messageCache.getMessages).mockResolvedValue([roomMsgAt('latest-1', 9000)])
      await roomStore.getState().loadMessagesFromCache(roomJid, { limit: 100 })
      expect(roomWindow(roomJid).map((m) => m.id)).toEqual(['latest-1'])
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
    })

    it('mergeRoomMAMMessages lands an empty window at the live edge on a fetch-latest merge', () => {
      roomStore.setState({ activeRoomJid: roomJid })
      roomStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false) }))

      const fresh = roomMsgAt('fresh-1', 20000)
      roomStore.getState().mergeRoomMAMMessages(roomJid, [fresh], {}, false, 'backward', { preserveGapMarker: false, isFetchLatest: true })
      expect(roomWindow(roomJid).map((m) => m.id)).toEqual(['fresh-1'])
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
    })

    it('mergeRoomMAMMessages does not flip windowAtLiveEdge back on a plain backward merge', () => {
      roomStore.setState({ activeRoomJid: roomJid })
      roomStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false) }))

      roomStore.getState().mergeRoomMAMMessages(roomJid, [roomMsgAt('older-1', 1)], {}, false, 'backward')
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
    })

    it('does not attach forward or fetch-latest pages to a parked window, but still persists them and updates the preview', () => {
      roomStore.setState({ activeRoomJid: roomJid })
      seedSlidWindow()
      roomStore.setState((state) => ({ windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false) }))
      const parked = roomWindow(roomJid)
      vi.mocked(messageCache.saveMessages).mockClear()

      roomStore.getState().mergeRoomMAMMessages(roomJid, [roomMsgAt('caught-up-1', 20000)], {}, true, 'forward')
      roomStore.getState().mergeRoomMAMMessages(roomJid, [roomMsgAt('fetch-latest-1', 30000)], {}, false, 'backward', { preserveGapMarker: false, isFetchLatest: true })

      // Attaching either page would splice it after resident-4999 and hide every cached message between.
      expect(roomWindow(roomJid)).toBe(parked)
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
      expect(messageCache.saveMessages).toHaveBeenCalledWith('room', [expect.objectContaining({ id: 'caught-up-1' })])
      expect(messageCache.saveMessages).toHaveBeenCalledWith('room', [expect.objectContaining({ id: 'fetch-latest-1' })])
      expect(roomStore.getState().getRoom(roomJid)?.lastMessage?.id).toBe('fetch-latest-1')
    })
  })

  describe('loadNewerMessagesFromCache (sliding window)', () => {
    const roomJid = 'room@conference.example.com'
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      roomStore.getState().reset()
      vi.mocked(messageCache.getMessages).mockReset()
      roomStore.getState().addRoom({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'testuser',
        joined: true,
        isJoining: false,
        isBookmarked: false,
        supportsMAM: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      })
    })

    function roomMsgAt(id: string, minuteOffset: number): RoomMessage {
      return {
        type: 'groupchat',
        id,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: id,
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    it('loads through consecutive hidden spam pages without evicting the visible anchor', async () => {
      const anchor = roomMsgAt('anchor', 0)
      const newer = roomMsgAt('visible-newer', 30)
      const spam = Array.from({ length: 20 }, (_, i) => ({ ...roomMsgAt(`spam-${i}`, i + 1),
        body: '', isRetracted: true, isModerated: true, moderationReason: ' sPaM ' }))
      roomStore.setState({ messages: new Map([[roomJid, [anchor]]]), windowAtLiveEdge: new Map([[roomJid, false]]) })
      vi.mocked(messageCache.getMessages)
        .mockResolvedValueOnce(spam.slice(0, 10))
        .mockResolvedValueOnce(spam.slice(10))
        .mockResolvedValueOnce([newer])
      setResidentWindowSize(8)
      try {
        await roomStore.getState().loadNewerMessagesFromCache(roomJid, 10)
        expect(roomWindow(roomJid)).toContainEqual(newer)
        expect(roomWindow(roomJid)).toContainEqual(anchor)
        expect(roomWindow(roomJid).length).toBeLessThanOrEqual(8)
        expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
      } finally {
        setResidentWindowSize(5000)
      }
    })

    it('stops at ordinary deletion rows instead of hiding their tombstones', async () => {
      roomStore.setState({ messages: new Map([[roomJid, [roomMsgAt('anchor', 0)]]]) })
      const deletion = { ...roomMsgAt('deleted', 1), body: '', isRetracted: true, isModerated: true, moderationReason: 'Other' }
      vi.mocked(messageCache.getMessages).mockResolvedValue([deletion])
      expect(await roomStore.getState().loadNewerMessagesFromCache(roomJid, 1)).toEqual([deletion])
      expect(messageCache.getMessages).toHaveBeenCalledTimes(1)
    })

    // Seed the room at the resident cap with a slid-up window (oldest resident is 'resident-0').
    function seedResidentWindow() {
      const resident: RoomMessage[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(roomMsgAt(`resident-${i}`, i))
      }
      roomStore.setState((state) => {
        return {
          messages: new Map(state.messages).set(roomJid, resident),
          windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false),
        }
      })
    }

    it('appends the newer batch and evicts the oldest at the bound', async () => {
      seedResidentWindow()

      // Cache returns 50 messages newer than the current newest resident message (minute 4999).
      const newerBatch: RoomMessage[] = []
      for (let i = 0; i < 50; i++) {
        newerBatch.push(roomMsgAt(`newer-${i}`, RESIDENT_WINDOW_SIZE + i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(newerBatch)

      await roomStore.getState().loadNewerMessagesFromCache(roomJid, 50)

      // Window size is preserved...
      expect(roomWindow(roomJid).length).toBe(RESIDENT_WINDOW_SIZE)
      // ...the just-loaded newer batch is now resident (newest id is from the newer batch)...
      expect(roomWindow(roomJid)[roomWindow(roomJid).length - 1].id).toBe('newer-49')
      // ...which means the window slid down: the oldest 50 resident messages were evicted.
      expect(roomWindow(roomJid).some((m) => m.id === 'resident-0')).toBe(false)
      expect(roomWindow(roomJid)[0].id).toBe('resident-50')
    })

    it('queries the cache with an after-cursor at the newest resident timestamp', async () => {
      seedResidentWindow()
      vi.mocked(messageCache.getMessages).mockResolvedValue([])

      await roomStore.getState().loadNewerMessagesFromCache(roomJid, 50)

      const newestInMemory = roomMsgAt(`resident-${RESIDENT_WINDOW_SIZE - 1}`, RESIDENT_WINDOW_SIZE - 1)
      expect(messageCache.getMessages).toHaveBeenCalledWith('room', roomJid, {
        after: newestInMemory.timestamp,
        limit: 50,
      })
    })

    it('sets windowAtLiveEdge true when the cache returns fewer than the limit (reached the tail)', async () => {
      seedResidentWindow()
      // Fewer than the requested limit ⇒ no more newer messages remain in the cache.
      const newerBatch = [roomMsgAt('newer-0', RESIDENT_WINDOW_SIZE)]
      vi.mocked(messageCache.getMessages).mockResolvedValue(newerBatch)

      await roomStore.getState().loadNewerMessagesFromCache(roomJid, 50)

      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
    })

    it('leaves windowAtLiveEdge slid (false) when a full batch returns (more newer remain)', async () => {
      seedResidentWindow()
      const newerBatch: RoomMessage[] = []
      for (let i = 0; i < 50; i++) {
        newerBatch.push(roomMsgAt(`newer-${i}`, RESIDENT_WINDOW_SIZE + i))
      }
      vi.mocked(messageCache.getMessages).mockResolvedValue(newerBatch)

      await roomStore.getState().loadNewerMessagesFromCache(roomJid, 50)

      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
    })

    it('keeps the window parked when the cache cannot be read', async () => {
      seedResidentWindow()
      vi.mocked(messageCache.readMessages).mockResolvedValueOnce({ status: 'unavailable' })

      expect(await roomStore.getState().loadNewerMessagesFromCache(roomJid, 50)).toEqual([])
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
    })

    it('returns an empty array and does nothing when the room has no resident messages', async () => {
      const returned = await roomStore.getState().loadNewerMessagesFromCache(roomJid, 50)
      expect(returned).toEqual([])
      expect(messageCache.getMessages).not.toHaveBeenCalled()
    })
  })

  describe('recenterToLatest (sliding window)', () => {
    const roomJid = 'room@conference.example.com'
    const RESIDENT_WINDOW_SIZE = 5000

    beforeEach(() => {
      roomStore.getState().reset()
      vi.mocked(messageCache.getMessages).mockReset()
      roomStore.getState().addRoom({
        jid: roomJid,
        name: 'Test Room',
        nickname: 'testuser',
        joined: true,
        isJoining: false,
        isBookmarked: false,
        supportsMAM: true,
        occupants: new Map(),
        unreadCount: 0,
        mentionsCount: 0,
        typingUsers: new Set(),
      })
    })

    function roomMsgAt(id: string, minuteOffset: number): RoomMessage {
      return {
        type: 'groupchat',
        id,
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid,
        from: `${roomJid}/alice`,
        nick: 'alice',
        body: id,
        timestamp: new Date(Date.UTC(2024, 0, 1, 0, 0, 0) + minuteOffset * 60000),
        isOutgoing: false,
      }
    }

    it('reports an unreadable cache and still releases the window', async () => {
      roomStore.setState((state) => ({
        messages: new Map(state.messages).set(roomJid, [roomMsgAt('resident-0', 0)]),
        windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false),
      }))
      vi.mocked(messageCache.readMessages).mockResolvedValueOnce({ status: 'unavailable' })

      expect(await roomStore.getState().recenterToLatest(roomJid)).toBe(false)
      // Released so the caller's fetch-latest from the archive lands in the window.
      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
    })

    it('reloads the newest window and sets windowAtLiveEdge true', async () => {
      // Seed a slid-up window (evicted the newest tail via load-older).
      const resident: RoomMessage[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(roomMsgAt(`resident-${i}`, 50 + i))
      }
      roomStore.setState((state) => {
        return {
          messages: new Map(state.messages).set(roomJid, resident),
          windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false),
        }
      })

      const latestBatch = [roomMsgAt('latest-1', 90000)]
      vi.mocked(messageCache.getMessages).mockResolvedValue(latestBatch)

      await roomStore.getState().recenterToLatest(roomJid)

      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
      expect(roomWindow(roomJid).some((m) => m.id === 'latest-1')).toBe(true)
    })

    // Older history stuck on iPhone: scrolling to the real start sets isHistoryComplete, then
    // jumping to the latest evicts the oldest rows — "Beginning of conversation" must not stay.
    it('re-opens load-older when jump-to-latest evicts the rows that reached the start', async () => {
      const resident: RoomMessage[] = []
      for (let i = 0; i < RESIDENT_WINDOW_SIZE; i++) {
        resident.push(roomMsgAt(`resident-${i}`, i))
      }
      roomStore.setState((state) => ({
        messages: new Map(state.messages).set(roomJid, resident),
        windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false),
        mamQueryStates: new Map(state.mamQueryStates).set(roomJid, {
          ...getMAMQueryState(state.mamQueryStates, roomJid),
          isHistoryComplete: true,
        }),
      }))

      vi.mocked(messageCache.getMessages).mockResolvedValue(
        Array.from({ length: RESIDENT_WINDOW_SIZE }, (_, i) => roomMsgAt(`latest-${i}`, RESIDENT_WINDOW_SIZE + 600 + i))
      )
      await roomStore.getState().recenterToLatest(roomJid)

      const window = roomStore.getState().messages.get(roomJid)
      expect(window?.some((m) => m.id === 'resident-0')).toBe(false)
      expect(roomStore.getState().mamQueryStates.get(roomJid)?.isHistoryComplete).toBe(false)
    })

    // Review R2: leaving a conversation empties its window; reopening rehydrates only the newest cache slice.
    it('re-opens load-older when the window is emptied by switching away', async () => {
      roomStore.setState((state) => ({
        activeRoomJid: roomJid,
        messages: new Map(state.messages).set(roomJid, [roomMsgAt('resident-0', 0), roomMsgAt('resident-1', 1)]),
        mamQueryStates: new Map(state.mamQueryStates).set(roomJid, {
          ...getMAMQueryState(state.mamQueryStates, roomJid),
          isHistoryComplete: true,
        }),
      }))

      roomStore.getState().setActiveRoom(null)

      expect(roomStore.getState().messages.get(roomJid) ?? []).toHaveLength(0)
      expect(roomStore.getState().mamQueryStates.get(roomJid)?.isHistoryComplete).toBe(false)
    })

    it('keeps the reached-the-start claim while the oldest row stays resident', async () => {
      const resident = [roomMsgAt('resident-0', 0), roomMsgAt('resident-1', 1)]
      roomStore.setState((state) => ({
        messages: new Map(state.messages).set(roomJid, resident),
        mamQueryStates: new Map(state.mamQueryStates).set(roomJid, {
          ...getMAMQueryState(state.mamQueryStates, roomJid),
          isHistoryComplete: true,
        }),
      }))

      vi.mocked(messageCache.getMessages).mockResolvedValue([roomMsgAt('latest-1', 10)])
      await roomStore.getState().recenterToLatest(roomJid)

      expect(roomStore.getState().messages.get(roomJid)?.map((m) => m.id)).toEqual(['resident-0', 'resident-1', 'latest-1'])
      expect(roomStore.getState().mamQueryStates.get(roomJid)?.isHistoryComplete).toBe(true)
    })

    it('sets windowAtLiveEdge true even when the cache has nothing newer (already-resident latest window)', async () => {
      vi.mocked(messageCache.getMessages).mockResolvedValue([])

      await roomStore.getState().recenterToLatest(roomJid)

      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(true)
    })
  })

  describe('mergeRoomMembers', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
    })

    it('stores affiliatedMembers on the room', () => {
      const members = [
        { jid: 'alice@example.com', nick: 'Alice', affiliation: 'owner' as const },
        { jid: 'bob@example.com', nick: 'Bob', affiliation: 'member' as const },
      ]

      roomStore.getState().mergeRoomMembers(roomJid, members)

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.affiliatedMembers).toEqual(members)
    })

    it('populates nickToJidCache from members with nicks', () => {
      const members = [
        { jid: 'alice@example.com', nick: 'Alice', affiliation: 'owner' as const },
        { jid: 'bob@example.com', nick: 'Bob', affiliation: 'member' as const },
      ]

      roomStore.getState().mergeRoomMembers(roomJid, members)

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.nickToJidCache?.get('Alice')).toBe('alice@example.com')
      expect(room?.nickToJidCache?.get('Bob')).toBe('bob@example.com')
    })

    it('skips members without nicks for cache population', () => {
      const members = [
        { jid: 'alice@example.com', nick: 'Alice', affiliation: 'owner' as const },
        { jid: 'bob@example.com', affiliation: 'member' as const },
      ]

      roomStore.getState().mergeRoomMembers(roomJid, members)

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.nickToJidCache?.get('Alice')).toBe('alice@example.com')
      expect(room?.nickToJidCache?.size).toBe(1)
    })

    it('does not override existing nickToJidCache entries (occupant precedence)', () => {
      // First, set up an existing cache entry from an online occupant
      roomStore.getState().addOccupant(roomJid, {
        nick: 'Alice',
        jid: 'alice@example.com/desktop',
        affiliation: 'owner',
        role: 'moderator',
      })

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.nickToJidCache?.get('Alice')).toBe('alice@example.com')

      // Now merge members — Alice's cache entry should NOT be overwritten
      const members = [
        { jid: 'alice@different.com', nick: 'Alice', affiliation: 'owner' as const },
      ]

      roomStore.getState().mergeRoomMembers(roomJid, members)

      const updatedRoom = roomStore.getState().rooms.get(roomJid)
      expect(updatedRoom?.nickToJidCache?.get('Alice')).toBe('alice@example.com')
      // But affiliatedMembers should still be stored
      expect(updatedRoom?.affiliatedMembers).toEqual(members)
    })

    it('populates nickToAvatarCache using contactAvatarLookup', () => {
      const members = [
        { jid: 'alice@example.com', nick: 'Alice', affiliation: 'owner' as const },
        { jid: 'bob@example.com', nick: 'Bob', affiliation: 'member' as const },
      ]

      const avatarLookup = (jid: string) => {
        if (jid === 'alice@example.com') return 'blob:alice-avatar'
        return null
      }

      roomStore.getState().mergeRoomMembers(roomJid, members, avatarLookup)

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.nickToAvatarCache?.get('Alice')).toBe('blob:alice-avatar')
      expect(room?.nickToAvatarCache?.has('Bob')).toBe(false)
    })

    it('does nothing for empty members array', () => {
      roomStore.getState().mergeRoomMembers(roomJid, [])

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.affiliatedMembers).toBeUndefined()
    })

    it('does nothing for non-existent room', () => {
      // Should not throw
      roomStore.getState().mergeRoomMembers('nonexistent@conference.example.com', [
        { jid: 'alice@example.com', nick: 'Alice', affiliation: 'owner' as const },
      ])
    })

    it('updates roomRuntime alongside rooms map', () => {
      const members = [
        { jid: 'alice@example.com', nick: 'Alice', affiliation: 'owner' as const },
      ]

      roomStore.getState().mergeRoomMembers(roomJid, members)

      const runtime = roomStore.getState().roomRuntime.get(roomJid)
      expect(runtime?.affiliatedMembers).toEqual(members)
      expect(runtime?.nickToJidCache?.get('Alice')).toBe('alice@example.com')
    })
  })

  describe('updateMemberAffiliation', () => {
    const roomJid = 'room@conference.example.com'

    beforeEach(() => {
      roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
    })

    function seedMembers() {
      roomStore.getState().mergeRoomMembers(roomJid, [
        { jid: 'alice@example.com', nick: 'Alice', affiliation: 'owner' as const },
        { jid: 'bob@example.com', nick: 'Bob', affiliation: 'member' as const },
      ])
    }

    it("removes a member from affiliatedMembers when affiliation is set to 'none'", () => {
      seedMembers()

      roomStore.getState().updateMemberAffiliation(roomJid, 'bob@example.com', 'none')

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.affiliatedMembers?.map((m) => m.jid)).toEqual(['alice@example.com'])
    })

    it('removes the last affiliated member (empty-list edge case)', () => {
      roomStore.getState().mergeRoomMembers(roomJid, [
        { jid: 'bob@example.com', nick: 'Bob', affiliation: 'member' as const },
      ])

      roomStore.getState().updateMemberAffiliation(roomJid, 'bob@example.com', 'none')

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.affiliatedMembers).toEqual([])
    })

    it("removes a member when affiliation is set to 'outcast' (banned, not an offline member)", () => {
      seedMembers()

      roomStore.getState().updateMemberAffiliation(roomJid, 'alice@example.com', 'outcast')

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.affiliatedMembers?.map((m) => m.jid)).toEqual(['bob@example.com'])
    })

    it('updates an existing member affiliation in place (member → admin)', () => {
      seedMembers()

      roomStore.getState().updateMemberAffiliation(roomJid, 'bob@example.com', 'admin')

      const room = roomStore.getState().rooms.get(roomJid)
      const bob = room?.affiliatedMembers?.find((m) => m.jid === 'bob@example.com')
      expect(bob?.affiliation).toBe('admin')
      expect(room?.affiliatedMembers).toHaveLength(2)
    })

    it('adds an offline user promoted to an affiliation when not already in the list', () => {
      seedMembers()

      roomStore.getState().updateMemberAffiliation(roomJid, 'carol@example.com', 'member')

      const room = roomStore.getState().rooms.get(roomJid)
      const carol = room?.affiliatedMembers?.find((m) => m.jid === 'carol@example.com')
      expect(carol).toEqual({ jid: 'carol@example.com', affiliation: 'member' })
      expect(room?.affiliatedMembers).toHaveLength(3)
    })

    it("is a no-op when removing a user not in the list", () => {
      seedMembers()

      roomStore.getState().updateMemberAffiliation(roomJid, 'dave@example.com', 'none')

      const room = roomStore.getState().rooms.get(roomJid)
      expect(room?.affiliatedMembers?.map((m) => m.jid)).toEqual([
        'alice@example.com',
        'bob@example.com',
      ])
    })

    it('updates roomRuntime alongside the rooms map', () => {
      seedMembers()

      roomStore.getState().updateMemberAffiliation(roomJid, 'bob@example.com', 'none')

      const runtime = roomStore.getState().roomRuntime.get(roomJid)
      expect(runtime?.affiliatedMembers?.map((m) => m.jid)).toEqual(['alice@example.com'])
    })

    it('does nothing for a non-existent room', () => {
      // Should not throw
      roomStore
        .getState()
        .updateMemberAffiliation('nonexistent@conference.example.com', 'alice@example.com', 'none')
    })
  })

  describe('updateMessage', () => {
    it('should update message found by client id', () => {
      const roomJid = 'room@conference.example.com'
      const msg = createMessage('client-id-1', roomJid, 'alice', 'Hello')
      const room = createRoom(roomJid, { joined: true })
      roomStore.getState().addRoom(room, [msg])

      roomStore.getState().updateMessage(roomJid, 'client-id-1', { isRetracted: true })

      const updated = roomWindow(roomJid)[0]
      expect(updated?.isRetracted).toBe(true)
    })

    it('should update message found by stanzaId when messageId is a stanza-id', async () => {
      const roomJid = 'room@conference.example.com'
      const msg: RoomMessage = {
        ...createMessage('client-id-1', roomJid, 'alice', 'Hello'),
        stanzaId: 'server-stanza-id-123',
      }
      const room = createRoom(roomJid, { joined: true })
      roomStore.getState().addRoom(room, [msg])

      // Retraction references the stanza-id, not the client id
      roomStore.getState().updateMessage(roomJid, 'server-stanza-id-123', { isRetracted: true })

      const updated = roomWindow(roomJid)[0]
      expect(updated?.isRetracted).toBe(true)
      // The durable write resolves the identity ladder first, so it lands a few
      // microtasks after the synchronous store update.
      await flushRetractionStorage()
      // Verify IndexedDB update uses actual message id, not the stanza-id
      expect(messageCache.updateMessage).toHaveBeenCalledWith(
        'room',
        roomJid,
        'client-id-1',
        { isRetracted: true, retractedAt: expect.any(Date) },
        `${roomJid}/alice`,
        // The account scope captured before the first await; none is set here.
        null,
        expect.objectContaining({ id: 'client-id-1' }),
        // No durable copy was found, so the write addresses the row by id+from
        // rather than claiming a specific cacheKey. A concrete key here would mean
        // the resident path had invented one.
        undefined
      )
    })

    it('should update message found by originId when a correction references the origin-id', () => {
      const roomJid = 'room@conference.example.com'
      const msg: RoomMessage = {
        ...createMessage('muc-rewritten-id', roomJid, 'alice', 'Hello'),
        originId: 'sender-origin-uuid',
        stanzaId: 'server-stanza-id-123',
      }
      const room = createRoom(roomJid, { joined: true })
      roomStore.getState().addRoom(room, [msg])

      // XEP-0308 corrections reference the sender-assigned origin-id. If a MUC
      // rewrote the message id, matching on id/stanzaId alone would miss it.
      roomStore.getState().updateMessage(roomJid, 'sender-origin-uuid', { isEdited: true, body: 'Hello (fixed)' })

      const updated = roomWindow(roomJid)[0]
      expect(updated?.isEdited).toBe(true)
      expect(updated?.body).toBe('Hello (fixed)')
      // IndexedDB update still keyed by the actual stored message id.
      expect(messageCache.updateMessage).toHaveBeenCalledWith(
        'room',
        roomJid,
        'muc-rewritten-id',
        { isEdited: true, body: 'Hello (fixed)', originalBody: 'Hello' },
        `${roomJid}/alice`,
        null,
        expect.objectContaining({
          id: 'muc-rewritten-id',
          originId: 'sender-origin-uuid',
          body: 'Hello (fixed)',
        }),
      )
    })

    it('should not touch an origin-id carrier when another message owns the id (no over-match)', () => {
      const roomJid = 'room@conference.example.com'
      const carrier: RoomMessage = {
        ...createMessage('other-id', roomJid, 'alice', 'carrier body'),
        originId: 'shared-value',
      }
      const owner = createMessage('shared-value', roomJid, 'alice', 'owner body')
      const room = createRoom(roomJid, { joined: true })
      roomStore.getState().addRoom(room, [carrier, owner])

      // Reference resolves to the message that OWNS it as id — not the carrier
      // that merely holds it as a (spoofable) origin-id.
      roomStore.getState().updateMessage(roomJid, 'shared-value', { isEdited: true, body: 'edited' })

      const msgs = roomWindow(roomJid)
      const updatedOwner = msgs?.find((m) => m.id === 'shared-value')
      const untouchedCarrier = msgs?.find((m) => m.id === 'other-id')
      expect(updatedOwner?.body).toBe('edited')
      expect(updatedOwner?.isEdited).toBe(true)
      expect(untouchedCarrier?.body).toBe('carrier body')
      expect(untouchedCarrier?.isEdited).toBeUndefined()
    })

    it('should update roomRuntime messages in sync', () => {
      const roomJid = 'room@conference.example.com'
      const msg: RoomMessage = {
        ...createMessage('client-id-1', roomJid, 'alice', 'Hello'),
        stanzaId: 'server-stanza-id-123',
      }
      const room = createRoom(roomJid, { joined: true })
      roomStore.getState().addRoom(room, [msg])

      roomStore.getState().updateMessage(roomJid, 'server-stanza-id-123', { isRetracted: true })

      expect(roomStore.getState().messages.get(roomJid)?.[0]?.isRetracted).toBe(true)
    })
  })

  describe('setTargetMessageId', () => {
    it('should set targetMessageId', () => {
      roomStore.getState().setTargetMessageId('msg-456')
      expect(roomStore.getState().targetMessageId).toBe('msg-456')
    })

    it('should clear targetMessageId when set to null', () => {
      roomStore.getState().setTargetMessageId('msg-456')
      roomStore.getState().setTargetMessageId(null)
      expect(roomStore.getState().targetMessageId).toBeNull()
    })

    it('should start as null', () => {
      expect(roomStore.getState().targetMessageId).toBeNull()
    })

    it('should be reset when store is reset', () => {
      roomStore.getState().setTargetMessageId('msg-456')
      roomStore.getState().reset()
      expect(roomStore.getState().targetMessageId).toBeNull()
    })
  })

  describe('poll vote tracking', () => {
    beforeEach(() => {
      localStorageMock.clear()
      vi.clearAllMocks()
      roomStore.setState({ votedPollIds: new Map() })
    })

    it('should record a poll vote for a room', () => {
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')

      const ids = roomStore.getState().getVotedPollIds('room1@conf')
      expect(ids.has('poll-1')).toBe(true)
    })

    it('should return empty set for room without votes', () => {
      const ids = roomStore.getState().getVotedPollIds('nonexistent@conf')
      expect(ids.size).toBe(0)
    })

    it('should track multiple votes in the same room', () => {
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')
      roomStore.getState().recordPollVote('room1@conf', 'poll-2')

      const ids = roomStore.getState().getVotedPollIds('room1@conf')
      expect(ids.has('poll-1')).toBe(true)
      expect(ids.has('poll-2')).toBe(true)
      expect(ids.size).toBe(2)
    })

    it('should maintain separate votes for different rooms', () => {
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')
      roomStore.getState().recordPollVote('room2@conf', 'poll-2')

      expect(roomStore.getState().getVotedPollIds('room1@conf').has('poll-1')).toBe(true)
      expect(roomStore.getState().getVotedPollIds('room1@conf').has('poll-2')).toBe(false)
      expect(roomStore.getState().getVotedPollIds('room2@conf').has('poll-2')).toBe(true)
    })

    it('should be idempotent when recording the same vote twice', () => {
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')

      expect(roomStore.getState().getVotedPollIds('room1@conf').size).toBe(1)
    })

    it('should remove a poll vote', () => {
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')
      roomStore.getState().recordPollVote('room1@conf', 'poll-2')
      roomStore.getState().removePollVote('room1@conf', 'poll-1')

      const ids = roomStore.getState().getVotedPollIds('room1@conf')
      expect(ids.has('poll-1')).toBe(false)
      expect(ids.has('poll-2')).toBe(true)
    })

    it('should not throw when removing non-existent vote', () => {
      expect(() => {
        roomStore.getState().removePollVote('room1@conf', 'nonexistent')
      }).not.toThrow()
    })

    it('should clean up room entry when last vote is removed', () => {
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')
      roomStore.getState().removePollVote('room1@conf', 'poll-1')

      expect(roomStore.getState().votedPollIds.has('room1@conf')).toBe(false)
    })

    it('should clear all voted polls on reset', () => {
      roomStore.getState().recordPollVote('room1@conf', 'poll-1')
      roomStore.getState().recordPollVote('room2@conf', 'poll-2')
      vi.clearAllMocks()

      roomStore.getState().reset()

      expect(roomStore.getState().votedPollIds.size).toBe(0)
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('fluux-room-voted-polls')
    })

    describe('localStorage persistence', () => {
      it('should persist vote to localStorage when recording', () => {
        roomStore.getState().recordPollVote('room1@conf', 'poll-1')

        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'fluux-room-voted-polls',
          JSON.stringify([['room1@conf', ['poll-1']]])
        )
      })

      it('should update localStorage when removing a vote', () => {
        roomStore.getState().recordPollVote('room1@conf', 'poll-1')
        roomStore.getState().recordPollVote('room1@conf', 'poll-2')
        vi.clearAllMocks()

        roomStore.getState().removePollVote('room1@conf', 'poll-1')

        // The removal is the mutation under test; the two recordPollVote calls
        // above already opened this key's window.
        flushThrottledStorage()
        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'fluux-room-voted-polls',
          JSON.stringify([['room1@conf', ['poll-2']]])
        )
      })

      it('should load voted polls from localStorage on switchAccount', () => {
        localStorageMock._store['fluux-room-voted-polls:alice@example.com'] = JSON.stringify([
          ['room1@conf', ['poll-1', 'poll-2']],
        ])

        roomStore.getState().switchAccount('alice@example.com')

        const ids = roomStore.getState().getVotedPollIds('room1@conf')
        expect(ids.has('poll-1')).toBe(true)
        expect(ids.has('poll-2')).toBe(true)
      })
    })
  })

  describe('poll dismissal tracking', () => {
    beforeEach(() => {
      localStorageMock.clear()
      vi.clearAllMocks()
      roomStore.setState({ dismissedPollIds: new Map() })
    })

    it('should dismiss a poll for a room', () => {
      roomStore.getState().dismissPoll('room1@conf', 'poll-1')

      const ids = roomStore.getState().getDismissedPollIds('room1@conf')
      expect(ids.has('poll-1')).toBe(true)
    })

    it('should return empty set for room without dismissals', () => {
      const ids = roomStore.getState().getDismissedPollIds('nonexistent@conf')
      expect(ids.size).toBe(0)
    })

    it('should track multiple dismissals in the same room', () => {
      roomStore.getState().dismissPoll('room1@conf', 'poll-1')
      roomStore.getState().dismissPoll('room1@conf', 'poll-2')

      const ids = roomStore.getState().getDismissedPollIds('room1@conf')
      expect(ids.size).toBe(2)
    })

    it('should maintain separate dismissals for different rooms', () => {
      roomStore.getState().dismissPoll('room1@conf', 'poll-1')
      roomStore.getState().dismissPoll('room2@conf', 'poll-2')

      expect(roomStore.getState().getDismissedPollIds('room1@conf').has('poll-1')).toBe(true)
      expect(roomStore.getState().getDismissedPollIds('room1@conf').has('poll-2')).toBe(false)
    })

    it('should clear all dismissed polls on reset', () => {
      roomStore.getState().dismissPoll('room1@conf', 'poll-1')
      vi.clearAllMocks()

      roomStore.getState().reset()

      expect(roomStore.getState().dismissedPollIds.size).toBe(0)
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('fluux-room-dismissed-polls')
    })

    describe('localStorage persistence', () => {
      it('should persist dismissal to localStorage', () => {
        roomStore.getState().dismissPoll('room1@conf', 'poll-1')

        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'fluux-room-dismissed-polls',
          JSON.stringify([['room1@conf', ['poll-1']]])
        )
      })

      it('should load dismissed polls from localStorage on switchAccount', () => {
        localStorageMock._store['fluux-room-dismissed-polls:alice@example.com'] = JSON.stringify([
          ['room1@conf', ['poll-1']],
        ])

        roomStore.getState().switchAccount('alice@example.com')

        expect(roomStore.getState().getDismissedPollIds('room1@conf').has('poll-1')).toBe(true)
      })
    })
  })

  describe('updateLastMessagePreview (#524 MUC preview parity)', () => {
    const ROOM = 'room1@conference.example.com'

    it('never lets a bodiless (non-previewable) message become the room preview', () => {
      const realMessage: RoomMessage = {
        type: 'groupchat',
        id: 'real-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: ROOM,
        from: `${ROOM}/alice`,
        nick: 'alice',
        body: 'a real message',
        timestamp: new Date('2026-06-14T10:00:00.000Z'),
        isOutgoing: false,
      }
      roomStore.getState().addRoom(createRoom(ROOM, { joined: true
}), [realMessage])

      // An encrypted reaction replayed from MAM before the key was available is
      // stored as an empty-body message. It is NEWER than the real message, so a
      // timestamp-only gate would wrongly promote it to a blank sidebar preview.
      const bodilessReaction: RoomMessage = {
        type: 'groupchat',
        id: 'react-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: ROOM,
        from: `${ROOM}/bob`,
        nick: 'bob',
        body: '',
        timestamp: new Date('2026-06-14T11:00:00.000Z'),
        isOutgoing: false,
      }

      roomStore.getState().updateLastMessagePreview(ROOM, bodilessReaction)

      // The real message stays the preview; the bodiless reaction is rejected.
      expect(roomStore.getState().roomMeta.get(ROOM)?.lastMessage?.body).toBe('a real message')
      expect(roomStore.getState().roomMeta.get(ROOM)?.lastMessage?.id).toBe('real-1')
    })

    it('heals a stuck bodiless placeholder when a real (even older) message arrives', () => {
      roomStore.getState().addRoom(createRoom(ROOM, { joined: true }))
      // Seed a stuck, non-previewable placeholder as the current preview.
      const bodilessPlaceholder: RoomMessage = {
        type: 'groupchat',
        id: 'stuck-1',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: ROOM,
        from: `${ROOM}/bob`,
        nick: 'bob',
        body: '',
        timestamp: new Date('2026-06-14T12:00:00.000Z'),
        isOutgoing: false,
      }
      roomStore.setState((state) => {
        const meta = state.roomMeta.get(ROOM)!
        const roomMeta = new Map(state.roomMeta)
        roomMeta.set(ROOM, { ...meta, lastMessage: bodilessPlaceholder })
        return { roomMeta }
      })

      // A real message OLDER than the stuck placeholder must still replace it.
      const realMessage: RoomMessage = {
        type: 'groupchat',
        id: 'real-2',
        stanzaId: undefined, originId: undefined, occupantId: undefined,
        roomJid: ROOM,
        from: `${ROOM}/alice`,
        nick: 'alice',
        body: 'real content',
        timestamp: new Date('2026-06-14T11:00:00.000Z'),
        isOutgoing: false,
      }

      roomStore.getState().updateLastMessagePreview(ROOM, realMessage)

      expect(roomStore.getState().roomMeta.get(ROOM)?.lastMessage?.body).toBe('real content')
    })
  })
})

describe('setActiveRoom new-message marker — delayed history unified with chats', () => {
  // The marker (firstNewMessageRow) drives scroll position on room open. Rooms now
  // treat delayed (MUC <history> replay or MAM-fetched archive) messages the same
  // way chats treat offline-delivered messages: as new relative to the read
  // pointer. roomStore calls onActivate WITH treatDelayedAsNew (parity with
  // chatStore). A fresh join (no prior read state) still derives no marker —
  // that's guarded by the fresh-entity path, not by treatDelayedAsNew.
  const ROOM = 'room@conference.example.com'

  beforeEach(() => {
    _resetStorageScopeForTesting()
    // Room read state is durable (#1081): wiping roomMeta below is not enough,
    // or the next addRoom restores the PREVIOUS test's pointer from storage —
    // every test in this suite reuses the same ROOM jid, so the fresh-join case
    // would silently run with the read position the case above it left behind.
    _resetRoomReadStateForTesting()
    roomStore.setState({
      rooms: new Map(),
      roomEntities: new Map(),
      roomMeta: new Map(),
      roomRuntime: new Map(), messages: new Map(), windowAtLiveEdge: new Map(),
      activeRoomJid: null,
      drafts: new Map(),
      mamQueryStates: new Map(),
      roomGaps: new Map(),
      roomCoverage: new Map(),
      firstNewMessageMarkers: new Map(),
    })
    vi.clearAllMocks()
    // clearAllMocks does NOT reset implementations: a test that mocks a
    // rejecting/false-resolving roomSaveMessages would leak it into every
    // later test. Re-assert the factory default here so ordering can't matter.
    vi.mocked(messageCache.saveMessages).mockResolvedValue(true)
    // A failed save poisons the per-room chain by design — drop it between tests.
    _resetRoomArchiveSavesForTesting()
    // The transient overlay is a module-level Map outside any store — several
    // fixtures below reuse the same room jid + message id across `it()`
    // blocks, which would otherwise resolve to an already-noted entry.
    _clearAllTransientForTesting()
    // Viewport evidence is ALSO a module-level Map outside any store —
    // same leakage risk across `it()` blocks reusing the same room jid.
    _clearAllViewportEvidenceForTesting()
  })

  function delayedMsg(id: string, nick: string, ts: string): RoomMessage {
    return {
      type: 'groupchat',
      id,
      stanzaId: undefined, originId: undefined, occupantId: undefined,
      roomJid: ROOM,
      from: `${ROOM}/${nick}`,
      nick,
      body: id,
      timestamp: new Date(ts),
      isOutgoing: false,
      isDelayed: true,
    }
  }

  function activateWith(messages: RoomMessage[], seenMessageId: string, unreadCount: number) {
    roomStore.getState().addRoom(createRoom(ROOM, { joined: true, unreadCount
}), messages)
    const seenMsg = messages.find((m) => m.id === seenMessageId)!
    roomStore.setState((s) => {
      const meta = new Map(s.roomMeta)
      const existing = meta.get(ROOM)!
      meta.set(ROOM, {
        ...existing,
        // KEYED, as every pointer `makeReadPointer` writes is — the divider is
        // derived by cache POSITION now, and a keyless pointer cannot certify
        // its own (it would land the divider on the seen message itself).
        readPointer: makeReadPointer(seenMsg, 'room'),
      })
      return { roomMeta: meta }
    })
    roomStore.getState().setActiveRoom(ROOM)
    return roomStore.getState().firstNewMessageMarkers.get(ROOM)?.id
  }

  /**
   * The read message, timestamped EXPLICITLY and before the history below.
   * `createMessage`'s default `new Date()` would make the "already read" message
   * the NEWEST in the fixture while sitting first in the array — an ordering the
   * resident array never has in production (`messageArrayUtils` uses the
   * same `compareExact` tie-break, so index order and cache order agree).
   */
  const seenMsg = (): RoomMessage =>
    createMessage('seen', ROOM, 'alice', 'seen message', false, new Date('2025-01-15T09:00:00Z'))

  it('places the divider on delayed history after lastSeen (unified with chats)', () => {
    // Rooms treat delayed (MAM/history-replay) messages exactly as chats do:
    // `isDelayed` plays no part at all, only the position relative to the
    // read boundary.
    const marker = activateWith(
      [
        seenMsg(),
        delayedMsg('h-1', 'bob', '2025-01-15T10:00:00Z'),
        delayedMsg('h-2', 'carol', '2025-01-15T10:30:00Z'),
      ],
      'seen',
      2
    )
    expect(marker).toBe('h-1')
  })

  it('fresh join (no read state) derives no marker from delayed history', () => {
    // Same setup WITHOUT seeding a readPointer or unreadCount. `addRoom` stamps
    // the join watermark at "now", and the replayed history predates it, so
    // nothing sits after the boundary — that watermark, not `isDelayed`, is
    // what keeps a fresh join marker-free.
    roomStore.getState().addRoom(createRoom(ROOM, {
      joined: true,
    }), [
      delayedMsg('h-1', 'bob', '2025-01-15T10:00:00Z'),
      delayedMsg('h-2', 'carol', '2025-01-15T10:30:00Z'),
    ])
    roomStore.getState().setActiveRoom(ROOM)
    const marker = roomStore.getState().firstNewMessageMarkers.get(ROOM)
    expect(marker).toBeUndefined()
  })

  it('still sets the marker on a genuinely new live (non-delayed) message', () => {
    const marker = activateWith(
      [
        seenMsg(),
        // isDelayed defaults to false; timestamped explicitly so the array is
        // in cache order (see seenMsg above).
        createMessage('live', ROOM, 'bob', 'live message', false, new Date('2025-01-15T10:00:00Z')),
      ],
      'seen',
      1
    )
    expect(marker).toBe('live')
  })
})

describe('acknowledged non-anonymous rooms', () => {
  const ROOM = 'irc_%23chan@irc.example.com'

  beforeEach(() => {
    _resetStorageScopeForTesting()
    localStorageMock.clear()
    roomStore.setState({ acknowledgedNonAnonymousRooms: new Set() })
    vi.clearAllMocks()
  })

  it('reports a room as not acknowledged by default', () => {
    expect(roomStore.getState().isNonAnonymousRoomAcknowledged(ROOM)).toBe(false)
  })

  it('marks a room acknowledged and reports it', () => {
    roomStore.getState().acknowledgeNonAnonymousRoom(ROOM)
    expect(roomStore.getState().isNonAnonymousRoomAcknowledged(ROOM)).toBe(true)
  })

  it('does not affect other rooms', () => {
    roomStore.getState().acknowledgeNonAnonymousRoom(ROOM)
    expect(roomStore.getState().isNonAnonymousRoomAcknowledged('other@conference.example.com')).toBe(false)
  })

  it('persists the acknowledgement under the scoped storage key', () => {
    setStorageScopeJid('alice@example.com')
    try {
      roomStore.getState().acknowledgeNonAnonymousRoom(ROOM)
      expect(localStorageMock._store['fluux-room-nonanon-ack:alice@example.com']).toBeDefined()
      expect(localStorageMock._store['fluux-room-nonanon-ack']).toBeUndefined()
    } finally {
      _resetStorageScopeForTesting()
    }
  })
})

// XEP-0424 twin of the chatStore "pending retractions" suite: a retraction
// landing on a room whose messages are not resident is replayed, not dropped.
describe('roomStore pending retractions', () => {
  const roomJid = 'retract@conference.example.com'

  beforeEach(() => {
    _resetStorageScopeForTesting()
    localStorageMock.clear()
    _clearRetractedIdentitiesForTesting()
    roomStore.setState({
      rooms: new Map(),
      roomEntities: new Map(),
      roomMeta: new Map(),
      roomRuntime: new Map(), messages: new Map(), windowAtLiveEdge: new Map(),
      activeRoomJid: null,
      pendingRetractions: new Map(),
    })
    vi.clearAllMocks()
    roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
  })

  // A record is replayed onto the TARGET it outran. A target that reaches the
  // window after the record does so through a re-delivery channel (a MAM page,
  // discussion history, a cache load), never as a fresh live stanza — a room
  // delivers a message before any retraction of it — so these fixtures carry the
  // delay stamp such a channel carries, or a receipt instant before the record.
  const RECEIVED_EARLIER = new Date(Date.now() - 60_000)

  function occupantMessage(id: string, timestamp: Date = RECEIVED_EARLIER): RoomMessage {
    return { ...createMessage(id, roomJid, 'edaveine', 'to retract', false, timestamp), occupantId: 'occ-1' }
  }

  function redelivered(message: RoomMessage): RoomMessage {
    return { ...message, isDelayed: true, timestamp: new Date(Date.now() + 1_000) }
  }

  const archived = (message: RoomMessage): RoomMessage => ({ ...message, stanzaId: 'archive-1' })
  const whispered = (message: RoomMessage): RoomMessage => ({ ...message, isPrivate: true, whisperWith: 'edaveine' })

  it('tombstones the target when it arrives after the retraction', async () => {
    roomStore.getState().recordPendingRetraction(roomJid, 'archive-1', `${roomJid}/edaveine`, 'occ-1')

    await roomStore.getState().addMessage(roomJid, redelivered(archived(occupantMessage('m1'))))

    expect(roomWindow(roomJid)[0]).toMatchObject({
      id: 'm1',
      isRetracted: true,
    })
    expect(roomStore.getState().pendingRetractions.get(roomJid)).toMatchObject([{ targetId: 'archive-1' }])
  })

  // Below the archive ID, a message not in the window may answer the record too.
  it('leaves a target named by client ID when it arrives after the retraction, and keeps the record', async () => {
    roomStore.getState().recordPendingRetraction(roomJid, 'm1', `${roomJid}/edaveine`, 'occ-1')

    await roomStore.getState().addMessage(roomJid, redelivered(archived(occupantMessage('m1'))))

    expect(roomWindow(roomJid)[0].isRetracted).toBeUndefined()
    expect(roomStore.getState().pendingRetractions.get(roomJid)).toMatchObject([{ targetId: 'm1' }])
  })

  it('matches the author by occupant-id, not by nick', async () => {
    // Same nick, different occupant: a nick can be reassigned after its owner leaves.
    roomStore.getState().recordPendingRetraction(roomJid, 'archive-1', `${roomJid}/edaveine`, 'occ-other')

    await roomStore.getState().addMessage(roomJid, redelivered(archived(occupantMessage('m1'))))

    expect(roomWindow(roomJid)[0].isRetracted).toBeUndefined()
  })

  it('falls back to the full room JID when neither side has an occupant-id', async () => {
    roomStore.getState().recordPendingRetraction(roomJid, 'archive-1', `${roomJid}/edaveine`)

    await roomStore.getState().addMessage(roomJid, redelivered(archived(createMessage('m1', roomJid, 'edaveine', 'to retract'))))

    expect(roomWindow(roomJid)[0]).toMatchObject({ isRetracted: true })
  })

  // The delivery-channel clause (docs/MESSAGE_IDENTIFIERS.md §3): a record naming
  // a bare client id cannot be about a first delivery received after it. That is
  // the message a newcomer to the nick sends with a re-issued id; the record
  // keeps waiting for the re-delivery it is really about.
  it('leaves a first delivery received after the record alone, and keeps the record', () => {
    roomStore.getState().recordPendingRetraction(roomJid, 'm1', `${roomJid}/edaveine`)

    const later = new Date(Date.now() + 1_000)
    roomStore.getState().addMessage(roomJid, { ...createMessage('m1', roomJid, 'edaveine', 'the newcomer wrote this', false, later), receivedAt: later })

    expect(roomWindow(roomJid)[0]).toMatchObject({ body: 'the newcomer wrote this' })
    expect(roomWindow(roomJid)[0].isRetracted).toBeUndefined()
    expect(roomStore.getState().pendingRetractions.get(roomJid) ?? []).toHaveLength(1)
  })

  it('still applies a record naming the archive id to a later first delivery', () => {
    roomStore.getState().recordPendingRetraction(roomJid, 'archive-1', `${roomJid}/edaveine`)

    const later = new Date(Date.now() + 1_000)
    roomStore.getState().addMessage(roomJid, { ...createMessage('m1', roomJid, 'edaveine', 'to retract', false, later), receivedAt: later, stanzaId: 'archive-1' })

    expect(roomWindow(roomJid)[0]).toMatchObject({ isRetracted: true })
  })

  // A copy is judged as the message it re-delivers: Bob's history copy attaches
  // to Bob's resident row and takes its receipt instant, so a nick-level record
  // older than that row does not tombstone the copy — or, through the archive-id
  // backfill, Bob's row.
  it('judges a re-delivery by the row it attaches to, not by its own channel', async () => {
    roomStore.setState({ activeRoomJid: roomJid })
    const departed = { ...createMessage('m1', roomJid, 'edaveine', '', false, new Date(1_000)), receivedAt: new Date(1_000), isRetracted: true, retractedAt: new Date(1_500) }
    const newcomer = { ...createMessage('m1', roomJid, 'edaveine', 'the newcomer wrote this', false, new Date(2_000)), receivedAt: new Date(2_000) }
    roomStore.setState((state) => ({ messages: new Map(state.messages).set(roomJid, [departed, newcomer]) }))
    roomStore.getState().recordPendingRetraction(roomJid, 'm1', `${roomJid}/edaveine`)
    expect(roomWindow(roomJid).map((m) => m.isRetracted ?? false)).toEqual([true, false])

    await roomStore.getState().addMessage(roomJid, { ...newcomer, isDelayed: true, stanzaId: 'archive-b', timestamp: new Date(2_050), receivedAt: new Date(3_000) })

    expect(roomWindow(roomJid).map((m) => [m.body, m.isRetracted ?? false, m.stanzaId])).toEqual([
      ['', true, undefined],
      ['the newcomer wrote this', false, 'archive-b'],
    ])
  })

  // The residual the clause leaves open, pinned so it cannot change unnoticed: a
  // retraction naming a reused client id resolves to the EARLIEST resident row.
  // Right for a replayed retraction of the older message, wrong for the
  // newcomer's own retraction — nothing in a room offering neither occupant ids
  // nor archive ids can tell the two references apart.
  it('resolves a bare client-id retraction to the earliest same-id row', () => {
    roomStore.setState({ activeRoomJid: roomJid })
    const departed = { ...createMessage('m1', roomJid, 'edaveine', '', false, new Date(1_000)), receivedAt: new Date(1_000), isRetracted: true, retractedAt: new Date(1_500) }
    const newcomer = { ...createMessage('m1', roomJid, 'edaveine', 'the newcomer wrote this', false, new Date(2_000)), receivedAt: new Date(2_000) }
    roomStore.getState().addMessage(roomJid, departed)
    roomStore.getState().addMessage(roomJid, newcomer)
    expect(roomWindow(roomJid)).toHaveLength(2)

    roomStore.getState().updateMessage(roomJid, 'm1', { isRetracted: true, retractedAt: new Date(3_000) })

    expect(roomWindow(roomJid).map((m) => [m.body, m.isRetracted ?? false])).toEqual([
      ['', true],
      ['the newcomer wrote this', false],
    ])
  })

  it.each([['a whisper', true], ['a room message', false]] as const)('applies a retraction by client ID to %s resident alone, once the saved history shows no other, only when it came as a whisper', async (_case, privately) => {
    roomStore.setState({ activeRoomJid: roomJid })
    const message = occupantMessage('m1')
    roomStore.getState().addMessage(roomJid, privately ? whispered(message) : message)
    const lookup = vi.spyOn(messageCache, 'getRoomReferenceCandidates')

    roomStore.getState().recordPendingRetraction(roomJid, 'm1', `${roomJid}/edaveine`, 'occ-1', undefined, undefined, privately)

    await vi.waitFor(() => expect(lookup).toHaveBeenCalled())
    await lookup.mock.results[0].value
    await flushRetractionStorage()
    expect(roomWindow(roomJid)[0].isRetracted ?? false).toBe(privately)
    expect(roomStore.getState().pendingRetractions.get(roomJid) ?? []).toHaveLength(privately ? 0 : 1)
  })

  it('applies a resident target named by its archive ID at once', () => {
    roomStore.setState({ activeRoomJid: roomJid })
    roomStore.getState().addMessage(roomJid, archived(occupantMessage('m1')))

    roomStore.getState().recordPendingRetraction(roomJid, 'archive-1', `${roomJid}/edaveine`, 'occ-1')

    expect(roomWindow(roomJid)[0]).toMatchObject({ isRetracted: true })
    expect(roomStore.getState().pendingRetractions.get(roomJid) ?? []).toHaveLength(0)
  })

  // A room retraction is applied only at an archive ID, so the occupant check below it is a whisper's.
  it('retracts the authorized occupant\'s whisper when resident client ids collide', async () => {
    roomStore.setState({ activeRoomJid: roomJid })
    const departed = { ...whispered(occupantMessage('m1', new Date(1_000))), occupantId: 'occ-departed', body: 'departed' }
    const newcomer = {
      ...whispered(occupantMessage('m1', new Date(2_000))),
      occupantId: 'occ-newcomer',
      body: 'newcomer',
    }
    roomStore.setState({ messages: new Map([[roomJid, [departed, newcomer]]]) })

    roomStore.getState().recordPendingRetraction(
      roomJid,
      'm1',
      `${roomJid}/edaveine`,
      'occ-newcomer',
      undefined,
      undefined,
      true,
    )

    await vi.waitFor(() => expect(roomWindow(roomJid)).toEqual([
      expect.objectContaining({ occupantId: 'occ-departed', body: 'departed' }),
      expect.objectContaining({ occupantId: 'occ-newcomer', body: 'newcomer', isRetracted: true }),
    ]))
  })

  it('replays the record when the room hydrates from the cache', async () => {
    roomStore.getState().recordPendingRetraction(roomJid, 'archive-1', `${roomJid}/edaveine`, 'occ-1')
    vi.mocked(messageCache.getMessages).mockResolvedValue([archived(occupantMessage('m1'))])

    await roomStore.getState().loadMessagesFromCache(roomJid)

    expect(roomWindow(roomJid)[0]).toMatchObject({ isRetracted: true })
    expect(roomStore.getState().pendingRetractions.get(roomJid)).toMatchObject([{ targetId: 'archive-1' }])
    await flushRetractionStorage()
    expect(messageCache.updateMessageWithResult).toHaveBeenCalledWith(
      'room',
      roomJid,
      'm1',
      expect.objectContaining({ isRetracted: true }),
      expect.any(String),
      // The account scope captured before the first await; none is set here.
      null,
      expect.objectContaining({ id: 'm1' }),
      // As above: no durable copy resolved, so no cacheKey is claimed.
      undefined
    )
  })

  it('replays the record when the target arrives in a MAM page', () => {
    roomStore.setState({ activeRoomJid: roomJid })
    roomStore.getState().recordPendingRetraction(roomJid, 'archive-1', `${roomJid}/edaveine`, 'occ-1')

    roomStore.getState().mergeRoomMAMMessages(roomJid, [archived(occupantMessage('m1'))], {}, true, 'backward')

    expect(roomWindow(roomJid)[0]).toMatchObject({
      id: 'm1',
      isRetracted: true,
    })
    expect(roomStore.getState().pendingRetractions.get(roomJid)).toMatchObject([{ targetId: 'archive-1' }])
    // The tombstone rides the archive write instead of racing it.
    expect(messageCache.saveMessages).toHaveBeenCalledWith('room', [
      expect.objectContaining({ id: 'm1', isRetracted: true }),
    ])
  })

  it('survives a reload through scoped localStorage', () => {
    setStorageScopeJid('alice@example.com')
    try {
      roomStore.getState().recordPendingRetraction(roomJid, 'm1', `${roomJid}/edaveine`, 'occ-1')
      expect(localStorageMock._store['fluux-room-pending-retractions:alice@example.com']).toBeDefined()
    } finally {
      _resetStorageScopeForTesting()
    }
  })
})

// Regression tests for chat/room parity drifts: each of these behaviors already
// exists in chatStore and had silently diverged in roomStore (or vice versa).
describe('roomStore parity drift regressions', () => {
  const roomJid = 'drift@conference.example.com'

  beforeEach(() => {
    _resetStorageScopeForTesting()
    localStorageMock.clear()
    roomStore.setState({
      rooms: new Map(),
      roomEntities: new Map(),
      roomMeta: new Map(),
      roomRuntime: new Map(), messages: new Map(), windowAtLiveEdge: new Map(),
      activeRoomJid: null,
      firstNewMessageMarkers: new Map(),
      mamQueryStates: new Map(),
      roomGaps: new Map(),
    })
    roomStore.getState().addRoom(createRoom(roomJid, { joined: true }))
  })

  afterEach(() => {
    setResidentWindowSize(5000)
  })

  function messageAt(id: string, nick: string, body: string, iso: string): RoomMessage {
    return {
      type: 'groupchat',
      id,
      stanzaId: undefined, originId: undefined, occupantId: undefined,
      roomJid,
      from: `${roomJid}/${nick}`,
      nick,
      body,
      timestamp: new Date(iso),
      isOutgoing: false,
    }
  }

  describe('addMessage archive-id backfill (parity with chatStore)', () => {
    it('backfills the server stanzaId from a dropped duplicate echo', () => {
      const original: RoomMessage = {
        ...messageAt('orig-1', 'testuser', 'hello', '2024-01-15T10:00:00Z'),
        isOutgoing: true,
        originId: 'origin-abc',
      }
      roomStore.getState().addMessage(roomJid, original)
      vi.mocked(messageCache.updateMessage).mockClear()

      // The MAM/archive copy of the same message arrives with the server archive id.
      const archived: RoomMessage = { ...original, stanzaId: 'archive-123' }
      roomStore.getState().addMessage(roomJid, archived)

      const messages = roomWindow(roomJid) || []
      expect(messages).toHaveLength(1)
      expect(messages[0].stanzaId).toBe('archive-123')
      // The runtime mirror must receive the same patched array.
      expect(roomStore.getState().messages.get(roomJid)?.[0]?.stanzaId).toBe('archive-123')
      // The backfill must also persist so the cursor survives a reload.
      expect(messageCache.updateMessage).toHaveBeenCalledWith(
        'room',
        roomJid,
        'orig-1',
        expect.objectContaining({ stanzaId: 'archive-123' }),
        `${roomJid}/testuser`,
        undefined,
        expect.objectContaining({ id: 'orig-1', stanzaId: 'archive-123' }),
      )
    })
  })

  describe('backward MAM merge preview guard (parity with chatStore)', () => {
    it('does not regress the sidebar preview when keep-oldest evicts the newest tail', () => {
      setResidentWindowSize(2)
      roomStore.setState({ activeRoomJid: roomJid })

      const newest = messageAt('new-1', 'alice', 'newest', '2024-01-15T12:00:00Z')
      roomStore.getState().addMessage(roomJid, newest)
      expect(roomStore.getState().rooms.get(roomJid)?.lastMessage?.id).toBe('new-1')

      // Scroll-up merge: two older messages + window of 2 → keep-oldest evicts 'new-1'.
      const older = [
        messageAt('old-1', 'bob', 'old 1', '2024-01-15T10:00:00Z'),
        messageAt('old-2', 'bob', 'old 2', '2024-01-15T10:30:00Z'),
      ]
      roomStore.getState().mergeRoomMAMMessages(roomJid, older, { first: 'cursor-1' }, false, 'backward')

      // The resident window slid, but the sidebar preview must stay on the newest message.
      expect(roomWindow(roomJid).map((m) => m.id)).toEqual(['old-1', 'old-2'])
      expect(roomStore.getState().rooms.get(roomJid)?.lastMessage?.id).toBe('new-1')
      expect(roomStore.getState().roomMeta.get(roomJid)?.lastMessage?.id).toBe('new-1')
    })

    it('still heals a preview stuck on an encrypted fallback (isResolvedSamePreview)', () => {
      // A non-resident room whose preview holds the undecrypted fallback: the
      // resolved copy arriving via MAM has the SAME id and timestamp, so the
      // newer-only guard alone would refuse it — the heal path must let it through.
      const encrypted: RoomMessage = {
        ...messageAt('enc-1', 'alice', '[OpenPGP-encrypted message]', '2024-01-15T12:00:00Z'),
        encryptedPayload: '<openpgp xmlns="urn:xmpp:openpgp:0">…</openpgp>',
      }
      roomStore.setState((state) => {
        const rooms = new Map(state.rooms)
        const room = rooms.get(roomJid)!
        rooms.set(roomJid, { ...room, lastMessage: encrypted })
        const roomMeta = new Map(state.roomMeta)
        roomMeta.set(roomJid, { ...roomMeta.get(roomJid)!, lastMessage: encrypted })
        return { rooms, roomMeta }
      })

      const resolved: RoomMessage = { ...encrypted, body: 'decrypted at last', encryptedPayload: undefined }
      roomStore.getState().mergeRoomMAMMessages(roomJid, [resolved], {}, true, 'forward')

      expect(roomStore.getState().rooms.get(roomJid)?.lastMessage?.body).toBe('decrypted at last')
      expect(roomStore.getState().roomMeta.get(roomJid)?.lastMessage?.body).toBe('decrypted at last')
    })

    it('deep-history around-load does not regress the sidebar preview (parity with chatStore)', async () => {
      // A room whose resident array was evicted (non-active) but whose preview
      // tracks the newest message — the state a scroll-position restore finds.
      const newest = messageAt('new-1', 'alice', 'newest', '2024-01-15T12:00:00Z')
      roomStore.setState((state) => {
        const rooms = new Map(state.rooms)
        rooms.set(roomJid, { ...rooms.get(roomJid)!, lastMessage: newest })
        const roomMeta = new Map(state.roomMeta)
        roomMeta.set(roomJid, { ...roomMeta.get(roomJid)!, lastMessage: newest })
        return { rooms, roomMeta }
      })

      // Scroll-position restore loads an OLD slice around an anchor.
      const oldSlice = [
        messageAt('old-1', 'bob', 'deep 1', '2024-01-15T09:00:00Z'),
        messageAt('old-2', 'bob', 'deep 2', '2024-01-15T09:30:00Z'),
      ]
      vi.mocked(messageCache.getMessagesAround).mockResolvedValueOnce(oldSlice)
      await roomStore.getState().loadMessagesAroundFromCache(roomJid, { id: 'old-1' })

      // The old slice must not replace the newest preview.
      expect(roomStore.getState().rooms.get(roomJid)?.lastMessage?.id).toBe('new-1')
      expect(roomStore.getState().roomMeta.get(roomJid)?.lastMessage?.id).toBe('new-1')
    })

    it('updateRoom routes lastMessage to roomMeta (was dropped by the hard-coded field list)', () => {
      const preview = messageAt('prev-1', 'alice', 'preview', '2024-01-15T10:00:00Z')

      roomStore.getState().updateRoom(roomJid, { lastMessage: preview })

      expect(roomStore.getState().rooms.get(roomJid)?.lastMessage?.id).toBe('prev-1')
      expect(roomStore.getState().roomMeta.get(roomJid)?.lastMessage?.id).toBe('prev-1')
    })

    it('updateRoom preserves untouched meta fields (full rebuild wiped lastMessage/lastSeen)', () => {
      const preview = messageAt('prev-1', 'alice', 'preview', '2024-01-15T10:00:00Z')
      roomStore.setState((state) => {
        const roomMeta = new Map(state.roomMeta)
        roomMeta.set(roomJid, {
          ...roomMeta.get(roomJid)!,
          lastMessage: preview,
          readPointer: { order: { role: 'floor', timestamp: new Date('2024-01-15T09:00:00Z').getTime() }, identity: { state: 'local', messageId: 'seen-1' } },
        })
        return { roomMeta }
      })

      roomStore.getState().updateRoom(roomJid, { unreadCount: 5 })

      const meta = roomStore.getState().roomMeta.get(roomJid)
      expect(meta?.unreadCount).toBe(5)
      expect(meta?.lastMessage?.id).toBe('prev-1')
      expect(meta?.readPointer?.identity.messageId).toBe('seen-1')
    })

    it('updateRoom never recenters the window: windowAtLiveEdge survives a runtime update', () => {
      roomStore.setState((state) => {
        return { windowAtLiveEdge: new Map(state.windowAtLiveEdge).set(roomJid, false) }
      })

      roomStore.getState().updateRoom(roomJid, { occupants: new Map() })

      expect(roomStore.getState().windowAtLiveEdge.get(roomJid)).toBe(false)
    })

    it('MAM merge backfills the archive stanzaId onto resident messages (parity with chatStore)', () => {
      roomStore.setState({ activeRoomJid: roomJid })
      const own: RoomMessage = {
        ...messageAt('own-1', 'testuser', 'mine', '2024-01-15T10:00:00Z'),
        isOutgoing: true,
        originId: 'origin-merge',
      }
      roomStore.getState().addMessage(roomJid, own)
      vi.mocked(messageCache.updateMessage).mockClear()

      // The archive copy of the same message arrives via MAM with the server id.
      const archived: RoomMessage = { ...own, stanzaId: 'arch-merge' }
      roomStore.getState().mergeRoomMAMMessages(roomJid, [archived], {}, true, 'forward')

      const messages = roomWindow(roomJid) || []
      expect(messages).toHaveLength(1)
      expect(messages[0].stanzaId).toBe('arch-merge')
      expect(roomStore.getState().messages.get(roomJid)?.[0]?.stanzaId).toBe('arch-merge')
      // The backfill rides the merge's DURABLE archive write, not a
      // fire-and-forget update: a coverage bottom may name this row, so its
      // write has to be the one the gap/coverage commit gates on.
      // roomSaveMessages upserts by identity, so the row stays findable by the
      // archive id it just gained.
      expect(messageCache.saveMessages).toHaveBeenCalledWith(
        'room',
        expect.arrayContaining([
          expect.objectContaining({ id: 'own-1', stanzaId: 'arch-merge' }),
        ])
      )
    })
  })
})
