/**
 * What this build of Fluux can do, as a value rather than a runtime probe.
 *
 * Asking `isTauri()` at each decision point reads as one
 * question but is at least six: whether there is an OS keychain, whether links
 * open in the system browser, whether the window can ask for attention. Some
 * answers already diverge — in-app updates are desktop-except-Linux, the tray
 * preference is desktop-on-Windows-and-Linux, taskbar attention is
 * desktop-on-Windows-only — so the codebase already carries a capability model,
 * spelled as boolean algebra over `isTauri()`, `isWindows()` and `isLinux()` at
 * every site that needs one.
 *
 * Naming the capabilities puts that model in one place. A call site says WHY it
 * branches, so a reader can tell what a new target would have to provide, and a
 * test can grant one capability without pretending to be a whole platform.
 *
 * Add a member when a call site asks a question none of the existing ones
 * answers. Do not add a member that just means "is desktop" — that is
 * {@link PlatformCapabilities.shell}, and reaching for it is the signal that
 * the branch has not been understood yet.
 *
 * @packageDocumentation
 * @module Platform
 */

/** Which shell the UI is running inside. */
export type PlatformShell = 'desktop' | 'web' | 'mobile'

/** Host operating system, as far as the shell can tell. */
export type PlatformOS = 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'other'

export interface PlatformCapabilities {
  readonly shell: PlatformShell
  readonly os: PlatformOS

  /** XMPP can use the native WebSocket-to-TCP/TLS bridge. */
  readonly nativeXmppProxy: boolean

  /**
   * Credentials live in the OS keychain instead of browser storage. On Android
   * that is a file sealed with an Android Keystore key.
   */
  readonly nativeKeychain: boolean
  /**
   * localStorage keys live in native storage, because the webview may evict
   * its own. Keys describing the IndexedDB cache stay in the webview.
   */
  readonly nativeLocalStorage: boolean
  /** OpenPGP runs natively, with its key unlocked by a secret in the OS keychain. */
  readonly nativeOpenpgp: boolean
  /** The FAST token lives in the OS keychain instead of browser storage. */
  readonly keychainSessionSecrets: boolean
  /** Attachments are saved through a native file dialog, not a download link. */
  readonly nativeDownloads: boolean
  /**
   * Files leave the app through the system share sheet (save to Photos or Files, send to another
   * app) rather than a save dialog or a download link.
   */
  readonly savesThroughShareSheet: boolean
  /** Media is cached on the filesystem instead of in CacheStorage. */
  readonly nativeMediaCache: boolean
  /** Images can be read from the system clipboard through the OS. */
  readonly nativeClipboardImages: boolean
  /** Files can be dropped onto the window through the OS, not the DOM. */
  readonly nativeFileDrop: boolean
  /** Notification icons must be file paths rather than blob URLs. */
  readonly notificationsNeedFileUrls: boolean
  /** External links are handed to the system browser rather than a new tab. */
  readonly opensLinksInSystemBrowser: boolean
  /** In-app link clicks must be intercepted before the webview navigates. */
  readonly interceptsInAppNavigation: boolean
  /** HTTP requests can bypass CORS through the native side. */
  readonly nativeHttpFetch: boolean
  /** The window can ask the OS for the user's attention. */
  readonly canRequestWindowAttention: boolean
  /** Closing the window can be redirected to a system tray. */
  readonly canKeepInSystemTray: boolean
  /** The app updates itself rather than through a package manager or store. */
  readonly hasInAppUpdates: boolean
  /**
   * Storage survives without asking the browser to keep it.
   *
   * False on web, where the origin can be evicted under storage pressure and
   * the app must request persistence.
   */
  readonly storageIsDurable: boolean
  /**
   * The install has one stable identity across restarts.
   *
   * True on desktop, where a single app instance owns its XMPP resource. On
   * web every tab is an independent client, so the resource is per-session.
   */
  readonly hasStableInstallIdentity: boolean

  // ----- Encryption -----

  /**
   * The secret key sits in browser storage and a passphrase unlocks it for the
   * session, rather than living in the OS keychain.
   *
   * Drives the unlock prompt, the remember-passphrase choice, and the
   * "locked" state the settings pane shows.
   */
  readonly keyNeedsSessionPassphrase: boolean
  /**
   * Key rotation is offered.
   *
   * Tracks the plugin behind the shell rather than the host itself: the web
   * build runs openpgp.js v6, whose rotation is deferred. Move this off the
   * platform record once the two plugins agree.
   */
  readonly supportsKeyRotation: boolean

  // ----- Notifications -----

  /**
   * Notification permission is granted and revoked through the OS.
   */
  readonly notificationsManagedByOS: boolean
  /** Push arrives over Web Push rather than the OS notification centre. */
  readonly usesWebPush: boolean
  /**
   * Push arrives through the platform push service (APNs), registered with an
   * XMPP push app server (XEP-0357).
   */
  readonly usesNativePush: boolean
  readonly hasAndroidPushBridge: boolean
  /** The app writes the unread list an Apple home-screen or desktop widget shows. */
  readonly publishesUnreadWidget: boolean
  /** Accepted gestures can use UIKit feedback generators. */
  readonly nativeHaptics: boolean

  // ----- Window and process -----

  /**
   * The OS paints its window controls over the content, so the app must
   * reserve room for them. macOS only.
   */
  readonly overlaysNativeWindowControls: boolean
  /**
   * The window is built without a native frame, so the app draws minimize,
   * maximize and close itself. Windows only: Linux keeps its GTK header.
   *
   * States how the build configures the window, not what the window reports:
   * `useCustomWindowChrome` confirms the frame is really absent before
   * anything is drawn.
   */
  readonly drawsWindowControls: boolean
  /**
   * The user can choose whether the webview draws with the graphics card. The
   * other desktop webviews always do; WebKitGTK can fail to start that way.
   */
  readonly hasGraphicsAccelerationSetting: boolean
  /**
   * The webview paints on the CPU unless the user turns graphics acceleration on,
   * so blurs and large soft shadows are redone in software on every repaint.
   * Desktop Linux only: the shell turns off WebKitGTK's accelerated compositing.
   */
  readonly rendersWithoutGpu: boolean
  /** The app is launched from a command line and can be passed flags. */
  readonly hasCommandLineFlags: boolean
  /** Diagnostic logs are written to files the user can open. */
  readonly hasNativeLogFiles: boolean
  /**
   * Several instances can share one storage origin, so they must agree on
   * which of them owns the session.
   *
   * True on web, where every tab is an instance.
   */
  readonly needsTabCoordination: boolean

  // ----- Connection -----

  /**
   * Keepalive is driven outside the JS event loop, so the SDK's own Stream
   * Management interval would be redundant — and, unlike the native timer, is
   * subject to background throttling.
   */
  readonly hasNativeConnectionKeepalive: boolean
  /**
   * The webview must be reloaded before a second login in the same process.
   *
   * A WebKit/wry limitation: a websocket opened after a prior session's
   * teardown does not connect until the context is recreated
   * (tauri-apps/wry#184).
   */
  readonly needsWebviewReloadBeforeRelogin: boolean
  /**
   * The webview can come back from a long machine sleep with a dead socket and
   * stalled timers, so a wake past a threshold is recovered by reloading.
   */
  readonly webviewStallsAfterSleep: boolean
  /**
   * The OS suspends the app in the background: its timers stop and its socket
   * may be closed, while the network stays up. A return to the foreground is
   * the wake, so it is checked at once rather than through sleep detection.
   */
  readonly suspendedInBackground: boolean
  /**
   * The OS grants a limited time after the app leaves the foreground, on
   * request, to finish sending messages and files before it is suspended.
   */
  readonly finishesWorkInBackground: boolean

  // ----- Shell integration -----

  /** The OS reports how long the user has been idle. */
  readonly hasOSIdleDetection: boolean
  /** Deep links arrive as shell events rather than as a page load. */
  readonly hasDeepLinkEvents: boolean
  /** Window fullscreen state is owned by the shell, not the Fullscreen API. */
  readonly hasWindowFullscreenEvents: boolean
  /** The shell draws a title bar that follows the app's light/dark theme. */
  readonly syncsNativeTitleBarTheme: boolean
  /**
   * Native views drawn over the app, such as the app-switcher privacy cover,
   * follow the app's light/dark theme once told, not only the system's.
   */
  readonly syncsNativeAppearance: boolean
  /** The status bar's clock and icons follow the app's light/dark theme once told, not only the system's. */
  readonly syncsStatusBarAppearance: boolean
  /** The unread count goes on a dock or taskbar badge. */
  readonly hasNativeAppBadge: boolean
  /**
   * Every scroll the reader makes starts with an input event the app observes (touch), so
   * scrolling that arrives without one comes from the engine.
   */
  readonly scrollInputAlwaysObserved: boolean
  /** A native context menu opens on right-click unless suppressed. */
  readonly hasNativeContextMenu: boolean
  /** Uploads are streamed by the native side rather than by fetch. */
  readonly nativeUploads: boolean
  /**
   * Large JPEG and HEIF photos are reduced natively before sending, with the
   * original still available. iOS only for now (FLM-22).
   */
  readonly reducesLargePhotos: boolean
  /** The local MCP bridge server can run. */
  readonly hasMcpBridge: boolean
  /**
   * Text starts from the size the user set for the OS (Dynamic Type on iOS),
   * and the app's own font size scales it.
   */
  readonly followsSystemTextSize: boolean
}

/**
 * Derive the capability record from a shell and an OS.
 *
 * Pure, so a test can build any combination — including ones no real host
 * produces — without touching globals.
 */
export function deriveCapabilities(shell: PlatformShell, os: PlatformOS, osVersion?: string): PlatformCapabilities {
  const desktop = shell === 'desktop'
  const native = desktop || shell === 'mobile'
  const web = shell === 'web'
  const ios = shell === 'mobile' && os === 'ios'
  const nativeOpenpgp = desktop || ios
  return {
    shell,
    os,
    nativeXmppProxy: desktop || (shell === 'mobile' && (os === 'ios' || os === 'android')),
    nativeKeychain: desktop || (shell === 'mobile' && (os === 'ios' || os === 'android')),
    nativeLocalStorage: ios,
    nativeOpenpgp,
    keychainSessionSecrets: shell === 'mobile' && os === 'ios',
    nativeDownloads: desktop,
    nativeMediaCache: desktop || ios,
    savesThroughShareSheet: ios,
    nativeClipboardImages: desktop,
    nativeFileDrop: desktop,
    notificationsNeedFileUrls: desktop,
    opensLinksInSystemBrowser: native,
    interceptsInAppNavigation: native,
    nativeHttpFetch: desktop || ios,
    // Windows is the only host with a taskbar attention request behind it.
    canRequestWindowAttention: desktop && os === 'windows',
    // macOS hides the window on close instead; there is no tray preference.
    canKeepInSystemTray: desktop && (os === 'windows' || os === 'linux'),
    // Linux desktops update through the distro package manager.
    hasInAppUpdates: desktop && os !== 'linux',
    storageIsDurable: desktop,
    hasStableInstallIdentity: native,

    // Encryption. The native engine keeps the key's secret in the OS keychain,
    // so nothing has to be unlocked per session there.
    keyNeedsSessionPassphrase: !nativeOpenpgp,
    supportsKeyRotation: nativeOpenpgp,

    // Notifications.
    notificationsManagedByOS: desktop || (shell === 'mobile' && (os === 'android' || os === 'ios')),
    usesWebPush: web,
    nativeHaptics: ios,
    usesNativePush: shell === 'mobile' && os === 'ios',
    hasAndroidPushBridge: shell === 'mobile' && os === 'android',
    publishesUnreadWidget: (shell === 'mobile' && os === 'ios') || (shell === 'desktop' && os === 'macos' && (osVersion === undefined || Number(osVersion.split('.')[0]) >= 14)),

    // Window and process. macOS overlays its window controls on the content,
    // Windows has no native frame at all, Linux keeps a native title bar.
    overlaysNativeWindowControls: desktop && os === 'macos',
    drawsWindowControls: desktop && os === 'windows',
    hasGraphicsAccelerationSetting: desktop && os === 'linux',
    rendersWithoutGpu: desktop && os === 'linux',
    hasCommandLineFlags: desktop,
    hasNativeLogFiles: desktop,
    // Every browser tab is an instance sharing one origin.
    needsTabCoordination: web,

    // Connection.
    hasNativeConnectionKeepalive: desktop,
    needsWebviewReloadBeforeRelogin: desktop,
    webviewStallsAfterSleep: desktop,
    suspendedInBackground: shell === 'mobile',
    finishesWorkInBackground: ios,

    // Shell integration.
    hasOSIdleDetection: desktop,
    hasDeepLinkEvents: desktop || ios,
    hasWindowFullscreenEvents: desktop,
    syncsNativeTitleBarTheme: desktop,
    syncsNativeAppearance: ios,
    syncsStatusBarAppearance: shell === 'mobile' && os === 'android',
    hasNativeAppBadge: desktop,
    scrollInputAlwaysObserved: shell === 'mobile',
    hasNativeContextMenu: desktop,
    nativeUploads: desktop || ios,
    reducesLargePhotos: ios,
    hasMcpBridge: desktop,
    followsSystemTextSize: ios,
  }
}

/** Stream Management resumption request for the standard window: ten minutes. */
const SM_RESUME_STANDARD_SECONDS = 600
/** Provisional native-iOS request: suspended apps may be away overnight. */
const SM_RESUME_NATIVE_IOS_SECONDS = 24 * 60 * 60

/**
 * How long to ask the server to keep a dropped XMPP session resumable (XEP-0198).
 *
 * Only the native iOS/iPadOS app asks for a day; iOS browsers, Android and
 * desktop keep ten minutes. Read from the platform record, not the user agent.
 */
export function streamManagementMaxSeconds(host: Pick<PlatformCapabilities, 'shell' | 'os'>): number {
  return host.shell === 'mobile' && host.os === 'ios' ? SM_RESUME_NATIVE_IOS_SECONDS : SM_RESUME_STANDARD_SECONDS
}
