#!/usr/bin/env bash
#
# Classify a set of changed paths into the CI scopes they can affect.
#
# Reads one path per line on stdin and writes GITHUB_OUTPUT assignments:
#
#   js=true|false     -> run SDK/checks, app tests, and browser invariants
#   rust=true|false   -> run the Rust and Rust (Windows) jobs
#   inspector=true|false -> run the disposable inspector proof for named reader changes
#   desktop_updates=true|false -> run the desktop update contracts in the branch check
#
# The inspector probe is selected only by scripts/inspector/ paths, independently
# of broad JS/Rust fallbacks, so unrelated changes do not run its live timing checks.
#
# Usage:
#   printf 'README.md\n' | scripts/ci-changed-scopes.sh
#   git diff --name-only main... | scripts/ci-changed-scopes.sh
#   git diff --name-only main... | scripts/ci-changed-scopes.sh --branch-check
#
# Two properties this file must keep:
#
#   1. Fail-safe. A path that matches no explicit rule enables both product
#      scopes and the branch's desktop update contracts.
#
#   2. Product rule order is load-bearing. The first matching rule wins:
#      apps/fluux/src-tauri/* must precede apps/fluux/* or Tauri source would
#      select JS instead of Rust.
#
# --branch-check is passed only by the task branch check (branch-check.yml).
# It lets iPhone test scripts, flat Swift and Objective-C test files and the
# APNs push test script select no product scope, because no branch job reads
# them; those tests run in the batch full suite. Without the flag, and in
# ci.yml on batch pull requests, those paths keep the fail-safe.
#
# No git, no network — a pure stdin -> stdout function, so it is testable
# locally and by scripts/ci-changed-scopes.test.sh.
#
set -euo pipefail

branch_check=false
case "${1:-}" in
    --branch-check) branch_check=true ;;
    "") ;;
    *) echo "usage: ci-changed-scopes.sh [--branch-check] < changed-paths" >&2; exit 2 ;;
esac

# True for a file no branch job reads: an iPhone test script under scripts/,
# a flat Swift or Objective-C test file under scripts/native-tests/, or the
# APNs push script. Files one folder deeper are fixtures and helpers that other
# suites read, so they keep the fail-safe.
native_only_path() {
    local name
    case "$1" in
        scripts/native-tests/*.swift | scripts/native-tests/*.m) name="${1#scripts/native-tests/}" ;;
        scripts/ios-*.test.mjs | scripts/apns-test.mjs) name="${1#scripts/}" ;;
        *) return 1 ;;
    esac
    case "$name" in */*) return 1 ;; esac
    return 0
}

# GitHub's pulls/{n}/files endpoint returns at most 3000 entries. At that count
# the list may be truncated, so we cannot trust it to be complete.
readonly API_FILE_LIMIT=3000

js=false
rust=false
inspector=false
desktop_updates=false
count=0

while IFS= read -r path || [ -n "$path" ]; do
    [ -n "$path" ] || continue
    count=$((count + 1))

    if [ "$branch_check" = true ] && native_only_path "$path"; then
        continue
    fi

    case "$path" in scripts/inspector/*) inspector=true ;; esac

    # These inputs sit inside known product or metadata paths. Select the
    # branch contracts without widening the JS and Rust scopes the batch uses.
    # The release tests supply their own changelog source, but use the native
    # TLS fixtures for HTTPS and the native icon for the packaging fixtures.
    case "$path" in
        CHANGELOG.md | RELEASE_NOTES.md | apps/fluux/desktop-release.json | \
        apps/*/package.json | packages/*/package.json | apps/fluux/vite.config.* | \
        apps/*/tsconfig*.json | packages/*/tsconfig*.json | \
        apps/fluux/scripts/tauri-* | apps/fluux/scripts/tauri.mjs | packaging/* | \
        apps/fluux/src-tauri/Cargo.* | apps/fluux/src-tauri/build*.rs | \
        apps/fluux/src-tauri/tauri*.conf.json | apps/fluux/src-tauri/*.plist | \
        apps/fluux/src-tauri/capabilities/* | apps/fluux/src-tauri/installer/* | \
        apps/fluux/src-tauri/sign-windows* | apps/fluux/src-tauri/verify-windows* | \
        apps/fluux/src-tauri/src/main.rs | apps/fluux/src-tauri/src/lib.rs | \
        apps/fluux/src-tauri/src/update_channels* | apps/fluux/src-tauri/icons/icon.png | \
        apps/fluux/src-tauri/nse-openpgp/tests/fixtures/* | apps/fluux/src/App.tsx | \
        apps/fluux/src/components/Update* | apps/fluux/src/components/settings-components/UpdatesSettings* | \
        apps/fluux/src/hooks/useAutoUpdate* | apps/fluux/src/hooks/downloadProgressTracker* | \
        apps/fluux/src/stores/appUpdateStore* | apps/fluux/src/stores/desktopUpdateStore* | \
        apps/fluux/src/demo/desktopUpdateFixture* | e2e/desktop-updates.ts | e2e/harness/updateIPC.ts)
            desktop_updates=true
            ;;
    esac

    case "$path" in
        # --- Rule 1: shared foundations — affect everything -------------------
        .github/workflows/* | package.json | package-lock.json | tsconfig*.json)
            js=true
            rust=true
            desktop_updates=true
            ;;

        # --- Rule 2: documentation and metadata — no product jobs -------------
        # Put docs ahead of source so a README in src-tauri is not Rust input.
        *.md | docs/* | assets/* | screenshots/* | .claude/* | LICENSE | *.doap | renovate.json | .gitignore)
            ;;

        # --- Rule 3: Rust / desktop packaging ---------------------------------
        # packaging/* belongs here because the Rust job — not any Node job —
        # runs scripts/check-linux-packaging.sh, which validates the Debian
        # .desktop file.
        apps/fluux/src-tauri/* | packaging/* | scripts/check-linux-packaging.sh | scripts/test-deb-build.sh)
            rust=true
            ;;

        # Rust tests embed the OpenPGP fixtures; build.rs reads the SDK timeout
        # constants. Both are native inputs even though neither is Rust source.
        packages/openpgp-plugin/src/fixtures/* | packages/fluux-sdk/src/core/modules/connectionTimeouts.ts)
            js=true
            rust=true
            ;;

        # --- Rule 4: TypeScript / JavaScript ----------------------------------
        # e2e/ holds every Playwright config, suite and harness; scripts/build-e2e.mjs
        # produces the bundle those suites load.
        packages/* | apps/fluux/* | e2e/* | scripts/build-e2e.mjs)
            js=true
            ;;

        # --- Rule 5: catch-all — fail safe ------------------------------------
        # Unknown paths select product scopes and contracts. This also catches
        # the rest of scripts/: select-icon-variant.mjs and check-sdk-link.mjs
        # are pre* hooks on every build and typecheck script, so a change there
        # can break any job.
        *)
            js=true
            rust=true
            desktop_updates=true
            ;;
    esac
done

# No input at all, or a file list we have reason to believe was truncated:
# we do not know what changed, so use the same fallback as an unknown path.
if [ "$count" -eq 0 ] || [ "$count" -ge "$API_FILE_LIMIT" ]; then
    js=true
    rust=true
    desktop_updates=true
fi

echo "js=$js"
echo "rust=$rust"
echo "inspector=$inspector"
echo "desktop_updates=$desktop_updates"
