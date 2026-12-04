# Native Cancel reconnection regression

This opt-in journey protects the desktop Cancel behavior: cancellation must
survive the login screen's webview reload without another authentication, without
clearing the saved account/session or marking the user logged out. Cancellation
blocks automatic startup only in the current desktop webview session; other tabs,
a fresh launch and recovery of an explicit sign-in keep their ordinary behavior.
Ordinary retry before cancellation and explicit sign-in followed by retry are controls.

It runs the actual Linux Dev app with production TLS through the existing GUI
harness. A disposable OpenSSL XMPP fixture uses the wire exchange from the
original native reproduction: password authentication, binding, discovery,
roster and presence. Signals hold/release TLS handshakes and drop connections.
It is not a general XMPP server or a TLS reporting qualification test.

## Run

Install the [native harness prerequisites](../README.md), plus a C compiler,
OpenSSL development libraries, Python 3, `ip` and unprivileged user/network
namespaces. OpenSSL must support the fixture's `X25519MLKEM768` group. No remote
account, personal certificate store, signing material or keychain is used.
All endpoints and drivers run in a private loopback-only network namespace;
the launcher creates a disposable CA and HOME and disables private bus service
activation. Certificates and keys are deleted when the shell exits.

From the project root, commit first, build with `node
scripts/native-tests/linux-gui/build.mjs`, then run:

```sh
bash scripts/native-tests/linux-gui/cancel/run-native-cancel.sh \
  /absolute/disposable-temp-directory /absolute/new-evidence-directory
```

Coordinate build and journey resources with other work. Evidence must be outside
the checkout. Missing tools and failed assertions fail, never skip.

The smoke supervisor's opt-in `--journey` configuration adds the custom journey
and private CA environment while retaining its provenance checks, deadlines and
process/profile cleanup. A short abstract D-Bus address avoids Unix socket address
limits with long temporary paths. No production app automation hook is added.

## Evidence and boundaries

`journey.jsonl` pairs native process identity and document origin with visible
login/account state and saved-session presence. `server.jsonl` records actual
socket authentication and presence, not just connection attempts. `result.json`
contains the asserted Cancel outcome and the pre-release snapshot proving that
reload completed before the server released its held handshake; `recovery.json` is written only after
manual sign-in and the subsequent retry succeed. Screenshots show the held
retry, the Cancel result and manual recovery. `identity.json` pins the binary and
runtime, and `cleanup.json` reports profile/process removal.

The regression assertion fails on the original behavior with login absent and
one extra authentication after Cancel. The idle observation is bounded to twelve
seconds after releasing the held socket; no observation can prove an infinite
absence. This qualifies the Linux native reload path only, not Windows,
macOS, real credential-store access, suspend/resume or packaged releases.
