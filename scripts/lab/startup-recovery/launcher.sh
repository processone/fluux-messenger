#!/bin/sh
# Bundle executable of the lab app. The lab binary requires a disposable home,
# and a normal `open` does not pass the shell environment, so this launcher
# derives the home and fault switches from its arguments:
#   --lab-home=<dir>                  disposable HOME (default: ../../../home beside the .app)
#   --lab-stall=first-page|every-page withhold the drawing snapshot (FLUUX_STARTUP_LAB_STALL)
#   --lab-credential-delay-ms=<n>     delay each secret access (FLUUX_STARTUP_LAB_CREDENTIAL_DELAY_MS)
#   --lab-hang-page                   lock the page's script thread once the controls show (FLUUX_STARTUP_LAB_HANG_PAGE)
#   --lab-pasteboard=<name>           Copy diagnostics writes to this private pasteboard (FLUUX_STARTUP_LAB_PASTEBOARD)
#   --lab-stderr=<path>               append the binary's stderr to this file
# Every supplied argument goes to the binary unchanged. Restart Fluux relaunches
# the bundle through LaunchServices with those arguments, so the switches survive it.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
home="$dir/../../../home"
stderr=
copy_languages=yes
copy_locale=yes
for arg in "$@"; do
  case $arg in
    -AppleLanguages) copy_languages=no ;;
    -AppleLocale) copy_locale=no ;;
    --lab-home=*) home=${arg#--lab-home=} ;;
    --lab-stall=*) FLUUX_STARTUP_LAB_STALL=${arg#--lab-stall=}; export FLUUX_STARTUP_LAB_STALL ;;
    --lab-credential-delay-ms=*) FLUUX_STARTUP_LAB_CREDENTIAL_DELAY_MS=${arg#--lab-credential-delay-ms=}; export FLUUX_STARTUP_LAB_CREDENTIAL_DELAY_MS ;;
    --lab-hang-page) FLUUX_STARTUP_LAB_HANG_PAGE=1; export FLUUX_STARTUP_LAB_HANG_PAGE ;;
    --lab-pasteboard=*) FLUUX_STARTUP_LAB_PASTEBOARD=${arg#--lab-pasteboard=}; export FLUUX_STARTUP_LAB_PASTEBOARD ;;
    --lab-stderr=*) stderr=${arg#--lab-stderr=} ;;
  esac
done
# Read macOS defaults before redirecting Cocoa's home. An app preference
# wins over the global default, and arguments win over either preference.
mac_default() {
  defaults read net.processone.fluux.startup-lab "$1" 2>/dev/null ||
    defaults read -g "$1" 2>/dev/null
}
if [ "$copy_languages" = yes ] && languages=$(mac_default AppleLanguages); then
  set -- -AppleLanguages "$languages" "$@"
fi
if [ "$copy_locale" = yes ] && locale=$(mac_default AppleLocale); then
  set -- -AppleLocale "$locale" "$@"
fi

mkdir -p "$home"
home=$(cd "$home" && pwd -P)
# WebKit resolves its persistent store through Cocoa, not the shell's HOME.
HOME=$home
CFFIXED_USER_HOME=$home
FLUUX_STARTUP_LAB_HOME=$home
export HOME CFFIXED_USER_HOME FLUUX_STARTUP_LAB_HOME
if [ -n "$stderr" ]; then
  exec "$dir/fluux" "$@" 2>>"$stderr"
fi
exec "$dir/fluux" "$@"
