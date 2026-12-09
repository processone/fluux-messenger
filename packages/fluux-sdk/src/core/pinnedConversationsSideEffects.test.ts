/**
 * Pinned conversations sync (docs/XEP-PINNED_CONVERSATIONS.md): nothing is
 * published before the first read is answered, unsent local edits merge into the server list;
 * a refusing server leaves pins on the device.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { localStorageMock, sessionPhase, createMockClient } from './sideEffects.testHelpers'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

import { setupPinnedConversationsSideEffects } from './pinnedConversationsSideEffects'
import { connectionStore } from '../stores/connectionStore'
import { pinnedStore } from '../stores/pinnedStore'
import { setStorageScopeJid, _resetStorageScopeForTesting } from '../utils/storageScope'
import type { PinnedFetch } from './modules/PinnedConversations'

const alice = { jid: 'alice@example.com', kind: 'chat' as const }
const team = { jid: 'team@conference.example.com', kind: 'room' as const }

describe('setupPinnedConversationsSideEffects', () => {
  let client: ReturnType<typeof createMockClient>
  let cleanup: () => void
  let fetch: ReturnType<typeof vi.fn<() => Promise<PinnedFetch>>>
  let publish: ReturnType<typeof vi.fn>

  const freshSession = async () => {
    connectionStore.getState().setStatus('online')
    client._emit('sessionPhase', sessionPhase.fresh())
    await vi.advanceTimersByTimeAsync(0)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    localStorageMock.clear()
    _resetStorageScopeForTesting()
    setStorageScopeJid('me@example.com')
    connectionStore.getState().reset()
    connectionStore.getState().setJid('me@example.com/laptop')
    pinnedStore.getState().reset()
    client = createMockClient()
    fetch = vi.fn<() => Promise<PinnedFetch>>().mockResolvedValue({ status: 'ok', pins: [] })
    publish = vi.fn().mockResolvedValue(undefined)
    ;(client as any).internal.pinnedConversations = { fetch, publish }
    cleanup = setupPinnedConversationsSideEffects(client)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('adopts the server list on a fresh session without publishing it back', async () => {
    fetch.mockResolvedValue({ status: 'ok', pins: [team, alice] })
    await freshSession()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pinnedStore.getState().pins).toEqual([team, alice])
    expect(pinnedStore.getState().synced).toBe(true)
    expect(publish).not.toHaveBeenCalled()
  })

  it('publishes nothing while the first read has not been answered', async () => {
    fetch.mockImplementation(() => new Promise(() => {}))
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(publish).not.toHaveBeenCalled()
  })

  it('keeps local pins and publishes nothing when the read gets no answer', async () => {
    fetch.mockResolvedValue({ status: 'unavailable' })
    pinnedStore.getState().applyRemote([alice])
    await freshSession()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pinnedStore.getState().pins).toEqual([alice])
    expect(pinnedStore.getState().synced).toBe(false)
    expect(publish).not.toHaveBeenCalled()
  })

  it('publishes the whole list once after an edit, following a first read', async () => {
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    pinnedStore.getState().pin(team.jid, 'room')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledWith([alice, team])
    expect(pinnedStore.getState().dirty).toBe(false)
  })

  it('seeds an absent node with the clean pins already on this device', async () => {
    fetch.mockResolvedValue({ status: 'absent' })
    pinnedStore.getState().applyRemote([alice])
    pinnedStore.getState().reset()
    pinnedStore.getState().hydrate()
    expect(pinnedStore.getState().dirty).toBe(false)
    await freshSession()
    await vi.advanceTimersByTimeAsync(10)
    expect(publish).toHaveBeenCalledWith([alice])
  })

  it('keeps both devices\' edits when unsent local pins meet a newer server list', async () => {
    pinnedStore.getState().applyRemote([alice])
    pinnedStore.getState().pin('bob@example.com', 'chat')
    // The other device removed alice and added the team room while this one was offline.
    fetch.mockResolvedValue({ status: 'ok', pins: [team] })
    pinnedStore.getState().reset()
    pinnedStore.getState().hydrate()
    await freshSession()
    await vi.advanceTimersByTimeAsync(10)
    expect(publish).toHaveBeenCalledWith([team, { jid: 'bob@example.com', kind: 'chat' }])
  })

  it('publishes a pin made before the first session phase together with the saved list', async () => {
    pinnedStore.getState().applyRemote([alice])
    pinnedStore.getState().reset()
    pinnedStore.getState().hydrate()
    pinnedStore.getState().pin(team.jid, 'room')
    fetch.mockResolvedValue({ status: 'ok', pins: [alice] })
    await freshSession()
    await vi.advanceTimersByTimeAsync(10)
    expect(publish).toHaveBeenCalledWith([alice, team])
  })

  it('merges a push received while edits are unsent instead of ignoring it', async () => {
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    client._emitSDK('pinned:synced', { pins: [team] })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(publish).toHaveBeenCalledWith([team, alice])
  })

  it('applies a list pushed by another device and does not echo it', async () => {
    await freshSession()
    client._emitSDK('pinned:synced', { pins: [team, alice] })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pinnedStore.getState().pins).toEqual([team, alice])
    expect(publish).not.toHaveBeenCalled()
  })

  // Intent: this device's own publish, notified back before its result, is an acknowledgment, not another device's edit.
  it('keeps a reorder made while a publish is in flight when its echo arrives first', async () => {
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    pinnedStore.getState().pin(team.jid, 'room')
    let finish!: () => void
    publish.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(publish).toHaveBeenCalledWith([alice, team])
    pinnedStore.getState().moveTo(team.jid, 0)
    client._emitSDK('pinned:synced', { pins: [alice, team] })
    finish()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pinnedStore.getState().pins).toEqual([team, alice])
    expect(publish).toHaveBeenLastCalledWith([team, alice])
  })

  it('keeps an unpin made while a publish is in flight when its echo arrives first', async () => {
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    let finish!: () => void
    publish.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(1_000)
    pinnedStore.getState().unpin(alice.jid)
    client._emitSDK('pinned:synced', { pins: [alice] })
    finish()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pinnedStore.getState().pins).toEqual([])
    expect(publish).toHaveBeenLastCalledWith([])
  })

  // Intent: destroying a room removes its bookmark, so its pin goes with it.
  it('unpins a room that was destroyed', async () => {
    await freshSession()
    pinnedStore.getState().pin(team.jid, 'room')
    pinnedStore.getState().pin(alice.jid, 'chat')
    client._emitSDK('room:removed', { roomJid: team.jid })
    expect(pinnedStore.getState().pins).toEqual([alice])
  })

  it('keeps pins on the device when the server refuses the node', async () => {
    fetch.mockResolvedValue({ status: 'refused' })
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pinnedStore.getState().pins).toEqual([alice])
    expect(pinnedStore.getState().refused).toBe(true)
    expect(publish).not.toHaveBeenCalled()
  })

  it('stops publishing after the server rejects a publish, keeping the pins', async () => {
    publish.mockRejectedValue(Object.assign(new Error('forbidden'), { name: 'StanzaError' }))
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(pinnedStore.getState().refused).toBe(true)
    expect(pinnedStore.getState().pins).toEqual([alice])
  })

  it('retries a publish that got no answer and keeps the edit pending', async () => {
    publish.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(undefined)
    await freshSession()
    pinnedStore.getState().pin(alice.jid, 'chat')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pinnedStore.getState().dirty).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(publish).toHaveBeenCalledTimes(2)
    expect(pinnedStore.getState().dirty).toBe(false)
  })

  it('sends an offline edit after the next session\'s first read', async () => {
    pinnedStore.getState().pin(alice.jid, 'chat')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(publish).not.toHaveBeenCalled()
    await freshSession()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(publish).toHaveBeenCalledWith([alice])
    expect(pinnedStore.getState().dirty).toBe(false)
  })
})
