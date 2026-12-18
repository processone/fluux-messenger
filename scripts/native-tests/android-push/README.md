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
   fixture build's sign-in screen; expect true, then false. Before pressing Home
   or resuming Fluux a second time, confirm `MainActivity` is the top resumed
   activity and send a fresh delivery. It must return false on this first
   foreground transition. Press Home and verify a new delivery and a warm tap.
   For ordinary process death use `am kill` after backgrounding, not `am force-stop`.
4. Check the `sound` step with `--ez sound true` and false, the corresponding
   OS channels and system DND. Press Home and keep Fluux backgrounded throughout
   the quiet-mode comparison. Set `quiet --ez quiet true`, deliver a fresh
   event, and verify false and no new tray row. Set `quiet --ez quiet false`,
   deliver a different fresh event, and verify true and a new tray row. Rotate
   with `arm --es generation second-registration`;
   sending the same, still-unexpired event ID under that generation must return
   false. Disconnect the emulator network, post a fresh event for the new
   generation, and verify the tray row before running `logout`. The alert must
   be gone and another event for the retired generation rejected.
   Run `prepare --es account sam@chat.example.test`; it must not inherit the
   old preference, registration or pending tap.

## Connected return control

Run this separately from the sign-in-screen tap and before uninstalling the
fixture APK. Add the frontend overlay only for this run: copy `frontend.ts.in`
to `apps/fluux/src/androidPushFixture.ts`, import `./androidPushFixture` from
`apps/fluux/src/main.tsx` before the app mounts, and rebuild the fixture APK.
The adapter installs the matching `fixture` route but never registers a
provider endpoint. Keep this import and both overlays out of ordinary builds.

Use a disposable XMPP server that advertises XEP-0357 and enables XEP-0198
and MAM, two mutual contacts, and an existing conversation on the emulator.
Sign in first, then prepare, opt in and arm the fixture for the signed-in
recipient (`--es account JID` on each fixture command). Do not invoke the
fixture's `consume` step during this run; the app must acknowledge the tap.

1. Press Home, interrupt the recipient's transport without logging out, and
   send a uniquely identifiable direct message from the other account. Keep
   the server-side stream resumable. Post a fresh fixture alert, restore
   reachability, and tap the tray row before another foreground return.
2. Save the recipient's sanitized transport trace from background through
   return (XMPP Console/SDK logs and server-side stanza log). Require one
   successful SM resume, no chat opened by the tap, and one recovered copy of
   the message. Keep the WebView log line `[AndroidPush] Notification tap
   acknowledged` from the same return; this only follows a successful native
   consume. Inspect before opening the conversation: no additional
   message-specific or preview IQ may be attributable to the tap.
3. Repeat with a different message and a server-side stream no longer
   resumable. Require a fresh session with ordinary MAM catch-up and one
   recovered copy and one tap acknowledgment. Compare with the same
   interrupted return via the launcher instead of a tray tap; require no tap
   acknowledgment in that control. Normal MAM paging is not an extra preview fetch.
   If recovery completes before the tap, it is not evidence for this case.
4. Uninstall the fixture APK and remove its debug overlays and bootstrap import. Keep the
   tray/launch and XMPP observations together; neither delayed traffic nor the
   app-side registration harness proves this return by itself.

Report device/OS observations separately from build output. The fixture
itself exercises native policy and launch, not provider authentication,
gateway filtering or physical-phone behavior.
