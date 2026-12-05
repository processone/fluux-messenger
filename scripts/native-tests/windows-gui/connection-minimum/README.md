# Native Windows connection minimum journey

This committed journey checks the desktop minimum contract in
`docs/TLS_TRUST_POLICY.md` through the actual app, its native TLS proxy and an
independent OpenSSL XMPP fixture. It uses the isolated `windows-gui-test` build,
not an installed profile or Windows Credential Manager.

## Fixture

Compile `fixture.c` with OpenSSL 3.5 or later, outside the checkout:

```sh
cc -std=c17 -Wall -Wextra -Werror \
  scripts/native-tests/windows-gui/connection-minimum/fixture.c \
  -lssl -lcrypto -o "$OUTPUT/fixture"
```

Generate a disposable CA and leaf certificate with the account domain as its
DNS subject alternative name. The CA is passed to the Windows journey through
its `ca` field; do not install it in system trust. Use separate leaves for the
untrusted-CA and wrong-identity controls.

The fixture controller takes a JSON configuration path and an output directory:

```sh
node scripts/native-tests/windows-gui/connection-minimum/fixture-controller.mjs \
  "$CONFIG" "$OUTPUT/server"
```

Configuration fields are `fixture` (compiled executable), `cert`, `key`,
`version` (`1.2` or `1.3`; other values are rejected), `group` (OpenSSL group name), `mode` (`direct` or
`starttls`) and `domain`. Paths are absolute. Keep configuration and generated
material outside the checkout.

The controller writes `fixture-ready.json` containing the actual `port`,
`controlUrl`, `wsUrl`, `domain` and `mode`. It authenticates an independent
WebSocket client before declaring readiness. Its loopback-only control endpoint
exposes real server events and can drop the native connection to classical TLS,
restore hybrid TLS, or hold the next handshake. SIGTERM shuts down the controller,
XMPP process and WebSocket service. Retain `fixture-cleanup.json`.

## Signal regression

`npm run test:platform-policy` includes a Linux fixture-control regression. It
requires `cc`, the OpenSSL CLI and OpenSSL development headers. The check compiles
in strict C17 mode, repeats restore/hold controls, then opens a real
certificate-verified TLS connection. It uses classical X25519, so hybrid support
is not required for this control-lifetime check. Its temporary certificate, key,
executable and process are removed afterward.

## Journey

Use the existing Windows GUI harness's `--journey` option. Set `module` to
`scripts/native-tests/windows-gui/connection-minimum/minimum-journey.mjs`, supply
the disposable CA and allow a suitable bounded `deadlineSeconds`.

Its `data` contains the readiness fields plus:

- `floor`: 0, 1, 2 or 3.
- `allowed`: whether the configured endpoint may satisfy that floor.
- `kind`: `matrix`, `forced`, `certificate`, `websocket` or `legacy`.
- `level` and `groupId`: the expected measured status and standard group ID for
  a successful native handshake, derived from the configured fixture.

Run each floor against TLS 1.2 classical, TLS 1.3 classical and both supported
hybrid groups, on direct TLS and STARTTLS. Use `certificate` for certificate
refusal controls, `websocket` for explicit WebSocket refusal/No minimum controls,
and `legacy` for a missing saved preference. No minimum preserves the provider's
normal offer; do not assume it offers every group supported by a numbered floor.

Use `forced` with floor 3 and a compliant hybrid endpoint. The journey checks
classical reconnect refusals, saved-session retention through reload, and real
SM resumption after restoring hybrid. It does not claim queued-message replay,
passwordless SASL recovery, full-process credential persistence, system sleep,
or discovery-advertised fallback coverage.

The journey records independent offers, negotiated facts and sensitive frame
counters alongside native reports, persisted settings and rendered views. A
certificate control proves refusal, not a particular error panel. Keep Windows
job/profile cleanup evidence from the enclosing harness, and stop the fixture
controller even when the journey fails.
