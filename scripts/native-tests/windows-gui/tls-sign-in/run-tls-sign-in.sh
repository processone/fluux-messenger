#!/usr/bin/env bash
set -euo pipefail
# The fixture listens on WSL loopback, which mirrored networking shares with Windows; no firewall rule is added.
usage='usage: run-tls-sign-in.sh TEMP_DIRECTORY WINDOWS_WORKSPACE NEW_EVIDENCE_DIRECTORY [--untrusted-ca]'
[[ $# -eq 3 || ( $# -eq 4 && $4 == --untrusted-ca ) ]] || { echo "$usage" >&2; exit 2; }
here=$(cd -- "$(dirname -- "$0")" && pwd)
repo=$(cd -- "$here/../../../.." && pwd)
temp=$(realpath "$1")
workspace=$2
evidence=$3
expect=signed-in
[[ $# -eq 4 ]] && expect=untrusted
[[ -z $(git -C "$repo" status --porcelain) ]] || { echo 'Commit the checkout first' >&2; exit 2; }
[[ $evidence == /* ]] || { echo 'Choose a new absolute evidence directory' >&2; exit 2; }
# The harness validates only the subdirectory it creates, so this wrapper validates the outer directory it owns.
# Every later step uses the validated canonical path: the shell would follow a link before applying `..`, unlike the check.
evidence=$(node --input-type=module -e '
import { realpath } from "node:fs/promises"
import { pathToFileURL } from "node:url"
const [paths, repo, workspace, evidence] = process.argv.slice(1)
const { canonicalDestination, requireOutside } = await import(pathToFileURL(paths).href)
const destination = await canonicalDestination(evidence)
requireOutside(await realpath(repo), destination, "Evidence")
requireOutside(await canonicalDestination(workspace), destination, "Evidence")
process.stdout.write(destination)' "$here/../paths.mjs" "$repo" "$workspace" "$evidence")
# Creating the directory here reserves it, so fixture records land only in this run's own output.
mkdir -- "$evidence" || { echo 'Choose a new absolute evidence directory' >&2; exit 2; }
scratch=$(mktemp -d "$temp/windows-tls-sign-in.XXXXXXXX")
fixture_pid=
cleanup() {
  local status=$?
  if [[ -n $fixture_pid ]]; then kill "$fixture_pid" 2>/dev/null || true; wait "$fixture_pid" 2>/dev/null || true; fi
  if (( status != 0 )); then
    # These logs explain a failed setup and hold no key material; the keys go with the rest of scratch.
    for log in cert-build.log server-errors.log; do
      if [[ -s $scratch/$log ]]; then echo "--- $log" >&2; cat -- "$scratch/$log" >&2; fi
    done
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
umask 077
domain=xmpp.fixture.test
gcc -x c -O2 "$repo/scripts/native-tests/linux-gui/cancel/xmpp-fixture.c" -o "$scratch/xmpp-fixture" $(pkg-config --cflags --libs openssl)
certificate() {
  openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -days 2 -subj "/CN=$2" \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
    -keyout "$scratch/$1.key" -out "$scratch/$1.pem" >>"$scratch/cert-build.log" 2>&1
}
certificate ca 'Fluux Disposable Fixture Root'
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -subj "/CN=$domain" -keyout "$scratch/server.key" -out "$scratch/server.csr" >>"$scratch/cert-build.log" 2>&1
printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' "$domain" >"$scratch/server.ext"
openssl x509 -req -in "$scratch/server.csr" -CA "$scratch/ca.pem" -CAkey "$scratch/ca.key" -CAcreateserial -days 2 -extfile "$scratch/server.ext" -out "$scratch/server.pem" >>"$scratch/cert-build.log" 2>&1
openssl verify -verify_hostname "$domain" -CAfile "$scratch/ca.pem" "$scratch/server.pem"
trusted=$scratch/ca.pem
if [[ $expect == untrusted ]]; then
  # A valid root that did not issue the server certificate: the app must refuse rather than fall back.
  certificate other-ca 'Fluux Disposable Unrelated Root'
  if openssl verify -CAfile "$scratch/other-ca.pem" "$scratch/server.pem" >/dev/null 2>&1; then echo 'Control root unexpectedly verifies the server' >&2; exit 1; fi
  trusted=$scratch/other-ca.pem
fi
stdbuf -oL "$scratch/xmpp-fixture" "$scratch/server.pem" "$scratch/server.key" "$domain" >"$scratch/server.jsonl" 2>"$scratch/server-errors.log" &
fixture_pid=$!
port=
for _ in $(seq 100); do
  port=$(sed -n 's/^{"event":"listening","port":\([0-9]*\)}$/\1/p' "$scratch/server.jsonl")
  [[ -n $port ]] && break
  kill -0 "$fixture_pid" 2>/dev/null || { echo 'Disposable fixture exited before listening' >&2; exit 1; }
  sleep 0.1
done
[[ -n $port ]] || { echo 'Disposable fixture did not start' >&2; exit 1; }
node --input-type=module -e '
import { writeFileSync } from "node:fs"
const [file, ca, events, port, domain, expect] = process.argv.slice(1)
writeFileSync(file, JSON.stringify({
  module: "scripts/native-tests/windows-gui/tls-sign-in/tls-sign-in-journey.mjs",
  ca, deadlineSeconds: 300, paths: { events }, data: { port: Number(port), domain, expect },
}))' "$scratch/journey.json" "$trusted" "$scratch/server.jsonl" "$port" "$domain" "$expect"
status=0
node "$repo/scripts/native-tests/windows-gui/wsl.mjs" run --workspace "$workspace" --evidence "$evidence/harness" --journey "$scratch/journey.json" || status=$?
kill "$fixture_pid" 2>/dev/null || true
wait "$fixture_pid" 2>/dev/null || true
fixture_pid=
cp "$scratch/server.jsonl" "$evidence/server.jsonl"
cp "$scratch/server-errors.log" "$evidence/server-errors.log"
exit "$status"
