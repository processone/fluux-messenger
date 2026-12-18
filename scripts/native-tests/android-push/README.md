# Android push native fixture

Use a disposable emulator and debug signing home only. Build and retain the
ordinary Firebase-free debug APK first. For the fixture build only, copy this
folder's manifest into `apps/fluux/src-tauri/gen/android/app/src/debug/AndroidManifest.xml`
and `PushFixture.kt` into that source set's `java/com/processone/fluux/push/`
folder. Rebuild with `npm run tauri:android:build -- --debug --target aarch64`.
Remove the overlay afterward. Never add it to Android preparation or release
packaging. The debug receiver is restricted to callers with the system DUMP
permission, including the emulator's ADB shell.

Select the disposable emulator explicitly for every ADB command. Install the
fixture APK and grant `android.permission.POST_NOTIFICATIONS` on API 33 or
later. For each step call `adb -s SERIAL shell am broadcast -n
PACKAGE/com.processone.fluux.push.PushFixture --es step STEP` (one line), using
that APK's application ID for `PACKAGE`. These steps have no network effects.

1. Run `prepare`, then `deliver --es event before-opt-in`; expect false. Run
   `opt-in`, then `arm`; expect true. With no foreground activity, send
   `deliver --es event inbox-1` twice; expect true, then false. Check that the
   tray has only Fluux and generic wording, without any account data.
2. Compare `deliver --es event room-1 --ez direct false`, `deliver --es event
   old-1 --es generation retired`, and `deliver --es event expired-1 --el ttl
   -1`; all must return false. Revoke the OS permission and check a fresh event
   also returns false. Restore permission, then send `deliver --es event cold-1`
   while Fluux is not open and verify a fresh tray alert before tapping.
3. Tap in the system tray; Fluux opens normally. Run `consume` twice from the
   fixture build's sign-in screen; expect true, then false. On the existing
   Fluux activity, another delivery returns false. Press Home and verify a
   new delivery and a warm tap. For ordinary process death use `am kill` after
   backgrounding, not `am force-stop`.
4. Check the `sound` step with `--ez sound true` and false, the corresponding
   OS channels and system DND. Verify that `quiet --ez quiet true` suppresses a
   fresh event, then clear quiet mode. Background Fluux, send another event and
   verify its tray alert. Rotate with `arm --es generation second-registration`;
   sending the same, still-unexpired event ID under that generation must return
   false. Disconnect the emulator network, post a fresh event for the new
   generation, and verify the tray row before running `logout`. The alert must
   be gone and another event for the retired generation rejected.
   Run `prepare --es account sam@chat.example.test`; it must not inherit the
   old preference, registration or pending tap. Uninstall the fixture APK.

Report device/OS observations separately from build output. This fixture
exercises the native policy and launch path, not provider authentication,
registration, gateway filtering, XMPP recovery or physical-phone behavior.
