import { connectionMinimumForSignIn, connectionMinimumRevision } from './utils/connectionMinimum'
import { startBadgeDiagnostics } from './utils/badgeDiagnostics'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { HashRouter } from 'react-router'
import { XMPPProvider } from '@fluux/sdk'
import { ThemeProvider } from './providers/ThemeProvider'
import { RenderLoopBoundary, RenderLoopWarningLayout } from './components/RenderLoopBoundary'
import { StorageOutdatedBanner } from './components/StorageOutdatedBanner'
import { GraphicsAccelerationBanner } from './components/GraphicsAccelerationBanner'
import { WindowControls } from './components/WindowControls'
import { ROUTER_USE_TRANSITIONS } from './config/routerTransitions'
import App from './App'
import './i18n'
import './index.css'

// Initialize global Tauri file drop listener immediately (before React renders)
import './utils/tauriFileDrop'
import { tauriProxyAdapter } from './utils/tauriProxyAdapter'
import { loadNativeMinimumLevels, waitForNativeLevels } from './utils/nativeMinimumLevels'
import { installIOSPolicyRetirement } from './platform/ios/notificationPreviews'
import { installBeforeInputGuard } from './utils/tauriInputFix'
import { logStartupCapabilities } from './utils/startupDiagnostics'
import { startStallSentinel } from './utils/stallSentinel'
import { startStoreDiagnostics } from './utils/storeDiagnostics'
import { installRoomActivationProfile } from './utils/installRoomActivationProfile'
import { startSlowMomentLogs } from './utils/startSlowMomentLogs'
import { installChatOpenTiming } from './utils/chatOpenTiming'
import { startRecountDeferralTally } from './utils/recountDeferralTally'
import { registerServiceWorker } from './utils/serviceWorkerUpdate'
import { requestPersistentStorage } from './utils/persistStorage'
import { sweepExpiredPassphrases } from '@fluux/openpgp-plugin'
import { prepareAccountEncryption } from './e2ee/sealedAccountIdentity'
import { requiresRoomOmemo } from './e2ee/roomOmemoPolicy'
import { assertPlaintextWithoutE2EE } from './e2ee/encryptionSendPolicy'
import { roomOmemoOffered, supportsOmemoEndpoint } from './e2ee/omemoAvailability'
import { E2EE_PLUGIN_IDS, configureAccountEncryption } from './e2ee/registerPlugins'
import { getReconnectIntent } from './utils/reconnectIntent'
import { captureWebLoginPrefill } from './utils/loginPrefillSources'
import { useLoginPrefillStore } from './stores/loginPrefillStore'
import { platform } from './platform'
import { streamManagementMaxSeconds } from './platform/capabilities'
import { detectWindowChrome } from './platform/windowChrome'
import { installMobileViewport } from './utils/mobileViewport'
import { installEdgeTop } from './utils/edgeTop'
import { installPaneMode } from './hooks/usePaneMode'
import { installScrollbarReveal } from './utils/scrollbarReveal'
import { installFocusRings } from './utils/focusRings'
import { installKeychainFastTokens } from './utils/keychainFastTokenStorage'


// Mark the desktop app on <html> (synchronously, before first paint) so CSS can
// exclude it from the mobile safe-area insets. On macOS the overlay title bar
// (titleBarStyle: "Overlay") makes WebKit report a non-zero top inset; applied to #root that inset pushes the whole app —
// including the AppBar that hosts the native traffic lights — down off the
// window's top edge, so the fixed-position dots read as too high in the bar.
// Desktop windows have no notch/home-indicator, so dropping the insets there is
// purely correct; the web PWA keeps them.
if (platform().shell === 'desktop') document.documentElement.dataset.tauri = 'true'
installEdgeTop()
installPaneMode()
void detectWindowChrome()
installMobileViewport()
installScrollbarReveal()
installFocusRings()
startBadgeDiagnostics()

// Enable native TCP/TLS proxy in Tauri unless explicitly disabled
const disableTcpProxy = localStorage.getItem('fluux:disable-tcp-proxy') === 'true'
const proxyAdapter =
  platform().nativeXmppProxy && !disableTcpProxy ? tauriProxyAdapter : undefined
// A numbered saved floor fails closed until the native build reports its levels, so the first
// render waits for that answer, but only briefly: the shell and No minimum recovery never depend on it.
const nativeLevelsKnown = proxyAdapter ? waitForNativeLevels(loadNativeMinimumLevels()) : Promise.resolve()
// A saved-floor change from sign-in must retire the iOS notification helpers before ChatLayout mounts.
installIOSPolicyRetirement()

// Register service worker only in browser (not Tauri).
// Tauri uses a custom protocol that doesn't support service workers.
// registerServiceWorker also wires auto-reload-on-update so deployed updates
// land without needing to reinstall an installed PWA (see serviceWorkerUpdate.ts).
if (platform().shell === 'web') {
  registerServiceWorker()
  // Purge any cached passphrases past their 24h expiry as early as possible
  // (covers reopen-after-24h and stale cross-account records).
  void sweepExpiredPassphrases()
}

// Where the webview may evict this origin's storage under pressure (web, and
// WKWebView on iOS), ask for it to be kept. Best-effort.
void requestPersistentStorage().then((persistent) => {
  if (!platform().storageIsDurable) console.info(`[Storage] Persistent: ${persistent}`)
})

// Web: capture any login-prefill params from the launch URL (e.g. a shared
// link) and stash them for LoginScreen to seed. Desktop uses the xmpp: deep
// link path instead. Runs once at boot, before React mounts.
if (platform().shell === 'web') {
  const webPrefill = captureWebLoginPrefill()
  if (webPrefill) {
    useLoginPrefillStore.getState().setPrefill(webPrefill)
  }
}

// Emergency reload shortcut (Cmd/Ctrl+Alt+Shift+R)
// Works outside React when the app is frozen due to render loops
document.addEventListener('keydown', (e) => {
  // Use e.code for reliable key detection regardless of Shift state
  // Also check e.key with lowercase for fallback compatibility
  const isRKey = e.code === 'KeyR' || e.key?.toLowerCase() === 'r'
  if ((e.metaKey || e.ctrlKey) && e.altKey && e.shiftKey && isRKey) {
    e.preventDefault()
    console.warn('[Emergency] Force reload triggered')
    window.location.reload()
  }
})

// Block control characters Tauri's macOS webview inserts on arrow-key boundary hits
installBeforeInputGuard()

// Freeze-triage diagnostics (log-only, forwarded to fluux.log in Tauri):
// engine capability line + main-thread stall sentinel.
logStartupCapabilities()
startStallSentinel()
startStoreDiagnostics()
installRoomActivationProfile()
startSlowMomentLogs()
if (__FLUUX_ANOMALY__ && platform().shell === 'desktop') installChatOpenTiming()

// Session totals for the unread recount's deferrals, so the XMPP console export can
// attribute a stale unread badge (#1211). Started before React renders: a deferral
// during startup catch-up is exactly the kind that needs counting.
startRecountDeferralTally()

// Auto-recover from dynamic import failures. Two failure modes share the
// same recovery path:
//  - Web: Vite's production build uses content-hashed chunk filenames, so a
//    tab open across a deploy may hold URLs that 404. Reloading picks up
//    fresh hashes.
//  - Tauri: chunks are served through the `tauri://localhost` custom
//    protocol (WKURLSchemeHandler on macOS). After wake-from-sleep or a
//    programmatic webview reload, the scheme handler can be transiently
//    unreachable — reloading straight away just hits the same failure.
//
// Vite dispatches 'vite:preloadError' when a preload link or import()
// fetch fails. The already-rejected import can't be resumed in place, so
// we still reload — but we probe the document URL with bounded backoff
// first, so the reload lands when the runtime is actually healthy again.
// Safeguard: at most one reload per 60s so a persistent failure surfaces
// instead of looping forever.
let preloadReloadPending = false
window.addEventListener('vite:preloadError', async (event) => {
  const KEY = 'fluux:preload-error-reload-at'
  const last = Number(sessionStorage.getItem(KEY) || '0')
  if (Date.now() - last < 60_000) return
  if (preloadReloadPending) return
  preloadReloadPending = true

  event.preventDefault()
  console.warn('[Fluux] Dynamic import failed, probing before reload:', event)

  const PROBE_DELAYS_MS = [150, 400, 800, 1500]
  const probeUrl = new URL(window.location.pathname, window.location.origin).href
  for (const delay of PROBE_DELAYS_MS) {
    await new Promise((r) => setTimeout(r, delay))
    try {
      const res = await fetch(probeUrl, { cache: 'reload' })
      if (res.ok) break
    } catch {
      // keep probing until the delay budget is exhausted
    }
  }

  sessionStorage.setItem(KEY, String(Date.now()))
  window.location.reload()
})

// Anomaly instrumentation. A `lazy` import inside a statically-false branch means
// Rollup does not merely skip the code — it never emits the chunk. See
// src/anomaly/gate.ts for the build matrix.
const AnomalyInstaller = __FLUUX_ANOMALY__
  ? React.lazy(() => import('./anomaly/AnomalyInstaller'))
  : null

const application = (
  <ThemeProvider>
    <RenderLoopWarningLayout>
      <HashRouter useTransitions={ROUTER_USE_TRANSITIONS}>
        <App />
      </HashRouter>
    </RenderLoopWarningLayout>
    <StorageOutdatedBanner />
    {platform().hasGraphicsAccelerationSetting && <GraphicsAccelerationBanner />}
  </ThemeProvider>
)

const renderApp = () => ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RenderLoopBoundary>
      <XMPPProvider
        debug={import.meta.env.DEV}
        proxyAdapter={proxyAdapter}
        getMinimumConnectionLevel={platform().shell !== 'web' ? connectionMinimumForSignIn : undefined}
        getMinimumConnectionRevision={platform().shell !== 'web' ? connectionMinimumRevision : undefined}
        streamManagementMaxSeconds={streamManagementMaxSeconds(platform())}
        shouldAutoReconnect={() => getReconnectIntent() === 'active'}
        e2eePlugins={E2EE_PLUGIN_IDS}
        configureE2EE={configureAccountEncryption}
        requiresRoomOmemo={roomOmemoOffered() ? requiresRoomOmemo : undefined}
        prepareAccountEncryption={supportsOmemoEndpoint() ? prepareAccountEncryption : undefined}
        assertPlaintextWithoutE2EE={assertPlaintextWithoutE2EE}
      >
        {/* Keep the provider mounted while translations or lazy modules load. */}
        <React.Suspense fallback={null}>
          {AnomalyInstaller ? <AnomalyInstaller>{application}</AnomalyInstaller> : application}
        </React.Suspense>
      </XMPPProvider>
    </RenderLoopBoundary>
    {/* Outside the boundary: the window must stay closable when the app tree
        has crashed. */}
    <WindowControls />
  </React.StrictMode>,
)

void installKeychainFastTokens()
  .catch((error) => console.error('[Fluux] Keychain: FAST tokens unavailable:', error))
  .finally(() => void nativeLevelsKnown.then(renderApp))
