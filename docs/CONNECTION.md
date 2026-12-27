# Connection Schemes

This document describes how Fluux Messenger connects to XMPP servers, including the server field formats, the TCP proxy architecture, and the resolution logic for each platform.

## Overview

Fluux supports two connection paths:

| Platform            | Transport                     | Proxy                              |
|---------------------|-------------------------------|------------------------------------|
| **Native apps** (Tauri desktop, iOS, Android) | Native TCP/TLS via Rust proxy | WebSocket ↔ TCP proxy on localhost |
| **Web**             | WebSocket (RFC 7395)          | None: direct WebSocket to server   |

In native apps, a Rust-based proxy translates between WebSocket framing (used by the xmpp.js client library) and traditional TCP XMPP framing. This allows native TCP and TLS connections without browser restrictions. For experimental mobile setup and platform limitations, see [Android development](ANDROID_DEVELOPMENT.md) and [iOS development](IOS_DEVELOPMENT.md).

## Server Field Formats

Surrounding whitespace is trimmed from the login JID before validation, connection,
and remembering the account. The password is used exactly as entered.

The server field in the login screen accepts several formats. Native endpoint parsing is centralized in the Rust proxy (`parse_server_input()` in `apps/fluux/src-tauri/src/xmpp_proxy/dns.rs`).

| Format             | Example                       | Behavior                                  |
|--------------------|-------------------------------|-------------------------------------------|
| *(empty)*          |                               | Domain extracted from JID, then resolved  |
| Domain only        | `process-one.net`             | XEP-0156 discovery, with platform fallbacks |
| Domain + port      | `chat.example.com:5222`       | Direct connect, STARTTLS                  |
| Domain + port 5223 | `chat.example.com:5223`       | Direct connect, direct TLS                |
| `tls://` URI       | `tls://chat.example.com:5223` | Direct TLS, skip SRV                      |
| `tls://` no port   | `tls://chat.example.com`      | Direct TLS, default port 5223             |
| `tcp://` URI       | `tcp://chat.example.com:5222` | STARTTLS, skip SRV                        |
| `tcp://` no port   | `tcp://chat.example.com`      | STARTTLS, default port 5222               |
| WebSocket URL      | `wss://chat.example.com/ws`   | Direct WebSocket, skips discovery         |

### Scheme details

- **`tls://`**: Direct TLS connection (the TLS handshake happens immediately on connect, before any XMPP traffic). Default port: 5223.
- **`tcp://`**: Plain TCP connection with STARTTLS upgrade (the connection starts unencrypted, then upgrades to TLS via the XMPP STARTTLS mechanism). Default port: 5222.
- **`host:port`** (no scheme). Port 5223 is treated as direct TLS, any other port as STARTTLS. This is a convenience shorthand when you know the port but don't want to type a scheme.
- **`wss://`** or **`ws://`**. WebSocket URL passed directly to xmpp.js; sign-in does not use the TCP proxy. Useful when the server exposes a native WebSocket endpoint. With No minimum, a native app whose reconnect over this URL fails with a non-terminal error can fall back to the proxy for the JID domain (see [Reconnection](#reconnection)).
- Schemes are case-insensitive: `Tcp://`, `TLS://` or `WSS://` behave like their lowercase forms. The SDK's `connect` lowercases these four schemes before choosing a transport (`normalizeServerScheme()`), and the login screen saves the address in that form. The login field also turns off keyboard capitalization and autocorrect.

### Port heuristic for bare `host:port`

When only `host:port` is specified (no scheme), the proxy infers the connection mode from the port number:

- Port **5223** → Direct TLS (this is the conventional XMPP-over-TLS port)
- Any other port → STARTTLS

To override this heuristic, use an explicit `tls://` or `tcp://` scheme.

## SRV Resolution

When the server field is empty or contains a bare domain (no port, no scheme), the proxy performs DNS SRV resolution per [RFC 6120](https://www.rfc-editor.org/rfc/rfc6120):

1. **`_xmpps-client._tcp.{domain}`**. Direct TLS (XEP-0368). If found, connects with direct TLS to the resolved host and port.
2. **`_xmpp-client._tcp.{domain}`**. STARTTLS. If found, connects with STARTTLS to the resolved host and port.
3. **Fallback**. If no SRV records are found, connects to `{domain}:5222` with STARTTLS (the standard XMPP client port per RFC 6120).

The TLS-first order means servers that publish `_xmpps-client` SRV records will get direct TLS connections without any user configuration.

## TCP Proxy Architecture

In native apps, TCP/TLS connections flow through a local WebSocket-to-TCP proxy:

```
xmpp.js ──WebSocket──► localhost:PORT ──TCP/TLS──► XMPP server
         (RFC 7395)    (Rust proxy)    (RFC 6120)
```

The proxy handles:

1. **Framing translation**. Converts between RFC 7395 WebSocket framing (`<open/>`, `<close/>`) and traditional TCP stream framing (`<stream:stream>`, `</stream:stream>`).
2. **Namespace rewriting**. Rewrites `<stream:features>` and `<stream:error>` to standalone XML with explicit `xmlns` attributes, since the WebSocket framing model doesn't have a parent `<stream:stream>` element to declare `xmlns:stream`.
3. **TLS/STARTTLS**. Handles direct TLS connections and STARTTLS upgrades natively in Rust (see below).
4. **SRV resolution**. Performs DNS SRV lookups to find the correct host and port.

### STARTTLS Negotiation

The proxy performs STARTTLS negotiation transparently on behalf of xmpp.js. This is necessary because xmpp.js cannot perform STARTTLS over WebSocket connections (its `canUpgrade()` guard returns false for non-TCP sockets).

When connecting to a STARTTLS endpoint (port 5222 or `tcp://`), the proxy:

1. Opens a plain TCP connection to the XMPP server
2. Sends `<stream:stream>` and reads the server's `<stream:features>`
3. Verifies the server offers `<starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>`
4. Sends `<starttls/>` and waits for `<proceed/>`
5. Upgrades the TCP socket to TLS using rustls

After the upgrade, the connection is handled identically to a direct TLS connection. xmpp.js never sees the STARTTLS exchange, it connects to `ws://127.0.0.1:PORT` and starts a normal XMPP session. The local WebSocket hop is treated as secure by xmpp.js (localhost exemption).

```
xmpp.js ──WebSocket──► Rust proxy ──[STARTTLS negotiation]──► TLS ──► XMPP server
         (plaintext     (localhost)   (transparent to client)          (encrypted)
          but local)
```

### FAST exchange lifecycle

The private `FastExchange` in `core/fastServerProof.ts` owns one state at a time:

| State | Next step |
|-------|-----------|
| `preparing` | The request is written, entering `awaiting-reply`. SASL2 replies sent before it are ignored. |
| `awaiting-reply` | A success enters `verifying-proof`; a failure enters `failure-received`. |
| `verifying-proof` | A valid responder proof enters `verified`; missing or invalid proof enters `refused`. |
| `verified` | SDK callbacks run, xmpp.js applies the success, then queued session traffic is released. |
| `failure-received` | A declined token permits password fallback; another server failure enters `failed`. |
| `refused` | The sign-in ends without password fallback and tries to remove the refused token. |
| `failed` | The sign-in ends without password fallback; a temporary authentication failure keeps the token. |
| `retired` | The stream ended or the SDK discarded the client. Late callbacks cannot revive the exchange. |

Unexpected traffic before a success refuses the exchange. Traffic behind the success
stays queued until its proof and inline session setup are applied. A retirement drops
queued traffic and pending SDK callbacks. Proof completion rechecks the state after
asynchronous verification and between callbacks, so a callback that retires the
exchange also stops subsequent callbacks and inline application.

### Reconnection

With No minimum, when the connection drops, the SDK's reconnection logic:

1. Retries the endpoint the session last used. When that transport uses the native proxy, the running proxy is used without asking the native side for a new one.
2. If that cached proxy endpoint fails with a non-terminal error, restarts the proxy for the same target and retries once.
3. If a direct WebSocket fails in a native app with a non-terminal error, falls back to the proxy and keeps using it for the rest of the session. The proxy target is the server the user signed in with, or the JID domain when that server was an explicit WebSocket URL.
4. Attempts Stream Management session resumption (XEP-0198) if state is available.

Terminal errors, such as refused authentication or a resource conflict, end the attempt without a fallback. A numbered minimum instead starts a fresh native listener for every reconnect and never falls back (see [Connection Resolution](#connection-resolution)). An account with a saved server pin (native apps) never uses a WebSocket either: every sign-in and reconnect goes through the native proxy, and a *Server key changed* or legacy *Certificate changed* refusal ends automatic reconnection.

The session keeps the requested server and authentication parameters separately from the resolved transport: its WebSocket URL and whether it uses the native proxy. An explicitly supplied loopback WebSocket URL remains a direct WebSocket transport. Every proxy start uses the requested server, or the JID domain for an explicit WebSocket request, and goes through the full resolution path. A proxy listener stays bound to the target it was started for. A No minimum sign-in or reconnect reuses a running listener only when it was also started under No minimum for the same target and the same account. Any other listener, for another target such as the previous account's server or for a numbered minimum, is stopped and replaced. Neither the sign-in fallback nor the reconnect fallback goes through a listener set up for a previous endpoint.

### Resending after a resumption

Each reconnect uses a new xmpp.js client. The stanzas the old client sent without
an acknowledgement are kept in memory and handed to the new one. When the server
resumes the session, its `h` says which of them it received. Fluux resends only
the messages it did not receive, once, and sets its sent count to `h`. Requests
and presence are not replayed, nor is a console message with an unusable
address. A session that is not resumed, because the server refused it or enabled
a new one through Bind 2, starts with an empty queue and count, because the client
cannot tell what the old session received.

Two cases cannot be resent automatically. After a refused resumption Fluux does
not know what the server received, and resending could duplicate a message. After
a page reload the queue of unacknowledged stanzas is gone, because it is never
written to storage. In both cases the conversation shows the message as not
delivered, with a Retry button that rebuilds it from the saved history and reuses
its id. Across a reload only each message's id, address and position in the
session are kept, in session storage: when the session resumes, the server's
`h` says which of them arrived. When it does not resume, all of them are marked,
and an archived copy of a message that did arrive removes the mark. A message
whose saved copy already has an archive id or a server's own error keeps it, and a
server's error shown but not yet saved is saved in place of the mark. Each record
stays in session storage until the history holds the mark or that error, so another
reload or a failed write reports it again. A Retry cancels a mark still waiting
and keeps the record until Stream Management holds the new attempt, so a reload
while it is being prepared still shows the message as not delivered. A Retry that
is refused, or written on a session without Stream Management, keeps its record:
the next connection or page load marks the message again, and an archived copy
removes the mark if it did arrive. A manual disconnect marks nothing.

### Receiving after a tab crash

Web Stream Management acknowledgements stop before the first message still
waiting for decryption or a local message write. Stanzas handled later cannot
move that count past the pending message. When stanzas arrive in the same read as
`<enabled/>`, the client waits for the fresh stream's counter reset before
handling them. A stream close or parse error in that read does not overtake
messages already parsed. When a recovery gap closes, Fluux sends an updated
acknowledgement even if the server sent no new request. A first incoming
message, including a reply to a locally sent message, needs saved conversation
metadata that includes the arrival so the app can find the body and recover
unread state after reload. Saving an outgoing preview is not enough. Chat
arrivals share the normal throttled metadata snapshot and wait for it to commit.
A failed snapshot that can release acknowledgements gets one delayed retry.
A flush cannot repeat the failed snapshot early. A newer structural change can
still flush immediately; if that write fails, the original timer retries the
latest snapshot. Account reloads prefer a readable queued retry and otherwise
use the last valid saved copy. A switch that cannot read either copy does not
save its empty fallback over the account's data. One delayed, account-scoped
read can unblock a live connection, and a new transport can try again before
replay. A successful same-account reload preserves pending stream work and
applies only the draft edits made while saves were blocked, including clears.
Managed chat arrivals count against the restored unread state. Restored chat
previews keep their position but withhold content until the account's retraction
ledger and matching cache rows have been checked. A cache tombstone still counts
when its ledger record has been compacted. A later successful ledger read checks
any previews still waiting, and a failed cache check gets one delayed retry.
While the check is pending, older arrivals cannot reorder the sidebar, and an
archive refresh cannot reveal another copy of the message being checked.
Accepted corrections and decrypted content match the hidden copy, including
any archive ID it learned while waiting, and only appear after verification.
If a newer preview takes its place, the account snapshot retains the outgoing
source until recovery saves the checked body and attachment. Resolution checks
cached archive identities before using a lower-tier retry reference, and defers
when the archive read fails. When the retry copy is the only selected target,
a confirmed pending record can cover a failed deletion write without dropping
the acknowledgement. Recovery does not insert the original while that deletion
is pending. A deletion or delivery confirmation must share a stanza or origin
ID with the retained source before it can remove that source. This also applies
when cleanup resumes after a failed rewrite, without the old tab's marker. A
reused client ID alone does not settle a retry. The stream-management marker
still stores only the message ID and destination.
Cleanup for an inactive account also updates the saved copy if its queued
snapshot cannot serialize or commit, while keeping the edit for the retry.
Chat and room retractions wait for a durable deletion or a durable pending
record. Chat replay checks the current archive before publishing a candidate
with a lower-tier reference. A failed lookup gets one delayed retry; an
inconclusive history read does not publish or save the page. A previous miss
does not authorize deletion: the transaction that writes a staged tombstone
checks for higher-tier matches first. When a compatible cached target lacked
an archive ID, the transaction saves the newly learned ID with its tombstone.
If the transaction saves the arriving row itself, acknowledgement needs the
saved chat metadata but not a second row write. A detached date page records
gaps against the cache before writing a landing tombstone. Both paths redact
Saved entries for the committed target without waiting for republication.
Chat previews and cache reads also apply pending deletions that name the
exact archive ID. The pending record stays on
disk until the verified ledger entry commits. A correction that has already
committed does not wait for a separate display check to be acknowledged.
If the ledger cannot be read, queued arrivals share one retry and stay hidden
until the read succeeds. If the retry fails, they stay unacknowledged so the
server can replay them. Search cleanup does not delay acknowledgement. Rejected
retractions and arrivals discarded by intentional chat or room removal do not
block later acknowledgements. A failed authoritative write leaves the gap open
for server replay. Messages that are intentionally memory-only are handled at
in-memory acceptance; Fluux never writes their payload to session storage.

Fluux checkpoints the exact acknowledgement count before sending it. Session
snapshots also stop at the recoverable count. After a renderer crash without an
unload save, a reload uses the checkpoint only if it belongs to the same session
and is ahead of the snapshot. The checkpoint neither extends the resumption
window nor changes the outgoing queue.

### Stream Management resumption window

The client asks the server to keep a dropped session resumable for
`streamManagementMaxSeconds` (default 600; `XMPPClientConfig` / `XMPPProvider`
prop, positive integer, invalid values are rejected at construction). The app
sets it per platform: 86,400 s (provisional) in the native iOS/iPadOS app, 600 s
everywhere else, including iOS browsers.

The window in force is the smaller of that request and the server's `max`. A
missing or malformed `max` means 600 s (capped at the request), and every new
session resets the previous grant. The window starts when the connection is
interrupted (socket loss, sleep, reload), is not extended by later reads, saves
or failed reconnects, and a session is resumable only while `elapsed < window`.
A verified-live connection or a successful resumption clears the interruption.
Persisted records carry the window and interruption time; records without them
keep their original ten minutes. Storage stays best-effort, and the real
duration still depends on the server's retention.

## Connection Resolution

With No minimum, a domain target first tries XEP-0156 WebSocket discovery via
`https://{domain}/.well-known/host-meta.json`, then `https://{domain}/.well-known/host-meta`
if JSON yields no usable WebSocket endpoint. A configured `ConnectOptions.fallbackWebSocketUrl`
is tried only when discovery produces no endpoint, including when discovery fails. A discovered
endpoint always wins. A `wss://` or `ws://` server value is explicit and skips discovery;
the connection log explains this skip.

After those shared steps, the platform paths differ:

- On web, the last fallback is the synthesised `wss://{domain}/ws` URL.
- In native apps, a discovered or configured WebSocket endpoint is tried first. If it fails,
  or if neither exists, the native TCP/TLS proxy performs SRV resolution.

An account with a trusted certificate (see [Certificates you trust](TLS_TRUST_POLICY.md#certificates-you-trust)) also skips WebSocket discovery, the configured fallback and the WebSocket step: it signs in over native direct TLS or STARTTLS only, an explicit `wss://` address is refused, and a failing native start is not recovered by a WebSocket.

A supported native app uses Level 1 for accounts new to that installation. It
keeps existing choices, including implicit No minimum for known legacy accounts.
If you enter a WebSocket address, the form offers No minimum before attempting
sign-in. It never changes your choice or sends credentials over WebSocket under
a numbered floor.

A numbered minimum (desktop, and mobile builds that report the level) bypasses WebSocket discovery and fallback. Every sign-in,
session restore and reconnect uses a fresh native direct TLS or STARTTLS attempt;
explicit WebSocket endpoints and unavailable native enforcement are refused instead
of weakening the requirement. The measured TLS gate runs before authentication,
stream resumption or buffered messages can leave the proxy. See
[Desktop minimum enforcement](TLS_TRUST_POLICY.md#desktop-minimum-enforcement) and
[Mobile enforcement](TLS_TRUST_POLICY.md#mobile-enforcement).

Serving the discovery document through a redirect is an ordinary configuration. Readable redirect
chains may use at most two hops; where browsers hide redirect targets, discovery delegates one follow
to the browser and requires the reported final URL to remain HTTPS. Loops, insecure targets, and
over-budget chains produce no discovered endpoint, allowing the applicable fallback above to take over.

The `tls://` and `tcp://` schemes are not usable on web. If specified (e.g., from saved settings), the SDK falls back to WebSocket discovery using the JID domain.

### Discovery diagnostics

When discovery yields no WebSocket endpoint, the connection log lists the outcome for each
host-meta URL attempted and names the selected fallback: a configured URL, a guessed URL,
or native TCP/SRV. It distinguishes a document with no usable secure WebSocket endpoint from
an HTTP error, timeout, unreadable or unparsable document, rejected redirect, or failed request.
Known redirect rejection reasons are included; failures hidden by the browser remain request
failures.

New desktop log files, verbose output, and XMPP console diagnostic events identify WebSocket
endpoints by scheme, host, and non-default port. They omit URL usernames, passwords, paths,
query strings, and fragments. The connection still uses the original URL. Older logs are not
rewritten. The XMPP console export also includes raw XMPP traffic; review it before sharing.

For web clients fetching host-meta across origins, the discovery responses must include
`Access-Control-Allow-Origin` allowing the origin serving Fluux. A failed browser request may
mean a network error or a CORS restriction; the log identifies CORS as a possibility, not a
confirmed cause. Check the browser's developer console and the server's response headers to
distinguish them.

If discovery finds no endpoint, at least one document read fails, and the fallback connection
also fails to connect, the login error includes a discovery hint with the domain and the final attempted
WebSocket URL or native TCP target. This supplements the connection error; the connection log
contains the individual discovery outcomes. Documents read successfully with no usable endpoint
do not by themselves trigger this hint.

A server authentication refusal does not show the discovery hint: the authentication endpoint
was reached. Discovery details remain in the connection log. Authentication entries identify
each actual FAST-token or password attempt and its SASL mechanism, distinguish SASL/SASL2
refusals from stream-level refusals, and record successful verification without including secrets.
A successful FAST-token login does not validate a supplied password; native apps save that
password to the keychain only after password authentication succeeds.

## Debug Flags

| Flag                      | Storage        | Effect                                       |
|---------------------------|----------------|----------------------------------------------|
| `fluux:disable-tcp-proxy` | `localStorage` | Force WebSocket mode in native apps (skip proxy) |

Set via browser console: `localStorage.setItem('fluux:disable-tcp-proxy', 'true')`.
A numbered minimum fails closed when this flag disables its required native route.

## Files

| File                                                | Role                                                                       |
|-----------------------------------------------------|----------------------------------------------------------------------------|
| `apps/fluux/src-tauri/src/xmpp_proxy/`              | Rust proxy: parsing, SRV resolution, TCP/TLS bridging, framing translation |
| `apps/fluux/src-tauri/src/xmpp_proxy/commands.rs`    | Tauri commands: `start_xmpp_proxy(server, minimum_level?, account?)`, `stop_xmpp_proxy()`            |
| `packages/fluux-sdk/src/core/modules/Connection.ts` | SDK connection module: proxy lifecycle, reconnection, WebSocket fallback   |
| `apps/fluux/src/i18n/locales/en.json`               | UI placeholder and hint text for the server field                          |

The native `minimum_level` argument is optional (`minimumLevel` in frontend IPC).
Omitting it or passing zero retains No minimum; values 1–3 require the corresponding
shared TLS policy. Unsupported values are rejected, not treated as No minimum.

### Connection error categories

Connection errors expose a stable `errorKind` alongside the existing `error` message
in the connection store, `useConnection()`, `useConnectionStatus()`, and
`connection:status` error events. Clearing an error clears its category as well.
`ConnectionError` carries its category in `kind`, including for rejected connection
promises. Use `classifyConnectionError(error)` on the original caught value to
prefer this category; text parsing remains available for unstructured legacy errors
and native bridge close reasons. Display wording is independent of routing and
credential-retention decisions.
