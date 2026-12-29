import { defineConfig, devices } from '@playwright/test'
import { requireLockedInstall } from './harness/installGuard'

// Before anything builds, serves or launches: see e2e/harness/installGuard.ts.
requireLockedInstall()

/**
 * The suites run against a BUILT demo served by `vite preview`, not the dev server.
 *
 * The dev server ships the app as thousands of separate ES modules, and WebKitGTK re-parses
 * that graph in every fresh browser context — once per test, and a suite is hundreds of
 * tests. The build pays that cost once.
 *
 * `npm run build:e2e` keeps development semantics (`import.meta.env.DEV` stays true, so the
 * harness seams survive) and asserts those seams are present before the suites start.
 *
 * Set FLUUX_E2E_DEV_SERVER=1 to run against the dev server instead — useful when you are
 * editing components and want HMR while debugging a single test. The default is the build,
 * so a local run and a CI run exercise the same artefact.
 */
const useDevServer = process.env.FLUUX_E2E_DEV_SERVER === '1'
const prebuiltDemo = !useDevServer && process.env.FLUUX_E2E_PREBUILT_DEMO === '1'
// A fleet working copy can reserve its own preview instead of reusing another task's app.
const isolatedPort = process.env.FLUUX_E2E_PORT ? Number(process.env.FLUUX_E2E_PORT) : null
if (isolatedPort !== null && (!Number.isInteger(isolatedPort) || isolatedPort < 1 || isolatedPort > 65535)) {
  throw new Error('FLUUX_E2E_PORT must be a valid local port')
}
const BASE_URL = isolatedPort !== null
  ? `http://127.0.0.1:${isolatedPort}`
  : useDevServer ? 'http://localhost:5173' : 'http://localhost:4173'
const previewCommand = isolatedPort === null
  ? 'npm run preview:e2e'
  : `npm run preview -w @xmpp/fluux -- --host 127.0.0.1 --port ${isolatedPort} --strictPort`

/**
 * Browser-level invariant gates for the suites listed in SUITES. The shared
 * configuration creates one project per suite and browser engine, backed by one
 * demo server.
 *
 * Each suite is still runnable and diagnosable on its own, which is why the projects are
 * named per suite rather than per engine:
 *
 *   npm run test:scroll                        # both engines, scroll only
 *   npm run test:composer                      # both engines, composer only
 *   npm run test:popover                       # both engines, popover only
 *   npm run test:e2e                           # everything (what CI runs)
 *   npx playwright test --config e2e/playwright.e2e.config.ts --project=scroll-reading-webkit
 *
 * WebKit matters specifically: it reserves scrollbar gutters differently from Blink and
 * resolves row heights on a coarser cadence, and it is the engine the desktop app runs.
 */

const SUITES = [
  { name: 'search-filters', testMatch: 'search-filters.ts' },
  { name: 'search-resume', testMatch: 'search-resume.ts' },
  { name: 'search-preview-inset', testMatch: 'search-preview-inset.ts' },
  { name: 'preview-strip-inset', testMatch: 'preview-strip-inset.ts' },
  { name: 'ui-polish', testMatch: 'ui-polish.ts' },
  { name: 'sidebar-name-priority', testMatch: 'sidebar-name-priority.ts' },
  { name: 'focus-ring', testMatch: 'focus-ring.ts' },
  { name: 'account-row', testMatch: 'account-row.ts' },
  { name: 'desktop-updates', testMatch: 'desktop-updates.ts' },
  { name: 'notification-settings', testMatch: 'notification-settings.ts' },
  { name: 'badge-diagnostics', testMatch: 'badge-diagnostics.ts' },
  { name: 'backup-recovery', testMatch: 'backup-recovery.ts' },
  { name: 'archiving', testMatch: 'archiving-preferences.ts' },
  { name: 'message-updates', testMatch: 'message-updates.ts' },
  { name: 'reaction-banner', testMatch: 'reaction-banner.ts' },
  { name: 'omemo-omitted-device', testMatch: 'omemo-omitted-device.ts' },
  { name: 'message-links', testMatch: 'message-links.ts' },
  { name: 'xmpp-link-actions', testMatch: 'xmpp-link-actions.ts' },
  { name: 'contact-presence', testMatch: 'contact-presence.ts' },
  { name: 'saved-messages', testMatch: 'saved-messages.ts' },
  { name: 'room-read-markers', testMatch: 'room-read-markers.ts' },
  { name: 'room-private-group-layout', testMatch: 'room-private-group-layout.ts' },
  { name: 'message-context-menu', testMatch: 'message-context-menu.ts' },
  { name: 'header-context-menu', testMatch: 'header-context-menu.ts' },
  { name: 'jump-to-date', testMatch: 'jump-to-date.ts' },
  { name: 'forward-direct', testMatch: 'forward-direct.ts' },
  { name: 'forward-card', testMatch: 'forward-card.ts' },
  { name: 'mobile-members', testMatch: 'mobile-members.ts' },
  { name: 'members-header', testMatch: 'members-header.ts' },
  { name: 'members-keyboard', testMatch: 'members-keyboard.ts' },
  { name: 'command-palette', testMatch: 'command-palette.ts' },
  { name: 'close-conversation', testMatch: 'close-conversation.ts' },
  { name: 'pinned-top-bar', testMatch: 'pinned-top-bar.ts' },
  { name: 'panel-shadow', testMatch: 'panel-shadow.ts' },
  { name: 'chat-open-timing', testMatch: 'chat-open-timing.ts' },
  { name: 'keyboard-chat-navigation', testMatch: 'keyboard-chat-navigation.ts' },
  { name: 'long-pickers', testMatch: 'long-pickers.ts' },
  { name: 'modal-glass', testMatch: 'modal-glass.ts' },
  { name: 'scroll-reading-width', testMatch: 'scroll-reading-width.ts' },
  { name: 'scroll-reading', testMatch: 'scroll-reading.ts' },
  { name: 'scroll-live-edge', testMatch: 'scroll-live-edge.ts' },
  { name: 'scroll-room-reentry', testMatch: 'scroll-room-reentry.ts' },
  { name: 'scroll-message-surface', testMatch: 'scroll-message-surface.ts' },
  { name: 'scroll-header-edge', testMatch: 'scroll-header-edge.ts' },
  { name: 'scroll-slow-moments', testMatch: 'scroll-slow-moments.ts' },
  { name: 'scroll-media-boxes', testMatch: 'scroll-media-boxes.ts' },
  { name: 'scroll-touch-start', testMatch: 'scroll-touch-start.ts' },
  { name: 'message-hover', testMatch: 'message-hover.ts' },
  { name: 'message-group-end', testMatch: 'message-group-end.ts' },
  { name: 'message-interaction-typing', testMatch: 'message-interaction-typing.ts' },
  { name: 'reply-quote', testMatch: 'reply-quote.ts' },
  { name: 'reply-any-message', testMatch: 'reply-any-message.ts' },
  { name: 'message-code-wrap', testMatch: 'message-code-wrap.ts' },
  { name: 'code-fullscreen', testMatch: 'code-fullscreen.ts' },
  { name: 'composer', testMatch: ['composer-geometry.ts', 'composer-transition.ts', 'composer-navigation-inset.ts', 'composer-upload-spinner.ts'] },
  { name: 'android-navigation-side-inset', testMatch: 'android-navigation-side-inset.ts' },
  { name: 'android-overlay-side-inset', testMatch: 'android-overlay-side-inset.ts' },
  { name: 'emoji-picker-search', testMatch: 'emoji-picker-search.ts' },
  { name: 'composer-send', testMatch: 'composer-send.ts' },
  { name: 'typing-notifications', testMatch: 'typing-notifications.ts' },
  { name: 'holiday-commands', testMatch: 'holiday-commands.ts' },
  { name: 'file-drop-conversation', testMatch: 'file-drop-conversation.ts' },
  { name: 'toast-placement', testMatch: ['toast-placement.ts', 'find-notice-wrap.ts'] },
  { name: 'popover', testMatch: ['popover-geometry.ts', 'message-more-placement.ts'] },
  { name: 'history-loading', testMatch: 'history-loading.ts' },
  { name: 'room-joining', testMatch: 'room-joining.ts' },
  { name: 'presence-burst', testMatch: 'presence-burst.ts' },
  { name: 'connection-step', testMatch: 'connection-step.ts' },
  { name: 'connection-security', testMatch: 'connection-security.ts' },
  { name: 'xmpp-middleware', testMatch: 'xmpp-middleware.ts' },
  { name: 'hinge-layout', testMatch: 'hinge-layout.ts' },
  { name: 'landscape-panes', testMatch: 'landscape-panes.ts' },
  { name: 'android-status-bar', testMatch: ['android-status-bar-inset.ts', 'android-overlay-inset.ts'] },
  { name: 'harness-activate-chat', testMatch: 'harness-activate-chat.ts' },
  { name: 'harness-navigate-room', testMatch: 'harness-navigate-room.ts' },
  { name: 'harness-boot-readiness', testMatch: 'harness-boot-readiness.ts' },
  { name: 'settings-reload', testMatch: 'settings-reload.ts' },
  { name: 'minimum-level-advanced', testMatch: 'minimum-level-advanced.ts' },
] as const

/**
 * `anomaly-smoke.ts` is NOT in SUITES: it is chromium-only (see the project below),
 * so it does not fit the suite x engine matrix.
 */

// Every attempt records a trace; see `use.trace` below for why.
const TRACE_MODE = 'retain-on-failure' as const

/**
 * macOS WebKit traces carry no screenshots.
 *
 * Playwright's WebKit on macOS takes each trace screenshot by asking the window server for a
 * picture of the test window, about 25 times a second for as long as a test runs. Each picture
 * takes one of the window server's image buffers. With several workers, the buffers can pile up
 * faster than they are freed; when none is left, the window server aborts and macOS ends the
 * whole login session.
 *
 * The trace keeps its DOM snapshots, actions, console and network, which is what a failure is
 * diagnosed from. Explicit `page.screenshot()` calls still work: a run makes dozens, not tens
 * of thousands. Linux, where CI runs, has no window server and keeps the screenshots.
 */
const WEBKIT_TRACE = process.platform === 'darwin'
  ? { trace: { mode: TRACE_MODE, screenshots: false } }
  : {}

const ENGINES = [
  { name: 'chromium', use: devices['Desktop Chrome'] },
  { name: 'webkit', use: { ...devices['Desktop Safari'], ...WEBKIT_TRACE } },
] as const

const excludeChromiumScrollReading = process.env.FLUUX_E2E_EXCLUDE_CHROMIUM_SCROLL_READING === '1'
const excludeWebkitScrollReading = process.env.FLUUX_E2E_EXCLUDE_WEBKIT_SCROLL_READING === '1'
const excludeCachedRoomSwitch = process.env.FLUUX_E2E_EXCLUDE_CACHED_ROOM_SWITCH === '1'

export default defineConfig({
  testDir: '.',
  // A reused production preview can pass the launch check without exercising development middleware.
  globalSetup: useDevServer ? undefined : './harness/verifyLocalDemo.ts',

  // No globalSetup warm-up, and no more load-time optimisation aimed at the first-attempt
  // webkit stall. Two attempts were made and both failed: a warm-up that loaded the demo
  // once before the projects started (cost 33-37s, changed nothing across three runs), and
  // serving a bundle instead of the dev server's module graph (kept, for its per-test and
  // variance gains, but it does not fix the stall either).
  //
  // Both assumed a loading cost. Instrumenting the boot showed why neither could work: a
  // healthy boot on the same runner is ~1s in chromium and ~3.5s in webkit, against a 120s
  // ceiling. The failure is a ~30x cliff, so something stalls — it is not slow loading.
  // e2e/harness/demoBoot.ts now attributes that stall to a stage instead of guessing.

  // Per-test budget. Generous because WebKit on a busy CI runner can take 45s+ just to
  // boot the demo bundle before the test body starts. Ceiling only: warm runs finish in
  // ~3s, and the measurements themselves are sub-second.
  timeout: 180_000,

  // Tests are independent (each boots its own page), so they are scheduled one by one rather
  // than one file per worker. This is what lets `--shard` balance the CI jobs: with whole files
  // as the unit, scroll-reading.ts alone would pin one shard for most of the run.
  fullyParallel: true,

  // Each engine shard has its own CI runner; bound browser contention within that runner.
  workers: process.env.CI ? 2 : undefined,

  // CI: retry twice to absorb timing noise on slower runners (the suites gate on async
  // measurement settling). Locally: no retries, so flakes surface immediately.
  retries: process.env.CI ? 2 : 0,

  // A test that failed and then passed still fails the run. The retry is kept for what it
  // tells you — an intermittent failure is a different bug from a reproducible one — but a
  // green run must mean every test passed first time, or the failure is invisible: nobody
  // reads a passing job's log, and the report that holds the trace is only uploaded when the
  // job fails. This is the one line that makes a masked failure legible; reverting it hides
  // the evidence as well as the result.
  failOnFlakyTests: !!process.env.CI,

  // Fail the run if a stray `.only` is committed — a blocking gate must run every test.
  forbidOnly: !!process.env.CI,

  // CI: GitHub annotations on failures + a self-contained HTML report (with traces)
  // uploaded as an artifact. Locally: a readable list.
  reporter: process.env.CI ? [['github'], ['html', { open: 'never', outputFolder: 'playwright-report' }]] : 'list',

  use: {
    baseURL: BASE_URL,
    viewport: { width: 1280, height: 800 },
    // NOT 'on-first-retry'. That records the trace *during* the retry, and the retry is the
    // attempt that passes — so an intermittent first-attempt failure is never captured and
    // every trace uploaded shows a healthy run. 'retain-on-failure' traces each attempt and
    // discards the passing ones, which is the only setting that catches one. It costs some
    // per-test recording overhead, and that is the price of the failures being diagnosable.
    // On macOS, the WebKit projects keep this mode without screenshots (see WEBKIT_TRACE).
    trace: TRACE_MODE,
  },

  projects: [
    {
      name: 'mobile-web-viewport-chromium',
      testMatch: 'mobile-web-viewport.ts',
      use: { ...devices['Pixel 7'], viewport: { width: 402, height: 714 } },
    },
    {
      name: 'mobile-web-viewport-webkit',
      testMatch: 'mobile-web-viewport.ts',
      use: { ...devices['iPhone 16 Pro'], ...WEBKIT_TRACE, viewport: { width: 402, height: 714 } },
    },
    {
      name: 'pwa-startup-chromium',
      testMatch: 'pwa-startup.ts',
      use: { ...devices['Desktop Chrome'] },
    },
    // Chromium implements native middle-click autoscroll; WebKit does not. This enables the
    // actual browser input path rather than simulating its movement with scrollTop assignments.
    {
      name: 'scroll-native-pan-chromium',
      testMatch: ['scroll-native-pan.ts', 'scroll-native-pan-estimates.ts'],
      use: { ...devices['Desktop Chrome'], launchOptions: { args: ['--enable-blink-features=MiddleClickAutoscroll'] } },
    },
    // Keep both CSS profiles on the dedicated single-worker command and out of regular shards.
    ...ENGINES.flatMap(engine => ['web', 'tauri-linux-css'].map(profile => ({
      name: `cached-room-switch-${profile === 'web' ? '' : profile + '-'}${engine.name}`,
      testMatch: ['cached-room-switch.ts', 'cached-chat-switch.ts'],
      metadata: { profile },
      use: {
        ...engine.use,
        // Desktop Safari advertises macOS even on WebKitGTK. Match the runner
        // OS without enabling Tauri or changing Chromium's benchmark profile.
        ...(engine.name === 'webkit' && process.platform === 'linux'
          ? { userAgent: engine.use.userAgent.replace(/\([^)]*\)/, '(X11; Linux x86_64)') }
          : {}),
      },
    }))),
    ...SUITES.flatMap(suite =>
      ENGINES.map(engine => ({
        name: `${suite.name}-${engine.name}`,
        testMatch: typeof suite.testMatch === 'string' ? suite.testMatch : [...suite.testMatch],
        use: { ...engine.use },
      })),
    ),
    // Chromium only, deliberately. The anomaly smoke test reads a JavaScript global
    // and is engine-independent, so a second engine would double its cost for no
    // signal. The suites above run on both because they measure layout, which is
    // exactly where the engines differ.
    {
      name: 'anomaly-chromium',
      testMatch: 'anomaly-smoke.ts',
      use: { ...devices['Desktop Chrome'] },
    },
    // Chromium only: Emulation.setSafeAreaInsetsOverride is a CDP command, which
    // Playwright exposes only in Chromium; WebKit cannot emulate UIKit insets.
    {
      name: 'ios-top-edge-chromium',
      testMatch: 'ios-top-edge.ts',
      use: { ...devices['Desktop Chrome'] },
    },
    // WebKit only: it checks the harness's fast failure when macOS WebKit terminates a page
    // after its GPU helper exits three times (e2e/harness/webkitTermination.ts). Elsewhere the
    // test skips itself.
    {
      name: 'gpu-termination-webkit',
      testMatch: 'webkit-gpu-termination.ts',
      use: { ...devices['Desktop Safari'], ...WEBKIT_TRACE },
    },
  ].filter(project =>
    (!excludeCachedRoomSwitch || !project.name.startsWith('cached-room-switch-')) &&
    (!excludeChromiumScrollReading || project.name !== 'scroll-reading-chromium') &&
    (!excludeWebkitScrollReading || project.name !== 'scroll-reading-webkit')
  ),

  webServer: {
    // Playwright spawns the server from the config's directory; the npm scripts live at the root.
    cwd: '..',
    // Standalone runs build in webServer; the combined local selector has already built the demo.
    command: useDevServer
      ? isolatedPort === null ? 'npm run dev' : `npm run dev -w @xmpp/fluux -- --host 127.0.0.1 --port ${isolatedPort} --strictPort`
      : prebuiltDemo ? previewCommand : `npm run build:e2e && ${previewCommand}`,
    url: BASE_URL,
    // Standalone runs must not skip the build or use an unrelated dev server.
    reuseExistingServer: prebuiltDemo && !process.env.CI,
    // The build runs inside this budget (~10s locally, more on a cold CI runner), so it
    // is roomier than the dev server's would need to be.
    timeout: useDevServer ? 120_000 : 240_000,
  },
})
