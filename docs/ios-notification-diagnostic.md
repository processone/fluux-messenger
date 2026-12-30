# iOS notification diagnostic

After a natural notification burst, open Settings → Notifications → Export diagnostic.
The iPhone share sheet lets you save or send `fluux-notification-diagnostic.json`.
Nothing is uploaded automatically. Cancelling the sheet sends nothing.

The local App Group journal keeps at most 200 entries for a 48-hour window. One
notification can produce several entries. It records only the exact app/extension
version and build, Unix time in seconds, an allowlisted decision, elapsed
milliseconds when available, an allowlisted lookup outcome when Rust returns one,
an allowlisted transport category on preview
decisions (see [Transport category](#transport-category)), and a fresh random UUID
correlating that processing run. App and extension runs get independent markers;
these are not message or notification request identifiers. There are no message bodies, correspondents,
message identifiers, push payloads, tokens, keys or arbitrary error text.
The same export includes widget decisions; see [Unread conversations widget](IOS_DEVELOPMENT.md#unread-conversations-widget) for their meaning and proof limits.

The journal excludes backup and uses iOS data protection. App and extension writes
are serialized through SQLite transactions. SQLite uses a two-second busy timeout
for competing work before returning a best-effort storage failure; diagnostic
content never controls notification presentation. Automatic cleanup samples
the current time after acquiring the transaction, so waiting writers do not
mistake newer concurrent entries for a clock rollback. Logout/account changes
clear it and rotate its random session marker once the new account names are
published, so a finishing old extension cannot restore it.

Recording and sharing have separate checks. A session records only while the app's
confirmation names the published owner, with a random identifier that changes with
the account. The confirmation is withdrawn before the names change and written after
they are published, so a failed publication normally stops recording. If the
confirmation cannot be removed either and the journal cannot be cleared, the
extension can keep recording on the phone under the last published account.

The app shares the journal only with the signed-in account, and only after it has
published that account's names since it started. Otherwise the export is empty, also
after a failed publication, and the app opens no session. A later successful switch
to another account discards the earlier account's entries. After updating from a
version without the confirmation, nothing is recorded until the app has published
the names once.
An export also removes expired entries. Notification processing and the running
app perform automatic cleanup; iOS does not guarantee any code execution while an
app is suspended or the phone is off. Expired entries are removed on the next
execution, never returned by export, and the active app checks every minute.
The temporary export copy is removed on share-sheet dismissal, logout, and next
app launch. A file the user saves or sends is outside Fluux's control.

This diagnostic does not change notification presentation, suppress alerts,
identify event classes missing from a push, or establish the cause of a past
burst. A lookup that returned without a preview records what the archive held for
that correspondent, from the kinds of its events alone:

- `lookupFailed`: the lookup ended early (sign-in, query or its deadline) and returned no events.
- `archiveEmpty`: the archive answered and held no incoming message among the entries read.
- `allHandled`: every message found was already known to the app or an earlier push.
- `unreadable`: a message was found that is not yet handled and could not be decrypted,
  verified or read as plain text, and no readable one came with it.
- `nothingNew`: a readable message was found, but the selection kept none (a duplicate,
  a read message or one an earlier push claimed).

None of these proves the server's reason for sending a push.
`noEngineResult`, `deadline`, and `systemExpiry` distinguish missing engine output
from the local deadline and iOS extension expiry. `noEngineResult` means the push
reached the preview engine and the engine returned no output. A push the extension
skips before that step (`groupChat`, `notEncrypted`, `noSender`, `previewsOff`,
`senderNotCovered`, `snapshotChanged`, `noSession`, `ledgerUnavailable`,
`previewsHidden`, `capabilityChanged` or `windowUnavailable`) records `received` and
that one preview decision only, never a trailing `noEngineResult`. Widget decisions
recorded for the same push are separate and share its correlation.

## Read from a paired development device

The app and extension share one `Library/NotificationDiagnostic.sqlite` in the
Fluux App Group. On upgrade from a build that stored the journal at the group
root, the app starts a fresh journal and removes the old database and its rollback
journal on cleanup. It does not copy the old history to the device-readable location.

With authorized access to a paired, unlocked iPhone running a development build,
first let Fluux publish the current account and record a controlled notification
or widget decision. When journal writes are idle, use the App Group domain to
copy just the database; no Settings export is needed:

```bash
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
xcrun devicectl device copy from --device "$DEVICE_ID" \
  --domain-type appGroupDataContainer \
  --domain-identifier group.net.processone.fluux.share \
  --source Library/NotificationDiagnostic.sqlite \
  --destination "$scratch/NotificationDiagnostic.sqlite"
sqlite3 -readonly "$scratch/NotificationDiagnostic.sqlite" \
  "SELECT time, json_extract(CAST(data AS TEXT), '$.decision') FROM entries ORDER BY id;"
```

This reads the stored decisions, not the share sheet's current widget snapshot.
A raw copy does not run the app's account or expiry checks; the app still applies
them when it records, cleans and exports. Keep only the decisions needed for the
check and discard the copied database. An empty result does not establish that the
extension never ran.

## Lookup outcome

When Rust returns a lookup result that still belongs to the current preview
attempt, the decision carries an optional `lookup` object with `stage`, `reason`,
and monotonic `elapsedMs`. This is the time spent in Rust, not the end-to-end
`durationMs`, which also covers Swift preparation and handoff. Older entries,
Swift skips, revoked attempts and expirations that receive no current Rust
result do not have `lookup`.

| Stage | Reasons |
| --- | --- |
| `complete` | `finished` (the scan completed; not necessarily a readable preview) |
| `preparation` | `invalidRequest` |
| `connect` | `connectionFailed` |
| `tls` | `negotiationFailed`, `certificateRejected`, `policyRefused`, `policyUnsupported` |
| `authentication` | `capabilityRetired`, `exchangeFailed`, `credentialsRefused`, `fastUnavailable` |
| `mamQuery` | `responseFailed`, `archiveUnavailable` |
| `mamPagination` | `cursorStalled` |
| `mamLimit` | `pageCount`, `pageSize`, `unhandledCount`, `stanzaCount`, `wireSize` |
| `deadline` | `budgetExpired`, `cancelled` |

`pageCount` and `unhandledCount` mean that the lookup kept the newest entries and left out
older ones. They can accompany any decision, including `preview`. In entries recorded before
version 0.20.0, they mean that the lookup returned nothing, and `budgetExpired` can hide one
of them: the lookup was then repeated on the server's other addresses until time ran out.

These are the terminal outcome of the lookup, not a record of each endpoint or
retry. `deadline / budgetExpired` identifies Rust's existing lookup budget, not
a per-address TCP timeout or Swift's separate `deadline` decision. The export
includes no account, message, server error text or credentials.

## Transport category

Each preview decision of a push whose body went through the
[transport fallback](NOTIFICATION_CONTENT.md#transport-fallback-and-privacy) also
carries `transport`, which says what that step did with the pushed body:

- `encryptedFlag`: the push was marked `encrypted`, so the fallback replaced the body.
- `blankBody`: the body was empty or whitespace, so the fallback replaced it.
- `legacyPlaceholder`: the body was a recognized encryption placeholder with no
  `encrypted` flag, so the fallback replaced it.
- `preservedFallbackText`: the push's own text was kept and reads the same as the
  fallback wording used for that push. The alert looks like a fallback, but the
  text came from the server.
- `preservedText`: the push's own text was kept (quoted lines dropped) and differs
  from that wording.

With a `preview` decision, the archive text then replaced that body. A server's
generic wording in another language than the one used for the push counts as
`preservedText`. `received`, `wrongAccount`, `ownRoomMessage`, `quietRoom`, the drops `droppedOwnRoomMessage`,
`droppedOtherAccount`, `droppedSignedOut`, `droppedQuietRoom` and `droppedNotMentioned`, and widget entries
carry no category: no fallback applies to them. Entries recorded by an earlier
version have none either, so past alerts stay unexplained.

## Widget refusal categories and current observations

Historical `widgetAccountMismatch` remains available. Future refusals also record
exactly the guard reached: `widgetBadgeOwnerMissing`, `widgetBadgeOwnerMismatch`
or `widgetListOwnerMismatch`. A list guard reached first does not speculate about
an unread badge guard. These categories neither adopt old ownership nor change
counting, presentation or the guarded write. They cannot explain older generic
entries retroactively.

The existing voluntary export also adds a current-observation group to its
**temporary share copy**, not to another persistent log or the stored journal.
Its entries use the existing fields. `widgetSnapshotBegin` and
`widgetSnapshotEnd` delimit the group under one fresh random `correlation`.
Each intervening entry contains one closed `decision` and its observation `time`.
There is no `snapshot` field, account value, identity hash or free-text error.
The share copy reserves space for the complete group within its 200-entry ceiling,
keeping the newest historical entries that fit. Stored historical retention
remains 200 entries/48 hours. Export does not activate a signed-out session.

The group samples these separate boundaries:

- App store facts: online, verification, catch-up and archive replay, each with an
  explicit unknown state. They are observations only; the publisher waits for online, verification and replay, not catch-up.
- Native file ownership **relations**, separately for badge and list: missing
  owner, matching owner, different owner or unavailable/unknown. File contents
  and owners never leave the app.
- App badge-command emission and its pending, accepted or rejected acknowledgement.
- The last observed native badge reception/write outcome: received, written,
  current without writing, superseded, failed or unknown. This in-memory state
  is account-scoped and invalidated at session changes; late old completions
  cannot restore it.

These are successive observations, not an atomic cross-layer snapshot. App facts
are sampled before invoking the existing export command and retain that sample's
time; a missing, future or more-than-five-seconds-old sample becomes unknown.
Native relations and native badge phase are sampled separately during export.
App and native observations do not establish cross-layer account identity or
attribute a current state to an earlier refusal.

`WidgetDiagnostic.observations(in:)` defines the reading contract. A group missing
its start/end, mixing correlations or containing unrelated categories is unknown.
A missing or contradictory category is unknown on its own axis. An acknowledgement
without observed command emission is also unknown. A truncated group must never
be interpreted as a complete snapshot, and absent events never prove nonexecution.
A native acknowledgement does not prove a WidgetKit render or an installed native
source revision. Physical iPhone qualification remains separate.

## Validation

- `node --test scripts/ios-notification-diagnostic.test.mjs`: closed current groups,
  ownership relations, explicit unknown/incomplete/contradictory states, fresh
  correlations, identity-free output, transient share-copy snapshots and the
  unchanged native storage cap,
  age boundary, closed export schema, logout, session rotation and concurrent writers.
  The unchanged lifecycle regression runs alongside controlled SQLite contention:
  recovery after a temporary writer lock, bounded failure under a sustained lock,
  and four independent processes retaining all 200 entries before logout.
  On a busy disk a concurrent writer can outlast the two-second wait; the burst
  writers repeat a refused entry until it lands, within a two-minute deadline for
  the whole burst, so the counts stay exact while the temporary and sustained lock steps prove the
  wait and its bound.
- `npm run test:ios-notifications`: existing delivery/presentation tests plus
  exported preview/widget decisions, including one decision per skipped push, read-before-publication/clear timing, and negative
  controls for retained read targets, verified-current native no-ops, body/identity leakage,
  wrong-account/legacy badge state and a background diagnostic queue that must not block publication.
  The same family exercises shared-file app deduplication, same-total membership reconciliation,
  concurrent badge increments, late reads, rejected stale app frames and refused writer locks.
- `FLUUX_DIAGNOSTIC_RESULTS=/absolute/path/outside/project npm run test:ios-diagnostic`:
  creates a disposable unsigned iPhone 17 Pro simulator, presents the production
  native share helper, and checks that cancelling without a destination removes
  the temporary copy it created. By default it uses iOS 26.5. To run on iOS 27.2,
  also set `FLUUX_DIAGNOSTIC_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-27-2`.
  The chosen runtime must be installed and support iPhone 17 Pro. This isolated
  fixture is not the full Fluux application or a real APNs burst.
- `npm exec -w @xmpp/fluux -- vitest run src/components/settings-components/IosNotificationsCard.test.tsx`:
  voluntary native command, offline/permission-denied availability, disabled busy
  state and generic retryable failure. No device account is needed.
