# Live XMPP connection security

Settings → Profile → Account shows the active connection's security beside its
transport. Open Connection to see its measured TLS version, cipher suite, named
key exchange group and server identity verification, where available. The
Authentication row continues to show the sign-in mechanism. On short screens,
Tab focuses the details body for keyboard scrolling.

This is reporting only. It adds no minimum selector, stored preference,
algorithm restriction or routing change. The live level is not a chosen minimum.
It does not describe message encryption or server-to-server connections.

## Classification owner

`apps/fluux/src-tauri/tls-trust-policy/src/lib.rs` is a dependency-free crate and
the only owner of the explicit TLS identifier lists, warning precedence,
classification and optional minimum predicates. Native adapters translate
standard TLS identifiers; TypeScript displays the result without ranking them.
The app consumes this crate now. The independently built iOS notification
extension can adopt the same path dependency when minimum enforcement is added;
its current authentication behavior is unchanged.

- Level 1: verified TLS 1.2 with an allowlisted classical group and ECDHE AEAD suite.
- Level 2: verified TLS 1.3 with an allowlisted classical group and suite.
- Level 3: verified TLS 1.3 with an approved hybrid group and suite. This concerns
  key exchange, not post-quantum server authentication.
- Level 0: a positively observed retired Kyber768 draft group or an RC4 suite
  prohibited by RFC 7465. A retired draft is not necessarily broken.
- Unknown: required evidence is absent. A measured unlisted combination instead
  reports outside defined levels.

Plaintext and bypassed server identity verification are separate statuses. A
bypass takes precedence while details retain positive obsolete observations.
Existing platform certificate and handshake signature verification stays intact.
No minimum accepts existing negotiation unchanged; numbered minimum predicates
accept only verified levels at or above the floor. These predicates do not apply
an enforcement policy to the app in this reporting change.

## Socket evidence and lifecycle

The native proxy reads rustls' negotiated values from the actual upstream socket
after the handshake, before the bridge forwards its buffered frames. The native
report includes whether the selected endpoint used direct TLS or STARTTLS. A new
SDK client gets a fresh correlation token on its local WebSocket request. Native
snapshots and events carry that token and the upstream connection identifier.
Retired attempts, older sockets and late snapshots cannot restore old reports.
Disconnect, reconnect and account changes clear the live evidence; none is saved.
A known upstream close immediately shows Not connected, even while the local
WebSocket is still closing. Unavailable reporting shows Not available, not an
assertion that encryption was observed.

Direct WebSocket uses the browser's TLS stack, including within a native app.
WSS reports encryption with an unknown level and unavailable algorithm fields;
WS reports not encrypted. Neither a loopback URL, an offer, a provider default nor
a separate probe identifies the active upstream key exchange.

The production AWS-LC default offer includes X25519MLKEM768 but not
SecP256r1MLKEM768, although the provider supports both. The classifier recognizes
both without changing that offer. Current ring builds can report classical
levels but cannot negotiate Level 3.

## Checks

```sh
cargo test --locked --manifest-path apps/fluux/src-tauri/tls-trust-policy/Cargo.toml
npm run test:local -- --base origin/main
npm run typecheck
```

The standalone policy tests own the classification and minimum matrix. Both the
branch check and batch CI run them on every change. The local selector retains
the independent crate suite, native consumers and platform contracts. SDK tests
own attempt retirement and browser reporting; application tests own the visible
labels and native subscription/snapshot ordering. Actual native and browser
journeys remain necessary to prove the live socket-to-settings boundary. Follow
[platform regression coverage](PLATFORM_REGRESSIONS.md) and keep simulator,
application and real-device evidence distinct.
