#!/usr/bin/env bash
#
# After a failed apt install try, finish any package operation it interrupted,
# then put the runner's next Ubuntu mirror first in its mirror list
# (scripts/ci-apt-next-mirror.sh): a slow mirror keeps sending bytes, so apt never
# leaves it by itself. Where apt's sources use that list, the next try then asks
# another mirror. Needs root.
#
# scripts/ci-retry.sh runs this once it has ended the try's process group. A
# process the try left in a session of its own, as apt starts dpkg, is outside
# that group: if it still holds dpkg's lock, the repair fails. A failed repair
# fails the cleanup, so scripts/ci-retry.sh starts no further try on unknown
# ground.
#
# A try that only refreshes package lists has no package operation to finish;
# its retries switch mirrors with scripts/ci-apt-next-mirror.sh alone.
#
set -uo pipefail

# Bounded like the tries themselves: a stalled recovery must not consume the job deadline.
timeout --kill-after=10 120 dpkg --configure -a || exit

"$(dirname "${BASH_SOURCE[0]}")/ci-apt-next-mirror.sh"
