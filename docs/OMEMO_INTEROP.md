# OMEMO interoperability

Fluux has experimental, opt-in OMEMO 2 and text-only legacy OMEMO for one-to-one chats on supported desktops. Protocol support does not guarantee compatibility with every version of another client. See [Encryption](ENCRYPTION.md#omemo-device-trust) for Fluux’s trust and device-removal rules.

The [Python reference harness](../packages/omemo/src/interop/README.md) checks interoperability with python-omemo at the library and plugin layers. Its in-memory PEP cases do not verify a desktop client on a live XMPP server.

## Live compatibility results

These results are for a Fluux 0.19.1 development build on disposable ejabberd 26.09. For each tested peer, both clients received the exact text before and after a same-profile restart. The outer stanzas showed the encrypted namespace and device recipients, with no cleartext copy of the message.

| Peer | Version | Observed protocol | What else the live check showed |
| --- | --- | --- | --- |
| python-omemo with Twomemo, macOS | 2.1.0 | `urn:xmpp:omemo:2` | Fluux held the newly observed and replacement keys, and showed the original fingerprint as Verified on a later departure and return. Retention of the original decision across replacement without a new trust action: untested. |
| python-omemo with Oldmemo, macOS | 2.1.0 | `eu.siacs.conversations.axolotl` | Fluux held the newly observed and replacement keys. It blocked sends to a refused fingerprint reannounced under another device ID. Retention of the original decision across replacement without a new trust action: untested. |
| Gajim, Linux | 2.4.3-1 | `eu.siacs.conversations.axolotl` | Passed new-device delivery, withdrawal and return with the prior trusted decision, refusal under a new device ID, own-device removal and refusal, crossed starts, and late archive retrieval. Same-ID key replacement: untested. |
| Dino, Linux | 0.5.1-1build2 | `eu.siacs.conversations.axolotl` | Passed new-device delivery, withdrawal and return with the prior trusted decision, refusal under a new device ID, own-device removal and refusal, crossed starts, and late archive retrieval. Same-ID key replacement: untested. |
| Conversations (Android emulator) | — | — | Untested: the private Android emulator and app were not set up. |
| Monal for macOS | — | — | Untested: a separate macOS environment was not set up. |

Both Python runs also verified ordinary departure and return, refusal under another device ID, and own-device removal with refusal persisting on reannouncement.

All four runs verified simultaneous first sends and older archive-only delivery after newer live traffic. Fluux showed the older text once, and each pair still exchanged protected messages without session repair. The Python runs used **Load earlier messages**. The Linux runs used **Jump to date** because Fluux marked history complete after reconnect. The server's test archive policy stored the encrypted Dino message without a store hint.

The Linux runs used unsigned Fluux 0.19.1 with the production TLS configuration. Neither establishes OMEMO 2 support. Fluux's unit tests cover replacement-key trust decisions. The live Linux refusal checks established that a refused fingerprint stayed blocked under a new device ID, not that Fluux withheld delivery when a different key appeared at an existing ID.

The native Settings check separately showed the signed OMEMO 2 fixture name only with a valid signature; the two invalid variants retained the device ID and fingerprint.

## Separate legacy signed-prekey qualification

The compatibility results above do not test signed-prekey rotation. Production
Fluux rotates OMEMO 2 signed prekeys only. The
[archived legacy specification](https://xmpp.org/extensions/attic/xep-0384-0.3.0.html)
does not prescribe rotation or retention intervals.

To qualify a separate, test-only legacy rotation candidate, reuse the disposable
server and client procedure below. Run the existing protected legacy exchange as
a baseline. Then force each required peer onto `eu.siacs.conversations.axolotl`
and inspect the same device's `current` item on its legacy bundle node. Use the
versioned matrix as the starting point: Python Oldmemo 2.1.0, Gajim 2.4.3-1, and
Dino 0.5.1-1build2. Record the exact versions actually run, the wire namespace,
and the observed key IDs; do not infer a result for a client or version.

| Required per peer | What to observe |
| --- | --- |
| Established session | Send protected messages before and after the replacement without resetting the session. |
| Fresh start | Start without a stored session after publishing the replacement. Verify the first encrypted exchange uses the new signed prekey on the same legacy item. |
| Delayed first message | Capture a first exchange using the old signed key and an unused one-time prekey. Restart the recipient with the same profile, deliver the held message during the candidate's overlap, and verify protected delivery and follow-up. |

For every case, keep the same device ID, fingerprint and trust decision, the
independent 100-key pool behavior, and no plaintext fallback. Record Monal and
Conversations as untested unless they actually run. Any missing or failed result
for a required peer keeps legacy rotation off. Passing all required cases
supports a separate legacy policy decision; it does not enable legacy rotation
or establish a production interval.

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
