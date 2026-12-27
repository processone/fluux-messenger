# Vendored tauri-plugin-notification 2.8.1

This is the crates.io release of `tauri-plugin-notification` 2.8.1 with one line
of [tauri-apps/plugins-workspace#3728](https://github.com/tauri-apps/plugins-workspace/pull/3728)
applied to its Android plugin. The copy is selected through `[patch.crates-io]`
in `apps/fluux/src-tauri/Cargo.toml`.

Release base: the crates.io archive
`tauri-plugin-notification-2.8.1.crate`, SHA-256
`14a226bfb8189ec4ab2c1936e66330ad06c44d9f6c54a674338208491dee177f` (the checksum
`Cargo.lock` recorded for the registry crate). Its `.cargo_vcs_info.json` names
upstream commit `8c588be430d803019702f401e80b7cd5f1949aea`, path
`plugins/notification`. The backported line comes from #3728, merged as
`4140767e222a299eb1b2a1ac98f529151e37dfc6`.

## Why

On Android, the plugin's `show` command parses the notification but never sets
`Notification.sourceJson`. That field is what the plugin attaches to the tap's
intent, and what it returns as `notification` in the `actionPerformed` event.
Without it, the `actionPerformed` event reaches `onAction` with no `notification`
at all (Android's `JSONObject.put` drops a key given a null value), so the app
cannot read the `extra` it posted (`navType`, `navTarget`, `messageId`,
`accountId`). A tapped message notification brought Fluux forward on whatever
screen it was showing instead of opening the conversation.

## What changed

`android/src/main/java/NotificationPlugin.kt`, in `show`:

```kotlin
notification.sourceJson = invoke.getRawArgs()
```

The raw arguments are the JSON the Rust `notify` command sends, so the tap
returns the notification as it was posted, `extra` included.

No other source differs from the archive. Rust, Swift, permissions and
`api-iife.js` are unchanged, so desktop and iOS builds behave as with the
registry crate. As in `vendor/wry`, the archive's `.cargo_vcs_info.json`,
`Cargo.toml.orig` and `Cargo.lock` are left out. The archive's template tests
are left out too: `android/src/test/java/ExampleUnitTest.kt` and
`android/src/androidTest/java/ExampleInstrumentedTest.kt` check arithmetic and
a package name, `ios/Tests/PluginTests/PluginTests.swift` asserts nothing, and
`ios/Package.swift` declares no test target. `.gitignore` is added; it ignores
what mobile builds write into a plugin's folder.

The rest of #3728 is not backported. It sets `sourceJson` in `batch` too and
changes how scheduled notifications are stored and read back. Fluux posts only
immediate notifications through `notify`, which reaches `show`. Setting
`sourceJson` in `batch` alone would store notification JSON that 2.8.1's
receivers read back with a plain `ObjectMapper`, catching only
`JSONException`.

To compare this copy with the release, download
`https://static.crates.io/crates/tauri-plugin-notification/tauri-plugin-notification-2.8.1.crate`,
check its SHA-256, extract it and run `diff -r` against this folder. The only
differences should be the six left-out files, `.gitignore`, this file and the
line above.

## Not covered

A tap that starts Fluux from a stopped process still opens it without
navigating. The plugin reads the launch intent and triggers `actionPerformed`
while it loads, before the app has registered its listener, and Tauri plugin
events are not kept for listeners that register later. #3728 does not change
this.

## Removal

Remove this folder and its `[patch.crates-io]` entry once a crates.io release of
`tauri-plugin-notification` includes #3728: its `NotificationPlugin.kt` sets
`sourceJson` in `show`. Replace the exact `=2.8.1` requirement in `[dependencies]`
with that release's range, then run `cargo update -p tauri-plugin-notification`
so `Cargo.lock` records the registry source and checksum again. Then, on an Android
emulator or phone, put Fluux in the background on the conversation list, receive
a one-to-one message and tap its notification: the conversation must open.
