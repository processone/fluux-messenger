/**
 * XMPP Namespace Constants
 *
 * Centralized namespace definitions for all supported XEPs.
 * These are used throughout the SDK for XML parsing and generation.
 */

// XEP-0030: Service Discovery
export const NS_DISCO_INFO = 'http://jabber.org/protocol/disco#info'
export const NS_DISCO_ITEMS = 'http://jabber.org/protocol/disco#items'

// XEP-0092: Software Version
export const NS_VERSION = 'jabber:iq:version'

// Experimental ProcessOne extension; see docs/XEP_HTTP_UPLOAD_RETENTION.md.
export const NS_HTTP_UPLOAD_RETENTION = 'urn:processone:http-upload:retention:0'
// XEP-0363: HTTP File Upload
export const NS_HTTP_UPLOAD = 'urn:xmpp:http:upload:0'

// XEP-0066: Out of Band Data
export const NS_OOB = 'jabber:x:oob'

// XEP-0264: Jingle Content Thumbnails
export const NS_THUMBS = 'urn:xmpp:thumbs:1'

// XEP-0446: File Metadata Element
export const NS_FILE_METADATA = 'urn:xmpp:file:metadata:0'

// XEP-0085: Chat State Notifications
export const NS_CHATSTATES = 'http://jabber.org/protocol/chatstates'

// XEP-0115: Entity Capabilities
export const NS_CAPS = 'http://jabber.org/protocol/caps'

// XEP-0054: vcard-temp
export const NS_VCARD_TEMP = 'vcard-temp'

// XEP-0153: vCard-Based Avatars
export const NS_VCARD_UPDATE = 'vcard-temp:x:update'

// XEP-0280: Message Carbons
export const NS_CARBONS = 'urn:xmpp:carbons:2'

// XEP-0297: Stanza Forwarding
export const NS_FORWARD = 'urn:xmpp:forward:0'

// XEP-0393: Message Styling
export const NS_STYLING = 'urn:xmpp:styling:0'

// XEP-0428: Fallback Indication
// Standard namespace is urn:xmpp:fallback:0, but some clients use the older draft namespace
export const NS_FALLBACK = 'urn:xmpp:fallback:0'
export const NS_FALLBACK_LEGACY = 'urn:xmpp:feature-fallback:0'

// XEP-0444: Message Reactions
export const NS_REACTIONS = 'urn:xmpp:reactions:0'

// XEP-0461: Message Replies
export const NS_REPLY = 'urn:xmpp:reply:0'

// XEP-0308: Last Message Correction
export const NS_CORRECTION = 'urn:xmpp:message-correct:0'

// XEP-0424: Message Retraction
export const NS_RETRACT = 'urn:xmpp:message-retract:1'

// XEP-0425: Message Moderation
export const NS_MESSAGE_MODERATE = 'urn:xmpp:message-moderate:1'

// XEP-0319: Last User Interaction in Presence
export const NS_IDLE = 'urn:xmpp:idle:1'

// PubSub namespaces
export const NS_PUBSUB = 'http://jabber.org/protocol/pubsub'
export const NS_PUBSUB_EVENT = 'http://jabber.org/protocol/pubsub#event'

// XEP-0084: User Avatar (PEP)
export const NS_AVATAR_DATA = 'urn:xmpp:avatar:data'
export const NS_AVATAR_METADATA = 'urn:xmpp:avatar:metadata'
export const NS_AVATAR_METADATA_NOTIFY = 'urn:xmpp:avatar:metadata+notify'

// XEP-0172: User Nickname
export const NS_NICK = 'http://jabber.org/protocol/nick'

// XEP-0045: Multi-User Chat (MUC)
export const NS_MUC = 'http://jabber.org/protocol/muc'
export const NS_MUC_USER = 'http://jabber.org/protocol/muc#user'
export const NS_MUC_OWNER = 'http://jabber.org/protocol/muc#owner'
export const NS_MUC_ADMIN = 'http://jabber.org/protocol/muc#admin'

// XEP-0249: Direct MUC Invitations
export const NS_CONFERENCE = 'jabber:x:conference'

// XEP-0402: PEP Native Bookmarks
export const NS_BOOKMARKS = 'urn:xmpp:bookmarks:1'
export const NS_BOOKMARKS_NOTIFY = 'urn:xmpp:bookmarks:1+notify'

// XEP-0203: Delayed Delivery
export const NS_DELAY = 'urn:xmpp:delay'

// XEP-0359: Unique and Stable Stanza IDs
export const NS_STANZA_ID = 'urn:xmpp:sid:0'

// XEP-0184: Message Delivery Receipts
export const NS_RECEIPTS = 'urn:xmpp:receipts'

// XEP-0333: Chat Markers
export const NS_CHAT_MARKERS = 'urn:xmpp:chat-markers:0'

// XEP-0490: Message Displayed Synchronization (MDS)
export const NS_MDS = 'urn:xmpp:mds:displayed:0'
export const NS_MDS_NOTIFY = 'urn:xmpp:mds:displayed:0+notify'

// XEP-0372: References
export const NS_REFERENCE = 'urn:xmpp:reference:0'

// Custom: Mention All (room-wide mentions)
export const NS_MENTION_ALL = 'urn:fluux:mentions:0'

// Custom: Fluux extensions (for bookmark extensions, etc.)
export const NS_FLUUX = 'urn:xmpp:fluux:0'

// Custom: Fluux appearance settings (XEP-0223 private storage)
export const NS_APPEARANCE = 'urn:xmpp:fluux:appearance:0'

// Custom: Fluux ignored users per-room (XEP-0223 private storage)
export const NS_IGNORED_USERS = 'urn:xmpp:fluux:ignored-users:0'

// Custom: Fluux conversation list sync (XEP-0223 private storage).
// The +notify variant is advertised in caps so the server pushes headlines
// when another device of the same account archives/unarchives a conversation.
export const NS_CONVERSATIONS = 'urn:xmpp:fluux:conversations:0'
export const NS_CONVERSATIONS_NOTIFY = 'urn:xmpp:fluux:conversations:0+notify'

// Custom: Fluux saved messages (private PEP node, docs/XEP-SAVED_MESSAGES.md).
export const NS_SAVED_MESSAGES = 'urn:xmpp:fluux:saved-messages:0'
export const NS_SAVED_MESSAGES_NOTIFY = 'urn:xmpp:fluux:saved-messages:0+notify'

// Custom: Fluux pinned conversations (private PEP node, docs/XEP-PINNED_CONVERSATIONS.md).
export const NS_PINNED_CONVERSATIONS = 'urn:xmpp:fluux:pinned-conversations:0'
export const NS_PINNED_CONVERSATIONS_NOTIFY = 'urn:xmpp:fluux:pinned-conversations:0+notify'

// XEP-0334: Message Processing Hints
export const NS_HINTS = 'urn:xmpp:hints'

// Custom: Fluux live short-code check for key verification (docs/SAS_VERIFICATION.md, Appendix A).
export const NS_SAS_MCA = 'urn:xmpp:fluux:sas-mca:0'

// XEP-0380: Explicit Message Encryption
export const NS_EME = 'urn:xmpp:eme:0'

// XEP-0373: OpenPGP for XMPP ("OX") — public-keys metadata PEP node.
// The `+notify` variant is what we advertise in caps so the server
// pushes PEP headlines whenever a peer publishes or rotates their key.
export const NS_OPENPGP_PUBLIC_KEYS = 'urn:xmpp:openpgp:0:public-keys'
export const NS_OPENPGP_PUBLIC_KEYS_NOTIFY = 'urn:xmpp:openpgp:0:public-keys+notify'

// XEP-0374: OpenPGP for XMPP Instant Messaging ("OX-IM") — the discovery
// feature clients advertise to signal "I can decrypt `<openpgp>` elements
// wrapped in a `<signcrypt>` envelope on `<message>` stanzas". XEP-0374 §5
// makes this a MUST for any OX-IM-capable client; without it a peer cannot
// tell whether to encrypt or send plaintext.
export const NS_OPENPGP_IM = 'urn:xmpp:openpgp:im:0'

// Fluux-private PEP node for cross-device peer-verification sync.
// accessModel='whitelist' so only the owning account can read it.
// The +notify variant is advertised in caps so the server pushes
// headlines when another device of the same account publishes.
export const NS_FLUUX_VERIFICATIONS = 'urn:xmpp:fluux:verifications:0'
export const NS_FLUUX_VERIFICATIONS_NOTIFY = 'urn:xmpp:fluux:verifications:0+notify'
// Its successor, holding every verified key of each contact rather than one.
// A client that finds it never reads the older node again, so an older client
// still writing the older node cannot roll it back.
export const NS_FLUUX_VERIFICATION_SETS = 'urn:xmpp:fluux:verifications:1'
export const NS_FLUUX_VERIFICATION_SETS_NOTIFY = 'urn:xmpp:fluux:verifications:1+notify'

// XEP-0422: Message Fastening
export const NS_FASTEN = 'urn:xmpp:fasten:0'

// XHTML namespace (for OGP meta elements in link previews)
export const NS_XHTML = 'http://www.w3.org/1999/xhtml'

// Custom: Easter Egg animations
export const NS_EASTER_EGG = 'urn:fluux:easter-egg:0'

// Custom: Fluux Polls (reaction-based voting)
export const NS_POLL = 'urn:fluux:poll:0'

// Custom: Fluux forward quote. Names the XEP-0428 fallback for the quote and link a forward adds
export const NS_FORWARD_QUOTE = 'urn:fluux:forward-quote:0'

// XEP-0050: Ad-Hoc Commands
export const NS_COMMANDS = 'http://jabber.org/protocol/commands'

// XEP-0133: Service Administration
export const NS_ADMIN = 'http://jabber.org/protocol/admin'

// XEP-0004: Data Forms
export const NS_DATA_FORMS = 'jabber:x:data'

// XEP-0059: Result Set Management
export const NS_RSM = 'http://jabber.org/protocol/rsm'

// XEP-0313: Message Archive Management
export const NS_MAM = 'urn:xmpp:mam:2'

// XEP-0431: Full Text Search in MAM
export const NS_FULLTEXT = 'urn:xmpp:fulltext:0'
/** Namespaced MAM form field defined by XEP-0431 (a bare `fulltext` var is rejected by ejabberd) */
export const MAM_FULLTEXT_FIELD = `{${NS_FULLTEXT}}fulltext`

// XEP-0077: In-Band Registration
export const NS_REGISTER = 'jabber:iq:register'

// XEP-0317: Hats
export const NS_HATS = 'urn:xmpp:hats:0'

// XEP-0199: XMPP Ping
export const NS_PING = 'urn:xmpp:ping'

// XEP-0202: Entity Time
export const NS_TIME = 'urn:xmpp:time'

// XEP-0012: Last Activity
export const NS_LAST = 'jabber:iq:last'

// XEP-0191: Blocking Command
export const NS_BLOCKING = 'urn:xmpp:blocking'

// XEP-0421: Anonymous Unique Occupant Identifiers for MUCs
export const NS_OCCUPANT_ID = 'urn:xmpp:occupant-id:0'

// RFC 6120: XMPP Stanza Error Conditions
export const NS_XMPP_STANZAS = 'urn:ietf:params:xml:ns:xmpp-stanzas'

// XEP-0357: Push Notifications
export const NS_PUSH = 'urn:xmpp:push:0'
export const NS_PUBSUB_PUBLISH_OPTIONS = 'http://jabber.org/protocol/pubsub#publish-options'

// p1:push - ejabberd Business Edition Push Notifications
export const NS_P1_PUSH = 'p1:push'
export const NS_P1_PUSH_WEBPUSH = 'p1:push:webpush'
