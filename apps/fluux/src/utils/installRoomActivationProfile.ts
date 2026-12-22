import { startRoomActivationProfile } from '@fluux/sdk'
import { startDevRoomProfile } from './devRoomProfile'

type Profile = ReturnType<typeof startRoomActivationProfile>
type DevProfile = ReturnType<typeof startDevRoomProfile>

declare global {
  interface Window {
    __roomActivationProfile?: Omit<Profile, 'snapshot'> & {
      snapshot(): ReturnType<Profile['snapshot']> & Partial<Pick<ReturnType<DevProfile['snapshot']>, 'build' | 'visibleMs'>>
      history?: DevProfile['history']
    }
  }
}

export function installRoomActivationProfile(source: 'app' | 'demo' = 'app') {
  if (window.__roomActivationProfile) return
  let flag: string | null = null
  try {
    flag = sessionStorage.getItem('fluux.roomActivationProfile')
  } catch {
    // Use the build default if storage is unavailable.
  }
  if (import.meta.env.DEV) {
    if (flag !== '0') window.__roomActivationProfile = startDevRoomProfile(source)
  } else if (flag === '1') {
    window.__roomActivationProfile = startRoomActivationProfile()
  }
}
