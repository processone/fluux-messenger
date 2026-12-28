# Vendored wry 0.58.2

This is the crates.io release of `wry` 0.58.2 with three modifications: the
[tauri-apps/wry#1856](https://github.com/tauri-apps/wry/pull/1856) backport, a
Fluux-only macOS startup termination gate and the
[tauri-apps/wry#2009](https://github.com/tauri-apps/wry/pull/2009) Android backport. The copy is selected through
`[patch.crates-io]` in `apps/fluux/src-tauri/Cargo.toml`.

Release base: `wry-v0.58.2`, upstream commit
`77a538dbd176c31ea3f354ff0c80d1b698862106`. The crate archive's
`.cargo_vcs_info.json` records that commit with `dirty: true`, so compare this
copy with the crates.io archive, not with the tag.
The backport is from #1856 at `a1e9973c44f1e6ccb6a1f17a16ded28be26d3ff1`. It
applied unchanged up to 0.57.3; 0.58.2 rewrote the responder around a
`TaskKeyGuard`, so the backport is re-applied by hand there (see below).

## Why

On macOS, Tauri answers IPC requests (`ipc://`) from tokio worker threads, while
WebKit stops `WKURLSchemeTask`s on the main thread. When the WebContent process is
recycled (typically on wake from sleep, with the app in the background), a worker
can call `didReceiveResponse`/`didFinish` on a task WebKit has just stopped. WebKit
raises an `NSException`; our release profile uses `panic = "abort"`, so the
exception reaching Rust frames aborts the process regardless of
`objc2::exception::catch` ([tauri-apps/wry#1822](https://github.com/tauri-apps/wry/issues/1822)).

## What changed

The backport changes `src/wkwebview/class/url_scheme_handler.rs` and the `dispatch2`
dependency in `Cargo.toml`: a response produced off the main thread is dispatched
to the main queue, where task validation and the full `did*` sequence run as one unit, so
`stopURLSchemeTask:` cannot interleave with them.

Since 0.58.2, `start_task` creates a `TaskKeyGuard` (holding the web view) whose
drop removes the task key. The re-applied backport moves that guard into the
main-thread-bound response context with the task, its UUID and URL, so the
guard drops on the main thread whether the responder runs or is dropped
uncalled on a worker. As in #1856, the responder's early validation on the
calling thread is removed: `response()` validates again on the main thread
before any `did*` call.

The vendored `Cargo.toml` also allows the Rust lints `deprecated`,
`unused_variables`, `unused_unsafe`, and `unexpected_cfgs` for this crate. Cargo
caps diagnostics for registry dependencies, but exposes these upstream warnings
for a local path dependency. These crate-wide allowances keep the Rust sources
at 0.58.2 plus the backport; they also suppress future warnings in those categories
within wry. Fluux's own lint settings are unchanged.

`src/wkwebview/mod.rs` imports `NSObject` only under the cfgs of the two branches
that use it: the `mac-proxy` feature and `debug_assertions` or `devtools`. A
release build without those would otherwise warn about an unused import. Keep
the import's cfg identical to those branches' cfgs when re-applying this change.

## Android: destroy the WebView of a destroyed activity

The backport is from [tauri-apps/wry#2009](https://github.com/tauri-apps/wry/pull/2009),
open upstream and unreviewed when copied. It applied unchanged to 0.58.2 as
the pull request's three commits, `6c242a09160063efdf488e5bb886f1055220a8f3`,
`c84f8085798c7c3c08d17952937a01620552f6bd` and `c360d04ab0356ddebbaaf56fc44821aa805a1327`
(the head); only its `.changes/` changefile is left out.

Android recreates `MainActivity` for any change that its manifest `configChanges` does
not list, such as a display size change. Without the patch, wry built the new activity's
WebView from saved settings and never destroyed the old one, so the old page kept running
and Tauri answered commands only in the newest page. `WryActivity.onDestroy` now removes
the IPC listener, stops loading, removes the `RustWebView` from its parent and destroys it;
`Ipc.kt` ignores messages from a destroyed WebView; and the Rust side clears the stored WebView
reference of a destroyed activity (`src/android/binding.rs`, `src/android/main_pipe.rs`).
`WryActivity` holds its WebView as a nullable field instead of a `lateinit`.

Fluux adds to #2009: pending `eval` callbacks are tagged with their WebView's id (`EVAL_CALLBACKS`
in `src/android/mod.rs`) and dropped by `retire_evals` when the activity destroys its WebView, including
for a recreation, because Chromium never answers an
evaluation posted to a destroyed WebView; `RustWebView` and `RustWebViewClient` also ignore
`loadUrl`, HTML loads, evaluations and the reload-on-commit redirect once destroyed. Keep these
when re-applying the backport.

Drop this modification once the Tauri version in use depends on a wry release that contains
#2009 and its destroyed-WebView evaluation handling, after the Android recreation check: on a debug build on an Android emulator, a display size
change (`adb shell wm density 480`, then `wm density reset`) leaves one page in the WebView
DevTools list, and `plugin:app|version` still answers.

## Manual macOS check

On a macOS build containing this patch, reload while media or custom-protocol
content loads, then repeat across sleep/wake. Confirm that the app survives both
scenarios.

## Startup termination gate

The opt-in `fluux-startup-recovery` feature changes only the macOS
`web_content_process_did_terminate` path in `src/wkwebview/navigation.rs`.
Before invoking Tauri's existing termination handler/default reload, it calls
the optional callback registered through `set_fluux_startup_termination_gate`.
Without registration, standalone Tauri hosts keep their original behavior. During startup the host
can consume the event and count its supported reset in the same single native
retry budget. Once usable, the host returns false and the runtime keeps its
normal behavior. Other Wry consumers and iOS do not enable this feature.

The gate does not replace Wry's navigation delegate or change IPC, navigation,
downloads or custom-protocol dispatch. Page-initiated reloads remain allowed;
they are not intercepted by this patch.

## Moving to a newer wry release

The macOS dependency in `apps/fluux/src-tauri/Cargo.toml` pins `wry` to this
copy's exact version. A Renovate pull request that raises that pin alone fails
to resolve (`wry` does not have the `fluux-startup-recovery` feature) until this
directory moves to the same release. To move it: unpack the new crates.io
archive, leave out the files this directory omits (`.cargo/`,
`.cargo_vcs_info.json`, `.license_template`, `CHANGELOG.md`, `Cargo.lock`,
`Cargo.toml.orig`, `MOBILE.md`, `SECURITY.md`, `renovate.json`), re-apply all three
modifications, the `NSObject` import scoping and the `Cargo.toml` changes above, update the release base here
and the pin, then run the manual macOS check and the Android recreation check above on a debug build. The Linux `webkit2gtk` dependency
there is pinned to the version this copy uses (its GTK crates allow one version
in a build), so move it to the new release's `webkit2gtk` version too.

## Removing it

The #1856 backport becomes unnecessary once the Tauri version in use depends
on a Wry release containing it, as tracked in
[processone/fluux-messenger#1502](https://github.com/processone/fluux-messenger/issues/1502).
That alone is **not** sufficient to remove this directory now.

Remove the startup gate only after Tauri exposes an equivalent termination-hook
integration which preserves the host's retry budget and post-startup behavior.
Migrate the host off the callback registration/feature and retain native regression
proof before removing it. Remove the Android #2009 backport only under the removal condition in
its section above: a wry release with #2009 and the destroyed-WebView evaluation handling, and a
passing Android recreation check. Delete this directory and the `[patch.crates-io]`
entry only after all three modifications have become unnecessary.
