# Legacy OMEMO signed-prekey rotation policy

**Implemented behind the desktop build flag `VITE_OMEMO_LEGACY_ROTATION`. Disabled by default.**
This decision covers opted-in Fluux desktop installations publishing
`eu.siacs.conversations.axolotl`. It changes neither OMEMO 2 nor the identity
key, device ID, verification decisions, recipient selection or established sessions.

## Timing and retention

| Decision | Rule |
| --- | --- |
| First publication or upgrade | Start the clock on the first successful server acknowledgement of the active legacy bundle. Preserve an existing key of unknown age until then. |
| Replacement | Due at confirmation plus 28 elapsed days. Check on registration, reconnect, wake, unlock and while connected. Stage at most one replacement, even after months offline. |
| Overlap | Keep the displaced private key for incoming first exchanges strictly before replacement confirmation plus 28 elapsed days. Never publish it again. |
| Expiry | At the deadline the old key is ineligible. Remove it durably at the first writable opportunity. Do not stage another replacement until removal succeeds. |

A day is 86,400,000 milliseconds. The two intervals are independent.
A refill, a repeated registration, an archive read or a failed publication
moves neither deadline. With uninterrupted service a key normally spends
28 days active and 28 days retained. **There is no 56-day hard lifetime.**
An offline device or an unconfirmed replacement can extend active use.
Deleting the only key a sender may still see would strand new conversations.

These are the intervals used when the flag is enabled. They match our OMEMO 2 cadence and the
[legacy overlap exercised with four peers](OMEMO_INTEROP.md#separate-legacy-signed-prekey-qualification).
The [legacy wire specification](https://xmpp.org/extensions/attic/xep-0384-0.3.0.html)
defines the bundle. [X3DH §3.2](https://signal.org/docs/specifications/x3dh/#publishing-keys)
describes temporary retention for delayed messages. Neither establishes
28 days as optimal. Longer overlap helps stale senders but keeps retired
private material available longer. No archive or offline delivery guarantee
extends beyond the deadline.

## Durable state and publication

Use a versioned, sealed `legacy/signed-prekeys` record scoped to account,
local device and identity. Store the active key and confirmation time,
plus **either** one pending candidate **or** one previous key with an
absolute expiry. Never retain all three. Serialize registration, rotation,
refills and recovery through one publication queue. Recheck account, device,
connection generation and withdrawal status before sending and committing.

1. **Migrate once.** Import the existing legacy key from the legacy storage
   namespace without changing its wire ID. Commit and verify the record
   before removing the original slot. After an interrupted migration, use
   the committed record and finish cleanup before rotating. A locked,
   unreadable, inconsistent or missing previously migrated record requires
   recovery. Never silently create a replacement identity or fall back to
   the old slot.
2. **Stage before sending.** Allocate a strictly increasing positive legacy
   ID through `0x7fffffff`. Never wrap or reuse it. On exhaustion, suspend
   new rotations and report the condition. Persist the candidate before
   any network write. During uncertainty accept incoming exchanges for
   both active and pending IDs. A server may have applied a timed-out write.
3. **Publish one item.** Use `current` on
   `eu.siacs.conversations.axolotl.bundles:<deviceId>`. Every publication
   path uses the pending key if present and the latest legacy one-time
   prekey pool, targeting 100 entries. Never republish a consumed prekey
   from an old retry payload. Never edit device lists as part of rotation.
4. **Promote once.** Only a successful publish IQ result matching the
   outstanding request, current generation and candidate can commit
   promotion. Atomically replace active, clear pending and record the
   previous key's expiry. If the pool changed in flight, leave it dirty and
   publish a fresh snapshot. A late acknowledgement cannot clear newer
   work or restart a clock.

## Failure recovery

| Failure | Required behavior |
| --- | --- |
| Stage write fails | Send nothing. Reload durable state before retrying. |
| Rejection, timeout, lost response, disconnect or crash | Preserve active and pending. Retry the same candidate ID and key with a fresh pool. Never infer success from a PEP notification. |
| Server accepted, local promotion write failed or outcome unknown | Reload the sealed record. Resume pending publication if still pending. If already promoted, preserve the original expiry. If unreadable, pause publication until recovery. |
| Transient failure while online | One retry timer per installation. Back off from 1 second, doubling to 60 seconds. Reset after success. No parallel retries or generation of a third key. |
| Persistent authorization or configuration failure | Surface degraded publication, retain both keys and pause automatic retries until reconnect, corrected configuration or explicit retry. |
| Offline, locked or account changed | Cancel timers and invalidate callbacks. Resume from that installation's sealed state after reconnect or unlock. Never republish a withdrawn device. |

For example, key 41 is confirmed on day 0. On day 28 the server accepts
42 but the reply is lost. Both IDs remain readable. On day 31 a retry of
42 succeeds and Fluux commits promotion. Key 41 expires exactly on day 59,
when 43 first becomes eligible for staging after cleanup. A refill on day
40 changes none of these dates.

Keep working sessions usable when their storage and normal trust and
discovery checks permit. A rotation failure never authorizes plaintext,
protocol downgrade, session reset or a change to trust. Diagnostics may
report failure class and overdue duration. Exclude keys, fingerprints,
account identifiers, message contents and raw stanzas.

## Expiry safeguards

- Check eligibility at private-key lookup for live, offline and MAM first
  exchanges, even when maintenance has not run. Use local processing time.
  Ignore sender timestamps, archive dates and claims that a key is current.
  Established ratchet messages do not need the retired key.
- Persist absolute deadlines across restart. Use a monotonic elapsed clock
  within a run and a persisted time high-water mark across runs. A backward
  clock adjustment cannot revive an expired key. If time is invalid or
  inconsistent, suspend destructive transitions and refuse previous-key
  use until a reliable reading is available. A local clock alone cannot
  prove elapsed time across a shutdown. Test clock corrections explicitly.
- On expiry, invalidate cached copies and persist retirement before allowing
  another rotation. If cleanup fails, deny use and retry cleanup on unlock
  or recovery. A process that cannot establish eligibility must refuse the
  old key. Archive reads must never initiate publication or extend retention.
- An expired or unknown ID must expose no plaintext, consume no one-time
  prekey and create no session or trust change. Show the normal unreadable
  message state. A sender with a stale bundle may need to refresh and resend.

## Release and rollback

Ship a rotation-aware reader and recovery path before enabling new writes.
Gate new legacy candidates independently of OMEMO 2. Disabling creation
must preserve pending retries, expiry enforcement and cleanup. Do not
downgrade a migrated profile to a reader that only understands slot 1.

Before enabling rotation by default, require all of the following.

- Exercise migration and interrupted writes, including a crash on each side
  of server acceptance and local promotion. Test rejection, lost replies,
  stale acknowledgements, overlapping refills, account changes and withdrawal.
- Test one millisecond before, exactly at and after expiry with stalled
  timers, restart, clock jumps, locked storage and failed cleanup. Cover
  live and MAM delivery, multiple periods offline, ID exhaustion and rollback.
- Rerun the four-client matrix using the production state machine. The
  fixture advances a clock and calls the same plugin maintenance entry point
  used on desktop. Confirm independent pools, stable trust, no downgrade
  and bidirectional session continuity through two successive rotations.

## macOS native recovery test

From the repository root on macOS, with desktop build prerequisites installed
and the SDK built, run

```sh
FLUUX_KEYCHAIN_RESULTS="$(mktemp -d)" scripts/native-tests/macos-keychain/run.sh rotation
```

The launcher signs a disposable copy of the Fluux Rust test executable and
creates a scratch home, profile and macOS keychain. Vitest connects the desktop
storage backend to the Tauri command handlers through a pipe and a test webview.
The plugin uses a controlled clock and an in-memory PEP service. This test
does not launch the packaged GUI or contact an XMPP server.

The driver sends SIGKILL after file sync and before rename on two writes,
first while staging a candidate and then while promoting the published key.
It restarts with a locked keychain and a cold secrets cache. The test checks
that reads and writes fail, no fallback key appears, and an explicit
`e2ee_store_retry_keychain_access` succeeds after unlock in the same process.
The driver invokes that command directly. A held refusal must survive unlock
until an explicit retry. The test does not assert that locking evicts an
already cached master key.

A third SIGKILL checks that promotion survived. Independent delayed starts
exercise the last millisecond of retention and the expiry boundary. The
original peer exchanges messages across recovery and expiry without starting
a new session. The launcher removes its scratch profile on exit.

For the separate [packaged macOS recovery test](../packages/omemo-plugin/src/live/README.md#packaged-macos-rotation-and-explicit-keychain-retry),
run the signed lab application against loopback ejabberd and Conversations
on Android. That scenario exercises **Ask macOS again** through Settings,
including recovery when the server accepted the replacement before a crash
and the desktop missed the acknowledgement.

[Delayed MAM recovery](../packages/omemo-plugin/src/live/README.md#delayed-conversations-starts-in-mam-during-keychain-recovery)
uses a pair of disposable desktop installations to check both sides of
expiry with a single Conversations message. While the native keychain is
locked, the SDK must retain the ciphertext for a deferred archive read.
The explicit retry wakes pending decryptions. A historical session start
must neither consume the one-time key nor replace a live session.

The [mixed MAM crash test](../packages/omemo-plugin/src/live/README.md#mixed-mam-backlog-across-a-desktop-crash)
checks a single installation with expired and retained starts interleaved
with established Conversations traffic. Recovery must preserve the expired
row's position and finish the pending rows from local storage even when the
server supplies no second copy.
