# Live XMPP connection security

On desktop and mobile, Settings → Profile → Account shows the active connection's
security beside its transport. Open Connection to see its measured TLS version,
cipher suite, named key exchange group and server identity verification, where
available. The Authentication row continues to show the sign-in mechanism. On
short screens, Tab focuses the details body for keyboard scrolling. The web
version offers no level and no details, because the browser negotiates TLS
itself and reports no level, version, suite or group to the page. Its Connection
row shows the transport, and says Encrypted over secure WebSocket, Not encrypted over plain WebSocket and Checking
connection while reconnecting.

On desktop, iPhone and Android, Fluux selects **Level 1 or higher** when you enter
an account that is new to this installation and the build reports Level 1 support.
The picker appears on sign-in without Advanced mode. Fluux saves the floor before
connecting, unless you explicitly choose another level. While support is still
being checked, you can choose No minimum rather than wait. If the check fails,
retry it or explicitly choose No minimum. A build that confirms it cannot offer
Level 1 does not apply the new default.

Numbered floors require direct TLS or STARTTLS. If a WebSocket address is entered,
Fluux shows the compatibility choice before enabling Connect. To sign in over
WebSocket, choose **No minimum**. Server certificate checks still apply to
`wss://`; plain `ws://` is unencrypted. If the network blocks native XMPP, you
can retry the native route or enter an available
WebSocket address and make that same explicit choice. Fluux never lowers the floor
or retries on WebSocket on your behalf under a numbered floor.

Previously used accounts keep their existing behavior: a missing preference stays
No minimum and a saved choice stays in force. With Advanced mode on, the picker
appears when the build reports a numbered level. A saved nonzero, invalid or
unreadable level also keeps it visible. Once shown for an address, it stays until
the person leaves the screen or types another address. On sign-in it sits after
the server field, under the Advanced mode switch. After sign-in it is in
Settings → Profile → Account, under Connection. The web build never shows it.
The live level remains separate from the chosen requirement. Neither describes
message encryption or server-to-server connections.

On native apps, About TLS levels opens an inline reference immediately below the
Connection row without replacing its technical dialog. About minimum levels follows
the minimum picker's account/device note on sign-in and in Account. Both start
collapsed and can be opened by keyboard or touch, even when the visible picker is
disabled. The minimum guide starts with the sign-in refusal rule, explains what each
choice accepts, and includes all three levels even when a build cannot offer one.
Its choices still depend on the build's enforcement capability, not the current
connection. The shared glossary requires verified server identity, an approved suite
and an approved key exchange, and distinguishes hybrid key exchange from server
authentication. A certificate explicitly trusted for the account counts as verified
identity whether or not its fingerprint was compared (see the `pinned` identity below).
This applies on desktop and, starting with the release that ships optional phone entry,
on iPhone and Android. The connection still has to meet the encryption
requirements of the level. The live guide also explains that Level 0 is not a selectable
minimum.
Opening either guide changes no selection or saved preference. Neither guide appears
on the web. The browser remains reporting-only for
minimum enforcement. Mobile builds enforce the same gate but list a level only when
the build reports it (see Mobile enforcement below).

## Classification owner

`apps/fluux/src-tauri/tls-trust-policy/src/lib.rs` owns the explicit TLS
identifier lists, warning precedence, classification, and minimum predicates
without requiring a TLS provider. Its optional rustls adapter intersects the
native offer with those rules. Native adapters translate
standard TLS identifiers; TypeScript displays the result without ranking them.
The app and the independently built iOS notification extension both depend on this
crate by path, so neither keeps its own level list.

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
No minimum accepts existing negotiation unchanged; numbered minimums accept only
verified levels at or above the floor. The native adapters (desktop and mobile app,
and the iOS extension) use these same predicates to filter their TLS offer and check
the measured socket before forwarding any buffered XMPP frames or sending a credential.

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
The SDK reports WSS as encrypted with an unknown level and unavailable algorithm
fields, and WS as not encrypted. Desktop and mobile show that reading in Account;
the Connection security dialog omits detail rows whose values are unavailable.
The web shows Not encrypted for WS and Encrypted for WSS, with no level. Neither a
loopback URL, an offer, a provider default nor a separate probe identifies the
active upstream key exchange.

The production AWS-LC default offer includes X25519MLKEM768 but not
SecP256r1MLKEM768, although the provider supports both. No minimum preserves that
default. A numbered minimum intersects all supported groups with the shared policy,
including both approved hybrids, preferring X25519MLKEM768. Current ring builds
cannot negotiate Level 3 and refuse that requirement rather than weakening it.

## Desktop minimum enforcement

The preference is local to this installation, keyed by canonical bare account
address, separate from credentials and live evidence. A missing legacy preference
means No minimum. The new-account default is decided only on manual sign-in;
restore, remembered sign-in and reconnect continue to use the saved preference.
If all local evidence of an older account has been removed, the app cannot tell it
apart from a new account. An invalid stored value blocks sign-in until you choose
and save a valid level. If local storage is unavailable, the app cannot read or
change the floor. Restart Fluux and try again once storage is readable. Signing out
does not erase the floor.
Changes in Account settings take effect through Save and reconnect. Changing a
sign-in selector is an explicit persisted preference change for that account.

Every manual sign-in, auto-login, session restore and reconnect reads the current
floor before routing. Numbered minimums use only native TCP (direct TLS or STARTTLS),
without WebSocket discovery, fallback or server-directed transport changes. Explicit
WebSocket targets require a native endpoint instead. A disabled or unsupported native
proxy fails closed. Retries and endpoint edits retain the saved minimum.

Each strict attempt retires the previous proxy listener; native reuse also includes
the policy. The local WebSocket request binds the requested floor to a listener nonce,
so delayed IPC completion or port reuse cannot attach it to another policy or attempt.
The connector filters versions, suites and groups without changing the
process-wide TLS provider or platform certificate verifier. TLS early data and ticket
resumption are disabled under a minimum; XMPP stream resumption follows a new compliant
TLS handshake. The independent measured-socket gate runs before bridge startup or
replay of pending frames. Bypassed identity verification cannot meet a minimum.

Policy failures are distinct from password failures and do not save new credentials
or clear existing session credentials. The sign-in screen titles each refusal by its
cause and keeps the cause under Technical details. A server below the floor can be
retried or its address edited while the floor stays, or used by choosing a lower level.
A level this device cannot offer, an unreadable saved choice or a change that was not
saved asks for a level to be chosen; a WebSocket address asks for a direct address or
No minimum; a change made while the attempt waited asks for Connect. An account address
the floor cannot be keyed on, such as one with a port or path, refuses every sign-in on
the device, so its panel and the selector ask for the address to be corrected. Any other
refused save says beside the selector that the earlier level still applies. Only an explicit
preference change permits a lower level.

## Mobile enforcement

iOS and Android compile the same gate as desktop and keep their own verifier: Apple
trust on iOS, bundled Mozilla roots on Android. The iOS and Android build
configurations enable `mobile-minimum-qualified`, so both apps offer No minimum,
Level 1 or higher, and Level 2 or higher. A new account starts at Level 1 on these
builds. No minimum keeps ring, the process default even when the candidate links AWS-LC. Separate
`ios-level3-qualified` and `android-level3-qualified` flags are off by default.
An opted-in build uses ring's provider with exactly two additional key exchange
implementations from locked rustls AWS-LC: X25519MLKEM768 (`0x11ec`) followed by
SecP256r1MLKEM768 (`0x11eb`). This changes only numbered native XMPP offers.
Levels 1 and 2 still accept their classical choices; Level 3 offers only TLS 1.3,
the approved TLS 1.3 cipher suites, and the two hybrid groups. If either group
is unavailable or the platform gate is off, the native connector refuses Level 3
before DNS. A saved Level 3 still appears in the picker for explicit recovery.
See [mobile hybrid qualification](MOBILE_HYBRID_QUALIFICATION.md) for candidates.
Before the app reports its levels, no numbered floor starts a connection. A saved
floor the build cannot offer fails closed and stays visible for recovery.

Two processes act on the floor, each with its own authority. Provisioning and
invalidation run in the app, which records each account's floor natively with a
generation. Every credential write (a FAST token, SASL2 or legacy PLAIN, the password
fallback) is handed to a gate that runs the write only while that generation is
current, and that holds a change of the floor off until the write has returned; the
secured stream header is checked first but carries no credential. A floor change takes
the same lock, so no write admitted under the old floor can start after the change
has returned, and one in flight finishes first. Waiting for the server's reply is
not held under the lock: a change during that wait retires the attempt before its next
write.

Preview fetches run in the extension process, which cannot read the app's memory:
its authority is the shared snapshot, and each credential write runs inside the state
lock that the app takes to revoke or publish it. The Level 3 snapshot carries the
app's hybrid policy version. The extension requires a matching version and its
own qualified offer before opening a socket. The iPhone app and extension build
scripts require the same provider and qualification mode. A floor change from
sign-in or Account settings revokes that snapshot first, then moves the native generation, then
saves the floor, and finally republishes material prepared under the new generation.
The native generation is retired even when the revocation fails, and either failure
refuses the change rather than saving a floor the helpers may not have seen. The report
of the unchanged floor that follows starts a new generation, so work that began under
the earlier one still writes nothing.

Queued helper work keeps the authority it started under. Provisioning and invalidation
name the generation the app reported for them, and the native command refuses one that
has since been dropped or replaced, so a command that arrives after the change signs in
nowhere. A refresh that was preparing across the change does not send that command, a
token issued to it is not stored (storage shares the queue with retirement and purge),
and its late publication is checked again inside the queue. Its late reply, success or
refusal, changes no setting either, so a retired refusal never asks for a password over
the token that replaced it. A floor change, a purge and the end of the preview
controller also retire its outcome, so a held reply cannot report a failure over what a
later controller reported. The refresh that follows the change works under the saved
floor, and a refusal it receives is shown.

The floor is saved, retired and looked up under one canonical spelling of the account,
and a report that races a floor change is refused until the change is saved or refused.
That policy key is separate from storage identity: notification keys, the extension's
token and the snapshot stay under the account's own spelling, so another spelling of an
address keeps its previews. Helper commands receive both. On the wire the helper signs
in, binds and reads the archive with the lower-case address the server knows. What comes
back (the bound address, the archive's sender and participants, and the recipient named
inside the signed envelope) is compared as an XMPP address: case and Unicode composition
do not distinguish it, a domain matches in Unicode or ASCII form, and any other account
is still refused. A floor this device cannot offer is reported before any DNS lookup.

While a floor is being saved the app gives no floor to authenticate with, so every
sign-in, restore and reconnect that reads it then is refused. Reading it during setup is
not enough: the SDK reads it again as each SASL element or stream resume request is
written to the socket, so an attempt already waiting on its proxy, stream features or a
token calculation sends nothing, including a first sign-in and a transport fallback. A
policy refusal says nothing about the password, so it never triggers the retry with the
remembered one.

A change that fails to save leaves the old floor in place, which the person asked to
leave. The app therefore keeps refusing that account's floor after the failure, so an
attempt already started cannot resume, a logout sends no invalidation (the local token
is still deleted) and an automatic restore or reconnect sends no credential. Saving a
level, or pressing Connect on the sign-in screen, lifts the refusal; it lasts at most as
long as the app runs. Automatic reconnection stops on an outcome only the person can
change (a refused change, an unreadable saved choice, or a level this build or endpoint
cannot offer) and ends in the same error state as a refused first sign-in. The sign-in
screen names the problem, offers the choice and waits for Connect, without signing in by
itself with remembered credentials. Each reconnection attempt has one owner for its setup,
transport fallback and outcome: once a wake has put the connection back to waiting, or a
newer attempt has started, the overtaken one writes no endpoint, starts no client, closes
no socket and settles nothing, even when its setup is then refused, and the next one meets
the choice as it then stands. A save still running, a network failure and a server that
cannot meet the floor for now keep the usual retries. Lifting a refused change serves
only work started afterwards: the app counts a revision for each account, moved when a change starts and when one is recovered from,
and a sign-in, reconnect or logout that began under another revision sends nothing even
though the same floor is readable again. A live session is left connected. A sign-in from the form also
waits for a pending save immediately before connecting, and is abandoned if that save
fails after it was submitted. The preview helpers are retired by a refused change like
any other and are then published again under the saved floor.

Save and reconnect applies to whoever is signed in when the save finishes, and
reconnects only the account that asked.

Logout deletes the local FAST token first. Its server invalidation is a separate
session on the earlier endpoint, outside the native gate, so it authenticates only for
an account with no minimum, and rechecks that as the token proof is written to the
socket, after it has been calculated.

A numbered attempt waits for the native build's capability answer, distinct from an
answer that lists no level. The wait ends without an answer when that account's floor
is being changed, and the attempt then fails as outdated; another account's save leaves
it waiting. Disconnect and Cancel reconnection retire it, so a late answer writes
nothing. A floor saved from Account while a first or remembered sign-in is still
preparing returns to the sign-in screen, whether it is still reading its saved state or
already connecting; the retired request ends as cancelled and cannot take over a sign-in
started after it, or clear the session that one saved. The sign-in controls and Account settings
stay changeable meanwhile, so No minimum can be chosen and signed in with even if the
answer never comes.

Helper endpoints under a numbered floor verify the account's own XMPP identity, not a
routing override, with the roots the helper already bundles; the foreground Apple
verifier applies to the app's own sign-in. The settings screen tells apart a server
that cannot meet the floor (including one that omits or rejects STARTTLS), a server
certificate the verifier rejected, a device whose provider cannot offer the floor, and
an unreachable server; an attempt dropped locally because the floor changed is not
shown as a server problem. The generic notification fallback stays in place.

## Certificates you trust

A server whose certificate has no known issuer (self-signed, or signed by a private authority)
is refused like any other untrusted certificate, under every minimum. The numbered levels do
not change and no level accepts such a certificate: a level still ranks only the measured
encryption, and a certificate nobody vouched for stays outside the levels.

On macOS, Windows, Linux, iPhone and Android the sign-in refusal panel instead offers **Review certificate**,
with Advanced mode on or off, when the only fault is an unknown issuer. The panel shows the
64-digit SHA-256 fingerprint of the certificate the server presented. The person may check
it against the one the server's administrator gave them by typing or pasting it (case,
colons and whitespace are ignored). Any nonblank entry must match exactly to enable
**Trust and retry**. Leaving the field blank trusts the certificate shown without
independently checking the server’s identity. The review warns about that risk and
focuses **Cancel** by default.

Desktop already allows blank entry. **0.19.1** requires an exact match on iPhone and
Android. Starting with the release that ships optional phone entry, both phone apps
also allow blank entry for first trust and eligible replacements.

- **Native decision.** The refusal creates a single-use challenge in the native proxy. The
  newest refusal for an account replaces the earlier challenge and withdraws its approval,
  except on desktop, where a refusal from another endpoint of the same sign-in leaves
  the approval available for its matching endpoint. Trusting sends the reviewed leaf digest
  if the field is blank, or the matching entry as typed. The native command checks it
  against the refusal and approves the challenge for that account, window, XMPP domain,
  address, port and route (direct TLS or STARTTLS). On iPhone and Android, only the explicit retry can claim the
  approval; it fails if the approval was withdrawn, has expired, or names another endpoint.
  On desktop the next matching handshake consumes it. The approval expires after two minutes,
  and nothing is trusted until the fresh handshake succeeds.
- **Check before secrets.** The handshake that consumes the challenge compares the leaf's
  SHA-256 exactly, checks the name and dates, and verifies the handshake signature against
  the leaf's key. Only then is the certificate saved, after the minimum-level gate. No
  password, token or session resumption is sent before the check passes, and resumption and
  early data are off for pinned handshakes. The pin builds no chain: rustls-webpki rejects a
  self-signed authority certificate used as the server's own, so a hash is compared instead.
- **One per account.** Native storage keeps at most one certificate per account, following
  the XMPP domain. Another account, or the same account on a different domain, is untouched.
- **Native only.** A trusted account connects over native TLS only: no WebSocket discovery,
  no `wss://` address and no WebSocket fallback.
- **Changed certificate.** A different certificate for a trusted account stops sign-in with
  *Certificate changed*, shows both fingerprints and ends automatic reconnection. The panel
  offers Review (when the new certificate is still valid for the name) and **Forget
  certificate**. Expired certificates and wrong names are never offered for trust.
- **Forget.** Profile › Account and the panel remove the record. The next sign-in uses
  the usual checks.

Identity reporting adds a `pinned` identity, shown as *Server identity: certificate you
trusted*. It ranks like `verified`: the level stays the measured encryption, so a
trusted certificate meets the numbered minimums its encryption reaches, whether or not the
person checked its fingerprint against the administrator's. The
developer flag `--dangerous-insecure-tls` remains a bypass that meets no minimum.

On iPhone, the protected notification snapshot carries the saved fingerprint for its account.
The helper checks the same exact leaf, name, dates and handshake signature before sign-in.
A certificate change retires the matching account’s shared snapshot and native policy generation before the app replaces or removes the pin.
A preview without a pin still uses the helper’s bundled roots; unpinned app sign-in still uses
Apple trust on iPhone and the bundled public roots on Android.

The web cannot do this, because the browser owns TLS; wss:// in the built-in browser,
uploads and link previews are unchanged.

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
