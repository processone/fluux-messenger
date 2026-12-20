# Loopback OMEMO live tests

The default test run stays offline. These opt-in tests require Node (see the root `package.json`), fresh SDK and OMEMO builds, and a disposable ejabberd instance with the provided [`ejabberd.live.yml`](ejabberd.live.yml). Never use a real account or server. The server needs the `localhost` XMPP domain, an HTTP WebSocket listener on `127.0.0.1`, PEP, Carbons, Ping, and initial presence. The config also enables MAM for follow-on lifecycle tests.

## Start a clean server and run

The native launcher below uses unpacked ejabberd 26.09 and Elixir 1.20.5, OTP 29.1.3, OpenSSL 4 and libyaml on arm64 macOS. It does not install or start a system service. Use an existing OTP and libraries; `EJABBERD_LIVE_OTP` overrides the default `$HOME/.local/otp/29.1.3`. For another host, start a disposable ejabberd node with the same config and empty database, register `alice bob carol dave sender modern legacy dual mixed` on `localhost` (fixture password pattern `pw-<name>-1`), and set reciprocal `both` roster subscriptions between `sender` and each messaging contact. The native launcher does this registration itself.

From the repository root, build the packages and stage the verified native bottles in scratch storage:

```bash
npm run build:sdk
npm run build -w @fluux/omemo
npm run build -w @fluux/omemo-plugin

LAB=$(mktemp -d "${TMPDIR:-/tmp}/fluux-omemo-live.XXXXXXXX")
printf 'LAB=%s\n' "$LAB"
mkdir "$LAB/bottles"
fetch_bottle() {
  name=$1 digest=$2
  curl -fsSL --proto '=https' --proto-redir '=https' -H 'Authorization: Bearer QQ==' \
    "https://ghcr.io/v2/homebrew/core/$name/blobs/sha256:$digest" -o "$LAB/$name.tgz" &&
  printf '%s  %s\n' "$digest" "$LAB/$name.tgz" | shasum -a 256 -c - &&
  tar -xzf "$LAB/$name.tgz" -C "$LAB/bottles" && rm "$LAB/$name.tgz"
}
fetch_bottle ejabberd b87da71b6087fc4d6e0f14529d5e2ace6e084bce4b2034eb53f9768055feaea0
fetch_bottle elixir a1e59d4ce68758273299a6d1a4540e344578b18e5888b0624c2a5ce95d2a7326
```

In a second terminal at the repository root, set `LAB` to the absolute directory printed above. Start the server there; check readiness and run the suite from the first terminal.

```bash
# Replace this value with the printed LAB directory.
LAB=/absolute/path/to/fluux-omemo-live.XXXXXXXX
bash packages/omemo-plugin/src/live/ejabberd-native.sh run "$LAB/run-1" 45281 "$LAB/bottles"
```

Once `$LAB/run-1/ready` exists, confirm the listed PID has only the `127.0.0.1:45281` listener, then run:

```bash
lsof -nP -a -p "$(cat "$LAB/run-1/ready")" -iTCP -sTCP:LISTEN
OMEMO_LIVE_WS=ws://127.0.0.1:45281/ws OMEMO_LIVE_EVIDENCE="$LAB/run-1/observations" \
  npm run test:run -w @fluux/omemo-plugin -- src/live
bash packages/omemo-plugin/src/live/ejabberd-native.sh stop "$LAB/run-1"
```

Wait for the launcher to exit and verify `lsof -nP -iTCP:45281 -sTCP:LISTEN` finds no listener. Repeat with `run-2` for a second clean-state run. After the checks below, keep only sanitized results and remove the disposable directory with `rm -rf -- "$LAB"`. `omemo-messaging-observations.json` records routing formats, counts, and expected rejection codes, not bodies, attachment fields, credentials, device IDs or raw stanzas. The older device-list suite writes fixture PEP samples to its separate observations file; leave those in scratch storage.

## What the messaging fixture proves

| Contact’s advertised devices | Contact text envelope | Sender’s legacy sibling | Attachment metadata |
| --- | --- | --- | --- |
| Modern only | OMEMO 2 | One protected sent carbon for text | Delivered to the contact only |
| Legacy only | Legacy | One protected sent carbon for text | Blocked before stanza hand-off |
| Dual capable | OMEMO 2 | One protected sent carbon for text | Delivered to the contact only |
| Mixed | OMEMO 2 and legacy in one stanza | One protected sent carbon for text | Blocked before stanza hand-off |

Every device uses a separate SDK worker with its own in-memory installation. The public plugin publishes genuine keys through PEP. The fixture removes selected device-list entries to simulate older or modern-only clients; all devices still run Fluux’s code. The tests compare the envelope recipients against the participating installations and count both server copies and SDK delivery events. A subsequent protected message bounds observations and confirms text still works after the attachment attempt. The fixture does not upload or download files.

[`messagingFixture.ts`](messagingFixture.ts) owns peer startup, message observation and cleanup. `connect(user, resource, formats)` starts a new installation. `send`, `wait` and `observe` operate over the live SDK connection. For reconnect, archive and trust lifecycle work, reuse the server setup and worker isolation. The current workers are intentionally ephemeral: retaining an installation across a restart will need a disposable persistent storage adapter rather than calling `connect` twice.

## Independent implementations

The [desktop interoperability report](../../../../docs/OMEMO_INTEROP.md#live-compatibility-results) records earlier real-server exchanges with Python reference peers, Gajim and Dino. Those are versioned external-client observations, not results from these simulated capability profiles.

Run the [pinned Python checks](../../../omemo/src/interop/README.md) separately, with Python 3.11+ and `OMEMO`, `twomemo[xml]` and `oldmemo[xml]` pinned to 2.1.0:

Set `PYTHON` to an available Python 3.11 or newer if `python3` on your PATH is older.

```bash
PYTHON=${PYTHON:-python3}
"$PYTHON" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else "Python 3.11 or newer is required")' &&
  "$PYTHON" -m venv "$LAB/python-ref"
REF_PYTHON="$LAB/python-ref/bin/python"
"$REF_PYTHON" -m pip install 'OMEMO==2.1.0' 'twomemo[xml]==2.1.0' 'oldmemo[xml]==2.1.0'
OMEMO_INTEROP_PYTHON="$REF_PYTHON" packages/omemo/src/interop/venv/run.sh
VITEST_INTEROP=1 OMEMO_INTEROP_PYTHON="$REF_PYTHON" \
  npm run test:run -w @fluux/omemo-plugin -- src/interop/dualInterop.test.ts
```

These verify functional interoperability, not transport over ejabberd, native app behavior, or independent security assurance.
