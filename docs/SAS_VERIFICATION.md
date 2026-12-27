# SAS Identity Verification

How Fluux verifies a contact's OpenPGP key with a short code, how another XMPP
client can interoperate, and how to fall back to fingerprint comparison. OMEMO
compares the full fingerprint of the selected device without a short code; see
[OMEMO device trust](ENCRYPTION.md#omemo-device-trust).

## OpenPGP verification methods

To start a live short-code check, open an OpenPGP key's verification dialog and
choose **Start check**. Both people need Fluux open and online. The exchange is described in
[Appendix A](#appendix-a-live-short-code-check-sas-mca).

Full fingerprint comparison remains available at any time. It is the only
fallback when the live exchange cannot run. Fluux no longer offers the legacy
fingerprint-only short code in the dialog; its SDK export remains for existing
consumers.

## Background

Fluux uses OpenPGP for XMPP ([XEP-0373](https://xmpp.org/extensions/xep-0373.html)).
Public keys are published to PEP and discovered automatically. A contact's keys
are used without asking until you verify one of them (blind trust before
verification). Verification lets two humans confirm out-of-band (phone, in
person) that they hold the expected public key, lifting that key's trust from
`tofu` to `verified`.

Trust states (`packages/fluux-sdk/src/core/e2ee/types.ts`, `TrustState`):
`unknown` < `tofu` < `introduced` < `verified`, plus `untrusted` for a new,
changed, or failed key.

## How the SAS is computed (legacy, fingerprint-only)

This is the code older clients show, and the one the live check replaces where
both sides support it. A pure, symmetric function of the two fingerprints, so both sides get the same
digits. Reference: `packages/fluux-sdk/src/core/e2ee/sas.ts`.

1. Normalise each fingerprint: `fp.replace(/[\s:_-]/g, '').toLowerCase()`.
2. Sort the two normalised strings into `low <= high`.
3. `input = low + ":" + high`.
4. `digest = SHA-256(UTF-8(input))`.
5. Read the first 8 bytes of `digest` as a big-endian uint64.
6. `code = digest_int mod 100000000`, left-padded to 8 digits.
7. Split: `firstHalf = code[0..4)`, `secondHalf = code[4..8)`.

**Test vector** (to confirm an implementation byte-for-byte):

```
fingerprint A: AAAA1111AAAA1111AAAA1111AAAA1111AAAA1111
fingerprint B: BBBB2222BBBB2222BBBB2222BBBB2222BBBB2222
input: aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111:bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222
code = 47334307   (firstHalf 4733, secondHalf 4307)
```

**Half assignment** (`splitSas`): for the cross-spoken UX, lower-case both bare
JIDs (strip any resource); the lexicographically smaller JID owns `firstHalf`,
the other owns `secondHalf`. Each side reads its own half aloud and types the
peer's. A client that just shows all 8 digits still interoperates.

## OpenPGP verification flow

For an OpenPGP key, `apps/fluux/src/components/LiveVerifyPeerDialog.tsx`
uses this flow:

1. Open the contact's verification dialog and choose **Start check**. Fluux
   starts the live exchange and waits for the contact. Only a roster contact
   can raise an incoming prompt.
2. The contact accepts the prompt on an open device. Either person can decline
   or cancel without recording a decision.
3. Each person reads their four digits over a trusted second channel and types
   the other person's four digits. Each also ticks that the other person
   confirmed their code before confirming.
4. Fluux saves `verified` for the exact key authenticated by the exchange. A
   mismatch, timeout, cancellation, decline or refused save does not complete
   the check or record a verification.
5. If the contact uses an older or different client, is offline, or does not
   answer within two minutes, compare the complete fingerprints instead.
   Full fingerprint comparison is also available while the exchange is open.

Each key of a contact is verified on its own: verifying one key says nothing
about another. Existing verified decisions are kept. Consider re-checking
important contacts that you verified using an earlier short-code check.

## Trust storage and lifecycle

The OpenPGP plugin keeps one decision per key of each contact
(`packages/openpgp-plugin/src/trustRecords.ts`), in its own plugin storage under
`trust-records`, sealed against tampering
(`packages/openpgp-plugin/src/trustStateIntegrity.ts`). A decision is bound to the
canonical fingerprint, never to the JID:

| Decision    | Shown as    | Receives messages |
| ----------- | ----------- | ----------------- |
| `verified`  | verified    | yes               |
| `tofu`      | trusted     | yes               |
| `untrusted` | not trusted | no                |
| `held`      | unknown     | no                |
| none        | see below   | see below         |

How a key with no decision stands depends on the contact (`keyStanding`):

- **Contact never verified:** the key is used at once and shown as `tofu`.
- **Contact verified** (any of its keys has a `verified` decision, retired keys
  included): the key is held. It is shown as `unknown`, receives no messages and
  waits for you to verify, trust or refuse it. The conversation explains why and
  offers a way to review the keys.

A held key stays held until you decide about it. Each key waiting for a
decision is recorded as `held` when the plugin reads the contact's keys,
including a key the contact withdraws but may announce again, so its hold does
not depend on the cache of the contact's keys. That includes a hold recorded
while the trust state cannot be sealed yet, for instance while its check waits
for your key: the check accepts a hold recorded since the last seal, for a key
the seal has no decision about, and seals it at once. A hold that replaced a
sealed decision, and a sealed hold that is gone, are still reported as changes
made behind the plugin's back. When the contact then loses its last verified
key (you refuse it, remove its verification or forget it, or another device
removes it), the key stays held, and a later verification of another key does
not approve it. A key held on one of the account's devices is held on each of
them, including a device that joins later and one where the contact's
verification was removed before it saw the key (see
[Cross-device sync](#cross-device-sync-optional)).

While some keys are held, messages go to the keys that are used. When no key of
the contact can be used, because every key is held or refused, nothing is sent:
no message, no unencrypted fallback and no plain file upload.

Comparisons go through `fingerprintsEqual`, which ignores case and whitespace.

A decision you make is saved before it is reported as done. When this device's
storage refuses to save it, the key keeps its previous decision and you see an
error saying your decision was not saved. The seal covers only the records the
storage holds: a change whose save failed, such as a hold recorded in the
background, is sealed only once a later save keeps it. The next start then
finds the seal and the stored records in agreement, instead of reporting a
change made behind the plugin's back.

### Upgrading from earlier versions

Earlier versions kept one verified fingerprint per contact in the app's own
storage. On the first sign-in after an upgrade, the plugin reads those records
once (`packages/openpgp-plugin/src/legacyTrustMigration.ts`) and writes per-key
decisions to plugin storage:

- each verified fingerprint becomes a `verified` decision for that key;
- a pending key-change alert's previous key was verified, so it becomes
  `verified` too, and the contact's newer key is held;
- certificate rejections and the sync version carry over; pinned fingerprints
  are dropped, since per-key decisions replace them.

The earlier records are read without being changed, so an older version still
finds them, and are never written again. Records the oldest versions kept before
scoping them per account go to the first account that reads them, as those
versions moved them, once that account's claim on them is confirmed; no account
uses them without one. The claim is saved and read in one transaction of a
browser database the app's windows share, which runs alone among them, whether
or not a window can take the lock they share (an older system web view, or a
page served without HTTPS, has no such lock or refuses it): the first claim
saved is the one every later claim reads, so one account owns the records.
Only where the browser has no such database is the claim saved and read under
that lock. When another account holds the claim, an account moves only its own
records.

When the claim cannot be saved or read, or the database does not answer within
five seconds, nothing is moved or sealed yet: the
session uses only the account's own earlier records and still checks their
seal. It tries the upgrade again every 30 seconds, and before each trust
decision or reseal you make; while the upgrade still waits, those are refused,
with the reason. Whether you verified a contact the unclaimed records name is
not known meanwhile, so each of its keys without a decision waits for the
upgrade (`trust-pending`), and nothing is sent to it; the conversation and the
contact's Security details say that the keys wait for trust data from an
earlier version or the account's other devices, not that the contact added a
key. The account's verification list is not read meanwhile, so the keys of
other contacts without a decision wait as well (see Cross-device sync
below). The keys that session holds are
kept apart from its unsaved records; once the upgrade runs, during the session
or at the next start, each stays held if the contact turns out verified and
the upgrade has no decision about the key.

An upgrade that runs during the session is checked as at a start. Two
decisions made while it waited meet records you have not seen, so they are
refused for you to look again: a decision about a key that waited for the
upgrade, where the upgrade gives that key an earlier decision, and a reseal
whose moved records the check still reports.

Earlier versions sealed their records too. That seal is checked against the
earlier records as those versions checked it, once the account's key is usable.
Those versions compared a key-change alert by contact only; the upgrade also
requires the previous key of each alert, which it keeps verified, to be the
sealed one. The new records are then checked against what the upgrade made of
the earlier ones. Until both checks pass, nothing is sealed, published or
applied from the server; a failed check is reported for you to review and
reseal.

Each check compares the records as they were stored when the app started. A
decision you make while a check runs, or waits for your key, is not part of what
it checks: it is sealed once the check passes.

## Cross-device sync (optional)

[Verification sync](../packages/openpgp-plugin/src/verificationSync.ts) publishes
verified and held keys to the account's private PEP node
`urn:xmpp:fluux:verifications:1` (whitelist). The item ID is `current`; its
`<verifications-data>` element uses the node name as its namespace and contains
one `<data>` child with the base64-encoded armored OpenPGP message. The message
is signed and encrypted to the account's own key. The decrypted payload is a
set per contact:

```json
{
  "v": 1,
  "ts": 1763460000000,
  "version": 7,
  "verified": { "bob@example.com": ["<fingerprint>", "<fingerprint>"] },
  "held": { "bob@example.com": ["<fingerprint>"] }
}
```

`ts` is the publish time in milliseconds since the epoch. A fetched snapshot is
applied only if it is signed by the own key (authorship)
and carries a strictly higher `version` (replay defence); the held keys of one
with the same `version` are applied as described below. Applying it makes each
listed key verified; a key verified locally but absent from the snapshot loses
its verification and stays trusted (`tofu`).

Verifications and holds sync; trusting or refusing a key does not. `held`
lists the keys held on the account's devices. Each publication carries the list
it last read, adds the keys held on the publishing device and leaves out the
keys it verifies. A device that reads the list holds each listed key it has no
decision about, before it approves the keys of a contact verified there for the
first time. A device that joins later therefore holds what another device
holds, and so does a device where the contact's verification was removed
before it saw the key. Each session encrypts nothing until its first read of
the list has ended. Until a read succeeds, or the server answers that there is
no list, a contact's key the device has no decision about receives nothing and
shows as waiting (`trust-pending`); a contact with a key verified there has its
new keys held anyway. This covers a read that fails or returns a list the
device cannot read, tried again every 30 seconds, and a trust state not
accepted yet, read once it is. Keys trusted or verified on the device keep
receiving messages, and keys refused or held there stay blocked; a contact
verified there for the first time meanwhile approves none of its other keys,
which wait for a decision. Nor does the session publish the list before it has read it, since
its publication would replace what the account's other devices verify and
hold; what changed meanwhile is published once the list is read. A device that
just joined therefore sends nothing to a key another device holds. A device that reads a list lacking a key it knows is held on
the account's devices, because it holds the key or an earlier list held it,
publishes the list again: for instance when another device's publication
replaced the list that held it. A newer list that verifies a key ends its
hold on the account's devices. A snapshot of the version already applied,
such as one another device published at the same time, adds its held keys
only, since a hold only stops messages; an older one changes nothing. The list is part of the sealed
trust records.

A key you trusted or refused without verifying keeps that decision on the
device where you made it, so a held key stays held on each device until you
decide there.

### Legacy verification payload

Earlier versions published one fingerprint per contact to
`urn:xmpp:fluux:verifications:0`. The XML wrapper is the same, with the legacy
namespace, but the decrypted JSON looks like this:

```json
{
  "v": 2,
  "version": 7,
  "verifications": { "bob@example.com": "<fingerprint>" }
}
```

Both `v: 1` and `v: 2` carry a `verifications` map from contact JID to a single
fingerprint string, with no `verified` or `held` maps. The reader treats `v: 1`
as version zero and uses the finite numeric `version` from `v: 2` when present,
otherwise zero. It reads a usable fingerprint as a one-entry set and requires
a signature from the account's own key, as for the current format.

Fluux never writes the legacy node. A device can read it after the current
`:1` read reports `item-not-found` or no items, but not after a refused or
unreadable result. Once the device has read or written the `:1` node, it records
that in its sealed trust records and never reads `:0` again. If `:1` later goes
missing, it publishes its own verified keys to `:1` instead, as an empty list
when it has none. A third-party client can verify locally without either node.

## Implementing the legacy code in another client

This section describes the older fingerprint-only code for compatibility. It
is not the live exchange and is not offered as a fallback in Fluux. For the
current exchange, see [Appendix A](#appendix-a-live-short-code-check-sas-mca).

1. Get the full canonical fingerprint of your own and the peer's key from their
   XEP-0373 PEP key (40 hex for v4, 64 for v6; do not truncate).
2. Implement the algorithm above; confirm against the test vector.
3. Optionally implement the half assignment, or just show all 8 digits.
4. Compare out-of-band; on a match, store that fingerprint as verified. Keep
   the decision per key: a key the contact adds later is not verified.

Nothing here is bound to Fluux internals: the SAS is two fingerprints plus SHA-256.

## Fingerprint-only fallback

When a live check cannot run, compare the **full fingerprint** out-of-band.
In the OpenPGP verify dialog, choose **Compare full fingerprints instead**.
The same option is available before or during a live check. Confirm only after
comparing every character on both sides; Fluux saves the selected key.

Compare the **entire** fingerprint yourself, ignoring case and whitespace: the
native (Sequoia) backend emits upper-case, openpgp.js lower-case, and clients may
insert spaces. Never compare only a prefix.

## Security

The following describes the legacy fingerprint-only short code, not the live
check now used by the dialog:

- **Catches** accidental key confusion, a passive or honest-but-curious server,
  and an opportunistic MitM who substitutes an arbitrary key (it matches the 8
  digits only about 1 in 10^8). A quick check people actually run is the point.
- **Does not stop** a prepared, targeted MitM who controls both substituted keys.
  Since the digits come from the fingerprints and the attacker picks both keys,
  finding a colliding code is a birthday search of about `sqrt(10^8)`, on the
  order of 10^4 cheap hashes (the fingerprint's creation-time field can be varied
  without real key generation). That is roughly 13 effective bits, feasible
  against a specific pair.

For a high-value contact, use the full fingerprint (a preimage on 160+ bits, not
a birthday), especially if you do not control your own server: the attacker able
to mount the collision is essentially whoever runs your XMPP service or its
federation path, so a third-party provider is exactly that party. The
[live check](#appendix-a-live-short-code-check-sas-mca) removes the
birthday shortcut so a short code is sufficient on its own.

Either way: the comparison must use an out-of-band channel the attacker does not
control, and verified state is per fingerprint.

## Source map

| Concern                        | File                                                          |
| ------------------------------ | ------------------------------------------------------------ |
| SAS derivation and split       | `packages/fluux-sdk/src/core/e2ee/sas.ts`                    |
| Trust state type               | `packages/fluux-sdk/src/core/e2ee/types.ts` (`TrustState`)   |
| Verify dialog (SAS + fallback) | `apps/fluux/src/components/LiveVerifyPeerDialog.tsx`         |
| Per-key trust decisions        | `packages/openpgp-plugin/src/trustRecords.ts`                 |
| Upgrade from earlier versions  | `packages/openpgp-plugin/src/legacyTrustMigration.ts`         |
| Fingerprint normalisation      | `packages/openpgp-plugin/src/fingerprintCompare.ts`                  |
| Key standing and holding       | `packages/openpgp-plugin/src/trustRecords.ts` (`keyStanding`) |
| Cross-device sync (PEP)        | `packages/openpgp-plugin/src/verificationSync.ts`                    |
| Web plugin (openpgp.js), loaded on demand | `packages/openpgp-plugin/src/WebOpenPGPPlugin.ts` (entry `@fluux/openpgp-plugin/web`) |

## Appendix A: live short-code check (SAS-MCA)

The SDK implements this exchange (`E2EEManager.startSasCheck` and its siblings,
`core/e2ee/sasMca.ts`, `core/e2ee/SasExchange.ts`). The shipped `deriveSas` is
kept, marked deprecated: both fingerprints are known in advance, so whoever
controls both keys can search offline for a colliding code (see
[Security](#security)).

The live check is the optimised Pasini-Vaudenay SAS-MCA construction (PKC 2006,
as restated by Laur and Pasini 2009, Figure 7). Fluux's variant was derived from
that restatement, not from Olvid's own formula. One side commits before it sees
the other's number, so neither side nor a relay can adapt a key to a chosen code:
the only attack left is a blind guess of 1 in 10^8 per check, with no retry
inside a session.

An earlier sketch of this appendix computed `SAS = N_A XOR N_B`. That is not
safe: a relay forwards the commitment, `N_B` and the opening unchanged, swaps
only the contact's key for its own, and both people see the same code. The code
must depend on the responder's message, which carries the responder's key.

### Messages

Every field is encoded as a 2-byte big-endian length followed by its UTF-8
bytes. A message is the field list

    version, role, session id, initiator bare JID, responder bare JID, sender's fingerprint

with version `fluux-sas-mca/1`, role `initiator` or `responder`, a random 128-bit
session id in lower-case hex, JIDs in lower case and the sender's fingerprint in
canonical form (upper case, no separators). `m_A` is the initiator's message and
`m_B` the responder's.

### Moves

1. **Request** (initiator A to the contact's bare JID): the initiator's
   fingerprint and the commitment `c = SHA-256(enc([version + " commit"]) || m_A || N_A)`,
   where `N_A` is 32 random bytes. The contact's devices all receive it.
2. **Answer** (responder device B to A's full JID, after the user accepts): B's
   fingerprint and `N_B`, a number drawn uniformly from [0, 10^8). Sent only in
   reply to a request.
3. **Opening** (A to the full JID of the first answering device): `N_A`. Sent
   once. A second device that answers gets a cancel.
4. **Cancel** (full JID to full JID, only to a device that has sent a move): ends
   the session on the device that receives it, except that a pending initiator
   ignores a responder device's automatic refusal of its request (see the pre-answer
   rule under Rules). A side that ends before any device answered sends nothing to
   the bare address; the other devices' prompts expire on their own.

Each side then computes the same 8 digits:

    code = ( uint64_be(HMAC-SHA-256(key = N_A, enc([version + " code"]) || m_B)[0..8]) mod 10^8 + N_B ) mod 10^8

Addition modulo 10^8 replaces XOR so every code is equally likely whatever the
hash gives. The code is split into halves exactly as `splitSas` does for the
shipped code: the account whose bare JID sorts first reads the first four digits.

### Rules

- Wire inventory: namespace `urn:xmpp:fluux:sas-mca:0`, element `sas-mca` with
  attributes `type` (`request`, `answer`, `open`, `cancel`), `sid`, and per move
  `fingerprint`, `commitment`, `number` (8 digits), `secret` (64 hex), `reason`.
  Hints use `urn:xmpp:hints`. Only a live `headline` message counts: a chat,
  normal, error or groupchat message carrying the element, or a headline with a
  delay (`urn:xmpp:delay`) child, is not a move.
- Each side checks, before any code, that the fingerprint in the other side's
  message is a current OpenPGP key the contact announces: not retired, not
  rejected, and not only cached after an incomplete lookup. Keys of other
  protocols never count. A key that is not announced ends the session of the side that checks, which sends a
  cancel back to the device whose move it rejected. When that move was a request, the
  initiator's pending request survives the responder's refusal (see the pre-answer rule below).
- The responder checks the opening against the commitment, recomputing `m_A` from
  the request's fields. A mismatch ends the session.
- Before any device has answered, only a cancel with reason `declined` (a person's
  decline) ends the initiator's request. A device's automatic refusal (`busy`,
  `unannounced-key`, `crossed`, `expired`) is ignored, so another device of the
  contact can still answer; if none does, the request expires after 2 minutes.
- One session per contact per device. A request that arrives while another session
  with that contact is open gets a cancel; two requests that cross keep the lower
  session id, including when the crossing is only visible after the key lookup.
- A session lives on one stream. A reconnect that opens a fresh
  stream ends every open check without a decision.
- A request expires after 2 minutes, an opening after 60 seconds. A derived code
  stays available for 10 minutes. A request counts from its arrival, not from
  when it reaches the front of the queue. Each contact has its own queue.
- Session ids of requests seen from a contact are remembered for 10 minutes,
  including those refused as busy or crossed; a repeat is ignored. The memory
  does not outlive the app.
- Requests from accounts that are not contacts are dropped without an answer.
- The request, and every later move, is a headline with the XEP-0334 hints
  `no-store`, `no-permanent-store` and `no-copy`, so servers keep it out of the
  archive. It is meant to be live: a request addressed to an offline contact is lost.
  The live-server run checks this against a real server.
- A code is shown only after the opening was written successfully. Any error,
  including a failed cryptographic step, ends the session and records nothing. The exchange never writes a
  trust decision; the app records one through `E2EEManager.setIdentityTrust`
  only after both people confirm the code.

### Test vector

Session id `0123456789abcdef0123456789abcdef`; `alice@example.com` with
fingerprint `AAAA1111` repeated five times; `bob@example.com` with `BBBB2222`
repeated five times; `N_A` the bytes `00` to `1f`; `N_B` = 12345678.

    commitment  158d9efd0419e861e47fd74e44d1b96c964d00ab8dbe23a9930cb1ded2f31f19
    code        72233847

The vector is checked in `core/e2ee/sasMca.test.ts`.

### References

- Pasini and Vaudenay, *SAS-based Authenticated Key Agreement*, PKC 2006.
- Laur and Pasini, *SAS-based group authentication and key agreement protocols*:
  <https://kodu.ut.ee/~swen/publications/articles/laur-pasini-2009.pdf>
  (Figure 7 and Theorem 4 give the optimised protocol and its bound; Theorem 11
  covers concurrent sessions, which multiply the guess probability).
- Abdalla, *Security Analysis of Olvid's SAS-based Trust Establishment Protocol*,
  IACR ePrint 2020/808: <https://eprint.iacr.org/2020/808>. Not used for the
  formula above.
