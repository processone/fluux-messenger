#!/usr/bin/env bash
# Docker-free interoperability checks for the packaged OMEMO 2 and legacy crypto.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="$(cd "$HERE/../../.." && pwd)"
REPO="$(cd "$PKG/../.." && pwd)"
RUN="$(mktemp -d "${TMPDIR:-/tmp}/fluux-omemo.XXXXXXXX")"
trap 'rm -rf "$RUN"' EXIT
VENV="$HERE/_run/venv"

if [ -z "${OMEMO_INTEROP_PYTHON:-}" ]; then
  if [ ! -x "$VENV/bin/python" ]; then
    python3 -m venv "$VENV"
  fi
  OMEMO_INTEROP_PYTHON="$VENV/bin/python"
  "$OMEMO_INTEROP_PYTHON" -m pip install --quiet --disable-pip-version-check \
    'OMEMO==2.1.0' 'twomemo[xml]==2.1.0' 'oldmemo[xml]==2.1.0'
fi

# Always build the current source rather than testing a stale dist from another version.
(cd "$REPO" && npm run build -w @fluux/omemo)
"$OMEMO_INTEROP_PYTHON" -B "$HERE/interop_decrypt.py" "$RUN"
"$OMEMO_INTEROP_PYTHON" -B "$HERE/interop_legacy.py"
node "$HERE/dual_protocol.mjs"
