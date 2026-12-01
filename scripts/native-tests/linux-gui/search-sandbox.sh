#!/bin/bash
set -eu
T=$1
E=$2
shift 2
P=$(mktemp -d "$T/profile.XXXXXX")
trap 'rm -rf -- "$P"' EXIT
mkdir -m 700 "$P"/{config,data,cache,runtime}
printf '<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><auth>EXTERNAL</auth><policy context="default"><allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/></policy></busconfig>\n' > "$P/bus.conf"
timeout -k 3s 50s bwrap --die-with-parent --unshare-user --uid 0 --gid 0 --unshare-net --cap-add CAP_NET_ADMIN --cap-add CAP_SETPCAP --unshare-ipc --unshare-pid --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run/user --bind "$T" "$T" --bind "$E" "$E" --clearenv --setenv PATH /usr/bin:/bin --setenv LANG C.UTF-8 --setenv HOME "$P" --setenv XDG_CONFIG_HOME "$P/config" --setenv XDG_DATA_HOME "$P/data" --setenv XDG_CACHE_HOME "$P/cache" --setenv XDG_RUNTIME_DIR "$P/runtime" --setenv GDK_BACKEND x11 --setenv NO_AT_BRIDGE 1 --setenv GTK_THEME Adwaita:light --setenv GSETTINGS_BACKEND memory --setenv LIBGL_ALWAYS_SOFTWARE 1 -- /bin/bash -c '
  set -eu
  ip link set dev lo up
  # Namespace-local UID 0 must not regain setup capabilities on a later exec.
  exec setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all -- dbus-run-session --config-file="$HOME/bus.conf" -- /bin/bash -c '\''
    set -eu
    export XAUTHORITY="$HOME/Xauthority"
    cookie=$(mcookie)
    xauth -q -f "$XAUTHORITY" add :0 . "$cookie"
    Xvfb -displayfd 3 -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTHORITY" 3>"$HOME/display" &
    xpid=$!
    trap "kill $xpid 2>/dev/null || true; wait $xpid 2>/dev/null || true" EXIT
    for i in {1..100}; do test ! -s "$HOME/display" || break; kill -0 "$xpid"; sleep .03; done
    export DISPLAY=":$(cat "$HOME/display")"
    [[ "$DISPLAY" =~ ^:[0-9]+$ ]]
    xauth -q -f "$XAUTHORITY" add "$DISPLAY" . "$cookie"
    "$@"
  '\'' bash "$@"
' bash "$@"
