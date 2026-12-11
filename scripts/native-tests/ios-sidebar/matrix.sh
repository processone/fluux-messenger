#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."

for tool in xcrun xcodebuild xcodegen python3 rustup pod; do
  command -v "$tool" >/dev/null || { echo "Missing iOS sidebar prerequisite: $tool" >&2; exit 1; }
done
case $(uname -m) in
  arm64) target=aarch64-apple-ios-sim ;;
  x86_64) target=x86_64-apple-ios ;;
  *) echo 'Unsupported iOS Simulator architecture' >&2; exit 1 ;;
esac
rustup target list --installed | grep -Fx "$target" >/dev/null || { echo "Install Rust target $target" >&2; exit 1; }
xcodebuild -version >/dev/null
runtime=${SIM_RUNTIME:-com.apple.CoreSimulator.SimRuntime.iOS-27-2}
wide=com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro-Max
narrow=com.apple.CoreSimulator.SimDeviceType.iPhone-SE-3rd-generation
xcrun simctl list runtimes -j | python3 -c '
import json, sys
runtimes = json.load(sys.stdin)["runtimes"]
runtime, *devices = sys.argv[1:]
for entry in runtimes:
    if entry["identifier"] == runtime and entry["isAvailable"]:
        supported = {device["identifier"] for device in entry["supportedDeviceTypes"]}
        if set(devices) <= supported:
            sys.exit(0)
sys.exit("The iOS sidebar matrix needs an available runtime supporting both simulator devices")
' "$runtime" "$wide" "$narrow"
if [[ ${1:-} == --check ]]; then exit 0; fi

: "${FLUUX_SIDEBAR_RESULTS:?Set an absolute results directory outside the checkout}"
[[ "$FLUUX_SIDEBAR_RESULTS" == /* && -d "$FLUUX_SIDEBAR_RESULTS" ]]
root=$(pwd -P)
destination=$(cd "$FLUUX_SIDEBAR_RESULTS" && pwd -P)
case "$destination/" in
  "$root/"*) echo 'Keep native sidebar results outside the checkout' >&2; exit 1 ;;
esac
out=$(mktemp -d "$destination/sidebar.XXXXXXXX")
echo "iOS sidebar results: $out"
pairing=$out/pairing
trap 'rm -f "$pairing"' EXIT
runner=scripts/native-tests/ios-sidebar
node "$runner/build.mjs" "$pairing"
app="$PWD/apps/fluux/src-tauri/gen/apple/build/fluux_iOS.xcarchive/Products/Applications/Fluux iOS Demo.app"
status=0
SIM_DEVICE=$wide "$runner/run.sh" "$app" "$pairing" "$out/standard" two || status=$?
SIM_DEVICE=$narrow "$runner/run.sh" "$app" "$pairing" "$out/overlay" slide \
  -only-testing:SidebarUITests/SidebarTests/testLandscapeChat \
  -only-testing:SidebarUITests/SidebarTests/testLandscapeRoom || status=$?
exit "$status"
