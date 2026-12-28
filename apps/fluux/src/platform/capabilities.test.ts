import { describe, it, expect, afterEach, vi } from 'vitest'
import { deriveCapabilities, type PlatformCapabilities } from './capabilities'
import { platform, setPlatformForTesting, resetPlatformDetection } from './index'

describe('deriveCapabilities', () => {
  /**
   * The web build's whole manifest, listed rather than counted.
   *
   * A capability added without a thought for the web lands here as a diff, so
   * "it defaults to desktop" cannot pass unnoticed — which is the mistake
   * `isTauri()` made structural.
   */
  const WEB_CAPABILITIES = [
    'keyNeedsSessionPassphrase',
    'needsTabCoordination',
    'usesWebPush',
  ]

  it('grants exactly its own capabilities on the web, whatever the OS', () => {
    for (const os of ['macos', 'windows', 'linux', 'ios', 'android', 'other'] as const) {
      const granted = Object.entries(deriveCapabilities('web', os))
        .filter(([key, value]) => value === true && key !== 'shell' && key !== 'os')
        .map(([key]) => key)
        .sort()
      expect(granted, `web/${os}`).toEqual([...WEB_CAPABILITIES].sort())
    }
  })

  it('gives desktop and web opposite answers on the ones that pair up', () => {
    const desktop = deriveCapabilities('desktop', 'macos')
    const web = deriveCapabilities('web', 'macos')
    for (const key of WEB_CAPABILITIES) {
      expect(web[key as keyof typeof web], `web.${key}`).toBe(true)
      expect(desktop[key as keyof typeof desktop], `desktop.${key}`).toBe(false)
    }
  })

  it('offers the native XMPP proxy on desktop and supported native mobile hosts', () => {
    for (const os of ['macos', 'windows', 'linux'] as const) {
      expect(deriveCapabilities('desktop', os).nativeXmppProxy).toBe(true)
    }
    expect(deriveCapabilities('mobile', 'ios').nativeXmppProxy).toBe(true)
    expect(deriveCapabilities('mobile', 'android').nativeXmppProxy).toBe(true)
    expect(deriveCapabilities('web', 'android').nativeXmppProxy).toBe(false)
    expect(deriveCapabilities('mobile', 'other').nativeXmppProxy).toBe(false)
    expect(deriveCapabilities('web', 'ios').nativeXmppProxy).toBe(false)
    expect(deriveCapabilities('web', 'macos').nativeXmppProxy).toBe(false)
  })

  it('reserves room for overlaid window controls on desktop macOS only', () => {
    expect(deriveCapabilities('desktop', 'macos').overlaysNativeWindowControls).toBe(true)
    expect(deriveCapabilities('desktop', 'windows').overlaysNativeWindowControls).toBe(false)
    expect(deriveCapabilities('desktop', 'linux').overlaysNativeWindowControls).toBe(false)
    expect(deriveCapabilities('web', 'macos').overlaysNativeWindowControls).toBe(false)
  })

  it('draws the window controls on desktop Windows only', () => {
    expect(deriveCapabilities('desktop', 'windows').drawsWindowControls).toBe(true)
    // macOS keeps its traffic lights and Linux its GTK header.
    expect(deriveCapabilities('desktop', 'macos').drawsWindowControls).toBe(false)
    expect(deriveCapabilities('desktop', 'linux').drawsWindowControls).toBe(false)
    expect(deriveCapabilities('web', 'windows').drawsWindowControls).toBe(false)
  })

  it('uses native notifications on desktop, Android and iOS', () => {
    for (const os of ['macos', 'windows', 'linux'] as const) {
      expect(deriveCapabilities('desktop', os).notificationsManagedByOS).toBe(true)
    }
    expect(deriveCapabilities('mobile', 'android').notificationsManagedByOS).toBe(true)
    expect(deriveCapabilities('mobile', 'ios').notificationsManagedByOS).toBe(true)
    expect(deriveCapabilities('mobile', 'other').notificationsManagedByOS).toBe(false)
    expect(deriveCapabilities('web', 'android').notificationsManagedByOS).toBe(false)
  })

  it('uses native push on iOS only', () => {
    expect(deriveCapabilities('mobile', 'ios').usesNativePush).toBe(true)
    expect(deriveCapabilities('mobile', 'android').usesNativePush).toBe(false)
    expect(deriveCapabilities('web', 'ios').usesNativePush).toBe(false)
    expect(deriveCapabilities('desktop', 'macos').usesNativePush).toBe(false)
  })

  it('reserves taskbar attention for desktop Windows', () => {
    expect(deriveCapabilities('desktop', 'windows').canRequestWindowAttention).toBe(true)
    expect(deriveCapabilities('desktop', 'macos').canRequestWindowAttention).toBe(false)
    expect(deriveCapabilities('desktop', 'linux').canRequestWindowAttention).toBe(false)
    expect(deriveCapabilities('web', 'windows').canRequestWindowAttention).toBe(false)
  })

  it('offers the tray preference on desktop Windows and Linux only', () => {
    expect(deriveCapabilities('desktop', 'windows').canKeepInSystemTray).toBe(true)
    expect(deriveCapabilities('desktop', 'linux').canKeepInSystemTray).toBe(true)
    // macOS hides the window on close; there is nothing to configure.
    expect(deriveCapabilities('desktop', 'macos').canKeepInSystemTray).toBe(false)
  })

  it('withholds in-app updates from Linux, which updates through its distro', () => {
    expect(deriveCapabilities('desktop', 'macos').hasInAppUpdates).toBe(true)
    expect(deriveCapabilities('desktop', 'windows').hasInAppUpdates).toBe(true)
    expect(deriveCapabilities('desktop', 'linux').hasInAppUpdates).toBe(false)
    expect(deriveCapabilities('web', 'macos').hasInAppUpdates).toBe(false)
  })

  it('offers the graphics acceleration setting on Linux desktops only', () => {
    expect(deriveCapabilities('desktop', 'linux').hasGraphicsAccelerationSetting).toBe(true)
    expect(deriveCapabilities('desktop', 'macos').hasGraphicsAccelerationSetting).toBe(false)
    expect(deriveCapabilities('desktop', 'windows').hasGraphicsAccelerationSetting).toBe(false)
    expect(deriveCapabilities('web', 'linux').hasGraphicsAccelerationSetting).toBe(false)
  })

  it('treats every capability as a boolean the caller can read', () => {
    const desktop = deriveCapabilities('desktop', 'macos')
    for (const [key, value] of Object.entries(desktop)) {
      if (key === 'shell' || key === 'os') continue
      expect(typeof value, key).toBe('boolean')
    }
  })
})

describe('platform override', () => {
  afterEach(() => {
    resetPlatformDetection()
  })

  it('serves the override, then restores what was there before', () => {
    const before = platform()
    const restore = setPlatformForTesting({ shell: 'desktop', os: 'linux' })
    expect(platform().shell).toBe('desktop')
    expect(platform().hasInAppUpdates).toBe(false)
    restore()
    expect(platform()).toEqual(before)
  })

  it('accepts a full record for a host that no derivation produces', () => {
    const impossible: PlatformCapabilities = {
      ...deriveCapabilities('web', 'other'),
      nativeKeychain: true,
    }
    const restore = setPlatformForTesting(impossible)
    expect(platform().shell).toBe('web')
    expect(platform().nativeKeychain).toBe(true)
    restore()
  })
})

describe('experimental mobile shell', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    resetPlatformDetection()
  })

  it.each(['ios', 'android'] as const)('detects the native %s host before the first capability consumer', (os) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    vi.stubGlobal('__TAURI_OS_PLUGIN_INTERNALS__', { platform: os })
    resetPlatformDetection()

    expect(platform().shell).toBe('mobile')
    expect(platform().os).toBe(os)
    expect(platform().nativeXmppProxy).toBe(true)
    expect(platform().nativeKeychain).toBe(true)
    expect(platform().nativeOpenpgp).toBe(os === 'ios')
  })

  it.each(['macos', 'windows', 'linux', undefined])('preserves desktop capabilities with plugin platform %s', (os) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    vi.stubGlobal('__TAURI_OS_PLUGIN_INTERNALS__', os ? { platform: os } : undefined)
    resetPlatformDetection()

    expect(platform().shell).toBe('desktop')
    expect(platform().nativeKeychain).toBe(true)
    expect(platform().nativeOpenpgp).toBe(true)
    expect(platform().hasNativeConnectionKeepalive).toBe(true)
  })

  it.each(['ios', 'android'] as const)('enables only capabilities provided by the experimental %s host', (os) => {
    const granted = Object.entries(deriveCapabilities('mobile', os))
      .filter(([, value]) => value === true)
      .map(([key]) => key)
      .sort()

    expect(granted).toEqual([
      ...(os === 'ios' ? ['finishesWorkInBackground', 'followsSystemTextSize', 'hasDeepLinkEvents'] : []),
      ...(os === 'android' ? ['hasAndroidPushBridge'] : []),
      'hasStableInstallIdentity',
      'interceptsInAppNavigation',
      ...(os === 'ios' ? ['keychainSessionSecrets'] : ['keyNeedsSessionPassphrase']),
      ...(os === 'ios' ? ['nativeHaptics', 'nativeHttpFetch'] : []),
      // FLM-2167: Remember me keeps the password in native storage on both, so it survives process death without FAST.
      'nativeKeychain',
      ...(os === 'ios' ? ['nativeLocalStorage', 'nativeMediaCache', 'nativeOpenpgp', 'nativeUploads'] : []),
      'nativeXmppProxy',
      'notificationsManagedByOS',
      'opensLinksInSystemBrowser',
      ...(os === 'ios' ? ['publishesUnreadWidget', 'reducesLargePhotos', 'savesThroughShareSheet'] : []),
      'scrollInputAlwaysObserved',
      ...(os === 'ios' ? ['supportsKeyRotation'] : []),
      'suspendedInBackground',
      ...(os === 'ios' ? ['syncsNativeAppearance'] : ['syncsStatusBarAppearance']),
      ...(os === 'ios' ? ['usesNativePush'] : []),
    ])
  })
})

describe('native communication update capability', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    resetPlatformDetection()
  })

  it.each([true, undefined])('#1386 preserves capabilities for communication marker %s', (enabled) => {
    // The native version, not WebKit's frozen Mac user agent, determines widget availability.
    const version = '14.0'
    vi.stubGlobal('__TAURI_INTERNALS__', {})
    vi.stubGlobal('__TAURI_OS_PLUGIN_INTERNALS__', { platform: 'macos', version })
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })
    vi.stubGlobal('__FLUUX_COMMUNICATION__', enabled)
    resetPlatformDetection()
    const ordinary = deriveCapabilities('desktop', 'macos', version)
    expect(platform()).toEqual(ordinary)
  })
})
