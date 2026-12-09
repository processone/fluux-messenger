/**
 * Pinned conversations store (docs/XEP-PINNED_CONVERSATIONS.md): the ordered
 * list, its local copy per account, and the dirty flag the sync waits on.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { localStorageMock } from '../core/sideEffects.testHelpers'
import { pinnedStore, mergePins, clearPinnedLocalData } from './pinnedStore'
import { setStorageScopeJid, _resetStorageScopeForTesting } from '../utils/storageScope'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const alice = { jid: 'alice@example.com', kind: 'chat' as const }
const team = { jid: 'team@conference.example.com', kind: 'room' as const }
const bob = { jid: 'bob@example.com', kind: 'chat' as const }

describe('pinnedStore', () => {
  beforeEach(() => {
    localStorageMock.clear()
    _resetStorageScopeForTesting()
    setStorageScopeJid('me@example.com')
    pinnedStore.getState().reset()
  })

  it('appends a pin at the end and ignores a second pin of the same JID', () => {
    const s = pinnedStore.getState()
    s.pin('alice@example.com', 'chat')
    s.pin('team@conference.example.com', 'room')
    s.pin('alice@example.com/phone', 'chat')
    expect(pinnedStore.getState().pins).toEqual([alice, team])
  })

  it('moves a pin one place and stops at either end', () => {
    const s = pinnedStore.getState()
    s.pin(alice.jid, 'chat'); s.pin(team.jid, 'room'); s.pin(bob.jid, 'chat')
    s.move(bob.jid, -1)
    expect(pinnedStore.getState().pins).toEqual([alice, bob, team])
    s.move(alice.jid, -1)
    s.move(team.jid, 1)
    expect(pinnedStore.getState().pins).toEqual([alice, bob, team])
  })

  it('moves a pin to a dropped index', () => {
    const s = pinnedStore.getState()
    s.pin(alice.jid, 'chat'); s.pin(team.jid, 'room'); s.pin(bob.jid, 'chat')
    s.moveTo(alice.jid, 2)
    expect(pinnedStore.getState().pins).toEqual([team, bob, alice])
  })

  it('removes only the unpinned entry', () => {
    const s = pinnedStore.getState()
    s.pin(alice.jid, 'chat'); s.pin(team.jid, 'room')
    s.unpin(alice.jid)
    expect(pinnedStore.getState().pins).toEqual([team])
  })

  it('marks a local edit dirty and keeps it across a reload of the page', () => {
    pinnedStore.getState().pin(alice.jid, 'chat')
    expect(pinnedStore.getState().dirty).toBe(true)
    pinnedStore.getState().reset()
    pinnedStore.getState().hydrate()
    expect(pinnedStore.getState().pins).toEqual([alice])
    expect(pinnedStore.getState().dirty).toBe(true)
  })

  it('adopts the server list as clean, and a published list clears the flag only if unchanged meanwhile', () => {
    const s = pinnedStore.getState()
    s.applyRemote([alice, team])
    expect(pinnedStore.getState().dirty).toBe(false)
    s.pin(bob.jid, 'chat')
    s.markPublished([alice, team])
    expect(pinnedStore.getState().dirty).toBe(true)
    s.markPublished([alice, team, bob])
    expect(pinnedStore.getState().dirty).toBe(false)
  })

  it('keeps each account\'s pins apart', () => {
    pinnedStore.getState().pin(alice.jid, 'chat')
    setStorageScopeJid('other@example.com')
    pinnedStore.getState().hydrate()
    expect(pinnedStore.getState().pins).toEqual([])
    setStorageScopeJid('me@example.com')
    pinnedStore.getState().hydrate()
    expect(pinnedStore.getState().pins).toEqual([alice])
  })

  it('drops stored entries that are malformed or repeated', () => {
    localStorage.setItem('fluux:pinned-conversations:me@example.com', JSON.stringify({
      pins: [alice, { jid: 5 }, { jid: 'x@example.com', kind: 'contact' }, alice, team],
      dirty: false,
    }))
    pinnedStore.getState().hydrate()
    expect(pinnedStore.getState().pins).toEqual([alice, team])
  })

  it('forgets the local copy when local data is cleared', () => {
    pinnedStore.getState().pin(alice.jid, 'chat')
    clearPinnedLocalData('me@example.com', false)
    expect(pinnedStore.getState().pins).toEqual([])
    pinnedStore.getState().hydrate()
    expect(pinnedStore.getState().pins).toEqual([])
  })
})

// Intent: unsent edits made on one device and edits made on another both survive; the server list is not overwritten blindly.
describe('mergePins', () => {
  const a = { jid: 'a@x.org', kind: 'chat' as const }
  const b = { jid: 'b@x.org', kind: 'chat' as const }
  const c = { jid: 'c@x.org', kind: 'room' as const }
  const d = { jid: 'd@x.org', kind: 'chat' as const }

  it('keeps this device\'s additions and the server\'s additions', () => {
    expect(mergePins([a], [a, b], [a, c, d])).toEqual([a, c, d, b])
  })

  it('keeps a removal made here even though the server still lists the pin', () => {
    expect(mergePins([a, b], [b], [a, b, c])).toEqual([b, c])
  })

  it('keeps a removal made on the server when this device only added', () => {
    expect(mergePins([a, b], [a, b, c], [a])).toEqual([a, c])
  })

  it('keeps a pure local reorder when the server did not change', () => {
    expect(mergePins([a, b], [b, a], [a, b])).toEqual([b, a])
  })

  it('does not duplicate a pin both devices added', () => {
    expect(mergePins([a], [a, b], [a, b, c])).toEqual([a, b, c])
  })
})
