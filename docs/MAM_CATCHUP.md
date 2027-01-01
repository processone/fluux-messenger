# MAM Catch-Up Strategy

This document describes how the SDK uses Message Archive Management (XEP-0313) to keep conversations and rooms up to date, both on initial connect and during normal use.

## Problem

When Fluux is closed, messages continue to flow between contacts and in rooms. On reconnect, only sidebar previews were refreshed (fetching the latest message per conversation). The actual message history was only populated lazily when the user opened each conversation. This meant messages exchanged while offline were not visible until the user navigated to every conversation individually.

Additionally, if a roster contact sent a message while offline but there was no prior conversation, the message would never be discovered, because the catch-up only covered conversations already in the store.

## Overview

The SDK uses a **hybrid lazy + background** approach organized into five layers:

| Layer | Trigger | Scope | Speed |
|-------|---------|-------|-------|
| **Conversation catch-up** | [Fresh-session readiness](#1-fresh-session-readiness) | Non-archived conversations, excluding the active one | Slow (max=100, concurrency=2) |
| **Roster discovery** | After conversation catch-up, subject to cooldown | Roster contacts without a conversation | Fast (max=5, concurrency=2) |
| **Archived check** | After roster discovery, once per day | Archived conversations | Fast (max=5, concurrency=3) |
| **Room catch-up** | 10 s after background sync starts; per room on SM resume | Confirmed, inactive MAM-enabled rooms | Slow (max=100, concurrency=2) |
| **Lazy fetch** | User opens a conversation/room | Single conversation or room | On demand |

An archived conversation records when it was archived (`archivedAt`, never
earlier than its newest known message). Any incoming message timestamped after
that moment unarchives it, whichever path lands it first: a live or replayed
stanza, a MAM merge for the active or a background conversation, or the archived
check's preview. Older history and our own messages leave the flag alone. A
conversation the server list archives on a new or cleared profile is archived
from that moment, so the archived check refreshes its preview and preserves the
user's flag. The store rule is covered by
`packages/fluux-sdk/src/stores/chatStore.archiveRevival.test.ts`; the preview and
publication regressions are in
`packages/fluux-sdk/src/core/modules/MAM.archivedFlag.integration.test.ts`.

## Scoped retrieval status

`connectionStore` is the single owner of retrieval activity, scope ownership and
phase timing. Its ephemeral
`updates` record is keyed by `chat:<bare JID>`, `room:<bare JID>`, `messages`
and `rooms`. `beginUpdate(scopes)` registers running work and returns an
idempotent release. Overlapping registrations share one start time per scope.
Only this module schedules presentation: silent before 2 seconds, brief text
from 2 to 5 seconds, then a fixed icon until the final registration ends.
There is no success timeout. Only conversation headers select their own scope;
mounting, navigation and unmounting do not schedule or reset update time.

The same registration derives the public `isCatchingUp` and `catchUpStartedAt`
aggregate. A producer never registers a separate catch-up handle alongside its
scope handle. Unknown preparation or a scheduled pass uses `beginUpdate([])`:
it preserves the public aggregate without creating a local scope or deadline.

Foreground cache hydration, targeted background catch-up and roster discovery
register conversation/room work with the appropriate list. Preview-only work
registers only its list. Scheduled room waits, unknown session preparation,
normal live messages and older-history paging do not register local work.
Stream replay reception is marked until the existing ping answer; known-target
decryptions and delayed room publication retain separate registrations until
integration ends, even after the global replay wait expires. On a cache miss,
room previews classify encrypted archive entries before parsing, just as room
history does, without publishing them to the timeline.

Conversation subtitles show “Retrieving messages…” only during the brief
phase, then restore presence/topic beside the icon. Lists and unrelated sections
have no retrieval indicator or announcement, including for list-only work.
A header covered by the mobile member pane is silent; returning reads the
original episode without restarting its time or replaying historical completion.
Its explanation is available by hover, keyboard activation and touch. The room-info
control retains its original full free width, with links and the explanation as
separate interactive targets, never nested buttons. Contextual accessible
announcements describe the start and the end of displayed work; the end wording
does not assert success after
an error. Each mounted announcement region observes only transitions for its
current scope while healthy; changing scope or returning from verification does
not replay an end stored by an earlier episode. The region clears each committed
notice after a 1.5-second assistive-technology delivery window, leaving only the
icon's hidden explanation in settled icon-phase header text. Browsers expose no
screen-reader speech-completion acknowledgement; this is a delivery opportunity,
not detection of the end of speech. Replaced or unmounted regions cancel their
pending cleanup, and cleared notices do not refill on phase changes. This local
notice lifetime never changes SDK activity, scope state or phase deadlines.
Own presence and unrelated sections do not display retrieval work.
Global reconnection and verification retain their separate presentation.

Disconnect/reset cancels the owner's deadlines and invalidates old releases
using the existing session epoch. Nothing in this status record is persisted,
and status tracking does not change network scheduling, encryption, read state
or the loading of older messages.

## Message Updates During Cache Hydration

Chats and rooms share the ordering boundary in
`packages/fluux-sdk/src/stores/shared/messageUpdateHandoff.ts`. Cache loads include their
resident-store commits. Standalone link previews resolve and persist within that boundary;
a preview for a nonresident cached target is applied if its target becomes resident.

Reactions and ordinary resident message updates, including archive ID restoration and poll
reconciliation, keep their synchronous store mutation and start their existing cache writes
immediately. Their reconciliation waits for preceding hydration, selects only accepted fields,
and skips fields superseded by a newer pending update to the same target. Account, store-reset
and entity-generation guards cancel obsolete handoffs. The handoff never inserts an unknown
target or replaces a resident row with an old whole-row snapshot.

Correction/retraction sinks and source-owned content updates retain their native ordering and
preview source ownership. Correction completion can depend on hydration and decryption of the same revision;
making hydration await that completion creates a cycle. Pending retraction notes remain
synchronous. Delayed room arrivals retain their publication owner: dependent updates wait for
that publication before entering the shared handoff, without requeueing the arrival itself.

Controlled store-binding regressions are in
`packages/fluux-sdk/src/bindings/messageUpdates.integration.test.ts`; inactive and activation-time
preview rendering and cache reload cases are in `e2e/message-updates.ts`.

## Message Corrections

Corrections cross the SDK event boundary before history rows are deduplicated. The store checks
the target's author and applies the revision to the resident message or directly to its cached
row. This also covers background catch-up that only peeks at the cache. The original message's
timestamp and identity remain unchanged; reference aliases follow
[Message Identifiers](MESSAGE_IDENTIFIERS.md#3-canonical-identity-is-a-tiered-ladder-not-a-single-field).
Resident updates replay pending retractions when new aliases make their targets resolvable. Live
chat and room corrections also try the scoped cache handoff before creating a message for an unknown target.
Cache completions match the canonical target and author before copying correction content into a
resident row or preview. A source revision/payload precondition prevents a delayed completion from
replacing an intervening edit, while known predecessor evidence permits updating an older activation
snapshot; search indexing reconciles against the current cached row before atomically replacing
the document and its token postings. Both room preview projections change together. Account and
store-session changes cancel completion updates to resident state, including an account switch
away and back to the same JID.
Outgoing corrections select their predecessors at the current store/cache boundary after sending,
including when another device's edit arrived while encryption was pending. Genuine live mutations
also incorporate the current durable predecessor when the resident window is an older snapshot.
Their operation provenance is transient: history, decryption, and completion updates cannot reuse it.

Revision ordering uses archive chronology, known predecessor identities, and comparable live
observations within one receipt session. Receipt sequence is captured before asynchronous
decryption; counters from different sessions never order revisions. An archive echo can add aliases
and a date to the same revision without replacing its earliest live observation. Retained live and
archive observations are merged before content selection, including when the revision is an
alternative. Known archive provenance survives reloads, so a later live replay cannot gain fresh
ordering authority from its receipt alone.

An undated edit with evidence that it follows the held revision records that predecessor and the
archive chronology already observed. The signed content date retains its provenance separately,
including after deferred decryption; local wall clocks and signed device clocks do not order
revisions. Legacy rows without revision metadata have unknown chronology; a replay identified by
their known correction aliases cannot replace their saved text, while a genuinely new correction can. Selecting
legacy content also preserves its unknown revision identity; an older fetched revision cannot label it.

Equal-date room edits share their archive-order group across nickname changes when a stable
occupant ID identifies the author. Known target aliases share that group as well, including aliases
resolved by indexed, author-checked cache lookups when the original is outside the fetched page.
Conflicting archive revision IDs distinguish edits even when a sender reuses its client ID.
Predecessor identities retain their revision grouping; older flat predecessor metadata is read
conservatively so weak aliases cannot override conflicting archive identities.

Only observed predecessor relationships are retained. When two revisions cannot be ordered, the
unselected content and its metadata remain cached as an alternative. A provisional content choice
creates no predecessor proof; later archive evidence can resolve it. Distinct corrections sharing
an archive timestamp retain their observed entry order through predecessor identities, including
across contiguous query pages. Archive IDs and page positions are never converted into globally
sortable clocks.

When an incoming live correction leaves alternatives unresolved and MAM is supported or has
responded in the current session, its store/cache completion queues automatic archive reconciliation.
`MAM.reconcileCorrectionBatch` bounds each request and batch, first checking recent archive entries
and then walking forward from a known correction or original-message cursor. The walk retains its
cursor and observed order across batches up to a captured archive endpoint; a batch limit does not
discard unresolved work. It stops on resolution or retraction, that endpoint, archive completion,
missing or repeated cursors, request failure, or account/session/target invalidation. If evidence
remains unavailable, the alternatives survive for later evidence. Returned modifications must
resolve through the scoped, author-checked reference lookup to the queued canonical target,
including original IDs absorbed by an earlier cache merge.

Before emitting or returning history, queries reconcile their rows through read-only store/cache
bindings using the same revision selection as persistence. Reconciliation copies correction content
and identity/retraction metadata, preserving the fetched page's reactions and other history fields.
Room preview refreshes and single-message fetches use a retractions-only reconciliation pass,
so known moderation survives those paths without replacing their content from a cached revision.
Bounded search-context queries retain a newer cached edit even when its correction lies outside the
requested window. Failed cache reads fall back to fetched history and resident revisions. Queries
cancel when their initiating account or session changes, without emitting stale history or status.
Cache hydration refreshes correction state after its initial read and reconciles duplicates with
the current resident rows and previews, including latest and around-message loads. It preserves
resident reactions and rejects obsolete account, store, or entity generations.
Deferred recovery carries a write precondition naming the source payload, revision, author,
occupant and account. Resident messages, cached rows and sidebar previews independently check
that precondition before accepting recovered content or clearing the payload. A selected encrypted
correction is queued for recovery even when its original is outside the resident window.

Revision selection is implemented in `packages/fluux-sdk/src/core/types/message-internal.ts`;
the store/cache integration regressions are in
`packages/fluux-sdk/src/utils/messageCache.corrections.test.ts`.

## Authenticated archive signals

The account's message-cache database keeps authenticated 1:1 archive signals in
an `archive-signals` store, separate from readable messages. Records are keyed by
conversation and the queried account archive's exact MAM result id. Plaintext
MAM reactions share this journal with authenticated decrypted signals. Reactions,
retractions, corrections and link previews retain their stanza and
security metadata, so a later archive replay can process them without decrypting
the ciphertext again, even before the encryption plugin registers.
Deferred recovery uses the qualified `ownArchiveId` and `ownArchiveBy`, rather
than treating an arbitrary stanza-id as evidence from the account's archive.
Older placeholders without that provenance use the existing retry path; a
subsequent MAM replay supplies the exact archive identity for the journal.

Recording a signal, applying its cached target effect and removing its encrypted
placeholder share one IndexedDB transaction. Deferred recovery checks the
captured content revision inside that transaction before writing anything; a
newer correction rejects the recovery. An abort preserves the old target and
placeholder. The shared peer/global retry path leaves unread unchanged on
rejection or persistence failure and recounts only after commit, including for
the active conversation. Custom stores can supply the optional
`rememberArchiveSignalForRecovery` binding for the same atomic recovery contract;
the ordinary `rememberArchiveSignal` binding retains its existing signature.
If the target is absent, the record retains a pending effect;
history reconciliation projects it onto the arriving target, and saving that
target commits the effect and completion together. A delayed write of the old
encrypted placeholder cannot recreate a completed signal as a readable row.

Reaction ordering is per canonical target row and author: archive timestamps order
journal entries, with the persisted first-observation sequence breaking equal-time
ties. Replaying an existing entry retains its sequence. Applied entries still
prevent older reactions through another alias from replacing the selected state.
The default bindings synchronize the cache-selected row into resident state rather
than replaying the original reaction or resolving its wire reference against a
partial window. Shared archive identity permits different client-id aliases;
conflicting archive identities remain separate. Per-author reaction timestamps
persist with the row, including empty removals, so history reconciliation preserves
newer live reactions after reload. The executable recovery and MAM regressions are
in `packages/fluux-sdk/src/core/archiveSignals.integration.test.ts`.

Retraction erases matching journal stanza content and content-bearing update
fields while preserving processed-signal identity. Author-qualified retraction
evidence also covers absent targets and later journal writes. Erasure looks up
affected target references through the journal's target index and skips records
already erased; ordinary message saves do not scan the full journal for erasure.
See `packages/fluux-sdk/src/utils/messageCache.archiveSignals.test.ts` for the
existing-record, absent-target and late-write erasure regressions.

This journal is deduplication evidence, not contiguous archive coverage. Queries
may return a known signal again; their existing RSM cursors, page completion,
gap tracking and read pointers still govern catch-up. A memoized signal-only
page cannot certify that intervening messages were downloaded or read. Cache
clearing removes the corresponding journal records.

## Detailed Flow

### 1. Fresh-Session Readiness

Background sync starts on a fresh session once three facts hold, in any order: the server
advertises MAM; the session lifecycle has emitted `freshSessionInputsReady`
(roster and conversation-list requests settled, including failures, and any
available list merged after roster settlement); and the transport still reports
the session live. Input readiness precedes any roster-error propagation and is
independent of presence and bookmark setup. A failed, disconnected, or expired
setup writes no cache marker; an SM resume without a marker upgrades to fresh
setup. Readiness is tracked by session generation so a prior session's signal
cannot start the current one. Server discovery can finish before either input,
so waiting for MAM alone would snapshot an empty store on a cold profile and
send no query at all.

The lifecycle also emits `freshSessionDiscoverySettled` for the current session
when server discovery finishes, including failure or a response without
capability data. Once the inputs have settled, missing capability data schedules
one retry at a time, after the previous attempt settles. The wait starts at 5
seconds and doubles up to a 60-second ceiling. When the
domain does not advertise MAM, a valid account-JID answer without MAM or an
explicit account error reply (`StanzaError`) treats account MAM as unsupported
and retains the known domain features. A timeout, lost connection or unusable
answer still leaves capability knowledge unknown. The preparation owner remains
held: an unknown capability is not proof that archive sync is unnecessary. The
iOS unread publisher does not wait for archive catch-up, so it can publish the cached
count before unseen arrivals are fetched and republishes as they land. A successful MAM result starts the normal pipeline with its own
owners; a definitive negative account result releases only preparation. Retries
stop on disconnect, resumption, supersession, cleanup or a known capability result. Discovery also rejects stale-session results, so
an old reply cannot install another account's capabilities or release new work.

Archive reads and roster discovery can proceed when the server conversation
list is unavailable. List reconciliation and replacement-publishing rules are
owned by [Conversation List Sync](XEP-CONVERSATION_SYNC.md#4-operations).

### 2. Conversation Catch-Up (slow, background)

Starts once [fresh-session readiness](#1-fresh-session-readiness) holds. Archive
results refresh the sidebar previews as they arrive.

- Calls `catchUpAllConversations()`.
- For each non-archived conversation:
  - If there are cached messages: sends a **forward query** with `max=100`,
    preferring an id-exact `after` cursor from the held archive edge. When the
    edge has no archive id, such as the user's own last send, it falls back to
    an inclusive `start` timestamp.
  - If no cached messages exist: sends a **backward query** with `before=""`, `max=50` to fetch the latest messages.
- **Open conversation, newest first.** The conversation on screen sends its first
  forward request with a one-page cap. When that page is incomplete, it sends
  the newest page (`before=""`, `max=50`) at once, then resumes the same forward
  walk from the first page's last archive id, with the original walk origin, for
  two more pages. The newest page records its gap as usual but passes
  `keepCoverage`, so the coverage record stays as the walk leaves it; the
  resumed walk, or today's bail after it, settles coverage. Held rows, gaps,
  coverage and the caught-up flag end as they do when the walk runs first. The
  newest page reaches the screen after two requests. The walk alone shows it on
  the third request for about 250 missed and on the fourth, after the bail, for
  500 or more; a gap the walk would finish in two requests (101 to 200 missed)
  now takes three requests, with the newest messages still shown after the
  second. A walk that is still incomplete ends with today's bail, so a long
  catch-up can still leave a recorded gap with "Load missing messages". A purged
  edge has already fallen back to the newest page and sends no second one. A
  background conversation keeps the three-page walk, and a manual room repair
  keeps its own larger page cap; neither sends an early newest page. In a direct chat, the probe's rows stay out of the view until
  the walk replays them, so a retraction on a later page applies first; the
  newest page still shows.
  See `packages/fluux-sdk/src/core/catchUpNewestFirst.integration.test.ts`.
- A completed forward walk can seed a missing contiguous-coverage record. The
  resume cursor is the preferred bottom; a timestamp-resumed walk instead uses
  the oldest persistable archive id returned by that whole walk. An incomplete
  walk never seeds coverage.
- Coverage keeps raw MAM `bottomId` / `topId` cursors for pagination, including
  cursors that name bodyless signals. Its separate `countBottomId` names a
  persistable message from the same contiguous walk. `null` means the walk has
  no materialized counting anchor yet; legacy records without the field still
  resolve their raw bottom through the cache.
- Coverage changes wait for the walk's cache writes to succeed, then trigger
  an unread recount, including for the active conversation. Signal-only walks
  retain their pagination cursors but cannot certify an unread count.
- Page-triggered recounts remain pending until history loading and cache writes
  finish, even when coverage is unchanged. With sufficient archive coverage,
  reconnect catch-up updates unread badges without opening the conversation.
  See `packages/fluux-sdk/src/core/reconnectUnread.integration.test.ts` for the
  shared conversation and room regression coverage.
- A completed forward catch-up can also repair an unusable counting anchor,
  even when it returns no messages. The replacement must resolve from that
  walk's resume cursor or persistable extent; an unrelated cached message is
  not proof of continuity. A recount can drop the exact unusable record while
  that lookup is in flight without discarding the completed walk's proof. A
  newer coverage record, an independent purge, or a stale account or entity
  still prevents that handoff. Repair never moves the read pointer or counts
  from a pointer below its proven bottom. Bounded repair queries and walks
  carrying message modifications cannot certify coverage without a durability
  proof.
- In rooms and direct-chat SDK consumers without the shared opening queue, for
  an inactive entity whose XEP-0490 read marker is still unresolved, a second phase looks for the marked message, cheapest place first. The store
  orders the marker from the message cache every time the marker is delivered,
  so the session seed of a marker stashed in an earlier session is enough when
  the message is cached. A migrated floor pointer whose own message the cache
  does not hold is ordered by its timestamp, the boundary the unread count
  uses: a marker strictly after it advances the pointer, and one at or before
  it stays pending. The second phase checks the cache once more and
  stops when the cache holds the message, then asks the archive for the
  message by id. The lookup uses plain RSM paging, since the XEP-0313 `ids`
  field is optional and ejabberd does not implement it: one-item pages ask for
  the message just before the id, then the one after that predecessor, which is
  the marked message exactly when the archive holds it. A returned message orders
  the marker without being stored, and a backward walk descends to its
  timestamp from the upper edge of the recorded gap holding it, else from the
  bottom of the held history, so the messages after it can be counted. The
  message is absent when the server rejects its id as a cursor
  (item-not-found), or another message, or none, follows its predecessor.
  A returned entry this client does
  not display proves the message exists but cannot be placed, so its marker
  stays pending without a walk.
- Each search logs one `Read marker search` line naming the entity (a
  conversation by its domain only), the archive lookup's answer, how the
  search ended, and the gap-fill and walk pages it used.
- When the archive cannot answer (a query fails or returns no `<fin/>`), the phase fills the recorded gaps newest first, then walks
  backward below the held history. All of it shares one page budget per pass.
  A page cap, an active-entity bail, and a missing or non-advancing cursor are
  inconclusive, so the marker remains pending. An archive-start response
  proves absence after a walk that descended from the live edge, after a
  fetch-latest response that returned the whole archive, or after a walk that
  started at the coverage bottom when no gap is recorded and the coverage
  bottom is still cached. A coverage record whose bottom is no longer cached
  is dropped instead.
- When the server proves that the frozen marker is absent and it has not been
  replaced during the walk, the chat or room store removes only that pending
  marker, recomputes unread from the local pointer, and allows the local read
  position to publish. The read pointer itself never moves. A session-scoped,
  account-and-entity-keyed negative cache prevents the same stale MDS seed from
  restoring the marker before the replacement publish lands; seedless passes
  remain pending for a later session.
- Runs at **concurrency 2** to be gentle on the server.
- Errors are silently ignored per conversation (best-effort).

#### Opening a direct chat at a synced read position

A fresh-session XEP-0490 item can arrive before archive discovery creates its
conversation. The sync side effect retains the item and applies it once the
conversation exists; a marker alone does not create a conversation.

Direct-chat activation first tries to resolve a pending marker from the local
cache. On a miss, an online client with MAM reuses verified anchor evidence from
this account, session and chat, or locates the entry by archive ID. If the
verified marker is at or behind a cached, exact local read boundary with no
later known gap, it needs no context page. A verified wrong-chat entry cannot
hold this chat's pending position or cause another probe on redelivery; a failed
or inconclusive lookup stays retryable after a short cooldown.

In the app, marker-specific catch-up and opening share the same operation.
After a fresh connection has both cache access and a completed marker seed,
Fluux can prefetch missing anchors for at most two inactive sidebar chats, one
at a time, regardless of pin state. Each speculative lookup uses the existing
anchor probes, at most one context page, and a five-second deadline. Selecting
a chat adopts matching work and can resume forward from the next cursor using
the selection's own five-second archive budget, even if the marker changes.
Coverage catch-up still uses the downloaded edge rather than the read marker.

The selected header shows while Fluux prepares the message pane. Detached
pages preserve archive gaps rather than inferring coverage. The composer,
viewport reports, and staged read position wait for activation. A temporary
legacy alias does not cancel the valid displaced marker's lookup. Activation
places the unread divider only within the known stretch after the synced anchor. If that stretch ends at a gap before any incoming row, the anchor
is an automatic fallback for this conversation, not a jump that replaces a saved
position or an explicit target. With no available anchor, activation falls back
to local history. This does not change room activation.

### 3. Roster Discovery (new conversations)

Runs after conversation catch-up, subject to an hourly cooldown. A pass with
an empty roster, or one that skips pending contacts because the connection is
offline, does not spend the cooldown. A nonempty roster whose contacts all
already have conversations counts as complete; individual query failures remain
best-effort.

- Calls `discoverNewConversationsFromRoster()`.
- Gets all roster contacts via `sortedContacts()`, then filters out those that already have a conversation in the store (active or archived) using `hasConversation()`.
- For each remaining contact, sends a **backward query** with `before=""`, `max=5` to discover recent messages.
- If messages are found, discovery creates the conversation entry with its latest-message preview; opening it loads more history on demand.
- Runs at **concurrency 2**.
- Errors are silently ignored per contact (best-effort).

### 4. Room Catch-Up (delayed, background)

Triggered 10 seconds after background sync starts, giving rooms time to finish joining via bookmarks and to discover MAM support. Presence and bookmark setup may still be running when the timer starts.

- Filters rooms to those that confirmed self-presence in the current session,
  are still joined, support MAM, are not Quick Chat rooms, and are not active.
- Peeks at each room's cached messages and uses the same forward/backward query,
  coverage-bootstrap, durability, and unread-recount rules as conversation
  catch-up.
- An open room uses the newest-first order described under
  [Conversation Catch-Up](#2-conversation-catch-up-slow-background); background
  rooms keep the three-page walk, since nobody sees their order.
- Revalidates the session, membership, active room, and foreground ownership
  after cache hydration so an obsolete background attempt cannot query MAM.
- Rooms that join or discover MAM after the initial pass are caught up once
  eligible. If a foreground attempt releases an inactive room, ownership is
  handed to this background path rather than issuing overlapping queries.
- Runs at **concurrency 2**.
- The 10-second timer is cancelled on disconnect and cleaned up on subscription teardown.

A complete, positive-sized, unbounded room fetch-latest that returned no raw
archive entries records session-only empty-archive proof. Filtering standalone
markers or other signals does not make a nonempty walk empty. A successfully
cached live room row with a room archive ID can materialize the first coverage
record from that proof and schedule the normal guarded unread recount. An
unrelated loading query delays counting, not anchor creation: if that query
fails, the retained anchor lets the automatic recount recover. After a
live write commits, a matching stashed private-sync marker is retried through
the existing cache-backed forward-only resolver, even if deactivation evicted
its resident row before the cache write. A pre-write cache miss finishes before
this fresh lookup, which can also recover a migrated floor from the cache. The
durable row's archive ID supplies `bottomId`, `countBottomId` and `topId`; a bare
remote marker never
establishes coverage or clears the badge itself. Resident-window changes preserve
the proof, while another archive merge, a session reset, room removal or lost
membership revokes it, including replacement by a not-joined room. Queries
share authorization within one membership, independently of loading request IDs,
so overlapping queries do not cancel valid empty evidence. A late empty reply
cannot reinstall proof after a leave or rejoin; ordinary archive pages still
merge. Recorded gaps, delayed rows and failed writes prevent this bootstrap.

On an SM resume the delayed pass never runs, so room coverage comes from the
resume seed instead: rooms joined, MAM-enabled, inactive, and **not** already
caught up to live are queried with `catchUpRoom`. Caught-up rooms are skipped:
SM replayed their traffic, and re-querying them on every resume is exactly the
cost this predicate avoids. The server marks each replayed stanza with a delay
stamped by its own domain (ejabberd) or the account's bare JID (Prosody); a room
message that arrives during that replay with every delay stamped that way counts
as unread like the live message it was, once: a copy the local archive already
holds does not count again. History the room stamps with its own JID does not
count, and neither does the same stamp outside a resumed stream's replay. A
delayed 1:1 message always counts as unread, so the chat store checks a 1:1
message that arrives during that replay with every delay stamped that way
against the local archive before counting it: a copy the archive already holds,
resent because the client never acknowledged it, does not count again when the
conversation's preview is that message or a newer one. The store saves its
state at most once a second, so a page killed just after a message arrived
keeps the message in the archive but restores a count without it; with an older
preview, or none, the resent copy counts. Other delayed 1:1 messages, such as a
fresh session's offline delivery, skip the check, because an archive page may
have stored them without counting them. Later arrivals and message updates for
that conversation wait behind the check, so they keep their order and find the
message.

The seed is evaluated per room rather than once, because `handleSmResumption`
re-fetches bookmarks after a long disconnect and joins any room that is not
currently joined, hundreds of milliseconds after the resume event. Such a room
is not in `joinedRooms()` when the resume handler runs, and the fresh-session
triggers that would otherwise cover it (the `room:joined` catch-up, the late-MAM
retry, the `mucJoined` preview fetch) are all disabled on a resumed session. It
therefore joins and is caught up as it becomes eligible, once per session.

### 5. Lazy Fetch (on demand)

Triggered by side effects when the user opens a conversation or room.

- If the conversation/room has cached messages: use the same id-exact forward
  cursor or inclusive timestamp fallback as background catch-up. The open entity
  probes one forward page, sends the newest page once when that page is
  incomplete, then resumes the walk (see section 2).
- If no cached messages: backward query for recent history.
- On a fresh session, the active room may display hydrated cache immediately,
  but it waits for successful self-presence (`room:joined`) in that session
  before querying its archive.
- A successful SM resume trusts preserved room membership and does not repeat
  foreground MAM for an archive already held locally. A room whose archive has
  never been held remains eligible on first open or late MAM discovery.
- The active-room catch-up revalidates room, join, and connection state after
  cache hydration; a superseded attempt cannot query MAM or clear its
  replacement's tracking.
- MAM support discovered asynchronously can trigger the active-room fetch only
  after the same session/join eligibility checks pass.

The detailed fresh-session, SM-resume, and cache-hydration invariants are owned
by the [confirmed-join design](superpowers/specs/2026-07-27-room-mam-after-join-design.md).

### Resident windows away from the live edge

Loading around an older message keeps that anchor and its context when the resident bound
trims the newer tail. Like scrolling back past the bound, this parks the chat or room window
off the live edge (`windowAtLiveEdge = false`). Forward and fetch-latest archive pages and live
arrivals do not append rows to a parked window: that would splice the newest messages after an
old one and hide the cached history in between. Archive pages still persist, refresh previews
and update gap bookkeeping; live arrivals still persist and update previews and unread state.
Archive-ID backfills can update existing resident rows without moving the window.

A latest-cache load returns its slice while leaving a nonempty parked window in place.
Scrolling down loads the intervening cache slices; `recenterToLatest` explicitly replaces the
historical window with the latest slice. An empty window can hydrate at the live edge even if
its flag was false.

For initial and manual catch-up, `catchUpSeed` selects the latest cached slice when the window
is parked and that slice is nonempty; otherwise it uses the resident messages. An open gap
(see [History gaps](#history-gaps)), or the gap the user asked to fill, still takes precedence
over this seed when selecting the query cursor. The
shared transitions and their regression cases live in
`packages/fluux-sdk/src/stores/shared/messageTimeline.ts` and `messageTimeline.test.ts`.

## History gaps

A gap records a known hole in the archive coverage of one room or conversation: history is
held below its `start` and, when its `end` is set, above that end. Each entity keeps a list
of gaps, ordered and disjoint; at most the newest is open (`end` unset, nothing held above).
The list is persisted (`fluux-room-gaps` per account for rooms, the chat blob for
conversations), and entries written as a single interval are read as a one-element list.
Each gap gets its own "Load missing messages" marker on the first message after its start;
a gap lying entirely below the loaded window gets none until the user scrolls back to it.

- A forward walk carries the timestamp it started from (`walkOriginTs`). It is contiguous
  from there, so each page moves up the start of every gap it reached, removes the gaps it
  crossed, and leaves the gaps below its origin untouched. A walk that reaches live removes
  every gap at or above its origin.
- A walk that started at the top of held history and stops short opens a new gap at its
  newest message. The fixed-window repair (`client.rooms.resync()`) heals the gaps inside its
  window but never opens one (`healGapsOnly`).
- A backward page shrinks or clears each gap it reaches into or across. A fetch-latest that
  leaves every gap unchanged and lands disjoint above the resident boundary records a seam.
- A detached date-lookup page records seams on both sides; when it lands inside a recorded gap,
  that gap is split around the saved page.
- Catch-up aligns to live from the open gap when there is one, otherwise from the newest
  held message, with one exception for encrypted chat recovery. Starting with the newest
  closed gap, Fluux checks each gap in reverse order until one lacks an archive ID at
  either boundary or its upper ID and timestamp do not match a cached row awaiting
  decryption. One forward walk starts at the lower ID of the earliest matching gap and
  uses the usual page budget. Other closed gaps stay recorded and heal on demand.
- XEP-0198 resumes a stream, but the original MAM IQ collector belongs to the old
  transport. After the bounded replay wait, Fluux retries only interrupted encrypted
  chat walks with a matching account and a still-recorded lower cursor. It runs at
  most two at once. The replacement walk uses the same page budget and can itself
  be interrupted. A fresh session or logout clears the in-memory retry records.
- Windowed context queries (`preserveGapMarker`) and walks without an origin leave the gaps
  untouched.

The transitions are in `packages/fluux-sdk/src/stores/shared/mamGap.ts`, with unit and
property tests beside it.

## Deduplication

The store layer deduplicates returned messages through the
[message-identity boundary](MESSAGE_IDENTIFIERS.md#3-canonical-identity-is-a-tiered-ladder-not-a-single-field).
In addition, the foreground and delayed room paths coordinate ownership: the background pass
excludes the active room, observes foreground coverage for the current
membership, and accepts a released attempt only after the room becomes
inactive. This prevents duplicate room archive queries instead of relying on
store deduplication alone.

## Concurrency

Preview, catch-up, and roster-discovery passes use `executeWithConcurrency()` from
`utils/concurrencyUtils.ts` to limit parallel MAM requests:

| Operation | Concurrency |
|-----------|-------------|
| Archived preview refresh | 3 |
| Conversation catch-up | 2 |
| Roster discovery | 2 |
| Room catch-up | 2 |

Lower concurrency for catch-up keeps server load reasonable during background work.

## Key Files

| File | Role |
|------|------|
| `packages/fluux-sdk/src/core/modules/MAM.ts` | MAM query methods, preview refresh, catch-up, roster discovery |
| `packages/fluux-sdk/src/core/backgroundSync.ts` | Orchestrates all background sync stages on connect |
| `packages/fluux-sdk/src/core/chatSideEffects.ts` and `roomSideEffects.ts` | Active conversation/room cache and MAM triggers |
| `packages/fluux-sdk/src/core/roomMamHandoff.ts` and `roomMembershipEpoch.ts` | Coordinates foreground/background room ownership across membership changes |
| `packages/fluux-sdk/src/utils/mamCatchUpUtils.ts` | Selects id or timestamp catch-up anchors and derives a walk's persistable extent |
| `packages/fluux-sdk/src/stores/shared/mamCoverage.ts` | Owns coverage bootstrap and extension rules |
| `packages/fluux-sdk/src/stores/shared/purgedMarkers.ts` | Holds session-scoped records of absent and superseded XEP-0490 markers |
| `packages/fluux-sdk/src/utils/concurrencyUtils.ts` | `executeWithConcurrency()` utility |
| `packages/fluux-sdk/src/core/modules/MAM.catchup.test.ts` | Tests for catch-up and discovery methods |
| `packages/fluux-sdk/src/core/roomSideEffects.test.ts` and `backgroundSync.test.ts` | Tests for room trigger, ownership, and handoff wiring |

## Sequence Diagram

```
Connect / Reconnect
│
├─ MAM support discovered AND freshSessionInputsReady AND session live
│  │
│  ├─ catchUpAllConversations()                  ← concurrency 2, max=100
│  │  └─ then: discoverNewConversationsFromRoster() ← hourly, max=5
│  │     └─ then: refreshArchivedConversationPreviews() ← daily
│  │
│  └─ setTimeout(10s)
│     └─ confirmed inactive room catch-up        ← concurrency 2, max=100
│
├─ User opens conversation
│  └─ fetchMAMForConversation()                  ← on demand, forward query
│
├─ Fresh-session self-presence for active room
│  └─ fetchMAMForRoom()                          ← after cache + eligibility checks
│
├─ Successful SM resume
│  ├─ retry interrupted encrypted chat gaps after replay
│  └─ trust membership; skip held room archive
│
└─ User opens eligible room
   └─ fetchMAMForRoom()                          ← on demand, cache first
```


### Hidden moderation rows in history navigation

Room history navigation continues past pages containing only messages moderated with the
whole reason `Spam` (case-insensitive, with surrounding whitespace ignored). Older history
walks the cache first, then follows raw MAM `page.first` cursors until a visible row, archive
end, error, stale target/account, or non-advancing cursor. Newer cache navigation uses the
same visibility rule. Other moderation reasons and ordinary retractions keep their visible
tombstones.

The durable cache retains moderation records for replay reconciliation; no schema or
`ignore` flag is needed. When a room's resident window exceeds its bound, hidden interior
rows leave memory before visible rows are trimmed. Compaction preserves the raw boundary rows for
directional pagination, and all new archive rows still reach persistence. Skipping hidden
rows does not establish archive coverage across cache gaps.
