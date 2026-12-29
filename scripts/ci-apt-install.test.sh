#!/usr/bin/env bash
#
# Test for scripts/ci-apt-install.sh, the Linux Rust jobs' package step: the
# mirror moves only before another download try, nothing a cut try started is
# still running when the next one begins, dpkg never runs to repair a download,
# a failed step stays inside its 1,000-second budget, and a failed installation
# fails the step.
#
# Stand-ins replace timeout, sleep, id, dpkg and the two apt helper scripts.
# The timeout stand-in logs whether it was given exactly the download-only
# command, and charges a cut try its limit plus the kill delay it was given to a
# clock file; like a cut apt-get, a cut try leaves a process running in its own
# process group. sleep charges the clock its argument.
#
# Usage: scripts/ci-apt-install.test.sh
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
export STUB_WORK="$WORK"
REAL_SLEEP="$(command -v sleep)"
export REAL_SLEEP
trap 'xargs -r kill -KILL < "$WORK/lingerers" 2>/dev/null; rm -rf "$WORK"' EXIT
touch "$WORK/lingerers"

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
cp "$ROOT/scripts/ci-apt-install.sh" "$WORK/tree/scripts/"
cat > "$WORK/tree/scripts/ci-apt-prepare.sh" <<'SH'
#!/usr/bin/env bash
echo prepare >> "$STUB_WORK/log"
SH
cat > "$WORK/tree/scripts/ci-apt-next-mirror.sh" <<'SH'
#!/usr/bin/env bash
echo next-mirror >> "$STUB_WORK/log"
SH
cat > "$WORK/bin/dpkg" <<'SH'
#!/usr/bin/env bash
echo "dpkg $*" >> "$STUB_WORK/log"
SH
printf '#!/usr/bin/env bash\necho 0\n' > "$WORK/bin/id"
cat > "$WORK/bin/sleep" <<'SH'
#!/usr/bin/env bash
echo $(( $(cat "$STUB_WORK/clock") + $1 )) > "$STUB_WORK/clock"
"$REAL_SLEEP" 0.05
SH
cat > "$WORK/bin/timeout" <<'SH'
#!/usr/bin/env bash
# timeout --kill-after=<grace> <limit> <command>...
grace=${1#--kill-after=}
limit=$2
shift 2
download=(bash -c 'apt-get update && apt-get install --download-only -y "$@"' _ libwebkit2gtk-4.1-dev patchelf)
outcome=$(head -n 1 "$STUB_WORK/outcomes")
sed -i 1d "$STUB_WORK/outcomes"
state=clean
if [ -s "$STUB_WORK/linger.pid" ] && [ -d "/proc/$(cat "$STUB_WORK/linger.pid")" ] &&
    ! grep -q '^State:[[:space:]]*Z' "/proc/$(cat "$STUB_WORK/linger.pid")/status" 2>/dev/null; then
    state=still-running
fi
if [ "$*" = "${download[*]}" ]; then
    echo "download $limit+$grace $state" >> "$STUB_WORK/log"
else
    echo "run $limit+$grace $*" >> "$STUB_WORK/log"
fi
charge() { echo $(( $(cat "$STUB_WORK/clock") + $1 )) > "$STUB_WORK/clock"; }
case $outcome in
    cut)
        charge $((limit + grace))
        # setsid makes this process, whose number the caller holds, lead a new
        # group; the sleep left in it stands for apt-get outliving timeout.
        exec setsid bash -c '"$REAL_SLEEP" 60 & echo $! > "$STUB_WORK/linger.pid"; echo $! >> "$STUB_WORK/lingerers"; exit 124'
        ;;
    ok) charge 20; exit 0 ;;
    *) charge 5; exit "$outcome" ;;
esac
SH
chmod +x "$WORK/tree/scripts/"*.sh "$WORK/bin/"*

# Runs the install script with the given try outcomes; prints its exit status.
run() {
    : > "$WORK/log"
    : > "$WORK/linger.pid"
    echo 0 > "$WORK/clock"
    printf '%s\n' "$@" > "$WORK/outcomes"
    PATH="$WORK/bin:$PATH" bash "$WORK/tree/scripts/ci-apt-install.sh" \
        libwebkit2gtk-4.1-dev patchelf >/dev/null 2>&1
    echo $?
}

alive() {
    local pid
    pid=$(cat "$WORK/linger.pid")
    [ -d "/proc/$pid" ] && ! grep -q '^State:[[:space:]]*Z' "/proc/$pid/status" 2>/dev/null &&
        echo running || echo gone
}

# Every listed mirror is slow: the case of batch pull request #2587's Rust job.
status=$(run cut cut cut)
check "three cut tries fail the step, switching mirrors only between tries" \
    "$(printf '124\nprepare\ndownload 300+10 clean\nnext-mirror\ndownload 300+10 clean\nnext-mirror\ndownload 300+10 clean')" \
    "$(printf '%s\n' "$status"; cat "$WORK/log")"
check "the failed step stays inside its 1,000-second budget" "yes" \
    "$([ "$(cat "$WORK/clock")" -le 1000 ] && echo yes || echo "no: $(cat "$WORK/clock") s")"
check "the last cut try leaves nothing running" "gone" "$(alive)"

status=$(run cut ok ok)
check "after a cut try the next mirror delivers and the packages install once, offline" \
    "$(printf '0\nprepare\ndownload 300+10 clean\nnext-mirror\ndownload 300+10 clean\nrun 240+10 apt-get install --no-download -y libwebkit2gtk-4.1-dev patchelf')" \
    "$(printf '%s\n' "$status"; cat "$WORK/log")"

status=$(run ok 100)
check "a failed installation fails the step" \
    "$(printf '100\nprepare\ndownload 300+10 clean\nrun 240+10 apt-get install --no-download -y libwebkit2gtk-4.1-dev patchelf')" \
    "$(printf '%s\n' "$status"; cat "$WORK/log")"

[ "$failures" -eq 0 ]
