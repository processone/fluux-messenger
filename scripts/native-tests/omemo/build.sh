#!/bin/bash
# Bundle a private copy of the real frontend with a DOM driver for the macOS lab.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
crate=apps/fluux/src-tauri
out="$crate/target/omemo-ui"
mkdir -p "$out"
assets=$(mktemp -d "$out/assets.XXXXXXXX")
trap 'rm -rf "$assets"' EXIT
cp -R apps/fluux/dist/. "$assets/"
token=$(openssl rand -hex 24)
sed "s/__RUN_TOKEN__/$token/g" scripts/native-tests/omemo/settings.js > "$assets/omemo-ui.js"
sed -i '' 's|<head>|<head><script src="./omemo-ui.js"></script>|' "$assets/index.html"
export TAURI_CONFIG=$(node -e '
  const config = require("./scripts/lab/startup-recovery/lab.conf.json")
  config.build.frontendDist = require("node:path").resolve(process.argv[1])
  console.log(JSON.stringify(config))
' "$assets")
CARGO_PROFILE_DEV_DEBUG=0 cargo build --locked --manifest-path "$crate/Cargo.toml" \
  --bin fluux --features production-tls,startup-recovery-lab,tauri/custom-protocol
cp "$crate/target/debug/fluux" "$out/fluux"
printf '%s' "$token" > "$out/token"
