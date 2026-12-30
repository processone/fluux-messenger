import { afterEach, expect, it, vi } from 'vitest'
import { requiresRoomOmemo, setRoomOmemo } from './roomOmemoPolicy'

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

it('never authorizes plaintext when storage cannot be read', () => {
  vi.stubGlobal('localStorage', { getItem() { throw new Error('unavailable') } })
  expect(requiresRoomOmemo(account, room)).toBe(true)
})
