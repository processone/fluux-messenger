# Development

These are a few commands to get you started building the client locally.

New to the codebase? [`GLOSSARY.md`](GLOSSARY.md) explains the vocabulary this project uses —
live edge, coverage, read pointer, resident window and the rest — and what each term is called
elsewhere.

For changes to platform capabilities, native adapters, or OS-specific Rust code,
run `npm run test:platform` and follow [Platform regression coverage](PLATFORM_REGRESSIONS.md).
Keep the capability inventory and application scenarios current when adding a
platform branch; browser mocks and native compilation have different proof limits.

For disposable iPhone-inspector preparation, see the restricted reader's
[proof and integration contract](../scripts/inspector/README.md). Its local proof
uses WebKit and socket peers, not an iPhone or an existing account.

## Quick Start

```bash
# Install dependencies
npm install

# Build the client
npm run build

# Start dev server
npm run dev
```

Open http://localhost:5173 and connect with your XMPP credentials.

> **After a `git pull`**: follow the [dependency and patch setup guidance](../CONTRIBUTING.md#dependency-patches) before building. Missing packages are the most common cause of `Cannot find module` errors after syncing.

## Available Scripts

| Command               | Description                         |
|-----------------------|-------------------------------------|
| `npm run dev`         | Start the web client dev server     |
| `npm run build`       | Build SDK and app for production    |
| `npm run build:sdk`   | Build the React SDK only            |
| `npm run build:app`   | Build the web client only           |
| `npm run test`        | Run complete SDK/app suites and policy guards (not every native/browser suite) |
| `npm run test:local`  | Select local tests with cross-language contracts and conservative fallbacks |
| `npm run test:local -- --list` | Explain the local plan without executing tests or builds |
| `npm run typecheck`   | Type-check all packages             |
| `npm run lint`        | Run ESLint on all packages          |
| `npm run tauri:dev`     | Run desktop app in development mode                          |
| `npm run tauri:build`   | Build the desktop app locally                                |
| `npm run tauri:install` | Build + install the desktop app into `/Applications` (macOS) |
| `npm run screenshots`   | Generate demo screenshots (see below)                        |

### Heavy tests on the Windows runner

A private manual dispatcher can run Fluux's complete workspace unit suites and
Chromium/WebKit browser sweeps on Windows. See
[Requesting heavy tests on Windows](WINDOWS_HEAVY_TESTS.md) for profiles, the
exact-version request through the first mate, and the evidence handoff.
This does not change the existing gate: Windows WebKit is neither Safari nor
WKWebView, and does not validate Fluux's Windows WebView2 shell.

### React Compiler coverage

The application build and `npm run lint:compiler -w @xmpp/fluux` share
`apps/fluux/scripts/reactCompilerOptions.ts`. Keep compiler options there so the
coverage check analyzes the same configuration as the build.

Application lint uses the React Hooks compiler rules at warning level, alongside
the existing Rules of Hooks errors and exhaustive-dependency warnings. The
compiler coverage command also transforms application sources with the installed
compiler, reporting function names, source locations and skip reasons. This
catches compiler bailouts, including unsupported syntax, that ESLint alone can
miss. Remaining skips outside the required list are warnings, not a claim that
the whole application compiles.

The command fails if any required hot component does not emit a compiler success
event: MessageList, MessageBubble, ConversationThread, useConversationThread,
RoomMessageList, ChatView, RoomView, MessageComposer, ContactList,
ConversationList and RoomsList. It runs its own
regression tests and is included in application lint, so CI enforces this list.
Changing or moving one of these components must update the coverage manifest in
`apps/fluux/scripts/checkReactCompiler.mjs`, not silently remove its requirement.
A successful compiler transform is optimization evidence, not a replacement for
message, composer, navigation and browser-scroll regression tests.

### Targeted local tests

During iteration, use `npm run test:local` from the project root. With no arguments
it collects staged, unstaged and untracked files. `--base <ref>` adds the branch
diff since its merge-base with HEAD. Alternatively pass explicit paths, including
deleted paths, for reproduction. Git records use NUL delimiters; spaces and both
ends of renames are retained. Invalid references fail rather than claim nothing
needs testing. Known prose under `docs/` and the top-level guides needs no tests;
generated permission documentation is not exempt.

```bash
npm run test:local -- --list --base origin/main
npm run test:local -- apps/fluux/src/i18n/locales/fr.json
npm run test:local:policy
```

`--list` prints commands and reasons without building, discovering tests or
requiring native tools. Execution discovers related tests, prints their paths,
runs them and explicitly includes changed test files. A production selection
with no related tests widens to the whole workspace. Discovery, compilation and
test failures stop the command with a nonzero exit status. The compatibility
script `scripts/test-affected.sh` uses this same implementation, not another rule.

When a selection includes both the release build and browser tests, the selector
runs `build:e2e` after the release build. Playwright starts or reuses the preview,
then checks that it serves the built files, including demo fixtures and the PWA
entry, before starting workers. An HTTP 200 from a fallback or stale preview is
not enough. If the check fails, stop the mismatched preview or set
`FLUUX_E2E_PORT` to a free port.
This combined path always uses the bundled demo; for HMR, run `test:e2e` directly
with `FLUUX_E2E_DEV_SERVER=1`.

| Changed paths/contracts | Local test selection |
| --- | --- |
| Ordinary app TypeScript | App related tests plus changed tests |
| Ordinary SDK TypeScript and examples | Fresh SDK build; related SDK **and app** tests using absolute source paths |
| SDK entry points, shared core/stores/cache, authentication, connection, E2EE | Full SDK + app; platform and compiled Node/package consumer checks |
| OMEMO library (`packages/omemo`) or plugin (`packages/omemo-plugin`) | Fresh SDK and OMEMO builds; the plugin suite, plus the library suite for a library change; full SDK + app, typecheck and build |
| Locale JSON | Language tests and the existing native wording-generation contract |
| SDK `src/core/modules/connectionTimeouts.ts` | SDK/app and compiled consumers as above, plus the application Cargo suite: `build.rs` reads these constants |
| Rust application | Whole application crate, locked dependencies; platform contracts |
| macOS widget sources/fixtures | Unsigned `macos-widgets.test.mjs`, widgets plugin and platform contracts; signed gallery/container/notarization proof remains separate ([guide](MACOS_WIDGET.md)) |
| macOS communication sources/fixtures | Unsigned `macos-communication.test.mjs`, `macos-communication` native crate and platform contracts |
| Release verifier or public-signature probe | `macos-signature-read.test.mjs` with the public reference app, plus communication/release contracts |
| Rust plugin | Plugin package through the main locked manifest, plus application consumer and platform tests |
| `nse-openpgp` | Its own locked manifest, application consumer and notification contracts |
| `PhotoPreparation.swift`, `ShareInboxPlugin.swift`, photo fixture | `test:ios-photos` and platform contracts |
| `HingeLayout.swift`, hinge layout fixture | `test:ios-hinge` and platform contracts |
| `KeyboardLayout.swift`, keyboard geometry fixture and reporter/wiring | `node --test scripts/ios-keyboard-layout.test.mjs` and platform contracts; reporter/wiring retain native generation/build coverage |
| `ShareViewController.swift`, share integration fixtures/schemes | `test:ios-extensions`, `test:ios-share`, `macos-share.test.mjs` and platform contracts |
| iOS widget, `UnreadList.swift`, `NotificationService.swift`, push extension sources, widget lab files | `test:ios-widgets` (simulator widget lab) beside the checks below |
| Push/NotificationAvatars/NotificationPreviews, notification fixtures | `test:ios-notifications` and platform contracts; diagnostic integration fixtures also run `test:ios-diagnostic` |
| iOS sidebar touch guard source, simulator fixture or archive builder | [Unsigned iOS sidebar matrix](../scripts/native-tests/ios-sidebar/README.md) and platform contracts; set `FLUUX_SIDEBAR_RESULTS` outside the checkout |
| iOS project/generation/configuration | Project/generated-file/extension contracts and conservative fallback; review additional native steps |
| TLS, Cargo/build features, native permissions or Tauri configuration | Native crate and production-TLS suites, TLS/feature guards, platform and generation contracts, full JavaScript families |
| Dependency/lockfile/patch, configuration, setup, deletion/rename, unknown | Full potentially affected families; unknown scope keeps tests + typecheck + build. The root `package-lock.json` also runs the OMEMO library, OMEMO plugin and OpenPGP package suites, whose dependencies it pins |

The native wording contract runs only its named generation test, not every
notification runtime test for an ordinary translation edit. Native generation
scripts can refresh ignored resources, just as their existing contracts do.
Tests for the selector run before any selected code checks and as part of
`npm test`. Their real-change path fixtures come from commits `089f1239`
(accessibility) and `dfb8d446` (iOS photos); they do not pin a test count or promise
constant timings. The photo change also touches permissions, build scripts and
`package.json`, so it deliberately selects broad checks, not just five fast files.

Native evidence has explicit prerequisites. The Windows GUI Job Object fixtures
(`scripts/native-tests/windows-gui/job.test.mjs`) require Windows Node and Windows
PowerShell in a Windows-local checkout or exported build workspace. The selector
marks them as Windows-native and refuses WSL/macOS Node before starting the gate;
a Windows run is separate evidence, not a skipped portable test.
Signature-reader changes need macOS and
`FLUUX_MACOS_REFERENCE_APP` as an absolute path to the extracted public 0.18.1 app;
see [the read-only signature probe](MACOS_COMMUNICATION_PROTOTYPE.md#checks-without-signing-or-installing).
`test:ios-photos` needs macOS/Xcode
and `FLUUX_PHOTO_FIXTURES` pointing to real JPEG/HEIC images, including location
and rotated portrait cases. `test:ios-share` needs the existing Xcode/XcodeGen
setup and `FLUUX_SHARE_RESULTS` as an absolute output directory **outside** the
project. `test:ios-widgets` (the simulator widget lab,
see `scripts/native-tests/ios-widgets/README.md`) needs `FLUUX_WIDGETS_RESULTS` the same way. Diagnostic integration fixtures similarly require
`FLUUX_DIAGNOSTIC_RESULTS` outside the project. The selector rejects known missing
prerequisites before starting work;
commands fail for other missing tools. It never interprets a native skip as proof,
accesses personal signing material, signs an app, or installs on a physical device.
Ordinary sidebar edits and unit tests run without Xcode. The iOS sidebar matrix
installs only its disposable demo app on fresh simulators; it neither signs
nor installs on a physical device.

Unsigned simulator builds and real-device scenarios remain separate obligations
when native behavior changes; see [Platform regression coverage](PLATFORM_REGRESSIONS.md).

Root `npm run typecheck` checks the SDK and OMEMO declarations independently.
It builds a package when a declaration is missing or older than its sources,
build configuration, package manifest or the root lockfile. It reuses fresh
outputs from CI and `npm run test:local`.

Direct workspace checks (`npm run typecheck -w @xmpp/fluux` or
`npm run typecheck -w @fluux/sdk`) bypass the root hook. Include API consumers
when needed. Run `npm run build:sdk` first for compiled examples and consumers.
Before checking or testing `@fluux/omemo-plugin` directly, also run
`npm run build --workspace=@fluux/omemo`. Run relevant builds and
browser journeys for changed surfaces. Before release, or for unknown scope,
keep the complete gate in [Contributing](../CONTRIBUTING.md#3-test-your-changes).
The import graph cannot see computed imports, arbitrary file reads, IPC, generated
code or all package consumers; explicit contracts and fallbacks reduce, not
eliminate, those gaps. The selector does not narrow CI workflows, family detection or native
qualification rules.

### Cross-device read-position check

`e2e/direct-read-position.live.mjs` runs two real Chromium profiles against a
local ejabberd fixture. Install locked dependencies and Chromium first. Use a
loopback-only WebSocket server at `127.0.0.1` with MAM (`default: always`), PEP,
roster and offline storage enabled. Create disposable `alice@localhost` and
`bob@localhost` accounts as mutual roster contacts. Point `FLUUX_LIVE_ACCOUNTS`
at a private JSON file with `ws` and `users.alice`/`users.bob` objects containing
`jid` and `password`. For `held-switch` and `held-switch-keyboard`, also provide `users.carol` as another
mutual contact of Alice. Use fresh accounts or a fresh server for each invocation.
The script starts its own local web app.

```bash
node e2e/direct-read-position.live.mjs cold
node e2e/direct-read-position.live.mjs live
node e2e/direct-read-position.live.mjs held-ordinary
node e2e/direct-read-position.live.mjs held-pinned
node e2e/direct-read-position.live.mjs held-back
node e2e/direct-read-position.live.mjs held-marker
node e2e/direct-read-position.live.mjs held-account
node e2e/direct-read-position.live.mjs held-switch
node e2e/direct-read-position.live.mjs held-switch-keyboard
node e2e/direct-read-position.live.mjs reconnect
node e2e/direct-read-position.live.mjs continuation
node e2e/direct-read-position.live.mjs read-through
```

The cold check fetches the published marker before opening the chat on a fresh
profile. The live control receives the same marker on an already-connected
profile. Both require the divider and the first unread message in the opening
viewport without scrolling. The held checks delay a real archive reply until
selection and verify that both sidebar entry types show a header and loading
without a composer or read advance. Each click joins the existing marker probe
and the resulting page places the first unread row. The Back control releases a
late reply after returning to the sidebar and checks that no chat or read opens.
The replacement, switch, and account controls observe a late reply on the old
transport. The keyboard switch uses Next Unread while the newest unread chat is
loading. The reconnect control rejoins in the retained browser profile,
verifies the previously acknowledged pointer, and checks for no extra lookup.
The continuation control limits the first page to one outgoing row and checks
that the next request uses the server's returned cursor. The read-through
control reaches the newest row, reopens with an older synced marker, restores a
saved position offline, and jumps to an explicit date after reconnecting.
`FLUUX_OPENING_PICTURE` optionally saves the opening viewport; `FLUUX_PENDING_PICTURE` captures the
header while the reply is still held.

### Test concurrency

`npm test` runs the portable Rust cache-pilot policies, the local-selector policy
tests, the [Tauri feature guard](#windows-keyboard-focus) and platform policy,
then the SDK and application suites in sequence. The cache-pilot policies use
recorded tool identities and require no native toolchain. By default, each suite
uses at most two workers and keeps one available CPU out of the worker budget
when possible, with a minimum of one worker. This leaves CPU and memory headroom
for cryptographic tests and other development tasks.

CI runs `Test (SDK + checks)` and `Test (App)` on separate runners, both gated
by the same changed-scope detection. Each installs dependencies and builds the SDK
independently, so neither waits for the other. The SDK job also runs the Tauri
feature guard, Node runtime smoke test, type checks, lint, documentation checks,
anomaly build audits, and selector checks. The workspace worker limits also apply
in CI.

For a dedicated run on a machine with spare CPU and memory, build the SDK
with `npm run build:sdk` and run `npm run test:fast`. This runs all SDK and app
Vitest files sequentially by workspace with up to five workers per workspace.
File isolation stays enabled. Use the defaults on a busy machine. The command
covers only those two workspaces. Keep using `npm test` for the other workspace
and policy checks.

`npm run test:parallel` shares that worker budget between the two suites: on a
machine with at least three available CPUs it runs one worker per suite. With a
budget of one worker, it runs the suites in sequence. This budget applies to one
command; separate terminals or agents each start their own processes.

Override the worker count for an individual suite when comparing performance or
working on a busy machine:

```bash
npm run test:run -w @xmpp/fluux -- --maxWorkers=1
npm run test:run -w @fluux/sdk -- --maxWorkers=1
```

### Browser invariant suites

`npm run test:e2e -- --project="xmpp-middleware-*"` starts a loopback XMPP
server and signs in through the real web app. It exercises legacy resource
binding and checks that a server ping gets a matching IQ result without any
unhandled page errors or detached middleware diagnostics. Standalone runs start
an owned server on a free port; set `FLUUX_E2E_PORT` if the default is in use.
The bundled run verifies the served development files before launching browsers.
Only explicit local prebuilt runs may reuse a preview, with the same verification.
The development server and the bundled E2E build complete the two detached
xmpp.js 0.14.0 middleware calls. Production builds and installed dependencies
are not rewritten. Remove the development transform when the published dependency
returns the incoming chain and waits for downstream resource-binding work. Rerun
the loopback test without the transform before retiring it.

`npm run test:e2e -- --project=pwa-startup-chromium` checks the built app's root
page in a fresh Chromium context. The app must activate its own worker, then
open a fresh offline document through that worker. The test is skipped in
dev-server mode, which does not serve the built worker.

`npx playwright test --config e2e/playwright.modal-keyboard.config.ts` runs the
standalone keyboard journeys in Chromium and WebKit: Join and Members viewport
reachability, plus opening focus and keyboard dismissal for bespoke dialogs,
avatar previews and Reactions. The advisory branch pilot discovers and selects
these tests through this configuration; they are not part of the invariant suite
below. Build the SDK first. The dev-server fixtures use demo data and real
application components, not real accounts. The opening-focus cases also check
unchanged form and confirmation defaults, nested Escape, opener restoration and
the static-target ring policy on keyboard entry. `MODAL_FOCUS_CAPTURE` names an
external screenshot directory; native VoiceOver and real-phone assistive-technology
checks remain separate evidence.

#### Cached room and 1:1 switching

Run `npm run bench:cached-rooms` from the repository root after `npm ci` and
`npx playwright install chromium webkit`. Use a quiet machine on AC power.
The command builds the standard development E2E demo and runs both browsers
serially with one worker, tracing disabled, a 1280 × 800 viewport and no CPU throttling.
Compare the same engine, browser version, build mode and host. Production
profiling builds and native webviews have different costs.

Each engine runs the three scenarios twice, in fresh contexts. The web
reference keeps the demo defaults. The `tauri-linux-css` profile selects
Linux in the demo platform override, retains the web shell and sets
`data-platform="linux"` and `data-tauri="true"` on the document before
warmup to exercise the cached panel shadow. Both profiles verify the
computed panel styles before and after the measurements. This isolates
desktop CSS in Playwright. It does not launch Tauri or measure native IPC.
The same structural checks, timing probes and warning thresholds apply.

The room scenario seeds two rooms with 600 messages and 1,000
simulated occupants each. After the cache rows persist, the fixture adds nine
older edits per room outside the latest page. Six alternating warmups populate
the row measurements and evict the full histories. The next 30 switches
follow the room hash route. The timer starts at SDK activation and ends
at the first intersecting message reported by IntersectionObserver. This
estimates visibility without measuring physical display presentation.
Each switch retains the scroll checks and paint probe. Between switches,
including the last warmup and first measurement, the benchmark waits two
animation frames so removing the probe can finish painting. This wait,
scroll settling, navigation before SDK activation and fixture setup are
outside the timer. Commit wait includes rendering and synchronous layout.

Two more fresh contexts per engine and profile exercise 1:1 switches. Each seeds two
conversations under the demo account with 600 archived messages each.
Before the warmups, the fixture waits until both conversations hold 600
cache rows and checks that the read counter separates archive
reconciliation from standalone marker reads.
Clustered IDs are sequential. Scattered IDs use the permutation (197 × i)
modulo 600, spreading the latest 100 across more than 150 archive entries.
Both scenarios use the same warmups, sample count, frame waits and visibility
probe as rooms. The first six switches include archive strategy discovery.
Only the next 30 contribute to the reported steady-state percentiles.

The command prints the paths to `cached-room-switch.json` and
`cached-chat-switch-{clustered,scattered}.json` in
`test-results/`. Save these before the next Playwright run. They contain
the profile, panel shadow flags, samples, engine version, P50/P90 per stage
and peak work counts. Each project has its own output directory.
CI runs the same command on one dedicated runner in the browser matrix.
The other shards exclude these four projects and retain their normal tracing.
The job summary shows both engines. The `cached-room-switch-<run attempt>`
artifact retains each completed measurement for 30 days, including retries
and runs that fail a subsequent assertion. Treat retries as correlated samples.

- `activationMs` runs from SDK activation through the first populated React
  commit. Each sample sums cache, other activation and React commit wait
  before percentiles are calculated.
- `visibleMs` runs from the same start through first visibility. It includes
  the post-commit `visibleFrameWaitMs`. Compare both metrics on the same
  engine and runner type. Activation is diagnostic while we collect baselines.

For 1:1 chats, each measured destination must start without resident rows.
Require one bounded page read, all 100 newest IDs, bodies and scoped archive
identities in order, the latest message in the list and at most 2 px bottom
gap. Clustered IDs require a 151-key probe and a range read capped at 150.
Scattered IDs require 100 exact reads and no repeated probe after warmup.
These checks block CI. First-visible times use the room warning levels for
observation until dedicated CI samples establish separate chat baselines.
Even `FLUUX_STRICT_ROOM_TIMING=1` only makes **room** timings blocking.

The following room checks apply in both environments.

- Every measured switch must show the expected latest message, retain the
  correct 100-message page in order and finish within 2 CSS pixels of the bottom.
- One reverse timestamp page request is expected, bounded at 101 records
  for tie detection. Engines lacking directional reads use a reverse
  cursor. Allow up to eight read-only index requests while activation is
  pending (normally three), counting the destination room and unscoped
  requests. Exclude other rooms, write transactions and reads after activation.
  Also exclude search indexing's `identityKeys.getAll` probes in transactions
  that span both canonical stores. Room-only identity probes still count.
  Visibility timing continues until a message appears.
  Allow 16 initially mounted bubbles,
  32 settled rows and 650 list descendants (typically 11, 21 and 426).
  The margins accommodate small layout differences while catching duplicate
  page loads, per-message lookups and loss of virtualization.
- First-visible targets are 60 ms P50 and 100 ms P90. Only WebKit in
  non-strict CI uses a 70 ms P50 warning limit, based on dedicated runner
  medians of 65–70 ms. Local runs, strict runs and Chromium retain 60/100 ms.
  The JSON records both the targets (`targetsMs`) and applied limits (`budgetsMs`).
  Evaluate each percentile separately across three consecutive ten-switch
  blocks. A breach requires two blocks over budget. Nearest-rank P90 ignores
  the worst sample in each block. Overall percentiles are descriptive.
- Shared CI fails on correctness or work-count violations and warns on
  sustained wall-clock overruns. Use
  `FLUUX_STRICT_ROOM_TIMING=1 npm run bench:cached-rooms` on a controlled
  host to make those overruns fail too. Recheck a warning against the base
  revision on the same host and inspect the slow stage before changing a limit.

#### Scroll invariants

`npm run test:scroll` runs the scroll suites on Chromium and WebKit:

- `scroll-reading`: reading anchors, history loading, conversation re-entry, and
  navigation through cached or moderated messages.
- `scroll-live-edge`: following new messages at the bottom and preserving that
  position through typing indicators, composer resizing, reactions, and media growth.
- `scroll-room-reentry`: visible row positions at the bottom of an unchanged room
  while a previously visible reply quote resolves again, with and without virtualization.
- `scroll-message-surface`: continuous grouped-message backgrounds around link
  previews across viewport sizes, themes, and text sizes.
- `scroll-header-edge`: opaque first-row coverage below the intact coloured divider,
  with calibrated one-pixel controls across display scales, text sizes, and list modes.
- `scroll-header-edge-window`: macOS WebKit only, 1x, in a direct chat and a room. Reads Playwright's
  screencast frames, the window server's picture of the composited window, because `page.screenshot`
  never shows a message row between the divider and the fade at fractional text sizes. It is opt-in
  and not part of `test:scroll` or `test:e2e`: each frame stream takes a window-server buffer, and
  several at once can end the login session. `npm run test:scroll-header-window` runs it through
  `e2e/playwright.window.config.ts`, which caps it at one worker and always builds and serves this
  checkout. If port 4173 is taken, set `FLUUX_E2E_PORT` to a free one.

The reading and live-edge suites share their setup, geometry helpers, and after-test
scroll diagnostics in `e2e/harness/scrollHarness.ts`. Discovery lists tests within
each file in declaration order; parallel workers do not guarantee that execution order.

CI gives each engine's `scroll-reading` project two dedicated shards. The remaining
projects run on four Chromium shards and eight WebKit shards. Keeping the slower
reading cases separate prevents them from overloading one shard. Each job has two
workers and a 30-minute timeout, builds and serves its own demo, and uploads a
report on test failure.
To reproduce one job from each group locally:

```bash
npm run test:e2e -- --project=scroll-reading-chromium --shard=1/2 --workers=2
FLUUX_E2E_EXCLUDE_CHROMIUM_SCROLL_READING=1 npm run test:e2e -- --project="*-chromium" --shard=1/4 --workers=2
npm run test:e2e -- --project=scroll-reading-webkit --shard=1/2 --workers=2
FLUUX_E2E_EXCLUDE_WEBKIT_SCROLL_READING=1 npm run test:e2e -- --project="*-webkit" --shard=1/8 --workers=2
```

On macOS, the WebKit projects keep their failure traces without screenshots. Playwright's
WebKit takes each trace screenshot through the macOS window server, about 25 times a
second per test, and each picture takes one of the window server's image buffers. With
several workers, the buffers can pile up faster than they are freed; when none is left, the
window server aborts and macOS ends the login session. The traces keep
their DOM snapshots, actions, console and network. For the same reason, avoid video
recording on long macOS WebKit runs: it captures the window the same way. A `--trace` flag
on the command line is safe: it changes only the mode and keeps screenshots off.

#### WebKit GPU helper terminations

On macOS, Playwright's WebKit draws pages through a separate GPU helper process. WebKit
gives the helper 3 seconds to answer after it launches, and again whenever a new page asks
it for a connection; a helper that misses the deadline is killed as unresponsive and
relaunched. When the helper exits three times within 30 seconds, killed or crashed, WebKit
terminates every page of the browser with the reason `GPUProcessCrashedTooManyTimes` and
does not reload them. Playwright reports no crash for this, so a test would wait on a page
that no longer exists until its 180-second limit.

`e2e/harness/webkitTermination.ts` turns that wait into an immediate failure. `bootDemo`
and `reloadDemo` start the watch for each WebKit page on macOS before it navigates: one
reader per test worker follows the browser's own lines in the macOS unified log, and the
boot waits until that reader receives lines. When the worker's browser terminates its pages
for this reason, the watch closes them with a message that names the reason and lists the
helper exits the browser logged. The pending Playwright call fails with that message, which
is also printed in the test's output and kept as the test's `webkit-page-terminated`
annotation. A reader whose log process ends is replaced at the next boot or reload; if the
log cannot be read at all, the run prints one warning and continues without the fast
failure. Linux, where CI runs, does not start the watch. The `gpu-termination-webkit` project
ends its own browser's GPU helper three times, once after the demo booted and once during the
boot, and checks that the failure arrives within seconds:

```bash
npm run test:e2e -- --project=gpu-termination-webkit
```

What was measured about the missed deadline, on an Apple silicon Mac running several WebKit
workers:

- A new GPU helper answers its first connection about 250 ms after launch. Five browsers
  starting together with the load average above 100 still answered within 300 ms, so
  startup work and processor load alone do not explain a miss.
- The one unresponsive kill found in the system log hit a helper that had already served
  earlier tests in the same browser. It went silent for about 4.5 seconds right after a new
  page asked it for a connection, while the previous page's web process was being torn
  down; the browser's own main thread had stalled for 6 seconds just before. macOS gave the
  helper the user-interactive role and logged no memory-pressure or thermal event in that
  window.
- So a miss is a stall of a running helper under load, not slow startup, and one kill is
  survived: only three within 30 seconds terminate the page. The log does not show where the
  helper was blocked; a `spindump` of the helper taken during a stall would.

Every Playwright config under `e2e/`, and `npm run build:e2e`, first compares
`node_modules` with `package-lock.json` (`scripts/check-install-lock.mjs`). When an
installed version, a package the lockfile lists or no longer lists, or a workspace link
differs, for example after pulling a lockfile update without reinstalling, or with
`node_modules` cloned or linked from another checkout, the gate stops before it builds the
demo or starts a browser. It lists the differing paths and asks for `npm ci`. Optional
packages npm skips, such as other platforms' binaries, are not differences. Run
`node scripts/check-install-lock.mjs` to check an install on its own;
`npm run test:install-lock` tests the comparison.

### macOS native startup recovery

On macOS a native cover sits above the webview until the page proves it is
usable: the login or chat shell reports that it mounted, and a snapshot of a
small known-color pattern confirms that the page actually draws.
`startup_recovery.rs` owns the policy (a 20 s budget of visible, awake time per
attempt and a single retry); `startup_recovery/macos.rs` bridges it to the
AppKit/WebKit adapter in `macos/StartupRecovery.m`. The frontend only reports
shell readiness (`src/utils/startupRecovery.ts`) and disconnects its client
before a reset.

A failed or unanswered drawing check resets once: the page is asked to
disconnect within the SDK's bounded cleanup time (derived in `build.rs`), then
reloaded. Only a reset that followed an unanswered check (a snapshot timeout)
reloads when the page never acknowledges; the native proxy then retires its own
connections first, so no second server client can appear. After a check that
completed with the wrong pixels, a missing acknowledgement is a cleanup failure.
A cleanup failure, a second failed attempt or missing readiness ends on the
native controls (Restart Fluux, Copy diagnostics, Quit) without clearing data.
Credential access pauses the clock and shows its own status.
Page-initiated reloads stay allowed and renew neither the budget nor the retry.
The vendored Wry feature `fluux-startup-recovery` routes a WebContent
termination during startup through the same budget; once the app is usable the
runtime keeps its default behavior.

The disposable lab app that exercises the recovery against a real window is
documented in
[`scripts/lab/startup-recovery`](../scripts/lab/startup-recovery/README.md).

### Build routing and task-local native reuse

Start with `npm run test:local -- --list --base origin/main` and run the selected
checks rather than building the native shell for every edit. Ordinary web tests,
type checks and `npm run build` do not require a Tauri build. A packaged Tauri
build still needs Cargo even if only frontend assets changed; do not skip its
native build based solely on whether a `.rs` file changed. Unknown paths and
rename/deletion endpoints retain conservative selection.

Run web, browser and Linux checks on a Linux worker first; Windows checks
require a Windows environment. Reserve Mac workers for macOS/iOS-only proof
and focused native checks. Do not treat missing Mac or
device prerequisites as a pass or silently drop selected checks.

Within one task, build a native variant once and point compatible focused
checks at that exact build when their existing launchers support it. Keep the
working copy and outputs private to the task. Record the source revision,
frontend assets, target, profile, features, configuration, toolchain and system
SDK/flags used. Rebuild when any input changes, including SDK timeout constants
or native fixtures. Dev/ring and production/AWS-LC, different targets and signing
identities are not interchangeable. Keep Cargo freshness checks and execute
every selected test; reusing a build never means reusing a test result. A launcher
that builds for itself must retain that step unless it explicitly accepts a
compatible prebuilt artifact. No global target directory or cross-task reuse is
introduced here.

For a concrete unsigned Linux handoff, use the existing
[native GUI launcher](../scripts/native-tests/linux-gui/README.md). On a clean,
committed working copy with its documented prerequisites, build once, then use
the same executable for the normal smoke and the deliberate failure/cleanup
check. Choose two new results directories outside the project. For example,
after setting `results` to that external parent directory:

```bash
(
set -eu
: "${results:?Set results to a new external output directory}"
node scripts/native-tests/linux-gui/build.mjs
git clean -f -- apps/fluux/src-tauri/gen/schemas/linux-schema.json
git restore -- apps/fluux/src-tauri/gen/schemas/acl-manifests.json apps/fluux/src-tauri/gen/schemas/desktop-schema.json
app="$PWD/apps/fluux/src-tauri/target/debug/fluux"
check_native_source() {
  node --input-type=module - "$app" <<'NODE'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
assert.equal(git('status', '--porcelain'), '', 'Source changed; commit and rebuild before reusing')
const build = JSON.parse(readFileSync(`${process.argv[2]}.linux-gui-build.json`, 'utf8'))
assert.equal(build.commit, git('rev-parse', 'HEAD'), 'Source revision changed; rebuild before reusing')
NODE
}
check_native_source
node scripts/native-tests/linux-gui/run.mjs --app "$app" --evidence "$results/smoke"
check_native_source
if node scripts/native-tests/linux-gui/run.mjs --app "$app" --evidence "$results/failure" --fail-after-session; then
  echo 'Expected the post-assertion cleanup failure' >&2
  exit 1
fi
grep -Fq 'Requested failure-cleanup proof after native assertions' "$results/failure/native.log"
)
```

The producer requires a clean tree before building. Tauri generates an
untracked Linux permission schema and can refresh the tracked ACL manifest and
desktop schema from the plugin permissions. After a successful build, the
narrowly scoped commands remove only the untracked Linux schema and restore
only those two tracked generated outputs. They never discard pre-existing
edits: the producer refuses a dirty tree before starting. All other dirty paths
still fail the subsequent guards; no source or permission input is exempted.

The subshell stops on producer, source-guard or normal-smoke failure, so a
failed rebuild cannot fall through to an older executable. The second check
must exit nonzero **and** record the requested post-assertion failure in
`native.log`; an unrelated startup failure is not cleanup proof. Inspect both
`cleanup.json` files for removed profiles and no surviving owned processes.
Both `identity.json` files must record the same build commit and executable
SHA-256. Neither consumer invokes Cargo. The launcher checks the executable
digest, Dev identity and production-TLS variant; the explicit source guard above
adds the clean-tree and exact-revision checks, which the launcher itself does
not enforce. A modified timeout source must fail that guard before launch;
a clean checkout at a different commit must fail the commit comparison even
with that same artifact. Check this independently in a disposable checkout,
pointing `app` at the original executable and running only the source guard,
not the build or native consumers. After any source change, commit and rerun
the build rather than editing its provenance record. Changed toolchain/SDK/flags also require a new build even
when the source guard passes. Keep this limitation explicit in evidence.

GitHub remains the full-suite runner: the light `branch-check.yml` must pass for
each branch. For JavaScript changes, both the build/SDK and app/updater jobs must
pass on the same branch commit. Every batch keeps the full gates. A change sent back from a
batch must run both `ci.yml` and `platform-native.yml` by manual trigger at the
repaired version before rejoining. Local selection and task-local build reuse
do not replace any of those runs.

### Local Rust build caching

Use Cargo's normal local build cache and incremental compilation. The
[local sccache evaluation](benchmarks/sccache-2026-09-14.md) found a modest saving
when rebuilding in another worktree, with no clear benefit for small source
edits. This did not justify adding sccache installation and configuration to the
development workflow. Keep the toolchain's default linker and the existing
`Swatinem/rust-cache` setup in CI; the experiment did not evaluate CI performance.

The [unsigned Linux and macOS intermediate-cache pilot](benchmarks/rust-intermediate-pilot.md)
is an explicit opt-in evaluation, separate from this default workflow. It shares
only qualified registry dependencies, never reuses checkout-sensitive units,
executes tests privately, and must demonstrate equivalent native checks and at
least 30% median fresh-copy savings including queueing before reuse is retained. Its
portable policy checks run in the JavaScript gate; real tool/build comparisons
run only through the opt-in protocol. It changes no default Cargo path or check
selection.

## Experimental Android APK build

See [Android development: build and install](ANDROID_DEVELOPMENT.md) for the
SDK/NDK setup, device or emulator preparation, hot reload, standalone debug APK
installation, proxy limitations and troubleshooting.

## Experimental iOS build

See [iOS development: build and install](IOS_DEVELOPMENT.md) for Xcode setup,
simulator builds, iPhone/iPad signing and installation, isolated demo mode,
proxy limitations and troubleshooting.

## macOS Notifications in Local Development

Local desktop builds run under a **separate dev identity** so they never collide with an installed production Fluux:

| Build | Bundle identifier | App name |
|-------|-------------------|----------|
| Production (release, built in CI) | `net.processone.fluux` | Fluux Messenger |
| Local (`tauri:dev` / `tauri:build` / `tauri:install`) | `net.processone.fluux.dev` | Fluux Messenger Dev |

The override lives in `apps/fluux/src-tauri/tauri.dev.conf.json` and is merged in by the local scripts via `--config`. CI/release builds use the base config and are **never** affected. Tauri only auto-merges `tauri.<platform>.conf.json` files, so `tauri.dev.conf.json` applies only when a script passes it explicitly. (To build locally with the *production* identity, e.g. to test the release artifact, use the raw `npm run tauri build`, which uses the base config.)

Settings → Notifications reads `notification_settings_state` on macOS. It returns one snapshot of `authorizationStatus`, `badgeSetting`, `alertSetting` and `alertStyle` without prompting. Known-disabled badges or alerts warn; enabled alerts with a known `None` style also warn. Unknown SDK values and failed reads remain unknown, never disabled; unsupported states remain distinct. Fluux’s local sound/banner preferences remain separate. macOS notifications carry no native sound; the existing local sound switch controls Fluux’s own chime. An unbundled executable reports unsupported rather than denied or not requested. The existing `notification_permission_state` string contract remains unchanged for the runtime posting gate. The panel rereads on opening, focus and visibility changes; only an explicit click requests permission or opens System Settings.

The `notification-settings` browser journey uses demo-owned IPC responses, not real system settings or an installed app's authorization. Native enum mapping tests likewise do not establish visible Dock rendering or permission continuity after an update.

Run `bash scripts/native-tests/notification-settings/run.sh /absolute/path/outside/project` on macOS, choosing a new results directory. The launcher builds a throwaway unsigned `.app` for `notification_settings_isolated_native_probe --ignored`, reads only its dedicated identity's settings, retains stdout, stderr, environment details and a copy of `Info.plist`, and removes the bundle. It never requests permission or uses signing or keychain commands; a fresh identity normally proves the not-requested callback, not disabled badges.

### Why a separate identity

macOS binds notification authorization (`UNUserNotificationCenter`) to the app's **code signature *and* bundle id**, not the bundle id alone. A locally-built app that shares the production identifier inherits (but cannot match) the grant given to the signed production build, so notifications silently read as *"permission not granted"* even though **System Settings → Notifications** still lists the app as allowed. (The Dock count is separate from general notification authorization; a successful badge call is not a visible readback.) A distinct `.dev` identity gets its own authorization and never disturbs the production grant.

### TLS providers in development and production

Local Dev builds and plain `cargo test` use rustls with **ring**, so they do not
compile AWS-LC. Desktop production packaging enables `production-tls` through
the base `tauri.conf.json`; it selects **AWS-LC** with rustls' hybrid key exchange
preference. The server must support that exchange for it to be negotiated. On
mobile, the process default and No minimum remain on ring, including in
[opt-in hybrid candidates](MOBILE_HYBRID_QUALIFICATION.md). These candidates use
AWS-LC only for the two approved hybrid groups on numbered native XMPP offers.
Neither path changes OpenPGP end-to-end encryption or browser TLS.

The Dev config replaces `build.features` with an empty list. This also applies to
optimized local Dev bundles: Cargo's `release` profile alone does **not** select
production TLS. The provider is installed at process startup, before any HTTP
client, Tauri plugin or XMPP connection. Certificate and hostname validation use
the same paths in both modes; neither mode enables `--dangerous-insecure-tls`.

| Command | Native TLS provider |
| --- | --- |
| `npm run tauri:dev`, `npm run tauri:build`, `npm run tauri:install` (repository root) | ring |
| `npm run tauri build` (from `apps/fluux`, base config) | AWS-LC |
| `cargo test --locked` (from `apps/fluux/src-tauri`) | ring |
| `cargo test --locked --features production-tls` (same directory) | AWS-LC |

To exercise production TLS with a debug build, run `npm run tauri -- build --debug`
from `apps/fluux`. When building directly with Cargo for distribution, pass
`--features production-tls` explicitly. AWS-LC remains in `Cargo.lock` because
production needs it; `cargo tree --locked --edges normal,build,dev` shows whether
the current build actually includes it. Some plugins still compile ring in
production, but the process-wide provider is AWS-LC.

CI tests both native configurations and checks that the development dependency
graph excludes AWS-LC. `npm run check:tls-build` exercises the installed Tauri CLI's
config merging and Cargo arguments with a runner that stops before compilation
or signing. Run it after `npm ci`; it also requires Cargo on `PATH`.

### Bundled Dev communication notifications

Every bundled macOS Dev build through `tauri:build` or `tauri:install` now requires
a separate Apple-authorized Developer ID profile and explicit signing inputs.
Hot reload (`tauri:dev`) remains unchanged and is not reliable notification proof.
The ordinary Dev override still has no features; the bundled macOS helper adds
`tauri.dev-communication-macos.conf.json` last, selecting `macos-communication`
without `production-tls`. Other platforms and release configuration are unchanged.

Before an authorized owner builds, set:

```sh
export FLUUX_DEV_COMMUNICATION_PROFILE="/absolute/path/Fluux.dev.provisionprofile"
export APPLE_DEVELOPMENT_TEAM="8L55BDM864"   # same variable as the iOS scripts
```

`APPLE_TEAM_ID` takes precedence over `APPLE_DEVELOPMENT_TEAM` when both are set.
When `APPLE_SIGNING_IDENTITY` is unset, the build uses the only current Developer
ID Application certificate for the team listed in the profile, pinned by SHA-1
fingerprint; its private key must be in your keychain. If the profile lists
several, choose one explicitly:

```sh
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your organization (8L55BDM864)"
```

The identity may instead be the exact SHA-1 fingerprint of a certificate listed
in the profile. The public certificate must be a current Developer ID Application
certificate for the team, not merely an identity with a plausible name. The build
stops before compilation/signing if prerequisites are missing or mismatched. It
never searches the keychain for a certificate or falls back to ad-hoc/self-signing.

The local profile is not committed. Prefer storing it outside the project;
`src-tauri/macos/*.dev.provisionprofile` is also ignored. The helper maps it into
`Contents/embedded.provisionprofile`, preserves the Share Extension mapping and
distinct Dev App Group, and disables local updater **artifact generation** only.
The runtime updater and Updates settings remain enabled.

Ordinary local notifications can use self-signing without an Apple profile, but
the restricted communication capability cannot. The old automatic self-signed
bundled Dev path is intentionally replaced. This adds no APNs transport.

Signing and installation are separate owner operations, not prerequisites for
running the unsigned configuration/native tests. Do not use `tauri:install` for
those checks: it replaces an installed app. For actual notification testing use
an owner-signed disposable bundle in an isolated macOS test user with disposable
accounts. Dev and production share saved secrets; a temporary `HOME` or another
app folder does not isolate the real keychain. Changing the signer may prompt for
new notification or keychain approval.

See [Dev profile setup and renewal](MACOS_COMMUNICATION_PROTOTYPE.md#dev-profile-setup-and-renewal)
for Apple setup, strict validation and required signed-app proof.

## Legacy identifier migration

Desktop builds before `net.processone.fluux` used `com.processone.fluux` (and `com.processone.fluux.dev`). Each
platform keys the app's directories by identifier, including the webview's IndexedDB and localStorage, so
`src-tauri/src/identity_migration.rs` moves them once, at startup and before the webview exists:

- every `<root>/com.processone.fluux*` directory under the platform data, local data, config and cache roots (plus
  `~/Library/WebKit`, `Logs` and `HTTPStorages` on macOS) is renamed to its `net.processone.fluux*` counterpart;
- the Flatpak is published as `net.process_one.fluux`, an ID Flathub can verify against `process-one.net`, while the
  app identifier inside it stays `net.processone.fluux`. The manifest grants read-only access to
  `~/.var/app/net.processone.fluux` so Fluux can copy data and config from the preceding GitHub Flatpak.
  The previous installation retains its data. The older `com.processone.fluux` sandbox is outside this grant;
- a pre-existing destination for an unfinished transfer is kept as `<identifier>.pre-migration-<timestamp>`,
  never merged or deleted; if the transfer fails, migration attempts to restore it;
- Flatpak copies are staged alongside their destinations, with a `.identity-copy-complete` file containing the
  legacy identifier, then renamed into place. A matching completion file skips that copy on retry, preserving
  data written by the app even if another transfer failed;
- `.identity-migrated` in the app data directory records overall completion; a failed transfer leaves it absent
  and only unfinished transfers are retried.

Remembered sign-ins use one layout in `credentials.rs` on macOS, iOS, Windows and Linux: a JSON entry
under the bare JID and `last_user` naming the latest one. An erase lists the items the credential
store holds for the app (`SecretStore::names`) and deletes every entry named by a bare JID, so it
also removes the entry an earlier account left after a switch and entries earlier versions wrote.
The other secrets beside them, such as OpenPGP passphrases, end-to-end encryption stores and FAST
and MCP tokens, stay. Linux searches the Secret Service by its `service` attribute and deletes every
item of the service and account, in any collection and with or without the `target` attribute that
keyring 1 left out, so a duplicate does not stop the erase. macOS reads the combined item, the fresh
item and per-item copies, and lists a migration backup, recovery copy or staged restore under the
account it copies: erasing that account erases its copies, so an erase that left only a copy finds
it again. iOS lists the accounts of its service's generic passwords. Windows Credential Manager
offers no listing of one service's items, since `CredEnumerateW` filters only by a target prefix
and `keyring` targets are `<jid>.<service>`, which it matches only as spelled when saved. Until a
sweep succeeds on the PC, the first run of an erase that a logout or a sign-in with Remember me
unticked recorded sweeps (`SecretStore::sweep_earlier`): it lists every credential of the Windows
user with `CredEnumerateW`, keeps the target and account of each target of the form
`<account>.<service>` whose user name is that account, ignoring case, and whose account holds
credentials, keeps no name of the others, and deletes each kept one under that exact target, so
the erase removes the entries earlier versions left for accounts nothing else names; a service
whose name ends with this one gives none. Credential Manager returns each credential's secret too:
none is read, and each is zeroed before the list is freed. A sweep that succeeded writes
`earlier-sign-ins-swept` in the local app data folder; should that write fail, the app keeps the
sweep for the rest of its run, and each later sweep writes the record again without listing. The
sweep writes the record empty before it lists. An empty record that a later run of the app finds
belongs to a sweep that never recorded how it ended, such as one that succeeded before the app
quit with its record unsaved: that sweep may have succeeded, so nothing is listed again, and the
sweep fails once and then records itself done; on Windows the notice that a saved password may
remain (`login.keychainEraseNotKeptWindows`) says that trying again may not find a password an
earlier version saved, and to remove one in Credential Manager by its whole name, the account
address followed by `.com.processone.fluux`, since the service's OpenPGP passphrase, end-to-end
store, MCP token and pointer entries end with the service name too. A failed listing or delete writes
`failed` into the record, or removes it should that write fail, so the next such erase lists
again, and while the record cannot be read or written, nothing is listed: either way the sweep
fails, and each later run of that erase fails with it, so
the logout's notice shows it and no save goes through, until the next such erase sweeps again. A
later run of the same erase, such as before a save or a read, the full wipe `--clear-storage` asks for at startup, and
startup, which reads only `last_user` and its entry, never list. Besides what that sweep finds, the
erase deletes the account `last_user` names and the accounts the webview passes in
(`knownLoginAccounts` in `loginMinimum.ts`: the login prefill, a login another account replaced,
saved minimums, and per-account local and session data, each as stored and in canonical form, and
each prefill a sign-in under another name replaced, exactly as typed, which `fluux:replaced-login:`
keys keep, on Windows alone, until that account's local data is cleared). On such a store, a save that moves
`last_user` off another account first deletes that account's entry, under the spelling `last_user`
held, so a switch leaves no entry that only the replaced pointer named. It keeps that entry when
Credential Manager reaches it under the new name too (`SecretStore::same_item`: reading each name
finds the same stored target), since the write then replaces it in place; Credential Manager matches
names under a case table of its own, which the app does not reproduce, and a failed lookup fails the
save and keeps the entry. A Windows delete removes each entry a name reaches under the target it was
stored with, until the name reaches none, since a delete under another spelling left an entry both
spellings still read; an entry that stays fails the erase. A Windows save likewise writes into the entry its name reads,
under the target it was stored with, since a write under another spelling could add a second entry
while reads kept answering the first. A store that lists its items (`SecretStore::lists_items`) saves to its own slots without
listing them. Once
the Windows sweep is recorded, a sign-in of an account no local data names exactly stays. A store whose listing fails still erases the account `last_user`
names and reports the failure. An erase tries each account even after one fails, and keeps
`last_user` only while the entry it names survives; the next erase finds a failed account again. An
unreadable `last_user`, such as duplicate Linux items that `keyring` refuses as ambiguous, stops no
erase where the store's listing names it, and so every entry it could name: it goes, and the latest
sign-in saved after the erase was asked for names itself again. On Windows after its sweep, which lists nothing, an
unreadable `last_user` may hold the only exact name of an entry, so a save writes nothing and an
erase keeps it and fails, to try again. macOS reads `last_user` only from its current layout, but
lists one an earlier release kept in its own item, or a copy of it: an erase deletes that one too.

`credentials::COORDINATOR` orders the saves and erases of a sign-in that a page asks for. It keeps
them in memory for as long as the app runs, and nothing across a restart. Messages in flight can
reach the app in any order, and Tauri starts an async command's body on a task of its own, so the
arrival order says nothing: every save and erase record carries the page's id, drawn at random when
the page loads, and its place among that page's requests (`page` and `seq`), in the order its
callers asked. It also names the pages its window loaded before it (`earlier`, a list the webview
keeps in `sessionStorage` and adds a page to before that page's first request): a request from one
of them that first reaches the app after it is older than anything the later page asked, so a save
writes nothing and an erase record records nothing and fails, since that later page may have saved
a sign-in since. An erase is recorded (`record_credential_erase`, which touches no store before it
answers) with its mode (explicit for a full wipe) and the accounts the webview remembers, and the
app starts it at once on the blocking pool, since a `delete_credentials` from the same page can
arrive first and find nothing; `delete_credentials` runs it too. A save its page asked for before
an erase it recorded writes nothing (it answers false), whenever it reaches the app, and a record
that arrives twice, or after a later one from its page, records nothing. A save and an erase take
turns on the store, so an erase recorded while a save writes runs after the write and removes it. A
save first runs an erase recorded before it, and fails while that erase fails. That failure starts
with `earlier-erase-pending:`, and the sign-in form then says that a password saved earlier could
not be removed yet and how to try again, rather than that the keychain is locked. Each run reaches
the store, so one that failed for a reason that passes, such as a Secret Service not yet running,
succeeds on the next. On macOS the user's refusal to delete an item an earlier release left, told
by its status code, is shared for the launch as a refused read is, so one logout's several runs ask
once; an explicit (clear-data) erase asks again. The erase stays recorded until a run succeeds, and
the next save, read of the saved sign-in or erase tries again. A reload of the page keeps it, since
the app holds it; a restart of the app drops it, and the person logs out again or signs in with
Remember me unticked. A run with nothing recorded asks nothing of the store, so it shows no macOS
authorization dialog; an erase recorded while one runs stays for its own run. Reading the saved
sign-in (`get_credentials`) runs a recorded erase first, so a password a logout meant to remove is
not loaded while the app runs.

In the webview, an explicit erase (logout, or a sign-in with Remember me unticked) is recorded with
`markCredentialErasePending` before it runs, with `force` for a clear-data logout or a full wipe;
recording clears the autofill flag, and a save asked for before it never sets that flag again.
Logout records its erase before it disconnects, because on desktop the reload that follows can end
the page before logout's own erase is done. Until it has called disconnect it holds the sign-in form
(`logoutPreparation`), whatever it does with local data, on every keychain but Android's: a terminal
socket error would otherwise open the form first, whose desktop reload ends the page before the
erase is recorded. The sign-in form that logout opens runs the erase
again, which asks nothing of the store when none is left, and loads no saved password. An earlier
version can leave a password with no webview flag, so an explicit erase reaches the store even when
the webview knows of no save. The `--clear-storage` full wipe records an erase of its own, later
than every save before it, while local data still names the accounts. Recording waits, within the
keychain deadline, for the app's answer, and the action's own erase, not one the sign-in form starts
meanwhile, takes that wait off its deadline, so the two hold a logout no longer than the erase alone
did. The deadline is measured on `performance.now()`, which a correction of the date does not move.
Without the app's answer in time the action goes on, and its erase asks nothing of the app, which
may have no record to run; an answer that comes later still counts. The window marks in
`sessionStorage` that the app answered it recorded the latest erase (`xmpp-credential-erase-settled`):
a page removes the mark before it sends a record, which a full `sessionStorage` still allows, and
writes it back on the answer. The desktop reload after logout keeps the mark and a restart drops it,
so a reloaded page without it reports its erases not done and saves no password until it records
an erase of its own. A page that cannot add itself to the window's page list sends no save or erase
record, since no later page could name it: its save fails, and its erase sends nothing and reports
that it is not done; its next save or erase tries again. A full `sessionStorage` can refuse the
writes this needs, as when the first page of a launch first adds itself at logout, so the sign-in
form's desktop reload also carries an erase the app has not answered in the history entry's state
(`keepEraseOutcomeAcrossReload`), without its accounts: the page the reload loads takes it out,
reports the erase not done, saves no password until it records an erase of its own, and marks the
window again where `sessionStorage` takes writes. A save asked for after an erase waits,
within the keychain deadline, for the app to answer that it recorded that erase, since a record
reaching the app after the save would erase it, and fails with `earlier-erase-pending:` when the
app rejected the record or did not answer. `deleteCredentials` answers whether the latest erase the
window asked for is done. When it is not, the person is told a
saved password may remain and how to try again: by the sign-in form that logout opens, and in the
chat view's toasts after a sign-in with Remember me unticked. The Remember me message for a save
refused this way shows whole, and tells the person to log out, quit and reopen the app, then sign
in with Remember me unticked, which asks for the erase again in a new launch, before using Remember
me again: macOS keeps a refused authorization until the app quits, and the quit drops the erase the
app still owed, so a Remember me save after it would not ask again. Unticking Remember me erases
saved sign-ins even when the form did not load them, such as when a link chose the account, and the
sign-in waits for that erase.

A saved password belongs to the account and server it was saved for (`savedSignInFits`), on every
keychain. Servers are compared as the connection targets both resolve to, with the host name in any
case but the route kind, port, path and query as written. The sign-in form and the keychain startup
use it only for the account and server last entered in the form (`xmpp-last-jid` and
`xmpp-last-server`), which the form writes before its save: a save that failed leaves an earlier
account's password in the keychain, and that account is not reopened. When no account was entered
yet (`xmpp-last-jid` is absent), they take the keychain record as it is. The FAST fallback and the
keychain retry run only when an account was entered, and only with a password saved for that account
and server. The form leaves the saved password out when a link chooses the account while it reads the
keychain, and empties the password field when the account or server changes, by typing or a link,
unless the person typed the password. On a keychain platform, a sign-in to another account or server
than the tab session's also removes that session, which a reload, such as the desktop one after a long
sleep, would otherwise restore before reading the keychain. On iPhone, where a plain localStorage write
reaches native storage later and its failure goes unseen, a sign-in to another account or server first
stores both keys in one confirmed native write (`persistNativeLocalItems`); when that write fails, the
form shows why and does not sign in. A sign-in submitted while an earlier one's write is still pending
first waits for it (`nativeLocalWritesSettled`), so it compares with what that write left on disk, and
the replaced tab session is removed once the new choice is stored, even when an edit or a link stops
that sign-in there. A reload can still land between that write and the session's removal, so on a
keychain platform startup restores a tab session only when it fits the account and server last entered,
and removes one that does not (`restorableSession` in `useSessionPersistence`).

The keychain service name stays `com.processone.fluux`. On macOS, `macos_secrets.rs` packs
remembered credentials, `last_user`, OpenPGP passphrases (including inactive accounts), and the MCP token
into one versioned `secrets-v1` item. Startup, credential commands, OpenPGP and MCP share its
mutex-protected cache. Normal consumers decrypt one item. A changed identity may still require
keychain approval for that current item. A user denial/cancel (`-25293`, `-128`) is cached for the
launch; a new process tries the current item again. Malformed or unsupported current bundles stay
cached as failures without overwriting them; transient current-item errors retry on the next call.

An absent `secrets-v1` now means an empty store. Startup never enumerates, reads, imports or rewrites
individual legacy items and never schedules automatic duplicate cleanup. Readable and inaccessible
originals alike remain untouched by launch and ordinary saves. Users whose remembered credentials
exist only in legacy items need to sign in again. Their next save writes only a new current bundle;
it does not import unrelated old tokens or passphrases. Existing `secrets-v1` and restored
`secrets-fresh-v1` data keep their existing storage and routing. A token held only in an individual
legacy item is not imported: the next MCP start generates a new token, and existing MCP clients
must be configured again with that token.

Legacy-only OpenPGP passphrases and separately stored backup/recovery copies are never loaded,
including during prewarm, normal unlock or keychain retry. An existing key protected only by one
of those items stays locked at every launch without an old-item prompt. The user must restore
from a backup or replace the key; fresh sign-in does not recover encrypted history. Already-loaded
`keychain-recovery:` copies inside the current bundle remain usable. This does not eliminate
prompts for a refused current bundle.

Normal reads and keep-data logout do not clear denials. Explicit full wipe (`force: true`, including
`--clear-storage`) can retry a refused combined item once, in its erase's next run; a later run, such
as the next read of the saved sign-in, keeps the refusal. OpenPGP Settings retry can reread its
held current-bundle refusal once per press. A second denial remains cached.
Deterministic decode/version failures are never cleared by that retry.

Retained originals are a compatibility snapshot, not a synchronization mechanism. Ordinary startup
never imports later changes made by 0.18.0. New-version saves and token resets update the combined
item only. Explicit logout removes every remembered JID and `last_user` from the combined item, the
old layout and their migration backups; OpenPGP forget does the same for its passphrase, including
account-scoped recovery copies already inside the bundle.
Forget runs its locks, disk work and keychain
authorization on the blocking pool, so the command does not freeze the window. Each account's unlock,
backup import, subkey rotation and forget take turns, in request order: an unlock requested after a
forget's deadline passes waits until forget ends, so a replacement key is never saved under the
passphrase forget is deleting. Unrelated accounts remain intact. Current bundled secrets are erased before attempting old-item cleanup, so an old-item authorization failure cannot
leave the current password/passphrase in the bundle. Cleanup errors reach the caller and Rust log,
and the matching old item plus its backups are all attempted. macOS clears `last_user` when
credential erasure succeeded but old-copy cleanup failed, then reports the cleanup error. Startup
does not schedule duplicate cleanup.

A light scratch-keychain probe showed prompt-free deletion for the owner and an already-trusted Dev
identity. An untrusted Dev identity was refused with `-25244` while dialogs were disabled. Therefore,
explicit cross-identity erasure is not unconditionally prompt-free: it may need authorization, and
refused old copies can remain. Explicit logout/forget permit prompts to erase every matching copy.
On untrusted identities, logout may ask once
per old item, including backups. Only explicit macOS keep-data logout allows two minutes for
credential authorization, without a competing shorter deadline. Login with Remember me unchecked,
full wipes, `--clear-storage`, and other platforms retain their previous 2.5-second bounded wait,
which covers both recording the erase and running it.
The session is cleared before waiting, so the UI can leave ChatLayout. Only macOS OpenPGP forget uses
the two-minute key-material deadline; forget on other platforms retains its routine deadline.
Actual authorization dialogs have not been exercised.

On native startup, either the encrypted key file or its `.pre-restore` sibling counts as a
persisted identity. If a restore stopped after replacing the key file but before promoting its
staged secret, loading can put back that sibling. Recovery requires the current file to be missing,
unparseable or unable to unlock, and the sibling's encrypted secret material to decrypt with the
currently stored passphrase. A loadable current key always wins; permission and other I/O errors
on the current file stop loading without replacing it. Failed recovery retains the files; successful
recovery atomically writes the previous key back and attempts to remove the sibling. The focused
`restore_recovery_*` and `interrupted_second_restore_recovers_on_restart` storage tests cover this
contract.

When a key file exists but the current passphrase is missing or fails real decryption, unlock
tries only account-scoped `keychain-recovery:` copies already loaded from `secrets-v1`. A copy that
decrypts the key is used in memory, without replacing the active slot, bumping the revision or
invalidating another running cache. Release and Dev can therefore unlock different local key
files without flipping their shared slot. Invalid copies are skipped; failed lookup preserves the
original missing/decrypt error so the UI still recognizes `key-unrecoverable`. A valid current
passphrase never looks up recovery copies. Explicit forget removes the matching bundled copies.
No path reads or adopts an individual old passphrase, even after an explicit keychain retry.
Keys protected only by old items stay locked until backup recovery or replacement; creating a
new key does not decrypt history protected by the previous key. The encrypted key files and
browser/IndexedDB data are untouched. The desktop E2EE store is not used at startup, and
unrecognized entries under the service are preserved too.

Startup no longer requests migration approvals for individual old items. A trusted current bundle
needs no approval; an untrusted changed identity may still require current-item approval. The previous
`.keychain-reowned` marker is unused. Windows, Linux and iOS retain their layouts.

Release and Dev still share the service and combined item; neither re-creates the other's entries.
A separate file lock and a single, atomically replaced revision value refuse stale writes from another
running cache, without a second keychain decrypt. Reads hold a shared lock only to capture the revision,
then release it before decrypting. One copy waiting for authorization therefore holds no revision lock:
neither reads nor writes in another copy wait on that copy's dialog. Writes retain an exclusive lock
through the revision update and keychain mutation, advancing the revision before changing the item.
A reader whose lookup overlaps that mutation retains its earlier revision and cannot save stale data.
Identical saves skip writes; deleting an absent bundle entry still cleans matching old copies but does
not rewrite the bundle.
A missing, unreadable or invalid revision file never blocks reading secrets: only writes are refused
when the cache cannot establish a revision. Restart the stale app before saving again. Ad-hoc rebuilds
may require one new access approval. This remains the file-based keychain, with no new provisioning
profile or protected-data entitlement.

Run the focused native regression only with disposable keychains:

```bash
FLUUX_KEYCHAIN_RESULTS=/absolute/path/outside/project bash scripts/native-tests/macos-keychain/run.sh
```

The launcher builds the Rust test host, copies it into old-release and Dev ad-hoc identities, and uses
explicit keychains under a scratch `HOME` with `FM3000_LOCAL_CODESIGN_DIR`. It tests two-process
startup without migration for readable, refused and invalid legacy sources. Current-bundle fixtures
are prepared explicitly, never by asking production startup to migrate them. It retains one-denial
and shared-identity coverage, an obsolete pending-cleanup field with a changed original,
no-op writes, atomic revisions, unavailable revision tracking, token rotation and logout.
Every native keychain operation targets the launcher's explicit disposable keychain.
A second process reads while another reader holds the
shared revision lock; exclusive writes still exclude readers and writers. A test barrier pauses a production
read after revision capture and before native lookup for each combined item. The other identity completes
credential saving, logout, MCP reset and encrypted OpenPGP save/reload before that reader resumes;
the resumed reader cannot write over the newer revision. The barrier models an authorization wait,
not the signed application's dialog. Native invalid UTF-8,
malformed JSON and future-version fixtures each produce one old combined-item read across startup
consumers and explicit retry, with no item replacement; explicit erase also checks the independent
fresh store once. It runs the focused secrets, credentials, OpenPGP storage
and asynchronous forget Rust tests under the same scratch HOME, including empty legacy startup,
transient current-item retries, denial/decode caching, explicit erase retry, memory-only recovery across
Release/Dev relaunches, and error propagation/logging. Dialogs
are disabled; the transcript shows native access results, not real signed-app dialogs. No default/search-list change or secret
output is involved. Real signed-app dialogs remain unqualified.

A Flatpak bundle with a new app-id installs next to the previous one rather than replacing it. Its metainfo lists
`net.processone.fluux` under `<replaces>`. The previous ID was never published on Flathub, so
`end-of-life-rebase` does not apply. Review the read-only migration permission with Flathub before
submission. Without that permission the migration finds nothing to copy.

To replay the migration, quit the app, delete `.identity-migrated` and the
`net.processone.fluux*` directories (including their per-copy completion files), and
restore the `com.processone.fluux*` ones. In the Flatpak, delete the
`~/.var/app/net.process_one.fluux` sandbox instead.

### Desktop E2EE plugin storage

`TauriKeychainStorageBackend` implements the SDK `StorageBackend` for one bare
account JID and one native namespace. Equivalent spellings of a bare JID address
one account. Each desktop profile has its own snapshots, locks and master-key
entries. A same-filesystem rename keeps the profile identity. A folder copy,
writable Btrfs snapshot, or cross-filesystem move that carries sealed data stops
with `e2ee-store-unrecognized-profile`. The app does not open or erase the
original keys or create replacements. Restore the original profile or use a
separate empty profile; transferring a sealed store between drives is not
supported. On Btrfs, the store requires readable kernel mount records and
blocks access, including confirmed erasure, when it detects duplicate volumes.
A byte-for-byte clone mounted alone may be indistinguishable from the original.
The native account snapshot commits all
namespaces under one filesystem lock. Each AES-256-GCM record authenticates its
account, namespace and name; the snapshot tag authenticates the complete set of
names and ciphertexts. A missing record in an authenticated snapshot is normal.
A damaged snapshot or a snapshot missing its key (or vice versa) fails closed.
Names are not encrypted. This detects edits to a snapshot, not rollback of the
entire store to an older valid snapshot.

The master key is a logical `SecretStore` entry. macOS uses the existing
`secrets-v1` item; Linux and Windows use the existing desktop keyring service.
On Linux, if a working session bus confirms no Secret Service provider is
running or activatable, a new account can use a separate mode-0600 key file.
That fallback protects access by file permissions, not by the OS keychain.
The file is usable only while Linux confirms there is no provider. A locked
provider, a missing entry in an available provider or a failing bus does not
permit using it. On macOS, erasure confirms the current combined item before
removing the local snapshot; it does not touch fresh or legacy items.

On Linux, `cargo test --locked --bin fluux production_probe_requires_confirmed_provider_absence`
requires `dbus-daemon`. It launches private test buses and never contacts the
user's session bus or keyring. To check writable snapshot isolation, set
`FLUUX_TEST_BTRFS_DIR` to a disposable writable Btrfs directory and run
`cargo test --locked --bin fluux writable_btrfs_snapshot_has_an_independent_sealed_store -- --ignored --nocapture`
with `btrfs-progs` installed. To check duplicate mount refusal, set
`FLUUX_TEST_BTRFS_ORIGINAL` to a mounted disposable volume and
`FLUUX_TEST_BTRFS_DUPLICATE` to a separate disposable mount point. Set
`FLUUX_TEST_BTRFS_CONTROL` to an isolated test controller. Its `attach` action
must take a consistent byte-for-byte copy after the fixture writes its store
and mount both volumes, with the original mounted first. Its idempotent
`detach` action must remove the duplicate and leave the original mounted.
Use a kernel that assigns a different mount UUID and statfs ID to the copy. Run
`cargo test --locked --bin fluux detected_btrfs_duplicate_blocks_both_volumes -- --ignored --nocapture`.
Both fixtures use disposable credentials.

The desktop registrar checks `e2ee_omemo_availability` before opening this
adapter. The probe does not open the sealed store. Flatpak stays blocked if
its app data is on Btrfs or its filesystem cannot be identified; the
sandbox hides the mount records needed to protect the original key.

On Linux, Settings → Encryption → OMEMO separately calls
`e2ee_store_linux_status` for the opted-in account. It reads only an in-memory
result. Ordinary sealed-store operations confirm the backing after successful
initialization or after authenticating the snapshot. A local file also needs
to be a regular file with mode 0600. The status command does not touch the
filesystem, contact Secret Service, or unlock anything. It cannot infer file
mode merely because a provider is missing. A failed account open, a failed or
empty load, or an erasure clears the last confirmation. Settings subscribes to
`e2ee-store-linux-status-changed` before reading the result. The event carries
no account or mode; it tells the view to reread the status of its active account.
A confirmed mode describes backing, not a live provider health or unlock check.
The command doesn't change eligibility.

For an opted-in account, install the adapter under `omemo:2`; do not replace
the OpenPGP storage backend. Turning OMEMO off withdraws that device's PEP
entries rather than deleting local keys. Do not use `e2ee_store_delete` for
account erasure or wire `e2ee_store_erase_account` to ordinary logout. Invoke
erasure only after the user confirms erasing that account's local E2EE data.
A failed erasure may be retried explicitly.

The opted-in desktop registrar also enables OMEMO 2 signed-prekey maintenance.
The 28-day schedule starts at confirmed publication, or at the first successful
post-upgrade registration for a pre-existing key of unknown age. Bundle refills
do not reset it. The sealed `omemo2/signed-prekeys` record holds the active key,
any pending replacement, and the previous key with its recorded expiry. A
replacement is durable before publication on the existing device bundle item.
After a rejection or an uncertain result, retry the same ID with the current
pool. Only its acknowledged publication commits promotion and the 28-day grace
period in one write. Maintenance does not write device lists, run from archive
reads, or change legacy keys by default. To suspend new rotations, keep the rotation-aware
reader and publication path: an unacknowledged candidate might already be on the
server, and an older build that only reads the original slot cannot safely read
such profiles.

Legacy rotation is a separate **off-by-default** desktop build flag.
Set `VITE_OMEMO_LEGACY_ROTATION=true` only for an opted-in test build. The
desktop guard still requires an eligible OMEMO account. Enabling this flag
migrates the existing legacy key to the sealed `legacy/signed-prekeys` record.
Turning the flag off stops new candidates while preserving pending recovery
and expiry. Do not downgrade a migrated profile to a slot-only reader.
See the [rotation policy and rollout checks](OMEMO_LEGACY_ROTATION.md).

### Server backup status and backup identity

XEP-0373 §5 gives a backup no id, hash or signature, and it is encrypted, so Fluux keeps its own
record of the exact file it confirmed (`backupIdentity.ts`): a versioned per-account entry holding the
SHA-256 of the decoded backup packets (armor wrapping never changes it), the sorted primary and subkey
fingerprints the file holds, how it was confirmed (`publish`, `restore`, `install`, `check`, `adopted`)
and when. Native bundles report every component of the full certificate, retired subkeys included
(`componentFingerprints`), because their public armor omits retired encryption subkeys.

The record is written only with proof, from the bytes the server holds: after a publish, a direct
server restore, an install proven against the server backup (identical encrypted packet bytes, or the
backend decrypts the server file with the install passphrase, including the legacy-code fallback, and
finds the installed fingerprint; the record then uses the matched server key's components and the
server file's hash, never the imported file's), or a successful Check with code. A file install never
publishes or heals a secret backup, and a failed read or decryption leaves prior state alone. A record
that cannot be stored is never used: the older fingerprint marker is dropped with it so a later read
cannot adopt whatever file the server then holds.

Each Settings read (`inspectSecretKeyBackup`) hashes the backup `fetchSecretKeyBackup` already downloads
and reports `confirmed` (same file, every part of this key held), `changed` (another file),
`out-of-date` (same file, this key has a part the record lacks, as after a rotation whose backup publish
failed), `unconfirmed` (no record) or `unknown` (a failed read, hash or key read; never confirmed), plus
`absent`. A device that holds only the older fingerprint marker for its current key records the current
backup at its first read (`adopted`); a replacement made before then stays undetected. Check with code
(`checkBackupWithCode`) decrypts in memory only, never installs, publishes or changes the key, and a
wrong code changes nothing; a backup that opens but holds another key records nothing and Settings keeps
the existing mismatch status. That ownership evidence is bound to the hash of the file it describes, so
a replaced or newly checked file never inherits it.

Settings treats every state except `confirmed` (and `absent`, which has nothing to replace and whose rotation publishes no backup) as "a backup may exist" for replacement, rotation and
deletion: one certainty reading drives the status, the factual known-presence replacement warning, the
rotation warning and rotation's backup-code acknowledgement. Rotation re-publishes in these states,
deliberately replacing the existing backup and code, even when another device created them. A backup the
record (or a check) shows to hold another primary key keeps the older policy: the foreign-backup warning,
and a rotation that leaves that backup alone. Only a
failed raw presence probe offers Check again; `unconfirmed`, `changed` and `out-of-date` offer Check with code; `absent` and `confirmed` do not. Deleting the
backup or the identity clears the record and the marker. Markers from the earliest namespace are ignored.

### Guided macOS backup recovery

If native secret storage fails while loading an existing OpenPGP key, registration retains a
recovery-capable plugin with `key-storage-unavailable`, distinct from absent keys, desynchronized
key material, network failures and unknown native outcomes. App offers recovery once for that
plugin's failure episode. Dismissal changes no identity. **Restore from backup** remains in
Settings → Encryption → OpenPGP outside the ready-key gate; storage refusal does not prompt again there.
Recognized desynchronization/corruption retains the identity-choice dialog, including replacement,
at startup, the Settings auto-prompt and the toggle, with or without a server backup.

Server and file recovery first decrypt a read-only preview. Server code entry uses the ordinary
backup-code mask; file imports retain their header-defined input and trimming rules.
Even a single automatically found key
requires fingerprint confirmation, naming the account and local-key replacement. Only the final,
account-bound macOS recovery install passes `withoutMigration: true`; ordinary imports and other
platforms keep their storage path. Legacy backup-code fallback still works, but recovery does not
heal/re-publish the secret backup. Public-key publication, trust subscriptions and the key-unlocked
notification resume after durable save. Old items remain, and this account uses fresh storage on
later launches. Fresh storage still needs accessible protected storage; recovery cannot bypass a
locked login keychain. Identity replacement, cleanup and release publication are not part of this
flow; the keychain retry below is a separate last resort. A native import that times out or reports uncertain durability/rollback is not resent within the process,
even if the plugin is replaced or the WebView reloads. The first uncertain result immediately shows
localized restart guidance and disables confirmation, while native details remain available separately.
Restart first to load the durable outcome.

When macOS refused the keychain read this launch and the server reports no backup, Settings →
Encryption also shows a folded **Advanced: ask the keychain again** panel. It never runs on its own.
Deciding whether to show it (`openpgp_keychain_retry_available`) inspects only cached answers: it
answers `held`, `not-held`, `pending` while a read is under way, without waiting for that read, or
`unlocked` once the native store holds the key unlocked.
Each press of its button (`openpgp_retry_keychain_access`) makes one OS request under the
`secrets-v1` cache lock: a refused combined load is loaded again, never an old per-account item.
A new refusal is cached
like the first; any other failure keeps the earlier refusal, so nothing reads again before the next
press. A granted read unlocks the existing key in place, and the App then publishes it and decrypts
waiting messages as after a normal start. The retry never generates, restores or deletes a key, and an
account restored into fresh storage never reads its old items again. The plugin's key operation
lasts until the unlocked key is published, so a restore or replacement started meanwhile is refused,
and a log out or another key during that time rejects the retry's result. While a press waits for
macOS, the restore entry beside the Settings panel is disabled. When macOS allows the read
but the key still does not unlock, the refusal is spent: the panel keeps the failure and its details
and disables its button. A press that outlives its time limit while the prompt stays open has not
spent it: the store answers `pending`, so the panel keeps the failure and its button. Once the user
answers that prompt, the next press reads again after a refusal, or uses the key a granted read
unlocked. Such a late grant leaves the key unlocked natively while the App still has it locked: the
store answers `unlocked`, and the panel, also when Settings opens again, offers **Use the unlocked
key**, whose press uses that key without reading the keychain, as the next normal start would.
A newly registered plugin gets a new, folded panel. The panel stays hidden while a server backup
exists or its probe fails (unless the key is already unlocked), while a restore awaits restart,
once the App uses the key, and outside desktop macOS. A desynced key with a readable but stale
current passphrase opens the identity choice without a keychain retry: no authorization refusal
is held, and old passphrase items are never read.

The controlled fixture uses committed encrypted backups, DemoClient's local protocol primitives,
and the actual App/plugin/SDK deferred-decrypt path. Browser tests mock native IPC. The opt-in
Tauri/WKWebView host includes production OpenPGP commands with injected filesystem-backed logical
secrets, uses a scratch HOME and its own app identifier/profile, registers no credential plugins,
and neither signs nor installs anything. A waiting ciphertext made before restore must decrypt in
the current session and after closing/reopening that host; its operation log rejects old-item reads
on restart and checks that the other fixture account and credential stay unchanged.

```bash
npm run build:e2e
npm run preview -w @xmpp/fluux -- --host 127.0.0.1 --port 5197 --strictPort
# In another terminal, use new absolute disposable directories, not existing data:
FLUUX_E2E_PORT=5197 npm run test:e2e -- --project=backup-recovery-chromium --project=backup-recovery-webkit
bash scripts/native-tests/backup-recovery/run.sh /tmp/fluux-recovery-server server
bash scripts/native-tests/backup-recovery/run.sh /tmp/fluux-recovery-file file
bash scripts/native-tests/backup-recovery/run.sh /tmp/fluux-recovery-retry retry

```

The former `migration-*` and `retry-copy` journeys required automatic enumeration of individual
legacy items and have been retired. The storage regression suite now checks that startup leaves
those items unread, including refused originals and separately stored backup/recovery copies.
The former `retry-desync` journey depended on old-item passphrase recovery and is also retired.
The `retry` journey now exercises a refused current bundle; server/file fixtures keep the valid
passphrase only in an old item, which must remain unread before and after backup recovery.

Each native invocation runs restore and process restart with the same scratch storage, bounds its
owned processes and refuses to replay an existing lab. It substitutes `security` and `codesign`
commands and rejects any attempted use. The host runs only with `--run-recovery-host` and a scratch
HOME marker; normal `cargo test` compiles it but does not open a window. The `retry` journey keeps
the key's real passphrase in its refused current bundle, declines the startup restore, opens the Settings
panel, refuses the first press and allows the last. Between them, a press waits on a held prompt
until its time limit (shortened for that press) expires: the store must answer `pending`, the panel
must keep the failure and its button, and once the prompt is refused the store must answer `held`
again. The last press also outlives its time limit, and the user allows its prompt afterwards: the
store must answer `unlocked` while the App still has the key locked, and Settings opened again must
offer **Use the unlocked key**, whose press reads nothing. Before the first and last press it also
calls the login prewarm and the normal unlock,
unregisters the plugin and lets the App's registration hook register a new one (declining the restore the App offers again), reconnects, and reopens Settings. The driver
marks each of these steps in the operation log, which must show no read in any of them or after the
refused held prompt, one current-bundle read at startup and one request for that item per press,
none when the unlocked key is used, the key file unchanged while locked, no fresh-account route,
and only the current bundle read on restart. No journey may read an individual old item. After each restore,
the `server` and `file` journeys check that the restored account is not offered the retry, that a
direct retry request answers with the restored key, and that nothing reads an old item. These fixtures prove the
application and injected native storage chain, not a real login keychain, signing identity, remote
XMPP service or another person's Mac. Real keychain qualification remains separate.

## Screenshots

Generate marketing and documentation screenshots from the demo mode using Playwright:

```bash
# One-time setup: install Chromium for Playwright
npx playwright install chromium

# Generate all screenshots (starts dev server automatically if needed)
npm run screenshots
```

This produces a set of PNG files in the `screenshots/` directory covering major features in both dark and light mode: 1:1 chat, group chat with members panel, conversation list, contacts, polls, code blocks, encrypted messages, encryption settings, whispers, admin dashboard, settings, theme variants, and right-to-left locales. See the [visual overview](../screenshots/OVERVIEW.md) for the full gallery.

The script navigates the demo at `/demo.html?tutorial=false`, freezes the animation timeline, and captures each view at 1280×800. To add or modify screenshots, edit `e2e/screenshots.ts`.

## Windows Test Builds

Windows installers cannot be cross-compiled from macOS or Linux: the MSVC toolchain, WiX, and NSIS all require Windows. To try a branch on Windows before it is released, dispatch the **Windows Test Build** workflow (`.github/workflows/windows-test-build.yml`). It runs on `windows-latest`, builds both installers, and attaches them as a run artifact (14-day retention), with no tag and no GitHub release.

### Windows keyboard focus

Fluux uses a single webview. Keep the explicit `tauri/unstable` opt-in disabled in
`apps/fluux/src-tauri/Cargo.toml` to preserve keyboard delivery after Alt-Tab on
Windows. `npm run test:tauri-features` runs
`apps/fluux/src-tauri/check-tauri-features.mjs`, which parses the manifest with
Node and the declared `@iarna/toml` dependency and rejects that opt-in. The `Rust`
job in `.github/workflows/ci.yml` also runs this guard, including for Cargo-only
changes.

The native Windows GUI smoke proves in-window typing and Tab focus, not keyboard
delivery after switching windows or restoring from the tray. On Windows, verify that
after returning with Alt-Tab, Ctrl+K opens the switcher and plain typing reaches
the webview without a click. Also verify that restoring from the system tray
delivers keyboard input with no focus oscillation.

### Triggering the build

The workflow is manual-only (`workflow_dispatch`); nothing runs it automatically. Because GitHub only exposes `workflow_dispatch` from the default branch, **the workflow file must be on `main`** before you can dispatch it, including against a feature branch. Once it is there, the branch you pick is what gets built.

From the command line:

```bash
gh workflow run windows-test-build.yml --ref my-feature-branch
```

Omit `--ref` to build `main`. The command confirms the dispatch but does not report a run ID, so list the runs to pick up the new one:

```bash
gh run list --workflow=windows-test-build.yml
```

Then follow it to completion (roughly 25 minutes on a cold Rust cache, much less once warm):

```bash
gh run watch <run-id>
```

From the web UI instead: **Actions** → **Windows Test Build** in the left sidebar → **Run workflow** → choose the branch → **Run workflow**.

### Getting the installers

When the run finishes, download the artifact into the current directory:

```bash
gh run download <run-id>
```

Or use the **Artifacts** section at the bottom of the run's summary page. Either way you get a zip named `fluux-windows-<branch>-<sha>`, with `/` flattened to `-`, so `mr/my-feature` becomes `mr-my-feature`, since artifact names cannot contain slashes. It holds two files:

| File | Installer |
|---|---|
| `…_x64-setup.exe` | NSIS: per-user install, no admin prompt  |
| `…_x64_en-US.msi` | WiX: the MSI, for Group Policy or scripted deploys  |

These are Tauri's raw bundle names, so they still carry the `Fluux Messenger_<version>_` prefix; `scripts/rename-release-assets.js` renames assets only while the release is a private draft, and it does not run here.

Copy either to the Windows machine and run it. The run summary page also records the branch, commit, and version that produced the build.

These aspects differ from a release build:

| | Test build | Release build |
|---|---|---|
| Code signing | None: SmartScreen warns on first run ("More info" → "Run anyway")  | Azure Trusted Signing |
| Updater artifacts | Disabled (no signing key, no `latest.json` to serve) | `.sig` files published |
| Windows package version | Unmapped numeric config version | Mapped desktop release version |

The test build retains the production identifier `net.processone.fluux` and WiX
`upgradeCode`, but does not apply the release job's Windows version mapping.
It uses the unmapped numeric version from `tauri.conf.json`; a mapped release
can therefore have a higher installer number and refuse replacement by this test
build. Use a disposable installation, not your release installation. This workflow
cannot qualify replacement or ordering of mapped desktop releases.

The desktop startup log reports the build's short Git commit as `commit` on the
`[Environment]` line. The native build script refreshes this value when the
checked-out commit changes, even when Cargo reuses the same target directory.
Builds without Git commit information report `unknown`.

On updater-enabled desktops, Settings → About and Settings → Updates display the
same installed release version, separately from the numeric installer version.
On other platforms, About displays the bundled application version. Use the disposable update-candidate workflow
and native journeys in [Release](RELEASE.md#qualification-before-activation) for
release ordering qualification.

## Windows Installer Artwork

The MSI and `.exe` installers carry four branded bitmaps. They are committed under `apps/fluux/src-tauri/installer/windows/` and referenced from `bundle.windows.wix` / `bundle.windows.nsis` in `tauri.conf.json`. They are **not** release-cadence assets. Regenerate them only when the artwork itself changes.

Sources are self-contained HTML layouts in `scripts/installer-art/`, rendered by Playwright:

```bash
node scripts/installer-art/render.mjs            # all four
node scripts/installer-art/render.mjs nsis       # filter by name
```

This writes the `.bmp` files the installers consume, plus a PNG of the same pixels into `scripts/installer-art/preview/` so the artwork is reviewable in a pull request (GitHub renders PNG, not BMP). The render is deterministic: re-running it against unchanged sources produces byte-identical files, so any bitmap diff under `installer/windows/` means the artwork actually moved.

Three constraints are easy to break and expensive to discover, since the result is only visible on Windows:

| Constraint | Why |
|---|---|
| 24-bit uncompressed BMP, at the configured render size | `TARGETS` in `scripts/installer-art/render.mjs` defines the layout dimensions and capture scale; the renderer asserts the resulting bitmap dimensions. WiX artwork and the NSIS header match their native slots; the NSIS sidebar uses a higher-resolution render. |
| The left of `wix-banner` and `wix-dialog` must stay light | WixUI draws each page's Title and Description as transparent **black** text controls on top of the bitmap, x 20-406 px on the banner, from x 180 px on the dialog. Art that reaches into those boxes makes the installer's own copy unreadable.  |
| `nsis-header` stays on pure `#FFFFFF` | That is MUI2's default `MUI_BGCOLOR`. Any other background turns the image into a visible tile pasted onto the header bar. |

The HTML header comments describe the text-overlay constraints. Only `nsis-sidebar` has no text over it, which is why it is the one surface carrying the full night-stage treatment.

The NSIS `installerHooks` file selects `MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH=AspectFitHeight` for both welcome and finish pages. Tauri's [2.12.0 template](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.12.0/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi) includes it before either page is inserted. The [NSIS 3.11 loader](https://github.com/NSIS-Dev/nsis/blob/v311/Contrib/Modern%20UI%202/Pages.nsh#L266-L329) fits the image to the control height and resizes the control width with integer pixel rounding, keeping the centered mark and right-edge seam visible. Native Windows rendering still needs to be checked when changing this artwork.

The NSIS window icon uses the app's multi-resolution ICO through `bundle.windows.nsis.installerIcon`. The frame sizes are defined in `apps/fluux/src-tauri/icons/generate.sh`; see [App icons](../assets/README.md#app-icons) for regeneration.

The artwork deliberately contains no words beyond the brand lockup: the installers localize their own copy, so baked-in English would be wrong in 32 of the 33 shipped locales.

## Troubleshooting

### Clear Local Storage

If the desktop app enters a connection loop or has stale configuration from a previous version, you can reset all local data (localStorage, sessionStorage, IndexedDB) by launching with the `--clear-storage` flag:

```bash
fluux --clear-storage
```

Short form:

```bash
fluux -c
```

This clears persisted store data (e.g., stale `wss://` server URLs) without requiring manual intervention in browser dev tools. The flag is processed on the Rust side and emits an event to the frontend, which calls `clearLocalData()` before the app initializes.

## Debugging

The desktop app supports verbose logging to diagnose connection issues, freezes, and render loops:

```bash
# Enable verbose logging (Rust tracing + WebView console forwarded to stderr)
fluux --verbose 2>&1 | tee fluux-debug.log

# Fine-grained control with RUST_LOG
RUST_LOG=debug fluux 2>&1 | tee fluux-debug.log

# Show available CLI flags
fluux --help
```

When `--verbose` is active:
- Rust-side tracing from the XMPP proxy (SRV resolution, WebSocket, STARTTLS) prints to stderr
- WebView `console.log/warn/error` messages are forwarded to stderr
- Startup diagnostics show version, platform, and GPU workaround status (Linux)

OpenPGP registration emits progress to the E2EE diagnostic log (also available
in the in-app XMPP console). Each line names `state`, `phase`, and `elapsedMs`:
`started` identifies native/web loading, web storage opening, or plugin
initialization; `ready` marks completion or reuse of an existing plugin;
`failed` includes only the typed error kind and code. No key material, account
identifier, message content, or raw exception text is included. If an encrypted
placeholder keeps spinning, the last started phase without a terminal line
identifies the initialization stage to investigate. A `ready` line means plugin
registration completed, not that every pending message has decrypted.

### Automatic badge diagnostics

Fluux automatically keeps an independent local badge-decision journal during normal
use, without enabling notification debugging. On any supported platform, open **Settings → Notifications**
and choose **Export badge diagnostics** in the permission section. Advanced mode and
the XMPP console are not required. The action remains available regardless of notification
permission and works even when the XMPP log is empty. It saves `fluux-badge-diagnostics.json`.
Desktop uses the normal save dialog; cancelling writes nothing. iOS uses its existing share sheet, and web and Android use the existing download path. A save failure shows
an error rather than claiming success. This file is separate from the XMPP log, which
can contain private protocol data.

The journal records decryption start/completion, arrival acceptance and local cache
write results, unread/read-pointer changes, visibility and viewport decisions, badge
totals with their delivery target and desktop-native setter completion/failure. A pending
decryption has a start without a completion. A native success means its promise completed, **not** that the operating
system visibly drew the badge. Cache acceptance is not durable storage: those outcomes
have separate events. Unavailable local storage leaves a bounded in-memory journal;
the export reports `persistence: unavailable`, so it must not be mistaken for a durable
record. The SDK publishes observations through its existing diagnostic channel;
applications other than Fluux do not automatically persist them.

Only allowlisted enums, booleans, counts, timestamps and random process-local correlation
tokens enter storage or this export. No message content, addresses, protocol message IDs,
passwords, key material or raw exception text is included. A bounded in-memory map joins
related events; it is not persisted and tokens change after a restart or eviction.
The record can still reveal timing and usage counts; review it before sharing. Fluux
uploads nothing automatically.

Retention is the most recent **1,000 events**, at most **one MiB**, with events older
than **seven days** removed on startup, each save, export and scheduled idle expiry.
Recording only adds the event in memory. Saving rewrites the whole journal, so Fluux saves
it at most once a second after a recording, at once when the page is hidden or closed or the
desktop app quits, and on export; a crash or forced exit can lose up to the last second of events.
The local journal survives ordinary restarts when storage is available. An explicit
full local-data wipe removes its saved and in-memory history too. It cannot reconstruct
events from before this feature or prove another device's behavior. Decryption algorithms, read-state policy and badge
counts are unchanged.

For deep SDK connection/proxy tracing (high-volume logs such as machine transitions, disconnect phase timing, and proxy op lifecycle), enable the connection trace flag:

```bash
# Desktop / Node environment
FLUUX_DEBUG_CONNECTION_TRACE=1 fluux --verbose
```

In a browser/WebView dev console:

```js
localStorage.setItem('DEBUG_CONNECTION_TRACE', 'true')
// optional global toggle
globalThis.__FLUUX_DEBUG_CONNECTION_TRACE__ = true
```

Build-time (Vite) toggle:

```bash
VITE_FLUUX_DEBUG_CONNECTION_TRACE=true npm run tauri:dev
```

Disable again with:

```js
localStorage.removeItem('DEBUG_CONNECTION_TRACE')
delete globalThis.__FLUUX_DEBUG_CONNECTION_TRACE__
```

On Linux, accelerated compositing is off on most systems and WebKitGTK paints pages on the CPU: Fluux sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` before WebKitGTK starts, to avoid a crash on some Wayland systems. The setting in **Settings → Performance**, or `FLUUX_GPU=1` for one launch, leaves that variable alone. So does the first start on a machine where every card uses the `amdgpu`, `i915` or `xe` driver, as a trial the user has to keep. `FLUUX_GPU=0` also sets `WEBKIT_DISABLE_COMPOSITING_MODE=1` and overrides the setting. See [Linux graphics acceleration](TROUBLESHOOTING.md#linux-graphics-acceleration). The choice is made in `apps/fluux/src-tauri/src/linux_graphics.rs`, `linux_graphics/driver.rs` reads the graphics cards, and `linux_graphics/setting.rs` saves the setting and turns it off after a failed start.

The environment variable `NO_COLOR` can be set to disable console color output. It can be useful to redirect the output to a file:

```
NO_COLOR=1 ./fluux --verbose=xmpp 2> xmpp-debug.log
```

## Building Debian Packages

You can build `.deb` packages locally using standard Debian tooling.

> **Warning:** The helper is intended for fresh machines or Codespaces. It replaces
> the root-level `debian/` directory on every run. On an existing working copy, the
> build's clean step deletes `node_modules`, the Cargo target directory,
> `packages/fluux-sdk/dist` and `*.orig`/`*.rej`/`*.bak`/`*~` files.

The validated source-to-package boundary is ARM64 Ubuntu 24.04 and Debian 13.
Package installation, desktop runtime and other architectures are not covered by
that validation.

On a fresh Debian/Ubuntu host with sudo access, run the helper from the repository
root to install the prerequisites, build from source and inspect the package:

```bash
bash scripts/test-deb-build.sh
```

The helper replaces the root-level `debian/` directory with a fresh copy of
`packaging/debian/`, as required by `dpkg-buildpackage`. It skips dpkg's package-based
build dependency check because
Rust installed by rustup is not registered as Debian `rustc`/`cargo` packages.
The compiler and packaging steps still run and must succeed.

For a manual build, follow the steps below.

### Prerequisites

Install Node.js 22 (Ubuntu 22.04 LTS version is too old):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
```

Install Rust via rustup:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

Install system dependencies:

```bash
sudo apt-get install -y \
  debhelper \
  devscripts \
  nodejs \
  libwebkit2gtk-4.1-dev \
  libgtk-3-dev \
  libayatana-appindicator3-dev \
  libxss-dev \
  librsvg2-dev \
  libssl-dev \
  pkg-config \
  patchelf \
  desktop-file-utils
```

### Build from Source

To build the `.deb` package from scratch (compiles everything):

```bash
# From repository root, replace the staged packaging files
rm -rf debian
cp -a packaging/debian debian
# -d skips dpkg's dependency check for rustup-installed Rust
dpkg-buildpackage -d -uc -us -b
```

This will:
1. Install npm dependencies
2. Build the SDK
3. Build the Tauri binary
4. Package everything into a `.deb` file

The resulting package will be created in the parent directory: `../fluux-messenger_<version>_<arch>.deb`

### Build with Pre-built Binary

If you've already built the binary with Tauri, you can skip the build step:

```bash
# First build with the production Tauri config (from the repository root)
npm run build:sdk
npm run tauri -w @xmpp/fluux -- build

# Then replace the staged packaging files and package without cleaning the binary
rm -rf debian
cp -a packaging/debian debian
dpkg-buildpackage -d -uc -us -b -nc
```

After staging the packaging files, you can also explicitly specify the binary path:

```bash
FLUUX_BINARY=apps/fluux/src-tauri/target/release/fluux dpkg-buildpackage -d -uc -us -b -nc
```

### Install the Package

```bash
sudo dpkg -i ../fluux-messenger_*.deb
sudo apt-get install -f  # Fix any missing dependencies
```


## Incoming sharing on macOS

The macOS bundle embeds `Contents/PlugIns/FluuxShare.appex`. On macOS 11 or newer,
choose Fluux in the system Share menu (Safari, Finder, Photos). After saving
an import, the extension opens its containing Fluux application and closes.
If launching fails, it keeps the saved-import instructions visible so the user
can open Fluux manually. The pending-import picker uses the same
contact/room selection, preview and explicit Send action as the mobile app.
The extension does not connect to XMPP or upload content. It accepts one link
or file per share, at most 20 MiB, with 20 pending imports. Closing the picker
preserves the original import. Imports are local to this installation, and the
user selects their account and recipient in Fluux.

`build.rs` prepares metadata from Tauri's effective configuration, including
CLI overrides such as the development bundle identifier. The macOS
`beforeBundleCommand` refreshes that metadata for the current bundle (Cargo
may reuse a cached build), compiles the shared Swift controller with AppKit, copies
translations and signs the extension before Tauri signs/notarizes the parent
bundle. Generated files live under `src-tauri/macos/.build/`; do not edit them.
`tauri dev` runs an unbundled executable and cannot register a Share Extension;
use a bundled development build. The browser, Windows and Linux do not attempt
to read the native inbox.

Signed builds use `<APPLE_TEAM_ID>.<bundle identifier>.share` as their App
Group. When the team variable is absent, the build can derive it from the
suffix of a Developer ID Application signing identity. Apple Development
certificates require `APPLE_TEAM_ID` explicitly because their name suffix is
a personal identifier, not the team. Both the host and extension receive the
same group entitlement, with distinct groups for production and development.
Release CI already supplies the Apple team, signing identity and certificate.
The extension build imports that certificate into an ephemeral private
keychain, signs the extension, and removes the keychain without changing the
user's default/search keychains. Tauri then signs the parent normally.

Ordinary non-communication configuration can produce an ad-hoc extension without
an Apple team/identity for compilation and bundle inspection. Bundled macOS Dev
helpers instead require an explicit Developer ID identity and matching Dev profile
and fail without them. Neither unsigned inspection nor ad-hoc signing proves App
Group access or loading of the sandboxed extension. Validate distribution with
a proper Developer ID identity.
If Fluux is not listed, check System Settings' extension controls for sharing.

Checks: `node --test scripts/macos-share.test.mjs`, the ShareInbox component
and delivery tests, native Cargo tests/Clippy, and a bundled macOS build. Verify
both bundle signatures (`codesign --verify --deep --strict <app>`), the shared
group entitlements and that `pluginkit` discovers the extension. Exercise real
links, documents and images, an app restart before Send, logged-out import,
and a warm app returning to focus. Keep signed distribution and interactive
Share menu evidence separate from compilation results.

### iOS Siri and Shortcuts

See [Siri and Shortcuts on iOS](../README.md#siri-and-shortcuts-on-ios) for
user-facing actions, phrases, fallback behavior and unread-count semantics.
The implementation is in `mobile/ios/AppIntents/` under `apps/fluux/src-tauri/`,
with English and French resources in its `Resources/` directory. App Intents
are availability-gated and the framework is weak-linked.

Destination metadata uses the existing App Group notification mirror and
contains identifier, display name, kind and owning account. Logout/account
removal revokes that mirror through the existing push-session cleanup. The
WebView revalidates account ownership and destination existence against live
stores before navigation. The unread action reads `NotificationBadge.json`.

A link that launches the closed app (an `xmpp:` link, a widget row's
`shortcut` link) reaches the scene delegate in the connection options. Tao's
scene delegate hands links to the app only from `scene(_:openURLContexts:)`,
which UIKit calls while the app runs, so `SceneLaunch.swift` in the push plugin
forwards the connection options' links to that same method; the deep link
plugin then keeps them as the launch URL the WebView reads.

A tapped Siri suggestion reaches the scene delegate as the donated
`INSendMessageIntent` activity: in the connection options on a cold launch, in
`scene(_:continue:)` otherwise. Tao's scene delegate keeps only web links from
activities, so `SceneLaunch.swift` also turns the suggestion's conversation
into the same `shortcut` link the open action uses. A cold launch is online
before the account's roster has loaded, so `useDeepLink` holds a `shortcut`
link in the deep link router's queue until it has, then checks it. A room
arrives later, with the bookmarks, so a room's `shortcut` link also waits for
the room store's `bookmarksLoaded`, which the session sets once it has read the
bookmarks, or at once when it resumes a stream with the rooms it already had.

`npm run test:ios-notifications` includes synthetic mirror/cleanup tests and
an iOS 15 simulator-target compile/link check for the availability gates.
On a signed test build, manual device verification must additionally confirm:

1. Both actions appear in Shortcuts and Spotlight on iOS 16 or later; English
   and French Siri phrases resolve and the destination picker lists current chats/rooms.
2. Open a chat and a room from cold and warm app states, through the open
   action, a widget row and an `xmpp:` link. Repeat a saved action after
   logout, account removal/switch, and destination deletion; it must not
   open the old account's destination.
3. Tap a Siri suggestion “Send a message to …” for a chat and for a room from
   cold and warm app states; it opens that chat or room.
4. Run the unread action with Fluux closed and confirm its returned value
   matches the last icon badge snapshot without showing the app.
5. Launch an iOS 15 build and verify normal login/navigation still work.

### macOS communication notifications

Released macOS builds enable communication notifications for the standard
`net.processone.fluux` identity through `tauri.release-macos.conf.json`. The
`macos-communication` feature and generated plist flag retain the native gates;
bundled macOS Dev helpers enable the same path with their separate Dev profile
and explicit Developer ID signer; hot reload and ordinary non-communication
configuration keep the legacy notification path. The updater remains available
independently of communication support.

See [macOS communication notifications](MACOS_COMMUNICATION_PROTOTYPE.md) for
unsigned contracts, privacy inventory and cleanup. Follow the
[local signed build before tagging](RELEASE.md#local-signed-macos-test-before-tagging)
for the production-identity test, not the Dev build/install wrappers. Configuration
and native contract checks do not qualify signed-app appearance, clicks or Focus.

## Regenerating emoji picker search data

The picker retains the locked `@emoji-mart/data` English catalog. Local names and
keywords come from the Unicode CLDR 49.0.0 full primary and derived annotation
packages, joined on the base glyph (with a presentation-selector-only fallback).
App locale `nb` uses `no`; `zh-CN` uses `zh`. Composer emoji completion matches the
same names and keywords besides the English shortcodes, and shows the local name. It
normalizes the typed token the way the picker does, so fullwidth keywords such as
`！！` still match. A closing colon resolves only English shortcodes, and a closed
token such as `:yeux:` offers no local matches, so it sends as typed. One character
after the colon completes only an exact local name, such as `猫`, and never in ASCII,
where `:D` stays an emoticon. If a CLDR entry is missing, English search still works.

Localized matching ignores case and Latin accents, and reads `œ` and `æ` as `oe`
and `ae`, since most keyboards lack those keys: `coeur` finds `cœur`. Localized
ranking favors exact names and keywords, using name phrases and word
prefixes as relevance signals without dropping substring matches. Exact English
IDs still come first. In French, `anniversaire` and `anniv` put birthday emoji
first and leave broader anniversary matches in the list. Composer completion shares
these match tiers (`apps/fluux/src/emoji-search/localTerms.ts`) and orders them around
its English ones: exact shortcode, exact local names and keywords, English shortcode
and keyword prefixes, local word prefixes, English name substrings, then local
substrings.

From the repository root after `npm ci`, download the two pinned archives into a
scratch directory and regenerate. The script checks each archive's SHA-256 before
reading it. CI and normal builds consume the committed data, without downloading CLDR.

```bash
cldr_dir=$(mktemp -d)
for package in cldr-annotations-full cldr-annotations-derived-full; do
  curl -fL "https://registry.npmjs.org/$package/-/$package-49.0.0.tgz" \
    -o "$cldr_dir/$package-49.0.0.tgz"
done
node scripts/generate-emoji-search.mjs "$cldr_dir"
node scripts/generate-emoji-search.mjs "$cldr_dir" --check
```

The native frontend bundles the same hashed locale assets as the web build.
Workbox excludes the JSON dictionaries from the startup precache. The picker
requests the selected dictionary on open, and composer completion on its first
shortcode; they share one download per language. Workbox caches successful requests
on demand. A first page without a worker controller uses the same cache directly
so that the first successful load also survives offline. The small Emoji Mart
label tables travel with the picker code, with English for languages that lack a table. The redistribution notices ship as
`emoji-search-notices.txt`.
