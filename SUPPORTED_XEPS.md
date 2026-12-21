# Supported XEPs

This document lists the XMPP Extension Protocols (XEPs) and related RFCs supported or planned in Fluux. Keep the XEP entries in sync with [the DOAP file](fluux-messenger.doap) and run `npm run check:xeps` to verify them.

## IETF RFCs

| RFC                                                       | Name                | Status        | Notes                                                                                                                                               |
|-----------------------------------------------------------|---------------------|---------------|-----------------------------------------------------------------------------------------------------------------------------------------------------|
| [RFC 6120](https://datatracker.ietf.org/doc/html/rfc6120) | XMPP Core           | ✅ Implemented | TCP binding with STARTTLS, direct TLS, SASL authentication, XML streams, stanzas. Web uses xmpp.js over WebSocket; desktop also supports native TCP |
| [RFC 6121](https://datatracker.ietf.org/doc/html/rfc6121) | XMPP IM             | ✅ Implemented | Instant messaging, presence, roster management                                                                                                      |
| [RFC 7622](https://datatracker.ietf.org/doc/html/rfc7622) | XMPP Address Format | ✅ Implemented | JID parsing and validation                                                                                                                          |
| [RFC 7395](https://datatracker.ietf.org/doc/html/rfc7395) | XMPP over WebSocket | ✅ Implemented | WebSocket transport for browser connectivity. Desktop Rust proxy bridges WebSocket (RFC 7395) framing to native TCP (RFC 6120) framing              |
| [RFC 5122](https://datatracker.ietf.org/doc/html/rfc5122) | XMPP URI Scheme     | ✅ Implemented | Deep linking support for `xmpp:` URIs - opens conversations and joins rooms from external links; `?subscribe` opens Add contact, `?message` reaches a room (Join button, no automatic join) or person, and `;body=` fills the draft, never sent                                                     |
| [RFC 7590](https://datatracker.ietf.org/doc/html/rfc7590) | Use of TLS in XMPP  | ✅ Implemented | WSS for WebSocket connections, direct TLS and STARTTLS for native TCP connections (desktop), HTTPS for XEP-0156 discovery                           |

## Connection & Stream

| XEP                                                   | Name                                            | Status        | Notes                                                                                                       |
|-------------------------------------------------------|-------------------------------------------------|---------------|-------------------------------------------------------------------------------------------------------------|
| [XEP-0156](https://xmpp.org/extensions/xep-0156.html) | Discovering Alternative XMPP Connection Methods | ✅ Implemented | Auto-discovers WebSocket endpoint via host-meta (HTTPS-only for security)                                   |
| [XEP-0198](https://xmpp.org/extensions/xep-0198.html) | Stream Management                               | ✅ Implemented | Session resumption, message delivery reliability, ack tracking                                              |
| [XEP-0199](https://xmpp.org/extensions/xep-0199.html) | XMPP Ping                                       | ✅ Implemented | Responds to server/contact pings, uses ping for connection liveness checks                                  |
| [XEP-0202](https://xmpp.org/extensions/xep-0202.html) | Entity Time                                     | ✅ Implemented | Responds to queries; queries contacts and displays local time in chat header and contact popover            |
| [XEP-0280](https://xmpp.org/extensions/xep-0280.html) | Message Carbons                                 | ✅ Implemented | Sync messages across multiple connected clients                                                             |
| [XEP-0352](https://xmpp.org/extensions/xep-0352.html) | Client State Indication                         | ✅ Implemented | Inactive while the app is hidden or in the background, so the server can hold back presence and chat states |
| [XEP-0368](https://xmpp.org/extensions/xep-0368.html) | SRV Records for XMPP over TLS                   | ✅ Implemented | Desktop: SRV lookup for `_xmpps-client._tcp` (direct TLS) and `_xmpp-client._tcp` (STARTTLS) via Rust proxy |
| [XEP-0386](https://xmpp.org/extensions/xep-0386.html) | Bind 2.0                                         | ✅ Implemented | Inline resource binding within SASL2, with Stream Management enabled inline                                  |
| [XEP-0388](https://xmpp.org/extensions/xep-0388.html) | Extensible SASL Profile (SASL2)                  | ✅ Implemented | Modern authentication with inline features (bind2, FAST). Falls back to SASL1 if server doesn't support it  |
| [XEP-0484](https://xmpp.org/extensions/xep-0484.html) | Fast Authentication Streamlining Tokens (FAST)   | ✅ Implemented | Token-based reconnection without password (14-day client cap; keychain on iOS, localStorage on web and desktop, injectable storage in Node; HT-SHA-256-NONE) |

## Service Discovery

| XEP                                                   | Name                  | Status        | Notes                                                                                                            |
|-------------------------------------------------------|-----------------------|---------------|------------------------------------------------------------------------------------------------------------------|
| [XEP-0030](https://xmpp.org/extensions/xep-0030.html) | Service Discovery     | ✅ Implemented | disco#info queries, server feature discovery on connect                                                          |
| [XEP-0059](https://xmpp.org/extensions/xep-0059.html) | Result Set Management | ✅ Implemented | Pagination for MAM queries                                                                                       |
| [XEP-0092](https://xmpp.org/extensions/xep-0092.html) | Software Version | 🟡 Partial | The admin panel queries the server for its software name and version |
| [XEP-0115](https://xmpp.org/extensions/xep-0115.html) | Entity Capabilities   | ✅ Implemented | Feature discovery, capability hash, PEP notifications, client identification from caps node with device tooltips |

## Account & Registration

| XEP                                                   | Name                 | Status        | Notes                             |
|-------------------------------------------------------|----------------------|---------------|-----------------------------------|
| [XEP-0077](https://xmpp.org/extensions/xep-0077.html) | In-Band Registration | 🟡 Partial     | Password change from profile view |

## Roster & Presence

| XEP                                                   | Name                              | Status        | Notes                                                                             |
|-------------------------------------------------------|-----------------------------------|---------------|-----------------------------------------------------------------------------------|
| [XEP-0084](https://xmpp.org/extensions/xep-0084.html) | User Avatar                       | ✅ Implemented | PEP-based avatar display, publishing (256×256 JPEG with crop/resize), and removal |
| [XEP-0153](https://xmpp.org/extensions/xep-0153.html) | vCard-Based Avatars               | ✅ Implemented | Legacy avatars with [validated caching](packages/fluux-sdk/src/utils/avatarCache.ts) |
| [XEP-0172](https://xmpp.org/extensions/xep-0172.html) | User Nickname                     | ✅ Implemented | Publish, retrieve, and clear own nickname via PEP                                 |
| [XEP-0191](https://xmpp.org/extensions/xep-0191.html) | Blocking Command                  | ✅ Implemented | Block/unblock JIDs, fetch blocklist, push notifications                           |
| [XEP-0012](https://xmpp.org/extensions/xep-0012.html) | Last Activity                     | ✅ Implemented | Lazy query of offline contact last activity with caching, negative caching, and auto-invalidation on presence |
| [XEP-0319](https://xmpp.org/extensions/xep-0319.html) | Last User Interaction in Presence | ✅ Implemented | Idle time display and publishing                                                  |

## Messaging

| XEP                                                   | Name                         | Status        | Notes                                                                                                                      |
|-------------------------------------------------------|------------------------------|---------------|----------------------------------------------------------------------------------------------------------------------------|
| [XEP-0085](https://xmpp.org/extensions/xep-0085.html) | Chat State Notifications     | ✅ Implemented | Typing notifications on state changes for 1:1 and MUC (new room bursts only below 300 occupants)                                                     |
| [XEP-0359](https://xmpp.org/extensions/xep-0359.html) | Unique and Stable Stanza IDs | ✅ Implemented | Message deduplication using stanza-id and origin-id                                                                        |
| [XEP-0490](https://xmpp.org/extensions/xep-0490.html) | Message Displayed Synchronization | ✅ Implemented | Syncs the last-read position for 1:1 chats and MUC rooms across devices via a private PEP node (`urn:xmpp:mds:displayed:0`); forward-only by archive order, with local fallback when PEP is unavailable |
| [XEP-0393](https://xmpp.org/extensions/xep-0393.html) | Message Styling              | ✅ Implemented | Bold, italic, strikethrough, monospace, block quotes                                                                       |
| [XEP-0426](https://xmpp.org/extensions/xep-0426.html) | Character counting in message bodies | ✅ Implemented | Counts Unicode code points for message references and fallback ranges |
| [XEP-0428](https://xmpp.org/extensions/xep-0428.html) | Fallback Indication          | ✅ Implemented | Used with message replies, and to mark the quote and link a forward adds                                                                         |
| [XEP-0444](https://xmpp.org/extensions/xep-0444.html) | Message Reactions            | ✅ Implemented | Emoji reactions on messages in 1:1 and MUC                                                                                 |
| [XEP-0461](https://xmpp.org/extensions/xep-0461.html) | Message Replies              | ✅ Implemented | Reply-to with quoted preview and fallback body                                                                             |
| [XEP-0308](https://xmpp.org/extensions/xep-0308.html) | Last Message Correction      | ✅ Implemented | Edit last sent message with validation                                                                                     |
| [XEP-0424](https://xmpp.org/extensions/xep-0424.html) | Message Retraction           | ✅ Implemented | Delete own messages with sender verification                                                                               |
| [XEP-0425](https://xmpp.org/extensions/xep-0425.html) | Message Moderation           | ✅ Implemented | Room moderation with v0/v1 broadcasts and archive tombstones; see [Messaging](README.md#messaging) for the moderation workflow and Spam display policy                                             |
| [XEP-0363](https://xmpp.org/extensions/xep-0363.html) | HTTP File Upload             | ✅ Implemented | File upload with drag-and-drop, progress indicator, automatic service discovery                                            |
| [XEP-0066](https://xmpp.org/extensions/xep-0066.html) | Out of Band Data             | ✅ Implemented | File URL sharing with thumbnails                                                                                           |
| [XEP-0245](https://xmpp.org/extensions/xep-0245.html) | The /me Command              | ✅ Implemented | Action messages displayed in italic with sender name                                                                       |
| [XEP-0264](https://xmpp.org/extensions/xep-0264.html) | Jingle Content Thumbnails    | ✅ Implemented | Thumbnail element (`urn:xmpp:thumbs:1`) used with OOB file sharing, without a Jingle dependency                            |
| [XEP-0446](https://xmpp.org/extensions/xep-0446.html) | File Metadata Element        | ✅ Implemented | Original image/video dimensions for proper layout reservation                                                              |
| [XEP-0422](https://xmpp.org/extensions/xep-0422.html) | Message Fastening            | 🟡 Partial     | Link previews with OGP metadata attached to messages                                                                       |
| [XEP-0203](https://xmpp.org/extensions/xep-0203.html) | Delayed Delivery             | ✅ Implemented | Offline message timestamps                                                                                                 |
| [XEP-0297](https://xmpp.org/extensions/xep-0297.html) | Stanza Forwarding            | ✅ Implemented | Used by Message Carbons, and to forward a room or one-to-one message to a one-to-one chat as a structured copy, with the quote marked as its XEP-0428 fallback; advertises `urn:xmpp:forward:0` |
| [XEP-0313](https://xmpp.org/extensions/xep-0313.html) | Message Archive Management   | ✅ Implemented | History fetch for 1:1 chats and MUC rooms with scroll-up lazy loading, IndexedDB caching with MAM fallback, RSM pagination |
| [XEP-0431](https://xmpp.org/extensions/xep-0431.html) | Full Text Search in MAM      | ✅ Implemented | Search on server: detected from the `urn:xmpp:fulltext:0` feature on the account, query sent in the `{urn:xmpp:fulltext:0}fulltext` MAM field for chats and rooms |
| [XEP-0441](https://xmpp.org/extensions/xep-0441.html) | Message Archive Management Preferences | ✅ Implemented | Privacy settings show and update the archiving default. The SDK reads and writes per-JID exceptions |
| [XEP-0333](https://xmpp.org/extensions/xep-0333.html) | Chat Markers | 🟡 Partial | Opt-in displayed positions in verified private rooms below 20 occupants; one default-off switch per room, direct-chat markers are planned. See [room read positions](docs/ROOM_READ_MARKERS.md) |
| [XEP-0334](https://xmpp.org/extensions/xep-0334.html) | Message Processing Hints     | ✅ Implemented | `<store/>` for room read positions; `<no-store/>` hint for transient messages (Quick Chat rooms), chat states and reactions                                    |
| [XEP-0357](https://xmpp.org/extensions/xep-0357.html) | Push Notifications           | ✅ Implemented | iOS: APNs token registered with a push app server (XEP-0050 command), then enabled on the user's server on every fresh session; the notification shows the contact name, or the room name and the occupant's nick |

## PubSub & PEP

| XEP                                                   | Name                                          | Status        | Notes                                                                                                                |
|-------------------------------------------------------|-----------------------------------------------|---------------|----------------------------------------------------------------------------------------------------------------------|
| [XEP-0060](https://xmpp.org/extensions/xep-0060.html) | Publish-Subscribe                             | 🟡 Partial     | PubSub event handling for avatars, nicknames, bookmarks, and settings                                                |
| [XEP-0163](https://xmpp.org/extensions/xep-0163.html) | Personal Eventing Protocol                    | ✅ Implemented | PEP notifications for avatars (XEP-0084), nicknames (XEP-0172), bookmarks (XEP-0402), appearance settings (XEP-0223), read markers (XEP-0490) |
| [XEP-0223](https://xmpp.org/extensions/xep-0223.html) | Persistent Storage of Private Data via PubSub | ✅ Implemented | Private PEP storage for appearance settings, conversation list sync, pinned conversation shortcuts, and per-room ignored users                      |

## Multi-User Chat (MUC)

| XEP                                                   | Name                        | Status        | Notes                                                                                                       |
|-------------------------------------------------------|-----------------------------|---------------|-------------------------------------------------------------------------------------------------------------|
| [XEP-0045](https://xmpp.org/extensions/xep-0045.html) | Multi-User Chat             | 🟡 Partial     | Join/leave rooms, messaging, occupant list with presence tooltips, roles/affiliations, voice requests and moderator approvals, mediated invitations |
| [XEP-0054](https://xmpp.org/extensions/xep-0054.html) | vCard-temp                  | 🟡 Partial     | Room avatar retrieval and display, contact vCard info in popover (full name, org, email, country)           |
| [XEP-0317](https://xmpp.org/extensions/xep-0317.html) | Hats                        | 🟡 Partial     | Custom role badges in occupant panel and messages, hat management UI (define, assign, unassign via ad-hoc commands) |
| [XEP-0392](https://xmpp.org/extensions/xep-0392.html) | Consistent Color Generation | ✅ Implemented | Deterministic colors for avatars, nicknames, and hat badges based on identifier                             |
| [XEP-0249](https://xmpp.org/extensions/xep-0249.html) | Direct MUC Invitations      | ✅ Implemented | Receive room invitations with Accept/Decline in Events view                                                 |
| [XEP-0372](https://xmpp.org/extensions/xep-0372.html) | References                  | ✅ Implemented | @mention notifications with position-based highlighting                                                     |
| [XEP-0398](https://xmpp.org/extensions/xep-0398.html) | User Avatar to vCard-Based Avatars Conversion | ✅ Implemented | MUC occupant avatars via vCard conversion                                                     |
| [XEP-0402](https://xmpp.org/extensions/xep-0402.html) | PEP Native Bookmarks        | ✅ Implemented | Room bookmarks with autojoin, custom extension for the room notification level: Mentions only, All messages or Off ([spec](docs/XEP-ROOM_NOTIFICATIONS.md))                               |
| [XEP-0421](https://xmpp.org/extensions/xep-0421.html) | Anonymous Unique Occupant Identifiers | ✅ Implemented | Stable occupant identifiers for anonymous MUC rooms                                             |
| [XEP-0486](https://xmpp.org/extensions/xep-0486.html) | MUC Avatars | 🟡 Partial | Uses room discovery and configuration changes to load verified cached or vCard images for joined rooms |

## End-to-End Encryption

| XEP                                                   | Name                                          | Status        | Notes                                                                                                                                                |
|-------------------------------------------------------|-----------------------------------------------|---------------|------------------------------------------------------------------------------------------------------------------------------------------------------|
| [XEP-0373](https://xmpp.org/extensions/xep-0373.html) | OpenPGP for XMPP (OX)                        | ✅ Implemented | Multi-key public-key publication and retrieval via PEP node (`urn:xmpp:openpgp:0:public-keys`), secret key backup (XEP-0223 private node), and unverified-keyset status when a verified contact announces an additional active key |
| [XEP-0374](https://xmpp.org/extensions/xep-0374.html) | OpenPGP for XMPP Instant Messaging (OX-IM)   | ✅ Implemented | `<signcrypt>` envelope for 1:1 and MUC messages; processes incoming payload extensions from compatible clients (corrections, replies and fallbacks, receipts, markers, chat states); send-policy negotiation; MAM history decryption; capability discovery via caps (`urn:xmpp:openpgp:im:0`, advertised only while OpenPGP is enabled) |
| [XEP-0384](https://xmpp.org/extensions/xep-0384.html) | OMEMO Encryption | 🟡 Partial | Experimental OMEMO 2 and legacy OMEMO for one-to-one desktop chats. Off by default; opt in from Settings → Encryption → OMEMO. No rooms, web or mobile. See [interoperability](docs/OMEMO_INTEROP.md). |
| [XEP-0380](https://xmpp.org/extensions/xep-0380.html) | Explicit Message Encryption                   | ✅ Implemented | `<encryption>` element appended to outgoing encrypted messages so legacy clients display a meaningful fallback                                        |
| [XEP-0454](https://xmpp.org/extensions/xep-0454.html) | OMEMO Media Sharing                           | 🟡 Partial     | `aesgcm://` URIs (AES-256 key + IV in the URL fragment) for encrypted file attachments, carried in OpenPGP, OMEMO 2 or a standalone legacy OMEMO message in direct chats |

## Administration

| XEP                                                   | Name                   | Status        | Notes                                                        |
|-------------------------------------------------------|------------------------|---------------|--------------------------------------------------------------|
| [XEP-0004](https://xmpp.org/extensions/xep-0004.html) | Data Forms             | ✅ Implemented | Dynamic form rendering for admin commands                    |
| [XEP-0050](https://xmpp.org/extensions/xep-0050.html) | Ad-Hoc Commands        | ✅ Implemented | Command execution with multi-step flows                      |
| [XEP-0133](https://xmpp.org/extensions/xep-0133.html) | Service Administration | ✅ Implemented | Admin panel for user management, server stats, announcements |

## Project Information

| XEP                                                   | Name               | Status        | Notes                                                                             |
|-------------------------------------------------------|--------------------|---------------|-----------------------------------------------------------------------------------|
| [XEP-0453](https://xmpp.org/extensions/xep-0453.html) | DOAP Usage in XMPP | ✅ Implemented | Machine-readable project description with supported XEPs (`fluux-messenger.doap`) |

## Planned XEPs

The following XEPs are planned for future implementation:

| XEP                                                   | Name                      | Category  |
|-------------------------------------------------------|---------------------------|-----------|
| [XEP-0184](https://xmpp.org/extensions/xep-0184.html) | Message Delivery Receipts | Messaging |

## Custom Extensions

Fluux uses custom extensions across several namespaces:

### Bookmark Extensions (`urn:xmpp:fluux:0`)

- **Room notification preferences**: Stored in XEP-0402 bookmark extensions to enable per-room notification settings (mentions only, all messages or off), see [XEP-ROOM_NOTIFICATIONS](docs/XEP-ROOM_NOTIFICATIONS.md)
- **@all mentions**: Room-wide mention indicator (`urn:fluux:mentions:0`) for notifying all participants
- **Quick chat marker**: `<quickchat xmlns="urn:xmpp:fluux:0"/>` element included in MUC invitations to indicate the room is a temporary quick chat (non-persistent, auto-destroys when empty)

### Polls (`urn:fluux:poll:0`)

Reaction-based polls for MUC rooms, built on top of XEP-0444 (Message Reactions) and XEP-0428 (Fallback Indication). A `<poll>` element carries the question and options; votes are cast as reactions, and a `<poll-closed>` element finalizes results. See [docs/XEP-POLL_PROTOCOL.md](docs/XEP-POLL_PROTOCOL.md) for the full protocol.

| Element                            | Purpose                                                                |
|------------------------------------|------------------------------------------------------------------------|
| `<poll xmlns="urn:fluux:poll:0">`         | Poll definition (question, options, single/multiple choice, hidden results) |
| `<poll-closed xmlns="urn:fluux:poll:0">`  | Closes a poll and snapshots the final tally                            |
| `<poll-results xmlns="urn:fluux:poll:0">` | Aggregated vote counts                                                 |

### Private PEP Storage (XEP-0223)

| Namespace                            | Purpose                                                                                                            |
|--------------------------------------|--------------------------------------------------------------------------------------------------------------------|
| `urn:xmpp:fluux:appearance:0`        | Theme and appearance settings sync across devices                                                                  |
| `urn:xmpp:fluux:conversations:0`     | Conversation list sync (active and archived 1:1 conversations) with debounced publishing and merge-on-reconnect    |
| `urn:xmpp:fluux:ignored-users:0`     | Per-room ignored users list, stored as one PEP item per room                                                       |
| `urn:xmpp:fluux:pinned-conversations:0` | Pinned conversation shortcuts in the app bar: one private item holding the ordered list, published only after the first read; see [XEP-PINNED_CONVERSATIONS](docs/XEP-PINNED_CONVERSATIONS.md) |
| `urn:xmpp:fluux:saved-messages:0`     | Saved messages: one private item per message holding a XEP-0297 forwarded copy, synced to every client; sealed to the account's own OpenPGP key while it is on, see [XEP-SAVED_MESSAGES](docs/XEP-SAVED_MESSAGES.md) |
| `urn:xmpp:fluux:verifications:1`     | Cross-device sync of every verified key of each contact; private PEP node (`accessModel=whitelist`), signed and encrypted to own key |
| `urn:xmpp:fluux:verifications:0`     | Earlier one-key-per-contact verification node; read once to migrate when the `:1` node is absent, never written    |

### Other

| Namespace                | Purpose                                                           |
|--------------------------|-------------------------------------------------------------------|
| `urn:fluux:easter-egg:0` | Easter egg animations triggered by specific message content       |

## ejabberd Business Edition Extensions

Fluux supports the following proprietary extensions from ejabberd Business Edition:

| Extension        | Namespace                     | Status        | Notes                                                                                                                                                                                   |
|------------------|-------------------------------|---------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Web Push (VAPID) | `p1:push` / `p1:push:webpush` | ✅ Implemented | VAPID service discovery, browser push subscription via W3C Push API, registration with XMPP server. Enables OS-level notifications when the browser tab is closed (web only, not Tauri) |
