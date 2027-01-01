# Android development: build and install

[Developer guide](DEVELOPER.md) · [iOS development](IOS_DEVELOPMENT.md)

These instructions use macOS and run commands from the repository root unless
stated otherwise. Android support is experimental. The debug build is
**Fluux Messenger Android Dev**, with application ID `net.processone.fluux.debug`.
The release candidate is **Fluux Messenger**, with application ID
`net.processone.fluux`.

## Install the toolchain

Install Node.js 26, Python 3 and Rust, then install [Android Studio](https://developer.android.com/studio)
for your Mac architecture. Launch it and complete its setup wizard. Open
**SDK Manager** from the welcome screen or Android Studio settings.

In **SDK Platforms**, install Android SDK Platform 37, required by the pinned
Tauri CLI's Android template. In **SDK Tools**,
install Android SDK Platform-Tools, Android SDK Build-Tools, Android SDK
Command-line Tools (latest), and NDK (Side by side). Apply the changes and accept
the required licenses. Use JDK 25 to match the Android CI workflow. If it is
missing, install a macOS JDK 25 distribution such as Eclipse Temurin before
continuing. Use the same JDK in Android Studio's Gradle settings.
See the [Gradle Java compatibility matrix](https://docs.gradle.org/current/userguide/compatibility.html).
See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/#android).

Add these exports to `~/.zshrc`, using the SDK location shown in SDK Manager if
it differs from the default:

```bash
export JAVA_HOME="$(/usr/libexec/java_home -v 25)"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export NDK_HOME="$ANDROID_HOME/ndk/REPLACE_WITH_INSTALLED_VERSION"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
```

Get the exact NDK directory name with `ls "$HOME/Library/Android/sdk/ndk"` and
replace `REPLACE_WITH_INSTALLED_VERSION`. Select one installed version explicitly
when multiple versions exist. Reload the shell configuration and verify it:

```bash
source ~/.zshrc
java -version
adb version
sdkmanager --version
ls "$NDK_HOME/toolchains/llvm/prebuilt"
rustup target add aarch64-linux-android
npm ci
npm run tauri:android:init
```

Run initialization once per checkout, and again after Tauri CLI, native plugin or
Android configuration changes. After a CLI update, run `npm ci` before
initialization to use the version pinned in `apps/fluux/package.json`.
It generates `apps/fluux/src-tauri/gen/android/` and runs
the manifest/network preparation hook. Generated projects are ignored by Git;
do not copy them between worktrees or hand-edit them.

## Prepare a phone or emulator

On a physical Android phone, enable Developer options and **USB debugging**,
connect it by USB, unlock it and accept the computer authorization prompt.
Run `adb devices -l`: the selected device must show `device`, not `unauthorized`
or `offline`. The current host requires Android API 24 or newer.

For an emulator, install **Android Emulator** in SDK Manager and create an AVD
in Android Studio's **Device Manager**. Use an ARM64 system image on Apple
silicon and start the AVD before launching Fluux. An x86_64 emulator additionally
requires `rustup target add x86_64-linux-android` and a build targeting `x86_64`.

## Run with hot reload

```bash
npm run tauri:android:dev
```

Select the device or emulator when prompted. Keep the command running while
editing. It builds the SDK, prepares the Android project, starts Vite and runs
the development app. To work through Android Studio instead:

```bash
npm run tauri:android:dev -- --open
```

The dev app needs the development server. Check the address printed by Tauri if
the app cannot load; USB debugging authorization alone does not prove that the
WebView can reach that address. See [Tauri mobile development](https://v2.tauri.app/develop/#developing-your-mobile-application).

## Build and install a standalone debug APK

For an ARM64 phone or emulator:

```bash
npm run tauri:android:build -- --debug --target aarch64
rg --files --hidden --no-ignore apps/fluux/src-tauri/gen/android/app/build/outputs/apk -g '*.apk'
adb devices -l
```

Use the APK path printed by the build (or the listing), and the serial printed
by `adb devices`. Replace both placeholders below:

```bash
adb -s DEVICE_SERIAL install -r "PATH_TO_DEBUG_APK"
```

Launch **Fluux Messenger Android Dev** from the device's launcher. This APK embeds
the frontend and runs without Vite. An XMPP server is still needed to sign in.
`install -r` updates the app while preserving its data when the application ID
and signing certificate match. A signature mismatch requires the original
signing key or a deliberate uninstall; uninstalling deletes the app's local data.
See [Android Debug Bridge](https://developer.android.com/tools/adb#move).

Keep `--debug` for this workflow. New debug builds install as
`net.processone.fluux.debug`, alongside the canonical release app at
`net.processone.fluux`. Older debug APKs do not upgrade into either new package:
changing the package ID creates a separate app, and a release cannot replace a
canonical debug installation signed with another key. Preserve any data you
need from an old debug installation before uninstalling it.

## Build and verify a release candidate

The Ubuntu release build action (`.github/actions/build-android-release`) takes
`tag` and `commit`. Its caller must resolve the exact tag and check out the
peeled commit shared by the other release assets. Fetch the tag ref as well as
the checkout, and use a clean checkout with no generated Android project.
The action checks all three identities before generating an overlay, uses that
overlay for both init and build, and returns `apk`, the verified **unsigned**
artifact path. It does not publish. The native CI debug lane shares the
setup (Node 26, JDK 25, SDK 37, NDK 27.2.12479018 and ARM64 Rust target), keeps
its debug build, and saves the Gradle dependency cache only on `main`. The
release action only restores cached native dependencies and can build cold.

To reproduce without GitHub, install the pinned SDK packages with
`sdkmanager 'platforms;android-37.0' 'ndk;27.2.12479018' 'build-tools;36.0.0'`.
Set `RELEASE_TAG` to a local release tag in a disposable checkout, and set
`WORK` to a fresh absolute scratch directory outside it. Do not copy ignored
`.env` files or set frontend build overrides. Run from the repository root:

```bash
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/27.2.12479018"
export NDK_HOME="$ANDROID_NDK_HOME"
TOOLS="$ANDROID_HOME/build-tools/36.0.0"
COMMIT=$(git rev-parse --verify "refs/tags/$RELEASE_TAG^{commit}")
python3 -B scripts/android-release.py configure "$RELEASE_TAG" "$COMMIT" "$WORK/tauri.conf.json"
npm ci
npm run test:android
npm run tauri:android:init -w @xmpp/fluux -- --config "$WORK/tauri.conf.json"
npm run tauri:android:build -- --target aarch64 --config "$WORK/tauri.conf.json"
python3 -B scripts/android-release.py collect "$TOOLS" "$RELEASE_TAG" "$WORK/unsigned.apk"
```

The full tag version becomes the Android display version. The version code is
`(major × 1000000 + minor × 1000 + patch) × 100 + slot`. Alpha, beta and RC use
slots `N`, `32 + N`, and `64 + N`, for `1 ≤ N ≤ 31`; stable uses `99`.
Same-tag reruns use the same code. The app label is **Fluux Messenger** and the
build retains the existing Android capabilities and network policy.

Set `FLUUX_ANDROID_KEYSTORE_PASSWORD` and `FLUUX_ANDROID_KEY_PASSWORD` in the
signing process environment. For qualification, generate a disposable keystore
and get the SHA-256 certificate fingerprint from its public certificate. Use
the fingerprint as 64 hex digits, without separators, and supply it independently
of the APK being checked. With `KEYSTORE`, `KEY_ALIAS` and `FINGERPRINT` set:

```bash
python3 -B scripts/android-release.py sign "$TOOLS" "$RELEASE_TAG" "$WORK/unsigned.apk" \
  "$WORK/signed.apk" "$FINGERPRINT" "$KEYSTORE" "$KEY_ALIAS"
python3 -B scripts/android-release.py verify "$TOOLS" "$RELEASE_TAG" "$WORK/unsigned.apk" \
  "$WORK/signed.apk" "$FINGERPRINT"
```

Run signing separately from development builds and never use a debug keystore,
Play upload key or Tauri updater key as the release signing identity. The
helper aligns before signing, verifies the pinned signer and alignment, then
checks package, full version, version code, minimum API 24, ARM64 ELF libraries,
non-debuggable status and unchanged ZIP payload. It checks 16 KiB ELF load
alignment separately from ZIP alignment. Delete disposable keystores
when done; do not attach them or their passwords to qualification evidence.

For packaging qualification on disposable ARM64 Android, install the lower-code
candidate fresh, launch it and save identifiable in-app state. Upgrade with
`adb install -r` using the higher-code candidate signed by the same disposable
key. Confirm the new version and retained state. Try the higher-code APK signed
by a second key and confirm `INSTALL_FAILED_UPDATE_INCOMPATIBLE` without changing
the installed app or data. Keep evidence for both APK versions and the tested
commit. On a physical phone, also check sideload through the platform installer
and first launch. ADB or an emulator does not close that gap or any open Android
`device` cell in [the release qualification gate](PLATFORM_REGRESSIONS.md#release-qualification).
The current Android cells are `session`, `tls`, `resume`, `files`,
`notifications`, `shell` and `secrets`; keep trust, lifecycle, keyboard and touch
observations with the matching physical-device evidence. Do not mark missing
cells as passed. No Play Store upload or Android auto-updater is involved.

## Build and verify a Google Play bundle

The Play lane produces an Android App Bundle (AAB) and is separate from the
GitHub APK lane above: it shares the version-code rule and the same generated
project, but has its own scripts (`scripts/android-play-aab.py`), build action
(`.github/actions/build-android-play-aab`) and manual workflow
(`.github/workflows/android-play-aab.yml`). The input is an exact commit and a
display version, never a tag, so no tag exists only for Play. The pilot targets
`0.20.0-rc.1` (version code `2000065`) and the release `0.20.0` (`2000099`).
`--expect-code` only checks that the code equals the version's arithmetic. Before
assigning a real candidate, the crew checks the code against every code already
used in Play (all tracks) and every public GitHub APK, and records that result with
the candidate; disposable proof builds need no Play access.

The build keeps `net.processone.fluux`, ARM64 only, minSdk 24, no debug suffix,
and adds no Firebase or demo configuration. The workflow runs from `main` and builds
a commit that is an ancestor of `main`. It holds no signing secret, makes no Play
upload and creates no GitHub Release. It does attach a seven-day GitHub Actions
artifact, readable by whoever can read the repository's Actions runs; retrieve the
unsigned bundle, `play-record.json` and the source archive from that retained
artifact, not from a Release. The Play configuration overlay, and only it, replaces
Tauri's frontend build command so the frontend, and so About, copied version
information and diagnostics, reports the Play version instead of the checkout's
`package.json` version; the same command then checks the built tree (below). The
APK and desktop lanes keep the package version. Reproduce the
build on a disposable checkout (`WORK` is a fresh scratch folder outside it,
`BUNDLETOOL` the pinned `bundletool-all-1.18.3.jar`, SHA-256
`a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29`):

```bash
COMMIT=$(git rev-parse HEAD)
python3 -B scripts/android-play-aab.py configure 0.20.0-rc.1 "$COMMIT" "$WORK/tauri.conf.json" --expect-code 2000065
npm ci
npm run tauri:android:init -w @xmpp/fluux -- --config "$WORK/tauri.conf.json"
npm run tauri:android:bundle -- --target aarch64 --config "$WORK/tauri.conf.json"
python3 -B scripts/android-play-aab.py collect "$TOOLS" "$BUNDLETOOL" 0.20.0-rc.1 "$WORK/unsigned.aab"
python3 -B scripts/android-play-aab.py record 0.20.0-rc.1 "$COMMIT" "$WORK/unsigned.aab" "$WORK/source.tar" > "$WORK/play-record.json"
python3 -B scripts/android-play-aab.py readback 0.20.0-rc.1 "$COMMIT" "$WORK/play-record.json" "$WORK/unsigned.aab" "$WORK/source.tar"
```

`collect` stops at the first deviation. It requires exactly the one release output
`bundle/universalRelease/app-universal-release.aab`. It checks the package, version
name and code, minSdk 24, an effective `targetSdkVersion` of at least 36, a
non-debuggable application, the exact permission set (`INTERNET`,
`ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS`, `RECEIVE_BOOT_COMPLETED` and
`WAKE_LOCK` from the notification plugin, and the androidx receiver permission),
ARM64-only native libraries with 16 KiB ELF load alignment, an enabled 16 KiB
`uncompressNativeLibraries` setting read from the parsed `BundleConfig.pb`, no
Firebase or Google Play services classes, unsafe ZIP entries, and the ZIP alignment
of the universal APK that bundletool derives from the bundle. Derived APKs are
generated with `HOME`, `ANDROID_SDK_HOME` and Java's `user.home` pointed at an empty
folder so no host debug keystore is used. Tauri embeds the frontend in
`libfluux_mobile.so`, so neither a bundle listing nor a later look at `dist` can show
demo files. The overlay's build command therefore runs
`android-play-aab.py frontend` on `apps/fluux/dist` immediately after the frontend
build and before Tauri embeds it; it requires `index.html` and `emoji-search-notices.txt` and refuses `demo/` and
`demo.html`. The command is `npm run build:play`, which builds with
`apps/fluux/vite.play.config.ts`, the only config that sets the Play version.
`record` prints the bundle SHA-256 and writes a `git archive` of the exact commit
with its SHA-256: the corresponding AGPL source for that bundle. `readback`
recomputes both digests and the source archive from the commit you pass, and checks
the archive holds the `LICENSE` and the shipped `emoji-search-notices.txt`; it fails when the record names another commit.

Signing is a separate step. Play accepts a bundle signed by the dedicated upload
key, which differs from the application signing key that Play holds and from the
GitHub APK key. Only `sign` takes the keystore path and alias, and it reads the
passwords from `FLUUX_ANDROID_KEYSTORE_PASSWORD` and `FLUUX_ANDROID_KEY_PASSWORD`.
`verify` takes the unsigned and signed bundles and the pinned public certificate
SHA-256, and never needs private key material or a password. It has the JDK
(`scripts/AabSigners.java`) check that every payload entry's digest verifies and was
signed by exactly that certificate, so an entry added after signing, a changed entry
or another signer is refused. Qualify them
with a disposable key. Generating or using the production upload key, or reaching
existing key material, needs the custodian's exact approval first and runs only
through the protected signing path. Importing into Play and enrolling or
transferring the application signing key are outside this lane.

## Keyboard and composer

`KeyboardInsetsPlugin.kt` reports `data-keyboard-docked` on `<html>` only when the
native IME is visible and has a positive bottom inset. It reads that state before
consuming the inset: both page viewports have already shrunk afterward, so their
height difference cannot identify the keyboard. The existing WebView padding and
inset consumption are unchanged.

Page-load completion requests a fresh inset dispatch, and activity resume follows
the current content view. Conversation footers and the bottom strips of the Search
result, Saved message and message request previews alone omit their extra safe-area
term while docked; focused narrow touch cards also remove Send's bottom margin.
Base gaps, editor size and touch targets are preserved.

The plugin also publishes the visible navigation-bar bottom inset in density-independent
pixels as `--android-navigation-inset-bottom`. Conversation composers use the larger of
that value and the WebView's bottom inset, since both describe the same reserved edge.
This covers WebViews that expose zero without counting the navigation area twice when
the WebView already reports it. The docked-keyboard override still omits that area;
focus alone does not identify whether the keyboard is visible.

The sidebar account footer also uses the larger value when the keyboard is closed,
keeping the account button above the navigation area without widening the gap twice.
The bottom strips of the Search result, Saved message and message request previews do the
same, so their actions stay clear of the three-button navigation bar along the bottom edge.
The Saved message preview only appears in the two-pane and slide-over layouts, which on a
phone means an unfolded foldable or landscape. When the keyboard is docked, the account
footer keeps its ordinary WebView spacing, while the preview strips keep only their own
gap. Every bottom-aligned surface (`pb-safe`, the icon rail included) reads `--fluux-edge-bottom`, which already holds the larger of both values; a dialog consumes the bars in its own padding, so what it holds adds none, and a bottom sheet keeps its bottom reservation in its scrolling content.

## Screen edges

`apps/fluux/src/index.css` defines four values once, `--fluux-edge-top`, `--fluux-edge-right`,
`--fluux-edge-bottom` and `--fluux-edge-left`. Each is the larger of the WebView's
`env(safe-area-inset-*)` and the matching `--android-*-inset-*` value the plugin publishes, never their
sum. Every screen and overlay reads only these four, on Android and iPhone alike. Dialogs shrink their panel into the space the bars leave, menus and pop-ups placed in script clamp to the same rectangle (`hooks/floatingViewport.ts`), and the toast stack stops above the bottom bar; a docked keyboard
replaces the bottom edge with the WebView's value alone. `npm run check:safe-area-edges` fails on a
raw `env(safe-area-inset-*)` or `--android-*-inset-*` read outside that definition in the app's
stylesheets, scripts and the scripts the native shell injects, and
`e2e/screen-edges.ts` publishes each edge and checks dialogs, toasts, menus, viewers, the composer,
previews and the bottom navigation against it.

## Status bar

The plugin also publishes the system bars' top inset, in density-independent pixels,
as `--android-system-bars-inset-top`. Android System WebView 133 fills the CSS top
inset from the display cutout alone. In landscape the cutout is on a side, so that
inset reads 0. The shared `--fluux-edge-top` uses the larger of the native
and WebView values because both describe the same edge. A hidden status bar reports 0.

The app root, touch menu bounds and full-screen code use the shared inset. Toasts
without a conversation header use it in their fixed top offset. Conversation toasts
follow the already-inset header without adding the inset again. Menus and pop-ups
placed in script, such as the account menu, start below the root's resolved top
padding, so they clear the status bar wherever the root does.

Fluux's background extends under the transparent status bar, and its headers
start below it, so the status bar's icons sit over that background. The generated
activity picks the status bar's icon color once, from the system theme, when it
is created. It handles dark mode changes itself without being recreated, so that
color would stay as it was when the system switches to or from dark mode while
Fluux is open. Fluux's own Light or Dark choice can also differ from the system.

The preparation script copies
`apps/fluux/src-tauri/mobile/android/StatusBarAppearancePlugin.kt` into the
generated app. Whenever the theme Fluux shows changes, `ThemeProvider` sends it
through the `android_status_bar_theme` command; other callers of the theme hook
send nothing. The plugin then draws light icons over the dark theme and dark
icons over the light theme. The image and avatar viewers cover the status bar
with a black backdrop, so the icons stay light while any viewer is open and
return to the theme's icons only once the last one closes. The plugin applies the
last appearance again when an activity resumes, since a recreated activity
starts from the system's choice. The navigation bar keeps the scrim the activity
chose at launch.

The viewers' black backdrops cover the whole window, status bar included. Their
Close and Save buttons start below the same top inset as the app's top padding,
`--fluux-edge-top`,
in portrait and landscape. The image viewer's picture starts below those
buttons, so a tall picture never covers them, and the picture and its filename
end above `--fluux-edge-bottom`, clear of the gesture handle.

## Navigation bar at the side

With three-button navigation, a phone in landscape moves the navigation bar to a side:
the left at 270 degrees, the right at 90. Android System WebView 133 leaves that bar out
of the WebView's left and right insets, so it covered the icon
rail on one side and the Send button and header More actions on the other. The plugin
publishes the bar's side insets, in density-independent pixels, as
`--android-navigation-inset-left` and `--android-navigation-inset-right`.
`index.css` defines `--fluux-edge-left` and `--fluux-edge-right` as the larger of
each and the matching `env()` inset, so a WebView that already counts the bar never adds it
twice, and the display cutout on the other side keeps its own inset. The app's side padding
and the landscape pane rule in `usePaneMode.ts` both read those two values. Touch menus
also use them for their bounds, even while open. In Android landscape, ordinary dialogs
keep their panels inside both edges without moving the scrim or changing vertical
placement. Toasts stay at the reading direction's end, inside the safe width, with the
same vertical anchor. Expanded code keeps its own panel clearance, and the image and
avatar viewers use the insets for their media and controls. The scrims still cover the
whole window. Gesture navigation and portrait report 0 for both native side insets, so
only the WebView's own side insets apply.

## Proxy, generated configuration and limitations

The proxy supports STARTTLS, direct TLS and SRV discovery using Android's active
network DNS servers, read through the Java application context that Tauri's
windowing layer (tao) registers at startup. Android TLS uses bundled Mozilla
public roots (`webpki-roots`) with certificate and XMPP-domain verification;
private CAs installed on the phone are not supported by this version. Root
updates require rebuilding the app.
iOS retains Apple's verifier and desktop retains its system certificate loader.

Cleartext WebSocket access is allowed only to loopback for the in-process
proxy; upstream XMPP still negotiates TLS. The WebView uses the HTTP asset scheme
so this loopback WebSocket is not blocked as mixed content. The generated main
network policy denies other cleartext traffic; Tauri's debug development policy
may additionally permit access to the development server.

Check preparation with `npm run test:android`, and native changes with
`cargo test --locked` and `cargo clippy --locked -- -D warnings` from
`apps/fluux/src-tauri`. A desktop test run does not validate the Android JNI
bridge, APK installation or a live connection on a phone. The app does not keep a
persistent background connection. When its main activity closes, as Back on the
root screen can do, the app ends its process, so the next launch starts it again.
The ordinary build has no enabled push
provider; see [Closed-app push bridge](#closed-app-push-bridge).

While the app is connected, message and actionable-event notifications use the
Tauri notification plugin. Each names `ic_stat_fluux` as its small icon, which the
status bar and the notification header show. Preparation installs this
white-on-transparent vector of the launcher's speech-bubble glyph from
`apps/fluux/src-tauri/mobile/android/ic_stat_fluux.xml`, with a keep rule so
release resource shrinking does not remove it. Without it the plugin falls back to
Android's information icon. Do not set `plugins.notification` in the Tauri
configuration instead: the plugin accepts no configuration there, and the app
fails to start. Fluux also sends the notification text as the
plugin's large body, so Android shows it in the big text style both collapsed
and expanded; Android expands the newest notification. Without it, the plugin
uses an inbox style with no lines, and the expanded notification shows only its
title. With sound disabled, Android 8 and later use a
low-importance channel without vibration. Below Android 8, this path uses the
default notification behavior and cannot guarantee silent system notifications.
The in-app sound preference still applies; see the [notification sound
setting](../README.md#how-do-i-turn-off-notification-sounds).

Tapping a posted message notification opens the chat or room after sign-in,
even if Android has stopped Fluux in the meantime. It does not require the
optional push provider, and does not make the app receive new messages while
its process is stopped. For the cold-start check, sign in with a disposable
remembered account, send a direct message while Fluux is in the background,
then run `adb shell am kill PACKAGE` for the APK under test. Confirm `adb shell
pidof PACKAGE` returns no process and tap the surviving message in the shade.
Fluux must sign in and open the sender's conversation. In debug, also remove
Fluux from Recents before tapping a surviving alert, so the tap creates the
activity instead of reusing its task. Background and stop that new process,
leave its task in Recents, then open Fluux from the launcher. It should open
the conversation list without replaying the tap that created the task.
Also check a first message from a known contact with no previous chat. Record
when the message arrives, when the alert posts, and when `am kill` runs. Stop
Fluux within two seconds of the alert, then start it from the launcher without
tapping the notification. Messages should list the contact. Open that row and
check the cached first message, without another delivery or a server archive
result. Compare with the same timed run on an unchanged build. In a separate
run, verify that tapping the surviving alert opens the same chat.
Use `am kill`, not `am force-stop`, which removes the notification you need
to tap.

Android preparation preserves Tauri's generated `MainActivity` configuration
flags and adds `fontScale` and `assetsPaths` so font size and navigation mode
changes can keep the current page. On configuration changes, `MainActivity`
updates the current WebView's text zoom to the system font scale × 100. Display
density, font weight adjustment and layout direction are not added; Android
can still recreate the activity for those changes, such as a display size change
(`adb shell wm density 480`, then `adb shell wm density reset`).

When Android does recreate `MainActivity`, two patches keep one page and a working
Back button. The vendored `wry` (see `apps/fluux/src-tauri/vendor/wry/FLUUX_PATCH.md`)
destroys the replaced activity's WebView, so only the new page runs and answers
commands; without it the old page stayed alive and hidden. Tauri's `AppPlugin` keeps its
Back callback and WebView on the first activity, so the prepared `MainActivity` registers
its own, enabled only while the WebView can go back: Back goes back in the WebView's
history, and at the first screen the system handles it, which shows Android's predictive
back preview and closes Fluux.

To check a recreation, forward the WebView DevTools socket
(`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`) and read
`http://127.0.0.1:9222/json/list`: it lists one page. To count objects, run
`adb shell am dumpheap -g <pid> /data/local/tmp/h.hprof`, then
`adb shell dumpsys meminfo net.processone.fluux.debug`. After the recreations the
count is two Activities and two WebViews in the runs recorded for this change, not one per
recreation. The retained pair follows from Tauri 2.13.1's code: `PluginManager` loads each plugin once
with the first activity, `Plugin` keeps that activity, and `AppPlugin.load` keeps that
activity's WebView, which wry has destroyed. Treat the count as an observation, since it
depends on the Tauri version and on garbage collection.

If using the raw Tauri CLI after initialization, run
`npm run tauri:android:prepare -w @xmpp/fluux` first. The repository's npm
`init`, `dev` and `build` commands already run this preparation automatically.

## Soft keyboard

The activity is edge to edge, so Android does not resize the window when the
keyboard opens; it reports the keyboard as a window inset. The preparation
script sets `adjustResize` on the main activity and copies
`apps/fluux/src-tauri/mobile/android/KeyboardInsetsPlugin.kt` into the generated
app. That plugin pads the WebView's container by the keyboard inset, reducing
both the layout and visual viewports to the area above the keyboard. The shared
modal viewport hook detects this reduction against the screen height on Android
and switches dialogs to their keyboard scrolling mode, so the whole dialog,
including the Browse rooms list, can be scrolled in portrait and landscape. Re-run
`npm run tauri:android:prepare -w @xmpp/fluux` after editing the plugin.

## Remembered sign-in

With **Remember me** ticked, the Android app keeps the password as the desktop
and iPhone apps do in the system keychain, so it signs in again after Android
ends its process, whether or not the server offers FAST tokens. The preparation
script copies `apps/fluux/src-tauri/mobile/android/CredentialStorePlugin.kt`
into the generated app. It seals the one saved sign-in with an AES-GCM key that
the Android Keystore generates and never exports, and writes the result to
`credentials-v1.bin` in the app's `no_backup` folder, which Android leaves out of
cloud backups and device transfers. Each save replaces the whole record, and is
reported saved only once the plugin reads the new record back. Like the iPhone
keychain item, the file is readable after the phone's first unlock. Logging out
and signing in with Remember me unticked delete the file without decrypting it,
and the plugin confirms it is gone; saves and deletions run one at a time in the
order asked, so a deletion lands after every earlier save and before every later
one. Logout asks for its deletion before it disconnects, so a sign-in made on the
form that opens saves after it. When the plugin reports that a deletion failed,
the sign-in form and the chat view say so for the rest of that launch, or until a
later deletion or save replaces the record. The notice is kept in memory only, so
it is gone once Android ends the app, although the app still leaves the kept
password unused. Clearing Fluux's storage in Android settings is the last resort,
and also deletes all other local Fluux data. Only a read that finds no file, or
one the key cannot open, clears the web app's saved-sign-in flag; any other read
failure keeps it, so the next launch tries again. Startup and the login form use
the saved password only while the Remember me choice saved at the last sign-in is
on, and only for the account and server last entered in the form, not after
logout; the form drops it when either changes. A FAST token, when the server
offers one, stays in WebView storage as on desktop. Re-run
`npm run tauri:android:prepare -w @xmpp/fluux` after editing the plugin.

## Troubleshooting and validation

- **Unsupported class file major version 69:** an older generated Gradle wrapper
  may remain in the checkout. Follow the CLI update and initialization steps in
  [Install the toolchain](#install-the-toolchain) to regenerate it with the pinned
  CLI; do not hand-edit the wrapper or generated build files.
- **SDK not found:** check `ANDROID_HOME` against SDK Manager's location and run
  from a terminal that has loaded the exports.
- **Android Clang not found:** check `NDK_HOME` and that NDK (Side by side) is
  installed; SDK Platform-Tools alone do not supply the native compiler.
- **Licenses not accepted:** complete SDK Manager's prompts or run
  `sdkmanager --licenses` interactively.
- **No device / unauthorized:** unlock the phone, enable USB debugging and
  accept its authorization prompt; confirm again with `adb devices -l`.
- **Wrong CPU / no matching ABI:** match `--target` and the Rust target to the
  device or emulator architecture.
- **TLS rejected:** use a valid public certificate for the XMPP domain. This
  Android proxy version does not use private CAs installed on the phone.

After installation, check launch, login, message send/receive, disconnection and
reconnection. Test both a `wss://` endpoint and a native proxy connection, such
as `tls://xmpp.example.org:5223`, with your own server. Verify certificate failure
handling as well as successful connections. Background delivery is not promised.

Before the CLI migration, an ARM64 debug APK was built on macOS with JDK 21.0.11, NDK 30.0.16248370,
SDK Platform 36 and Build-Tools 36.0.0 on 2026-09-25. APK signature verification
passed; the package declares `com.processone.fluux.android.dev`, minimum API 24
and the `arm64-v8a` ABI. The generated file is
`apps/fluux/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`.
Despite the `universal` filename, this build contains only the requested ARM64 ABI.

That result verifies cross-compilation and packaging for the earlier toolchain,
including compilation of the Android JNI bridge; it does not validate the
current CLI/JDK migration. Installation, JNI execution and a live connection were
later exercised on an emulator (below); a physical phone remains unverified.
Record device results separately when running this guide.

### Emulator smoke record (2026-12-27)

An emulator run is not device proof. It leaves the `android` cells of
[release qualification](PLATFORM_REGRESSIONS.md#release-qualification) unqualified,
since they require a physical phone, but it shows installation, JNI execution and
a live connection through the native proxy.

The run used an Android 16 (API 36) Google APIs arm64 emulator image (build
BE2A.250530.026.F3) with Android System WebView 133.0.6943.137 and Gboard, on an
Apple silicon Mac. The server was a disposable local ejabberd with a self-signed
certificate, message archive, stream management, HTTP upload and FAST, and a
second account sent and received messages from the host. Two binaries were tested:

- the published 0.19.3 release APK, whose signer matches the release policy and
  whose checksum matches `SHA512SUMS`;
- the debug APK built by CI from main at commit `9b7a2b7e`
  (`net.processone.fluux.debug`), since the local machine had no JDK 25.

Both binaries installed, launched and behaved the same except where noted:

| Scenario | Result |
| --- | --- |
| `session` | Failed. Sign-in, a unique message round trip, logout and a second sign-in in the same process worked with one copy of each message. Logout does not close the XMPP stream, so the server holds the session for resumption and contacts see the user online for up to five minutes. |
| `tls` | Partial. STARTTLS through an address other than the XMPP domain verified the certificate against the domain, and an untrusted certificate is refused until reviewed. Review on 0.19.3 requires typing the fingerprint; main accepts a blank field. A direct TLS endpoint presenting a wrong-name certificate was refused without a review offer by each build: 0.19.3 with a pinned account reported Certificate changed, and the debug build with an unpinned account rejected it as an unknown authority. Neither refusal isolates the name check. Expired and public-CA certificates and a direct TLS sign-in were not tried. |
| `resume` | Partial. Returning from the home screen and losing the network while a message arrived delivered it exactly once through stream resumption. Screen lock was not tried. |
| `files` | Partial. Attaching a file through the system picker uploaded bytes matching the fixture, and the contact received the link once. The upload went over cleartext HTTP to `localhost` on the emulator, forwarded to the host server with `adb reverse`; an ordinary HTTPS upload service was not tried. Download, cancelled saves, denied permission, paste and cached media were not tried. |
| `notifications` | Failed. Alerts appear while connected and a tap brings the app forward, but the expanded alert hides the message text, the status bar shows a generic system icon, and a tap opens the conversation list instead of the conversation. On the debug build, sign-in continued after the permission was denied, and the prompt returned after relaunch. Whether a denied permission suppresses alerts was not checked. |
| `shell` | Failed. Pressing Back on the root screen aborts the process (`FORTIFY: pthread_mutex_lock called on a destroyed mutex`), and in landscape the status bar overlaps the header. The composer stays above the keyboard, Back closes the keyboard before navigating, and an external link opens the browser and returns. Once, the keyboard capitalized the typed `tcp://` server address, which then failed to connect; four later attempts did not reproduce it. A [later check](#capitalized-server-address-check-2027-01-01) covers the fix. |
| `secrets` | Passed, with a limitation. With Remember me, reopening after the process is killed restored the session through FAST. Without FAST the sign-in form returns with an empty password. That is the expected fallback: the Android app keeps the password only in WebView session storage for reloads, so nothing persists it after process death. The Remember me option does not tell the user so. After logout, relaunch shows the sign-in form. The [remembered sign-in](#remembered-sign-in) store, added after this run, keeps the password across process death. |

On the debug build, whose console reaches logcat, the SDK logged `platform: desktop`
for every session. The same value sets the XMPP client identity in discovery replies,
the capability node sent with presence and the default device name, so other clients
see the phone as a desktop. The release build does not log this, but shares the code.

The run also confirmed documented behavior. The connection closes about 20 seconds
after the app leaves the foreground and resumes on return, including while the file
picker covers the app. Read conversations keep their Android notifications. "Application
not responding" dialogs for the app and the system appeared while the host was
overloaded; they stopped after force-stopping the app and browser, did not return,
and are not counted as an app result.

### Capitalized server address check (2027-01-01)

This emulator check covers the capitalized `tcp://` failure in the `shell` row
above. It used the same Android image and WebView versions, a disposable local
ejabberd with STARTTLS and a self-signed certificate, and a throwaway account.

Passed on the debug APK built by CI from main at commit `589143216`. An address
typed with `Tcp://` or `TCP://` signed in through the native proxy. After logout
with **Clear local data** unticked, the Server field and the stored address both
read `tcp://`. For `Tcp://`, with and without Remember me, they still did after
the app was force-stopped and relaunched.

In the same setup, the debug APK from main at commit `7ffac0e05`, which predates
the fix, showed a connection error for `Tcp://`, never reached the server and
saved the address as typed. With `tcp://` it reached the server.

The address was entered as key events through ADB, not on the on-screen keyboard.
A capitalized `tls://` address and a physical phone were not tried.

## Closed-app push bridge

The ordinary Android build includes the bridge but has no provider, creates no
remote-alert channel, and keeps closed-app alerts off. It does not depend on
Firebase. Local alerts use the existing notification path. A remote alert uses
the same `ic_stat_fluux` small icon. iOS APNs is a
separate capability. A qualified adapter build must declare the
`com.processone.fluux.push.route` application metadata, install its matching
`AndroidPushProvider` in the frontend before account startup, and implement
native provider ingress in the main app process. Do not add a public receiver
for provider messages or enable the route in the common manifest.

The adapter authenticates and validates its data-only ingress before calling
`AndroidPush.deliver`. Pass an opaque registration generation, a stable opaque
event ID, an expiration within five minutes and an explicit, trusted direct
message classification. Unknown classification, rooms, typing, activity from
this account, and provider-rendered notification payloads must not reach this
path. No sender, conversation, body or decryption material crosses this
boundary. Registration goes through the adapter's account-owned gateway
contract and then the SDK's XEP-0357 enable IQ. Revocation must target the exact
old generation, not all registrations for an installation. The bridge does
not choose a gateway, a provider token API, or a provider unregister command.

Android checks app notification permission, Fluux Do Not Disturb, and the
selected audible/silent channel at delivery. The OS controls channel policy
and DND; the bridge does not request an exemption. Private, non-backup state binds deliveries and tap
receipts to the current account and registration independently of the WebView.
Opt-out, logout and account replacement invalidate native ownership and clear
remote alerts even when no server can be reached. A valid tap opens the normal
Fluux activity. Cold restore and warm foreground use the existing SM/MAM path;
there is no background preview fetch, chat route or second catch-up from the tap.

Use the [Android push release scenarios](PLATFORM_REGRESSIONS.md#android-push-release-scenarios)
before shipping a build with a provider. The Firebase-free build and app-side
fixture do not qualify a delivery route.

## Receive shared content

Re-run `npm run tauri:android:init` after changes to the sharing plugin.
The preparation script registers a dedicated `ACTION_SEND` activity and
prepares localized native messages. It copies a granted `content://` file into
the app's private inbox before opening Fluux, so the original app's temporary
permission can expire safely. Links are stored as text. No storage permission
or network transfer is required to import.

Choose **Share → Fluux** in another app, then select a contact or joined room
and press Send after reviewing the preview. Closing the picker retains the
original; Delete removes it. Failed sends and restarts preserve pending imports.
The picker does not replace conversation drafts. Text edits in the picker are
session-local. Imports are device-local and can be sent with the account chosen
at login; no recipient is assigned by the source application.

The first version accepts one link or one file, up to 20 MiB, with 20 pending
items. It does not register `ACTION_SEND_MULTIPLE`. The server's upload limit
also applies. Test cold and warm starts, an image and a document from real
content providers, logged-out import, cancellation, upload failure and restart
before sending on an emulator or device. A compiled APK alone does not establish
that these provider and lifecycle cases work.
