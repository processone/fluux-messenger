# Mobile TLS 1.3 hybrid qualification

These commands build disposable candidates, not releases. Neither mobile Level 3
switch is enabled in the ordinary configuration. The iPhone and Android switches
can be enabled independently after the respective platform passes the
[regression matrix](PLATFORM_REGRESSIONS.md). A host, simulator or emulator pass
does not qualify a phone. Keep the iOS 15 and Android API 24 floors.

## Build the candidate

Start with a clean checkout at the exact candidate commit. Set `WORK` to a
fresh absolute scratch directory outside that checkout. Install locked Node
and Rust dependencies as for the normal platform build. Do not copy `.env` files,
change trust anchors, use code-signing credentials to build an unsigned artifact,
or publish these builds. Record the commit, toolchain versions, Cargo feature
graphs and SHA-256 digests of the lockfiles and actual artifacts. Check that the
build did not modify a lockfile.

### iPhone

Follow [iOS toolchain setup](IOS_DEVELOPMENT.md#install-the-toolchain-and-initialize),
including the ARM64 device and simulator Rust targets and `llvm-tools`.

```sh
npm ci
npm run tauri:ios:init
npm run tauri:ios:icons -w @xmpp/fluux
npm run build:sdk
npm run build -w @fluux/omemo
TAURI_FLUUX_IOS_XMPP_TLS=level3 npm exec -w @xmpp/fluux -- tauri ios build \
  --target aarch64 --features ios-level3-qualified --ci --no-sign --archive-only
```

This selects the release profile and archives the app with its notification
extension without signing or exporting an IPA. For a separate simulator link
check, use `--target aarch64-sim`. Inspect the device and simulator app and
notification-extension binaries, deployment targets and linked provider. The
app checks that its Cargo features and both Xcode targets agree with the
archive-wide `TAURI_FLUUX_IOS_XMPP_TLS` mode. Tauri forwards this variable to
Xcode and Cargo; it does not forward `XCODE_XCCONFIG_FILE`. The extension sets
its Cargo features from the resolved Xcode mode. A mismatch stops the build.

Keep two matching controls beside the Level 3 archives. For ring rollback, omit
both the mode and the Cargo feature. For provider-only, set
`TAURI_FLUUX_IOS_XMPP_TLS=hybrid-provider` and use `--features mobile-hybrid-crypto`
for the app; the Xcode mode selects `mobile-hybrid`, not `level3-qualified`, for
the extension. Inspect the built mode and AWS-LC linkage in both binaries. In
an isolated provider-only install, verify that the native app does not offer
Level 3 and that the foreground proxy and preview paths refuse a saved Level 3
before DNS or sending credentials, without rewriting the saved preference.

### Android

Follow the [unsigned release build](ANDROID_DEVELOPMENT.md), with Node 26,
JDK 25, SDK 37 and the pinned NDK 27.2.12479018. Use a disposable local release
version tag and the normal release overlay and `collect` verification. Add
`--features android-level3-qualified` to the release `tauri:android:build`
invocation, keeping `--target aarch64` and the overlay from `android-release.py`.
For provider linkage without enabling Level 3, use `--features mobile-hybrid-crypto`
instead. For rollback, use neither flag. Verify 16 KiB ELF and ZIP alignment
and record the candidate artifact before separate device signing and install.

### Locked build checks

The provider graph gate checks the default and qualified builds independently.
Default graphs must exclude AWS-LC. Qualified graphs must include the same
`aws-lc-rs` and `aws-lc-sys` versions from the app lockfile, including when Cargo
resolves the notification extension from its standalone lockfile. This checks
resolution, not which providers a binary links or uses at runtime.

```sh
node --test scripts/mobile-hybrid-config.test.mjs
root=apps/fluux/src-tauri
cargo test --locked --manifest-path "$root/Cargo.toml"
cargo test --locked --manifest-path "$root/Cargo.toml" --features production-tls
cargo test --locked --manifest-path "$root/tls-trust-policy/Cargo.toml" --features mobile-hybrid
cargo test --locked --manifest-path "$root/nse-openpgp/Cargo.toml"
cargo test --locked --manifest-path "$root/nse-openpgp/Cargo.toml" --features level3-qualified
```

## OpenSSL XMPP fixture

Use OpenSSL **3.5 or later**, including its headers, library and matching
`pkg-config` metadata. The independent server sends a minimal XMPP stream, offers
legacy PLAIN only after TLS and binds a resource for the fixed disposable user.
It is not a FAST, MAM or APNs server. Use the existing disposable test server
for those additional qualification scenarios.

```sh
cc -O2 -Wall -Wextra scripts/native-tests/linux-gui/cancel/xmpp-fixture.c \
  $(pkg-config --cflags --libs openssl) -o "$WORK/xmpp-fixture"
FLUUX_XMPP_FIXTURE="$WORK/xmpp-fixture" cargo test --locked \
  --manifest-path apps/fluux/src-tauri/nse-openpgp/Cargo.toml \
  --features level3-qualified openssl_mobile_hybrid_xmpp -- --ignored --nocapture
```

This test drives the actual Rust preview connector over loopback with its test
CA. It compares both parties' readings for both approved groups and both TCP
modes. It checks refusal after observing socket closure and repeats successful
strict handshakes against the same ticket-issuing server. Omit
`--features level3-qualified` to run the No minimum and Levels 1–2 compatibility
cases using the ring-only preview build. The candidate runs those cases too.
A test CA is not evidence for the shipping Apple or Mozilla trust store.

For foreground proof, connect the actual app using the fixture's ephemeral port
and explicit `tls://` (direct TLS) or `tcp://` (STARTTLS) endpoint. Use a
fixture leaf for the disposable account's service identity and approve its exact
certificate in the test profile. Keep one fixture process per group and mode
through disconnect and reconnect so the server keeps its ticket keys. Compare
the upstream TLS result in the app with the independent version, group and
suite records, then check `tls-session` and authentication ordering. With the
floor still set to Level 3, switch to a classical-only fixture and verify an
upstream refusal and a closed socket with no password, token, XMPP resume request
or message. Use a stream-management-capable peer for the positive `resume` control:
this TLS fixture does not establish a resumable XMPP stream. Repeat the No minimum
and Levels 1–2 controls with the approved classical baseline and record which app
produced each transcript. The preview-only Cargo test is not foreground or
physical-device evidence.

For a standalone run, pass a disposable leaf PEM, key PEM, identity, mode, group,
TLS version and IPv4 bind address. It reports its ephemeral port first:

```sh
"$WORK/xmpp-fixture" "$LEAF" "$KEY" "$DOMAIN" starttls SecP256r1MLKEM768 1.3 127.0.0.1
```

Use `direct`, `starttls`, `omit-starttls` or `reject-starttls`. Restrict it to
loopback unless an isolated test device must reach it; then bind only the lab
interface and keep it off public networks. For a classical control, use `X25519`
with `1.3` or `1.2`. Use one connection at a time; stop the fixture and remove
scratch keys when done. The disposable SASL1 user is `alex` with password
`fixture-password`; never enter a real password or token. The fixture records
ClientHello group and key share IDs, the negotiated version, group and suite,
and event names for authentication, resumption and messages. The server can
issue TLS tickets and reports whether a later socket resumed TLS. It does not
record credential bytes or stanza contents. The earlier three-argument direct TLS
invocation used by the desktop checks retains its existing behavior.
