import { afterEach, expect, it, vi } from 'vitest'
import { requiresRoomOmemo, roomProtocol, setRoomOmemo } from './roomOmemoPolicy'

const account = 'me@example.org'
const room = 'team@conference.example.org'
afterEach(() => {
  vi.unstubAllGlobals()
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
