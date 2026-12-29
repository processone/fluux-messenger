#!/usr/bin/env bash
#
# After a cut apt try, make sure nothing from it still holds apt's locks, finish
# any package operation it interrupted, then put the runner's next Ubuntu mirror
# first (scripts/ci-apt-next-mirror.sh): a slow mirror keeps sending bytes, so
# apt never leaves it by itself and the next try would ask it again. Needs root.
#
# A failed repair fails the cleanup, so scripts/ci-retry.sh starts no further
# try on unknown ground.
#
set -uo pipefail

for name in apt-get apt dpkg http https; do
    pkill -KILL -x "$name" 2>/dev/null || true
done

for _ in $(seq 1 20); do
    pgrep -x apt-get >/dev/null || pgrep -x apt >/dev/null || pgrep -x dpkg >/dev/null || break
    sleep 1
done

if pgrep -x apt-get >/dev/null || pgrep -x apt >/dev/null || pgrep -x dpkg >/dev/null; then
    echo "::error::apt processes survived cleanup"
    exit 1
fi

# Bounded like the tries themselves: a stalled recovery must not consume the job deadline.
timeout --kill-after=10 120 dpkg --configure -a || exit

"$(dirname "${BASH_SOURCE[0]}")/ci-apt-next-mirror.sh"
