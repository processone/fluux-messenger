# Platform regression coverage

## Commands and proof boundaries

Run `npm run test:platform` for the capability inventory, native IPC contract,
SDK connection/proxy lifecycle tests, reconnect intent and qualification-policy
tests. These JavaScript tests use mocked native boundaries. They do not validate
an OS certificate store, notifications, or a running native application.

`tests/platform/matrix.json` is the qualification inventory. Adding a capability
without assigning it to a regression family fails `coverage.test.ts`. The same
test compares all granted capabilities against each environment's reviewed list;
changing an implementation cannot silently change the platform contract. Native iOS
and Android are distinct from browsers on those devices. The inventory describes
required coverage, not successful test results.

The connection family includes differences below the capability flag: desktop
loads native CA certificates, unpinned iOS accounts use Apple's platform verifier, and unpinned Android accounts use
bundled Mozilla roots. Web delegates WSS trust to the browser. An [account pin](TLS_TRUST_POLICY.md#certificates-you-trust) uses SHA-256 of the leaf DER SPKI across the native proxy and iOS notification helper; a legacy pin still means the exact leaf. See
`apps/fluux/src-tauri/src/xmpp_proxy/mod.rs`. In particular, a private root installed
on Android is not automatically included in the current native app trust policy.
Changes to these `cfg` branches require the corresponding native build and `tls`
scenario even when `nativeXmppProxy` itself is unchanged.

| Execution | Automated evidence | Still requires application/device evidence |
| --- | --- | --- |
| Linux | Rust tests, both TLS providers, Clippy; Chromium/WebKit browser invariants | Packaged app, system integration, resume |
| Windows | Rust tests, both TLS providers, Clippy | WebView2 app, notifications, tray, resume |
| macOS | Rust tests, both TLS providers, Clippy | WKWebView app, notifications, keychain, resume |
| iOS | Unsigned simulator build | Real device: trust, lifecycle, keyboard, touch |
| Android | Debug arm64 APK build | Real device: trust, lifecycle, keyboard, touch |
| Web | Chromium/WebKit invariants on Linux; shared contracts | Firefox, Safari, mobile browsers, installed PWA |

The [native iOS sidebar runner](../scripts/native-tests/ios-sidebar/README.md)
checks trusted release behavior for Messages, Archive, and Rooms in the Tauri
demo app. It does not replace signed-app qualification on a phone.

Optional [Windows heavy-test dispatcher results](WINDOWS_HEAVY_TESTS.md) add
shared unit/browser evidence only; they do not replace any existing check or
qualification cell. Windows WebKit is neither Safari nor Apple's WKWebView,
and a headless browser sweep does not qualify the Windows WebView2 app.
Keep macOS Rust, keychain, notifications, Xcode and iOS/device proof separate.

The `Platform contracts` CI job runs `npm run test:platform` for either JavaScript
or Rust changes, including native-only PRs. It reports its own failing status if a
capability, connection contract or qualification-policy test fails. It does not
require device evidence to run the mocked contracts.

CI runs on pull requests, on demand, and weekly on the default branch. The weekly
run bypasses change classification so incorrect scope selection cannot suppress
checks indefinitely. The mobile/macOS workflow runs on every PR without path
filters. No job treats a build as runtime qualification. Mobile build artifacts
carry the tested SHA in their name. Workflow run logs identify the runner and tool
versions; browser failures retain traces through the existing Playwright policy.

The new checks must be selected in repository branch protection if they are to
prevent merges; a workflow definition alone does not configure that policy.

## Native Linux GUI smoke

The opt-in [native Linux GUI harness](../scripts/native-tests/linux-gui/README.md)
controls an unsigned Dev executable through external Tauri/WebKit drivers. It
checks isolated login input, keyboard focus, one read-only native command and
process/profile cleanup, retaining screenshots and protocol evidence outside the
working copy. It requires real Linux drivers and display tools; missing tools
fail rather than skip. This smoke is not packaged-app or release qualification.

## Native Windows GUI smoke

The opt-in [Windows GUI harness](../scripts/native-tests/windows-gui/README.md)
starts Windows-local drivers and a native Node client from one WSL entry point.
It builds an unsigned, production-TLS Dev GUI test identity with compile-time
isolation from saved credentials, ordinary app data, shared logs and URI
registration. Normal builds do not enable that mode. The smoke checks actual
login input, Tab focus, a read-only native command and owned-job/profile cleanup,
including a forced failure, with versioned evidence outside the checkout.
It requires an interactive Windows desktop and matching WebView2/Edge drivers;
missing prerequisites fail rather than skip. It does not qualify credentials,
tray behavior, focus after switching windows, installers or releases.
Committed journeys extend the same session for feature checks; the disposable
TLS sign-in journey shows the Windows app reaching a WSL-hosted XMPP fixture
through a disposable CA and refusing an unrelated one, without changing Windows
certificate stores or firewall settings.

For the tray unread mark, use an interactive Windows desktop and disposable
accounts. Set Fluux’s presence to Do Not Disturb, then hide it to the tray and
receive messages from two conversations. Check that the tray icon gains a red
dot, keeps it after you read the first conversation, and loses it after you read
the second. Receive another message while hidden, then sign out without reading
it and check that the tray icon is clear after the sign-in screen reloads.
For the taskbar check, sign back in, set your presence to Available, turn off
**Keep Fluux in the system tray**, and minimize to the taskbar. Check that an
eligible arrival still flashes the button without adding a red badge. Record
tray placement and display scale; in-window WebDriver checks do not observe
either Windows icon.

When qualifying Windows background message alerts, check the top-level window
independently of WebView focus. With the tray disabled, minimize Fluux and send
an eligible message to the selected chat and another chat. Check that the taskbar
flashes, the window stays minimized and the selected chat stays unread. Repeat
with Fluux visible but behind another app, hidden to the tray and in front.
While backgrounded, verify separately that a direct chat stays quiet under
Fluux Do Not Disturb and that a room with notifications Off stays quiet while
Online. Restore with the viewport scrolled up, wait for Fluux to apply the
native foreground change, and verify unread before moving to the bottom.
Use the [stock Windows GUI harness](../scripts/native-tests/windows-gui/README.md)
with `wsl.mjs preflight --workspace "$WORK"`, then `wsl.mjs run --workspace
"$WORK" --journey "$CONFIG" --evidence "$EVIDENCE"` through Node. Adapt the
existing connection-minimum journey and loopback controller, not the launcher:
add a bounded fixture action that releases labelled chat and room arrivals to
an authenticated fixture session, and use the journey's owned WebDriver
session to read the matching unread state. Record the fixture arrival ID and
owned app PID for each observation. The stock TLS journey does not deliver
incoming messages without this fixture action.

Use the harness's owned WebView frames for app state only. It does not
capture the taskbar. Use only a verified Fluux test window and taskbar
button; omit native clicks and frames when ownership or overlap cannot be
established. If no approved observer can verify the taskbar button's flash,
retain that as missing proof even if the native attention request succeeds.
Record a successful return from the native toast command separately from what
Windows chooses to show in a banner or history. Repeat the foreground gate with
an isolated installed build for native notification qualification.

For Windows toast cleanup, verify the installed Start-menu sender identity, then
send two toasts each to a direct chat and a room. Restoring while scrolled up
and leaving that tab without reading must leave both groups intact, even if the
badge resets. After a confirmed read, only that conversation’s new grouped
entries should disappear. Verify the retained room alert still
navigates to the room, a fresh unread alert is retained, and a synced read and
read after relaunch clear the matching group. Repeat from the tray. Check an
ungrouped entry and the live banner separately; Windows may save a notification
without showing a banner. With message archives unavailable, read fresh chat and
room messages and verify only their current-session tags disappear, even when
an earlier session left another entry in the same group.

## Shared application scenarios

Use isolated test accounts on a controlled XMPP server, an isolated application
profile, and non-sensitive fixtures. Record the exact binary commit, OS version,
browser/WebView version and evidence artifact for each scenario. Run these against
the build intended for release, not a development build with different TLS flags.

Each scenario is a contract shared by all environments. Where a capability is
unavailable, verify the documented fallback or absence of the UI action. That is
a passing *behavioral* test, not a skipped test. Do not claim unsupported features
work. In particular, the native mobile shells have no desktop keepalive or
tray, and the Android shell keeps only the remembered sign-in in native secure
storage. For notification support and limitations, see the
[Android](ANDROID_DEVELOPMENT.md#proxy-generated-configuration-and-limitations)
and [iOS](IOS_DEVELOPMENT.md) host guides.

| ID | Required observations |
| --- | --- |
| `session` | Log in; send and receive a uniquely identifiable message; disconnect; log in again in the same process; no duplicate delivery or stale account data. On web, open a second tab and check session ownership. |
| `tls` | A trusted valid endpoint succeeds; wrong identity and untrusted/expired certificates fail. For native TCP and STARTTLS, test a network endpoint different from the XMPP domain and ensure identity verification uses the domain. On web, verify WSS rejection in the real browser. Never enable insecure TLS for this scenario. |
| `resume` | Disconnect the network, receive messages elsewhere, reconnect and check recovery without duplicate rows. Suspend/lock and resume the host; background/foreground mobile; check eventual message delivery and the actual documented background behavior. On desktop, leave the sign-in screen open for more than three minutes without suspending the host, then sign in and observe for at least 20 seconds to confirm one authentication and no wake-triggered reload. |
| `files` | Upload/download and compare fixture bytes; cancel a save; deny a permission and recover; paste/drop where supported; reopen cached media. On iOS, share a fixture link or photo through a suggested conversation, confirm or change its recipient, and reject a suggestion from another account. Check browser fallbacks where native operations are absent. |
| `notifications` | Test granted and denied permissions; notification target and click-to-focus where supported; the [sound preference](../README.md#how-do-i-turn-off-notification-sounds); badge updates; no duplicate notification after catch-up. On iOS, check each native alert tone, Silent, and the sound toggle while preserving preview settings. Verify unsupported controls are absent. |
| `shell` | Open an external link and return; deep links where supported; close/reopen; tray or macOS hide behavior; updates where offered; theme/fullscreen; keyboard focus, Enter, long press and mobile keyboard resize. On iOS, check the blurred app-switcher snapshot and that the cover clears as the app returns, and haptic feedback only for accepted holds and successful reactions. On a foldable iPhone, check the split at the hinge half open in both orientations and the usual layout fully open and closed. Check unavailable actions are hidden. |
| `secrets` | Remember/reopen a test session, switch to a second remembered account, log out, confirm both accounts' remembered passwords and the last-user pointer are removed while other secrets, such as an OpenPGP passphrase, stay; exercise passphrase unlock where used and keychain denial/retry where available; rotation only where supported. Never capture secret contents in artifacts. |

For macOS Quit, sign in through the native proxy on a server with Stream Management
resumption enabled. In separate runs, use **Quit Fluux Messenger** in the app menu,
**Command-Q**, **Quit** from the Dock icon, and a scripted quit Apple Event. For the
Dock Quit run, close the app window first and verify it is hidden while the contact
still sees the same resource online. For each Quit action, the process must exit, the
server must end the stream without retaining a resumable session, and a subscribed
contact must receive unavailable presence for that resource within five seconds.
Closing the window is not Quit: the app should stay connected and reopen from its
Dock icon.

In a disposable macOS guest, repeat with system logout, restart and shutdown, with the
server and contact outside the guest. Also verify the guest reaches the login screen,
reboots, or powers off, respectively. Withhold the renderer's shutdown acknowledgment
in a separate native Quit run to verify that AppKit can proceed at the original two-second
deadline. A second Quit while cleanup is pending must neither start a new wait nor cut
short the first one. Withhold it too in separate app-menu Quit and Command-Q runs. In
each withheld run, record the app's receipt of the first Quit, the armed timer's deadline
and the forced Tauri exit request, or AppKit's fallback reply, on one monotonic clock in a
record that survives the app's exit: the app may exit before it writes its debug log. The
deadline must be at least two seconds after that receipt, the action must come 0 to 10 ms
after the deadline, and the app must then exit normally.

For the macOS unread widget, also qualify gallery registration, signed shared-container reads,
row links, closed-window updates, stale snapshots, sign-out, and app replacement, as listed in
[macOS widget qualification](MACOS_WIDGET.md#required-signed-qualification). Unsigned widget
rendering and shared-file fixture tests do not qualify the system WidgetKit host.

Native tests provide lower-level evidence for framing, endpoint resolution,
transport errors and concurrency. These application scenarios cover the boundary
those tests cannot establish. A discovered regression should acquire a focused
automated reproducer at its owning layer and a scenario here if the boundary is
new. Keep mocked tests small; do not repeat them under OS labels unless the actual
implementation changes.

### Android local notification taps

For the ordinary debug and release-configuration APKs, check that opening a
posted one-to-one message notification after Android stops the process starts
Fluux and opens that chat after sign-in. Use `am kill`, not force-stop, and
verify the original process is gone and the notification remains in the shade.
Include a known contact with no previous chat. In a separate run, record the
message arrival, notification and `am kill` times. Stop Fluux within two
seconds of the alert and start it from the launcher instead of tapping the
alert. The contact must appear in Messages and its row must open the cached
first message without another delivery or a server archive result. Compare
with the same timed run on an unchanged build. On debug, also tap after
removing the task from Recents, then stop Fluux and
reopen that task from the launcher. A warm tap still opens the chat; an
ordinary launch does not replay the tap that started the task.
See the [Android steps](ANDROID_DEVELOPMENT.md#proxy-generated-configuration-and-limitations).

### Android push release scenarios

For an Android build with a provider, extend `notifications` and `resume` at
that exact commit on a physical Android phone with a disposable sending project,
XMPP accounts and staging gateway. Leave the route off until all of these pass:

| Scenario | Required observations |
| --- | --- |
| Default and fallback | The ordinary Firebase-free APK upgrades and still posts local alerts. A missing provider or unsupported XMPP server does not block sign-in or trigger a remote alert. The qualified build starts opted out, and denied or revoked Android permission blocks display. |
| Native background | With permission, verify a generic alert without the WebView while backgrounded, locked/Dozing and after ordinary process death. Foreground gives the normal local behavior. Force-stop from system Settings is unsupported until Fluux is reopened. |
| Notification policy | Check audible and silent channels, channel disabled in system settings, and DND without an exemption. Compare Fluux Do Not Disturb on and off while the app stays backgrounded. A burst updates one generic alert; duplicate or expired events, room, typing and own-message events do not alert. No names or message contents appear. |
| Cold and warm return | A valid tap opens Fluux without selecting a conversation. Check SM resume and MAM fallback separately; each return recovers the missed messages once without duplicate rows. Normal return without a tap still works. A delayed stanza alone is not proof of an alert. |
| Registration ownership | For online opt-out and online logout separately, observe native invalidation first, an XEP-0357 disable addressed to the old node, and adapter revocation scoped to that generation. Verify offline logout clears native ownership and old alerts, and account switch or rotation rejects late events and stale taps. Verify a fresh session registers idempotently and SM resume does not create another endpoint. |
| Provider route | Prove provider acceptance and actual phone display separately, first through direct staging delivery and then with a real direct message through XMPP. Include another active resource, invalid endpoint cleanup and a short delivery expiration. |

The [debug emulator fixture](../scripts/native-tests/android-push/README.md#connected-return-control)
can exercise a real tray tap through SDK recovery against a disposable XMPP server,
but does not qualify provider delivery.

Run `npm run test:android`, `npm run test:platform`, the affected-family gate,
and the existing iPhone `useNativePush.lifecycle.test.tsx` regression when shared
registration changes. Emulator observations and a debug APK are not physical
phone, gateway or APNs evidence. Keep local notifications and APNs working if the
Android provider route is disabled.

## Release qualification

Before declaring all platforms qualified, run:

```bash
npm run platform:qualify -- /path/to/evidence.json <full-commit-sha>
```

The command returns nonzero for missing cells, duplicates, unknown targets,
wrong commits, failed/skipped results, insufficient proof levels or incomplete
metadata. Every environment/scenario pair in the matrix is required. Native mobile and mobile-browser targets require `device`; desktop and desktop
browser targets require `application`.

The evidence file is an array. A single record has this shape; the example is
intentionally not a passing result:

```json
[
  {
    "environment": "ios",
    "scenario": "tls",
    "commit": "REPLACE_WITH_FULL_TESTED_COMMIT_SHA",
    "level": "device",
    "result": "not-verified",
    "osVersion": "",
    "runtimeVersion": "",
    "artifact": "",
    "testedAt": ""
  }
]
```

For a verified result use `passed`, an ISO timestamp, and a retained test-run URL
or artifact path. Publish one final record per cell, keeping failure/retry history
inside its artifact. Record binary provenance with the artifact; do not substitute
the checkout SHA for an older installed binary's SHA.

This is a completeness and provenance-field check, not an authenticity verifier:
it cannot inspect a recording or prove that a human observation is correct. It is
also separate from release publication; the release workflow does not yet consume
device evidence automatically. Missing device access remains visible as failed
qualification and must not be relabeled as successful compilation.

## Connection security reporting

The Account Connection row reports the active upstream socket, not a provider's
capabilities or the local proxy URL. Alongside the `tls` and `resume` scenarios,
check the displayed level and measured version, group, suite and identity status
for direct TLS and STARTTLS. A drop, retired attempt or account switch must clear
those facts before waiting for a loopback close. Direct browser WebSocket reports
unknown algorithms rather than an inferred level; plaintext and
identity-verification bypass remain distinct. Desktop and mobile show these
readings in Account. The web shows no level and no details: only the transport
Encrypted over WSS, Not encrypted over WS, and Checking connection while reconnecting.

For direct TLS and STARTTLS, use a disposable endpoint whose address differs from
the XMPP certificate identity. With verification enabled, a certificate valid for
that XMPP identity and trusted by the platform's actual native verifier must
succeed. Where that verifier supports isolated disposable trust, supply the
fixture root through that mechanism; an app profile alone does not establish
native trust. Unpinned Android accounts use bundled Mozilla roots, not private roots
installed on the device: its successful fixture needs a chain trusted by those
bundled roots, or the successful native-verifier case remains untested. Do not
change the verifier or bypass verification to count that case as passing. Test a pinned account
with a private-authority leaf at a routed native endpoint. With an empty field, review the
warning and choose **Trust and retry**. Verify that an exact administrator key fingerprint
also works and nonblank malformed or mismatching input does not start a retry. The fresh
handshake must match the reviewed leaf and meet the supported numbered floor, with no
WebSocket fallback. Repeat for an eligible replacement. Exercise direct TLS and STARTTLS
with a valid same-key renewal and a changed key. Check that the renewal connects silently,
rotation stops automatic sign-in, and wrong-name and expired same-key certificates cannot
send credentials. For v1 stores, compare migration on the still-served exact leaf with
review after renewal already happened; verify that a different leaf, even with the same
key, cannot use the challenge from an earlier review.

On each qualified platform, a wrong-identity certificate and an untrusted
certificate must fail before XMPP authentication, without a ranked report. Test
the desktop-only debug bypass separately: it must report unverified identity,
not turn a rejection control into a pass. It is not a mobile qualification step.

For browser WSS, require a successful disposable trusted connection and actual
browser rejection of wrong-name and untrusted certificates. Keep browser
certificate checking enabled for these controls; a mocked WebSocket error or an
insecure-certificate browser override does not prove rejection. Use disposable
trust stores, accounts and profiles, never a person's existing trust or keys.
In the desktop and mobile apps, check the details at narrow and short landscape
sizes, including scrolling to the final note while the heading and close control
remain reachable.

For the new-account default, use an isolated profile, enter an unfamiliar account
on a supported native build without Advanced mode, and observe Level 1 before sign-in.
Sign in over direct TLS and STARTTLS. Quit and cold-launch the same profile without
reselecting a floor, then check that the just-defaulted account restores Level 1 and
that the server sees authentication only on a route meeting it. On a physical iPhone,
refuse the floor's native storage write in the disposable profile; verify the visible
save refusal and that an independent server sees no authentication. Restore writes
and retry, then check cold restore. A known account with no preference must keep No
minimum, and an explicitly saved floor must win. An explicit WebSocket address must show the compatibility choice before Connect
can submit a numbered attempt. A blocked native route must not reach an available
WebSocket server until the person selects No minimum and presses Connect. Verify the
absence and then presence of authentication at that server, not just the form state.
The web and native builds without Level 1 capability must not acquire the new default.

For desktop minimum enforcement, repeat direct TLS and STARTTLS with each selected
floor against TLS 1.2 classical, TLS 1.3 classical and both approved hybrid groups.
Inspect actual ClientHello offers and independent server readings. With Level 3 set,
force a socket drop and make the server classical-only while its WebSocket remains
usable. Automatic and manual retries must retain the floor, clear the old Level 3
report and send no password, token, stream resume request or message. Restoring
hybrid must let manual retry recover without changing the saved minimum. Also check
manual login, automatic login, session restore, account switches, invalid preferences,
disabled proxy, server redirects, and Save and reconnect from Account settings.
The numbered minimum must reject certificate bypass; No minimum preserves normal
routing and certificate checks. Keep preference persistence separate from credentials.

For mobile minimum enforcement, qualify an iPhone and an Android phone separately
with the build's actual provider and verifier (Apple trust on iOS, bundled Mozilla
roots on Android), each against a disposable server under one valid identity. Repeat
direct TLS and STARTTLS for Levels 1 and 2 against TLS 1.2 and TLS 1.3 classical
servers, and confirm Level 3 is not listed. Cover manual sign-in, session restore and
automatic and manual reconnect, each keeping the saved floor. On the server, observe
that a below-floor attempt sends no password, token, stream resume request or message;
for STARTTLS this includes a server that omits or rejects the upgrade. Check trust
separately: an untrusted or wrong-name certificate is refused with and without a
floor. Cover startup while the native build has not yet reported its levels (the
shell and No minimum stay usable, a numbered floor does not start), a failed report,
and a saved floor the build cannot offer (still visible, explicit change possible),
and repeat the recovery on the affected desktop path.

For a hybrid-capable candidate, run `tls` and `resume` separately on each
physical phone. In `tls`, pair the phone's measured identity, version, suite and
named group with the [independent socket fixture](MOBILE_HYBRID_QUALIFICATION.md):
both final groups, direct TLS and STARTTLS, with both unpinned and pinned trust.
Check the second group's HelloRetryRequest. The Level 3 ClientHello must list
only TLS 1.3 in `supported_versions`, the three approved TLS 1.3 cipher suites,
and the two approved hybrid groups. For each refusal, including TLS 1.2,
classical TLS 1.3, omitted or rejected STARTTLS, and bad identity, keep the
server transcript through socket close. It must contain no password, token,
XMPP resume request or message. If the fixture cannot produce missing group
evidence or negotiate retired or unapproved groups, use the shared policy's
`incomplete_or_unlisted_evidence_never_ranks` and
`observed_obsolete_algorithms_and_warning_precedence` for those policy controls.

In `resume`, establish a resumable foreground XMPP stream using stream
management, then drop its verified hybrid socket. Leave classical TCP and usable
WSS available. Check that the old level clears and neither fallback sees a
password, token, XMPP resume request or message. Restore hybrid and verify a
fresh compliant TLS handshake with verified or pinned identity, not a resumed
TLS session. On that same socket, observe the server successfully resume the
previous XMPP stream after the handshake. A new sign-in does not pass this
check. Run a gate-off rollback build without rewriting the saved floor.
Simulator or emulator results do not qualify a phone.

For the iPhone extension, pair an unsigned simulator build of the actual extension with
loopback XMPP evidence. Exercise a tagged SPKI snapshot after valid same-key renewal
and after rotation, then repeat against a legacy untagged snapshot. Confirm that retiring
one account during provisioning, invalidation and protected publication stops its old
requests and does not retire another account. Check that refused or retired previews stay
generic. Simulator evidence does not establish physical APNs background delivery.

On the iPhone, change the floor from sign-in and from Account settings while preview
fetch, provisioning and invalidation are queued and in flight. Include a change that
lands after the secured stream header, while the server is still sending its features,
and while it is answering a FAST token (before the password fallback). Repeat with a
helper endpoint whose certificate has another name or an untrusted issuer, with and
without a floor, and with a revocation that fails or is queued behind a slow refresh.
Observe on the server that none of them sends a token or password under the old floor,
that the snapshot is revoked before the native floor moves, that a floor whose
revocation failed is not saved, that the snapshot is republished only under the new
floor, that a refusal, an untrusted certificate, an unsupported floor and an
unreachable server are each shown apart, and that the generic notification remains.
Also start the desktop app on Windows and on Apple Silicon macOS with a numbered saved
floor, once before and once after the native build reports its levels.

Each of these has an adverse and a compliant control. With the native reply withheld,
choose No minimum from the sign-in screen and from Account during a remembered startup,
and observe a successful sign-in; cancel a waiting reconnect, sign in as a replacement,
then deliver the late reply and observe that it changes nothing. Make a floor raise fail
while a sign-in is being prepared, and observe that no credential is sent until the
person connects again. Hold an attempt already started (a reconnect waiting for SASL or
a stream resume request, and a logout invalidation that has chosen its token), let a
floor raise be refused, then release it: observe on the server no foreground sign-in,
resume or invalidation, and the local token still deleted on logout. A new Connect or a
successful save must then sign in. Repeat with the old attempt still held while that
recovery happens: release it afterwards and observe that only the new authentication
reaches the server, never the held sign-in, resume or invalidation. Save No minimum
during a remembered sign-in held at its saved-state read, sign in as its replacement,
let the held read return, and reload: the replacement's saved session must still sign
in. On the iPhone, hold a native provisioning and an invalidation before their
credential write, make the snapshot revocation fail during a floor change, then release
them: the change is refused and the server must receive neither write. The unchanged
saved floor does not show this. Also hold a preview refresh before it has called the
provisioning command, change the floor, then release it: the server must see no sign-in
from the retired refresh and the extension must keep no token of its, while the refresh
that follows provisions under the saved floor. Hold the server's reply to a provisioning,
change the floor, let the following refresh store its token, then answer the held request
once with success and once with a credential refusal: the stored token stays and no
password prompt appears, while a refusal of the current request does show the prompt.
Also hold a provisioning reply while leaving and reopening the conversations view, and
across a floor change that is still retiring, then answer it with a failure: the setting
shows no error from it. With No minimum, wake during a stalled handshake and wait past its
timeout: the replacement alone connects and stays online.

A server cannot hold a reconnect's local setup, because the native proxy answers its start
before opening any upstream connection. Use a test build, never shipped, whose proxy adapter
keeps the real `start_xmpp_proxy` reply until released from the web inspector, whose bound on
that call and reconnect delay are long enough to act in between, and which can send the
app's wake signal. Set `DEBUG_CONNECTION_TRACE=true` in local storage and keep the inspector
console beside the server log; `attemptReconnect:` lines give the order of events.

- Floor unchanged, release after a wake and before the replacement starts: `retired during`
  precedes the next `starting`. Release after it starts: `superseded during` follows it.
  Both times the replacement alone connects and stays online.
- Wake, refuse a floor raise in Account settings (on the iPhone by failing the snapshot
  revocation, elsewhere by rejecting the preference write), then release: the next retry ends
  at the sign-in screen with the reason. Saving a level before that retry signs in instead.
- Queued refusal, with an explicit WebSocket server that rejects the reconnect: hold the No
  minimum proxy fallback, wake, raise the floor with Save and reconnect so a numbered retry
  queues behind it, wake again, then release before the next retry. `retired during attempt
  failure` must precede the next `starting`, and that retry must show the reason on the
  sign-in screen. A run whose next `starting` comes first proves nothing; repeat it.

With the password remembered, drop a connected session after a refused raise and observe
that reconnection ends at the sign-in screen with the reason, that the screen sends
nothing by itself, and that Connect then signs in; the same drop with the server merely
unreachable, or below the saved floor, keeps retrying. Log out while a raise is being saved and observe the local token
deleted and no invalidation session. On the iPhone, preview a message with an already
unlocked key for an account signed in under another spelling of its address, and an
encrypted message whose signed recipient spells that address differently (original case,
lower case); an envelope naming another account must stay generic. Under No
minimum, a trusted intentional routing override stays valid, while a numbered floor
requires the account's own service identity. Raise the floor while a reconnect is
already waiting to send SASL or a stream resume request, and while a logout invalidation
has chosen its token but not yet sent it, and observe neither on the server. Save No
minimum from Account during a remembered sign-in held in each of two places: while it
reads its saved state, before the connection starts, and while it waits for the native
reply. Observe the sign-in screen and then a successful sign-in both times. While a
numbered sign-in waits for a real native reply, save another account's floor and observe
that the wait continues and then succeeds. Simulator, Swift-harness and extension unit results (the
mac-mini iOS-target checks of the exact head) are recorded apart from real-device
results and prove none of the device scenarios above.

The policy crate's tests cover obsolete algorithms that current providers cannot
negotiate; they are not live obsolete-handshake evidence. See
[TLS trust policy](TLS_TRUST_POLICY.md) for the reporting-only boundary and
provider limits. The browser `connection-security` journey covers real rendered
layout and keyboard interaction with injected readings, not native negotiation.
It presents the demo as the desktop or Android app for the details, and checks
the web row on its own.
