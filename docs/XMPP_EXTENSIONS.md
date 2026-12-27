# Custom XMPP extensions and PEP nodes

This is the wire inventory for Fluux Messenger and its bundled SDK and plugins.
See [Supported XEPs](../SUPPORTED_XEPS.md) for standard protocols. A `urn:xmpp:`
prefix does not make a Fluux identifier an XSF standard. Conversely, a custom
payload can travel inside a standard stanza or PEP node. The linked protocol
pages describe the payloads in detail; links to source identify the readers and
writers for this implementation.

## Fluux stanza extensions

| Identifier | Wire use | Contract and implementation |
| --- | --- | --- |
| `urn:xmpp:fluux:0` | `<notify>` in the `<extensions>` of an XEP-0402 room bookmark. Read and written on the standard `urn:xmpp:bookmarks:1` node, not on a separate node. | [Room notifications](XEP-ROOM_NOTIFICATIONS.md); [bookmark reader](../packages/fluux-sdk/src/core/bookmarkItem.ts) and [publisher](../packages/fluux-sdk/src/core/modules/MUC.ts). |
| `urn:xmpp:fluux:0` | `<quickchat/>` in a room invitation. | [Quick Chat invitations](#quick-chat-invitations); [send](../packages/fluux-sdk/src/core/modules/MUC.ts) and [receive](../packages/fluux-sdk/src/core/modules/Chat.ts). |
| `urn:fluux:mentions:0` | `<mention-all/>` in MUC messages. Fluux sends and recognizes the marker; incoming `@all` text also works without it. | [Room-wide mentions](XEP-MENTION_ALL.md); [Chat](../packages/fluux-sdk/src/core/modules/Chat.ts). |
| `urn:fluux:poll:0` | `<poll>` and `<poll-closed>` in groupchat messages, including archived messages. Clients vote with XEP-0444 reactions. `<poll-results>` is a peer IQ payload, not a room message or PEP node; Fluux answers requests but does not originate them. | [Poll protocol](XEP-POLL_PROTOCOL.md); [Poll](../packages/fluux-sdk/src/core/modules/Poll.ts), [live messages](../packages/fluux-sdk/src/core/modules/Chat.ts), [archive](../packages/fluux-sdk/src/core/modules/MAM.ts). |
| `urn:xmpp:fluux:sas-mca:0` | `<sas-mca>` in a headline message with `no-store`, `no-permanent-store` and `no-copy` hints: the live short-code check for OpenPGP keys (`request`, `answer`, `open`, `cancel`). The hints ask servers not to archive it or keep it for an offline contact; the live-server check observes what a server does. | [Live short-code check](SAS_VERIFICATION.md#appendix-a-live-short-code-check-sas-mca); [SasCheck](../packages/fluux-sdk/src/core/modules/SasCheck.ts) and [exchange](../packages/fluux-sdk/src/core/e2ee/SasExchange.ts). |
| `urn:fluux:easter-egg:0` | `<easter-egg animation="…"/>` in direct or groupchat messages. | [Animation events](#animation-events); [Chat](../packages/fluux-sdk/src/core/modules/Chat.ts). |
| `urn:fluux:forward-quote:0` | XEP-0428 fallback target for a linked quote without a structured forwarded copy. This identifier appears in `for`, not in `xmlns`. | [Forwarded room links](#forwarded-room-links); [writer](../packages/fluux-sdk/src/core/modules/Chat.ts) and [parser](../packages/fluux-sdk/src/core/modules/messagingUtils.ts). |

### Quick Chat invitations

In outgoing XEP-0045 mediated invitations, Fluux places the empty marker inside
`<invite>`, so the room service can pass it on to the invitee:

```xml
<x xmlns="http://jabber.org/protocol/muc#user">
  <invite to="friend@example.com">
    <quickchat xmlns="urn:xmpp:fluux:0"/>
  </invite>
</x>
```

In incoming XEP-0249 direct invitations, Fluux accepts the marker as a sibling
of `<x xmlns="jabber:x:conference">`. On either path it also recognizes a room
whose localpart starts with `quickchat-`, since a room service may strip the
marker. The marker changes how Fluux presents the invitation; it does not
configure the room. Standard MUC configuration makes a Quick Chat private and
non-persistent.

### Animation events

Fluux sends `<easter-egg xmlns="urn:fluux:easter-egg:0" animation="birthday"/>`
with the XEP-0334 `<no-store/>` hint. This is a transient event with no ordinary
message body. The attribute selects the animation; the app's
[slash commands](../apps/fluux/src/commands/registry.ts) show the identifiers it
sends. Receiving the element triggers a direct-chat or room animation event
when `animation` is nonempty. Clients that do not implement it have no text
fallback to display. In direct chats the marker can travel inside the selected
end-to-end encryption envelope, rather than alongside it in cleartext. The
[iOS OpenPGP notification parser](../apps/fluux/src-tauri/nse-openpgp/src/xml.rs)
classifies the decrypted marker as metadata and does not show a message preview.

### Forwarded room links

A linked room quote without a structured copy uses
`<fallback xmlns="urn:xmpp:fallback:0" for="urn:fluux:forward-quote:0">`.
Its `<body start="…" end="…"/>` bounds cover the generated quote and source
link, in Unicode code points with an exclusive end. The reader binds a valid
range to the last XEP-0372 `data` reference for a room message link inside it.
It only hides the generated text when it can show the source; otherwise the
quote and link stay readable. A structured XEP-0297 copy instead uses
`for="urn:xmpp:forward:0"`. Fluux advertises the standard forwarding capability,
not the private quote identifier.

## Fluux private PEP nodes

These nodes belong to the account's own PEP service. A node name identifies a
PubSub collection; a payload namespace identifies the XML in its items. The
first seven nodes use the same string for both. The room read-position
preference has one node per room and uses a shared payload namespace.

Fluux requests persistent items and whitelist access for these writes. This is
server-enforced privacy, not encryption. Saved messages can be sealed, and
verification records are sealed; see their linked contracts. The `+notify`
values below are features in [entity capabilities](../packages/fluux-sdk/src/core/caps.ts),
not additional PEP nodes. The [PubSub router](../packages/fluux-sdk/src/core/modules/PubSub.ts)
and [client bindings](../packages/fluux-sdk/src/core/XMPPClient.ts) deliver events.

| PEP node | Items and use | Discovery or notifications | Contract and implementation |
| --- | --- | --- | --- |
| `urn:xmpp:fluux:appearance:0` | Read and publish `current`, an `<appearance>` snapshot of mode, theme, font size and accent. | Read by IQ; no custom `+notify` feature. | [Appearance](XEP-APPEARANCE.md); [Profile](../packages/fluux-sdk/src/core/modules/Profile.ts). |
| `urn:xmpp:fluux:conversations:0` | Read and publish `current`, a `<conversations>` snapshot of active and archived direct chats. | `urn:xmpp:fluux:conversations:0+notify` | [Conversation sync](XEP-CONVERSATION_SYNC.md); [ConversationSync](../packages/fluux-sdk/src/core/modules/ConversationSync.ts). |
| `urn:xmpp:fluux:ignored-users:0` | Read, publish and retract one `<ignored-users>` item per room, keyed by room JID. | Read by IQ; no custom `+notify` feature. | [Ignored users](XEP-IGNORED_USERS.md); [Ignore](../packages/fluux-sdk/src/core/modules/Ignore.ts). |
| `urn:xmpp:fluux:pinned-conversations:0` | Read and publish `current`, the ordered `<pinned>` shortcut list. | `urn:xmpp:fluux:pinned-conversations:0+notify` | [Pinned conversations](XEP-PINNED_CONVERSATIONS.md); [PinnedConversations](../packages/fluux-sdk/src/core/modules/PinnedConversations.ts). |
| `urn:xmpp:fluux:saved-messages:0` | Read and publish one `<saved>` item containing a forwarded copy or `<sealed>` payload per saved message with an opaque ID. Retract to remove. | `urn:xmpp:fluux:saved-messages:0+notify` | [Saved messages](XEP-SAVED_MESSAGES.md); [SavedMessages](../packages/fluux-sdk/src/core/modules/SavedMessages.ts). |
| `urn:xmpp:fluux:verifications:1` | Read and publish `current`, a `<verifications-data>` payload containing the account's sealed cross-device OpenPGP trust records. | `urn:xmpp:fluux:verifications:1+notify` | [Verification sync](SAS_VERIFICATION.md#cross-device-sync-optional); [verificationSync](../packages/openpgp-plugin/src/verificationSync.ts). |
| `urn:xmpp:fluux:verifications:0` | Read-only migration from the earlier one-key-per-contact format in `<verifications-data>`. Fluux reads it only when the `:1` node is missing or empty and it has not previously adopted that node. | `urn:xmpp:fluux:verifications:0+notify` | [Legacy payload and migration](SAS_VERIFICATION.md#legacy-verification-payload); [verificationSync](../packages/openpgp-plugin/src/verificationSync.ts). |
| `urn:fluux:room-preferences:0:<digest>` | Read and publish one `<setting>` item with the room's explicit On or Off choice for sharing read positions. This never stores a message position. | Explicit bare-account subscription; no room-derived `+notify` feature. An event triggers a fresh read, never consent by itself. | [Room preference wire format](ROOM_READ_MARKERS.md#private-account-storage); [RoomReadPreference](../packages/fluux-sdk/src/core/modules/RoomReadPreference.ts) and [SharedRoomReadMarkers](../packages/fluux-sdk/src/core/modules/SharedRoomReadMarkers.ts). |

## Server and third-party contracts

These identifiers are not Fluux private PEP nodes. Some are command node values
or form fields, not XML namespaces.

| Contract | How Fluux uses it |
| --- | --- |
| HTTP upload retention, `urn:processone:http-upload:retention:0` | Reads the upload service's disco feature and adds a suggested lifetime to an XEP-0363 slot request when the caller opts in. Reads the applied lifetime from the slot; the app treats it as unknown without service advertisement. See [retention](XEP_HTTP_UPLOAD_RETENTION.md) and [Discovery](../packages/fluux-sdk/src/core/modules/Discovery.ts). |
| ejabberd Business Edition Web Push, `p1:push:webpush` and `p1:push` | Web-only. Discovers `<services>` and reads each service's `vapid` and `appid` attributes in `p1:push:webpush`. Registers with `<push>` and unregisters with `<disable>` in `p1:push`; both identify the application and use notification type `webpush` with ID `endpoint#p256dh#auth`. See [WebPush](../packages/fluux-sdk/src/core/modules/WebPush.ts). |
| iOS APNs gateway, `register-push-apns`, `unregister-push-apns`, `unregister-push` | These XEP-0050 command nodes register and remove an installation with the gateway. The node returned by registration is an opaque gateway destination for XEP-0357, not a PEP node on the user's account. See [gateway contract](PUSH_GATEWAY_UNREGISTER.md), [native notification payload](PUSH_PAYLOAD.md), and [Push](../packages/fluux-sdk/src/core/modules/Push.ts). |
| Prosody MUC form field, `{http://prosody.im/protocol/muc}roomconfig_allowmemberinvites` | A data-form field name, not a stanza namespace. To allow occupants to invite others to a Quick Chat, Fluux submits the exact field advertised by the room service, including this Prosody variant. If discovery fails or the field is absent, it omits the setting. See [MUC](../packages/fluux-sdk/src/core/modules/MUC.ts). |
| Open Graph link previews, XHTML `<meta>` inside XEP-0422 `<apply-to>` | Fluux sends and reads the convention shared by Prosody `mod_ogp`, Movim and Gajim. The fastening `id` targets the original message. Its direct children use `http://www.w3.org/1999/xhtml` and `property`/`content` attributes: `og:url`, `og:title`, `og:description`, `og:image`, and `og:site_name`. New stanzas do not wrap them in `<external>`; the SDK still accepts the wrapper from older Fluux builds. The [iOS OpenPGP notification parser](../apps/fluux/src-tauri/nse-openpgp/src/xml.rs) recognizes only direct `<meta>` children and treats them as metadata, not message previews. Fluux sends a `no-store` hint and uses the selected encryption envelope in direct chats. See [writer](../packages/fluux-sdk/src/core/modules/Chat.ts) and [parser](../packages/fluux-sdk/src/core/modules/messagingUtils.ts). |
| Hats management, `urn:xmpp:hats:commands` | XEP-0317 hat payloads use `urn:xmpp:hats:0`. The management commands use XEP-0050 on the room JID with form type `urn:xmpp:hats:commands` and command nodes with that prefix plus `:list`, `:create`, `:destroy`, `:list-assigned`, `:assign` or `:unassign`. Fluux handles one-step and two-step replies. See [MUC](../packages/fluux-sdk/src/core/modules/MUC.ts). |
| Legacy OMEMO, `eu.siacs.conversations.axolotl` | Fluux reads and publishes the historical XEP-0384 0.3 device list at `eu.siacs.conversations.axolotl.devicelist` and per-device bundles at `eu.siacs.conversations.axolotl.bundles:<device-id>`. OMEMO 2 instead uses its standard shared `urn:xmpp:omemo:2:devices` and `urn:xmpp:omemo:2:bundles` nodes. See [OMEMO interoperability](OMEMO_INTEROP.md) and [plugin namespaces](../packages/omemo-plugin/src/namespaces.ts). |

Other standard nodes include avatar data and metadata (XEP-0084), nickname
(XEP-0172), displayed synchronization (XEP-0490), and OpenPGP key publication
and backup (XEP-0373). In particular, account-wide XEP-0490 sync on
`urn:xmpp:mds:displayed:0` is separate from the private per-room choice above
and does not authorize emitting XEP-0333 markers to a room.

### Legacy displayed synchronization payload

Before Fluux 0.17.1, the standard `urn:xmpp:mds:displayed:0` node stored a bare
`<displayed xmlns="urn:xmpp:chat-markers:0" id="…"/>` under the conversation's
bare JID item ID. This is a legacy Fluux use of a standard node, not an XEP-0490
payload. The [IQ reader](../packages/fluux-sdk/src/core/modules/Mds.ts) and
[PEP notification handler](../packages/fluux-sdk/src/core/modules/PubSub.ts)
still accept both shapes. For a legacy item still current on the node, the
[read-sync code](../packages/fluux-sdk/src/core/mdsSideEffects.ts) can republish
the same position in the standard XEP-0490 `<displayed>` wrapper with an XEP-0359
`<stanza-id id="…" by="…"/>` once it confirms the referenced timeline row and
knows which archive issued the ID. The rewrite does not advance the position.

## Internal and test identifiers

`urn:fluux:e2ee-dummy:0` wraps base64 plaintext in `<plain>` in the SDK's
[internal test plugin](../packages/fluux-sdk/src/core/e2ee/DummyPlaintextPlugin.ts).
It provides no encryption, is not registered by the app and is not an
interoperability contract. Local event names, storage keys, discovery fixture
identifiers and XEP-0115 caps node URLs are not custom XML namespaces or PEP nodes.

When adding, changing or retiring a wire identifier, update this inventory and
its feature specification together. Check both send and receive paths (including
archive and older-client reads), the discovery or subscription path, the exact
node and item IDs, privacy, and behavior when a server or client lacks support.
