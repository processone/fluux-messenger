#!/usr/bin/env bash
#
# Test for scripts/ci-apt-next-mirror.sh: after a cut apt try in the Linux Rust
# jobs, the next try must ask a different one of the runner's own Ubuntu mirrors,
# and a mirror list it does not recognise must stay as it is.
#
# Usage: scripts/ci-apt-next-mirror.test.sh
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NEXT="$ROOT/scripts/ci-apt-next-mirror.sh"
WORK="$(mktemp -d)"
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

# The list GitHub's Ubuntu images write (runner-images,
# images/ubuntu/scripts/build/configure-apt-sources.sh), byte for byte.
list="$WORK/apt-mirrors.txt"
printf 'http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3\n' > "$list"

# A nonzero exit would fail the install step, so each switch asserts it too.
out=$(bash "$NEXT" "$list")
status=$?
check "a cut try moves the Azure mirror behind archive.ubuntu.com" \
    "$(printf '0 https://archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://security.ubuntu.com/ubuntu/\tpriority:2\nhttp://azure.archive.ubuntu.com/ubuntu/\tpriority:3')" \
    "$status $(cat "$list")"
check "the notice names the mirror the next try asks first" \
    "::notice::Next apt try asks https://archive.ubuntu.com/ubuntu/ first; http://azure.archive.ubuntu.com/ubuntu/ moves to the end" \
    "$out"

bash "$NEXT" "$list" >/dev/null
status=$?
check "a second cut try moves archive.ubuntu.com behind security.ubuntu.com" \
    "$(printf '0 https://security.ubuntu.com/ubuntu/\tpriority:1\nhttp://azure.archive.ubuntu.com/ubuntu/\tpriority:2\nhttps://archive.ubuntu.com/ubuntu/\tpriority:3')" \
    "$status $(cat "$list")"

# apt orders by priority, not by line: the mirror with the lowest number is first.
printf 'https://archive.ubuntu.com/ubuntu/\tpriority:2\nhttp://azure.archive.ubuntu.com/ubuntu/\tpriority:1\n' > "$list"
bash "$NEXT" "$list" >/dev/null
status=$?
check "the first mirror is the lowest priority number, wherever its line is" \
    "$(printf '0 https://archive.ubuntu.com/ubuntu/\tpriority:1\nhttp://azure.archive.ubuntu.com/ubuntu/\tpriority:2')" \
    "$status $(cat "$list")"

# Metadata other than a priority could restrict a mirror to some files; leave it.
# Each of these still exits 0, so the install script goes on to the next try.
printf 'http://azure.archive.ubuntu.com/ubuntu/\tpriority:1 type:deb\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\n' > "$list"
before=$(cat "$list")
bash "$NEXT" "$list" >/dev/null
status=$?
check "a list with other metadata stays unchanged" "0 $before" "$status $(cat "$list")"

printf '# no mirrors configured\n' > "$list"
bash "$NEXT" "$list" >/dev/null
status=$?
check "a list without mirrors stays as it is" "0 # no mirrors configured" "$status $(cat "$list")"

bash "$NEXT" "$WORK/missing.txt" >/dev/null
status=$?
check "a runner without a mirror list goes on to the next try" "0 absent" \
    "$status $([ -e "$WORK/missing.txt" ] && echo present || echo absent)"

[ "$failures" -eq 0 ]
