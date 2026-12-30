import { installRoomActivationProfile } from './utils/installRoomActivationProfile'
import { startSlowMomentLogs } from './utils/startSlowMomentLogs'
import { installChatOpenTiming } from './utils/chatOpenTiming'
import { enableSlowMomentSampling } from './components/conversation/slowMomentSwitch'
import { startBadgeDiagnostics } from './utils/badgeDiagnostics'
import { ShareInbox } from './components/ShareInbox'
import { demoShareInbox } from './demo/shareInbox'
/**
 * Demo entry point — renders the full Fluux UI with realistic fake data.
 *
 * Access via /demo.html in the dev server or production build.
 * No XMPP server required.
 *
 * URL parameters:
 *   ?tutorial=false  — disable tutorial tooltips (for video recording)
 *   ?scene=showcase  — curated marketing data instead of the test fixture
 *   ?strict=false    — use a non-replaying mount for release lifecycle checks
 */

import React from 'react'
import ReactDOM from 'react-dom/client'
import { HashRouter } from 'react-router'
import { XMPPProvider, E2EEManager, InMemoryStorageBackend, pinnedStore, subscribeDiagnostics } from '@fluux/sdk'
import { DemoClient, setDemoStorageScope, setResidentWindowSize } from '@fluux/sdk/demo'
import { adminStore, cacheMigrationStore, chatStore, connectionStore, eventsStore, ignoreStore, roomStore, savedStore } from '@fluux/sdk/stores'
import { DemoOpenPGPPlugin } from './demo/DemoOpenPGPPlugin'
import { createDemoSasResponder } from './demo/demoSasResponder'
import { ThemeProvider } from './providers/ThemeProvider'
import { useThemeStore } from './stores/themeStore'
import { useSettingsStore } from './stores/settingsStore'
import { useToastStore } from './stores/toastStore'
import { useArrivalJumpStore } from './stores/arrivalJumpStore'
import { useEncryptionSettingsStore } from './stores/encryptionSettingsStore'
import { setOpenPGPTrustView, type OpenPGPTrustView } from './e2ee/openpgpTrustView'
import { setSessionPassphrase, clearSessionPassphrase } from '@fluux/openpgp-plugin'
import { RenderLoopBoundary, RenderLoopWarningLayout } from './components/RenderLoopBoundary'
import { StorageOutdatedBanner } from './components/StorageOutdatedBanner'
import { WindowControls } from './components/WindowControls'
import { ROUTER_USE_TRANSITIONS } from './config/routerTransitions'
import { DemoTutorialProvider } from './demo/tutorial/DemoTutorialProvider'
import { ROOM_OMEMO_PREFIX } from './e2ee/roomOmemoPolicy'
import { ROOM_JID } from './demo/constants'
import { buildDemoData, buildDemoAnimation } from './demo/demoData'
import { buildShowcaseData, seedShowcaseSaved, SHOWCASE_SELF_NAME } from './demo/showcase'
import { DESIGN_ROOM, EMMA } from './demo/showcase/constants'
import { getDiscoverableRooms } from './demo/rooms'
import { parseStressParam, installPerfHarness } from './demo/perfHarness'
import { startRecountDeferralTally } from './utils/recountDeferralTally'
import { installDemoLoadOlder, seedStressConversation } from './demo/demoLoadOlder'
import App from './App'
import i18n from './i18n'
import './index.css'
import { installDesktopUpdateFixture } from './demo/desktopUpdateFixture'
import { installNotificationSettingsFixture } from './demo/notificationSettingsFixture'
import { setPlatformForTesting } from './platform'
import { ShellSettledProbe } from './demo/shellSettledProbe'
import { installMobileViewport } from './utils/mobileViewport'
import { installEdgeTop } from './utils/edgeTop'
import { installPaneMode } from './hooks/usePaneMode'
import { installScrollbarReveal } from './utils/scrollbarReveal'
import { installFocusRings } from './utils/focusRings'
import { useAdvancedModeStore } from './stores/advancedModeStore'
import { loadNativeMinimumLevels } from './utils/nativeMinimumLevels'

installEdgeTop()
installPaneMode()
installMobileViewport()
installScrollbarReveal()
installFocusRings()

// Parse URL parameters
const params = new URLSearchParams(window.location.search)
// The showcase scene has no tutorial or scripted animation: both are written
// against the default fixture's contacts and rooms.
const showcaseScene = params.get('scene') === 'showcase'
const tutorialEnabled = !showcaseScene && params.get('tutorial') !== 'false'

// Query-param seam: ?window=N shrinks the sliding-window bound (default 5000) BEFORE any seeding,
// so the scroll-invariants e2e can exercise the slide / load-newer / jump-to-latest paths with a
// few hundred messages instead of 5000+ (reaching the real cap by scrolling would take ~100 loads).
const windowParam = Number(params.get('window'))
if (Number.isFinite(windowParam) && windowParam > 0) {
  setResidentWindowSize(windowParam)
}

// Clear all persisted state to prevent stale data from real/previous sessions.
// Demo uses its own transient state — we don't want leftover data from the
// real app or from a previous demo reload.
const DEMO_STORAGE_PREFIXES = ['fluux:', 'fluux-', 'xmpp-']
for (const key of Object.keys(localStorage)) {
  if (key.startsWith(ROOM_OMEMO_PREFIX)) continue
  if (DEMO_STORAGE_PREFIXES.some(prefix => key.startsWith(prefix))) {
    localStorage.removeItem(key)
  }
}
startBadgeDiagnostics()

// Explicit values survive the demo's storage reset so browser journeys can
// exercise both timeline paths even when the production default changes.
const virtualizeParam = params.get('virt')
if (virtualizeParam === '1' || virtualizeParam === '0') {
  localStorage.setItem('fluux:flags:enableMessageVirtualization', String(virtualizeParam === '1'))
}
// Query-param seam: ?slowMoments=1 turns on the slow-moment log lines, which only desktop builds
// write by default.
// Held in memory, so it never carries over to an app load on the same origin.
if (params.get('slowMoments') === '1') {
  enableSlowMomentSampling()
}
installRoomActivationProfile('demo')
startSlowMomentLogs()
if (__FLUUX_ANOMALY__ && params.get('chatOpenTiming') === '1') installChatOpenTiming()

// Query-param seam: ?density=compact/comfortable drives the store via setDensityMode
// so the avatar size (store-driven) and the CSS spacing (data-density attribute, set
// by the useDensity hook) both reflect the requested density. setDensityMode also
// persists 'fluux-density' internally. Used by the screenshot harness
// (e2e/screenshots.ts) to render the compact conversation-list scene.
const densityParam = params.get('density')
if (densityParam === 'compact' || densityParam === 'comfortable') {
  // Drive the store directly (the store is already created by this point via the import)
  useSettingsStore.getState().setDensityMode(densityParam)
}
// Demo mode is silent by default: the scripted animation and automated runs (screenshots,
// e2e, agent-driven checks) deliver messages continuously, and the notification "ding" on
// every arrival is noise. Pass ?sound=true to hear it (or flip the toggle in Settings).
// setState (not setSoundEnabled) so we don't write 'fluux-sound' — demo.html and the real
// app share a localStorage origin, and the demo must not change the app's saved preference.
useSettingsStore.setState({ soundEnabled: params.get('sound') === 'true' })

// Clear IndexedDB caches (async, best-effort)
indexedDB.deleteDatabase('fluux-message-cache')
indexedDB.deleteDatabase('fluux-avatar-cache')

// Create demo client and populate stores synchronously before first render
const demoData = showcaseScene ? buildShowcaseData() : buildDemoData()
const demoAnimation = showcaseScene ? [] : buildDemoAnimation()

if (params.get('perf') === '1' && params.has('cachedChats')) setDemoStorageScope(demoData.self.jid)
const demoClient = new DemoClient()
demoClient.populateDemo(demoData)
// Exercise the unavailable-plugin state without simulating encryption in the web demo.
if (params.get('roomOmemo') === '1') {
  setDemoStorageScope(demoData.self.jid)
  roomStore.getState().updateRoom(ROOM_JID, { isPrivate: true, isNonAnonymous: true, omemoEligible: true })
}
if (showcaseScene) {
  connectionStore.getState().setOwnNickname(SHOWCASE_SELF_NAME)
  seedShowcaseSaved(demoData)
  // Keep the showcase defaults in memory so booting the demo writes no pin preferences.
  pinnedStore.setState({
    pins: [{ jid: EMMA, kind: 'chat' }, { jid: DESIGN_ROOM, kind: 'room' }],
  })
}
demoClient.setDiscoverableRooms(getDiscoverableRooms())
// Make MAM scroll-up ("load older") prepend synthetic older messages in demo mode, so the
// prepend-anchor scroll restore can be exercised without a server.
installDemoLoadOlder(demoClient)

/**
 * e2e seam. The Playwright harnesses wait on this instead of sleeping for a fixed
 * settle delay: the seeding duration is driven by messagesPerRoom/msgStepMs, so any
 * constant is either wasted time on a fast boot or too short on a slow one.
 */
function markDemoReady(): void {
  ;(window as Window & { __fluuxDemoReady?: boolean }).__fluuxDemoReady = true
}

const stressScenario = parseStressParam(params)
if (stressScenario) {
  // Defer so the first paint happens before the load starts.
  setTimeout(() => {
    const stress = demoClient.runStressScenario(stressScenario)
    // Also seed an immediately-virtualized 1:1 (stress-contact@...) so MAM scroll-up /
    // prepend-anchor restore can be tested in chats too, not just rooms.
    // Synchronous, so the room scenario is the only thing left to wait on.
    seedStressConversation(stressScenario.messagesPerRoom ?? 150)
    void stress.done.then(markDemoReady)
    if (stressScenario.activate) {
      // After seeding finishes, navigate into the first seeded room to surface the
      // switch-mount cost. Room JIDs are `stress-<i>@conference.<domain>` (see
      // buildStressEvents); conferenceService = `conference.${self.domain}`.
      const roomJid = `stress-0@conference.${demoData.self.domain}`
      const target = '#/rooms/' + encodeURIComponent(roomJid)
      const seedMs = (stressScenario.messagesPerRoom ?? 0) * (stressScenario.msgStepMs ?? 10) + 300
      // Re-assert the hash for a few seconds: the app runs its own default-route
      // navigation on startup which would otherwise clobber a single early set.
      setTimeout(() => {
        let tries = 0
        const id = setInterval(() => {
          if (window.location.hash !== target) window.location.hash = target
          if (++tries >= 12) clearInterval(id)
        }, 250)
      }, seedMs)
    }
  }, 500)
} else {
  // Nothing to seed: the demo is ready as soon as it mounts. Harnesses still wait
  // for the nav to appear first, so this is never observed before React renders.
  markDemoReady()
}

const perfParam = params.get('perf')
if (perfParam !== null && perfParam !== '0' && perfParam !== 'false') {
  // ?perf=1 installs the cheap detector-tally harness + baseline scenario drivers.
  // ?perf=scan additionally loads react-scan for per-component attribution.
  void installPerfHarness({ scan: perfParam === 'scan' || params.get('scan') === '1' })
}

// Seed E2EE state so the encryption badge is visible on Ava's conversation.
// URL param ?e2ee=conflict starts with no local key to trigger IdentityChoiceDialog.
const forceConflict = params.get('e2ee') === 'conflict'
const recoveryRequested = params.get('e2ee') === 'recovery'
const demoRegistration = (async () => {
  const recoveryFixture = recoveryRequested ? (await import('./demo/BackupRecoveryFixture')).createBackupRecoveryFixture() : null
  recoveryFixture?.attachPepReader(demoClient)
  recoveryFixture?.attachTransitions(demoClient)
  const demoOpenpgpPlugin = recoveryFixture?.plugin ?? new DemoOpenPGPPlugin({ forceConflict })
  const noopXmpp = { sendStanza: async () => {}, queryDisco: async () => ({ features: [], identities: [] }), publishPEP: async () => {}, retractPEP: async () => {}, deletePEP: async () => {}, queryPEP: async () => [] as any[], subscribePEP: () => ({ unsubscribe: () => {} }) }
  const liveDemo = demoOpenpgpPlugin instanceof DemoOpenPGPPlugin ? createDemoSasResponder(demoOpenpgpPlugin) : null
  demoClient.e2ee = liveDemo?.local ?? new E2EEManager({ storage: new InMemoryStorageBackend(), xmpp: recoveryFixture?.xmpp ?? noopXmpp, account: { jid: 'you@fluux.chat' } })
  // The demo builds its manager directly, so it misses XMPPClient's callback
  // wiring. Mirror the one that drives deferred-decrypt retries after a key
  // restore (see XMPPClient.setupE2EEManagerCallbacks).
  demoClient.e2ee.onKeyUnlocked(() => demoClient.notifyE2EEKeyUnlocked())
  if (liveDemo) await liveDemo.ready
  else await demoClient.e2ee.register(demoOpenpgpPlugin)
  // As registerE2EEPlugins does: the app reads trust decisions from the plugin.
  setOpenPGPTrustView(demoOpenpgpPlugin as unknown as OpenPGPTrustView, demoClient.e2ee)
  useEncryptionSettingsStore.getState().setOpenpgpEnabled(true)
  useEncryptionSettingsStore.getState().notifyPluginRegistered()
  if (recoveryFixture) {
    await recoveryFixture.seedPending()
    if (demoOpenpgpPlugin.getOwnFingerprint()) await demoClient.retryPendingDecrypts()
  }
})()
setSessionPassphrase('demo')

// Expose demo client and stores for automation (screenshot scripts, testing)
;(window as any).__clearSessionPassphrase = clearSessionPassphrase
;(window as any).__demoClient = demoClient
// The SDK's diagnostic channel is module-scoped, so automation reaches it here
// rather than through the client.
;(window as any).__fluuxDiagnostics = subscribeDiagnostics
;(window as any).__adminStore = adminStore
;(window as any).__roomStore = roomStore
;(window as any).__chatStore = chatStore
;(window as any).__savedStore = savedStore
;(window as any).__connectionStore = connectionStore
;(window as any).__eventsStore = eventsStore
;(window as any).__arrivalJumpStore = useArrivalJumpStore
;(window as any).__toastStore = useToastStore
;(window as unknown as { __cacheMigrationStore: typeof cacheMigrationStore }).__cacheMigrationStore = cacheMigrationStore
;(window as any).__themeStore = useThemeStore
;(window as any).__settingsStore = useSettingsStore
;(window as any).__i18n = i18n
;(window as any).__installNotificationSettingsFixture = installNotificationSettingsFixture
;(window as any).__setPlatformForTesting = setPlatformForTesting
;(window as any).__advancedModeStore = useAdvancedModeStore
;(window as any).__loadNativeMinimumLevels = loadNativeMinimumLevels
;(window as any).__installDesktopUpdateFixture = installDesktopUpdateFixture

// Seed admin store so the Admin panel is accessible in demo
adminStore.getState().setIsAdmin(true)
adminStore.getState().setVhosts(['fluux.chat'])
adminStore.getState().setSelectedVhost('fluux.chat')
adminStore.getState().setCommands([
  // User management (XEP-0133)
  { node: 'http://jabber.org/protocol/admin#add-user', name: 'Add a User', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#delete-user', name: 'Delete User', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#disable-user', name: 'Disable User', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#reenable-user', name: 'Re-Enable User', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#end-user-session', name: 'End User Session', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#change-user-password', name: 'Change User Password', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#get-user-roster', name: 'Get User Roster', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#get-user-lastlogin', name: 'Get User Last Login', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#user-stats', name: 'Get User Statistics', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#get-registered-users-list', name: 'Get Registered Users', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#get-online-users-list', name: 'Get Online Users', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#get-active-users', name: 'Get Active Users', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#get-idle-users', name: 'Get Idle Users', category: 'user' },
  { node: 'http://jabber.org/protocol/admin#get-disabled-users-list', name: 'Get Disabled Users', category: 'user' },
  // API commands (ejabberd-specific)
  { node: 'api-commands/ban_account', name: 'Ban Account', category: 'user' },
  { node: 'api-commands/unban_account', name: 'Unban Account', category: 'user' },
  { node: 'api-commands/check_account', name: 'Check Account', category: 'user' },
  { node: 'api-commands/check_password', name: 'Check Password', category: 'user' },
  { node: 'api-commands/registered_users', name: 'Registered Users', category: 'user' },
  { node: 'api-commands/kick_user', name: 'Kick User', category: 'user' },
  { node: 'api-commands/kick_session', name: 'Kick Session', category: 'user' },
  { node: 'api-commands/user_info', name: 'User Info', category: 'user' },
  { node: 'api-commands/user_sessions_info', name: 'User Sessions Info', category: 'user' },
  // Statistics
  { node: 'http://jabber.org/protocol/admin#get-registered-users-num', name: 'Registered Users Count', category: 'stats' },
  { node: 'http://jabber.org/protocol/admin#get-online-users-num', name: 'Online Users Count', category: 'stats' },
  { node: 'http://jabber.org/protocol/admin#get-active-users-num', name: 'Active Users Count', category: 'stats' },
  { node: 'http://jabber.org/protocol/admin#get-idle-users-num', name: 'Idle Users Count', category: 'stats' },
  { node: 'http://jabber.org/protocol/admin#get-disabled-users-num', name: 'Disabled Users Count', category: 'stats' },
  { node: 'api-commands/stats', name: 'Server Stats', category: 'stats' },
  { node: 'api-commands/status', name: 'Server Status', category: 'stats' },
  { node: 'api-commands/server_info', name: 'Server Info', category: 'stats' },
  { node: 'api-commands/server_version', name: 'Server Version', category: 'stats' },
  // Announcements
  { node: 'http://jabber.org/protocol/admin#announce', name: 'Send Announcement to Online Users', category: 'announcement' },
  { node: 'http://jabber.org/protocol/admin#announce-all', name: 'Send Announcement to All Users', category: 'announcement' },
  { node: 'http://jabber.org/protocol/admin#set-motd', name: 'Set Message of the Day', category: 'announcement' },
  { node: 'http://jabber.org/protocol/admin#edit-motd', name: 'Update Message of the Day', category: 'announcement' },
  { node: 'http://jabber.org/protocol/admin#delete-motd', name: 'Delete Message of the Day', category: 'announcement' },
  { node: 'api-commands/send_message', name: 'Send Message', category: 'announcement' },
  { node: 'api-commands/send_direct_invitation', name: 'Send Direct Invitation', category: 'announcement' },
  // Room management
  { node: 'api-commands/create_room', name: 'Create Room', category: 'other' },
  { node: 'api-commands/destroy_room', name: 'Destroy Room', category: 'other' },
  { node: 'api-commands/change_room_option', name: 'Change Room Option', category: 'other' },
  { node: 'api-commands/get_room_options', name: 'Get Room Options', category: 'other' },
  { node: 'api-commands/get_room_affiliations', name: 'Get Room Affiliations', category: 'other' },
  { node: 'api-commands/set_room_affiliation', name: 'Set Room Affiliation', category: 'other' },
  { node: 'api-commands/get_room_occupants', name: 'Get Room Occupants', category: 'other' },
  { node: 'api-commands/get_room_occupants_number', name: 'Get Room Occupants Number', category: 'other' },
  { node: 'api-commands/muc_online_rooms', name: 'Online Rooms', category: 'other' },
  { node: 'api-commands/muc_online_rooms_count', name: 'Online Rooms Count', category: 'other' },
  { node: 'api-commands/rooms_empty_list', name: 'Empty Rooms List', category: 'other' },
  // Other
  { node: 'api-commands/change_password', name: 'Change Password', category: 'other' },
  { node: 'api-commands/get_vcard', name: 'Get vCard', category: 'other' },
  { node: 'api-commands/set_vcard', name: 'Set vCard', category: 'other' },
  { node: 'api-commands/oauth_issue_token', name: 'Issue OAuth Token', category: 'other' },
  { node: 'api-commands/oauth_list_tokens', name: 'List OAuth Tokens', category: 'other' },
  { node: 'api-commands/oauth_revoke_token', name: 'Revoke OAuth Token', category: 'other' },
  { node: 'http://jabber.org/protocol/admin#restart', name: 'Restart Service', category: 'other' },
  { node: 'http://jabber.org/protocol/admin#shutdown', name: 'Shutdown Service', category: 'other' },
  { node: 'ping', name: 'Ping', category: 'other' },
])
adminStore.getState().setUsers([
  'you@fluux.chat', 'emma@fluux.chat', 'james@fluux.chat',
  'sophia@fluux.chat', 'olivia@fluux.chat', 'mia@fluux.chat',
  'liam@fluux.chat', 'ava@fluux.chat', 'alex@fluux.chat',
])
// The admin user list is populated on demand by DemoClient when the users
// category is opened (fetchAllUsers -> get-registered-users-list), so no static
// seed is needed here. See DemoClient.demoAdminUsers().
adminStore.getState().setRoomList({
  items: [
    { jid: 'team@conference.fluux.chat', name: 'Team Chat', occupants: 6 },
    { jid: 'design@conference.fluux.chat', name: 'Design Review', occupants: 4 },
  ],
  isLoading: false,
  error: null,
  searchQuery: '',
  pagination: { count: 2 },
})
adminStore.getState().setStats({ onlineUsers: 6, registeredUsers: 8, lastFetched: new Date() })

// Seed an ignored user in Team Chat so the occupant panel shows the "Ignored Users" section
ignoreStore.getState().setIgnoredForRoom('team@conference.fluux.chat', [
  { identifier: 'alex@fluux.chat', displayName: 'Alex', jid: 'alex@fluux.chat' },
])

// The XMPP console export renders these totals, and the console is reachable here, so
// the demo has to count them too or it stops being a faithful harness for that export.
startRecountDeferralTally()

// Anomaly instrumentation. A `lazy` import inside a statically-false branch means
// Rollup does not merely skip the code — it never emits the chunk. See
// src/anomaly/gate.ts for the build matrix.
const AnomalyInstaller = __FLUUX_ANOMALY__
  ? React.lazy(() => import('./anomaly/AnomalyInstaller'))
  : null

const application = (
  <ThemeProvider>
    <DemoTutorialProvider enabled={tutorialEnabled} client={demoClient} animation={demoAnimation}>
      <RenderLoopWarningLayout>
        <HashRouter useTransitions={ROUTER_USE_TRANSITIONS}>
          <App />
          {params.get('share') === '1' && <ShareInbox api={demoShareInbox} />}
        </HashRouter>
      </RenderLoopWarningLayout>
      <StorageOutdatedBanner />
    </DemoTutorialProvider>
  </ThemeProvider>
)

// Release lifecycle tests must not have StrictMode's development effect replay
// repair a missed first-mount subscription. The interactive demo keeps its default.
const DemoMount = params.get('strict') === 'false' ? React.Fragment : React.StrictMode

const renderDemo = () => ReactDOM.createRoot(document.getElementById('root')!).render(
  <DemoMount>
    <RenderLoopBoundary>
      <XMPPProvider client={demoClient}>
        {AnomalyInstaller ? (
          <React.Suspense fallback={null}>
            <AnomalyInstaller>{application}</AnomalyInstaller>
          </React.Suspense>
        ) : application}
      </XMPPProvider>
    </RenderLoopBoundary>
    {/* Mounted as in main.tsx so the frameless-window layout can be exercised
        here by stating the chrome (setCustomWindowChromeForTesting). */}
    <WindowControls />
    {/* Tells the e2e boot when the shell's startup navigation is done. */}
    <ShellSettledProbe />
  </DemoMount>,
)

// Animation is started inside DemoTutorialProvider's useEffect to avoid
// a timing race with React StrictMode's mount/destroy/remount cycle.

// The recovery fixture must finish the injected native read before App mounts,
// so its real registration hook observes the recovery-capable plugin.
if (recoveryRequested) void demoRegistration.then(renderDemo)
else renderDemo()
