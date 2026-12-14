#!/usr/bin/env bash
# Run as a normal Linux user, including under WSL2. Use a fresh private bus and display.
set -euo pipefail
umask 077
if [[ $# != 2 || ! -f $1 || $EUID == 0 ]]; then
  echo "Usage (non-root): $0 BUNDLE.flatpak NEW_EVIDENCE_DIRECTORY" >&2
  exit 2
fi
for tool in flatpak dbus-run-session xvfb-run Xvfb xauth xdotool import convert tesseract python3 timeout; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done
bundle=$(realpath "$1")
mkdir -- "$2"
out=$(realpath "$2")
work=$(mktemp -d /tmp/fluux-smoke.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/home" "$work/runtime"
# Drop inherited WSLg sockets, desktop session variables and Flatpak overrides.
env -i PATH=/usr/bin:/bin HOME="$work/home" USER="$(id -un)" LANG=C.UTF-8 LANGUAGE=en \
  XDG_RUNTIME_DIR="$work/runtime" FLATPAK_USER_DIR="$work/home/.local/share/flatpak" \
  timeout -k 15s 15m xvfb-run -a -e "$out/xvfb.log" -s '-screen 0 1280x900x24 -nolisten tcp' \
  dbus-run-session -- python3 -u "$(dirname "$0")/smoke.py" "$bundle" "$out" \
  2>&1 | tee "$out/session.log"
