# iPad and iPhone Duo simulator checks

Build the demo with `npm run tauri:ios:demo` using the
[iOS development guide](../IOS_DEVELOPMENT.md). Use a disposable simulator
and disconnect its hardware keyboard so the software keyboard appears.

## FLM-177 environment and method

On the iPad, rotate between portrait and landscape with a conversation open.
On the Duo, test the cover and inner screens. Include a half-open posture when
the simulator supports it. Rotating the device alone does not
exercise the hinge. Use the iOS 27.1 SDK for hinge reporting.

1. Type a draft and wait for the keyboard and text to appear.
2. Change the posture or orientation without restarting the app.
3. Check that the draft survives and the composer stays reachable. When the
   keyboard leaves the page above the fold, expect the composer above it too.
4. Repeat while reading older messages. Check that the visible message stays
   in view and that returning to the latest message still works.

Run `npm run test:ios-hinge` for the geometry checks. Report the simulator,
runtime and postures actually exercised. Record physical-device checks separately.
