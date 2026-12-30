#!/usr/bin/env bash
#
# Install the Ubuntu packages the Linux Rust jobs build against, within the
# bounds of scripts/ci-apt-install.sh.
#
# The shared apt package cache seeded from main (playwright-cache.yml) runs this
# script too, so it holds these packages beside the Playwright ones. Its key
# names this file's hash: a changed list seeds a new cache.
#
# Run as root.
# Usage: sudo scripts/ci-rust-apt.sh
#
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

exec scripts/ci-apt-install.sh \
    libwebkit2gtk-4.1-dev \
    libayatana-appindicator3-dev \
    librsvg2-dev \
    patchelf \
    libxss-dev \
    libdbus-1-dev \
    desktop-file-utils
