# Native iOS sidebar release regression

The iOS WKWebView can deliver a compatibility click when a finger lifts after
moving far enough to interrupt a sidebar row’s hold. XCTest drives the Tauri
app with real simulator gestures. The app uses the isolated demo identity and
disposable data.

From the repository root, with the [iOS toolchain](../../../docs/IOS_DEVELOPMENT.md)
(including an iOS Simulator runtime), XcodeGen and Python 3 installed:

```sh
export FLUUX_SIDEBAR_RESULTS=$(mktemp -d)
npm run test:local -- scripts/native-tests/ios-sidebar/Tests/SidebarTests.swift
```

The matrix runs portrait and landscape on iPhone 18 Pro Max with its two-pane
landscape layout. It then runs chat and room on iPhone SE (3rd generation) and
requires slide-over mode **and** a visible backdrop before touching either row.
The default runtime is iOS 27.2; set `SIM_RUNTIME` to use another runtime with
both devices. The matrix stops and deletes the two disposable simulators.

The archive build adds the observer only to the built demo. The observer reads
DOM state and events; it may center a row or add ordinary demo history to make
the list scrollable. It does not dispatch input. The WebView and the test runner
pair with their own loopback relay; the pairing value is not part of the trace.
The two device runs are sequential because the port is fixed.

The regression checks trusted row targeting, touch identity, displacement and
release before judging navigation. It saves each gesture’s sample in
`trace.jsonl` before assertions, including when a build without the fix fails.
It attaches release-state screenshots to `result.xcresult`. No signing or
physical device is involved in this suite.
