import { afterEach, expect, it, vi } from 'vitest'
import { installRoomActivationProfile } from './installRoomActivationProfile'

function unload() {
  window.__roomActivationProfile?.stop()
  delete window.__roomActivationProfile
}

afterEach(() => {
  unload()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  sessionStorage.clear()
  localStorage.clear()
})

it.each([true, false])('starts automatically in diagnostic builds (Vite DEV=%s) and respects opt-out', dev => {
  vi.stubGlobal('__FLUUX_ANOMALY__', true)
  vi.stubEnv('DEV', dev)
  installRoomActivationProfile()
  const profile = window.__roomActivationProfile
  expect(profile?.history?.()[0]).toMatchObject({ completed: 0, visibleMs: { samples: 0 } })
  installRoomActivationProfile()
  expect(window.__roomActivationProfile).toBe(profile)
  unload()
  sessionStorage.setItem('fluux.roomActivationProfile', '0')
  installRoomActivationProfile()
  expect(window.__roomActivationProfile).toBeUndefined()
})

it('keeps production opt-in and in memory only', () => {
  vi.stubGlobal('__FLUUX_ANOMALY__', false)
  vi.stubEnv('DEV', false)
  installRoomActivationProfile()
  expect(window.__roomActivationProfile).toBeUndefined()
  sessionStorage.setItem('fluux.roomActivationProfile', '1')
  installRoomActivationProfile()
  const profile = window.__roomActivationProfile
  expect(profile?.snapshot()).toMatchObject({ completed: 0 })
  expect(profile?.history).toBeUndefined()
  unload()
  expect(localStorage.length).toBe(0)
})

it('leaves startup alone if session storage is denied', () => {
  vi.stubGlobal('__FLUUX_ANOMALY__', false)
  vi.stubEnv('DEV', false)
  vi.stubGlobal('sessionStorage', { getItem() { throw new Error('denied') } })
  installRoomActivationProfile()
  expect(window.__roomActivationProfile).toBeUndefined()
})
