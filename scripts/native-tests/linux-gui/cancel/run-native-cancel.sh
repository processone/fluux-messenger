#!/usr/bin/env bash
set -euo pipefail
# A private network namespace keeps the fixture and native connection off real services.
here=$(cd -- "$(dirname -- "$0")" && pwd)
fixture_source="$here/xmpp-fixture.c"
temp=$(realpath "$1")
result=$(realpath -m "$2")
repo=$(pwd)
app="$repo/apps/fluux/src-tauri/target/debug/fluux"
head=$(git rev-parse HEAD)
[[ -z $(git status --porcelain) ]]
node --input-type=module -e 'import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; const [app, head] = process.argv.slice(1); assert.equal(JSON.parse(readFileSync(`${app}.linux-gui-build.json`, "utf8")).commit, head)' "$app" "$head"
scratch=$(mktemp -d "$temp/native-cancel.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
umask 077
domain=xmpp.fixture.test
mkdir -p "$result"
gcc -x c -O2 "$fixture_source" -o "$scratch/xmpp-fixture" $(pkg-config --cflags --libs openssl)
openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -days 2 -subj '/CN=Fluux Disposable Fixture Root' -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout "$scratch/ca.key" -out "$scratch/ca.pem" >"$scratch/cert-build.log" 2>&1
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -subj "/CN=$domain" -keyout "$scratch/server.key" -out "$scratch/server.csr" >>"$scratch/cert-build.log" 2>&1
printf 'subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n' "$domain" >"$scratch/server.ext"
openssl x509 -req -in "$scratch/server.csr" -CA "$scratch/ca.pem" -CAkey "$scratch/ca.key" -CAcreateserial -days 2 -extfile "$scratch/server.ext" -out "$scratch/server.pem" >>"$scratch/cert-build.log" 2>&1
openssl verify -verify_hostname "$domain" -CAfile "$scratch/ca.pem" "$scratch/server.pem"
python3 "$here/prepare-native-cancel.py" "$repo" "$scratch/launcher.mjs"
python3 - "$here" "$repo" "$scratch" "$domain" <<'PY'
import json, sys
from pathlib import Path
here, repo, scratch = map(Path, sys.argv[1:4])
(scratch / 'journey.json').write_text(json.dumps({
    'module': (here / 'native-cancel-journey.mjs').as_uri(),
    'webdriver': (repo / 'scripts/native-tests/linux-gui/webdriver.mjs').as_uri(),
    'scratch': str(scratch), 'fixture': str(scratch / 'xmpp-fixture'),
    'cert': str(scratch / 'server.pem'), 'key': str(scratch / 'server.key'),
    'ca': str(scratch / 'ca.pem'), 'domain': sys.argv[4],
}))
PY
unshare --map-user="$(id -u)" --map-group="$(id -g)" --keep-caps --net bash -ec '
  ip link set lo up
  ip -brief addr show
  [[ $(ip -o link show | wc -l) -eq 1 ]]
  exec node "$1/launcher.mjs" --journey "$1/journey.json" --evidence "$2"
' bash "$scratch" "$result"
