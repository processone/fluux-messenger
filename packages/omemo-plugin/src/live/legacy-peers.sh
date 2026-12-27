#!/bin/bash
# One new ejabberd instance and client profile per case.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$here/../../../.."
[[ $# = 2 && $1 = /* ]] || { echo "Usage: bash legacy-peers.sh ABSOLUTE_BOTTLES oldmemo|gajim|dino"; exit 2; }
case "$2" in oldmemo|gajim|dino) ;; *) exit 2 ;; esac
unset OMEMO_ANDROID OMEMO_SERVER_CRASH OMEMO_SERVER_RESTART
export OMEMO_ROTATION_PEER="$2"
root=$(mktemp -d /private/tmp/fluux-peer.XXXXXXXX)
export OMEMO_LIVE_STATE="$root/server"
export OMEMO_LIVE_WS=ws://127.0.0.1:45281/ws
bash "$here/ejabberd-native.sh" run "$OMEMO_LIVE_STATE" 45281 "$1" conversations &
server=$!
cleanup() {
  if [[ -f "$OMEMO_LIVE_STATE/.omemo-live-fixture" ]]; then
    bash "$here/ejabberd-native.sh" stop "$OMEMO_LIVE_STATE"
  fi
  wait "$server" || true
  rm -rf -- "$root"
}
trap cleanup EXIT
for i in {1..100}; do
  [[ -f "$OMEMO_LIVE_STATE/ready" ]] && break
  kill -0 "$server" || exit 1
  sleep 0.3
done
[[ -f "$OMEMO_LIVE_STATE/ready" ]]
npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts -t 'qualifies legacy'
