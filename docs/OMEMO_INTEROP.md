# OMEMO interoperability

Fluux has experimental, opt-in OMEMO 2 and text-only legacy OMEMO for one-to-one chats on supported desktops. Protocol support does not guarantee compatibility with every version of another client. See [Encryption](ENCRYPTION.md#omemo-device-trust) for Fluux’s trust and device-removal rules.

The [Python reference harness](../packages/omemo/src/interop/README.md) checks interoperability with python-omemo at the library and plugin layers. Its in-memory PEP cases do not verify a desktop client on a live XMPP server.

## Live client check

Use a disposable local ejabberd instance with PEP and MAM enabled, offline delivery disabled, and reciprocal roster subscriptions. Use fresh accounts and separate profiles for Fluux, the contact, and a second device on each account. Preserve the profiles only for steps that check restart behavior. Do not use shared accounts or a production server.

Record the Fluux, peer and server versions. Send a distinct message in each direction and check the exact received text at both clients. Record the observed encrypted namespace (`urn:xmpp:omemo:2` or `eu.siacs.conversations.axolotl`) and whether the wire recipients match the eligible devices. A visible chat bubble alone does not establish that the message was encrypted.

Run the following cases separately for each peer and wire version. Record the outcome of each case independently; do not infer a pass for one peer from a result for another.

| Case | What to observe in Fluux |
| --- | --- |
| New peer device | An announced device appears with the decision required by the existing trust state. It receives a subsequent message only once eligible. |
| Same key leaves and returns | A successful list read without the device shows it as Inactive after it leaves both versions it used. On return with the same key, its prior decision still applies. |
| Replacement key | The new key requires a decision. A held key does not receive messages, and the previous fingerprint keeps its decision. |
| Refused key reappears | The refusal follows the fingerprint, even under a different device ID or protocol. The refused key is not a recipient. |
| Own device removed | Remove excludes the confirmed device from the applicable lists and records a local refusal. Reannouncement does not lift that refusal. |
| Crossed starts | Send from both ends before either initial exchange arrives. Verify both original bodies and a follow-up in each direction without a manual session reset. |
| Late archive delivery | While the receiving client is offline, send an encrypted message and confirm it is stored by MAM. Reconnect and verify that the archive delivers the body once, then exchange a new live message. |
| Restart | Restart both clients with the same profiles. Verify that decisions persist and the clients can still exchange protected messages. |

When no contact device remains eligible, inspect the wire for an unexpected cleartext send; Fluux should block that send for a contact with stored OMEMO trust. If the peer cannot perform a step, record the missing case and why, rather than marking it passed.

### Signed device labels

Use the [existing OMEMO 2 device fixture](../packages/omemo-plugin/src/fixtures/own_devices.json). In the disposable account, check the same device with the original signed label, with the signature omitted, and with an invalid signature. Confirm each variant in a PEP read and reload **Settings → Encryption → OMEMO**. Under [XEP-0384 0.9.1 §5.3.1](https://xmpp.org/extensions/attic/xep-0384-0.9.1.html#devices), only the valid label should appear. An ignored label must not hide the device ID or fingerprint. A valid signature binds the label to the device key; it does not verify who owns that key.
