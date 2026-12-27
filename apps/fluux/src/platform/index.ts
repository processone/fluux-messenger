/**
 * The platform this build is running on, detected once.
 *
 * Detection reads globals, so it happens here and nowhere else. Everything
 * downstream takes the resulting {@link PlatformCapabilities} record, which
 * makes a call site's platform assumption visible in its code and lets a test
 * state one directly instead of impersonating a host.
 *
 * @packageDocumentation
 * @module Platform
 */

import { platform as nativePlatform, version as nativeVersion } from '@tauri-apps/plugin-os'
import {
  deriveCapabilities,
  type PlatformCapabilities,
  type PlatformOS,
  type PlatformShell,
} from './capabilities'

export {
  deriveCapabilities,
  type PlatformCapabilities,
  type PlatformOS,
  type PlatformShell,
} from './capabilities'

declare global {
  interface Window {
    /** Set by the communication-enabled native host before platform detection. */
    readonly __FLUUX_COMMUNICATION__?: boolean
  }
}

/**
 * Tauri injects `__TAURI_INTERNALS__` into the webview before any app code
 * runs, which is the only signal available synchronously at module scope.
 */
function detectShell(): PlatformShell {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return 'web'
  // plugin-os injects its compile-time platform synchronously, including on
  // iPads whose user agent reports macOS. Old desktop shells may lack it.
  try {
    const os = nativePlatform()
    if (os === 'ios' || os === 'android') return 'mobile'
  } catch {
    // Preserve desktop detection when the plugin is unavailable.
  }
  return 'desktop'
}

/**
 * Sniffs `navigator`, matching the substrings the app has always matched so
 * the capabilities derived from the OS keep their current answers exactly.
 *
 * Native mobile hosts are detected independently of the user agent by plugin-os.
 */
export function detectOS(): PlatformOS {
  if (typeof navigator === 'undefined') return 'other'
  const haystack = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase()
  // Linux is tested first so an ambiguous string resolves to the conservative
  // answer: `hasInAppUpdates` is the capability that turns on Linux's absence,
  // and shipping a self-updater into a distro-managed install is the costly
  // direction to get wrong. No real host matches two of these.
  if (haystack.includes('linux')) return 'linux'
  if (haystack.includes('win')) return 'windows'
  if (haystack.includes('mac')) return 'macos'
  return 'other'
}

/**
 * True on an iPhone or iPad, in the app or in Safari. The platform capabilities only know iOS inside
 * the native app, and an iPad's Safari reports a Mac user agent, so the browser case is read from
 * the user agent plus touch support (a touch-capable "Mac" is an iPad).
 */
export function isIosDevice(): boolean {
  if (platform().shell === 'mobile') return platform().os === 'ios'
  if (typeof navigator === 'undefined') return false
  if (/iPhone|iPad|iPod/.test(navigator.userAgent ?? '')) return true
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1
}

/** WebKitGTK repaints the panel blur on thread switches. Blink also advertises
 * AppleWebKit, but the cached image costs more there. Keep unknown hosts on CSS. */
export function needsCachedWebPanelShadow(): boolean {
  const { shell, os } = platform()
  if (shell !== 'web' || os !== 'linux' || typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  return /AppleWebKit\//.test(ua) && !/Android|Chrom(?:e|ium)\//i.test(ua)
}

/** Device identity stays mobile when a phone rotates or gains a mouse; touch desktops stay desktop. */
export function isMobileDevice(): boolean {
  const { shell } = platform()
  if (shell !== 'web') return shell === 'mobile'
  return isIosDevice() || (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent ?? ''))
}

let current: PlatformCapabilities | null = null

/**
 * The current platform.
 *
 * Detected on first call and cached: the host cannot change under a running
 * app, and several callers read this at module scope.
 */
export function platform(): PlatformCapabilities {
  if (!current) {
    const shell = detectShell()
    const os = shell === 'mobile'
      ? (nativePlatform() === 'android' ? 'android' : 'ios')
      : detectOS()
    // The actual Mac host must confirm its version; unknown versions fail closed for WidgetKit.
    // Pure inventory derivation and test overrides without a version describe a current host.
    let osVersion: string | undefined
    if (shell === 'desktop' && os === 'macos') {
      try { osVersion = nativeVersion() ?? '' } catch { osVersion = '' }
    }
    current = deriveCapabilities(shell, os, osVersion)
  }
  return current
}

/**
 * Override the platform for a test, and restore it afterwards.
 *
 * Prefer this to mocking the module: it exercises the real capability
 * derivation, so a test cannot describe a platform that could not exist.
 *
 * @example
 * ```ts
 * const restore = setPlatformForTesting({ shell: 'desktop', os: 'windows' })
 * afterEach(restore)
 * ```
 */
export function setPlatformForTesting(
  host: { shell: PlatformShell; os?: PlatformOS; osVersion?: string } | PlatformCapabilities
): () => void {
  const previous = current
  current = 'nativeKeychain' in host ? host : deriveCapabilities(host.shell, host.os ?? 'other', host.osVersion)
  return () => {
    current = previous
  }
}

/** Forget the cached detection so the next {@link platform} call re-runs it. */
export function resetPlatformDetection(): void {
  current = null
}

/** Pre-module opt-in supplied only by the feature-enabled standard-identity macOS host. */
export function communicationAvailable(): boolean {
  return typeof window !== 'undefined' && window.__FLUUX_COMMUNICATION__ === true
}
