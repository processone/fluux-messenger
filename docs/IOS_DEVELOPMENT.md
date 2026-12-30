# iOS development: build and install

[Developer guide](DEVELOPER.md) · [Android development](ANDROID_DEVELOPMENT.md)

Run commands from the repository root unless stated otherwise.

iOS is an opt-in target, distributed through TestFlight (see
[Upload to TestFlight](#upload-to-testflight)) and not part of the desktop
release workflow. Its identity is `net.processone.fluux` (Fluux), the same as a
release build: the signing, not the identifier, separates development from
production. The desktop executable keeps its own entry point and plugins; the mobile library
loads the OS, opener, notification, push and share-inbox plugins, the shared XMPP
proxy commands, and the keychain and native OpenPGP commands. The iOS config is
selected automatically by `tauri ios`, not by desktop or web builds.

## Install the toolchain and initialize

Use a Mac with full Xcode, an installed iOS Simulator runtime, Node.js 24,
Rust and CocoaPods (`brew install cocoapods`). Xcode 27 also needs Rust's
`llvm-tools` component so `swift-rs` can export its Swift runtime symbols:

Install Xcode, launch it once and complete its license/component setup. Install
an iOS Simulator runtime from Xcode Settings. Check that the active developer
directory points to full Xcode:

```bash
xcode-select -p
xcodebuild -version
```

If it points to Command Line Tools or another Xcode installation, select the
intended Xcode (adjust the path if needed):

```bash
sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer
```

Install the Rust device target plus the simulator target for your Mac:
`aarch64-apple-ios-sim` on Apple silicon, or `x86_64-apple-ios` on Intel.
For Apple silicon:

```bash
brew install cocoapods
rustup target add aarch64-apple-ios aarch64-apple-ios-sim
rustup component add llvm-tools
npm ci
npm run tauri:ios:init
npm run tauri:ios:build
```

Initialization installs the mobile toolchain dependencies and generates the
ignored `apps/fluux/src-tauri/gen/apple/` project. Regenerate it in each checkout
and after changing native plugins or the iOS configuration. The native XMPP
proxy requires the `SystemConfiguration.framework` declared in the iOS config.
Do not copy a generated project between worktrees or edit generated files to
configure the app.

## Generated project and icons

The npm iOS commands generate the Xcode icon catalog after initialization and
before each build or launch. They use the selected `VITE_FLUUX_ICON_STYLE`
(default `hollow`) and its full-bleed SVG, letting iOS apply the corner mask.
This runs Tauri's icon generator without changing desktop or Android icons.
Direct Xcode builds also prepare the catalog through the app's `tauri` npm
entrypoint, which the generated Xcode pre-build phase invokes. Icon generation
must succeed before the Rust build proceeds.
When invoking `tauri ios` directly, first run
`npm run tauri:ios:icons -w @xmpp/fluux` after initialization. Verify icon
preparation with `npm run test:ios-icons`.

## Build and install in Simulator

List the available simulators, then use a unique name or UDID from the output:

```bash
xcrun simctl list devices available
npm run tauri:ios:sim -- "SIMULATOR_NAME_OR_UDID"
```

The script builds, boots the selected simulator if needed, installs the `.app`
and launches it. For build only, use `npm run tauri:ios:build`. The archive is
under `apps/fluux/src-tauri/gen/apple/build/fluux_iOS.xcarchive/`, with the `.app`
in `Products/Applications/`. This build embeds the frontend and needs no Vite
server; network access is still needed to connect to your XMPP account.

The build command creates an unsigned debug simulator archive for the Mac's
architecture. It neither creates a release nor uploads to App Store Connect. To
build, install and launch the connected app in a simulator, run
`npm run tauri:ios:sim -- "Simulator name"`; this also chooses the correct target
on Intel Macs. An already booted simulator can be used without a name when it
is the only one booted. For live edits, use `npm run tauri:ios:dev -- --open`,
select a simulator in Xcode and press Run. On iOS, Tauri replaces the loopback
host with the Mac's network address, so Vite listens on all interfaces. If the
device cannot load the page, make
sure it can reach the Mac on the same network and that port 5173 is allowed.

## Run the isolated demo

For layout checks with fake conversations and no XMPP account, use the native
demo after the same one-time `tauri:ios:init` setup:

```bash
npm run tauri:ios:demo
# Or select an existing simulator by name:
npm run tauri:ios:demo -- "Fluux iOS QA"
```

This builds and installs **Fluux iOS Demo** (`net.processone.fluux.demo`)
alongside the connected development app. Its separate app data container and
App Group (`group.net.processone.fluux.demo.share`) keep the demo's storage
reset away from real accounts and the regular app's notification mirror, badge,
widget snapshot and preview ledger. The demo app, share extension, notification
extension and widget all use that demo group. The app and notification extension
also use the demo's own `notification-preview` keychain group. The demo commands
retarget the generated metadata for the build or live-development session, then
restore its original contents even if the build fails. They do not migrate or
delete files in the regular app's group.

For a signed demo, enable the demo App Group for all four demo App IDs and
regenerate their provisioning profiles. The app and notification extension must
also share the demo preview keychain group; the share extension and widget do
not receive preview access. Unsigned generation checks do not prove signed
container access on a device.

The app embeds
`demo.html?tutorial=false`, so it opens without a running Vite server or a
reachable Mac. For live layout edits, use `npm run tauri:ios:demo:dev`,
select a simulator in Xcode and press Run. This starts Vite on port 5194 and
listens on all interfaces. Run one iOS Tauri command at a time per checkout:
the variants share a generated Xcode project and build outputs. Tauri updates
the bundle identity from the selected configuration on each launch/build.
The demo configuration is only selected by this command and stays outside
production builds and releases.

## Xcode compatibility

Xcode 27 makes the C exports of SwiftPM static libraries internal. `swift-rs`
1.0.9 and later promote them back to global symbols at build time with
`llvm-objcopy`, which is why the `llvm-tools` component is required. If a
machine built iOS with an older `swift-rs`, rebuild the iOS target rather
than reusing its Cargo or Xcode cache.

## Install and run on an iPhone or iPad

1. Connect and unlock the device, accept **Trust This Computer**, and confirm
   that Xcode recognizes it as a run destination. Install Xcode platform support
   compatible with the device's iOS version if requested.
2. Add your Apple Account in Xcode Settings. Select a development team and enable
   automatic signing for the app target. Xcode must have a development
   provisioning profile covering this device and app identifier.
3. Enable **Developer Mode** in the device's **Settings → Privacy & Security**
   when requested, restart and confirm. Follow
   [Apple's device setup](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)
   and [Developer Mode instructions](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device).
4. Set the team ID locally and launch the development workflow:

```bash
export APPLE_DEVELOPMENT_TEAM="YOUR_TEAM_ID"
npm run tauri:ios:dev -- --open
```

Select the physical device in Xcode and press **Run**. Keep the Tauri command
running for hot reload, and let the device reach the Mac's Vite server on port
5173. This uses the identity `net.processone.fluux`.
Signing credentials and team IDs belong to local configuration, not committed
files. Set the team environment before initialization too when Tauri requests it.

## Install a device build without Vite

After the device's signing/provisioning setup works in Xcode, build and install
a debug device archive with embedded frontend assets:

```bash
APPLE_DEVELOPMENT_TEAM="YOUR_TEAM_ID" npm run tauri:ios:install
```

The install command builds the SDK, prepares the iOS icons, and asks Xcode to
sign the debug archive with the team's Apple Development certificate and
matching development provisioning profiles. Xcode must have the development
certificate and a signed-in developer account; Tauri permits provisioning
updates during the archive build. App Store Connect API credentials
(`APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_PATH`) are excluded from
this build's environment: Tauri 2.12 otherwise skips archive signing when they
are set, even for a debug build. The TestFlight command keeps its separate
signing flow.

Before installation, the command checks the app identity, verifies the app and
both extensions' signatures, development team, development provisioning and
App Group, and checks the app/notification extension's shared keychain group.
The app must be signed and provisioned for development push notifications.
The extensions retain their own entitlements; they do not register for push.

It lists known iPhones and iPads and asks for a device number before building.
Empty or invalid answers prompt again, up to three attempts. Enter `0` to cancel.
To skip the menu, pass an identifier from `xcrun devicectl list devices` as
`npm run tauri:ios:install -- "DEVICE_ID"`. The command does not launch the app.
The menu requires interactive terminal input. When running from automation or
with redirected stdin, pass the device identifier explicitly.

Launch **Fluux** on the device after installation. The embedded frontend does
not need the development server. An unsigned simulator archive cannot be
installed on an iPhone, even on an Apple silicon Mac. Device and simulator
archives share an output location; the install command rebuilds for the device
before selecting the `.app`. It does not upload to App Store Connect or TestFlight.

## Upload to TestFlight

`npm run tauri:ios:testflight` builds a release IPA for App Store Connect,
checks it, and uploads it:

```bash
APPLE_DEVELOPMENT_TEAM=TEAM_ID \
APPLE_API_KEY=KEY_ID APPLE_API_ISSUER=ISSUER_ID \
APPLE_API_KEY_PATH=/path/to/AuthKey_KEY_ID.p8 \
npm run tauri:ios:testflight
```

- The API key is an App Store Connect team key with the Admin role: an App
  Manager key cannot use cloud-managed distribution certificates. Keep
  the `.p8` file in the team vault and point `APPLE_API_KEY_PATH` at a local
  copy; never commit it or send it by email or chat.
- Signing is automatic: Xcode uses the key to create the distribution
  certificate and the App Store profiles of the app and its two extensions.
- The build number (`CFBundleVersion`) is the UTC time to the minute
  (`YYYYMMDDHHmm`), so each upload is newer than the previous one, from any
  branch. The marketing version is the app version from `tauri.conf.json`.
- The script refuses uncommitted changes, and checks the bundle ID, the build
  number, the export compliance key, the team's Apple Distribution signature
  and the production `aps-environment` before uploading. Pass `-- --no-upload` to stop after the checks.
- Run `npm run tauri:ios:init` first after changing `project.yml` or the iOS
  config, as for any other build.

The build appears in TestFlight once App Store Connect has processed it.

Before the first upload, in the Apple Developer account and App Store Connect:

- Register the App IDs `net.processone.fluux`, `net.processone.fluux.share`
  and `net.processone.fluux.notification`, with the App Group
  `group.net.processone.fluux.share` on all three, and Push Notifications on
  the app. Automatic signing creates missing ones, but check them once.
- Create the app record (name **Fluux Messenger**, bundle ID
  `net.processone.fluux`, SKU of your choice).
- Fill the App Privacy section to match the privacy manifest (see
  [Privacy manifests](#privacy-manifests)).
- `ITSAppUsesNonExemptEncryption` is `false`: the app uses only standard
  algorithms (TLS, OpenPGP, OMEMO), so no documentation is attached to each
  build. This may still call for an annual self-classification report to the
  US BIS and a declaration to ANSSI for distribution from France.

## Privacy manifests

App Store Connect rejects a build whose bundles call a
[required reason API](https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api)
without declaring it. The app and the share extension each carry a
`PrivacyInfo.xcprivacy` from `src-tauri/mobile/ios/privacy/`, which the
`project.yml` template copies into their bundles. The notification extension
calls none of these APIs and has no manifest.

The app declares file timestamps (`C617.1`), system boot time (`35F9.1`) and
user defaults (`CA92.1`); the share extension, file timestamps (`C617.1`), to
clear stale imports from the App Group. Neither declares tracking.

The app declares two collected data types, both linked to the user and used
for app functionality: the APNs device token (device ID) and the account's bare
JID (user ID). ProcessOne's push server stores them together when the app
registers for notifications, and derives the push node from them. The XMPP server is chosen by the
user and not operated by the developer, so the account and messages it holds
are not declared. When a dependency or native code starts using another API from Apple's
list, add its category, then check the built bundle:

```bash
nm -u "PATH_TO_APP/Fluux" | grep -E '_(f?stat(at)?|lstat|statv?fs|getattrlist|mach_absolute_time)$'
```

## Mobile capabilities and limitations

The iOS host uses the responsive React interface and connects over WebSocket
(`wss://` with a valid certificate) or through the native TCP/TLS proxy, which
uses Apple's system trust for unpinned accounts. The app and notification helper
verify [server key pins](TLS_TRUST_POLICY.md#certificates-you-trust) against the
leaf certificate's DER SPKI. Legacy pins still require the exact leaf. The
helper uses bundled roots for accounts without a pin.

What runs natively:

- **Keychain.** The password, the FAST token and the secret that unlocks the
  OpenPGP key are kept in the iOS keychain under the service
  `net.processone.fluux`, accessible after first unlock and never synced to
  other devices. FAST tokens left in browser storage are ignored.
- **Local settings and state.** WKWebView may evict the app's web storage, so
  localStorage keys are kept in `local-storage.json` in the app data
  directory: login, device identity, encryption trust, settings and drafts
  survive. Keys that describe the IndexedDB cache stay in the webview, so they
  disappear with the cache and the app resynchronizes from the server (see
  [Native localStorage](#native-localstorage)).
- **OpenPGP.** The same Sequoia engine as the desktop. The key is unlocked from
  the keychain at login, so no passphrase is asked per session, and key
  rotation is available.
- **Notifications.** Local notifications go through the OS. Room-picture rendering
  in iOS system banners remains unverified; in-app room toasts are separate.
  Remote push uses APNs and XEP-0357 (see [Remote push notifications](#remote-push-notifications)).
  Tapping a notification attributed to the signed-in account opens its conversation.
  See [badge snapshot semantics](../README.md#siri-and-shortcuts-on-ios) for what
  the icon counts. A conversation's notifications are removed once it is read. Pushes whose `from` names no conversation (neutral alerts, or a
  sender the server withheld) are removed when the app becomes active.
- **Files and media.** Uploads, downloads and the media cache run in Rust, as
  on the desktop. Received files are saved or shared through the system share
  sheet, which offers Photos and Files.
- **Link and text previews.** Open Graph metadata and text file previews are
  fetched natively, so they are not subject to CORS.
- **Sharing.** Links, images and documents shared from other apps (see
  [Receive a shared link, document, or image](#receive-a-shared-link-document-or-image)).
- **`xmpp:` links.** The app registers the `xmpp` URL scheme. A link opens the
  conversation, or prefills the login screen when no account is connected.
- **Foldable iPhone hinge.** Half open, the layout splits at the hinge (see
  [Foldable iPhone hinge](#foldable-iphone-hinge)).

Not available yet:

- **Background connection.** The app declares no background mode: iOS
  suspends it in the background and the connection drops. Before that, the
  app asks iOS for time, up to 25 seconds, to finish sending messages and
  files and to receive the server's acknowledgement (XEP-0198). Pushes show
  notifications; the app fetches conversation history when it
  returns to the foreground. The separate extension can fetch an
  [opted-in OpenPGP preview](#openpgp-notification-previews). Do not treat the app
  as an always-connected client.
- **Notification actions.** Tapping is the only action: there is no reply or
  mark-as-read from a notification.
- **Away on background.** Presence does not switch to away when the app goes
  to the background. The app only reports itself inactive to the server
  (XEP-0352 client state indication).
- **Distribution.** TestFlight only; there is no App Store release yet.

Validate on a device before trusting a build with existing accounts or keys.

## Keyboard and composer

`KeyboardReporter.swift` in the `ios-feedback` plugin reports a full-width keyboard
covering the window's bottom edge through `data-keyboard-docked` on `<html>`.
It uses UIKit's keyboard end frame: WKWebView can pan its visual viewport by the
keyboard height, leaving the viewport's bottom unchanged even with a keyboard open.
The existing visual-viewport sizing remains independent of this flag.

Only conversation footers and the bottom strips of the Search result, Saved message
and message request previews omit the bottom safe-area term while docked, and focused
narrow touch cards remove Send's extra bottom margin. Their relative base gaps,
editor cap and touch targets stay unchanged. Keyboard dismissal restores the inset
without requiring blur, and document reloads receive the current native state.

## Foldable iPhone hinge

On a foldable iPhone, such as the iPhone Duo, the native host reports the hinge
to the page as CSS variables on `<html>` (`HingeReporter.swift`,
`HingeLayout.swift` in the `ios-feedback` plugin). It uses only public UIKit
APIs from iOS 27.1:

- `--fluux-device-posture`: `folded` while `UIHingeInteraction` reports the
  hinge partially open, `flat` when it is fully open or closed.
- `--fluux-hinge-x` or `--fluux-hinge-y`: the fold, in CSS pixels from the web
  view's left or top edge. It is the middle of the web view's division region,
  `UIView.reservedRegions(kind: .division)`. The Duo's inner screen reports a
  40-point band around 475.5 points; the cover screen reports none.
- `--fluux-hinge-margin`: how far buttons keep from the fold on each side, from
  the region's margins: 20 points on the Duo.

UIKit sends no update when the division region appears. Unfolding from the
cover screen, the hinge reports half open before the inner screen has its band,
so while half open without a line the host looks again every quarter second,
for up to ten seconds after the last change.

Half open in landscape, the rail and the conversation list end at the fold and
the chat starts there. The list's resize handle is hidden, and the saved width
returns when the device opens flat. Half open in portrait, the messages end
above the fold and the composer starts below it. Both sides keep their content
the margin away from the fold. Fully open, closed, and every other device keep
the usual layout.

Known limit, accepted: half open in portrait with the keyboard open, the
composer stays just above the fold. iOS docks the keyboard below the fold and
ends the page above it, so the page has no room below the fold for the
composer. The `hinge-layout` suite keeps this case: with the page ending above
the fold, the composer sits at the bottom of the page.

Building the reporter needs the iOS 27.1 SDK. Older SDKs, such as the one CI
uses, leave it out, and the page then lays out flat.
`npm run test:ios-hinge` checks the line and margin against the regions the
Duo simulator reported. The `hinge-layout` Playwright suite
(`e2e/hinge-layout.ts`) checks the layouts with the same variables. To drive
the Duo's hinge in Simulator, see
[iPad and iPhone Duo simulators](qa/ipad-iphone-duo-simulators.md#flm-177-environment-and-method).

## Native localStorage

`src/boot.ts` loads native storage before importing the app, because stores
read localStorage when their modules are imported.
`src/utils/nativeLocalStorage.ts` then routes `localStorage` through it:

- Reads come from a copy in memory. Each write updates the copy and reaches
  the native side at the end of the task, in one batch.
- `isWebviewOnlyKey` lists the keys that stay in the webview: the chat store
  blob, room gaps and coverage, cache markers, sync timestamps and message
  heights.
- When the native store loads, it supplies the native-backed keys; leftovers
  in the webview are ignored. If it cannot load, the app can use webview
  storage for non-policy data for that launch. The connection minimum is
  unreadable, not absent: sign-in, reconnect and notification preview
  authentication must not proceed under No minimum.

The file is a stable contract, whatever the app uses to reach it:

```json
{ "version": 1, "entries": { "xmpp-last-jid": "alice@example.com" } }
```

Keys and values are the strings the app stores in localStorage, including
account-scoped keys (`base:<bareJid>`). The app leaves an unreadable file intact
and refuses writes, so a later launch cannot mistake it for a new profile. If
an older build already set aside `local-storage.json.unreadable` and no current
file exists, the app reports the store as unreadable too.

## Troubleshooting and validation

- **No simulator found / ambiguous selection:** use a UDID from
  `xcrun simctl list devices available`, or boot exactly one simulator before
  running the simulator command without an argument.
- **No signing team / provisioning profile:** check the Apple Account, target's
  development team, device registration and automatic signing in Xcode.
- **Device unavailable:** check Developer Mode and Xcode support for its iOS
  version. Successful signing does not imply these requirements are satisfied.
- **Page fails to load with hot reload:** inspect Tauri's host address and the
  Mac's firewall/network access to port 5173 (5194 for the live demo).
- **Swift runtime link errors with Xcode 27:** verify `llvm-tools` and that the
  Cargo lockfile resolves `swift-rs` 1.0.9 or later; rebuild the iOS target after updates.
- **TLS failure:** check the certificate chain and XMPP domain, not only the
  TCP endpoint name. For a pinned account, check the leaf SPKI fingerprint (the exact leaf only for a legacy pin); otherwise the proxy uses Apple's system trust policy.

Check launch, login, message send/receive and reconnection on the target device.
Exercise both WebSocket and native TCP/TLS proxy connections. Simulator success
is not physical-device proof, and successful foreground login does not prove
background delivery. Record build, installation and connection results separately.

For changes to the native host, run `cargo test --locked` and
`cargo clippy --locked -- -D warnings` from `apps/fluux/src-tauri`; icon
preparation has its own `npm run test:ios-icons` check. See also
[Tauri mobile prerequisites](https://v2.tauri.app/start/prerequisites/#ios).

## Unread conversations widget

The `FluuxWidgets` extension (iOS 17 or later; the app itself still supports iOS 15) lists the
conversations with unread messages: a home-screen widget in small, medium and large sizes, and a
lock-screen widget (circular and inline) that shows only the unread total. A row holds the name, the
unread count, an `@` marker for a mention and the time of the last message, never message text.
Tapping a row opens that conversation through the `net.processone.fluux://shortcut` link the Shortcuts
actions already use.

The widget never connects to the server. It reads `UnreadWidget.json` from the App Group folder, when the app or a push asks for a redraw and, on iOS, about once an hour on its own (the timeline policy `.after`; iOS may delay it):

- The app writes it. `unreadConversations` (SDK) selects the rows by the app icon badge's rule, so a
  quiet room does not appear; `utils/unreadWidget.ts` builds the list, with `total` equal to the badge,
  and the `widgets` plugin (`plugins/widgets`) compares against the actual file under its writer lock.
  A cache of the app's own last call cannot detect extension-added rows. Equal content needs no write
  or reload; a changed snapshot is written and requests a redraw. It writes nothing off iOS
  (`publishesUnreadWidget`), and an empty list on sign-out.
- One store publisher sends badge membership and widget rows from the same snapshot, including
  same-total membership changes. It waits for the session to be online, verified and not replaying, but not for archive
  catch-up, so the app's own count replaces the saved one as soon as the app opens; it then
  waits for the badge write acknowledgement before publishing rows. A pending known snapshot is
  flushed when the webview hides. Waking the native app restores the saved badge until the first publication; until
  catch-up lands, pushes announced while suspended can be missing from the icon. Native deduplication ignores snapshot-build time; timestamped older queued
  frames cannot overwrite a newer same-account push. Future stamps after clock rollback do not
  block app publication indefinitely.
- While the app is suspended, a push for a counted conversation reconciles the existing account-owned
  file against the full current badge membership (`NotificationService.swift`, `UnreadList.recordPush`).
  A conversation already counted can repair a missing or stale row without raising the badge; an
  already-correct list needs no write or reload for that unchanged membership.
  Read rows are removed rather than concealed by raising the total. Pending events and the row cap
  can still make the total exceed the row count. The badge and list use the same cross-process lock;
  overlapping badge increments re-read current membership rather than overwrite one another.
  Missing or unconfirmed ownership, unavailable state and failed writes do not request a reload.
  A newly counted conversation already listed is republished without discarding the app's more
  precise row counts. Successful writes request reload; this is not proof of rendered timelines.
  A legacy badge file without an account (written by an older build) still raises the app icon count on a push,
  but it never adds or removes widget rows: those need the upgraded app to publish a fresh, owned snapshot first.
- Avatars come from the `Avatars/` copies the notification mirror already keeps.

The same list and widget views also serve the native [macOS widget](MACOS_WIDGET.md).
The Apple conversation mirror shares avatars on both platforms; desktop writes go through the widgets plugin.

The Swift model (`plugins/widgets/ios/Sources/UnreadList.swift`) is compiled by the plugin, the
widget and the notification extension. Strings are English and French (`mobile/ios/Widgets/Resources`).

For a background-refresh investigation, observe the widget **before** reopening Fluux, then use
**Settings → Notifications → Export diagnostic**. The existing content-free export preserves the
notification extension's widget decisions with their operation timestamps and the same random
processing marker as `received`:

- `widgetNotCounted`: the push is not in known counted membership, or a newer badge snapshot no
  longer counts it. The latter can still prune obsolete rows. Already-counted conversations instead
  reach row reconciliation. `widgetBadgeUnavailable` distinguishes a missing, unreadable or invalid
  badge snapshot.
- `widgetListUnavailable` or `widgetAccountMismatch`: the update stopped before a write. Ownership
  must match for both the list and badge, including after upgrades. New refusals also identify the
  actual guard reached: `widgetBadgeOwnerMissing`, `widgetBadgeOwnerMismatch` or `widgetListOwnerMismatch`.
  A list-load failure does not distinguish an absent file from an unreadable or invalid file.
- `widgetAlreadyListed`: the counted conversation already has a row. Newly counted conversations
  are republished; already-counted conversations write only if reconciliation changes the list.
  Neither path resets a more precise app-provided unread count.
- `widgetRowSelected`, then `widgetWriteSucceeded` or `widgetWriteFailed`: the extension selected a
  row and the file write returned success or failure.
- `widgetReloadRequested` follows only a successful write and records a request, **not** a completed
  redraw. `widgetReloadUnavailable` means this runtime could not make that request.
- `widgetCountMismatch` flags an observed snapshot with more rows than its total. It records no
  numeric counts or conversation identities. A subsequent successful write can repair that old input.
- `widgetAppReadObserved` records the app's existing conversation-read callback, whether local or
  synchronized. The app keeps recent targets only in memory until a widget publication or a native
  check confirming that the requested snapshot already matches the file:
  `widgetAppReadStillListed`, `widgetAppReadNotListed` or `widgetAppReadStateUnavailable` then describes
  the file, rather than the old snapshot during the publisher's 500 ms debounce. Mixed results may
  record both listed and absent targets. A queued snapshot older than the observed read cannot settle
  that read check. These events do not prove raw read-sync receipt.
- `widgetAppListWritten`, `widgetAppListCleared` or `widgetAppWriteFailed` records the actual app-side
  widget publication outcome; `widgetAppReloadRequested` records its redraw request. An empty list
  for a signed-in account records clearing; sign-out instead clears the journal's session. A verified
  no-op can settle read checks without claiming a write or reload. A superseded queued frame does
  neither. These handoff flags add no decision names or fields to the exported journal.

The voluntary share copy also includes a separately delimited `widgetSnapshotBegin`/`widgetSnapshotEnd`
group of current closed observations. It is not a historical refusal or an atomic app/native snapshot.
See [the diagnostic format](ios-notification-diagnostic.md#widget-refusal-categories-and-current-observations)
for its five-field encoding, unknown-state rules and temporary-copy bounds.

These events add no account, conversation, name, message, path or raw error fields. The existing
200-entry, 48-hour and logout/session bounds still apply. One widget sequence uses one diagnostic
transaction, outside the unread-file lock. Diagnostics remain best effort: an unavailable shared
folder or diagnostic store can leave no events, so their absence proves neither success nor failure.
The export survives opening the app after the observation, but its version field alone does not
attest the installed source commit. Record source provenance and visible results separately.

A conversation read on another device is not evidence that a suspended iPhone has received the
read state. The app has no always-running background XMPP connection. Distinguish absent delivery,
a received/app-observed read that did not clear the shared list, and a cleared list that WidgetKit
has not redrawn. The app-side widget publication uses one in-process notification to the existing
push diagnostic writer, not a second journal or a new public command. The writer processes this
handoff on the existing background mirror queue, without holding the widget command on SQLite.
Its account value is checked transiently and never enters the export. Pending read checks are
limited to 200 targets and ignore observations older than 48 hours. Targets remain only in memory,
are forgotten when cleared, and are dropped on logout/account change.
A new message may make a read conversation unread again; correlate these decisions with the
controlled observation rather than treating a listed target alone as proof of a missed clear.

**Apple setup.** The widget has its own App ID, `<application identifier>.widgets`, joined to the
existing App Group `group.<application identifier>.share`. It needs no push or keychain capability.
Create the App ID and its development and App Store provisioning profiles in Apple Developer before
the first signed build: automatic signing would otherwise create the App ID silently, visible to the
whole team. The demo identity needs `<demo identifier>.widgets` in the demo's own group.

Checks: `npm run test:ios-notifications` (list model and the push hook), `npm run test:ios-extensions`,
and `npm run test:ios-build-scripts` (the install and TestFlight scripts require the widget and check
its signature and group). `npm run test:ios-widgets` runs the unsigned simulator widget lab
(`scripts/native-tests/ios-widgets`): gallery add, rows and avatar, a row tap, the production
notification service run in-process, sign-out, and the hourly re-read (a list change with no redraw
request must show about an hour later; this step waits up to 80 minutes, so it runs only with
`FLUUX_WIDGETS_HOURLY=1`, which `test:local` does not set). What still needs a signed build on a device (the
phone-only list; simulators cannot show these, so the widget freeze reported on a phone stays open until
a phone confirms it):

- APNs waking the suspended notification extension, and that extension's memory limit.
- A locked phone.
- iOS rationing widget redraw requests (a refused redraw leaves the widget unchanged until the app opens or the widget's own re-read, about an hour later, which iOS may also delay).
- The signed install's App ID, provisioning profile and App Group.

## Receive a shared link, document, or image

Re-run `npm run tauri:ios:init` after adding or updating the sharing plugin.
The checked-in `src-tauri/mobile/ios/project.yml` is a custom Tauri XcodeGen
**template**, based on CLI 2.11.5; keep its upstream sections in sync when
upgrading the CLI. It embeds `FluuxShare` and gives both targets the App Group
`group.<application identifier>.share`. The development and demo identities
therefore have separate inboxes. Enable this App Group for both identifiers
and regenerate both provisioning profiles when signing for a physical device.

From Safari, Photos, or Files, choose **Share → Fluux**. The extension saves
the import and opens Fluux, which shows the picker at once (after sign-in if
necessary). A suggested contact or room is preselected only for its original
account and after checking the current roster or joined rooms. A suggestion
waits for its destination to become available; choosing a recipient manually or
using Back dismisses it for that import. Choose a contact or a joined room,
review the content, optionally
edit its text, then press Send: Fluux opens the conversation. Cancel, or closing
the picker, discards the import. Nothing is uploaded by the extension, and
existing conversation drafts are untouched. An import not yet sent or cancelled
survives app restarts and opens again with Fluux, while unsent edits in the
picker are session-local. An upload or send failure keeps the import available.

The extension opens Fluux through the app's own URL scheme, its identifier
(`net.processone.fluux`, or `net.processone.fluux.demo` for the demo), declared
as a deep-link scheme in the Tauri config. iOS offers share extensions no API to
open their app, so the extension calls `openURL:options:completionHandler:` on
the `UIApplication` in its responder chain. If that fails, it keeps the saved
confirmation and the import waits until Fluux is opened.

This first version accepts one link or one file per share, up to 20 MiB per file
and 20 pending imports. A JPEG or HEIF photo may be up to 64 MiB, within 400 MiB
for all pending imports; the extension and the app's reader both check the
file's own signature before allowing the larger size. Multi-file selections are
not advertised. The normal server upload limit still applies. Imports belong to this installed app, not
to a particular XMPP account: the user chooses the recipient after signing in.
The extension cannot send messages itself. Successful sends donate account-bound
conversation metadata to iOS for share-sheet and Siri suggestions. Logout, account changes,
and removed contacts, rooms or local conversations remove their donations.
Suggestions never authorize a send without recipient confirmation.

### Large photos

A JPEG or HEIF photo shared to Fluux, picked with the paperclip, pasted or
dropped is reduced on the device before sending when it is heavier than 4 MiB,
larger than 4096 pixels on its longer side, or above the server's limit. Fluux
tries a 2560, 2048 then 1600 pixel copy at JPEG quality 0.85, 0.80 then 0.75,
each from the source, and keeps the first that reaches 2 MiB, otherwise the
lightest. A copy is kept only when it saves at least 10% and fits the server's
limit. The copy is an sRGB JPEG with the orientation applied and none of the
source's metadata, so it carries no location, capture date or camera. The
attachment banner shows both weights and offers **Reduced** or **Original**; the
original is sent unchanged, and may share its location. A photo that cannot be
reduced waits for the user to keep its original or remove it.

`share-inbox/ios/Sources/PhotoPreparation.swift` decodes with Image I/O from
the file, never in the extension; `src/utils/photoReduction.ts` holds the
policy. An imported photo is prepared in place, and a picked one is staged in
the app's cache, so only the representation chosen is loaded into the WebView.
Other platforms are unchanged. To check the encoder on real photos on a Mac:

```bash
FLUUX_PHOTO_FIXTURES=/absolute/path/to/photos npm run test:ios-photos
```

Native strings are generated from the app's locale JSON by
`mobile-share-resources.mjs`, run before initialization and with icon preparation.
Do not edit `gen/apple` or the generated `mobile/ios/Resources` directory.

Validate Safari URLs, Photos images and Files documents with Fluux closed,
already running, and logged out. Also test cancellation, failed uploads,
restart before sending, account changes and an unsupported/oversize file.
`demo.html?tutorial=false&share=1` exercises the common picker with a mock inbox
without reading native storage or sending real messages.

## Local notification taps

When the running app posts a notification, the notification plugin stores its
`navType`, `navTarget`, `messageId` and `accountId` in `content.userInfo["__EXTRA__"]`.
The plugin's iOS `actionPerformed` event omits that metadata. Fluux's native
notification delegate therefore retains local default taps through the existing
`push` plugin's `tap` / `take_pending_tap` channel. The web hook reads `__EXTRA__`,
checks the account and opens the chat or room at the message. Remote pushes keep
their separate `from` / catch-up arrival-jump path. Dismissal does not navigate.

`npm run test:ios-notifications` checks the shared tap fixtures against the locked
notification crate's actual Swift content producer and action serializer on macOS.
Both native entry points use `cargo metadata --locked` to resolve and download
missing plugin sources, honoring `CARGO_HOME` and Cargo source configuration.
The hook tests consume that same `userInfo` fixture, not an Android action envelope.
For OS-delivered banner taps, run the unsigned, account-free simulator fixture:

```bash
FLUUX_TAP_RESULTS=/absolute/path/outside/the/project \
  bash scripts/native-tests/NotificationTap/run.sh
```

The fixture needs Cargo, Xcode, XcodeGen, Python 3.9+ and an installed simulator runtime.
Each invocation creates a fresh `run-*` subdirectory under `FLUUX_TAP_RESULTS`,
prints that location and preserves earlier results. A failed build or test prints
its log path and keeps its failing exit status.
The fixture creates and removes its own simulator. Override `FLUUX_TAP_RUNTIME` and
`FLUUX_TAP_DEVICE` when the default iOS 26.5 / iPhone 17 Pro is unavailable.
It runs the actual notification plugin and Fluux delegate with a test event bridge,
retains logs and screenshots, and checks direct-chat taps and room taps.
This is native-boundary evidence, not a complete Fluux application or physical-device
qualification; verify the notification scenario on a device before a release.

## Remote push notifications

The `push` plugin (`apps/fluux/src-tauri/plugins/push`) asks for notification permission, registers with APNs and
returns `{ token, environment }` through `plugin:push|register`. The token can change between launches, so once
permission is granted the plugin registers again on every launch and emits each token it receives as a `token` plugin
event. The environment comes from the embedded provisioning
profile: `development` for builds installed from Xcode or `tauri:ios:install`, `production` for TestFlight and the App
Store, which embed no development profile. Both use the topic `net.processone.fluux`.

To check a device without the web UI, launch the installed app with the push diagnostic, then read the file in which
it records the outcome of its launch registration (it asks for permission first if it has never been granted):

```bash
xcrun devicectl device process launch --device <DEVICE_ID> --terminate-existing \
  --environment-variables '{"FLUUX_PUSH_PROBE":"1"}' net.processone.fluux
xcrun devicectl device copy from --device <DEVICE_ID> --domain-type appDataContainer \
  --domain-identifier net.processone.fluux --source Library/Caches/push-probe.txt --destination push-probe.txt
```

With the app in the background, send a notification straight to APNs with the team's APNs key, bypassing the XMPP
server:

```bash
node scripts/apns-test.mjs AuthKey_XXXXXXXXXX.p8 <KEY_ID> <DEVICE_TOKEN> development
```

APNs answers `HTTP 200` when the key, topic, token and environment match. iOS shows no banner while the app is in the
foreground.

### From the XMPP server to the device

After login, the app registers its APNs token with the push app server through the XEP-0050 command
`register-push-apns`: `pushdev.fluux.io` for the `development` environment, `push.fluux.io` for
`production`. It then enables push on the user's server (XEP-0357) on every fresh session. The user's server must
advertise `urn:xmpp:push:0`. The gateways are reached by the user's XMPP server over S2S (port 5269), not by a
separate client connection.

Development builds use `pushdev.fluux.io`, APNs sandbox, and topic `net.processone.fluux`. Release builds use
`push.fluux.io`, APNs production, and the same topic `net.processone.fluux`. Signing determines the APNs environment;
gateway selection does not change the bundle identifier, signing, or entitlements. The development gateway must use
topic `net.processone.fluux` to match the development build's actual bundle identifier.

For legacy gateway migration, push opt-out and session cleanup, see the
[gateway unregistration contract](PUSH_GATEWAY_UNREGISTER.md).

### Notification filtering entitlement

`FluuxNotification` carries `com.apple.developer.usernotifications.filtering` (Boolean `true`), a managed
capability Apple granted to the App ID `net.processone.fluux.notification` only. Enable Notification (NSE)
Filtering for that App ID in the Apple Developer portal (Xcode's automatic signing adds it with the
capability); profiles created afterwards include it. The demo identifier
`net.processone.fluux.demo.notification` has no grant, so `withExtensionsUnder` removes the key from the demo
build's extension entitlements.

An unentitled build still installs and still shows every push, including the ones the extension asked to
drop (own-room messages, other-account and signed-out pushes, Off-room pushes and, while Fluux is closed, readable non-mention messages in
Mentions-only rooms), so `npm run tauri:ios:install` and `npm run tauri:ios:testflight` refuse a build whose extension
signature or embedded provisioning profile lacks the key. To qualify a drop on a device, install a development
build and send crafted sandbox pushes with `scripts/apns-test.mjs`, passing a payload file as its last argument
(it always sends `apns-push-type: alert`; without a file it sends a plain alert that never reaches the extension).
Every payload needs `"aps": {"alert": {"title": "x", "body": "hello"}, "mutable-content": 1}` and the fields below:

| Case | Extra fields (signed in as `me@example.com`) | Expected |
| --- | --- | --- |
| Own room message | `"from": "team@muc.example.com", "muc_nick": "<your nick there>", "to": "me@example.com"` | Nothing shown, `droppedOwnRoomMessage` |
| Another account | `"from": "alice@example.com", "to": "someone-else@example.com"` | Nothing shown, `droppedOtherAccount` |
| After logout | `"from": "alice@example.com"`, sent after signing out | Nothing shown, `droppedSignedOut` |
| Mentions-only room, plain text | `"from": "team@muc.example.com", "muc_nick": "alice", "to": "me@example.com"`, body `Anyone for lunch?` | Nothing shown, `droppedNotMentioned` |
| Mentions-only room, mention | Same, body `@<your nick> lunch?`, `<your nick>: lunch?` or `@all lunch?` | Normal alert |
| Mentions-only room, encrypted | Same, body `[OpenPGP-encrypted message]` | Normal alert |
| Room set to Off | `"from": "<a room set to Off>", "muc_nick": "Alice", "to": "me@example.com"`, after the app ran with that level | Nothing shown, `droppedQuietRoom` |
| Control | `"from": "alice@example.com", "to": "me@example.com"` | Normal alert |
| Before first unlock | Any payload, after a restart and before unlocking | Neutral `Fluux` alert, no drop |

The room cases need the room at Mentions only on the signed-in device, joined at least once this session so the mirror
lists it with your confirmed nick there. The list is rebuilt from the app: choosing All messages or Off removes the room at
once, and a nick changed while the room is not joined removes it until the room is joined again.
The app's web view gives each page an identity at document start and the plugin refuses a names write from any page but
the latest, so a reload, including a live-reload one, cannot bring back a removed filter or undo a logout.

Crafted pushes bypass the push gateway, so also send one real room message to the signed-in account's Mentions-only room
through the development gateway (`pushdev.fluux.io`) while Fluux is closed, once without and once with a mention of your
nick. The plain message must show nothing and record `droppedNotMentioned`; the mention must alert. If the plain one
still shows and the diagnostic holds the paired `droppedNotMentioned` decision while the crafted plain control above is
dropped, check the gateway's `apns-push-type: alert` header and the extension's filtering entitlement. Without that
decision the extension did not judge the push as a drop: first check that it received an eligible payload (the room
at Mentions only, its nick confirmed this session, readable text), and do not read the missing decision as iOS
ignoring a drop.
Read `droppedOwnRoomMessage`, `droppedOtherAccount`, `droppedSignedOut`, `droppedQuietRoom` and `droppedNotMentioned` in the notification diagnostic.

### Notification recipient ownership

The notification extension shows a neutral localized alert when the App Group
mirror cannot confirm a signed-in account (missing, unreadable or mid-switch), or when an optional APNs
custom `to` field is not a usable JID. When `to` names another account while the mirror names a signed-in
one, and after an explicit logout (the `NotificationSignedOut` marker), it drops the push instead; the
entitlement above is required. The optional field accepts a bare/full JID and lets
the extension suppress mismatched pushes; it is not required for rich presentation.
Signed-in delivery without `to` retains sender, body, grouping, sound and routing, except for the own-room, Off-room and
Mentions-only drops under [Notification filtering entitlement](#notification-filtering-entitlement).
Neutral alerts omit sender, message body, attachments, routing data, sound and badge.
Logout writes the signed-out marker with the revoked names and revokes mirror ownership before any system suggestion-deletion callbacks,
and the extension rechecks ownership at handoff.

The app server sends notifications with `mutable-content`. For notifications belonging to the signed-in account,
the `FluuxNotification` service extension replaces the title with the sender's name, read from `NotificationNames.json` in the App Group container, which the app keeps up to
date with the roster and the joined rooms. A contact shows its name. A room shows the room name as title and the
nick on the first message line. The nick comes from the push's `muc_nick` attribute when the app server sends the room's bare address in `from`, otherwise from the resource of `from` (see [PUSH_PAYLOAD.md](PUSH_PAYLOAD.md)). Without either, the room name is shown alone. An unknown sender shows the local
part of its JID. Enable the App Group `group.net.processone.fluux.share` for the App ID
`net.processone.fluux.notification` as well, and regenerate its provisioning profile.

Remote pushes use iOS Communication Notifications. A known room's incoming intent
identifies the room by its bare JID, room name and cached room picture, never an
occupant identity with a room picture. The nickname starts the message text, followed
by the unchanged message; a missing nickname adds no prefix. This keeps the room
first without the occupant-first heading of a group-message intent. Missing or corrupt
room pictures use the app-icon fallback, never an occupant/contact picture. The mirror
is read without staging media attachments or consuming its files.

This attributes incoming room alerts to the room in iOS communication metadata;
Focus filtering can differ from ordinary alerts and needs device qualification.
Direct-message intents and outgoing group share suggestions remain unchanged.
Local iOS system room alerts still use `room — nick` (room alone when the nick is
missing), because the notification plugin has no subtitle field; existing local
attachments remain.

The main app declares
`INSendMessageIntent` in `NSUserActivityTypes` and the
`com.apple.developer.usernotifications.communication` entitlement. Enable
**Communication Notifications** on the main App ID in Apple Developer, then
refresh its provisioning profiles (automatic signing refreshes them at the next
device build). For direct messages, the notification extension constructs and
donates an incoming message intent and applies it to the notification using the
contact's image. Missing or invalid images retain the existing fallback behavior.

The native room-image regression runs with
`FLUUX_ROOM_AVATAR_ADHOC=1 FLUUX_ROOM_AVATAR_RESULTS=/absolute/output /bin/bash scripts/native-tests/NotificationRoomAvatar/run.sh`
from the project root. It uses production presentation sources, real project images
and a sandbox-only mirror adapter. The visual journey checks a distinct direct-image
control and captures settled compact, expanded and Notification Center room views.
Communication rendering requires the fixture's communication entitlement and temporary
ad hoc simulator signature (identity `-`); no saved certificate, development team,
provisioning profile, account or Keychain is used. An unsigned host does not qualify
the image path. Signature and entitlement metadata are retained with the results.
This proves the native producer and simulator rendering, not APNs extension execution
or physical-device behavior. Use `FLUUX_ROOM_AVATAR_ITERATIONS=10` for consecutive runs.
Set `FLUUX_ROOM_AVATAR_NATIVE_ONLY=1` without `FLUUX_ROOM_AVATAR_ADHOC` for unsigned,
screen-free metadata checks; these do not replace settled image acceptance.

The dedicated iOS module lives under
`plugins/push/ios/Sources/NotificationAvatars`; the push plugin compiles it through
its Swift package, and `project.yml` compiles the same sources into the extension.
The extension entry point delegates to it. The shared React hook calls the guarded
`platform/apple/conversationMirror.ts` entry point. On iOS it uses the push plugin;
on macOS 14+ it uses the widgets plugin. Other platforms and older Macs do no
mirror work. It reads cached roster and room avatars, including fetched room
images and room-editor images, and sends one image at a time through the owning plugin. No
avatar URL travels in the push payload, and the extension never downloads an image.

IndexedDB remains authoritative. `NotificationNames.json` includes the active
account and an `avatars` map from bare JID to a SHA-1 hash. The mirror uses a
valid announced hash for cached blob images and hashes image bytes for other
sources. `Avatars/<hash>.jpg` contains a native ImageIO thumbnail, at most 160
pixels on its longest side. The mirror includes roster contacts and rooms;
each output is limited to 64 KiB and source images above 2 MiB are skipped.
The extension reads only the image needed for the incoming notification.
Contacts and rooms share files
when their hashes match; occupant avatars are not mirrored. Both the index and
images are written atomically with protection allowing reads after first unlock,
including while locked. Avatar changes and removals prune unreferenced images;
logout and account changes wipe the mirror. An uninitialized roster preserves
an existing mirror only when it belongs to the same account; a restored or
fetched empty roster prunes removed contacts.

The mirror also carries `quietRooms`: the bare JIDs of mirrored rooms whose notification
level is Off, a session choice included. The extension drops a push from one of them (see
[Notification filtering entitlement](#notification-filtering-entitlement)), so it is never shown and
never joins the shared badge or the unread widget list.
Only rooms listed in `rooms` can be quiet; logout and account changes clear the list.
It is written on iOS only.

The mirror also carries `roomParticipants`, keyed by the same room bare JID as
`rooms` and `avatars`. Each entry contains the current user's room nickname and
the last-known occupant nicknames, without real member JIDs. Joined rooms publish
their occupancy after self-presence is available. Suspension retains that snapshot;
room removal, logout and account changes clear it. The extension still uses the
own nick to suppress self-sent room messages. Incoming room-origin presentation
does not depend on recipients or occupancy: two-person rooms and unavailable
occupancy use the same room-first name and nickname/message rule. Generic
`NotificationPresentation.intent()` fixtures still cover Apple's recipient and
group-image contracts separately; they do not describe outgoing share suggestions,
which use `ShareSuggestions.intent()`.

`npm run test:ios-notifications` uses native fixtures and real project image bytes for
lookup, resizing, pruning, account isolation, missing images and intent construction.
The macOS harness cannot exercise iOS-only group-image assignment or system
content updates; simulator compilation covers those APIs. Real-device acceptance
requires remote pushes with fixture identities: room above nick, missing nick,
two-person/unknown occupancy, direct-message avatars, logout, and delivery while
locked after first unlock. Metadata tests and compilation do not prove rendered
Notification Center appearance. The separate qualified simulator journey captures
system views but does not prove APNs extension execution or a signed physical iPhone.
Room-origin alerts use only the room's cached image; a missing/corrupt image never
selects an occupant picture. Local attachments are unchanged. Inspect settled compact
and expanded captures; metadata and animation frames are not rendered-image acceptance.

In-app room toasts on the web and iOS use the room picture (or the shared # fallback),
with the sender first and the room name and message below. Browser combined-count
summaries name the room above the count instead of attributing several messages
to the latest sender; they keep the picture, separate dismiss control and navigation.
In-app banners do not change generic status toasts or system-notification routing.
`useSoundNotification` remains the owner of local message audio and its
enabled/disabled preference.

To qualify room-first presentation on a signed iPhone build:

1. Join a fixture room with an avatar and at least three occupants, then suspend
   Fluux after the mirror settles and receive a message from a known occupant.
   Verify the room name above the sender nickname on the first message line, followed
   by the unchanged message text in Notification Center. Verify the room's own image
   and the app badge in the settled compact card and expanded alert, not an occupant image.
2. Repeat without a nick, without a room avatar, then in a two-person room;
   confirm the room-only or room-first presentation. Without a room avatar, verify
   that neither view substitutes a sender image or shows a stale room image.
   Receive a direct message and verify its existing communication treatment and
   contact avatar.
3. Receive a local room alert and verify `room — nick` and existing attachments.
   Check taps, grouping, sound and badge. Remove the room or switch/logout the
   account and confirm stale room metadata is not shown for the previous account.

For grouping in Notification Center, the extension preserves an existing APNs `thread-id`
(`UNNotificationContent.threadIdentifier`). When it is empty, the extension uses the bare JID from `from`:
the contact's JID for a direct chat or the room's JID for a group chat, excluding the device resource or occupant's
nick. If `from` is absent or is not a string, or its bare JID contains whitespace or lacks exactly one `@`
separating nonempty local and domain parts, the extension delivers the notification without adding a thread identifier.

Tapping a notification attributed to the signed-in account opens its conversation. Once the app has reconnected and fetched the pushed message, the view
jumps to the first new message, unless the reader has scrolled in the meantime.

### Native alert tones and snapshot privacy

On native iOS, **Settings → Notifications** offers the system sound, Bell,
Chime, Pulse, or Silent for background notifications. The tone belongs to the
signed-in account. The existing sound toggle disables both foreground and
background sounds; Silent disables only the background alert. The notification
extension reads an account-owned App Group mirror. It preserves pushes that
already have no sound and leaves notification-preview preferences unchanged.
The bundled tones are short linear PCM WAV files copied to the app and extension.

A native blurred cover, with the app icon at its centre, hides chat contents in
app-switcher snapshots. The thin material blurs text past reading; with Reduce
Transparency, iOS renders it opaque. It follows the app's light or dark theme,
which the web layer sends through `set_appearance`, and the system's when the app
follows the system. Scene
deactivation covers only visible windows belonging to that application-connected
scene, leaving other active scenes visible; application deactivation covers all
visible windows in application-connected scenes. UIKit-owned scenes outside that
set, including the remote keyboard scene, are excluded from coverage. A scene or
app returning to the foreground is uncovered before its windows reappear;
activation after a deactivation without backgrounding, such as Control Center,
removes covers only from active windows. The cover does not require or provide
an app lock and does not protect screenshots, screen recordings, or notification
previews. Accepted long presses and successful reaction
sends trigger native haptic feedback; dragging or cancelled holds do not.

`npm run test:ios-notifications` covers suggestion identities, pruning, tone
selection and WAV encoding using synthetic fixtures. For the native privacy
lifecycle fixture, pass an isolated booted simulator UUID and optionally its
custom device-set path to `FLUUX_IOS_TEST_DEVICE` and
`FLUUX_IOS_TEST_DEVICE_SET`, then run `npm run test:ios-privacy`. It installs and
removes only a separate synthetic fixture application. Share-sheet ranking,
actual alert playback, app-switcher captures and haptic feel require device QA.

### OpenPGP notification previews

The per-account **OpenPGP notification previews** switch in **Settings → Notifications**
is off by default. Enabling it
copies only unlocked decryption subkeys, the current public-key/trust snapshot and the
fetch credential into a dedicated keychain group shared by the app and notification
extension. Items use `AfterFirstUnlockThisDeviceOnly`. Disabling it, logging out or
changing accounts removes the shared snapshot. Identity or trust changes revoke it
before rebuilding it from the current state. Existing app secrets keep their private
default access group; FluuxShare has no access to the preview group. Regenerate the
app and notification extension provisioning profiles after adding the shared group.

The extension builds the separate `nse-openpgp` Rust crate through `project.yml` for
both device and simulator. It opens a short TLS/SASL session without presence or read
markers and pages the sender's personal archive within a fixed recent window. Each incoming
OX event must have a valid signature from a known current key, the account recipient binding
and the expected payload namespaces. An archived message without OX, OMEMO, legacy OpenPGP,
EME, correction, retraction, moderation, fastening or reaction elements is plaintext: its body is a
preview candidate, but it never resolves a signed edit or retraction. Fallback text and
archive-preview eligibility follow the [notification content contract](NOTIFICATION_CONTENT.md#transport-fallback-and-privacy);
the [push payload reference](PUSH_PAYLOAD.md) defines the server metadata.
The fetch-and-decrypt budget is seven
seconds and the delivery fallback deadline is eight seconds. Previews follow iOS
**Show Previews**: **Never** skips decryption, **When Unlocked** leaves visibility to
iOS, and **Always** can show decrypted text on the lock screen after the first unlock.

The whole batch is reduced before handing back one original notification. Edits update
eligible candidates, retractions tombstone their targets and cancel known pending/delivered
requests, and reactions have their own wording. Outer corrections are metadata even though
their target is outside the OX signature; mutations are scoped to the authenticated sender's
conversation and a client target ID carried by the verified original stanza.
A local read of a message that never gains an own-archive ID is not recorded in the
notification ledger. Such a message can later produce one notification even though it
was already read. Client IDs do not substitute for personal-archive identities.

App read and notification facts use only the trusted personal-archive stanza ID;
messages without that ID are not recorded or claimed. Client IDs never identify
ledger facts or transfer state between archive IDs. Local direct-chat notifications
carry the selected `MessageRowRef` through resident and cache lookup, claim reservation,
and the final account/retraction checks, so a reused client ID cannot select a sibling's
ledger identity. The row reference stays in the app; the native notification payload
and claim protocol are unchanged. A single eligible message shows its preview;
several show their count. Metadata-only results show reaction/edit/deletion wording without
replaying a retracted body. No extra local notifications are used. The filtering entitlement serves only the drops listed in [NOTIFICATION_CONTENT.md](NOTIFICATION_CONTENT.md), never message previews.
An unknown event withholds all candidate text because it may contain a mutation of an
earlier message; verified retractions still cancel their recorded targets.

The App Group SQLite ledger contains account/activation/revision identity, read/notified IDs,
metadata/tombstones and notification request IDs, never bodies or secrets. Archive IDs belong
only to the queried personal account archive; foreign `stanza-id` authorities are excluded.
Local app read events and app notification claims merge IDs through the native plugin. MDS
reads from other devices are excluded. During opted-in cold-start provisioning, local reads
are buffered in memory for the current account (at most 64 events and 4,096 resident message
identities), then merged into its bound epoch. Account switch, logout or opt-out drops the
buffer; changing an already-bound epoch also clears pending evidence. Cached trusted archive
identity takes precedence over an older captured resident copy.
A routine refresh (app start, layout remount, a contact key added) keeps the published
capability until its replacement is published, so previews still work if iOS suspends the
app in between. The app names the account, own key, minimum level and contact keys it
grants now; the native `retain` operation compares them with the published snapshot under
the state lock and revokes it if it holds anything else. A disconnected client, an OpenPGP
plugin that is still loading and an unreachable server withdraw nothing. OpenPGP turned
off, a deleted own key, a trust state that is not sealed, and any other renewal failure
revoke the capability. A purge is recorded before it starts and stays owed until native
code confirms it, across restarts: disconnection, leaving the chat layout and the next
sign-in all retry it before anything else. A minimum-level or server-certificate change revokes it before the
change takes effect. Routine capability revocation retains the epoch and
history; opt-out, logout and account switch purge them and cancel recorded requests. First
activation/re-enable sets a fresh eligibility baseline instead of replaying old unread history.
Existing installations with no ledger establish that baseline when provisioning next succeeds.

The window covers the most recent 72 hours, starting no earlier than activation. Bounds are
five pages of 20 archive entries, 20 unhandled incoming entries to decrypt or classify, 1 MiB total
received XML bytes across endpoints (excluding TLS framing/handshake overhead), 64 KiB per ciphertext and decrypted envelope, and a 64 KiB
structured FFI result. Ledger-known read/notified message IDs skip decryption; metadata is
decrypted again to reduce unresolved candidates. The unordered known-ID input is bounded
to 4,096 IDs / 256 KiB within a 1 MiB FFI request. A lookup that reaches either entry
bound keeps the newest entries and leaves out the older ones, because the pushed message
is among the newest. The result has no gap, so an edit or
retraction that follows a kept message is kept too. An archive limit ends the lookup: the
server's other addresses lead to the same archive and are not tried. Messages read only in
the app are not ledger-known until the extension has verified them, so they count as
unhandled, but they are never shown again. Up to 100 identity/event records return;
an output exceeding the FFI buffer remains generic. Page IDs are invocation-local
opaque tokens; server-returned order sequences events. No notification consumption cursor or
sender-clock/lexical-UID advancement rule exists. For ledger retention, see the
[privacy policy](PRIVACY.md#openpgp-notification-previews-on-ios). The ledger is limited to
4,096 records per contact, 16,384 per account and an 8 MiB SQLite page cap. Capacity
exhaustion disables preview replay for seven days instead of recycling in-window IDs. Clock
rollback is conservative. A selected original or app notification is reserved before OS
handoff: a crash or submission failure may miss a preview, and that claim is never retried.
Read/revocation checks narrow the final handoff race; OS presentation is not transactional.

Standard pushes carry no exact event ID. Catch-up can select a later eligible message,
and a completed archive query cannot identify a transient event or an event not yet visible
in MAM. Empty, failed or duplicate-only lookups retain the individual push's filtered
transport body; only encrypted/recognized placeholders remain generic. Matching stays
best-effort and entirely client-side, with no custom push ID or ejabberd change required.
Further improvements must work with standard payloads; an exact server-pairing change is not planned.

Preview workers hold `fast-token.lock` from credential loading through the network lookup
and recording its FAST successor/refusal. When it signs in with FAST, the extension
verifies the SASL2 responder proof against the token it offered before querying the
archive or returning that reply’s successor for storage. A missing or invalid proof
stops the lookup, keeps the stored token unchanged and does not send a password.
A temporary authentication failure also leaves the token available for the next
lookup. Without archive data, the existing notification fallback applies.

The app never waits on the network lock: `preview-state.lock` protects only short
capability and credential transactions, including
app publication/revocation, worker credential loading and the final capability-check/write.
Revocation and sign-out can therefore clear the capability and credentials while a lookup
is active; its late result cannot restore them. A queued worker loads the latest credential
only after taking the sign-in lock, and checks cancellation and capability under the state
lock before signing in. Missing locks skip the lookup instead of signing in concurrently.
If the state lock cannot be opened, revoke/purge still delete the published capability,
and purge also deletes the FAST token. Routine revoke preserves that token. Publication
remains refused, and the app reports that the remaining cleanup was unavailable.
The delivery deadline/system expiry still completes independently while a worker waits.
Settings/preparation time and lock waiting consume the same seven-second lookup budget,
leaving one second for handoff before the delivery deadline. Workers pass only the
remaining time to the lookup and skip sign-in below 250 ms instead of starting a fresh
seven-second request. An already-active server session may finish after local revocation,
but it cannot restore the revoked capability, credentials or decrypted notification text.

`npm run test:ios-notifications` covers synthetic Swift delivery/ledger paths and locale
generation; run `cargo test --locked --manifest-path apps/fluux/src-tauri/nse-openpgp/Cargo.toml`
for the synthetic v4 crypto, namespace, archive-envelope and loopback pagination checks.
These bounds are qualification limits, not measured guarantees of device memory or delivery.
Signed physical-device behavior, preview settings, resource pressure and real APNs delivery
need separate qualification. The `synthetic-lab` feature
accepts a throwaway CA only for loopback endpoints and is absent from extension builds.
