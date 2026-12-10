# Internal LiveKit calling pilot

**Status: proposed.** Learn how real calls behave by running one-to-one voice and video
between Fluux clients on a self-hosted pilot server. This is not a public release or a
commitment to a protocol for interoperable calls.

## First slice

- Start with two disposable accounts on the managed pilot XMPP domain. Then allowlist
  internal testers on that same domain and test network or VPN. Use the Fluux web app
  in desktop Chromium, served over HTTPS with XMPP over WSS. Qualify a packaged Tauri
  runtime separately before enabling it there; Chromium does not prove that its capture
  prompts, playback or device lifecycle work. Mobile and background ringing are out of scope.
- Put **Voice call** and **Video call** in eligible one-to-one contact chats. Show an
  in-app incoming call with caller, call type, and Accept/Decline. In a call, show the
  connection state, mute, camera control for video, and hang up. Keep calls independent
  of chat navigation. Voice calls never request a camera. On a video call, require an
  explicit camera action before publishing video; a denied camera leaves voice available.
- Ring only a ready pilot session. Return unavailable or busy without leaving a chat
  item. No guest links, federated calling, other XMPP clients, group calls, screen
  sharing, recording, call history or push. Do not advertise Jingle support or fall
  back to sending a join link or ordinary message.

## Split call control from media

| Owner | Responsibility |
| --- | --- |
| Fluux SDK | Use the signed-in XMPP session for a versioned private calling namespace. Discover the configured call service with [`disco#info`](../packages/fluux-sdk/src/core/modules/Discovery.ts). Handle its IQs and typed events in a dedicated module using [existing stanza routing](../packages/fluux-sdk/src/core/stanzaRouting.ts), outside the message and archive paths. Reset discovery and call state when the session changes. |
| Server-side call service | Authenticate requests through the local XMPP server session, not a JID supplied by the app. An ejabberd-local handler is the preferred integration; verify access to bound-session identity and block rules before settling its shape. Own eligibility, call state, deadlines and token issuance. No new user login or XMPP passwords forwarded to the service. |
| Fluux app | Add call entry points to the [direct-chat header](../apps/fluux/src/components/ChatView.tsx) and own a session-scoped call controller above the chat view. Use the [platform-capability model](../apps/fluux/src/platform/capabilities.ts) to hide controls on unqualified runtimes. Keep the LiveKit JavaScript SDK in the app, not in the XMPP SDK. |
| Self-hosted LiveKit | Carry WebRTC media. Start with one dedicated pilot instance and one opaque room per accepted call. Disable implicit room creation (`room.auto_create: false`), set `max_participants` to two, and set short `empty_timeout` and `departure_timeout` values to clean up rooms. Use trusted TLS for signaling and enable TURN/TLS for restricted networks. Qualify both direct media and a forced relay; a successful WSS connection alone does not prove media works. |

Use IQ requests and service-originated IQ events addressed to the exact bound resource
rather than peer chat messages. This keeps private call control out of chat delivery,
carbons, offline storage, archive and push. The implementation must verify those boundaries
on the pilot server. Use the existing authenticated XMPP session rather than adding a
separate web identity or relying on a LiveKit data channel before the callee has joined.

### Call and session rules

1. A pilot client registers a short-lived readiness lease on its bound XMPP resource.
   Only a foreground session can be rung. Both accounts must be allowlisted, on the
   same local domain, contacts and not blocked in either direction. One resource per
   account owns the lease; another tab or device cannot answer or take over. Recheck
   eligibility on invite, accept and token issue; the client flag is not authorization.
2. The service reserves both accounts atomically and sends an invitation with an opaque
   call ID and deadline (start with 30 seconds). Decline, cancel, busy or timeout is
   terminal. Only that callee resource can accept. Simultaneous dials, duplicate IQs and
   late answers must not open another room or revive a terminated call.
3. On accept, allocate the room and let each bound resource fetch only its own join
   credential via a correlated IQ. The service checks that the call is still live.
   The app shows Connecting until both peers are present and media is ready. Request
   media only after the user starts or accepts a call and acceptance is confirmed;
   fail clearly if the microphone is unavailable. Use a bounded join timeout.
4. Switching tabs or windows does not end an active call. On hangup, join failure,
   logout, closing or reloading the app page, or loss of the owner session, stop tracks
   and drop credentials on that client. The service closes the call, signals the peer,
   denies new credentials and closes the room. Session leases and room timeouts cover
   crashes or missing end events. A brief media interruption may recover in the same
   live call; otherwise end it. Do not silently resume capture after the call or XMPP
   session ended.

### Access and privacy

- Start disabled on both the app and server. Limit pilot ingress to the test network
  or VPN, with a separate LiveKit deployment and credentials. Rate-limit invites and
  keep ordinary chat working when the calling service is unavailable.
- Keep LiveKit signing and administrator credentials server-side. Mint join-only tokens
  with explicit short TTLs, the assigned room and opaque participant identity, and only
  microphone/camera publication as appropriate, plus subscription. Explicitly deny data
  and screen sharing. Keep tokens in memory, not in chat, persistent storage, or any
  client/server logs including stanza consoles and LiveKit proxy logs.
- Pin a LiveKit release that supports self-hosted `token_revocation` and enable it;
  it is off by default. Keep revocation records longer than the join credentials,
  including refreshed ones. On teardown stop token issuance, explicitly remove the
  participants with a revocation cutoff that covers recently refreshed credentials,
  then close the room. Verify old tokens neither rejoin nor recreate it. Never reuse
  a room ID or rely on TTL to disconnect an active call. To stop the pilot immediately,
  disable call control and stop or isolate the dedicated media service, including TURN
  and media traffic. Verify active calls end and old credentials cannot reconnect while
  disabled.
- Calls are encrypted in transit, **not end-to-end encrypted** in this pilot. The media
  server can access the call. Tell testers before they join, use non-sensitive content,
  and do not imply that chat encryption also protects calls. Record timings, connection
  path and coarse failure reasons only; keep no audio or video recordings or credentials.

## Build and decide

1. **Media and operations spike:** use disposable accounts and the proposed deployment
   path to prove Chromium capture, remote playback, direct UDP and forced TURN/TLS. Verify
   available HTTPS/WSS, certs and network reachability, and rehearse the isolated kill
   switch. Confirm the authenticated XMPP hook and that private IQs can be redacted.
   Verify the room controls and opt-in revocation on the pinned LiveKit release. Do not
   use an existing production account or enable calling for ordinary users.
2. **Call service and SDK:** agree on the private contract and state transitions. Test
   authorization, timeouts, races and redaction against the chosen local XMPP integration;
   keep JWT generation and room administration server-side. Only then wire the call UI
   and media controller to it; keep the opt-in flag off in normal builds.
3. **Internal trial:** run the following gates with two real Fluux clients on disposable
   accounts. Use fake devices for deterministic browser UI checks, but real cameras and
   microphones for media qualification. Retain build/server versions and sanitized
   observations for each run. Do not enable the tester cohort until every gate passes.

| Gate | Look for |
| --- | --- |
| Voice and video | Both people hear each other. Video is visible at both ends after each opts in. Mute, camera off and hangup work; voice does not request camera, and refusal of camera permission does not kill voice. |
| Routing and reliability | In ten scripted accepted calls spanning voice/video, same and separate networks, direct UDP and forced TURN/TLS, at least nine have usable two-way audio within five seconds of acceptance (permissions already granted). Confirm the selected route from connection stats and explain every failure. These are pilot targets, not a service-level promise. |
| No unintended calls | Decline, cancel, timeout, busy, duplicate/late events and a second resource neither start capture nor produce a second call. A blocked contact, unlisted account, other domain, old client or unsupported server/runtime cannot ring or receive credentials. Ordinary chat still works; no archive, push or unread effects. |
| Failure and cleanup | An active call continues when a tester switches tabs or windows. Deny microphone, interrupt the network, reload or close the app page and log out. Both sides recover within the same active call or reach a terminal state; tracks and resources are released. Exercise stale and refreshed token replay and the kill switch, including an already active call and a reconnect attempt. |

Review connection success, setup time, relay usage and failure reasons at the end of the
trial. Stop and fix access, privacy or teardown failures even if media looks good. Use the
results to decide whether to qualify a packaged desktop client or revisit Jingle
interoperability. Group calls remain planned on the LiveKit SFU. The experiment does
not decide which public protocol to use.

References: [LiveKit deployment](https://docs.livekit.io/transport/self-hosting/deployment/),
[access tokens and grants](https://docs.livekit.io/frontends/reference/tokens-grants/),
[self-hosted room and revocation settings](https://github.com/livekit/livekit/blob/v1.14.0/config-sample.yaml),
[encryption](https://docs.livekit.io/transport/encryption/), and Fluux
[platform regression coverage](PLATFORM_REGRESSIONS.md).
