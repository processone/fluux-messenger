# OMEMO interoperability

Fluux has experimental, opt-in OMEMO 2 and legacy OMEMO for one-to-one chats on supported desktops, Android and iOS, and for eligible private room text on supported desktops. The test results below identify the apps and platforms actually checked. Protocol support does not guarantee compatibility with every version of another client. See [Encryption](ENCRYPTION.md#omemo-device-trust) for Fluux’s trust and device-removal rules.

The [Python reference harness](../packages/omemo/src/interop/README.md) checks interoperability with python-omemo at the library and plugin layers. Its in-memory PEP cases do not verify a desktop client on a live XMPP server.

## Private room interoperability

Start with the [private MUC fixture](../packages/omemo-plugin/src/live/README.md#private-muc-prerequisites).
Use a hidden, members-only, non-anonymous room with MAM. Check the two
protocols in separate rooms with independent peers. For example, use
Conversations for legacy OMEMO and an [Iris client with group chat support](https://github.com/psi-im/iris/blob/78b02c129e52fc9d301efb89ff8f074ab666c4a4/docs/omemo.md#L308)
for OMEMO 2. Record whether the peer is a full application or a library driver.

1. Check the complete membership and device list before sending. Exchange
   distinct texts in both directions. Each text should appear once, with
   one encrypted groupchat stanza and no cleartext copy on the wire.
2. Verify the real author from room presence and the OMEMO 2 SCE destination
   against the bare room JID. An encrypted XEP-0359 `origin-id` may accompany
   the body. Fluux discards it and uses the room-assigned `stanza-id` for MAM.
3. Query the archive and match each live message by that ID. Check the exact
   text and direction. An archive query on the original device does not
   establish that a fresh device can recover old messages.

For an experimental mixed send, require a **single** stanza carrying both
namespaces. Verify that each independent peer reads its copy once. This
checks outbound delivery only. The desktop still blocks rooms that require
both versions at once.

## Live compatibility results

These one-to-one results are for a Fluux 0.19.1 development build on disposable ejabberd 26.09. For the Python and Linux peers, both clients received the exact text before and after a same-profile restart. The outer stanzas showed the encrypted namespace and device recipients, with no cleartext copy of the message.

| Peer | Version | Observed protocol | What else the live check showed |
| --- | --- | --- | --- |
| python-omemo with Twomemo, macOS | 2.1.0 | `urn:xmpp:omemo:2` | Fluux held the newly observed and replacement keys, and showed the original fingerprint as Verified on a later departure and return. Retention of the original decision across replacement without a new trust action: untested. |
| python-omemo with Oldmemo, macOS | 2.1.0 | `eu.siacs.conversations.axolotl` | Fluux held the newly observed and replacement keys. It blocked sends to a refused fingerprint reannounced under another device ID. Retention of the original decision across replacement without a new trust action: untested. |
| Gajim, Linux | 2.4.3-1 | `eu.siacs.conversations.axolotl` | Passed new-device delivery, withdrawal and return with the prior trusted decision, refusal under a new device ID, own-device removal and refusal, crossed starts, and late archive retrieval. Same-ID key replacement: untested. |
| Dino, Linux | 0.5.1-1build2 | `eu.siacs.conversations.axolotl` | Passed new-device delivery, withdrawal and return with the prior trusted decision, refusal under a new device ID, own-device removal and refusal, crossed starts, and late archive retrieval. Same-ID key replacement: untested. |
| Conversations (Android 14 ARM64 emulator) | 2.21.5+free | `eu.siacs.conversations.axolotl` | [Automated live exchange](../packages/omemo-plugin/src/live/README.md#conversations-android-exchange) passed in both directions before and after restarting Conversations and the Fluux SDK worker with the same profiles. Both IDs and fingerprints persisted. Neither follow-up used a new prekey exchange. Both clients recovered offline text through MAM once and continued live messaging. [Encrypted files and captions](../packages/omemo-plugin/src/live/README.md#encrypted-attachments) passed in both directions online and through MAM. [Mixed delivery and device changes](../packages/omemo-plugin/src/live/README.md#multi-device-interoperability) passed with a second Fluux device on the Conversations account. [Reinstall and recovery](../packages/omemo-plugin/src/live/README.md#conversations-reinstall-and-recovery) passed with a new fingerprint. |
| Monal for macOS | — | — | Untested: a separate macOS environment was not set up. |

In the mixed-device run, Conversations stayed online while a dual-protocol Fluux SDK device joined, withdrew and returned. The sender used legacy OMEMO for Conversations and OMEMO 2 for the verified Fluux device in a single stanza. Replies from that device appeared on Android as sent copies. Both verification and refusal persisted across sender restarts and republication of the same key.

In a separate run, uninstalling and reinstalling Conversations created a new device ID and fingerprint. The old device was still listed. Fluux initially addressed only the old, verified device. Once the test refused that key locally, Fluux blocked sending and kept the replacement pending across a sender restart. After the test verified the new fingerprint through the plugin API, Fluux addressed only the replacement and both clients decrypted fresh messages. Conversations also addressed its reply to its own previous device ID. Fluux’s local refusal did not remove that ID from the contact’s published list. The test did not establish delivery to the uninstalled device or exercise key replacement at the same ID.

In a separate [device ID reuse test](../packages/omemo-plugin/src/live/README.md#reusing-a-verified-conversations-device-id), the driver stopped Conversations after the sender verified its fingerprint. A fresh Fluux SDK client published a different key at the same legacy ID. Fluux blocked sends before and after a sender restart while retaining verification of the original fingerprint. After explicit verification of the new fingerprint through the plugin API, a fresh legacy session delivered encrypted messages in both directions.

The [desktop approval test](../packages/omemo-plugin/src/live/README.md#approving-a-replacement-key-through-the-desktop-ui) repeated ID reuse in the isolated macOS app. Fluux warned that sending was blocked. The driver opened Review keys and compared the full fingerprint with the fresh SDK installation’s own fingerprint. Cancelling left the key pending and the server saw no outgoing message. After explicit confirmation, the replacement decrypted a fresh legacy OMEMO message and the desktop displayed its OMEMO 2 reply.

The [desktop restart test](../packages/omemo-plugin/src/live/README.md#replacement-approval-across-a-desktop-restart) relaunched the macOS app with the same temporary profile and disposable mock keychain. The replacement remained verified and exchanged encrypted messages without another approval. When the original Conversations bundle returned at the continuously listed ID, the established replacement session decrypted the next message exactly once. The original phone retrieved that stanza through MAM but displayed no new plaintext. This run did not exercise withdrawal and relisting of the ID or the system Keychain.

The [withdrawal and republication test](../packages/omemo-plugin/src/live/README.md#withdrawal-and-republication-of-a-superseded-identity) removed the replacement after a successful desktop restart. Both lists were empty and Fluux reported no active devices. When the original Conversations fingerprint returned under the same ID, the desktop required a new decision. The server recorded no encrypted message or plaintext fallback during either blocked send.

The [notification ordering test](../packages/omemo-plugin/src/live/README.md#delayed-and-out-of-order-device-lists) kept the ID listed and restored the old public bundle. The disposable owner sent a delayed empty list and four alternating current and stale legacy notifications through ejabberd. Fluux rechecked the lists and still showed the replacement fingerprint as Verified. The replacement decrypted the next message once and replied. Conversations retrieved that message through MAM without showing its plaintext.

The [reconnect test](../packages/omemo-plugin/src/live/README.md#reconnect-after-missed-device-changes) interrupted the Fluux SDK sender's WebSocket twice and suppressed replayed device notifications. The contact withdrew a verified Fluux device during the first outage and republished it during the second, after the sender had refused its fingerprint. Each first send waited for both device lists. Only the verified Conversations phone received a key, and its encrypted reply reached the sender.

The [partial synchronization test](../packages/omemo-plugin/src/live/README.md#partial-synchronization-failures) repeated both outages with simulated service errors on the first two requests for one list. The legacy list failed during withdrawal and the OMEMO 2 list failed during republication. Fluux queried both lists three times in each case. While the worker held the last reply from ejabberd, the sender emitted no message. Releasing it let the original send reach Conversations once without another send request.

The [concurrent recovery test](../packages/omemo-plugin/src/live/README.md#concurrent-sends-during-recovery) sent eight numbered messages together during each of the two outages. Each burst shared three requests per contact list and waited for the held reply. The outgoing stanza IDs and ejabberd’s delivery log matched submission order. Conversations displayed all 16 messages once in order, and the withdrawn or refused device received no keys.

The [connection loss tests](../packages/omemo-plugin/src/live/README.md#connection-loss-during-an-encrypted-burst) withheld acknowledgements and interrupted an eight-message burst after ejabberd received three messages. When the stream resumed, Fluux recovered the remaining five. Both ejabberd and Conversations recorded all eight once in order. When the stream expired, only the first three arrived. The SDK reported all eight IDs as unconfirmed and replayed none. Fresh encrypted messages worked in both directions after each reconnect.

The [MAM reconciliation test](../packages/omemo-plugin/src/live/README.md#mam-reconciliation-after-stream-expiry) explicitly enabled recovery on the disposable server after stream expiry. Fluux matched three archived outgoing IDs and retried the remaining five in order with their original IDs and OMEMO protection. Conversations displayed all eight once in order. A second query found all eight and sent nothing. Both clients then exchanged fresh encrypted messages. This test assumes synchronous outgoing archiving. A missing MAM result on an arbitrary server cannot establish non-delivery.

The [two-device recovery test](../packages/omemo-plugin/src/live/README.md#concurrent-recovery-from-two-fluux-devices) gave two independent Fluux SDK installations overlapping copies of the pending batch. Both experienced a conflict while the other held the account's temporary PEP claim. The first client recovered messages 4 and 5. The second reread MAM and sent only 6 through 8. Both subsequent checks sent nothing. Ejabberd and Conversations recorded all eight original messages once in order, and fresh encrypted messaging worked both ways. This tests explicit batch recovery with a common first ID. It does not transfer unsent drafts between devices or coordinate individual desktop Retry clicks.

The [owner crash test](../packages/omemo-plugin/src/live/README.md#recovery-after-an-owner-crash) passed on stock ejabberd 26.09 without custom hooks, using both Conversations and Fluux recipients. After the tablet retried messages 4–5 and crashed, the desktop waited for its resource to disappear, acquired a successor claim and retried only 6–8. All eight arrived once in order, the restarted tablet sent nothing and fresh encrypted messaging worked both ways. With a Fluux recipient, a crash before the first retry also recovered 4–8. Takeover is opt-in. It requires complete resource discovery including resumable streams, private PEP titles, synchronous archiving and shared copies of the original outbox.

The [original owner reconnect test](../packages/omemo-plugin/src/live/README.md#original-owner-reconnects-during-takeover) passed with both Fluux and Android Conversations on stock ejabberd 26.09. The desktop sent message 6 and paused before 7. The tablet reconnected on a fresh stream with its original worker and encryption manager. Its suspended retry of 6 aborted without a write or claim deletion. A new tablet request waited for the desktop to finish and found all eight messages archived. Each recipient received the batch once in order and exchanged fresh encrypted messages.

The [competing takeover test](../packages/omemo-plugin/src/live/README.md#competing-takeovers-after-an-owner-crash) passed with both Fluux and Android Conversations on stock ejabberd 26.09 using three independent Fluux sender installations. After the tablet crashes before message 6, the desktop and laptop race to create the same successor claim. One creation succeeded and the other returned a conflict. Only the winner retried messages 6–8. The losing device and restarted tablet found the complete ordered batch in MAM and sent nothing. Both recipients received each message once in order and exchanged fresh encrypted messages.

The [cascading crash test](../packages/omemo-plugin/src/live/README.md#cascading-recovery-crashes) passed on stock ejabberd 26.09 with both Fluux and Android Conversations. The tablet crashed after message 5 and the winning successor crashed after 6. The remaining device continued its original request, found 1–6 in MAM, retried only 7–8 and released all three claims. Neither restarted installation retried anything. Each recipient received all eight messages once in order and exchanged fresh encrypted messages. The SDK now counts checks of retired claims separately from waits for live owners.

The [delayed reconnection test](../packages/omemo-plugin/src/live/README.md#delayed-reconnections-after-cascading-takeovers) passed on stock ejabberd 26.09 with Fluux and Android Conversations. Both former owners retained pending writes while their streams expired. They reconnected after message 7 arrived and before the final owner sent 8. Both stale writes aborted without sending or deleting claims. Fresh requests from both devices encountered contention and then found the complete batch in MAM. The recipients saw 1–8 once in order and exchanged fresh encrypted messages.

The [ejabberd restart test](../packages/omemo-plugin/src/live/README.md#restarting-ejabberd-during-recovery) passed with Fluux and Android Conversations on stock ejabberd 26.09. After message 5, a graceful restart preserved the claim node and owner title and all five MAM IDs in the same Mnesia database. The harness waited for fresh recipient presence before takeover. The desktop retried only 6–8, the former owner's stale send aborted, and no claims remained. Both recipients received each message once in order and exchanged fresh encrypted messages. This test covers a single node with an intact database.

The [abrupt termination test](../packages/omemo-plugin/src/live/README.md#abrupt-ejabberd-termination-with-a-pending-archive-write) uses a test-only hook to delay one outgoing archive write on ejabberd 26.09. Conversations sends a standard XEP-0184 receipt for message 5 before the VM halts. The tablet receives it directly and the desktop receives a carbon. After restart MAM retains only 1–4. Each Fluux installation independently matches the missing ID to its receipt. Only 6–8 are retried. The archive still lacks 5, which the SDK reports separately as confirmed. This opt-in path requires trusted server routing and surviving client-side receipt evidence. The test verifies decryption separately from delivery.

The [receipt and outbox persistence test](../packages/omemo-plugin/src/live/README.md#delivery-receipts-across-two-fluux-restarts-and-an-ejabberd-crash) also terminates both Fluux SDK workers after they persist their respective receipts. Before sending, the desktop saves the entire batch with stable IDs. The fixture relays this saved copy to the tablet before the crash. Fresh workers restore the original IDs and text from separate installation directories without receiving a batch from the driver. The test loses the tablet’s write response, then simulates a locked store and truncated reads on each restarted device. Recovery must send nothing during either fault. Each device retires its copy after reconciliation finds no retries left. The desktop retries 6–8 while the returning tablet waits for the claim and retries nothing. This requires a persistent storage backend and a completed receipt write on each device.

The [keychain unlock test](../packages/omemo-plugin/src/live/README.md#what-the-lifecycle-fixture-proves) uses two running Fluux SDK clients and disposable ejabberd for both OMEMO 2 and legacy OMEMO. The sender simulates a temporary keychain outage at the storage boundary. Four concurrent texts wait without transmission and resume in order when reads succeed. The receiver checks the IDs, decrypted bodies and timeline through a subsequent live message. The [Android Conversations run](../packages/omemo-plugin/src/live/README.md#automatic-recovery-after-keychain-unlock) checks eight numbered texts against the server delivery log and the Android chat, then exchanges encrypted texts both ways. These tests cover active sessions. Texts waiting for their first successful write are still in memory. An explicit keychain refusal requires user action.

The [desktop crash test](../packages/omemo-plugin/src/live/README.md#desktop-and-server-crashes-during-recovery) drives the production composer and Retry controls in a disposable macOS Tauri build. It kills the app twice, then crashes ejabberd during a delayed archive write. Pending OMEMO texts are stored in the account's sealed store before sending. On reopening the chat, Fluux compares the saved rows against recent MAM and saved receipt evidence. A receipt can clear a warning without assigning an archive ID.

The [desktop MAM recovery test](../packages/omemo-plugin/src/live/README.md#desktop-mam-recovery-across-restarts) repeated the interruption from the macOS Tauri composer. After a full restart, three archived rows had no warning and only the five unresolved rows showed **Delivery unconfirmed** and **Retry**. The driver clicked Retry on each of those five in order. After a second restart all eight original IDs had archive IDs and no retry controls. Conversations displayed all eight messages once in order, and ejabberd recorded no duplicate delivery.

The [interrupted desktop retry test](../packages/omemo-plugin/src/live/README.md#connection-loss-during-desktop-retries) dropped the connection again after two of the five retries reached ejabberd. Fluux had received confirmation for message 4, lost confirmation for message 5 and written message 6 only to the local proxy. After a full restart, only messages 6 through 8 offered **Retry**. After those retries and one more restart, all eight rows had archive IDs and no warnings. Conversations displayed all eight in order exactly once, and ejabberd recorded one delivery per original ID.

The [same-account removal test](../packages/omemo-plugin/src/live/README.md#retiring-the-previous-conversations-device) reproduced that extra recipient before removal. A Fluux SDK device signed into the phone’s account removed the old ID from the published list and refused its fingerprint locally. Subsequent messages from both Fluux and Conversations excluded the old ID, including after both clients restarted. Both active devices still decrypted their synchronized copies.

The [desktop Settings test](../packages/omemo-plugin/src/live/README.md#removing-the-previous-device-through-desktop-settings) repeated removal in an isolated macOS Tauri build. It matched the old ID and fingerprint in Settings → Encryption → OMEMO and confirmed the row changed to Inactive and Not trusted. Messages sent from the desktop composer, Conversations and the other account excluded the old ID both immediately and after an Android app restart. The desktop remained open for this run.

The test republished the original Conversations public bundle under its original legacy ID, then withdrew that ID and published the same bundle under a fresh ID. Settings showed the fingerprint as active and Not trusted under each ID without another trust decision. Both the desktop composer and the other Fluux account excluded both refused IDs from fresh encrypted messages. The replacement phone decrypted the contact’s message and the desktop’s synchronized reply in each round. The test did not check which recipients Conversations would select after republication.

Both Python runs also verified ordinary departure and return, refusal under another device ID, and own-device removal with refusal persisting on reannouncement.

The four Python and Linux runs verified simultaneous first sends and older archive-only delivery after newer live traffic. Fluux showed the older text once, and each pair still exchanged protected messages without session repair. The Python runs used **Load earlier messages**. The Linux runs used **Jump to date** because Fluux marked history complete after reconnect. The server's test archive policy stored the encrypted Dino message without a store hint.

The Linux runs used unsigned Fluux 0.19.1 with the production TLS configuration. Neither establishes OMEMO 2 support. Fluux's unit tests cover replacement-key trust decisions. The live Linux refusal checks established that a refused fingerprint stayed blocked under a new device ID, not that Fluux withheld delivery when a different key appeared at an existing ID.

The native Settings check separately showed the signed OMEMO 2 fixture name only with a valid signature; the two invalid variants retained the device ID and fingerprint.

## Separate legacy signed-prekey qualification

The compatibility results above do not test signed-prekey rotation. Default desktop builds
rotate OMEMO 2 signed prekeys only. The
[archived legacy specification](https://xmpp.org/extensions/attic/xep-0384-0.3.0.html)
does not prescribe rotation or retention intervals.

The [opt-in rotation scenario](../packages/omemo-plugin/src/live/README.md#legacy-signed-prekey-rotation)
ran independently against each peer on disposable ejabberd 26.09. Each
`eu.siacs.conversations.axolotl` first message addressed four Fluux SDK
devices. The IDs below come from the peer's actual prekey exchanges.
The workers used the production rotation path with the legacy flag on.

| Peer | Existing session across 1 → 2 → 3 | Fresh start on 2 | Delayed 1 before expiry | Expired 1 |
| --- | --- | --- | --- | --- |
| Conversations 2.21.5+free, Android 14 ARM64 | Continued | Decrypted | Decrypted once | Rejected |
| python-omemo and Oldmemo 2.1.0, macOS | Continued | Decrypted | Decrypted once | Rejected |
| Gajim 2.4.3-1, Ubuntu 26.04 ARM64 | Continued | Decrypted | Decrypted once | Rejected |
| Dino 0.5.1-1build2, Ubuntu 26.04 ARM64 | Continued | Decrypted | Decrypted once | Rejected |

Two devices rotated and restarted while a fixture hook held the first text.
One decrypted it at 28 simulated days minus 1 ms. At 28 days the other
exposed no plaintext, wrote no session and kept its one-time prekey.
The established device exchanged protected messages before rotation.
All three successful devices exchanged protected follow-ups after expiry
without a new key exchange. Trust persisted and each replaced only its
consumed one-time prekey, restoring the published pool to 100. The independent
OMEMO 2 one-time prekey pools stayed unchanged.

For Gajim alone, the fixture simulated loss of its initial payload-free
key transports so the first text used an unused one-time prekey. The test
rotates Fluux keys only. Monal remains untested for rotation. The [rotation policy](OMEMO_LEGACY_ROTATION.md)
defines the timing, recovery rules and remaining release checks.

## Live client check

Use a disposable local ejabberd instance with PEP and MAM enabled, offline delivery disabled, and reciprocal roster subscriptions. Use fresh accounts and separate profiles for Fluux, the contact, and a second device on each account. Preserve the profiles only for steps that check restart behavior. Do not use shared accounts or a production server.

Record the Fluux, peer and server versions. Send a distinct message in each direction and check the exact received text at both clients. Inspect the outer stanza for the encrypted namespace (`urn:xmpp:omemo:2` or `eu.siacs.conversations.axolotl`) and check that the wire recipients match the eligible devices. The unique test body must not appear in cleartext anywhere in the outer stanza. A generic fallback notice is allowed. A visible chat bubble alone does not establish that the message was encrypted.

Run the following cases separately for each peer and wire version. Record the outcome of each case independently; do not infer a pass for one peer from a result for another.

| Case | What to observe in Fluux |
| --- | --- |
| New peer device | An announced device appears with the decision required by the existing trust state. It receives a subsequent message only once eligible. |
| Same key leaves and returns | A successful list read without the device shows it as Inactive after it leaves both versions it used. On return with the same key, its prior decision still applies. |
| Replacement key | The new key requires a decision. A held key does not receive messages, and the previous fingerprint keeps its decision. |
| Refused key reappears | The refusal follows the fingerprint, even under a different device ID or protocol. The refused key is not a recipient. |
| Own device removed | Remove excludes the confirmed device from the applicable lists and records a local refusal. Reannouncement does not lift that refusal. |
| Crossed starts | Send from both ends before either initial exchange arrives. Verify both original bodies and a follow-up in each direction without a manual session reset. |
| Late archive delivery | While Fluux is offline, send an encrypted message and confirm it is stored in MAM. After Fluux reconnects, keep the older archive item out of the initial timeline until a newer live exchange succeeds. Fetch the older item through MAM and verify that its body appears once. Then exchange protected messages in both directions and check that neither side needed session repair. |
| Restart | Restart both clients with the same profiles. Verify that decisions persist and the clients can still exchange protected messages. |

When no contact device remains eligible, Fluux should block the send for a contact with stored OMEMO trust. Confirm on the wire that Fluux sent neither an encrypted copy to an ineligible device nor the unique test body in cleartext. If the peer cannot perform a step, record the missing case and why, rather than marking it passed.

### Signed device labels

Use the [existing OMEMO 2 device fixture](../packages/omemo-plugin/src/fixtures/own_devices.json). In the disposable account, check the same device with the original signed label, with the signature omitted, and with an invalid signature. Confirm each variant in a PEP read and reload **Settings → Encryption → OMEMO**. Under [XEP-0384 0.9.1 §5.3.1](https://xmpp.org/extensions/attic/xep-0384-0.9.1.html#devices), only the valid label should appear. An ignored label must not hide the device ID or fingerprint. A valid signature binds the label to the device key; it does not verify who owns that key.
