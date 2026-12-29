/**
 * Network Scenario Journey Tests
 *
 * Multi-step tests that validate state consistency across network transitions.
 * Each scenario simulates a realistic sequence of events (connect → disconnect →
 * SM resume / fresh session) and verifies that room and chat state remains correct.
 *
 * These tests exercise the integration between connection events, side effects,
 * and store mutations — unlike unit tests that test each layer in isolation.
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { localStorageMock } from './sideEffects.testHelpers'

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

import { roomStore } from '../stores/roomStore'
import { connectionStore } from '../stores/connectionStore'
import {
  createMockClient,
  seedRooms,
  simulateDisconnect,
  simulateSmResumptionWithRejoin,
  snapshotRoomStates,
  settle,
  type ScenarioMockClient,
} from './networkScenario.testHelpers'
import { simulateFreshSession } from './sideEffects.testHelpers'
import { setupRoomSideEffects } from './roomSideEffects'

describe('Network Scenario Journey Tests', () => {
  let client: ScenarioMockClient
  let cleanup: () => void

  beforeEach(() => {
    roomStore.getState().reset()
    connectionStore.getState().reset()
    client = createMockClient()
  })

  afterEach(() => {
    cleanup?.()
  })

  // =========================================================================
  // Scenario 1: Disconnect during room join → SM Resume leaves state alone
  // =========================================================================
  describe('Scenario 1: Disconnect during room join → SM Resume', () => {
    it('should leave a mid-join room in place — the server either completed the join (self-presence arrives in SM replay) or didn\'t', async () => {
      // Room was mid-join when connection dropped
      seedRooms([
        { jid: 'room@conference.example.com', isJoining: true, joined: false },
      ], 'room@conference.example.com')

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupRoomSideEffects(client)

      // SM resume does NOT touch room state — the server's view of our
      // membership is authoritative, and any post-disconnect transitions are
      // delivered via the SM replay queue.
      await simulateSmResumptionWithRejoin(client, ['room@conference.example.com'])

      // Room still in the same isJoining state; the server's replayed
      // self-presence (if the join completed) or lack thereof would resolve it.
      const snapshot = snapshotRoomStates(['room@conference.example.com'])
      expect(snapshot.get('room@conference.example.com')).toEqual(
        expect.objectContaining({ isJoining: true, joined: false })
      )

      // No MAM on SM resume — replay covers any missed messages
      expect(client.internal.mam.catchUpRoomHistory).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // Scenario 2: Joined room → Disconnect → SM Resume restores join
  // =========================================================================
  describe('Scenario 2: Joined room → Disconnect → SM Resume', () => {
    it('should re-join room after SM resume resets and rejoins', async () => {
      seedRooms([
        { jid: 'room@conference.example.com', joined: true, supportsMAM: true },
      ], 'room@conference.example.com')

      cleanup = setupRoomSideEffects(client)

      // Disconnect
      simulateDisconnect(client, { clearMocks: true })

      // SM resume + rejoin
      await simulateSmResumptionWithRejoin(client, ['room@conference.example.com'])

      // Room should be joined again
      const room = roomStore.getState().rooms.get('room@conference.example.com')
      expect(room?.joined).toBe(true)
      expect(room?.isJoining).toBeFalsy()

      // No MAM on SM resume
      expect(client.internal.mam.catchUpRoomHistory).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // Scenario 4: Active room → SM Resume → No redundant MAM
  // =========================================================================
  describe('Scenario 4: Active room → SM Resume → No redundant MAM', () => {
    it('should not trigger MAM for any room on SM resume', async () => {
      seedRooms([
        { jid: 'roomA@conference.example.com', joined: true, supportsMAM: true },
        { jid: 'roomB@conference.example.com', joined: true, supportsMAM: true },
      ], 'roomA@conference.example.com')

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupRoomSideEffects(client)

      await simulateSmResumptionWithRejoin(client, [
        'roomA@conference.example.com',
        'roomB@conference.example.com',
      ])

      // Neither room should trigger MAM — SM replay handles message delivery
      expect(client.internal.mam.catchUpRoomHistory).not.toHaveBeenCalled()
    })
  })

  // =========================================================================
  // Scenario 5: Fresh session fallback (SM failed) → Full reset + MAM
  // =========================================================================
  describe('Scenario 5: Fresh session after SM failure', () => {
    it('should reset all rooms, rejoin, and trigger MAM on fresh session', async () => {
      seedRooms([
        { jid: 'room@conference.example.com', joined: true, supportsMAM: true },
      ], 'room@conference.example.com')

      connectionStore.getState().setStatus('disconnected')
      cleanup = setupRoomSideEffects(client)

      // Fresh session (SM failed) requires a new self-presence before MAM.
      simulateFreshSession(client)
      await settle()
      expect(client.internal.mam.catchUpRoomHistory).not.toHaveBeenCalled()

      roomStore.getState().markAllRoomsNotJoined()
      roomStore.getState().setRoomJoined('room@conference.example.com', true)
      client._emitSDK('room:joined', {
        roomJid: 'room@conference.example.com',
        joined: true,
      })
      await settle()

      // Room should be joined
      const room = roomStore.getState().rooms.get('room@conference.example.com')
      expect(room?.joined).toBe(true)

      // MAM starts after the confirmed join.
      await vi.waitFor(() => {
        expect(client.internal.mam.catchUpRoomHistory).toHaveBeenCalledTimes(1)
      })
      expect(client.internal.mam.catchUpRoomHistory).toHaveBeenCalledWith(
        'room@conference.example.com',
        expect.any(Array),
        expect.objectContaining({}),
      )
    })
  })
})
