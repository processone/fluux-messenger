#!/usr/bin/env bash
#
# Install Ubuntu packages on a GitHub-hosted runner within a fixed time, moving
# to the runner's next Ubuntu mirror when a download try fails or is cut, where
# apt's sources use the runner's mirror list.
#
# A slow mirror is the usual stall: it keeps sending bytes at tens of kB/s, so
# apt's per-file timeout never fires and three tries on the same mirror can run
# out without finishing one large package. Before each further try, the next
# one of the mirrors the runner image lists goes first
# (scripts/ci-apt-next-mirror.sh). Finished packages stay in apt's archive and a
# cut one resumes from its partial file, from either mirror. apt checks every
# file against the signed archive index, whichever mirror served it.
#
# Downloads and installation are separate steps: only downloads are retried, so
# a cut try never interrupts dpkg and leaves nothing for dpkg to repair, and the
# single installation reads only the downloaded files.
#
# Bound: three download tries of at most 300 s, each killed 10 s after its
# limit, and at most 10 s after each for its processes to exit. A failed
# download phase ends within 960 s; the installation adds at most 250 s.
#
# Run as root.
# Usage: sudo scripts/ci-apt-install.sh <package>...
#
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

[ "$#" -gt 0 ] || { echo "usage: scripts/ci-apt-install.sh <package>..." >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || { echo "::error::scripts/ci-apt-install.sh must run as root" >&2; exit 1; }

scripts/ci-apt-prepare.sh

tries=3
for ((try = 1; ; try++)); do
    # Started in the background so its process number is known: timeout leads
    # its own process group, which holds everything this try started.
    timeout --kill-after=10 300 \
        bash -c 'apt-get update && apt-get install --download-only -y "$@"' _ "$@" &
    try_group=$!
    status=0
    wait "$try_group" || status=$?
    if [ "$status" -eq 0 ]; then
        break
    fi
    echo "::warning::Download try $try of $tries failed (exit $status)"

    # timeout returns once its own child exits; a cut apt-get or its download
    # methods can outlive it and keep apt's locks. A download-only try leaves
    # nothing to finish (partial files stay for the next try), so they are
    # killed outright, as scripts/ci-retry.sh does for the browser jobs.
    kill -KILL -- "-$try_group" 2>/dev/null || true
    waited=0
    while kill -0 -- "-$try_group" 2>/dev/null; do
        if [ "$waited" -ge 10 ]; then
            echo "::error::Download try $try left processes running; not retrying"
            exit 1
        fi
        sleep 1
        waited=$((waited + 1))
    done

    if [ "$try" -ge "$tries" ]; then
        echo "::error::Package downloads did not finish in $tries tries"
        exit "$status"
    fi
    scripts/ci-apt-next-mirror.sh
done

timeout --kill-after=10 240 apt-get install --no-download -y "$@"
