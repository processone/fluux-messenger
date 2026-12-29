#!/usr/bin/env bash
#
# After a cut apt try, make sure nothing from it still holds apt's locks, then
# finish any package operation it interrupted. Needs root.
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

# --next-mirror: the cut try was a download, most likely from a slow mirror, so
# the next try asks the runner's next Ubuntu mirror first.
if [ "${1:-}" = --next-mirror ]; then
    "$(dirname "${BASH_SOURCE[0]}")/ci-apt-next-mirror.sh"
fi
