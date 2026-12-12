#!/bin/bash
set -euo pipefail

if [[ $# -lt 4 ]]; then
  echo "Usage: $0 /path/to/Fluux.app /path/to/pairing /path/to/new-results two|slide [xcodebuild test options]" >&2
  exit 2
fi
app=$(cd "$1" && pwd)
pairing="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
mkdir "$3"
out=$(cd "$3" && pwd)
layout=$4
shift 4
cd "$(dirname "$0")"
[[ $(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Info.plist") == net.processone.fluux.demo ]]
cp -R App Tests project.yml "$out"

sim='' relay='' sim_stop='' relay_stop=''
register_stop() {
  if command -v infinitary-stops-axi >/dev/null; then
    infinitary-stops-axi add --label "$1" "$2" | sed -n 's/^added: //p'
  fi
}
cleanup() {
  local status=$?
  if [[ -n "$sim" ]]; then
    xcrun simctl shutdown "$sim" >/dev/null 2>&1 || true
    if xcrun simctl delete "$sim"; then
      [[ -z "$sim_stop" ]] || infinitary-stops-axi drop "$sim_stop" || true
    else
      status=1
    fi
  fi
  if [[ -n "$relay" ]]; then
    kill "$relay" 2>/dev/null || true
    wait "$relay" 2>/dev/null || true
    [[ -z "$relay_stop" ]] || infinitary-stops-axi drop "$relay_stop" || true
  fi
  rm -f "$out/Tests/RelayConfig.swift"
  trap - EXIT
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
python3 relay.py "$out/trace.jsonl" "$pairing" "$out/Tests/RelayConfig.swift" "$layout" >"$out/relay.log" 2>&1 &
relay=$!
relay_stop=$(register_stop 'Sidebar test loopback relay' "kill $relay 2>/dev/null || true")
for attempt in {1..20}; do
  if [[ -s "$out/Tests/RelayConfig.swift" ]] && kill -0 "$relay" 2>/dev/null; then break; fi
  if ! kill -0 "$relay" 2>/dev/null || [[ "$attempt" == 20 ]]; then
    cat "$out/relay.log" >&2
    echo 'Could not start the sidebar trace relay.' >&2
    exit 1
  fi
  sleep 0.1
done
sim=$(xcrun simctl create 'Fluux sidebar regression' "${SIM_DEVICE:-com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro-Max}" "${SIM_RUNTIME:-com.apple.CoreSimulator.SimRuntime.iOS-27-2}")
sim_stop=$(register_stop 'Disposable sidebar simulator' "xcrun simctl shutdown $sim >/dev/null 2>&1 || true; xcrun simctl delete $sim")
xcrun simctl boot "$sim"
xcrun simctl bootstatus "$sim" -b
xcrun simctl install "$sim" "$app"
xcodegen generate --spec "$out/project.yml"
xcodebuild -project "$out/SidebarShellProbe.xcodeproj" -scheme SidebarShellProbe \
  -destination "platform=iOS Simulator,id=$sim" -derivedDataPath "$out/Build" \
  -jobs 4 -parallel-testing-enabled NO -collect-test-diagnostics never \
  -resultBundlePath "$out/result.xcresult" CODE_SIGNING_ALLOWED=NO "$@" test
