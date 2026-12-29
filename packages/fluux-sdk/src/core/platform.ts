import { platform as nativePlatform } from '@tauri-apps/plugin-os'

export type Platform = 'web' | 'desktop' | 'mobile'

export function getPlatform(): Platform {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return 'web'

  try {
    // Tauri injects the OS before app code runs, so even the first sign-in can use it.
    const os = nativePlatform()
    return os === 'android' || os === 'ios' ? 'mobile' : 'desktop'
  } catch {
    // Keep the desktop fallback for Tauri hosts that do not register the OS plugin.
    return 'desktop'
  }
}

/**
 * Get the caps node URL for the current platform.
 */
export function getCapsNodeForPlatform(platform: Platform): string {
  switch (platform) {
    case 'mobile':
      return 'https://fluux.io/mobile'
    case 'desktop':
      return 'https://fluux.io/desktop'
    case 'web':
    default:
      return 'https://fluux.io/web'
  }
}

/**
 * Get the client identity name for the current platform.
 */
export function getClientNameForPlatform(platform: Platform): string {
  switch (platform) {
    case 'mobile':
      return 'Fluux Mobile'
    case 'desktop':
      return 'Fluux Desktop'
    case 'web':
    default:
      return 'Fluux Web'
  }
}
