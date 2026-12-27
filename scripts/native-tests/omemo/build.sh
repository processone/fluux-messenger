#!/bin/bash
# Bundle a private copy of the real frontend with a DOM driver for the macOS lab.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
crate=apps/fluux/src-tauri
out="$crate/target/omemo-ui"
features=production-tls,startup-recovery-lab,tauri/custom-protocol
if [[ ${1:-} == rotation ]]; then
  out="$crate/target/omemo-rotation-ui"
  features="$features,omemo-rotation-lab"
fi
mkdir -p "$out"
assets=$(mktemp -d "$PWD/$out/assets.XXXXXXXX")
trap 'rm -rf "$assets"' EXIT
if [[ ${1:-} == rotation ]]; then
  (cd apps/fluux && ROTATION_ASSETS="$assets" VITE_OMEMO_LEGACY_ROTATION=true node --input-type=module <<'JS'
import { build } from 'vite'
await build({ plugins: [{
  name: 'disposable-rotation-clock',
  enforce: 'pre',
  transform(code, id) {
    // Pause only deferred retries, before the SDK starts its decryption timeout.
    if (id.endsWith('/e2ee/deferredDecrypt.ts')) {
      const entry = '): Promise<RetryOutcome> {'
      if (code.split(entry).length !== 2) throw new Error('Missing deferred decrypt entry')
      return code.replace(entry, entry + ' await window.__mixedArchive?.before?.(diagnosticMessage);')
    }
    if (!id.endsWith('/e2ee/registerOmemo.ts')) return
    const marker = 'legacyRotation:'
    if (!code.includes(marker)) throw new Error('Missing rotation constructor')
    const registration = 'await manager.register(plugin)'
    if (!code.includes(registration)) throw new Error('Missing OMEMO registration')
    // Only the isolated build can stop between two archive decryptions.
    // The driver reads IndexedDB through the SDK and never writes cache rows.
    return code.replace(registration, `
      if (window.__mixedArchive) {
        const { getMessages } = await import('@fluux/sdk/cache')
        window.__mixedArchive.read = () => getMessages('chat', 'legacy@localhost')
        window.__mixedArchive.replay = () => client.messages.queryMAM({ with: 'legacy@localhost', before: '' })
      }
      ${registration}
    `).replace(marker, `now: () => Date.now() + (Number(localStorage.getItem('lab-rotation-days') || 0) * 86400000), ${marker}`)
  },
}], build: { outDir: process.env.ROTATION_ASSETS } })
JS
  )
else
  cp -R apps/fluux/dist/. "$assets/"
fi
token=$(openssl rand -hex 24)
sed "s/__RUN_TOKEN__/$token/g" scripts/native-tests/omemo/settings.js > "$assets/omemo-ui.js"
sed -i '' 's|<head>|<head><script src="./omemo-ui.js"></script>|' "$assets/index.html"
export TAURI_CONFIG=$(node -e '
  const config = require("./scripts/lab/startup-recovery/lab.conf.json")
  config.build.frontendDist = require("node:path").resolve(process.argv[1])
  console.log(JSON.stringify(config))
' "$assets")
CARGO_PROFILE_DEV_DEBUG=0 cargo build --locked --manifest-path "$crate/Cargo.toml" \
  --bin fluux --features "$features"
if [[ ${1:-} == rotation ]]; then
  app="$out/Fluux Rotation Lab.app"
  mkdir -p "$app/Contents/MacOS"
  cp "$crate/target/debug/fluux" "$app/Contents/MacOS/Fluux Startup Lab"
  cp scripts/lab/startup-recovery/Info.plist "$app/Contents/"
  codesign --force --sign - "$app"
  codesign --verify --strict "$app"
  xcrun swiftc scripts/native-tests/macos-keychain/Fixture.swift -o "$out/fixture"
else
  cp "$crate/target/debug/fluux" "$out/fluux"
fi
printf '%s' "$token" > "$out/token"
