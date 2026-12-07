import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message, Room, RoomMessage } from '@fluux/sdk'
import * as telemetry from './scrollGestureTelemetry'
import { enableSlowMomentSampling } from './slowMomentSwitch'
import { useArrivalOverlap } from './useArrivalOverlap'

// The delivery classification under test is the real stores'.
vi.mock('@fluux/sdk', async original => await original<typeof import('@fluux/sdk')>())
const { chatStore, roomStore } = await import('@fluux/sdk')

// Intent: FLM-1041 part 2, a [ScrollGesture] line says whether a message arrived during the gesture.
describe('useArrivalOverlap', () => {
  const noted = vi.spyOn(telemetry, 'noteScrollOverlap')
  let sequence = 0
  let peer = ''
  const message = (conversationId: string): Message => ({
    type: 'chat', id: `m-${++sequence}`, conversationId, from: conversationId, body: 'hello',
    timestamp: new Date(), isOutgoing: false, originId: undefined, stanzaId: undefined,
  })
  const receive = (conversationId: string, isLiveArrival: boolean) =>
    chatStore.getState().addMessage(message(conversationId), { isLiveArrival })

  beforeEach(() => {
    enableSlowMomentSampling()
    noted.mockClear()
    peer = `emma-${++sequence}@example.org`
    chatStore.getState().addConversation({ id: peer, type: 'chat', name: 'Emma', unreadCount: 0 })
  })
  afterEach(cleanup)

  it('marks a live delivery to the open conversation', () => {
    renderHook(() => useArrivalOverlap(peer))
    receive(peer, true)
    expect(noted.mock.calls).toEqual([['arrival']])
  })

  it('does not count a message accepted from an archive lookup, or one for another conversation', () => {
    renderHook(() => useArrivalOverlap(peer))
    receive(peer, false)
    receive('team@example.org', true)
    expect(noted).not.toHaveBeenCalled()
  })

  it('marks a live room delivery and not an archived one looked up for the same room', async () => {
    const jid = `team-${++sequence}@conference.example.org`
    roomStore.getState().addRoom({
      jid, name: 'Team', nickname: 'me', joined: true, isBookmarked: false, autojoin: false,
      unreadCount: 0, mentionsCount: 0, occupants: new Map(), typingUsers: new Set(),
    } as Room)
    const roomMessage = (id: string): RoomMessage => ({
      type: 'groupchat', id, roomJid: jid, from: `${jid}/emma`, nick: 'emma', body: 'hello',
      timestamp: new Date(), isOutgoing: false, originId: undefined, stanzaId: undefined, occupantId: undefined,
    })
    renderHook(() => useArrivalOverlap(jid))
    // As the reply lookup in the archive delivers it.
    await roomStore.getState().addMessage(jid, roomMessage('archived'), { isLiveArrival: false })
    expect(noted).not.toHaveBeenCalled()
    await roomStore.getState().addMessage(jid, roomMessage('live'), { isLiveArrival: true })
    expect(noted.mock.calls).toEqual([['arrival']])
  })
})
