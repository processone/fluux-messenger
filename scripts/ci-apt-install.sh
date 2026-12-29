#!/usr/bin/env bash
#
# Install Ubuntu packages on a GitHub-hosted runner within a fixed time, moving
# to the runner's next Ubuntu mirror when a download try is cut.
#
# A slow mirror is the usual stall: it keeps sending bytes at tens of kB/s, so
# apt's per-file timeout never fires and three tries on the same mirror can run
# out without finishing one large package. After a cut try the next one asks
# another of the mirrors the runner image lists (scripts/ci-apt-next-mirror.sh).
# Finished packages stay in apt's archive and a cut one resumes from its partial
# file, from either mirror. apt checks every file against the signed archive
# index, whichever mirror served it.
#
# Downloads and installation are separate steps: only downloads are retried, and
# the try timer never cuts dpkg, which installs once from the downloaded files.
#
# Bound: at most three download tries of 300 s (each killed 10 s after its
# limit), then one installation of at most 240 s.
#
# Run as root (see scripts/ci-retry.sh).
# Usage: sudo scripts/ci-apt-install.sh <package>...
#
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

[ "$#" -gt 0 ] || { echo "usage: scripts/ci-apt-install.sh <package>..." >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "::error::scripts/ci-apt-install.sh must run as root" >&2; exit 1; }

scripts/ci-apt-prepare.sh

CI_RETRY_CLEANUP="scripts/ci-apt-cleanup.sh --next-mirror" scripts/ci-retry.sh 3 300 \
    bash -c 'apt-get update && apt-get install --download-only -y "$@"' _ "$@"

timeout --kill-after=10 240 apt-get install --no-download -y "$@"
