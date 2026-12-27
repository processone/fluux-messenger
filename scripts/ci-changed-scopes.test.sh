#!/usr/bin/env bash
#
# Table-driven test for scripts/ci-changed-scopes.sh.
#
# This runs as the first step of the CI `changes` job: the gatekeeper validates
# itself before it decides which jobs to skip. It takes well under a second.
#
# Usage: scripts/ci-changed-scopes.test.sh
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLASSIFY="$ROOT/scripts/ci-changed-scopes.sh"

failures=0

# Flags passed to the classifier. expect_branch sets them for the task branch
# check; expect (the batch and ci.yml mode) leaves them empty.
CLASSIFY_ARGS=()

# expect <description> <expected js> <expected rust> <expected desktop_updates> <path>...
expect() {
    local desc="$1" want_js="$2" want_rust="$3" want_updates="$4"
    shift 4

    local input=""
    local p
    for p in "$@"; do input+="$p"$'\n'; done

    local got want
    # scripts/inspector/ci-scope.test.mjs exercises the inspector output separately.
    got="$(printf '%s' "$input" | bash "$CLASSIFY" ${CLASSIFY_ARGS[@]+"${CLASSIFY_ARGS[@]}"} | grep -E '^(js|rust|desktop_updates)=')"
    want="js=$want_js"$'\n'"rust=$want_rust"$'\n'"desktop_updates=$want_updates"

    if [ "$got" = "$want" ]; then
        echo "  ok   $desc"
    else
        echo "  FAIL $desc"
        if [ "$#" -le 10 ]; then echo "         paths:    $*"; fi
        echo "         expected: ${want//$'\n'/, }"
        echo "         got:      ${got//$'\n'/, }"
        failures=$((failures + 1))
    fi
}

echo "ci-changed-scopes:"

# --- Rule 2: docs and metadata affect nothing ---------------------------------
expect "root README"                 false false false README.md
expect "nested doc"                  false false false docs/superpowers/plans/2026-07-28-ci-selective-tests.md
expect "agent instructions"          false false false .claude/CLAUDE.md
expect "renovate config"             false false false renovate.json
expect "project metadata"            false false false fluux-messenger.doap
expect "marketing assets"            false false false assets/readme/fluux-logo.svg
expect "several docs at once"        false false false README.md AGENTS.md docs/RELEASE.md

# --- Rule 3: Rust and desktop packaging ---------------------------------------
expect "tauri source"                false true false apps/fluux/src-tauri/src/ios/notification_previews.rs
expect "tauri generated schema"      false true false apps/fluux/src-tauri/gen/schemas/capabilities.json
expect "cargo lockfile"              false true true  apps/fluux/src-tauri/Cargo.lock
expect "debian desktop entry"        false true true  packaging/debian/fluux-messenger.desktop
expect "linux packaging check"       false true false scripts/check-linux-packaging.sh

# --- Rule 4: TypeScript -------------------------------------------------------
expect "sdk source"                  true  false false packages/fluux-sdk/src/core/XMPPClient.ts
expect "SDK timeout build input"     true  true false packages/fluux-sdk/src/core/modules/connectionTimeouts.ts
expect "openpgp package source"        true  false false packages/openpgp-plugin/src/backupPassphrase.ts
expect "openpgp fixtures feed rust"    true  true false packages/openpgp-plugin/src/fixtures/sequoia_meta.json
expect "app source"                  true  false false apps/fluux/src/components/conversation/MessageBubble.tsx
expect "workspace tsconfig"          true  false true  apps/fluux/tsconfig.json
expect "playwright e2e config"       true  false false e2e/playwright.e2e.config.ts
expect "scroll reading suite"        true  false false e2e/scroll-reading.ts
expect "history loading suite"       true  false false e2e/history-loading.ts
expect "shared e2e harness"          true  false false e2e/harness/demoBoot.ts
expect "demo video recorder"         true  false false e2e/video/record.ts
expect "e2e bundle build"            true  false false scripts/build-e2e.mjs

# --- Rule ordering ------------------------------------------------------------
# src-tauri/* must be matched before apps/fluux/*, or a Tauri change would be
# classified as `js` and the Rust jobs would be skipped on a Rust-only PR.
expect "tauri source is not js"      false true false apps/fluux/src-tauri/src/ios/notification_previews.rs
expect "tauri + app source"          true  true false apps/fluux/src-tauri/src/ios/notification_previews.rs apps/fluux/src/components/conversation/MessageBubble.tsx
# Docs are matched before source, so a README inside src-tauri stays docs.
expect "readme inside src-tauri"     false false false apps/fluux/src-tauri/README.md

# --- Rule 1: shared foundations -----------------------------------------------
expect "root manifest"               true  true true  package.json
expect "lockfile"                    true  true true  package-lock.json
expect "root tsconfig"               true  true true  tsconfig.base.json
expect "the CI workflow itself"      true  true true  .github/workflows/ci.yml

# --- Desktop update contracts -------------------------------------------------
expect "release notes"               false false true  RELEASE_NOTES.md
expect "changelog entry only"        true  false false apps/fluux/src/data/changelog.ts
expect "release script"              true  true  true  scripts/recover-retained-stable.mjs
expect "release identity"            true  false true  apps/fluux/desktop-release.json
expect "release workflow action"     true  true  true  .github/actions/build-android-release/action.yml
expect "updater native code"         false true  true  apps/fluux/src-tauri/src/update_channels.rs
expect "updater native config"       false true  true  apps/fluux/src-tauri/tauri.conf.json
expect "release TLS trust fixture"   false true  true  apps/fluux/src-tauri/nse-openpgp/tests/fixtures/ca.pem
expect "release TLS cert fixture"    false true  true  apps/fluux/src-tauri/nse-openpgp/tests/fixtures/server.pem
expect "release TLS key fixture"     false true  true  apps/fluux/src-tauri/nse-openpgp/tests/fixtures/server.key
expect "packaging fixture image"     false true  true  apps/fluux/src-tauri/icons/icon.png
expect "Windows signer"              false true  true  apps/fluux/src-tauri/sign-windows.ps1
expect "updater app entrypoint"      true  false true  apps/fluux/src/App.tsx
expect "updater UI"                  true  false true  apps/fluux/src/components/UpdateModal.tsx
expect "updater settings"            true  false true  apps/fluux/src/components/settings-components/UpdatesSettings.tsx
expect "updater store"               true  false true  apps/fluux/src/stores/desktopUpdateStore.ts
expect "updater tracker"             true  false true  apps/fluux/src/hooks/downloadProgressTracker.ts
expect "updater browser test"        true  false true  e2e/desktop-updates.ts
expect "workspace manifest"          true  false true  apps/fluux/package.json
expect "updater after full scopes"   true  true  true  packages/fluux-sdk/src/core/modules/connectionTimeouts.ts apps/fluux/src-tauri/src/update_channels.rs
expect "unknown after full scopes"   true  true  true  packages/fluux-sdk/src/core/modules/connectionTimeouts.ts services/gateway/main.go

# --- Rule 5: fail-safe catch-all ----------------------------------------------
# select-icon-variant.mjs is a pre* hook on every build script.
expect "unlisted build script"       true  true true  scripts/select-icon-variant.mjs
expect "brand new top-level dir"     true  true true  services/gateway/main.go
expect "one unknown among docs"      true  true true  README.md scripts/prepare-release.js

# --- Degenerate input ---------------------------------------------------------
expect "empty input"                 true  true  true

docs_at_limit=()
for ((i = 1; i < 3000; i++)); do docs_at_limit+=("docs/example-$i.md"); done
expect "complete docs list"          false false false "${docs_at_limit[@]}"
expect "possibly truncated list"     true  true  true  "${docs_at_limit[@]}" docs/example-3000.md

# --- Task branch check: iPhone, Swift and push test scripts --------------------
# Only the task branch check passes --branch-check. The batch full suite (ci.yml)
# runs the same paths in default mode and must keep the full scopes.
expect_branch() {
    CLASSIFY_ARGS=(--branch-check)
    expect "$@"
    CLASSIFY_ARGS=()
}

expect_branch "iPhone test script"         false false false scripts/ios-privacy-cover.test.mjs
expect_branch "iPhone test scripts together" false false false scripts/ios-notifications.test.mjs scripts/ios-hinge-layout.test.mjs
expect_branch "top-level Swift test"       false false false scripts/native-tests/PrivacyCoverTests.swift
expect_branch "iPhone Swift fixture with rust"  false true  false scripts/native-tests/PreviewLedgerTests.swift apps/fluux/src-tauri/src/ios/notification_previews.rs
expect_branch "APNs push test script"      false false false scripts/apns-test.mjs
expect_branch "iPhone-only branch"         false false false scripts/ios-share-schemes.test.mjs scripts/native-tests/IOSQuickWinsTests.swift scripts/apns-test.mjs
expect_branch "iPhone tests with Rust"     false true  false scripts/ios-hinge-layout.test.mjs apps/fluux/src-tauri/src/ios/notification_previews.rs
expect_branch "iPhone tests with app"      true  false false scripts/ios-hinge-layout.test.mjs apps/fluux/src/components/conversation/MessageBubble.tsx
expect_branch "iPhone tests with docs"     false false false scripts/ios-hinge-layout.test.mjs docs/IOS_DEVELOPMENT.md

# Unknown or deeper files keep the fail-safe even with the flag.
expect_branch "iOS script that is not a test" true true true scripts/ios-helper.mjs
expect_branch "Swift helper in a subfolder"   true true true scripts/native-tests/ios-share/Sender.swift
expect_branch "Swift under desktop updates"   true true true scripts/native-tests/desktop-updates/mac-ui/ProofDriver.swift
expect_branch "iOS test in a subfolder"       true true true scripts/ios-folder/check.test.mjs
expect_branch "native-tests module"           true true true scripts/native-tests/NotificationSwiftModules.mjs
expect_branch "macOS Objective-C fixture"     true true true scripts/native-tests/MacCommunicationTests.m
expect_branch "macOS Objective-C loader"      true true true scripts/native-tests/MacWidgetLoaderLink.m
expect_branch "macOS widgets Swift fixture"   true true true scripts/native-tests/MacWidgetsTests.swift
expect_branch "macOS share Swift fixture"     true true true scripts/native-tests/SharedURLTests.swift
expect_branch "new iPhone fixture not listed" true true true scripts/native-tests/NotNamedYetTests.swift
expect_branch "APNs script sibling"           true true true scripts/apns-test.mjs.bak
expect_branch "unknown with iPhone test"      true true true scripts/ios-hinge-layout.test.mjs services/gateway/main.go
expect_branch "empty input"                   true true true

# The batch full suite (ci.yml) classifies the same paths without the flag.
expect "batch: iPhone test script"           true  true  true  scripts/ios-privacy-cover.test.mjs
expect "batch: Swift test file"              true  true  true  scripts/native-tests/PrivacyCoverTests.swift
expect "batch: APNs push test script"        true  true  true  scripts/apns-test.mjs
expect "batch: iPhone-only branch"           true  true  true  scripts/ios-share-schemes.test.mjs scripts/native-tests/IOSQuickWinsTests.swift scripts/apns-test.mjs

echo ""
if [ "$failures" -ne 0 ]; then
    echo "$failures case(s) failed."
    exit 1
fi
echo "All cases passed."
