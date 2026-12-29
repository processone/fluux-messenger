#!/usr/bin/env bash
#
# Test for scripts/ci-apt-cleanup.sh, which scripts/ci-retry.sh runs after each
# failed apt try in the browser jobs: once the interrupted package operation is
# repaired, the runner's next Ubuntu mirror goes first, so the next try does not
# ask the same slow mirror; a repair that fails still fails the cleanup, so the
# retry wrapper starts no further try.
#
# Stand-ins replace pkill, pgrep, timeout and scripts/ci-apt-next-mirror.sh. The
# timeout stand-in logs the command it was given and exits with a chosen status;
# pgrep finds no apt process left running.
#
# Usage: scripts/ci-apt-cleanup.test.sh
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
export STUB_WORK="$WORK"
trap 'rm -rf "$WORK"' EXIT

failures=0

check() {
    local desc="$1" want="$2" got="$3"
    if [ "$got" = "$want" ]; then
        echo "ok   $desc"
    else
        echo "FAIL $desc"
        echo "  want: $(printf '%q' "$want")"
        echo "  got:  $(printf '%q' "$got")"
        failures=$((failures + 1))
    fi
}

mkdir -p "$WORK/tree/scripts" "$WORK/bin"
cp "$ROOT/scripts/ci-apt-cleanup.sh" "$WORK/tree/scripts/"
cat > "$WORK/tree/scripts/ci-apt-next-mirror.sh" <<'SH'
#!/usr/bin/env bash
echo next-mirror >> "$STUB_WORK/log"
SH
printf '#!/usr/bin/env bash\nexit 1\n' > "$WORK/bin/pkill"
printf '#!/usr/bin/env bash\nexit 1\n' > "$WORK/bin/pgrep"
cat > "$WORK/bin/timeout" <<'SH'
#!/usr/bin/env bash
# timeout --kill-after=<grace> <limit> <command>...
shift 2
echo "timeout $*" >> "$STUB_WORK/log"
exit "$(cat "$STUB_WORK/repair-status")"
SH
chmod +x "$WORK/tree/scripts/"*.sh "$WORK/bin/"*

# Runs the cleanup with the repair exiting with the given status; prints the
# cleanup's exit status, then the stand-ins' log.
run() {
    : > "$WORK/log"
    echo "$1" > "$WORK/repair-status"
    PATH="$WORK/bin:$PATH" bash "$WORK/tree/scripts/ci-apt-cleanup.sh" >/dev/null 2>&1
    echo $?
    cat "$WORK/log"
}

check "after the repair, the next try asks the runner's next mirror first" \
    "$(printf '0\ntimeout dpkg --configure -a\nnext-mirror')" \
    "$(run 0)"

check "a repair cut at its limit fails the cleanup" "124" "$(run 124 | head -n 1)"

[ "$failures" -eq 0 ]
