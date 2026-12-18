// Intent: read the legacy per-device fingerprint map without adding verifications during migration.
import { describe, it, expect } from 'vitest'
import type { PluginStorage } from '@fluux/sdk'
import { loadVerified, setVerified } from './verifiedDevices'

function memStorage(): PluginStorage {
  const m = new Map<string, Uint8Array>()
  return {
    async get(k) { return m.get(k) ?? null },
    async put(k, v) { m.set(k, v) },
    async delete(k) { m.delete(k) },
    async list(prefix) { return [...m.keys()].filter((k) => k.startsWith(prefix)) },
  }
}

describe('verifiedDevices', () => {
  it('loadVerified returns {} when nothing stored', async () => {
    const s = memStorage()
    expect(await loadVerified(s, 'bob@x')).toEqual({})
  })

  it('setVerified round-trips through loadVerified', async () => {
    const s = memStorage()
    await setVerified(s, 'bob@x', 5, 'aabb')
    expect(await loadVerified(s, 'bob@x')).toEqual({ '5': 'aabb' })
  })

  it('returns the exact fingerprint and device ID from storage', async () => {
    const s = memStorage()
    await setVerified(s, 'bob@x', 5, 'aabb')
    const markers = await loadVerified(s, 'bob@x')
    expect(markers['5']).toBe('aabb')
    expect(markers['6']).toBeUndefined()
  })

  it('setVerified for a second device keeps the first', async () => {
    const s = memStorage()
    await setVerified(s, 'bob@x', 5, 'aabb')
    await setVerified(s, 'bob@x', 6, ' eeff'.trim())
    expect(await loadVerified(s, 'bob@x')).toEqual({ '5': 'aabb', '6': 'eeff' })
  })

  it('does not reintroduce a removed marker from an earlier read', async () => {
    const s = memStorage()
    await setVerified(s, 'bob@x', 5, 'aabb')
    await setVerified(s, 'bob@x', 6, 'eeff')
    expect(await loadVerified(s, 'bob@x')).toEqual({ '5': 'aabb', '6': 'eeff' })
    await s.put('verified/bob@x', new TextEncoder().encode('{"6":"eeff"}'))
    expect(await loadVerified(s, 'bob@x')).toEqual({ '6': 'eeff' })
  })

  it('ignores a non-fingerprint legacy entry without losing the other entries', async () => {
    const s = memStorage()
    await s.put('verified/bob@x', new TextEncoder().encode('{"6":"eeff","99":false}'))
    expect(await loadVerified(s, 'bob@x')).toEqual({ '6': 'eeff' })
  })

  it('does not import a marker from a malformed legacy map', async () => {
    const s = memStorage()
    await s.put('verified/bob@x', new TextEncoder().encode('{"5":"aabb"'))
    expect(await loadVerified(s, 'bob@x')).toEqual({})
  })

  it('peers are isolated by key', async () => {
    const s = memStorage()
    await setVerified(s, 'bob@x', 5, 'aabb')
    expect(await loadVerified(s, 'alice@x')).toEqual({})
  })
})
