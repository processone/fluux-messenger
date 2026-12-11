# Proto-XEP: Pinned Conversation Shortcuts via PEP

**Namespace:** `urn:xmpp:fluux:pinned-conversations:0`
**Dependencies:** XEP-0223 (Persistent Storage of Private Data via PubSub), XEP-0060 (Publish-Subscribe)
**Status:** Experimental (client-side implementation)

---

## 1. Introduction

A user can pin conversations (1:1 chats and group chats) in the sidebar and use
the same pins as shortcuts where the app bar is shown. This document describes
how the ordered list is stored as private data so that clients share the same pins.

Pins affect the display order of existing eligible conversations only. They do
not change archive state, bookmarks or auto-join, which keep their own nodes.

## 2. Requirements

- The server MUST support XEP-0163 (PEP) with XEP-0223 publish-options.
- A client SHOULD advertise `urn:xmpp:fluux:pinned-conversations:0+notify` so other devices receive live updates.

## 3. Data model

One PEP item with id `current` holds the whole ordered list; every publish replaces it.

```xml
<item id='current'>
  <pinned xmlns='urn:xmpp:fluux:pinned-conversations:0'>
    <pin jid='alice@example.org' type='chat'/>
    <pin jid='team@conference.example.org' type='room'/>
  </pinned>
</item>
```

- `jid`: the bare JID of the conversation.
- `type`: `chat` or `room`. A reader MUST skip a `pin` with an unknown type, so a later revision can add kinds.
- Order in the element is the order shown in the bar. A reader drops later duplicates of a JID. A client publishes only the types it knows, so a pin of an unknown type is dropped on that client's next publish.

The node is created on first publish with `pubsub#persist_items=true` and `pubsub#access_model=whitelist`.

## 4. Client behaviour

1. After each fresh session the client reads the item once. It publishes nothing before that read has been answered.
2. The client keeps the list it last knew the server held (the base). Edits made here and not yet published are the difference from that base. When the server list differs from the base, the client applies those edits to it: pins added here are kept, pins removed here stay removed, and every other pin follows the server's order. An absent node is seeded from the local list.
3. Edits publish the whole list after a short delay. A list received in a notification is merged the same way and is not published back unless this device's edits remain.
4. If the server refuses the node, the pins stay on the device only.
5. A copy is kept in local storage, scoped to the account, so pins show before the first read answers.
