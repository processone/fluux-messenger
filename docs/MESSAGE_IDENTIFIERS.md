# Message Identifiers

Which identifiers a message carries, which one is authoritative, and why they are not
interchangeable. Read this before comparing two messages, pairing a retraction, resolving a read
position, or indexing.

Every claim below points at the file that implements it. Where the repository does not exercise a
part of XEP-0359 or XEP-0313, this document says so instead of restating the specification.

## 1. The three identifiers

`BaseMessage` declares them, each documented separately —
`packages/fluux-sdk/src/core/types/message-base.ts`:

| Field | Assigned by | What it is good for |
| --- | --- | --- |
| `id` | the client that composed the stanza | A local name. Nothing guarantees it is unique beyond its own sending stream. |
| `stanzaId` | the archive (XEP-0359 `<stanza-id>`) | The invariant identifier — **scoped to the archive that stamped it**. |
| `originId` | the sender (XEP-0359 `<origin-id>`) | Recognising the echo of one's own message before an archive id exists. |

`originId` is written on every outgoing stanza through `createOriginIdElement`
(`packages/fluux-sdk/src/core/modules/messagingUtils.ts`), and read back with `parseOriginId`
in the same file.

There is a fourth source of an archive id: the `<result id="…">` wrapper of a MAM page. Archive
selection follows §2 before falling back to the wrapper id —
`parseArchiveMessage` and `parseRoomArchiveMessage` in `packages/fluux-sdk/src/core/modules/MAM.ts`.

### Constructing and projecting messages

Full `Message` and `RoomMessage` objects must carry the `stanzaId` and `originId` keys;
`RoomMessage` also requires `occupantId`. An unavailable value is explicitly `undefined`.
When constructing a message from a search result or another message, forward every identity
field it carries. Omitting a required key is a compile error; replacing a known value with
`undefined` or bypassing the type checker still loses identity. The compile-time contract is
checked in `packages/fluux-sdk/src/core/types/messageIdentity.test-d.ts`.

Partial references such as `IdentityFields`, `RoomIdentityFields` and `MessageRowRef` retain
optional identity keys; they are not full messages. Persisted `StoredMessage` and
`StoredRoomMessage` records also permit missing keys for compatibility. The deserializers in
`packages/fluux-sdk/src/utils/messageCache.ts` restore those keys when loading full messages,
without inventing values or requiring a cache reset or schema migration.

## 2. `stanzaId` is authoritative only relative to an archive

A single message can carry several `<stanza-id>` elements, one per archiving entity it passed
through (the user's own server *and* a MUC service). They are different values naming the same
message in different archives, and they are **not interchangeable**: using the wrong one as a MAM
RSM cursor makes the server answer `item-not-found`. `parseStanzaId` therefore selects by the `by`
attribute, compared on a bare-JID basis —
`packages/fluux-sdk/src/core/modules/messagingUtils.ts`.

The expected archive is fixed per conversation kind by the call sites in `parseMessageContent`:

- 1:1 chat → the user's own bare JID, using `parseStanzaId`
- MUC → the room's bare JID, using the strict `parseArchiveStanzaId`, then the room MAM wrapper ID

**The fallback matters to callers.** When `expectedBy` is omitted, or when no `<stanza-id>` matches
it, `parseStanzaId` returns the *first* id present — commented as preserved single-archive
behaviour (`parseStanzaId` in `messagingUtils.ts`). So a `stanzaId` obtained via this fallback may belong to
an archive you are not querying. It is still a usable dedup key against other copies of the same
message, but it is not a safe pagination cursor and not a safe cross-client reference. If the id
must address an archive, use `parseArchiveStanzaId(messageEl, expectedBy)`: it returns only an ID
stamped by that archive. Correction revision identity uses this strict lookup, falling back to
the MAM wrapper's result ID when available. A legacy fallback alias can remain usable as a
reference without becoming authoritative revision identity.

Room parsing does not use that foreign-archive fallback. A room message's `stanzaId` is the
ID assigned by `roomJid`; this pair is sufficient for moderator removal, including after a
cache reload. `getRoomModerationId(message)` checks the room and current storage scope before
returning that ID. The low-level `rooms.moderateMessage` API expects this room-assigned ID.
Client IDs and foreign archive IDs are never substitutes.

The SDK ignores obsolete `stanzaIdAuthority` metadata in cached records and omits it on writes.
Existing messages require no history request or cache reset. A missing room ID remains missing
until normal ingestion supplies it. Different room IDs or conflicting known occupants prevent
merging, even when a client ID is reused. A missing archive ID can be backfilled while retaining
a `localRowRef` for the exact same author and occurrence; that alias preserves saved navigation
and order and is excluded from wire-reference indexes and retraction targets.

An archive id can also be *revoked* after the fact: when an `after:`-anchored query hits
`item-not-found`, the message's `stanzaId` is set to `undefined` and the persisted gap anchor's
id is cleared, keeping the timestamp so catch-up can resume by time. The `chat:history-anchor-purged` and
`room:history-anchor-purged` bindings in `packages/fluux-sdk/src/bindings/storeBindings.ts` route
this cleanup to the stores. Treat a stored archive id as revocable, not permanent.

## 3. Canonical identity is a tiered ladder, not a single field

One logical message arrives as several stanzas — optimistic echo, MUC reflection, MAM copy — with
no single stable field across all three. The message-identity boundary in
`packages/fluux-sdk/src/utils/messageIdentity.ts` defines the ladder used by resident-window
deduplication, caches, reference lookups, retractions and search. The order, most-specific first:

1. `stanzaId`
2. `originId`
3. `from` + `id`

Two copies are candidate logical matches when they share a tier and do not carry conflicting
XEP-0421 occupant ids (`sameLogicalMessage`). The chat resident timeline (`sameChatMessage`) and
cache merging additionally apply `chatArchiveConflict`; its API comment defines the shared-stanza
precedence and archive-conflict rule. The retraction ledger and search-result matching guard the
non-unique `from` + `id` rung with `archiveIdentityConflict`. Room merges additionally require the confirmation
compatibility described in §2.
The canonical key is the highest tier present (`canonicalKey`). For room messages
on tier 3 only, a known occupant id also qualifies the durable canonical key, while the searchable
`identityKeys` strings remain unchanged. Tier 3 exists because legacy senders and bridges emit
neither XEP-0359 element —
without it those messages would have no identity at all. An absent occupant id does not separate
copies; two present, different occupant ids do, even when a nick and client id were reused.

**The delivery channel is evidence at tier 3, in rooms.** Tier 3 recognises a message that comes
around again — the archive copy of a live message, the history copy on rejoin, the re-send after a
stream resumption, one's own reflection — and every such channel marks itself: MAM results and
XEP-0045 discussion history carry a XEP-0203 delay stamp, XEP-0198 §4 asks a server to stamp what it
re-delivers, and a reflection is outgoing. A room stanza with no delay stamp that is not one's own
reflection is a *first delivery*: the room is broadcasting it now, once. Every room copy records the
instant it reached the client on the client's own clock (`RoomMessage.receivedAt`, persisted on the
row), because `timestamp` is the copy's stamp when it has one and cannot serve as a receipt. Two
copies sharing only tier 3 are two messages when the later-received of them is a first delivery
(`firstDeliveryConflict`): a first delivery is never a copy of a row the client already holds,
whether that row was received live or through history, while a re-delivery received after a first
delivery is its copy, and two re-deliveries merge as before. That is what keeps a newcomer to a
reassigned nick, re-issuing a departed occupant's client id in a room that offers neither occupant
ids nor archive ids, out of the departed occupant's tombstone — and what keeps one occupant's
re-issued client id from folding two of their own messages. The clause applies only where tier 3 is
the sole shared tier (`fallbackRungOnly`); an absent occupant id or archive id stays non-evidence,
and a copy without a receipt instant (a row or document written before the field existed, a partial
reference) never conflicts. Both instants are the client's own clock, so nothing is compared across
sources. A message whose sender stamped its own delay element, which XEP-0203 allows, is a
re-delivery here.

Sameness under this clause is not transitive: a re-delivery matches each first delivery it shares
the key with, while the first deliveries do not match each other. So every site that picks among
same-key rows — the durable finder and upsert, history reconciliation, the resident window's
de-duplication and archive-id backfill, the by-id lookup, the search store's resident resolver, the
snapshot helper, search-result deduplication and context filtering, and the divider count — goes
through one selector (`selectMergeTargets`). Callers gather candidates across all identity keys
before selecting; checking only the first reference bucket can hide an authoritative match.
A candidate is authoritative only if it actually shares an archive id or origin id with the copy.
Candidates reached solely through `from+id` remain fallback candidates even when the copy carries
an archive id. Drop fallback candidates separated by delivery evidence from the copy or any
authoritative candidate, then select at most one fallback: the uniquely closest stamp, or none
when the closest stamp is tied or unavailable among multiple candidates. Combine that fallback
with the authoritative candidates. If any pair in this set is separated by delivery evidence,
apply the same single-target rule to the whole set. The returned set never combines separated
first deliveries. Stamp comparison reaches across clocks and is used only after delivery evidence
cannot decide. A copy that attaches to a row takes that row's delivery
evidence (`adoptDeliveryEvidence`): from then on it is the message the client first received, so the
pending-retraction replay and the verified ledger judge it by the row's receipt instant, and a record
matched only by client or origin ID cannot apply to a first delivery received after the retraction
(`retractionPrecedesDelivery`) — while the race the ledger guards, the target received before the
retraction and its write landing after, still tombstones. A merged row keeps the earliest receipt
instant among its first-delivery copies and stays a first delivery, whatever stamp its `timestamp`
adopted from an archive copy. A re-delivery with no held row to attach to keeps its own evidence,
so an orphan delayed copy under a nick-level record is tombstoned: where nothing is known, the
tombstone wins.

The residuals this leaves. Two first deliveries with neither occupant id nor archive id share every
discriminator a `MessageRowRef` carries (§4), so a pointer, a divider, a scroll anchor or a
correction naming that bare client id resolves to the earliest row, while a room reaction or
retraction naming it reaches neither (§5); the app renders both rows under a key that adds the
receipt instant. A re-delivery of the newcomer's message
reaching a client whose cache does not hold the newcomer's row is folded into the tombstone. A
re-delivery whose stamp sits exactly between two such rows attaches to neither and stays its own
row. A server that re-sends after resumption without a delay stamp shows the re-sent copy as a
second row. In 1:1 chat, copies with neither an archive ID nor an origin ID to distinguish them
can still merge, and the tombstone wins.

Every room tier key is **scoped by room JID** (`scoped`, same file). `stanzaId` and `originId` are
assigned per archive and can repeat across rooms, while the `identityKeys` index spans the whole
store; an unscoped key would let the finder merge messages from different rooms. The room cache
carries the same rule: no unscoped `stanzaId`/`originId` index exists, and every such lookup goes
through the room-scoped alias — `packages/fluux-sdk/src/utils/messageCache.ts`.

The same boundary derives the equivalent unscoped aliases for 1:1 chats. A cached chat row
with a verified account archive `id` and `by` uses that pair in its conversation-scoped primary
key. Two different pairs stay separate even if they carry the same generic stanza ID. Copies
without a pair still use the existing stanza, origin and sender/client-ID ladder. The indexes
continue to find older rows under their existing keys; a matching write can rekey a row without
losing its aliases.

Reference resolution has two named policies over this one ladder. `archive-first` ranks an
explicit XEP-0359 `originId` above the bare client id, while `client-id-first` tries the real id and
stanza-id matches before the sender-controlled, spoofable `originId`. Callers must choose a policy
explicitly; there is no default.

Correction stanza IDs form a reference-only tier immediately after the message's own stanza ID
under `archive-first`. The cache indexes these aliases for replies and retractions, including when
the target is absent from RAM. They never participate in canonical-row merging or change the
message's primary key. Lookups remain scoped to the conversation or room and mutations still
check the author and, for rooms, occupant identity. IndexedDB version 6 backfills correction
aliases into the existing identity index in the same atomic upgrade transaction as the older
canonical-store migrations. The alias backfill preserves existing canonical rows, primary keys
and aliases; normal reference lookups use indexes without scanning conversation history.

The full ladder also resolves a self-retraction target at the cache and search-index boundary —
`packages/fluux-sdk/src/stores/shared/retractionStorage.ts`. `canonicalReference` chooses the
highest known tier only for that durable target expansion, so every stored copy the retract
reference names can be found. It does **not** choose the outgoing wire reference: outgoing
retractions use `archiveReference`, the archive id when present and the client id otherwise,
preserving the existing protocol behaviour. A received self-retraction `<retract id="…">` names one tier chosen by
whatever the retracting client knew, so it has to be tried against the whole ladder; and the
retracted identity is remembered in a per-account ledger (`utils/retractedIdentities.ts`, carried
across restarts by the `fluux-retraction-ledger` database) because a target whose own cache write
has not landed yet has no row to tombstone. The rotation policy and bounds are defined in
`utils/retractedIdentities.ts`; eviction of an uncarried record can let a later delivery retain
its body, so persistence is not an unlimited deletion guarantee.

Search checks matching documents against both the hydrated ledger and cache tombstones, hiding
retracted results and removing their documents and token postings outside the read transaction.
A room ledger match reached only through `from+id` needs receipt-aware cache confirmation unless
an archive-tier alias or occupant id corroborates it. Cache confirmation also protects results
after a carried ledger record has been compacted; this is a read-boundary cleanup, not a startup
scan. See `stores/retractionPropagation.integration.test.ts` for restart and reused-id coverage.

A fallback room search document proves ownership through a matching occupant id, origin id, or
equal `receivedAt` values present on both copies, subject to the room, author and identity-conflict
checks. Older documents without any of these proofs remain unclaimed; `from+id` alone is not proof.

Moderator retractions instead require the bare room service as actor and the confirmed room-assigned
target from §2 (`roomRetractionAuthorized`). Client-ID and local-row aliases cannot authorize them.
Validated moderator metadata is retained with the tombstone and pending retraction identity across
duplicate delivery and cache races; the display policy belongs to [Messaging](../README.md#messaging).

## 4. A row is not a message

The ladder above answers "which logical MESSAGE is this?". A second question — "which rendered ROW
is this?" — has a different answer, and conflating them is what a reused MUC nick exposes.

XEP-0421 lets a room reassign a nick once its owner leaves. Two occupants can then produce rows
sharing a room, a `from` and a client id, and only the occupant-id separates them. Anything that
points AT A ROW therefore starts with the row's client id and carries every available discriminator:

- a saved scroll anchor and the load-around request that restores it,
- the new-message divider,
- the viewport report that advances the read pointer, and the pointer itself.

`MessageRowRef` (`core/types/messageRow.ts`, re-exported by `utils/messageIdentity.ts`) is that currency:
a client `id`, the optional occupant-id and `stanzaId`, the verified `ownArchiveId`/`ownArchiveBy`
pair for a direct-chat archive row, and an `originId` for a chat row without an archive ID. It is
deliberately **not** a wire reference. Its `id` is always the row's own client ID, never replaced
by an archive ID.
Resolving one (`findMessageRowIndex`) walks no tier ladder. A direct-chat archive pair must match
both fields; otherwise the supplied legacy discriminators must match. DOM handles, cache windows,
and Search and Saved jumps retain the pair, so distinct archive rows remain separate even when
both client and generic stanza IDs are reused. Older references retain their selection rule.

The deprecated `unconfirmed` property remains readable for compatibility with saved references,
DOM handles and read pointers. Its value does not distinguish messages; `true`, `false` and an
absent flag resolve the same ID tuple. Stored ordering keys retain their spelling, and comparisons
normalize this obsolete flag without changing the archive ID or timestamp. Read pointers keep
their explicit room and account scope for publication. Direct-chat handles have no occupant and
retain the row discriminator described above. The list keeps keying a direct-chat row on its client
ID while no other rendered row shares it, so an archive backfill does not remount it; shared client
IDs use the qualified handles (`messageRowKeys` in `messageRowIdentity.ts`).
Chat search previews use sender-qualified handles for the highest available identity tier
(`chatSearchContextRowId` in `apps/fluux/src/components/SearchContextView.tsx`). The selected search
snapshot resolves to its loaded message before deriving the preview's scroll and highlight target,
so identity enrichment does not leave the target using an obsolete handle. Room previews retain
the regular `messageRowKey` behaviour.

Known limitations in direct chats: an ambiguous incoming bare reference can name two archive-distinct
twins; pending-retraction semantics remain unchanged. Persisted chat read order does not distinguish
same-millisecond twins. Revoking an archive ID can merge a twin back into its sibling. A sibling
entering or leaving the rendered list can change a row's mount key, closing its reaction picker
while other toolbars remain hidden.

Local chat actions and deferred decryption use `ChatMessageTarget`; its API comment in
`core/types/chat.ts` defines the string/selected-message contract. Resident selection uses
`findChatMessageIndex` in `utils/messageIdentity.ts`; cache selection follows the `ChatRowSelector`
contract in `utils/messageCache.ts`.
Wire references keep the rules in §5.

Chat archive-ID backfill also enriches the matching conversation preview, rejecting conflicting
twin identities. Cache completions for evicted targets reconcile into that same preview through
`updateMessage`, guarded by account and conversation lifetime. This keeps the sidebar and command
palette aligned with edits and deletions without updating another twin's preview. The store/API
regressions are in `utils/messageCache.reusedClientId.test.ts` and `core/e2ee/deferredDecrypt.test.ts`.

Two selection rules coexist, and they are not interchangeable:

- `selectOccupantRow` answers "which of these rows is meant?". A ref naming no occupant takes the
  first candidate — it supplied no evidence, and answering "not found" would strand every pointer
  and divider written before occupant-ids were carried.
- `mergeableOccupantCandidates` answers "may these be MERGED into one message?". There an
  occupant-less copy facing two disagreeing occupants must merge with neither, because it would
  bridge them. The durable cache uses this one, because its lookups feed writes that fold rows
  together.

Cross-device room publication requires confirmed archive identity for the current room and account.
A pointer minted from a confirmed row carries this `archiveScope` through persistence, so eviction
or cache unavailability cannot prevent publication. Older pointers without that proof resolve against
the combined set of resident rows, previews and indexed cache candidates using the exact timestamp, sender, client ID,
occupant and local row order. An occupant-less saved pointer must resolve to a unique occurrence across those sources. A failed cache read cannot establish uniqueness and leaves that pointer unresolved. A local name can resolve to a
confirmed archive name through its validated local alias; the saved pointer's order remains unchanged.
An older pointer without the final row-order component must still match that occurrence and identity.
Uncertain addressable pointers and local pointers without confirmation stay unresolved and retryable;
normal loading or a later verified read can resolve them without fetching history for verification.
Incoming room markers likewise require a confirmed owner, otherwise they remain pending. Direct-chat
publication uses the account archive pair when known. A loaded alias cannot replace a verified node
position that was resolved from the cache or has left the loaded slice (see §6).

In the DOM the ref is encoded as a row handle on `data-message-row-id`
(`apps/fluux/src/components/conversation/messageRowIdentity.ts`), which is injective over every
possible client id. Navigation accepts opaque strings for existing message-ID callers and
`MessageRowRef` objects for selected rows, including search results, quotations and poll banners.
The room target store preserves that distinction. The list encodes either target explicitly for
DOM and virtualizer positioning; `messageRowRefFromRowId` decodes only those presentation handles
before cache loading. Prefix-shaped client IDs are escaped at that boundary, never interpreted as
row identities by SDK or store callers.
Saved origin-qualified chat handles still resolve after archive-ID backfill: DOM lookup uses the
row's retained `originId`, and `flattenMessageItems` indexes the corresponding origin handle as an alias.
Keyboard selection likewise keeps literal IDs by default and presentation handles only when
`getRowId` supplies one. Both selected-row scrolling and visible-row detection normalize literals
at the DOM boundary. The Enter callback uses the same selection value; see
`UseMessageSelectionOptions.onEnterPressed` in `useMessageSelection.ts`.

## 5. Why rooms and 1:1 conversations differ

Both stores are keyed by a **canonical identity key**, never by a client id:

- chat messages: `keyPath: 'cacheKey'` — the canonical key qualified by
  `conversationId`, because chat identity keys are themselves unscoped (§3)
- room messages: `keyPath: 'cacheKey'` — the canonical key, already namespaced by room; an uncertain
  row colliding with a confirmed key is preserved under its qualified fallback key (§2), and a first
  delivery colliding with another message on the bare `from+id` key is preserved under that key
  qualified by its receipt instant (`receiptQualifiedKey`, §3); the search index gives such a
  document a receipt-qualified id the same way

Before the first local search that needs a room's mute list, the search index
backfills reply targets and edit archive IDs from verified copies in the message
cache. Edit IDs are lookup aliases for quoted authors, not keys for deciding
which cached message owns a document. Text, postings and search-only history
stay in the index; a missing cached copy does not establish a reply target.
If storage prevents the backfill, Search still checks the individual matches
it can verify. A later Search retries the backfill.

A client id was the chat store's primary key until v5, and that is the shape of defect it
produces: a client that restarts and re-issues an id had its later message overwrite the
earlier one's row, then inherit its retraction tombstone. Both bodies were destroyed. Keying
alone was not enough — the merge conflict rules in §3 keep distinct rows from folding together.

Their persisted ordering keys differ.

`CacheOrderKey` (`packages/fluux-sdk/src/core/types/readState.ts`) is discriminated by kind.
XEP-0313 §6.2 makes archive IDs opaque and unique only per archive; their values do not establish
server chronology. Chat breaks same-millisecond ties by
`id` alone. In a room without MAM, XEP-0045 discussion history first uses any sub-millisecond
digits from the room's delay stamp, then wire receipt order for identical stamps. This evidence
is captured before asynchronous processing and kept on the local row and read position. An
identified duplicate teaches a legacy row its replay position. A later replay may refine the
position when it actually sends a tied predecessor first; a singleton cannot replace established
order. The join and its subject delimit that relative evidence. A saved read boundary adopts a new
position only from its own unique row. Rows lacking replay evidence follow the replay rows at
that millisecond. Remaining room ties compare `from`, then `id`,
the XEP-0421 occupant-id, and a final local row component. Chat messages also carry `from`, so
a single "from then id" comparator would be wrong for chat.

The extra history order does not change timestamps or make replays count as arrivals. It cannot
reconstruct the order of already cached ties unless a later replay supplies the evidence. A bounded room cache read
consumes the entire last timestamp group before choosing the newest or oldest rows of a replay.

The occupant-id rung is §4's row/message split reaching the ORDER. `(from, id)` names a
message, not a row: a reassigned nick puts two occupants under one `from`, and a client id carries
no uniqueness guarantee, so two rows can share a millisecond, a `from` and an id. Without the
occupant they compare EQUAL, and a read pointer on one silently drops the other from the unread
count — the unrecoverable direction.

Three rules govern that rung, and each is load-bearing:

- **An absent occupant-id sorts first, and the direction is arbitrary; being TOTAL is not.** A rule
  that made an absent occupant compare equal to every present one would be intransitive, and
  `sortMessagesByTimestamp` hands the comparator to `Array.prototype.sort`, which answers an
  intransitive one with an arbitrary permutation of the resident array the viewport observer walks.
- **Where only one side names an occupant, the rung cannot decide**, and the two questions of §5's
  comparators answer that differently — the same asymmetry `floor` already has one rung up.
  `isAfterBoundary` counts the row to avoid hiding it. In the clearable direction, `mayAdvanceTo`
  reads the total order so a pointer holding no occupant-id may advance onto the row that names one
  and stop being ambiguous. In the opposite direction, a row holding no occupant-id cannot move a
  pointer that already names one backwards within the shared millisecond. The accepted limit needs
  three separate rows sharing that millisecond, sender JID and client id: one pre-change row without
  occupant identity and two rows with conflicting occupant ids, which keeps all three separate. The
  legacy row can then remain unread after the pointer names a qualified occupant. Even the two-row
  mixed form occurred zero times across 50,163 measured cached room rows; the wider same-room,
  same-millisecond superset had 11 pairs (0.02%), and the three-row form is narrower still. The limit
  ends for the legacy row once a new mint carrying occupant identity replaces its pre-change
  representation, because the pair is no longer mixed.
- **The occupant component is derived from stored identity.** A row stores its occupant-id
  (`StoredRoomMessage`) and a pointer stores its own (`PointerIdentity`). `room_ts_from_id`
  orders the unread cursor's walk; the full comparator decides which rows count.

**This is forward-looking, not a repair.** Rows and pointers written before the rung existed carry
no occupant identity and cannot acquire one, so a pair already ordered wrong stays ordered wrong.
Nothing recovers an occupant-id that was never stored.

The final room component is produced by `makeCacheOrderKey` from the row's archive discriminator
and confirmation state, conservatively treating absent confirmation as uncertain. The component
is absent when the reference has no archive ID. A validated `localRowRef` supplies these fields after
identity confirmation, so enrichment keeps the row in its established local order. Lexical comparison of this
component is only a deterministic local convention after all previous components tie; it never claims
that one opaque server ID was issued before another. Resident sorting, archive unread counting,
divider placement and pointer advancement use the same comparator. Direct-chat ordering is unchanged.

New pointers persist this component in `order.tiebreak.row` separately from their current reference
identity. Both JSON persistence paths retain it. Adding an archive name with `withArchiveId` preserves
the existing order object; serialization does not reconstruct order from an enriched identity.
The message cache needs no schema change or data rewrite: rows already contain the canonical or
validated local reference, and the indexed unread cursor rechecks every candidate against the full key.

Older pointers lacking `row` keep their saved timestamp, identity, and earlier tie-break components.
For rows sharing all those components, counting treats missing row evidence conservatively: every
matching row can remain unread, including the pointer's own row. Opening a room refines this missing
component before placing its divider when the saved archive identity uniquely matches a loaded row
at the same timestamp and earlier tie-break components. A viewport read uses the same resolution;
both preserve the pointer's identity and timestamp. An ambiguous old reference cannot refine it,
and reading a different row in that same tied group cannot infer a missing position. A read in a later
millisecond, or beyond an earlier established tie-break component, advances normally and clears the
bounded overcount once complete archive/transient derivation proves zero. Combining incomplete and complete saved pointers
within the tied group retains the conservative incomplete position. No pointer is dropped, no count
is globally reset, and no network read is used to obtain this evidence.

Room cache windows resolve their exact anchor first, retain it, and select neighbors in the same
local order. The `room_timestamp` index reads the anchor's entire timestamp group and completes
the groups at either requested window boundary before sorting and slicing. A large same-millisecond
group therefore costs a group read, but does not require scanning unrelated room history. An omitted
`after` retains the existing load-around contract of loading the remaining cached tail.
Direct-chat windows resolve the qualified anchor, read its complete `conv_timestamp` group, and
keep the anchor while slicing the requested neighbors. Rows sharing its client ID are not removed
as duplicates (`getMessagesAround` in `utils/messageCache.ts`). This cache window selection does
not add a discriminator to persisted chat read order.

Transient room unread entries carry the same occurrence and authority evidence as resident messages.
Shared aliases only locate candidates: distinct confirmed archive rows remain separate, and cache
commit or retraction removes only the validated matching entry. A failed write keeps its transient
contribution until a later valid read passes it. Live notification construction carries the complete
room message so pointers preserve both confirmation and validated local order.

Protocol references follow the same split. `getMessageReferenceId`
(`packages/fluux-sdk/src/core/modules/Chat.ts`) returns the `stanzaId` for a groupchat
message when one is known, and the message id otherwise — per XEP-0461, only groupchat references
use a stanza-id. `sendRetraction`, `sendReaction` and replies in `sendMessage` use this wire rule.
A reply to a selected room row passes that row as `ReplyTarget.message`, and its `stanzaId` is
used; a bare reference can supply `ReplyTarget.stanzaId`. See the API comments in
`core/types/outgoing.ts` for the precedence over lookup by client ID.
MUC whispers are the exception: they are `<no-store>`, so the reference is the `originId`
(see `resolveWhisperRouting`).

A room reaction or retraction on a selected row passes that row as a `RoomMessageTarget`
(`core/types/room.ts`). Its archive ID picks the row that carries it, or once carried it; without
one, its client ID, author and audience do (`selectedRoomRows` in `utils/messageIdentity.ts`). A
row that only shares its client ID is never taken in its place. The same row decides whisper
routing, the wire reference and the local update, so a whisper keeps its private recipient and a
retraction reaches the chosen row. The saved copy written is the one the selection names, in the
window or out of it (`getSelectedRoomRow` in `utils/messageCache.ts`): one carrying its archive ID,
or else its client ID, author and audience, never one that merely answers to the reference. A bare
string is read as a receiving client reads it, among the rows of one audience: a row with that
archive ID first, then the lookup by client ID (`findRoomMessageIndex`).

Every path reads a room reference through one resolver, `resolveRoomReference` over
`roomReferenceCandidates` (`utils/messageIdentity.ts`), with one ladder per use: a reaction tries
the archive ID, then the client ID or a correction's archive ID, then the origin ID; a retraction
reads archive-first (archive ID, a correction's archive ID, origin ID, then the client ID). Only
rows of the audience it came through count, the best rung any of them reaches wins before the
author is checked, and the rows there count as one message only when every pair of them are copies
of it: a row without an archive ID can match two messages that are not each other, and two messages
there leave it applied to neither. The sender checking its own action, a live arrival and an archive
page all read it this way; a deferred retraction replayed later is applied only at an archive ID.

When the reference sent is not the row's archive ID, a receiving client may resolve it to any row
answering to it, so `resolveRoomActionTarget` refuses with `AmbiguousMessageTargetError` while
another resident or saved row of the same audience answers to it; for a retraction, only rows of
the same author count (XEP-0424), along with any row answering at a better rung than the chosen
row, since a receiver settles on that rung before it checks the author. A saved row is placed on
the ladder by the tiers its cache indexes matched, aliases included, not only by the IDs its fields
still show. A selection the client itself cannot tell apart, or a bare string naming several
rows, is refused the same way (`reason: 'indistinguishable'`). The saved check reads every identity
tier of the cache through its indexes, aliases included (`getRoomReferenceCandidates`). It sees only
what the cache keeps apart: two saved rows the cache merged on `from`+`id` stay one row there.
Because that read waits, the target, its reference, its whisper recipient and the resident rows are
read again once it returns; a failed read, a change of account, a reference that changed meanwhile
or a whisper nick now held by an occupant that cannot be shown to be the same one (by occupant ID
or real JID) refuses the action with `reason: 'unchecked'`. A retraction of a message sent to the
whole room goes only by the archive ID the room gave it, the one reference receiving clients apply
it at: a selected row without one is refused with `reason: 'unarchived'`. A bare string naming a
resident row by another of its IDs goes as that row's archive ID; one naming no resident row goes
only when it is the archive ID of one saved message of the author's, and is refused as
`'unarchived'` otherwise. Either way the string is also checked as given, and another resident or
saved row that answers to it refuses it as `'indistinguishable'`; for a retraction that is a row of
the same author, or any row answering to the string at a better rung than the named row does, such
as another occupant's message whose archive ID it is.

A received room reaction, live or replayed from the archive, is resolved against the window, the
archive page it came in, if any, and the saved history together, in the audience it came through: a whispered
reaction reaches only the whisper with that occupant, and it is applied only when one message
answers. A room reaction whose reference is a saved row's archive ID goes to that row even when
the window or the archive page holds a row with that client ID. A reaction the window answers by
archive ID is applied at once; any other waits for the saved history, and the reactions that
arrive after it wait their turn, so each room's reactions are applied in the order they arrived.

A received room retraction resolves archive-first among the sender's own messages in the audience
it came through: a whisper retraction reaches only whispers, a room one only room messages, and a
pending retraction keeps that audience (`isPrivate`), in its record and its aliases, so a room
retraction and a whisper retraction on one reference never take each other's place. It is applied
only to one target verified when it is handled. A live retraction the window answers at the archive
ID is applied at once. Any other is read once against the saved history and then the window as it
is at that moment (`retractUnresidentRoomTarget` in `stores/shared/retractionStorage.ts`): one
message answering is retracted, in the window or where it is saved; two of the author's messages
answering, or a saved history that cannot be read, leave it applied to nothing; none leaves it
pending. A retraction sent to the room is applied only at an archive ID, the message's or an
edit's: a row on an archive page not yet handed over is neither shown nor saved, and may answer to
the same client or origin ID, so below the archive ID a room retraction is applied to nothing. Only
a whisper's retraction, which names a whisper the room does not archive, is applied below it, and
never to a first delivery received after the retraction. An archive page reads its own rows, the
window and the saved history together the same way, once, and applies the retraction only where
they name one message at an archive ID. A pending record is applied
later only at an archive ID, the message's or a correction's, which no other message carries: by a
replay when its target loads (history load, archive page, edit reconciliation, reply, search result
or snapshot) or by its target's own cache write. Below the archive ID it is applied to nothing,
since a message the caller does not hold may answer it too, and a message-link preview leaves its
quote as it is unless the retraction names the quote's archive ID or an edit's. So a retraction that arrives before a message it names only by client or origin ID
leaves that message shown. The room's preview shows a retraction only when the retracted message
has the preview's audience, so a whisper stays the preview when a room message with its client ID is
retracted. A selected row without an archive ID is retracted where it is saved only in the copies
the cache would merge it with, in its own audience. The ledger record of a retracted room message
keeps its audience, a whisper's with the counterpart it names, and one kept before records had an
audience takes no alias of either; when that message had an archive or origin ID, the record
applies only to a row carrying one of them. Only an exact room archive ID can bypass the
receipt-time check. An origin ID alone cannot make a later first delivery inherit a deletion,
whether the deletion is still in the ledger or already saved on the original row.

On the receiving side, callers select a reference-resolution policy from §3 according to the
operation's trust requirements.

## 6. When the archive id is missing

A read position names itself through `PointerIdentity`
(`packages/fluux-sdk/src/core/types/readState.ts`), a two-state discriminated union:

- **`addressable`** — `makeReadPointer` uses the direct chat's `ownArchiveId` and `ownArchiveBy`
  when both are known, even without `stanzaId`. Publication checks that authority against the
  active account. A `stanzaId` without a known pair remains a legacy fallback; room publication
  instead requires the room/account confirmation in §4.
- **`local`** — the row has no archive name yet. An outgoing 1:1 message may never get one if the
  server does not echo it back. A client-generated `origin-id` is not publishable; the tracker
  can use a publishable row at or behind the pointer instead.

Direct-chat sync orders positions in the account archive. A verified node position is still
usable off-window; a legacy alias does not supply competing order evidence. A node marker that
cannot be ordered stays pending and must not be overwritten on the strength of an alias.

What a caller should do with a missing archive id:

- **Do not fabricate one.** No model can conjure it; the type is what forces the branch to be
  handled.
- **Keep using the lower tiers.** Dedup, cache lookups and local rendering work on
  `originId`/`from`+`id` (§3).
- **Wait for convergence, bound by identity.** `withArchiveId`
  (`stores/shared/readPointer.ts`) attaches a later-known archive id to a `local` pointer.
  It touches the name only, never the order; the caller must bind by identity, never by timestamp
  or by an `origin-id` two rows share; and a `floor` pointer is never enriched.
- **Fall back on order, not on name.** `PointerOrder`
  (`core/types/readState.ts`) separates an exact position from a `floor` — "at least here" —
  and comparators answer the two differently on purpose.

## 7. Do not

- **Do not treat a client `id` as an identity.** It is a name in one stream, reusable across a
  restart, and the lowest identity tier only in combination with `from` (`messageIdentity.ts`).
  **No durable message-cache row may key on it** — that is what the v5 chat migration exists to
  undo (§5).
- **Do not name a row with a client id alone.** After a nick reassignment it names two of them, and
  a bare-id lookup silently takes the first. Scroll anchors, the divider, the viewport report and
  the read pointer all speak `MessageRowRef` (§4).
- **Do not compare archive ids from different archives.** A message can carry several
  `<stanza-id>`; only the one stamped `by` the archive you are addressing is meaningful there
  (`messagingUtils.ts`). Comparing across archives, or across rooms, is what the room
  scoping exists to prevent (`messageIdentity.ts`, `messageCache.ts`). A MAM coverage bound or
  displayed marker in a direct chat names the account archive. Look up its verified pair first;
  use the generic stanza ID only for a legacy row without a known archive pair. A resident legacy
  alias cannot settle a displayed marker until the scoped cache has been checked successfully.
  Before comparing a legacy publish candidate with a verified node position, check the candidate
  against the same archive too. Only a verified pair can replace the candidate’s order; a cached
  legacy hit with the same generic ID may describe a different row.
- **Do not establish identity from a clock alone.** Archive or occupant disagreement separates
  occurrences. Timestamp equality only corroborates the other evidence required for legacy room
  confirmation (§2); missing proof can keep uncertain rows separate. The delivery-channel clause
  (§3) compares two receipt instants read off the client's own clock (`receivedAt`), never a stamp,
  and separates copies only when the later-received one is a first delivery; the stamp comparison
  that picks a re-delivery's target among rows it cannot otherwise choose between comes last.
- **Do not read stability as identity.** `originId` is stable and sender-assigned, which makes it a
  good echo-dedup key — but two rows can share one, which is why `withArchiveId` forbids binding
  through it (`readPointer.ts`). Reference lookup follows the explicit policies in §3.
- **Do not assume an archive id, once seen, is permanent.** It can be revoked when the archive
  purges it (see §2).
- **Do not infer server chronology from an archive id.** The final row component in §5 establishes
  a deterministic local tie-break only, not the order in which the archive issued its IDs.

## Related

- `docs/MAM_CATCHUP.md` — how archive ids and timestamps anchor catch-up and pagination.
