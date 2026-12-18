import { startRoomActivationProfile } from '@fluux/sdk'

declare global {
  interface Window {
    __roomActivationProfile?: ReturnType<typeof startRoomActivationProfile>
  }
}

/** Explicit per-tab opt-in, independent of slow-moment logging and demo mode. */
export function installRoomActivationProfile() {
  try {
    if (sessionStorage.getItem('fluux.roomActivationProfile') === '1') {
      window.__roomActivationProfile ??= startRoomActivationProfile()
    }
  } catch {
    // Storage may be disabled. Profiling must never prevent startup.
  }
}
