#!/usr/bin/env bash
# Rebuilds the 1024 x 500 Google Play feature graphics from the committed emulator screenshots and icon.
# Retake the screenshots first (see docs/store/GOOGLE_PLAY.md) when the app look changes. Requires rsvg-convert.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
command -v rsvg-convert >/dev/null || { echo "missing dependency: rsvg-convert" >&2; exit 1; }

build() { # locale tagline
  local dir; dir="$(mktemp -d)"
  cp icon-512.png "$dir/"
  cp "../screenshots/$1/1-conversations.png" "$dir/a.png"
  cp "../screenshots/$1/4-attachment.png" "$dir/b.png"
  sed -e "s|@TAGLINE@|$2|" -e 's|@SHOT_A@|a.png|' -e 's|@SHOT_B@|b.png|' feature-graphic.svg > "$dir/f.svg"
  rsvg-convert -w 1024 -h 500 "$dir/f.svg" -o "feature-graphic-$1.png"
  rm -rf "$dir"
}
build en-US "Open-source XMPP messaging"
build fr-FR "Messagerie XMPP libre"
