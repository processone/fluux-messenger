import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setPlatformForTesting } from '@/platform'
import { bootNativeLocalStorage, nativeStorageReadFailed } from '@/utils/nativeLocalStorage'
import { requiresRoomOmemo, roomProtocol, setRoomOmemo } from './roomOmemoPolicy'

const account = 'me@example.org'
const room = 'team@conference.example.org'
let restorePlatform: () => void
beforeEach(() => {
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
})
afterEach(() => {
  restorePlatform()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

it('leaves existing rooms unchanged and isolates room protection by account and room', () => {
  expect(requiresRoomOmemo(account, room)).toBe(false)
  setRoomOmemo(account, room, true)
  expect(requiresRoomOmemo(account, room)).toBe(true)
  expect(requiresRoomOmemo('another@example.org', room)).toBe(false)
  expect(requiresRoomOmemo(account, 'other@conference.example.org')).toBe(false)
  setRoomOmemo(account, room, false)
  expect(requiresRoomOmemo(account, room)).toBe(false)
})

it('isolates the selected protocol and clears it on disable', () => {
  setRoomOmemo(account, room, true, 'legacy')
  expect(roomProtocol(account, room)).toBe('legacy')
  expect(roomProtocol('other@example.org', room)).toBeUndefined()
  expect(roomProtocol(account, 'other@conference.example.org')).toBeUndefined()
  setRoomOmemo(account, room, true)
  expect(roomProtocol(account, room)).toBeUndefined()
  expect(requiresRoomOmemo(account, room)).toBe(true)
  setRoomOmemo(account, room, true, 'omemo2')
  expect(roomProtocol(account, room)).toBe('omemo2')
  setRoomOmemo(account, room, false)
  expect(roomProtocol(account, room)).toBeUndefined()
})

it('never authorizes plaintext when storage cannot be read', () => {
  vi.stubGlobal('localStorage', { getItem() { throw new Error('unavailable') } })
  expect(roomProtocol(account, room)).toBe('blocked')
  expect(requiresRoomOmemo(account, room)).toBe(true)
})

// Private room text is desktop-only: an iPhone whose native store failed to load still sends ordinary room messages.
it.each([
  { shell: 'mobile', os: 'ios' },
  { shell: 'web', os: 'macos' },
] as const)('leaves rooms unprotected on $shell where storage cannot be read', async host => {
  restorePlatform()
  restorePlatform = setPlatformForTesting(host)
  vi.stubGlobal('localStorage', { getItem: () => 'omemo2' })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await bootNativeLocalStorage({ load: () => Promise.reject(new Error('unavailable')), apply: async () => {} })
  expect(nativeStorageReadFailed(localStorage)).toBe(true)
  expect(requiresRoomOmemo(account, room)).toBe(false)
  expect(roomProtocol(account, room)).toBeUndefined()
})
