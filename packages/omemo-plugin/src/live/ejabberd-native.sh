#!/bin/bash
set -euo pipefail
umask 077
usage() { echo 'Usage: bash ejabberd-native.sh run ABSOLUTE_NEW_STATE_DIR PORT ABSOLUTE_BOTTLE_DIR [conversations] | stop ABSOLUTE_STATE_DIR' >&2; exit 2; }
[[ $# -ge 2 && $2 = /* ]] || usage
root=$2
case "$1" in
  stop)
    [[ $# = 2 && -f "$root/.omemo-live-fixture" ]] || usage
    : > "$root/stop.request"
    exit ;;
  run) [[ ( $# = 4 || ( $# = 5 && $5 = conversations ) ) && $4 = /* ]] || usage ;;
  *) usage ;;
esac
config=$(cd "$(dirname "$0")" && pwd)/ejabberd.live.yml
port=$3
[[ "$port" =~ ^[1-9][0-9]{3,4}$ && "$port" -ge 1024 && "$port" -le 65535 ]] || usage
bottles=$4
[[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ]] || { echo 'Requires arm64 macOS' >&2; exit 1; }
otp=${EJABBERD_LIVE_OTP:-"$HOME/.local/otp/29.1.3"}
bindir=$otp/erts-17.1.2/bin
if [[ ! -x "$bindir/erlexec" && -x "$otp/erts-17.0.5/bin/erlexec" ]]; then
  bindir=$otp/erts-17.0.5/bin
fi
ssl=/opt/homebrew/opt/openssl@4
libyaml=/opt/homebrew/opt/libyaml
for path in "$bindir/erlexec" "$ssl/lib/libssl.4.dylib" "$libyaml/lib/libyaml-0.2.dylib" \
  "$bottles/ejabberd/26.09/libexec" "$bottles/elixir/1.20.5/lib/elixir/lib"; do
  [[ -r "$path" ]] || { echo "Missing fixture runtime: $path" >&2; exit 1; }
done
if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then echo 'The live port is in use' >&2; exit 1; fi
if [[ ${5:-} = conversations ]]; then
  for listener in 45282 45283; do
    if [[ "$port" = "$listener" ]] || lsof -nP -iTCP:"$listener" -sTCP:LISTEN >/dev/null 2>&1; then
      echo "Conversations requires free port $listener" >&2
      exit 1
    fi
  done
fi
mkdir "$root"
cd "$root"
: > .omemo-live-fixture
mkdir home tmp spool logs
ln -s "$bottles" bundle
sed "s/port: 45281/port: $port/" "$config" > ejabberd.yml
if [[ ${OMEMO_LIVE_MUC:-} = 1 ]]; then
  sed 's/muc_create: \[deny: all\]/muc_create: [allow: local]/' ejabberd.yml > muc.yml
  cat >> muc.yml <<'EOF'
  mod_muc:
    access_create: muc_create
    default_room_options: {public: false, anonymous: false, members_only: true, mam: true}
EOF
  mv muc.yml ejabberd.yml
fi
if [[ ${OMEMO_LIVE_CLAIMS:-} = 1 && ${5:-} != conversations ]]; then
  sed 's/mod_stream_mgmt: {}/mod_stream_mgmt: {resume_timeout: 1}/' ejabberd.yml > claims.yml
  mv claims.yml ejabberd.yml
fi
if [[ ${5:-} = conversations ]]; then
  "$ssl/bin/openssl" req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
    -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout key.pem -out cert.pem
  cat key.pem cert.pem > server.pem
  cat > listener.yml <<'EOF'
  - port: 45282
    ip: "127.0.0.1"
    module: ejabberd_c2s
    starttls_required: true
  - port: 45283
    ip: "127.0.0.1"
    module: ejabberd_http
    tls: true
    request_handlers:
      "/upload": mod_http_upload
EOF
  case ${OMEMO_ANDROID:-} in
    owner-crash|owner-reconnect|competing-takeover|cascading-crash|cascading-reconnect|server-restart|server-crash|receipt-restart) ;;
    *) cp "$(dirname "$config")/conversations-mam.erl" observer.erl ;;
  esac
  # Offline/MAM cases require rapid expiry. The burst replay case needs a
  # live XEP-0198 session while the sender replaces its WebSocket.
  if [[ ${OMEMO_ANDROID:-} = legacy-rotation || ${OMEMO_ANDROID:-} = desktop-rotation-mam || -n ${OMEMO_ROTATION_PEER:-} ]]; then touch legacy.hold; fi
  if [[ ${OMEMO_ROTATION_PEER:-} = gajim ]]; then touch legacy.transport; fi
  resume=1
  if [[ ${OMEMO_ANDROID:-} = burst-loss ]]; then resume=60; fi
  if [[ ${OMEMO_ANDROID:-} = mixed-mam-resume ]]; then resume=10; fi
  sed -e '/^listen:/r listener.yml' -e "s/mod_stream_mgmt: {}/mod_stream_mgmt: {resume_timeout: $resume}/" ejabberd.yml > android.yml
  cat >> android.yml <<'EOF'
  mod_http_upload:
    put_url: "https://localhost:45283/upload"
    docroot: "@HOME@/upload"
    max_size: 1048576
certfiles: [server.pem]
EOF
  mv android.yml ejabberd.yml
fi
# Run a private Mnesia node without Erlang distribution or EPMD. Relative ERL_LIBS
# avoids passing a path with spaces to the bottle's unused PAM shell helper.
run_node() {
  exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root/tmp/" ROOTDIR="$otp" BINDIR="$bindir" EMU=beam PROGNAME=erl \
  DYLD_LIBRARY_PATH="$ssl/lib:$libyaml/lib" ERL_LIBS='bundle/ejabberd/26.09/libexec:bundle/elixir/1.20.5/lib/elixir/lib' \
  ERL_CRASH_DUMP="$root/logs/erl_crash.dump" EJABBERD_CONFIG_PATH="$root/ejabberd.yml" EJABBERD_LOG_PATH="$root/logs/ejabberd.log" \
  "$bindir/erlexec" +S 2:2 +SDcpu 1 +SDio 1 +A 2 -noshell -noinput -start_epmd false -eval '
    application:set_env(mnesia, dir, filename:absname("spool"), [{persistent, true}]),
    {ok, _} = application:ensure_all_started(ejabberd),
    Mode = init:get_plain_arguments(),
    Seed = fun() ->
      Host = <<"localhost">>,
      Users = [<<"alice">>, <<"bob">>, <<"carol">>, <<"dave">>, <<"sender">>, <<"modern">>, <<"legacy">>, <<"dual">>, <<"mixed">>],
      Pairs = [{<<"sender">>, B} || B <- [<<"modern">>, <<"legacy">>, <<"dual">>, <<"mixed">>]] ++
        [{<<Prefix/binary, Format/binary, "a">>, <<Prefix/binary, Format/binary, "b">>} ||
          Prefix <- [<<"offline">>, <<"archive">>, <<"restart">>, <<"trust">>, <<"withdraw">>, <<"list">>, <<"unlock">>],
          Format <- [<<"m">>, <<"l">>]] ++
        [{<<"rotationtarget">>, B} || B <- [<<"rotationstable">>, <<"rotationdelayed">>, <<"rotationexpired">>,
          <<"rotationarchive">>, <<"rotationfresh">>, <<"rotationlegacy">>]] ++
        [{<<"publishreceiver">>, <<"publishsender">>}, {<<"retryreceiver">>, <<"retryobserver">>},
         {<<"legacyreceiver">>, <<"legacyobserver">>}],
      UsersToRegister = lists:usort(Users ++ lists:flatmap(fun({A, B}) -> [A, B] end, Pairs)),
      lists:foreach(fun(U) -> ok = ejabberd_auth:try_register(U, Host, <<"pw-", U/binary, "-1">>) end, UsersToRegister),
      lists:foreach(fun({A, B}) ->
        ok = mod_admin_extra:add_rosteritem(A, Host, B, Host, B, [<<"OMEMO live">>], <<"both">>),
        ok = mod_admin_extra:add_rosteritem(B, Host, A, Host, A, [<<"OMEMO live">>], <<"both">>)
      end, Pairs)
    end,
    case Mode of ["restarted"] -> ok; _ -> Seed() end,
    case Mode of
      ["crash"] -> {ok, ok} = file:script("archive-delay.erl");
      _ -> ok
    end,
    case filelib:is_regular("observer.erl") of
      true -> {ok, ok} = file:script("observer.erl");
      false -> ok
    end,
    ok = file:write_file("ready", os:getpid()),
    Wait = fun Loop() ->
      case Mode =:= ["crash"] andalso filelib:is_regular("restart.request")
           andalso filelib:is_regular("archive.pending") andalso not filelib:is_regular("stop.request") of
        true ->
          %% The sender copy of message 5 is still held by archive-delay.
          %% Pin the other rows in the disk-only MAM table. sync_log alone
          %% does not flush DETS writes before an abrupt VM exit.
          ok = dets:sync(archive_msg),
          erlang:halt(137, [{flush, false}]);
        false -> ok
      end,
      case filelib:is_regular("stop.request") orelse
           (Mode =:= ["restartable"] andalso filelib:is_regular("restart.request")) of
        true -> ok;
        false -> timer:sleep(100), Loop()
      end
    end,
    Wait(), file:delete("ready"), ok = application:stop(ejabberd), init:stop().' -extra "$@" >>logs/console.log 2>&1
}

# Wait for the first VM to exit completely. Reuse its Mnesia spool, node name,
# listeners and TLS files. A normal stop always takes precedence over a restart.
if [[ ${OMEMO_SERVER_CRASH:-} = 1 || ${OMEMO_ANDROID:-} = server-crash || ${OMEMO_ANDROID:-} = receipt-restart || ${OMEMO_ANDROID:-} = desktop-crash ]]; then
  cp "$(dirname "$config")/archive-delay.erl" archive-delay.erl
  status=0
  (run_node crash) || status=$?
  [[ $status = 137 && -f restart.request && -f archive.pending ]] || exit "$status"
  [[ ! -f stop.request ]] || exit 0
  mv ready crashed.pid
  run_node restarted
elif [[ ${OMEMO_SERVER_RESTART:-} = 1 || ${OMEMO_ANDROID:-} = server-restart ]]; then
  (run_node restartable)
  [[ -f restart.request && ! -f stop.request ]] || exit 0
  run_node restarted
else
  run_node normal
fi
