#!/usr/bin/env bash
#
# Test for scripts/ci-apt-cleanup.sh, which scripts/ci-retry.sh runs after each
# failed apt install try in the browser jobs: once the interrupted package
# operation is repaired, the runner's next Ubuntu mirror goes first in its mirror
# list; a repair that fails still fails the cleanup, so the retry wrapper starts
# no further try. The cleanup ends no process: the retry wrapper has already
# ended the try's process group, and a process outside that group may belong to
# something else on the runner.
#
# Stand-ins replace pkill, pgrep, killall, timeout and scripts/ci-apt-next-mirror.sh
# and log each call, so a process-ending call shows in the log instead of
# ending processes on the machine running the test. The timeout stand-in exits
# with a chosen status.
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
for tool in pkill pgrep killall; do
    printf '#!/usr/bin/env bash\necho "%s $*" >> "$STUB_WORK/log"\nexit 1\n' "$tool" > "$WORK/bin/$tool"
done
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

check "it repairs, puts the runner's next mirror first and ends no process" \
    "$(printf '0\ntimeout dpkg --configure -a\nnext-mirror')" \
    "$(run 0)"

check "a repair cut at its limit fails the cleanup" "124" "$(run 124 | head -n 1)"

[ "$failures" -eq 0 ]
