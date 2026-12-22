# Room read positions

Fluux can show who has read through a message in a small private room using
XEP-0333 displayed markers. These are cumulative display positions, not delivery
receipts and not proof that someone understood a message.

## Privacy and controls

Sharing starts off. Enable **Share my read position** in the room's
details. Privacy, Off and account-sync help stay visible; **Sharing requirements**
opens the room and message eligibility rules without changing sharing.
This is the only consent needed for sharing and showing room positions.
Each room choice is saved privately on the account's server and follows the
account's updated clients. Enabling one room never enables another. There is no
room read-position control in Privacy. Notifications, bookmark names and autojoin
remain independent of this choice.

The room and its occupants can see this metadata, and the room archive may retain
it. Opting out stops future updates; it cannot retract previously stored markers.
Fluux hides other people’s positions and closes their reader list while this
room’s sharing choice is off. This does not delete received markers or change
what the room has already stored.

### Upgrading and older clients

Old device-local On choices are not account-wide consent and are never uploaded.
The updated client removes the account's old local sharing record behind its
compatibility fence before trusting server consent. Last-sent positions are kept.
An older executable reopening that updated profile sees Off; an already-running
or separately installed older app can still use its own local choice. Updated
clients cannot enforce revocation inside older code.

Missing, malformed, refused or unconfirmed server consent stays Off. Confirmed
On is kept only in memory. Choosing Off immediately hides peer positions and
cancels queued viewing work, before local persistence or server publication.
Pending or failed Off choices are saved independently on this device and survive
reopening. If local saving fails, the warning explains that sharing may resume
after reopening. If local Off is saved but the server change is unconfirmed, the
warning explains that other devices may still share. Confirmed replacement
choices converge without a permanent device-local override.

Every coalesced marker send freshly checks server consent. A missed change notice
cannot substitute an earlier On for that check. Reconnect, stream resume, account
changes and local clearing invalidate outdated operations. Foreground returns
expire viewing evidence and cached permission, but preserve explicit saves on an
unchanged session. Duplicate signals for one return share a refresh; leaving the
window expires that refresh. Background storage reloads do not occupy the return
refresh; a later return invalidates their viewing lifetime. Refreshing permission
never creates a viewed event.
Saving keeps keyboard focus and shows the room switch as busy. Saving and account clearing are asynchronous.
Web Locks support is not required.

### Private account storage

Fluux reads and publishes one item on the account's own PEP service per
canonical bare room JID. The item ID is the compact JSON array
`[roomJid,"read-position"]`. The node ID is `urn:fluux:room-preferences:0:`
followed by the lowercase hexadecimal SHA-256 digest of the UTF-8 bytes of
that exact item ID. The SDK's [canonicalizer](../packages/fluux-sdk/src/core/modules/RoomReadPreference.ts)
rejects resources and normalizes the room address before forming the ID.
Hashing avoids listing literal room addresses in node names; it is not encryption.

For `room@conference.example.com`, the node is
`urn:fluux:room-preferences:0:51d2f56323d0d225515312d3feefefc5a3616a54cd289a28be933748a0f74296`.
The item contains only the room, setting key and explicit `on` or `off`, never
a message position. For example, an explicit Off is:

```xml
<item id='["room@conference.example.com","read-position"]'>
  <setting xmlns="urn:fluux:room-preferences:0"
           room="room@conference.example.com" key="read-position" value="off"/>
</item>
```

Fluux creates the node with `persist_items=true`, `access_model=whitelist`,
`publish_model=publishers`, `max_items=1`, `send_last_published_item=never`,
and `deliver_payloads=true`. Those are creation defaults. For an existing node,
Fluux requires persistent items, whitelist access, the `publishers` model, and
exactly one affiliation: the account as owner. It accepts a positive safe
integer or `max` for the item limit, and does not compare the two notification
defaults on read-back. A missing item is distinct from an unavailable or malformed response;
neither permits sharing. Different room nodes cannot evict one another's
choices. Refused new-node creation leaves earlier choices intact.

Before publishing On, the client confirms a bare-account subscription to that
private node so explicit notifications can reach its other available resources. Room
hashes are not added to public capability advertisements. This account-wide
subscription remains with the node; closing one client must not unsubscribe
other clients. Active room views observe their node and retry observation of a
missing node without creating it. A known room notification expires permission
before a fresh validated read, even when no room watch is attached. Its payload
never authorizes sharing. A client that cannot confirm the subscription cannot
enable On; it can still attempt Off. Full-resource replies must match the active
connection's authenticated binding. Traditional stream resumption restores that
binding only from the same account's matching saved session, never from a requested
resource or the subscription reply itself. Older session records without a saved
binding do not gain one from their requested resource.

Local clearing stops old work and removes the selected account's local failed-Off
records and watermarks. It does not delete the server's choice. Opening the room
afterward requires a new server confirmation and fresh focused viewing. Delayed
clearing notifications must not cancel newer saves or erase newer unsaved Off.
Clearing also drops the named account’s cached reader positions and ordering,
even while signed out or viewing another account. Other accounts retain their
snapshots; confirming server On cannot restore erased snapshots. Account-local fence changes or record removal also purge snapshots when the shared clear stamp cannot be written. Retirement
preserves the existing account erasure identity across ordinary legacy edits, carrying forward the older local profile’s
opaque continuity identity before its first upgrade retirement. Recreating cleared
storage gets a new identity. A profile with no continuity identity or fence first
stores an independent opaque birth witness before queueing any upgrade work.
It learns its established identity only while that witness survives, then removes
the witness. Local clearing removes uncollected witnesses by account, including
ones left by an interrupted startup. Unconfirmed birth storage cannot authorize
On or retirement, but cannot erase memory-only Off. An attempted On that cannot
confirm its birth storage reports the existing local save warning. Verified
account-local clearing also expires older saves, retirements and memory-only
Off when the shared stamp cannot be written. If both that stamp and the compact
fence are refused, the existing verified account-local restriction supplies the
erasure boundary; ordinary legacy edits and retirement retain that verified
lineage. A failed write alone supplies none. Ordinary barriers carry the last
local erasure identity separately from their legacy-ordering epoch, so normal
retirement and legacy edits do not count as another clear. Post-clear Off keeps
its own boundary through delayed events. The existing legacy-format erasure
protections remain in place for older profiles.

<details>
<summary>Legacy local-format coordination and erasure</summary>

The following rules describe the retained local-only compatibility engine and
profile-erasure implementation. They are not permission to share in updated
clients; only the confirmed private server choice can provide that permission.

Scoped clearing removes target consent and watermarks before attempting to convert
unaffected preferences. It retains a verified denial-only restriction until an
account fence or shared seal replaces it; another scoped or full clear follows
the same rule. A first clear also installs denial when its account fence cannot be
saved, including when a retained linked proof cannot be read. An unreadable
continuity record is uncertain, not absent, and remains until a saved replacement
protects erasure. Conversion without overlapping protection stores its
self-contained choice before its compatibility fence, retaining linked proof
until that fence is saved. The erasable continuity record also binds the exact
validated input before the preference changes. A refused fence restores the original
preference, but that restoration alone is not protection: until an import barrier
commits, updated readers reject a different legacy or version-2 value even before
the first recovery read. Failed recovery retains this restriction until a supported
account fence exists; an older migration stamp alone cannot protect version-2 input.
Compact Off recovery also keeps that restriction until its replacement fence commits.
An unmatched retained input stays a restriction, never a permission link in that fence.
A matching witnessed input preserves independent choices through failed background
conversion or an unsuccessful On for another room, without granting the failed On.
Completion refusal after a saved fence leaves the protected replacement intact.
Overlapping linked and
shared protection instead mirrors combined revocations and ordering into the fence first, before
retiring either protector, so refusal preserves the surviving choices.
Refused unrelated conversion is reported without discarding its valid choices.
If an unrelated record cannot be classified while legacy import remains open,
a writable target-account fence or verified denial restriction protects erasure.
Sealing stays incomplete until that record can be read; no unverified exception
is created. Either protector requires classifying all unrelated accounts before
starting any conversion. Target protection is checked through denial metadata,
never by rereading its erased preference, so a refused preference read cannot
block an otherwise writable shared seal.
Direct fallback only erases the target's records and attempts its account fence;
it never replaces the shared guard. If that fence is refused and the shared guard
still permits the target, a writable erasable denial-only reservation rejects
stale legacy or version-2 import while recovery obtains a new storage turn.
The reservation uses the existing proof format in a separate account slot, never
replacing consent-bearing continuity. It binds opaque fence ordering and shared
identity, not room names. The clear captures its metadata boundary before
removing consent and never adopts a later fence for recovery. A committed room
choice changes that fence and remains valid even if it arrives immediately
after consent removal or immediately before or after the reservation write.
Unlocked cleanup removes watermarks before consent and retains exact or uncertain
continuity until a barrier protects retirement. A full sweep processes consent last
and retains continuity when its early seal fails. Initial unlocked compaction
precedes consent removal; only an ownership-checked coordinated turn may retry
compaction or retire proof afterward. A fence that becomes writable after deletion
is retried in the original coordinated turn or a guarded follow-up, never by
repeating ordinary erasure. Full recovery carries only the exact fence value it
successfully saved and the restriction removal it completed, never a later reread.
Scoped sealing preserves the shared generation and its open or sealed status.
It uses a non-authorizing entry in the existing account map to deny the target,
without changing another account's denial or waiting explicit choice. This also
protects denial installed after enumeration. Active or unreadable unrelated
restriction slots are left unchanged rather than converted.
The restriction defines a new ownership boundary without granting permission:
pre-clear opt-ins and self-marker work cannot restore erased records, while
fresh post-clear work uses the new boundary. Automatic reload cannot turn it On.
Before refreshing a reservation, clearing checks the initiating slot, fence and
shared permission; it never overwrites a later clear's denial before retry checks.
Recovery and repeated clears retain denial until an account fence or shared seal
commits and the preference has been removed. A refused preference deletion keeps
its account-level denial: a shared import seal alone cannot deny a surviving
current-format On. A scoped target entry rejects legacy input and any earlier current-format
On, including an intact earlier fence. Only a confirmed fence-backed save whose
identity includes this target denial supersedes it. The target boundary is
attempted before unrelated reads can defer conversion, preserving all peer entries. Its opaque identity combines
with any active restriction and fence epoch, so another target clear invalidates
older work even if only one denial form can advance. In a coordinated turn,
full clearing installs account fences
before early sealing, or defers sealing until all unfenced preferences have been
removed, so token rotation cannot deactivate their only denial. Each new clear advances either verified denial form when writable,
rejecting earlier opt-ins and self-marker work without rejecting fresh work.
Full clearing retries the refresh after ordinary deletion and compaction free
space, stopping after one successful advance per account across initial cleanup
and follow-up. Its known accounts include the supplied account even before its
first room-read key exists. Full-clear compaction
retires each account's restriction only after its replacement fence is saved. If reservation is refused, guarded coordinated sealing
still runs when available; cleanup never claims that an unsaved reservation
protected the wait. If refresh of an existing verified denial is refused,
recovery can still obtain the available seal against that exact unchanged slot
and original fence. Recovery compares its exact reservation and pre-write fence,
never a later tab's proof or fence. It stops when a later seal already excludes
the target and never deletes fresh watermarks during its retry.
Other accounts' shared-only Off and completed clears also survive. If no safe
barrier can be saved, cleanup reports failure without writing a stale shared
snapshot or claiming durable protection.
When either target protector permits deferral, all unrelated accounts are classified
before any conversion starts, so an earlier paused account cannot be left converted
without its compatibility barrier by a later unreadable account.
Shared exceptions permit only the exact effective choices of unaffected accounts
whose conversion was refused; a target-only entry grants no permission. An open
profile still admits unclassified accounts without exceptions, never a mismatched
exception or erased target. Refused conversion retains an existing exception even
when a different legacy room list is present; unconfirmed On is not
witnessed over the surviving choice. Automatic reload likewise defers before retiring that authority. Explicit room
edits merge the independently confirmed shared choices, never the rejected list.
Confirmed current-format choices take precedence over older shared exceptions
in capture and recovery. Legacy all-Off additionally captures previously confirmed
rooms hidden by a recognizable stale Off for suppression and revocation, never
as permission for that rejected input. It reuses its complete opening capture;
normal commit and recovery still check the latest stored choices and preserve
room edits committed after that capture. If stale Off remains stored through
refused account-fence writes, recovery carries the verified exception into the
shared revocation fallback; the stale input itself acquires no permission.
A matching shared choice survives a revocation fence only while its continuity
still has that fence’s generation; erased continuity cannot restore permission.
Once coordinated clearing removes consent, it retires that handoff proof when
the existing revocation fence independently denies both legacy formats, even
if all replacement barrier writes fail. Unlocked cleanup and refused consent
removal do not authorize that retirement.
When no exact input is available, the writer reserves continuity before fencing
and retains shared authority until an observed input can safely replace it.
An explicit re-enable lifts the shared revocation only after its preference
commits; refusing that shared write leaves the room Off and other choices intact.
A recognizable Off still acquires its exact-input restriction so older On cannot replace it. Its denial and ordering still apply
without granting that different input permission. Permission-bearing exceptions
retire only after conversion or a choice safely replaces their protection.
Scoped cleanup retains unscanned peer entries even when their preference is
absent during another clear; only verified replacement permits retirement.
Scoped clearing replaces the target's exception with denial even if preference
removal failed, while still reporting incomplete erasure. Denial-only entries need
not be pruned before a confirmed fence-backed local On can save. Unknown
older guards remain sealed. A refused replacement retains the existing seal or
a writable account fence and reports incomplete cleanup. When no safe barrier can
be saved and no usable prior barrier exists, durable revocation cannot be
guaranteed; cleanup reports failure rather than claiming completion. Successful
scoped cleanup retains only the target's non-authorizing account identity in the
guard, without room names or the erased preference. Full clearing removes account
entries when its shared seal commits; failed cleanup can retain protection records. Full clearing retries its shared seal after ordinary data frees
storage, including after compacting history fences. A guarded full-clear follow-up
uses only its unchanged known accounts; it never rescans and erases newer records.
It cannot replace the shared seal over an account that changed ownership.
An unreadable shared guard remains ineligible for replacement without stopping
independent consent and watermark deletion. The original coordinated full-clear
turn can still save independent account fences without reading shared protection.
An unreadable account boundary is excluded from recovery without stopping other
verified accounts' barriers. Direct full fallback never writes the shared guard;
only an ownership-checked storage turn can seal after that fallback.
A refused growing save
retains a compact revocation boundary wherever storage allows it. Uncoordinated
recovery may change only the initiating unchanged storage boundary; it cannot
recreate cleared records or erase newer choices. Transaction abort never replays
destructive cleanup outside its storage turn once local mutation has begun.
A denial before mutation can still use direct cleanup. A refused individual
removal does not stop the remaining independent deletions in the same turn;
cleanup reports partial failure without replaying that turn. A failed Off instead obtains a
fresh storage turn to revoke only its still-owned choices, preserving newer
independent opt-ins. Normal and compact recovery fences retain revocations and ordering history;
they cannot authorize an unsaved On. Confirmed preferences remain the
only source of permission, with revocations overlaid after partial writes.
An independently erasable continuity proof binds the account identity to its
preference; clearing retires preference-bearing proof behind a verified denial
or retained import seal even when the account fence cannot be replaced.
An unprotected exact input remains until a coordinated turn can retire it safely. Empty-input proof remains usable denial until
a replacement commits. If its role cannot be read, clearing retains the uncertain
record and reports incomplete cleanup when replacement remains unavailable.
During a partial legacy Off, the proof also binds the exact previously validated
input, so untouched selections survive conversion refusal without authorizing a
different replacement. Fences link that input by an opaque identifier, never a
copy of the preference. Scoped conversion retains existing proof until its
preference commits. Unconverted legacy ownership is reserved independently of
the shared token, so another tab’s later conversion cannot release a failed Off,
including when its two reads fail after that reservation already exists.
Scoped conversion reserves missing identity once; only existing input proof
waits for preference commit before replacement.
If the account-local identity reservation itself is refused, the exact legacy
exception carries its surviving identity in the shared guard; later conversion
and both Off setters keep that boundary. This fallback still requires a writable
shared guard and does not replace the total-write-denial limitation above.
When local identity exists, the exception references its opaque, erasable proof
ID instead of copying identity; a replacement proof cannot reactivate it. If continuity remains unwritable during Off, the exact
shared exception can retain room revocations and ordering while preserving
untouched choices; deleting local proof still invalidates earlier work. Repeated
scoped conversion retains that exception’s revocations and ordering. When both
a linked fence and shared exception survive, room revisions combine both
histories without replacing either. Scoped conversion mirrors their merged
revocations and revisions into the fence before pruning the exception or
cleaning linked input, so refused cleanup cannot restore an older room On.
A refused replacement fence retains the existing shared exception until a
readable replacement mirrors its revocations and ordering. An unreadable
unrelated preference retains its existing exception unchanged, not a newly
bound identity; target erasure remains independent of that uncertainty. Migration
retires shared authority only after a linked replacement is saved, and delayed
failure cleanup checks the account’s shared protection as well as its token.
A retained exception links newly reserved local proof even when replacement
is refused. Exact confirmed shared or linked input survives replacement even
without a prior revocation; it never grants the proposed unsaved On. A new On
that fails before writing leaves other confirmed choices unchanged. Refused
new On writes also preserve the existing confirmed current-format record.
Focused observations retain their conversion boundary through discovery and
dispatch; another tab’s conversion requires a fresh observation even when
account identity and effective choices do not change. Each observation snapshot
reads the conversion token before and after its preference read; a change
between those reads rejects the observation instead of mixing two conversions.
The erasable continuity
record reserves a pending conversion token before preference commit without
retiring linked input, then completes it after the preference is committed.
Observations captured while the token is pending cannot publish, even after
an exact older preference rewrite. Refused completion leaves publication
blocked; coordinated reads retry completion only for a confirmed current
preference. Ordinary writes retain the completed boundary. Scoped conversion
completes the token with linked-input cleanup; refusal leaves it pending,
without discarding committed independent choices.
Already-linked inputs need no duplicate exception in the shared clear guard.
Pure migration never publishes from its first write.
Refusal of a final On lift leaves its revocation in place without deleting other
saved selections. Recovery advances
ordering without changing account identity, so another room’s Off remains valid. Local room suppression survives failed saving until a fresh
choice or a new account boundary supersedes it. The legacy all-Off operation
uses the same room-scoped guards and temporarily protects an unknown selection
until its initial snapshot is available, including after repeated read refusal.
Unresolved suppression becomes room-scoped when reads recover, excluding newer
choices and retiring after target erasure, not after an unrelated logout. It never uses local suppression as saved consent. Pre-clear Off cannot modify
post-clear consent, even after a legacy overwrite or fresh opt-in. A later fresh choice preserves the fallback epoch independently of the
consent record, so an older overwrite cannot reset the erasure boundary.
The empty coordination database contains no account data.

Watermark writes share the clearing transaction and merge the durable map rather
than a cached copy. Room archive operations capture their erasure boundary once
and carry it through cursor fallbacks, hydration, paging and queued catch-up,
including both cache reads in normal room activation. Shared clients apply the
captured boundary to reader positions and archive ordering as well as their own
watermark, including when writing the shared clear stamp failed. Ordinary history
delivery and fresh post-clear replay continue. Ordering probes carry that same
boundary into edge/cursor writes and pending or cached-probe reuse. Outbound
ordering retains its account, room and erasure lifetime across viewport
remeasurement, while final publication still requires fresh viewport evidence.
Local-only clients retain their existing peer-replay behavior.
Foreground and fresh-session callers capture before loading their cache.
Generic chat archive work does not capture room consent. Discovery retry drains
the original observation after refreshing consent; it never creates a new view.
Pending publication rechecks its original observer's lifetime, current geometry, conversation,
coverage and current private read pointer after waiting for storage. The real
transport runs preflight before synchronously saving the anchor and starting its
write. A definitely unstarted send leaves no anchor; uncertain attempted delivery
retains it. A background read failure does not discard saved room choices.

The legacy engine's compatibility fences keep an older executable reopening a
retired profile Off. A still-open older tab can write and use its cached choices,
including choices revoked in the updated app. Failed local saves stop sharing
and report the failure.

</details>

Direct-chat read positions remain separate planned work in issue #5. They will
need their own Privacy preference and fresh consent, never copied from rooms.

## Eligibility

The room's current discovery must positively advertise all of:

- `muc_membersonly`, `muc_hidden`, and `muc_nonanonymous`;
- XEP-0421 occupant IDs and XEP-0359 stanza IDs.

Contradictory public, open or anonymous flags fail closed. Joining must be complete,
the live roster must include this session and stable occupant identities, and the
room's discovery count must match the full roster. Nineteen occupants, including
yourself, may qualify; twenty do not. Presence and configuration updates invalidate
previous discovery evidence. Fluux cannot react to a server change it has not been
told about. A failed room-information request is not negative room evidence:
Fluux retains the last proven display and retries with increasing delays capped
at one minute while sending remains gated. Presence, configuration or connection
changes reset that backoff. Leaving or returning to the window discards any room
check still under way and ignores its late reply. When that room has reader
positions, Fluux checks it again at once, so a reader line hidden during the check
returns without waiting for another roster change. A check waiting out its retry
delay keeps that delay.

A presence change does not discard marker work already under way, whether sending
or receiving. The room is checked again and the same viewed or received position
goes through the same gates, so a position the new checks reject is neither sent
nor shown. Leaving or returning to the window likewise keeps a received marker
whose room check it discarded, while it ends a pending view by expiring its viewing
evidence. Each view or received marker gets at most 20 such rechecks, counted
across retry delays; presence or focus changes that never settle beyond that drop
it, until a later view or marker. Server archive order depends on neither the
roster nor the window's focus, so an order walk continues through presence and
focus changes, and an order it cannot prove is not retried for a presence. After
a walk that a focus change crossed, a received marker checks the room again before
it is shown. A room configuration change, leaving the room or a local data clear
still discards the work.

## Sending and receiving

Only actual measured viewing of an incoming plaintext row in the focused window
can request a marker. Covered dialogs and the phone members pane are not viewing;
closing them re-measures the exposed rows without requiring a scroll or refocus.
Local read events alone never do. Hydration, mark-all-read,
background catch-up, private XEP-0490 updates, previews and own outgoing rows are
not viewing evidence. Encrypted and undecryptable rows are excluded.

A pending advance rechecks the account, session, focus, room evidence and confirmed
local read pointer, then freshly confirms private server consent before the final
transport preflight. Fluux sends a bodyless groupchat stanza to the room's
bare address, containing a displayed marker with the verified room-assigned
stanza ID and an XEP-0334 `store` hint. A persistent account/room watermark prevents
backwards sends and deduplicates in-flight or restarted work. The watermark is
written before sending; an uncertain send is not sent again as a new read.
On native platforms this account-scoped record stays in synchronous webview
storage with its message-row references, rather than the asynchronous native
preference bridge. Two devices can still send the same position before either receives the other's
reflection. Storing markers depends on the server honoring the storage hint.

Live and archived markers share one validator and archive-ID resolver. Marker
positions are separate from message data and local read state. After a fresh
session, cached history in a qualifying room triggers at most one read-only page
of the latest 50 archived stanzas to restore recent peer positions. Cached preview
and catch-up share this page without waiting for recovery to finish. At most two
recovery jobs run concurrently, including discovery and archive resolution. Recovery
skips rooms the join already identifies as public, anonymous or too large. It
resolves only resident or cached targets that passed normal content processing;
newer offline rows remain the responsibility of ordinary catch-up. The recovery
page does not insert timeline rows or change archive coverage or local read
pointers. It cannot restore markers outside that page; ordinary history queries
can still resolve them when encountered. A MAM page resolves its markers after
parsing the page's targets. Only a standalone marker and its
identity/storage metadata bypass normal message processing; additional encryption,
reaction, retraction or moderation payloads still reach their existing owners.
Unresolved, foreign or ambiguous
targets never move to a different message. Position order comes from server-ordered
archive pages and undelayed room delivery, never from opaque IDs, nicknames or
marker timestamps. When two positions have no known order, a read-only, bounded
MAM probe can establish it without inserting rows or changing archive coverage.
Walks are shared by their starting position, not repeated for each candidate.
Completed probes are remembered until order evidence changes; a capped walk
resumes at its last cursor. A single archived page does not start a new capped
walk for every marker. A positively purged send anchor is older than
retained history, matching private read-sync recovery. Failed or unknown lookups
never establish order. If the server cannot prove order, Fluux leaves the existing
position alone.

## Display

A short, muted **Read through here** line follows the message and its reactions.
It marks an inclusive position, not a receipt for that message alone. Each line
shows up to three whole names in stable occupant-ID order. Short lists need no
click. When names do not fit, an underlined **+N others** link opens the full list
at that exact position; **N readers** is used when no name fits. People with later
positions are not included. Only the label is italic. Large text can wrap, and
there is no trailing text reservation or full-width peer divider.

Nick changes preserve identity, departures hide the reader, and reused nicknames
do not inherit another person's position. Fluux hides your own marker, including
other devices using your account's verified room occupant ID. An open list keeps
the names captured when it opened until you close it, even when readers advance.
Disabling sharing also closes the list. Keyboard focus returns to the link, or
to the timeline if the link disappeared. Updates use per-row snapshots rather
than replacing the timeline's messages.

Unread badges, the new-message divider, the local read pointer and private
XEP-0490 synchronization keep their existing meanings and writers. Direct chats,
private messages to room occupants, room delivery receipts and encryption changes
are not part of this feature.
