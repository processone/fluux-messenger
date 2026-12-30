#!/usr/bin/env bash
#
# Run a command with a time limit per try and a bounded number of tries.
#
# A stalled package mirror otherwise holds a job until its 30-minute backstop;
# bounded here, the same stall costs one try and the next one usually succeeds.
#
# Run it with the privileges of the command it supervises: an unprivileged
# timeout cannot signal a root-owned descendant (sudo, then apt-get), which would
# keep its locks and fail every later try.
#
# After a failed try, its process group is ended: timeout leads that group, so
# it holds the try and nothing else on the runner. A process the try moved into a
# session of its own, as apt does with dpkg, is outside the group and is not
# ended. CI_RETRY_CLEANUP, when set, then names a command run after each failed
# try to repair what the try left; if it fails, as a package repair does while
# such a process holds dpkg's lock, no further try starts.
#
# Usage: scripts/ci-retry.sh <tries> <seconds per try> <command> [args...]
#
set -uo pipefail

tries="$1"
limit="$2"
shift 2

for ((attempt = 1; attempt <= tries; attempt++)); do
    # Started in the background so the group's number is known.
    timeout --kill-after=10 "$limit" "$@" &
    try_group=$!
    status=0
    wait "$try_group" || status=$?
    [ "$status" -eq 0 ] && exit 0
    echo "::warning::Try $attempt of $tries failed (exit $status): $*"

    # timeout returns once its own child exits; a process that child started,
    # such as a cut apt-get's download method, can outlive it and keep apt's locks.
    kill -KILL -- "-$try_group" 2>/dev/null || true
    for ((waited = 0; ; waited++)); do
        kill -0 -- "-$try_group" 2>/dev/null || break
        if [ "$waited" -ge 10 ]; then
            echo "::error::Try $attempt left processes running; not retrying"
            exit 1
        fi
        sleep 1
    done

    if [ -n "${CI_RETRY_CLEANUP:-}" ]; then
        # A cleanup that fails leaves the next try on unknown ground, so stop here.
        $CI_RETRY_CLEANUP || { echo "::error::Cleanup failed, not retrying: $CI_RETRY_CLEANUP"; exit 1; }
    fi
done

exit "$status"
