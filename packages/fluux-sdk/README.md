# @fluux/sdk

A headless SDK for building XMPP chat applications. The core is framework-agnostic, with React bindings provided out of the box.

## Design principles

My approach is to apply reactive application design pattern to Fluux Messenger, using a reactive layered architecture (three tiered).

```
┌─────────────┐      state      ┌─────────────┐     events      ┌─────────────┐
│     UI      │ ←─────────────→ │     SDK     │ ←─────────────→ │ XMPP Server │
│ (Reactive)  │    commands     │   (State    │    stanzas      │             │
│             │                 │   Container)│                 │             │
└─────────────┘                 └─────────────┘                 └─────────────┘
```

The SDK acts as a state container and protocol abstraction layer, exposing the application state to the UI through reactive subscriptions and accepting commands through a clean API.

In other words, the SDK handles XMPP protocol translation, transforming user commands into state change commands (that may or may not require sending stanzas) and server events into state updates. If I manage to make this rights, the UI should be a pure function of this state, never speaking XMPP directly.

This is not a utopia. Most GUI applications are designed with such architectural patterns (some use MVC, MVVM, reactive design, etc).

Fluux SDK push the cursor to the maximum to decouple as much as possible UI from XMPP and the SDK is a tool for that.

## Headless Client Design

The SDK is designed as a **headless XMPP client**. This means it handles all XMPP protocol complexity internally, exposing only a clean, simple API to your application.

Tauri hosts should register the native OS plugin (`tauri_plugin_os::init()`) so the SDK can identify Android and iOS clients as mobile. Without the plugin, a Tauri host is identified as desktop. Browsers and headless Node consumers do not need a native plugin.

### Signal Flow

```
┌─────────────────────────────────────────────────────────────────┐
│                        Your Application                          │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│   User Action ──────► SDK Hook ──────► XMPP Protocol            │
│   (click send)        (sendMessage)    (stanza sent)            │
│                                                                  │
│   UI Update ◄──────── Store Update ◄── XMPP Event               │
│   (new message)       (addMessage)     (message received)       │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

**Inbound (App → SDK → XMPP Server)**:
- Your app calls SDK actions based on user interactions (e.g., `sendMessage()`, `joinRoom()`)
- The SDK translates these into XMPP protocol operations
- Your app never constructs XMPP stanzas directly

**Outbound (XMPP Server → SDK → App)**:
- The SDK receives XMPP events and updates Zustand stores atomically
- Your app subscribes to store changes via hooks and re-renders automatically
- Your app never parses XMPP stanzas directly

### What This Means for Your App

| Your App Does | SDK Handles |
|---------------|-------------|
| Call `sendMessage(to, body)` | Build message stanza, handle carbons, store sent message |
| Call `connect(options)` | WebSocket discovery, authentication, session resumption |
| Read `messages` from store | MAM queries, caching, deduplication, sorting |
| Read `contacts` from store | Roster management, presence aggregation, avatar loading |

### Automatic Background Operations

The SDK performs many operations automatically without app intervention:

- **Cache loading**: Messages load from IndexedDB instantly when switching conversations
- **Archive loading**: [MAM Catch-Up Strategy](../../docs/MAM_CATCHUP.md) describes background and on-demand history loading, including restoration on a new or cleared profile
- **Scroll pagination**: Older messages load via MAM when scrolling up through history
- **Presence**: Contact presence updates flow into the store automatically
- **Reconnection**: Exponential backoff reconnection with session resumption
- **Stream Management**: Message reliability via XEP-0198

Your app just renders what's in the stores—no orchestration needed.

### Comparing fingerprints and starting verification

A host can compare fingerprints out of band without starting a plugin flow.
Read the available identities with `await manager.listPeerIdentities(peer)` and
optionally show the account’s own fingerprint with
`await manager.getOwnFingerprint(protocolId)`. After the user confirms a
match over a trusted channel, record the decision with
`await manager.setIdentityTrust(protocolId, peer, identity.id, 'verified')`
if `verified` is in the identity’s `allowedDecisions`. The adapter owns how
that decision is applied and stored.

`plugin.getVerificationMethods()` is synchronous and lists only interactive
flows that the plugin can start with `await plugin.startVerification(peer, method)`.
The method signatures and verification types are unchanged. Web OpenPGP,
Sequoia OpenPGP, and OMEMO advertise no interactive methods. In particular,
consumers should not offer `fingerprint` or `fingerprint-compare` as interactive
choices. An unadvertised method ID rejects with permanent
`verification-method-unsupported`; it does not change trust.

New adapters can return an empty list and reject all starts if they do not
implement an interactive flow. The signatures stay required so existing SDK
consumers can still call them on `E2EEPlugin`. Identity listing, per-identity
trust decisions, and other optional hooks remain independent capabilities.
For conformance, register an adapter factory and its expected capabilities in
[`encryptionPluginContract.test.ts`](../../apps/fluux/src/utils/encryptionPluginContract.test.ts).
The common suite uses the SDK host with isolated storage and in-process PEP.
The Sequoia fixture exercises the TypeScript adapter through a disposable
IPC stand-in, not the Rust backend or OS keychain.

### Displaying device trust for stored encrypted messages

OMEMO can authenticate a message before the user has decided whether to trust
its sender's device. The SDK stores the recovered content and its
`securityContext.authenticatedDevice`, not a copy of the ciphertext to retry.
`E2EEManager.getMessageTrust(securityContext)` checks the original device and
fingerprint against local trust records. It works offline after the plugin
registers and does not fetch keys, re-decrypt the message, or rewrite the stored
context. Refresh it when `onConversationSecurityChanged` reports the device's
address or `null` (all conversations). If the plugin or a matching decision is
unavailable, an authenticated device is shown as untrusted. Messages without
an authenticated device keep their stored assessment. OpenPGP messages that
still need a signature check continue to use deferred decryption.

### Checking direct-chat attachment support before upload

For an encrypted file with a caption, `sendMessage` returns the file ID. If the contact needs legacy OMEMO, the SDK emits two outgoing messages with distinct IDs. A failed caption can be retried independently. Low-level callers of `encryptOutbound` can opt in by passing `{ attachmentCaption }` as the third argument and must send any returned `payload.separateCaption` as a separate encrypted stanza after the file.

Call `await manager.checkAttachmentEligibility({ kind: 'direct', peer })` on
the active account's `E2EEManager`. It follows the same protocol selection as
`encryptOutbound`, including host preference and explicit overrides. It does
not send a message, open an encryption conversation, establish or advance an
OMEMO session, publish verification data, or accept a recipient identity.

| Result | What it means |
| --- | --- |
| `supported` | The selected encrypted routes support attachment content. Continue applying normal upload protection and send checks. |
| `unsupported` | A selected route cannot carry the attachment. |
| `unresolved` | The SDK could not establish attachment support. Examples include unreadable discovery, a known unavailable signing key, no eligible recipients, a replaced account, or a plugin without the optional check. The result can include the plugin's error code. Do not retry unencrypted. |
| `not-encrypted` | No encrypted strategy was selected, or the user explicitly forced plaintext. This is not permission to upload or send in cleartext; apply the normal plaintext policy. |

Discovery can send read requests for OpenPGP recipient keys, OMEMO 2 and legacy
PEP device lists for the contact and account, and the bundles needed for route
selection. OpenPGP does not persist holds from the advisory snapshot; normal
sends still refresh and persist them. OMEMO may refresh observed device metadata and read existing session
records without using them to encrypt. A usable bundle is only a candidate:
creating a session, wrapping keys, and verifying the final recipient set still
happen at send time. Discard the result if the client switches accounts. Use
`onAttachmentEligibilityInvalidated` to discard the approval if the peer's
routes or the connection change before a slot or transfer. Also invoke any
synchronous route guard supplied to the check's optional second argument
before each handoff; it can reject a snapshot invalidated by a later plugin
refresh without a notification. An explicit plaintext choice remains valid
only while that same account's override stays active. Keep the normal checks immediately before transfer and again when sending.

## Architecture

The SDK is designed with a layered architecture:

- **Core** (`src/core/`) - Framework-agnostic XMPP client, handlers, and types
- **Stores** (`src/stores/`) - Zustand stores (can be used with any framework)
- **Hooks** (`src/hooks/`) - React hooks (convenience wrappers)
- **Provider** (`src/provider/`) - React context provider

> **Future Framework Support**: The core and stores are framework-agnostic and could be wrapped
> with Vue composables or Svelte stores. Plans for `@fluux/sdk-vue` and `@fluux/sdk-svelte`.

## Bundle Structure

The SDK is split into focused bundles for optimal tree-shaking:

| Bundle | Import Path | Description | Use Case |
|--------|-------------|-------------|----------|
| **Full** | `@fluux/sdk` | Complete SDK with React | React apps (default) |
| **React** | `@fluux/sdk/react` | Provider + hooks only | Smaller React bundle |
| **Core** | `@fluux/sdk/core` | XMPPClient, its exposed stores, and types | Bots, CLI, other frameworks |
| **Stores** | `@fluux/sdk/stores` | Separate Zustand store instances | Standalone state access |

### React Apps

```tsx
// Option 1: Full bundle (includes everything)
import { XMPPProvider, useConnection, useChat } from '@fluux/sdk'

// Option 2: Separate imports (smaller bundles, same API)
import { XMPPProvider, useConnection, useChat } from '@fluux/sdk/react'
import { getBareJid, generateConsistentColorHex } from '@fluux/sdk'
```

### Headless Usage (Bots, CLI, Non-React)

Import `XMPPClient` and its stores from `@fluux/sdk/core`. The standalone
`@fluux/sdk/stores` entry point has separate instances that the core client
does not update.

Activating a room starts reading its ignore list from the server. Edits through
`ignoreStore` take effect locally right away, but sync does not publish or retract
an unread list. After a successful read it applies the pending edits by identifier
and keeps unrelated server entries. `client.ignore.fetchIgnoredUsersForRoom`
rejects failed reads instead of returning an empty list. Handle that error before
building a replacement. The direct `setIgnoredUsers` and `removeIgnoredUsers`
methods read the room before replacing or retracting its whole item; use store
edits to merge by identifier:

```typescript
import { XMPPClient, roomStore, ignoreStore } from '@fluux/sdk/core'

const client = new XMPPClient()
await client.connect({ jid: 'bot@example.com', password: 'secret', server: 'example.com' })
await client.rooms.joinRoom('room@conference.example.com', 'bot')

// Activating the room starts loading its list; the list arrives later.
roomStore.getState().setActiveRoom('room@conference.example.com')
ignoreStore.subscribe(({ ignoredUsers }) => console.log(ignoredUsers))

// On a command, edit the local list and let the SDK sync it.
function ignoreSpammer() {
  ignoreStore.getState().addIgnored('room@conference.example.com', {
    identifier: 'spammer@example.com',
    displayName: 'Spammer'
  })
}
```

```typescript
import { XMPPClient, connectionStore, chatStore } from '@fluux/sdk/core'

// Create client and connect
const client = new XMPPClient()
await client.connect({
  jid: 'bot@example.com',
  password: 'secret',
  server: 'example.com'
})

// Send a message through the client API
const recipient = 'user@example.com'
await client.messages.sendMessage(recipient, 'Hello from bot!')

// Read the connection status and messages from the stores the client updates
const status = connectionStore.getState().status
const messages = chatStore.getState().messages.get(recipient) ?? []
```

FAST authentication tokens persist in `localStorage` in browsers and in
process memory in Node. To keep tokens across Node process restarts, pass a
synchronous `FastTokenStorageAdapter` when constructing the client and set
`rememberSession: true` when connecting:

```typescript
import { XMPPClient, type FastTokenStorageAdapter } from '@fluux/sdk/core'

const fastTokenStorage: FastTokenStorageAdapter = {
  getToken: (jid) => persistentTokens.get(jid) ?? null,
  setToken: (jid, token) => persistentTokens.set(jid, token),
  deleteToken: (jid) => persistentTokens.delete(jid),
}

const userAgentId = persistentSettings.get('xmpp-user-agent-id') ?? crypto.randomUUID()
persistentSettings.set('xmpp-user-agent-id', userAgentId)
const client = new XMPPClient({ fastTokenStorage, userAgentId })

await client.connect({
  jid: 'bot@example.com',
  password: 'secret',
  server: 'example.com',
  rememberSession: true,
})
```

Here, `persistentTokens` is the application's synchronous database or
key-value store. `userAgentId` must be the same UUID each time the process
starts because the server binds FAST tokens to it. Use
`createInMemoryFastTokenStorage()` when an isolated, non-persistent store is
preferable to the shared Node default. Treat persisted tokens as credentials:
restrict access to them and never include them in logs.

A token sign-in completes only when the server's success proves that it knows
the token (the HT-SHA-256-NONE responder message). When that proof is missing,
undecodable or wrong, the connection fails with an error named
`FastServerProofError`: nothing in the success is applied, the session is not
reported online or resumed, and the password is not sent on that stream. The
SDK deletes the stored token, so the next connection signs in with the
password. When the storage adapter cannot delete it, the error says so and its
`tokenRemoved` is false; the next connection may then offer the same token
again. A token the server declines (`not-authorized` or `credentials-expired`
in the SASL namespace) is deleted and the password is tried on the same stream.
Any other failure the server answers the token with ends the connection the
same way, with an error named `FastTokenFailureError` whose `condition` is the
server's SASL condition, or null when it gave none in the SASL namespace: the
password is not sent and the token is deleted. The exception is
`temporary-auth-failure`, which says the server could not check the token at
that moment, not that it is wrong: the token is kept and `tokenRemoved` is
false, so the next connection offers it again.

For explicit logout, call `disconnect({ invalidateFastToken: true })`. The SDK
attempts to remove the local token synchronously and requests server-side
invalidation. It counts server invalidation only when the server's FAST
responder proof verifies. Logout still disconnects if either operation fails.
The promise rejects with `FastTokenLogoutError` only when neither operation
succeeds, so callers can report that credential cleanup was not confirmed even
though the connection is already closed.

## Installation

```bash
npm install @fluux/sdk react zustand xstate @xstate/react
```

The SDK requires the following peer dependencies:

| Package | Version | Purpose |
|---------|---------|---------|
| `react` | ≥18.0.0 | React hooks and provider |
| `zustand` | ≥5.0.0 | State management |
| `xstate` | ≥5.0.0 | Presence state machine |
| `@xstate/react` | ≥6.0.0 | React bindings for XState |

## Quick Start

```tsx
import { XMPPProvider, useConnection, useChat, useRoster } from '@fluux/sdk'

// Wrap your app with the provider
function App() {
  return (
    <XMPPProvider debug={true}>
      <MyChat />
    </XMPPProvider>
  )
}

// Use hooks in components
function MyChat() {
  const { status, connect, disconnect } = useConnection()
  const { conversations, activeMessages, sendMessage } = useChat()
  const { contacts } = useRoster()

  // ... your UI
}
```

## Hooks API

### `useConnection()`

```typescript
const {
  status,           // 'disconnected' | 'connecting' | 'online' | 'reconnecting' | 'error'
  jid,              // Current JID or null
  error,            // Error message or null
  reconnectAttempt, // Current reconnect attempt number
  reconnectIn,      // Seconds until next reconnect
  presenceShow,     // Current presence: 'online' | 'away' | 'dnd' | 'offline'
  statusMessage,    // Custom status message or null
  connect,          // See useConnectionActions() for the authenticated result
  disconnect,       // () => Promise<void>
  cancelReconnect,  // () => void
  setPresence,      // (show?, status?) => Promise<void>
} = useConnection()
```

The connection actions and their return values are documented in
[`useConnectionActions()`](src/hooks/useConnectionActions.ts).

### `useChat()`

Manages 1:1 chat conversations. **Auto-fetches** messages from cache and MAM when a conversation becomes active—your app just renders what's in the store.

```typescript
const {
  // State
  conversations,          // Conversation[] - Active conversations sorted by last activity
  archivedConversations,  // Conversation[] - Archived conversations
  activeConversationId,   // string | null - Active conversation ID
  activeConversation,     // Conversation | null - Active conversation object
  activeMessages,         // Message[] - Messages in active conversation
  activeTypingUsers,      // string[] - JIDs currently typing
  drafts,                 // Map<string, string> - Draft messages per conversation
  supportsMAM,            // boolean - Whether server supports message archive
  activeMAMState,         // MAMQueryState | null - Archive query state

  // Actions
  sendMessage,            // (to, body, type?, replyTo?, attachment?) => Promise<string>
  setActiveConversation,  // (id: string | null) => void
  markAsRead,             // (conversationId: string) => void
  archiveConversation,    // (id: string) => void
  unarchiveConversation,  // (id: string) => void
  sendChatState,          // (to, state: 'composing' | 'paused', type?) => Promise<void>
  sendReaction,           // (to, messageId, emojis: string[]) => Promise<void>
  sendCorrection,         // (conversationId, messageId, newBody, attachment?) => Promise<void>
  retractMessage,         // (conversationId, messageId) => Promise<void>
  setDraft,               // (conversationId, text) => void
  getDraft,               // (conversationId) => string | undefined
  clearDraft,             // (conversationId) => void
  fetchOlderHistory,      // (conversationId?) => Promise<void> - Scroll-up pagination
} = useChat()
```

### `useRoster()`

```typescript
const {
  contacts,        // Contact[]
  sortedContacts,  // Contacts sorted by presence then name
  onlineContacts,  // Online contacts only
  removeContact,   // (jid: string) => Promise<void>
} = useRoster()
```

### `useConsole()`

```typescript
const {
  entries,       // XmppPacket[] - All packets and events
  isOpen,        // Console panel visibility
  toggle,        // () => void
  clearEntries,  // () => void
} = useConsole()
```

### `useEvents()`

```typescript
const {
  subscriptionRequests,  // SubscriptionRequest[] - Pending subscription requests
  strangerMessages,      // StrangerMessage[] - Messages from non-roster JIDs
  strangerConversations, // Record<string, StrangerMessage[]> - Grouped by sender
  mucInvitations,        // MucInvitation[] - Pending room invitations
  pendingCount,          // Number of pending events
  acceptSubscription,    // (jid: string) => Promise<void>
  rejectSubscription,    // (jid: string) => Promise<void>
  acceptStranger,        // (jid: string) => Promise<void> - Add to roster and move messages
  ignoreStranger,        // (jid: string) => void - Remove stranger messages
  acceptInvitation,      // (invitation: MucInvitation) => Promise<void>
  declineInvitation,     // (invitation: MucInvitation) => void
} = useEvents()
```

### `useAdmin()`

```typescript
const {
  isAdmin,           // boolean - Whether current user has admin privileges
  commands,          // AdminCommand[] - Available admin commands
  categories,        // AdminCategory[] - Command categories
  executeCommand,    // (node: string, payload?: Record<string, string>) => Promise<DataForm | null>
  discoverCommands,  // () => Promise<void>
} = useAdmin()
```

### `useBlocking()`

```typescript
const {
  blocklist,      // string[] - List of blocked JIDs
  isBlocked,      // (jid: string) => boolean
  block,          // (jid: string) => Promise<void>
  unblock,        // (jid: string) => Promise<void>
  unblockAll,     // () => Promise<void>
  fetchBlocklist, // () => Promise<void>
} = useBlocking()
```

### `usePresence()`

```typescript
const {
  show,              // 'online' | 'away' | 'dnd' | 'xa' - Current presence show
  statusMessage,     // string | null - Custom status message
  setPresence,       // (show: UserPresenceShow, status?: string) => void
  setStatusMessage,  // (status: string | null) => void
  goOnline,          // () => void
  goAway,            // () => void
  goDnd,             // () => void
  goOffline,         // () => void
} = usePresence()
```

### `useRoom()`

Manages Multi-User Chat (MUC) rooms. **Auto-loads** messages from cache when a room becomes active—your app just renders what's in the store. Room history comes from the join process; older messages load via `fetchOlderHistory()` on scroll.

```typescript
const {
  // State
  joinedRooms,              // Room[] - Currently joined rooms
  bookmarkedRooms,          // Room[] - Bookmarked rooms
  allRooms,                 // Room[] - All rooms (joined or bookmarked)
  quickChatRooms,           // Room[] - Temporary/quick chat rooms
  activeRoomJid,            // string | null - Active room JID
  activeRoom,               // Room | undefined - Active room object
  activeMessages,           // RoomMessage[] - Messages in active room
  activeTypingUsers,        // string[] - Nicknames currently typing
  totalMentionsCount,       // number - Total @mentions across all rooms
  totalUnreadCount,         // number - Total unread messages
  drafts,                   // Map<string, string> - Draft messages per room
  activeMAMState,           // MAMQueryState | null - Archive query state

  // Actions
  joinRoom,                 // (jid, nickname, options?) => Promise<void>
  leaveRoom,                // (jid: string) => Promise<void>
  createQuickChat,          // (nickname, topic?, invitees?) => Promise<string>
  getRoom,                  // (jid: string) => Room | undefined
  setActiveRoom,            // (jid: string | null) => void
  markAsRead,               // (roomJid: string) => void
  sendMessage,              // (roomJid, body, replyTo?, references?, attachment?) => Promise<string>
  sendReaction,             // (roomJid, messageId, emojis: string[]) => Promise<void>
  sendCorrection,           // (roomJid, messageId, newBody, attachment?) => Promise<void>
  retractMessage,           // (roomJid, messageId) => Promise<void>
  sendChatState,            // (roomJid, state: 'composing' | 'paused') => Promise<void>
  setBookmark,              // (roomJid, { name, nick, autojoin?, password?, notifyLevel? }) => Promise<void>
  removeBookmark,           // (roomJid: string) => Promise<void>
  setRoomNotifyLevel,       // (roomJid, level: 'none' | 'mentions' | 'all', persistent?) => Promise<void>
  setRoomNotifyAll,         // (roomJid, notifyAll, persistent?) => Promise<void>, wrapper over setRoomNotifyLevel
  inviteToRoom,             // (roomJid, inviteeJid, reason?) => Promise<void>
  inviteMultipleToRoom,     // (roomJid, inviteeJids[], reason?) => Promise<void>
  browsePublicRooms,        // (mucServiceJid?, rsm?) => Promise<{ rooms, pagination }>
  setRoomAvatar,            // (roomJid, imageData, mimeType) => Promise<void>
  clearRoomAvatar,          // (roomJid: string) => Promise<void>
  setDraft,                 // (roomJid, text) => void
  getDraft,                 // (roomJid) => string | undefined
  clearDraft,               // (roomJid) => void
  fetchOlderHistory,        // (roomJid?) => Promise<void> - Scroll-up pagination
} = useRoom()
```

Room draft text remains a `Map<string, string>`. The direct
`roomStore.getState().setDraft(jid, text, { ordinary: true })` setter can qualify
text from a confirmed public editor; `roomStore.getState().ordinaryDrafts`
contains those room IDs. Do not qualify unclassified restored text merely by
opening or resaving it. Older untyped drafts remain stored but are withheld from
Fluux's Drafts finder until an explicit public edit. Qualification uses an optional
third array-entry element in the existing local storage record, so older
Map-based readers still read the text; an older writer dropping that metadata
safely removes qualification rather than text.

For moderator-removal IDs and legacy-cache compatibility, see
[Message Identifiers](../../docs/MESSAGE_IDENTIFIERS.md#2-stanzaid-is-authoritative-only-relative-to-an-archive).

### `useXMPP()`

Low-level access for advanced use cases:

```typescript
const {
  client,        // XMPPClient instance
  sendRawXml,    // (xml: string) => void
  setPresence,   // (show, status?) => void
} = useXMPP()

// Example: Send a custom stanza
const { sendRawXml } = useXMPP()
sendRawXml('<iq type="get" id="ping1"><ping xmlns="urn:xmpp:ping"/></iq>')

// Example: Build and send presence. The stanza builder is protocol
// vocabulary, so it comes from the escape hatch below, not from the hook.
import { xml } from '@fluux/sdk/xmpp'

const { client } = useXMPP()
const presence = xml('presence', {}, xml('show', {}, 'away'))
client?.send(presence)
```

### `@fluux/sdk/xmpp` — raw protocol

Namespace constants, the `xml` stanza builder, and the wire parsers (data
forms, RSM, fallback indication, stanza errors). None of it is on the curated
entries: the rest of the SDK is meant to be usable without reading a XEP.

Reach for this only to speak a part of XMPP the SDK does not model yet. An
import from here marks a gap in the high-level API rather than a normal way to
use the SDK.

```typescript
import { xml, NS_PING } from '@fluux/sdk/xmpp'

const ping = xml('iq', { type: 'get', to: 'example.com' }, xml('ping', { xmlns: NS_PING }))
```

## Types

Import the message types from the SDK. Their authoritative definitions are
[`Message`](src/core/types/chat.ts) and [`RoomMessage`](src/core/types/room.ts).
See [Message Identifiers](../../docs/MESSAGE_IDENTIFIERS.md#constructing-and-projecting-messages)
for the construction and projection contract.

```typescript
import type { Message, RoomMessage } from '@fluux/sdk'

type ConnectionStatus = 'disconnected' | 'connecting' | 'online' | 'reconnecting' | 'error'
type PresenceStatus = 'online' | 'away' | 'dnd' | 'offline'

interface Conversation {
  id: string
  name: string
  type: 'chat' | 'groupchat'
  unreadCount: number
  lastMessage?: Message
}

interface Contact {
  jid: string
  name: string
  presence: PresenceStatus
  statusMessage?: string
  presenceError?: string      // Error message if presence failed
  subscription: 'none' | 'to' | 'from' | 'both'
  resources?: Map<string, ResourcePresence>  // Per-resource presence
  lastSeen?: Date             // When contact went offline
}

// Per-resource presence (for multi-client tracking)
interface ResourcePresence {
  show: 'chat' | 'away' | 'xa' | 'dnd' | null  // null = online
  status?: string             // Status message
  priority: number            // Presence priority (-128 to 127)
  lastInteraction?: Date      // XEP-0319 idle time
}

interface SubscriptionRequest {
  id: string
  from: string      // Bare JID of requester
  timestamp: Date
}

interface Room {
  jid: string              // Room JID (e.g., room@conference.example.com)
  name: string             // Display name
  nickname: string         // Our nickname in this room
  joined: boolean          // Whether we're currently in the room
  isBookmarked: boolean    // Whether this room is saved as a bookmark
  autojoin?: boolean       // Auto-join on connect (from bookmark)
  occupants: Map<string, RoomOccupant>
  messages: RoomMessage[]
  unreadCount: number
}

interface XmppPacket {
  id: string
  direction: 'incoming' | 'outgoing'
  xml: string
  timestamp: Date
}
```

## Advanced: Direct Store Access

Read the stores from the same entry point as your client or provider. For a
headless client, see [Headless Usage](#headless-usage-bots-cli-non-react).
If you use `XMPPProvider` from `@fluux/sdk`, import the stores from that same
entry point. With `@fluux/sdk/react`, use its store hooks instead.

```typescript
import {
  connectionStore,
  chatStore,
  rosterStore,
  consoleStore,
} from '@fluux/sdk'

// Access store state directly
const status = connectionStore.getState().status
const messages = chatStore.getState().messages

// Access store actions
const { setStatus } = connectionStore.getState()
```

## Internals

The SDK uses an event-based store binding pattern:

1. **XMPPClient** (`src/core/`) - Handles all XMPP protocol logic, emits events
2. **Zustand Stores** (`src/stores/`) - Hold application state (connection, chat, roster, etc.)
3. **XMPPProvider** (`src/provider/`) - Creates the client and owns its React lifecycle
4. **React Hooks** (`src/hooks/`) - Expose store state and client methods to components

The SDK can be used without React by accessing stores directly.

Contact presence from SDK events aggregates immediately for `getContact(jid)`
protocol reads, while `contacts` and React subscribers receive an immutable snapshot
at most once per 16 ms burst. Resource updates and removals retain wire order.
Avatar completion for a pending contact joins its batch. Membership, name and
error mutations flush pending presence first; replacing the roster, resetting it
or switching accounts cancels pending updates. Direct `updatePresence` and `removePresence`
actions remain synchronous. `flushPresence()` publishes pending contacts immediately;
binding cleanup and non-online connection transitions also flush them.

`contactSidebarEntries()` caches name/group ordering across subscriber reads and
status-only changes within a group. Membership, names and online/offline/error
transitions invalidate that order; individual rows still receive updated contacts.

For occupant update timing and flush controls, see
[`createStoreBindings`](src/bindings/storeBindings.ts).

## XMPP Features

See [SUPPORTED_XEPS.md](../../SUPPORTED_XEPS.md) for the complete list of implemented XEPs.

**Key features:**

- **Connection**: XEP-0156 (WebSocket discovery), XEP-0198 (Stream Management), XEP-0199 (Ping), XEP-0280 (Message Carbons), XEP-0388 (SASL2), XEP-0484 (FAST tokens), Web Push (VAPID via p1:push)
- **Discovery**: XEP-0030 (Service Discovery), XEP-0059 (RSM pagination), XEP-0115 (Entity Capabilities)
- **Roster & Presence**: XEP-0012 (Last Activity), XEP-0084 (User Avatar), XEP-0153 (vCard Avatars), XEP-0172 (Nickname), XEP-0191 (Blocking), XEP-0319 (Idle time)
- **Messaging**: XEP-0085 (Typing indicators), XEP-0308 (Message Correction), XEP-0313 (MAM), XEP-0363 (HTTP Upload), XEP-0393 (Styling), XEP-0424 (Retraction), XEP-0425 (Moderation), XEP-0444 (Reactions), XEP-0461 (Replies), XEP-0490 (Read-position sync)
- **MUC**: XEP-0045 (Multi-User Chat), XEP-0249 (Direct Invitations), XEP-0317 (Hats), XEP-0372 (References/@mentions), XEP-0392 (Consistent Colors), XEP-0398 (Occupant Avatars), XEP-0402 (Bookmarks), XEP-0421 (Occupant Identifiers)
- **Admin**: XEP-0004 (Data Forms), XEP-0050 (Ad-Hoc Commands), XEP-0133 (Service Administration)

## Requirements

- **React** 18+
- **Zustand** 4+
- **XState** 5+
- **XMPP server** with WebSocket support (wss://)
