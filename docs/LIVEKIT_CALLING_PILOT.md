# Internal LiveKit calling pilot

**Status: proposed.** Learn how one-to-one voice and video behave between Fluux clients
on a self-hosted pilot server. The clients handle ringing; a small issuer creates each
call's media room and issues join credentials. This is not a public release or a choice
of interoperable calling protocol.

## First slice

- Start with one pair of disposable accounts on the managed pilot XMPP domain. For a
  supervised follow-up, allowlist internal test accounts on that same domain and test
  network or VPN. Use desktop Chromium over HTTPS with XMPP over WSS. Qualify Tauri
  separately before enabling it. Mobile and background ringing are out of scope.
- Put **Voice call** and **Video call** in eligible one-to-one contact chats. Show the
  caller and call type with Accept/Decline, and show connection state, mute, camera control
  for video and hang up while connected. Voice never requests camera access. For video,
  each participant explicitly enables their camera; denying camera access leaves voice
  available. Switching chats, tabs or windows does not end an active call.
- No guest links, federation, other XMPP clients, group calls, screen sharing, recording,
  call history or push. Do not advertise Jingle or fall back to a chat message or join link.

## Responsibilities

| Owner | Responsibility |
| --- | --- |
| Fluux SDK | Use the signed-in XMPP session and [existing stanza routing](../packages/fluux-sdk/src/core/stanzaRouting.ts) for private IQs. Send call actions to the peer's full JID, and request join credentials separately from the trusted issuer. Keep both out of chat and archive paths. |
| Fluux app | Add call entry points to the [direct-chat header](../apps/fluux/src/components/ChatView.tsx). Keep the call state with the signed-in session, above the chat view, and use the LiveKit JavaScript SDK for media. Hide pilot controls on unqualified [platforms](../apps/fluux/src/platform/capabilities.ts). |
| Token issuer | Authenticate the requester using the bound local XMPP session, not a JID supplied by the app. Check the pilot allowlist, create a room for the first valid request from the pair, and return only the requester's join credential. Do not route invitations, track ringing or acceptance, or forward passwords. |
| Self-hosted LiveKit | Carry WebRTC media. Use trusted TLS for signaling and enable TURN/TLS for restricted networks. Disable implicit room creation (`room.auto_create: false`), limit rooms to two participants, and set short `empty_timeout` and `departure_timeout` values. |

An enabled pilot session advertises a private calling feature through
[Entity Capabilities (XEP-0115)](https://xmpp.org/extensions/xep-0115.html). Resolve
feature support with `disco#info` for the contact's current online resources. Ring only
when exactly one resource advertises and resolves the feature, addressing that full JID.
If none qualify or more than one does, show unavailable and send no invite. Do not fall
back to the bare JID. Capability discovery selects a destination; it is not authorization.
The recipient rings only in the foreground and only if the routed sender is an
allowlisted contact who is not blocked.

Use private IQs for invite, accept, decline, cancel, and end, with an opaque call ID and
local expiry. An acknowledgment is not acceptance. Match replies to the live call and
expected resource; ignore duplicate or late replies. Verify that these IQs do not enter
chat history, carbons, offline storage, or push. Do not send credentials to the peer.

After an explicit accept, each client asks the issuer for its own token and connects to
LiveKit. Request capture only then. The app ends locally on decline, cancel, expiry,
hangup, failed join, logout, page reload/close, or loss of the owner session. Stop tracks
and discard credentials without waiting for the peer. Send the end event if still
connected; use a bounded disconnect timeout on the other client. Do not silently resume
capture after the call or XMPP session ends.

The issuer does not verify that the callee accepted. Pair-scoped authorization limits
who may join; it does not turn a client decision into a server-enforced one. Keep the
first rehearsal to one supervised pair and one call at a time. Server readiness leases,
atomic reservation, centralized busy or race handling, and invite rate limits are
follow-up work only if the trial warrants it.

## Access and cleanup

- Keep the client flag and issuer off by default. Limit access to the pilot network or
  VPN. Use a dedicated LiveKit deployment and server-side credentials. On the first
  valid token request, bind the new opaque call ID to the two allowlisted accounts and
  create exactly one two-person room. Both members use that same room regardless of
  who requests first. Reject a different pair for that ID, and never accept a client-supplied
  room name. Store the assignment for token issuance only, not for call coordination.
- Issue short-lived, join-only tokens scoped to one room and an opaque participant ID.
  Allow subscription and only microphone or camera publication as appropriate. Deny
  data and screen sharing. Keep tokens out of storage, chat and logs, including stanza
  consoles and proxy logs. Ordinary chat must still work when calling is unavailable.
- LiveKit closes an unused or vacated room using the configured timeouts; no operator
  joins the normal call flow. The issuer stops issuing after a short join window, and
  does not mint against or recreate a room that has closed. Keep used call IDs retired
  for the pilot. With implicit room creation disabled, old tokens cannot reopen the
  closed room. A token can still be valid before closure; TTL alone does not end a call.
- Pin a release with self-hosted `token_revocation` and enable it. Keep revocation entries
  longer than issued or refreshed credentials. Reserve forced participant removal for
  moderation or a pilot shutdown. Block further issuance for affected rooms and remove
  connected participants with a revocation cutoff covering refreshed tokens.
- To stop the pilot, disable the issuer and stop or isolate the dedicated media service,
  including TURN. Confirm that active calls end and old credentials cannot reconnect.
  Tell testers the server can access the call: transport is encrypted, but the pilot
  is not end-to-end encrypted. Use non-sensitive content and retain no audio or video.

## First rehearsal and follow-up

1. Set up the isolated LiveKit instance, the issuer and the two disposable accounts.
   Verify the room controls, trusted endpoints and credential redaction before using them.
2. In two real Fluux clients, place a voice call, then a video call. Confirm two-way
   audio, opt-in video, mute and hangup. Switch tabs during an active call. Try decline
   or timeout and verify neither client starts capture. Verify no invite goes out if
   the peer has no capable session or has two. Verify both participants reach the same
   room, a nonmember cannot get a token, and LiveKit closes the room without an operator.
   Check that old tokens (including refreshed ones) and repeated token requests cannot
   reopen it.
3. Try a call on a restricted network and confirm the TURN/TLS route in connection
   stats. Try denied permissions, a disconnect and the pilot shutdown. Check that calls
   end cleanly when recovery fails and no media remains active. Before adding any
   allowlisted testers, fix access, privacy or teardown failures.

This is a hands-on rehearsal, not a scripted reliability gate. Note setup time, direct
or relayed path, permission friction and failure reasons without saving sensitive content.
Use what the trial shows to decide whether to qualify a packaged desktop client, harden
call coordination or revisit Jingle interoperability. Group calls remain planned on the
LiveKit SFU. The experiment does not decide which public protocol to use.

References: [LiveKit deployment](https://docs.livekit.io/transport/self-hosting/deployment/),
[access tokens and grants](https://docs.livekit.io/frontends/reference/tokens-grants/),
[self-hosted room and revocation settings](https://github.com/livekit/livekit/blob/v1.14.0/config-sample.yaml),
[encryption](https://docs.livekit.io/transport/encryption/), and Fluux
[platform regression coverage](PLATFORM_REGRESSIONS.md).
