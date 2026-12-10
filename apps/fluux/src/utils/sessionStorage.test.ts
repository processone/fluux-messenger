/**
 * @vitest-environment jsdom
 *
 * Note: room read state (previously `saveRooms`/`getSavedRooms`) is no longer
 * persisted here — it is durable via the SDK's readStateStorage instead.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  saveSession,
  getSession,
  clearSession,
  saveViewState,
  getSavedViewState,
  type ViewStateData,
} from './sessionStorage'
import { connectionStore } from '@fluux/sdk'

const TEST_JID = 'user@example.com'
const OTHER_JID = 'other@example.com'
const TEST_SERVER = 'wss://example.com/ws'
const ACTIVE_SESSION_JID_KEY = 'xmpp-active-session-jid'
const SESSION_KEY = 'xmpp-session'
const VIEW_STATE_KEY = 'xmpp-view-state'
// Written by earlier versions: a wipe must still remove what an upgraded tab holds.
const RETIRED_KEYS = ['xmpp-roster', 'xmpp-server-info', 'xmpp-profile', 'xmpp-own-resources']

function scopedKey(baseKey: string, jid: string = TEST_JID): string {
  return `${baseKey}:${jid}`
}

// Mock sessionStorage
const mockStorage: Record<string, string> = {}
const mockSessionStorage = {
  get length() {
    return Object.keys(mockStorage).length
  },
  key: vi.fn((index: number) => Object.keys(mockStorage)[index] ?? null),
  getItem: vi.fn((key: string) => mockStorage[key] || null),
  setItem: vi.fn((key: string, value: string) => {
    mockStorage[key] = value
  }),
  removeItem: vi.fn((key: string) => {
    delete mockStorage[key]
  }),
  clear: vi.fn(() => {
    Object.keys(mockStorage).forEach((key) => delete mockStorage[key])
  }),
}

Object.defineProperty(global, 'sessionStorage', {
  value: mockSessionStorage,
  writable: true,
})

describe('sessionStorage', () => {
  beforeEach(() => {
    // Clear mock storage before each test
    Object.keys(mockStorage).forEach((key) => delete mockStorage[key])
    mockStorage[ACTIVE_SESSION_JID_KEY] = TEST_JID
    vi.clearAllMocks()
  })

  describe('Session credentials', () => {
    it('should save and retrieve session credentials', () => {
      saveSession(TEST_JID, 'password123', TEST_SERVER)

      const session = getSession()
      expect(session).toEqual({
        jid: TEST_JID,
        password: 'password123',
        server: TEST_SERVER,
      })
      expect(mockStorage[ACTIVE_SESSION_JID_KEY]).toBe(TEST_JID)
      expect(mockStorage[scopedKey(SESSION_KEY)]).toBeDefined()
      expect(mockStorage[SESSION_KEY]).toBeUndefined()
    })

    // Note: SM state tests removed - SM state is now managed by SDK's storage adapter

    it('should return null when no session exists', () => {
      expect(getSession()).toBeNull()
    })
  })

  describe('account scope contract', () => {
    it('uses a bare JID for the key while preserving the stored session payload', () => {
      const jid = `${TEST_JID}/desktop`
      saveSession(jid, 'password', TEST_SERVER)
      expect(mockStorage[scopedKey(SESSION_KEY)]).toBe(JSON.stringify({ jid, password: 'password', server: TEST_SERVER }))
      expect(getSession(`${TEST_JID}/mobile`)).toEqual({ jid, password: 'password', server: TEST_SERVER })
      expect(mockStorage[ACTIVE_SESSION_JID_KEY]).toBe(TEST_JID)
    })

    it('prefers an explicit account, then the connected account, then the active tab account', () => {
      saveSession(TEST_JID, 'first', TEST_SERVER)
      saveSession(OTHER_JID, 'second', TEST_SERVER)
      const state = connectionStore.getState()
      const current = vi.spyOn(connectionStore, 'getState').mockReturnValue({ ...state, jid: `${TEST_JID}/desktop` })
      try {
        expect(getSession()?.password).toBe('first')
        expect(getSession(OTHER_JID)?.password).toBe('second')
        current.mockReturnValue({ ...state, jid: null })
        expect(getSession()?.password).toBe('second')
      } finally {
        current.mockRestore()
      }
    })

    it('reads legacy credentials only when no account scope is known', () => {
      const legacy = { jid: TEST_JID, password: 'legacy', server: TEST_SERVER }
      mockStorage[SESSION_KEY] = JSON.stringify(legacy)
      expect(getSession()).toBeNull()
      delete mockStorage[ACTIVE_SESSION_JID_KEY]
      expect(getSession(OTHER_JID)).toBeNull()
      expect(getSession()).toEqual(legacy)
      expect(mockStorage[ACTIVE_SESSION_JID_KEY]).toBe(TEST_JID)
    })

    it('clears the active account and legacy keys while preserving other accounts and unrelated state', () => {
      const keys = [SESSION_KEY, VIEW_STATE_KEY, ...RETIRED_KEYS]
      for (const key of keys) {
        mockStorage[key] = 'legacy'
        mockStorage[scopedKey(key)] = 'current'
        mockStorage[scopedKey(key, OTHER_JID)] = 'other'
      }
      mockStorage['unrelated-preference'] = 'keep'

      clearSession()

      for (const key of keys) {
        expect(mockStorage[key]).toBeUndefined()
        expect(mockStorage[scopedKey(key)]).toBeUndefined()
        expect(mockStorage[scopedKey(key, OTHER_JID)]).toBe('other')
      }
      expect(mockStorage['unrelated-preference']).toBe('keep')
      expect(mockStorage[ACTIVE_SESSION_JID_KEY]).toBeUndefined()
    })

    it('returns null for corrupt scoped credentials without changing the active account', () => {
      mockStorage[scopedKey(SESSION_KEY, OTHER_JID)] = '{ invalid'
      expect(getSession(OTHER_JID)).toBeNull()
      expect(mockStorage[ACTIVE_SESSION_JID_KEY]).toBe(TEST_JID)
    })
  })

  describe('clearSession', () => {
    it('should remove all session-related keys', () => {
      // Set up all keys
      saveSession(TEST_JID, 'password', TEST_SERVER)
      saveViewState({
        sidebarView: 'messages',
        activeConversationId: null,
        activeRoomJid: null,
        selectedContactJid: null,
      }, TEST_JID)
      for (const key of RETIRED_KEYS) mockStorage[scopedKey(key)] = 'old'

      clearSession()

      for (const key of RETIRED_KEYS) expect(mockStorage[scopedKey(key)]).toBeUndefined()
      expect(getSession()).toBeNull()
      expect(getSavedViewState(TEST_JID)).toBeNull()
      expect(mockStorage[ACTIVE_SESSION_JID_KEY]).toBeUndefined()
      // Note: Presence is now managed by XState machine with key 'fluux:presence-machine'
    })

    it('should clear scoped data for all accounts', () => {
      saveSession(TEST_JID, 'password', TEST_SERVER)
      saveViewState({
        sidebarView: 'messages',
        activeConversationId: null,
        activeRoomJid: null,
        selectedContactJid: null,
      }, TEST_JID)

      saveSession(OTHER_JID, 'password', 'wss://other.example/ws')
      saveViewState({
        sidebarView: 'rooms',
        activeConversationId: null,
        activeRoomJid: 'room@conference.other.example',
        selectedContactJid: null,
      }, OTHER_JID)
      for (const key of RETIRED_KEYS) mockStorage[scopedKey(key, OTHER_JID)] = 'old'

      clearSession({ allAccounts: true })

      for (const key of RETIRED_KEYS) expect(mockStorage[scopedKey(key, OTHER_JID)]).toBeUndefined()
      expect(mockStorage[scopedKey(SESSION_KEY, TEST_JID)]).toBeUndefined()
      expect(mockStorage[scopedKey(SESSION_KEY, OTHER_JID)]).toBeUndefined()
      expect(mockStorage[scopedKey(VIEW_STATE_KEY, TEST_JID)]).toBeUndefined()
      expect(mockStorage[scopedKey(VIEW_STATE_KEY, OTHER_JID)]).toBeUndefined()
      expect(mockStorage[ACTIVE_SESSION_JID_KEY]).toBeUndefined()
    })
  })

  // Note: Presence state is now managed by XState machine with its own persistence
  // in XMPPProvider (key: 'fluux:presence-machine')

  describe('View state', () => {
    it('should save and retrieve view state', () => {
      const viewState: ViewStateData = {
        sidebarView: 'rooms',
        activeConversationId: 'alice@example.com',
        activeRoomJid: 'room@conference.example.com',
        selectedContactJid: 'bob@example.com',
      }

      saveViewState(viewState, TEST_JID)

      const restored = getSavedViewState(TEST_JID)
      expect(restored).toEqual(viewState)
    })

    it('should handle all sidebar view types', () => {
      const views: ViewStateData['sidebarView'][] = [
        'messages',
        'rooms',
        'contacts',
        'admin',
        'settings',
      ]

      views.forEach((view) => {
        const viewState: ViewStateData = {
          sidebarView: view,
          activeConversationId: null,
          activeRoomJid: null,
          selectedContactJid: null,
        }

        saveViewState(viewState, TEST_JID)
        const restored = getSavedViewState(TEST_JID)
        expect(restored?.sidebarView).toBe(view)
      })
    })

    it('should persist showRoomOccupants state', () => {
      const viewState: ViewStateData = {
        sidebarView: 'rooms',
        activeConversationId: null,
        activeRoomJid: 'room@conference.example.com',
        selectedContactJid: null,
        showRoomOccupants: true,
      }

      saveViewState(viewState, TEST_JID)
      const restored = getSavedViewState(TEST_JID)
      expect(restored?.showRoomOccupants).toBe(true)

      // Also test with false
      viewState.showRoomOccupants = false
      saveViewState(viewState, TEST_JID)
      const restoredFalse = getSavedViewState(TEST_JID)
      expect(restoredFalse?.showRoomOccupants).toBe(false)
    })

    it('should isolate view state by jid', () => {
      const firstState: ViewStateData = {
        sidebarView: 'messages',
        activeConversationId: 'alice@example.com',
        activeRoomJid: null,
        selectedContactJid: null,
      }
      const secondState: ViewStateData = {
        sidebarView: 'rooms',
        activeConversationId: null,
        activeRoomJid: 'room@conference.other.example',
        selectedContactJid: null,
      }

      saveViewState(firstState, TEST_JID)
      saveViewState(secondState, OTHER_JID)

      expect(getSavedViewState(TEST_JID)).toEqual(firstState)
      expect(getSavedViewState(OTHER_JID)).toEqual(secondState)
    })

    it('should read legacy unscoped view state when no account scope is known, normalizing removed views', () => {
      // Simulate old sessionStorage entry with a now-removed 'archive' view
      const legacyState = {
        sidebarView: 'archive',
        activeConversationId: null,
        activeRoomJid: null,
        selectedContactJid: null,
      }

      mockStorage[VIEW_STATE_KEY] = JSON.stringify(legacyState)
      delete mockStorage[ACTIVE_SESSION_JID_KEY]
      // 'archive' is normalized to 'messages' on read
      expect(getSavedViewState()?.sidebarView).toBe('messages')
    })

    it('should normalize persisted "events" view to "messages" (events rail removed)', () => {
      const legacyState = {
        sidebarView: 'events',
        activeConversationId: null,
        activeRoomJid: null,
        selectedContactJid: null,
      }

      mockStorage[VIEW_STATE_KEY] = JSON.stringify(legacyState)
      delete mockStorage[ACTIVE_SESSION_JID_KEY]
      // 'events' is normalized to 'messages' on read
      expect(getSavedViewState()?.sidebarView).toBe('messages')
    })

    it('should normalize the old "directory" view key to "contacts"', () => {
      const legacyState = {
        sidebarView: 'directory',
        activeConversationId: null,
        activeRoomJid: null,
        selectedContactJid: 'bob@example.com',
      }

      mockStorage[VIEW_STATE_KEY] = JSON.stringify(legacyState)
      delete mockStorage[ACTIVE_SESSION_JID_KEY]
      // 'directory' was renamed to 'contacts'
      expect(getSavedViewState()?.sidebarView).toBe('contacts')
    })

    it('should not read legacy unscoped view state when account scope is known', () => {
      const legacyState = {
        sidebarView: 'messages',
        activeConversationId: 'alice@example.com',
        activeRoomJid: null,
        selectedContactJid: null,
      }

      mockStorage[VIEW_STATE_KEY] = JSON.stringify(legacyState)
      expect(getSavedViewState(TEST_JID)).toBeNull()
    })
  })

  describe('Error handling', () => {
    it('should return null for invalid JSON in view state', () => {
      mockStorage[scopedKey(VIEW_STATE_KEY)] = '{ broken'
      expect(getSavedViewState(TEST_JID)).toBeNull()
    })

    it('should return null for invalid JSON in session', () => {
      mockStorage['xmpp-session'] = 'corrupted'
      expect(getSession()).toBeNull()
    })
  })
})
