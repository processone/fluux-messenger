#!/usr/bin/env bash
set -euo pipefail
# Opt-in certificate-review journey against disposable loopback servers: four Prosody instances (self-signed, private-authority leaf,
# a same-key renewal and a different key), a TLS-only fixture (wrong name, expired, TLS 1.2 only) and, on Linux, a private DNS resolver for SRV.
usage='usage: run.sh linux|windows|servers|hold WORK_DIR NEW_EVIDENCE_DIR [WINDOWS_WORKSPACE]   (env: PROSODY, PROSODYCTL, PORT_BASE, SRV=1)'
[[ $# -ge 3 ]] || { echo "$usage" >&2; exit 2; }
abs() { case $1 in /*) printf %s "$1" ;; *) printf %s "$PWD/$1" ;; esac; }
mode=$1; work=$(abs "$2"); evidence=$(abs "$3"); workspace=${4:-}
[[ $mode == linux || $mode == servers || $mode == hold || ( $mode == windows && -n $workspace ) ]] || { echo "$usage" >&2; exit 2; }
here=$(cd -- "$(dirname -- "$0")" && pwd)
repo=$(cd -- "$here/../../.." && pwd)
prosody=${PROSODY:-prosody}; prosodyctl=${PROSODYCTL:-prosodyctl}
base=${PORT_BASE:-24000}
domain=xmpp.fixture.test
password=fixture-password
if [[ ${SRV:-} == 1 && $mode == linux && -z ${SRV_INNER:-} ]]; then
  # The private resolver needs port 53 and a bind-mounted resolv.conf, so everything runs in a private user, mount and network namespace.
  exec unshare --map-user="$(id -u)" --map-group="$(id -g)" --keep-caps --mount --net env SRV_INNER=1 bash "$0" "$@"
fi
[[ $mode == servers || $mode == hold || -z $(git -C "$repo" status --porcelain) ]] || { echo 'Commit the checkout first' >&2; exit 2; }
[[ ! -e $work && ! -e $evidence ]] || { echo 'Choose a new WORK_DIR and a new evidence directory' >&2; exit 2; }
openssl version | grep -Eq 'OpenSSL (3\.([4-9]|[1-9][0-9])|[4-9])' || { echo 'OpenSSL 3.4 or newer is needed to backdate the expired certificate' >&2; exit 2; }
mkdir -p "$work" "$evidence"; umask 077
pids=()
cleanup() {
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
  for pid in ${pids[@]+"${pids[@]}"}; do wait "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT
cert="$work/certs"; mkdir -p "$cert"
key() { openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -keyout "$1" "${@:2}" >>"$work/openssl.log" 2>&1; }
selfsigned() { # name san
  key "$cert/$1.key" -x509 -days 3 -subj "/CN=$2" -addext "subjectAltName=DNS:$2" -addext 'basicConstraints=critical,CA:TRUE' -out "$cert/$1.pem"
}
selfsigned self "$domain"
selfsigned changed "$domain"
key "$cert/ca.key" -x509 -days 3 -subj '/CN=Fluux certificate-review private authority' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -out "$cert/ca.pem"
leaf() { # name san [extra x509 arguments]
  key "$cert/$1.key" -new -subj "/CN=$2" -out "$cert/$1.csr"
  printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' "$2" >"$cert/$1.ext"
  openssl x509 -req -in "$cert/$1.csr" -CA "$cert/ca.pem" -CAkey "$cert/ca.key" -CAcreateserial -extfile "$cert/$1.ext" "${@:3}" -out "$cert/$1.pem" >>"$work/openssl.log" 2>&1
}
leaf private "$domain" -days 3
openssl x509 -req -in "$cert/private.csr" -CA "$cert/ca.pem" -CAkey "$cert/ca.key" -CAserial "$cert/ca.srl" \
  -extfile "$cert/private.ext" -days 4 -out "$cert/renewed.pem" >>"$work/openssl.log" 2>&1
cat "$cert/renewed.pem" "$cert/ca.pem" >"$cert/renewed-chain.pem"
leaf wrongName other.fixture.test -days 3
leaf expired "$domain" -not_before 20200101000000Z -not_after 20200102000000Z
cat "$cert/private.pem" "$cert/ca.pem" >"$cert/private-chain.pem"
# The harnesses make the journey CA the app's only trusted roots, so it must not be the private authority: a root that signs nothing.
key "$cert/journey-root.key" -x509 -days 3 -subj '/CN=Fluux certificate-review unrelated root' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -out "$cert/journey-root.pem"
spki() { openssl x509 -in "$cert/$1.pem" -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -r | cut -d ' ' -f1; }
leaf_hash() { openssl x509 -in "$cert/$1.pem" -outform DER | openssl dgst -sha256 -r | cut -d ' ' -f1; }
openssl verify -CAfile "$cert/ca.pem" -verify_hostname "$domain" "$cert/private.pem" >/dev/null
if openssl verify -CAfile "$cert/ca.pem" -verify_hostname "$domain" "$cert/expired.pem" >/dev/null 2>&1; then echo 'The expired control certificate verifies' >&2; exit 1; fi

# Ports: Prosody instance n uses base+10n+2 (STARTTLS) and base+10n+3 (direct TLS); the fixture uses base+40..; DNS base+50.
prosody_instance() { # name n certificate-file key-file
  local dir="$work/prosody-$1" tcp=$((base + $2 * 10 + 2)) tls=$((base + $2 * 10 + 3))
  mkdir -p "$dir/data"
  cat >"$dir/prosody.cfg.lua" <<LUA
pidfile = "$dir/data/prosody.pid"
data_path = "$dir/data"
interfaces = { "127.0.0.1" }
local_interfaces = { "127.0.0.1" }
c2s_ports = { $tcp }
c2s_direct_tls_ports = { $tls }
s2s_ports = { }
http_ports = { }
https_ports = { }
modules_enabled = { "roster"; "saslauth"; "tls"; "disco"; "ping" }
modules_disabled = { "s2s" }
authentication = "internal_hashed"
storage = "internal"
c2s_require_encryption = true
run_as_root = true
log = { info = "$dir/prosody.log" }
ssl = { certificate = "$3"; key = "$4" }
VirtualHost "$domain"
  ssl = { certificate = "$3"; key = "$4" }
LUA
  for user in alice bob; do PROSODY_CONFIG="$dir/prosody.cfg.lua" "$prosodyctl" register "$user" "$domain" "$password" >>"$work/prosody-setup.log" 2>&1; done
  PROSODY_CONFIG="$dir/prosody.cfg.lua" "$prosody" -F >"$dir/stdout.log" 2>&1 &
  pids+=($!)
}
srv=false
launch=()
if [[ -n ${SRV_INNER:-} ]]; then
  # Inside the private namespace: loopback up, a resolv.conf naming the loopback resolver bound over the real one, and the resolver itself.
  srv=true
  ip link set lo up
  [[ $(ip -o link show | wc -l) -eq 1 ]]
  mount --make-rprivate /
  printf 'nameserver 127.0.0.1\noptions ndots:0\n' >"$work/resolv.conf"
  mount --bind "$work/resolv.conf" /etc/resolv.conf
  node "$here/fixture.mjs" dns "$domain" 53 $((base + 13)) $((base + 12)) "$work/dns-events.jsonl" & pids+=($!)
  sleep 1
  # GTK's bwrap sandbox refuses the ambient capabilities unshare kept, so the app runs without them.
  launch=(setpriv --ambient-caps=-all --inh-caps=-all)
fi
prosody_instance self 1 "$cert/self.pem" "$cert/self.key"
prosody_instance private 2 "$cert/private-chain.pem" "$cert/private.key"
prosody_instance changed 3 "$cert/changed.pem" "$cert/changed.key"
prosody_instance renewed 6 "$cert/renewed-chain.pem" "$cert/private.key"
cat >"$work/tls-spec.json" <<JSON
[{"name":"wrongName","port":$((base + 41)),"cert":"$cert/wrongName.pem","key":"$cert/wrongName.key"},
 {"name":"expired","port":$((base + 42)),"cert":"$cert/expired.pem","key":"$cert/expired.key"},
 {"name":"tls12","port":$((base + 43)),"cert":"$cert/self.pem","key":"$cert/self.key","maxVersion":"TLSv1.2"}]
JSON
node "$here/fixture.mjs" tls "$work/tls-spec.json" "$work/fixture-events.jsonl" & pids+=($!)
for _ in $(seq 100); do
  ready=1
  for n in 1 2 3 6; do
    (exec 3<>"/dev/tcp/127.0.0.1/$((base + n * 10 + 3))") 2>/dev/null || ready=0
  done
  [[ $(grep -c listening "$work/fixture-events.jsonl" 2>/dev/null || true) == 3 && $ready == 1 ]] && break
  sleep 0.2
done
[[ $ready == 1 ]] || { echo 'A disposable server did not start' >&2; tail -n 5 "$work"/prosody-*/stdout.log >&2; exit 1; }
(exec 3<>"/dev/tcp/127.0.0.1/$((base + 12))") 2>/dev/null || { echo 'STARTTLS port did not answer' >&2; exit 1; }
[[ $(spki self) != $(spki changed) ]]
[[ $(spki private) == $(spki renewed) && $(leaf_hash private) != $(leaf_hash renewed) ]]

data=$(node --input-type=module -e '
const [domain, password, base, self, priv, changed, srv] = process.argv.slice(1)
const b = Number(base)
console.log(JSON.stringify({ domain, user: "alice", other: "bob", password, srv: srv === "true",
  ports: { self: { tcp: b + 12, tls: b + 13 }, private: { tcp: b + 22, tls: b + 23 }, changed: { tcp: b + 32, tls: b + 33 }, renewed: { tcp: b + 62, tls: b + 63 }, wrongName: b + 41, expired: b + 42, tls12: b + 43 },
  fingerprints: { self, private: priv, changed } }))' "$domain" "$password" "$base" "$(spki self)" "$(spki private)" "$(spki changed)" "$srv")
if [[ $mode == hold ]]; then
  # For a driver outside this script (the macOS window run): keep the servers up until WORK_DIR/stop exists.
  echo "$data" >"$evidence/data.json"
  until [[ -e $work/stop ]]; do sleep 1; done
  status=0
elif [[ $mode == servers ]]; then
  # Self-check of the disposable servers: what each port serves, without the app.
  echo "$data" >"$evidence/data.json"
  status=0
  served() { echo | openssl s_client -connect "127.0.0.1:$1" -servername "$domain" "${@:2}" 2>/dev/null | openssl x509 -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256 -r | cut -d ' ' -f1; }
  {
    echo "self direct TLS:    $(served $((base + 13))) expected $(spki self)"
    echo "private direct TLS: $(served $((base + 23))) expected $(spki private)"
    echo "renewed direct TLS: $(served $((base + 63))) expected $(spki private)"
    echo "changed direct TLS: $(served $((base + 33))) expected $(spki changed)"
    echo "tls12 fixture:      $(served $((base + 43)) -tls1_2) expected $(spki self); TLS 1.3 attempt: $(echo | openssl s_client -connect 127.0.0.1:$((base + 43)) -tls1_3 2>&1 | grep -c 'alert\|error' || true) error lines"
    echo "expired fixture verify: $(echo | openssl s_client -connect 127.0.0.1:$((base + 42)) -servername "$domain" -CAfile "$cert/ca.pem" -verify_hostname "$domain" 2>&1 | grep -m1 'Verify return code')"
    echo "wrongName fixture verify: $(echo | openssl s_client -connect 127.0.0.1:$((base + 41)) -servername "$domain" -CAfile "$cert/ca.pem" -verify_hostname "$domain" 2>&1 | grep -m1 'Verify return code')"
  } >"$evidence/probes.txt"
  cat "$evidence/probes.txt"
elif [[ $mode == linux ]]; then
  node --input-type=module -e '
import { writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
const [file, repo, work, ca, data] = process.argv.slice(1)
writeFileSync(file, JSON.stringify({
  module: pathToFileURL(`${repo}/scripts/native-tests/certificate-review/journey.mjs`).href,
  webdriver: pathToFileURL(`${repo}/scripts/native-tests/linux-gui/webdriver.mjs`).href,
  scratch: work, ca, deadlineSeconds: 1500, data: JSON.parse(data) }))' "$work/journey.json" "$repo" "$work" "$cert/journey-root.pem" "$data"
  status=0
  ${launch[@]+"${launch[@]}"} node "$repo/scripts/native-tests/linux-gui/run.mjs" --journey "$work/journey.json" --evidence "$evidence/harness" || status=$?
else
  node --input-type=module -e '
import { writeFileSync } from "node:fs"
const [file, ca, data] = process.argv.slice(1)
writeFileSync(file, JSON.stringify({
  module: "scripts/native-tests/certificate-review/journey.mjs", ca, deadlineSeconds: 1500, paths: {}, data: JSON.parse(data) }))' "$work/journey.json" "$cert/journey-root.pem" "$data"
  status=0
  node "$repo/scripts/native-tests/windows-gui/wsl.mjs" run --workspace "$workspace" --evidence "$evidence/harness" --journey "$work/journey.json" || status=$?
fi
cleanup; pids=()
for name in self private changed renewed; do cp "$work/prosody-$name/prosody.log" "$evidence/prosody-$name.log" 2>/dev/null || true; done
cp "$work/fixture-events.jsonl" "$evidence/fixture-events.jsonl"
[[ -f $work/dns-events.jsonl ]] && cp "$work/dns-events.jsonl" "$evidence/dns-events.jsonl"
openssl x509 -in "$cert/private.pem" -noout -subject -issuer -ext basicConstraints,subjectAltName >"$evidence/private-leaf.txt"
echo "{\"self\":\"$(spki self)\",\"private\":\"$(spki private)\",\"changed\":\"$(spki changed)\"}" >"$evidence/fingerprints.json"
[[ $mode == servers || $mode == hold ]] || node "$here/verify.mjs" "$evidence" || status=$?
exit "$status"
