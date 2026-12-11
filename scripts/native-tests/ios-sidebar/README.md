# Native iOS sidebar release regression

The iOS WKWebView can deliver a compatibility click when a finger lifts after
moving far enough to interrupt a sidebar row’s hold. This test drives the
Tauri iOS app with XCTest coordinates, not script-dispatched touches. It runs
against the app’s demo identity and uses only disposable demo data.

From the repository root, with the [iOS toolchain](../../../docs/IOS_DEVELOPMENT.md)
(including an iOS Simulator runtime), XcodeGen and Python 3 installed:

```sh
npm run build:sdk
npm run build --workspace=@fluux/omemo
CI=1 CODE_SIGNING_ALLOWED=NO node scripts/native-tests/ios-sidebar/build.mjs
app="$PWD/apps/fluux/src-tauri/gen/apple/build/fluux_iOS.xcarchive/Products/Applications/Fluux iOS Demo.app"
results=$(mktemp -d)
scripts/native-tests/ios-sidebar/run.sh "$app" "$results/standard"
SIM_DEVICE=com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation \
  scripts/native-tests/ios-sidebar/run.sh "$app" "$results/overlay" \
  -only-testing:SidebarUITests/SidebarTests/testLandscapeChat \
  -only-testing:SidebarUITests/SidebarTests/testLandscapeRoom
```

The default simulator is an iPhone 18 Pro Max on iOS 27.2. Set `SIM_RUNTIME`
if needed. The narrow landscape run uses the slide-over layout instead of
assuming the wider phone’s two-pane list is an overlay. Keep the two runs
sequential: they use the same local-only trace port.

`build.mjs` adds the observer only to the built demo, not to the app’s HTML
entries or ordinary build. The observer reads DOM state and events; it may
center a row or add ordinary demo history to make the list scrollable. All
touches and release events come from XCTest. The regression checks trusted
row targeting, identity, displacement and release before judging whether it
navigated. It saves the sample before assertions in `trace.jsonl`, including
when the same suite rejects a build without the fix. Screenshots of the
release state are attachments in `result.xcresult`. Keep output outside the
working copy. No signing or physical device is involved in this suite.
