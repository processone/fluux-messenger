#!/bin/bash
set -euo pipefail
umask 077
usage() { echo 'Usage: bash ejabberd-native.sh run ABSOLUTE_NEW_STATE_DIR PORT ABSOLUTE_BOTTLE_DIR | stop ABSOLUTE_STATE_DIR' >&2; exit 2; }
[[ $# -ge 2 && $2 = /* ]] || usage
root=$2
case "$1" in
  stop)
    [[ $# = 2 && -f "$root/.omemo-live-fixture" ]] || usage
    : > "$root/stop.request"
    exit ;;
  run) [[ $# = 4 && $4 = /* ]] || usage ;;
  *) usage ;;
esac
config=$(cd "$(dirname "$0")" && pwd)/ejabberd.live.yml
port=$3
[[ "$port" =~ ^[1-9][0-9]{3,4}$ && "$port" -ge 1024 && "$port" -le 65535 ]] || usage
bottles=$4
[[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ]] || { echo 'Requires arm64 macOS' >&2; exit 1; }
otp=${EJABBERD_LIVE_OTP:-"$HOME/.local/otp/29.1.3"}
bindir=$otp/erts-17.1.2/bin
ssl=/opt/homebrew/opt/openssl@4
libyaml=/opt/homebrew/opt/libyaml
for path in "$bindir/erlexec" "$ssl/lib/libssl.4.dylib" "$libyaml/lib/libyaml-0.2.dylib" \
  "$bottles/ejabberd/26.09/libexec" "$bottles/elixir/1.20.5/lib/elixir/lib"; do
  [[ -r "$path" ]] || { echo "Missing fixture runtime: $path" >&2; exit 1; }
done
if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then echo 'The live port is in use' >&2; exit 1; fi
mkdir "$root"
cd "$root"
: > .omemo-live-fixture
mkdir home tmp spool logs
ln -s "$bottles" bundle
sed "s/port: 45281/port: $port/" "$config" > ejabberd.yml
# Run a private Mnesia node without Erlang distribution or EPMD. Relative ERL_LIBS
# avoids passing a path with spaces to the bottle's unused PAM shell helper.
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root/tmp/" ROOTDIR="$otp" BINDIR="$bindir" EMU=beam PROGNAME=erl \
  DYLD_LIBRARY_PATH="$ssl/lib:$libyaml/lib" ERL_LIBS='bundle/ejabberd/26.09/libexec:bundle/elixir/1.20.5/lib/elixir/lib' \
  ERL_CRASH_DUMP="$root/logs/erl_crash.dump" EJABBERD_CONFIG_PATH="$root/ejabberd.yml" EJABBERD_LOG_PATH="$root/logs/ejabberd.log" \
  "$bindir/erlexec" +S 2:2 +SDcpu 1 +SDio 1 +A 2 -noshell -noinput -start_epmd false -eval '
    application:set_env(mnesia, dir, filename:absname("spool"), [{persistent, true}]),
    {ok, _} = application:ensure_all_started(ejabberd),
    Host = <<"localhost">>,
    Users = [<<"alice">>, <<"bob">>, <<"carol">>, <<"dave">>, <<"sender">>, <<"modern">>, <<"legacy">>, <<"dual">>, <<"mixed">>],
    Pairs = [{<<"sender">>, B} || B <- [<<"modern">>, <<"legacy">>, <<"dual">>, <<"mixed">>]] ++
      [{<<Prefix/binary, Format/binary, "a">>, <<Prefix/binary, Format/binary, "b">>} ||
        Prefix <- [<<"offline">>, <<"archive">>, <<"restart">>, <<"trust">>, <<"withdraw">>, <<"list">>],
        Format <- [<<"m">>, <<"l">>]] ++
      [{<<"rotationtarget">>, B} || B <- [<<"rotationstable">>, <<"rotationdelayed">>, <<"rotationexpired">>,
        <<"rotationarchive">>, <<"rotationfresh">>, <<"rotationlegacy">>]] ++
      [{<<"publishreceiver">>, <<"publishsender">>}, {<<"retryreceiver">>, <<"retryobserver">>}],
    UsersToRegister = lists:usort(Users ++ lists:flatmap(fun({A, B}) -> [A, B] end, Pairs)),
    lists:foreach(fun(U) -> ok = ejabberd_auth:try_register(U, Host, <<"pw-", U/binary, "-1">>) end, UsersToRegister),
    lists:foreach(fun({A, B}) ->
      ok = mod_admin_extra:add_rosteritem(A, Host, B, Host, B, [<<"OMEMO live">>], <<"both">>),
      ok = mod_admin_extra:add_rosteritem(B, Host, A, Host, A, [<<"OMEMO live">>], <<"both">>)
    end, Pairs),
    ok = file:write_file("ready", os:getpid()),
    Wait = fun Loop() -> case filelib:is_regular("stop.request") of true -> ok; false -> timer:sleep(100), Loop() end end,
    Wait(), ok = application:stop(ejabberd), file:delete("ready"), init:stop().' >logs/console.log 2>&1
