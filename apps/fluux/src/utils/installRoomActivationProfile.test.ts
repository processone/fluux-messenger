import { afterEach, expect, it, vi } from 'vitest'
import { installRoomActivationProfile } from './installRoomActivationProfile'

afterEach(() => {
  window.__roomActivationProfile?.stop()
  delete window.__roomActivationProfile
  vi.unstubAllGlobals()
})

it('only starts once on explicit opt-in, independently of slow logs', () => {
  const getItem = vi.fn().mockReturnValue(null)
  vi.stubGlobal('sessionStorage', { getItem })
  installRoomActivationProfile()
  expect(window.__roomActivationProfile).toBeUndefined()
  getItem.mockReturnValue('1')
  installRoomActivationProfile()
  const profile = window.__roomActivationProfile
  expect(profile?.snapshot()).toMatchObject({ completed: 0 })
  installRoomActivationProfile()
  expect(window.__roomActivationProfile).toBe(profile)
})

it('leaves startup alone if session storage is denied', () => {
  vi.stubGlobal('sessionStorage', { getItem() { throw new Error('denied') } })
  installRoomActivationProfile()
  expect(window.__roomActivationProfile).toBeUndefined()
})
