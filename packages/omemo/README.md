# @fluux/omemo

A clean-room, XMPP-agnostic TypeScript library for OMEMO. It does not publish device lists,
parse XMPP stanzas, make trust decisions, create SCE envelopes, or enable encryption in the app.
The caller supplies randomness, an `OmemoStore`, and the contents to encrypt.

| Protocol | Key transport | Payload |
| --- | --- | --- |
| OMEMO 2 (`urn:xmpp:omemo:2`, default) | XEP-0384 wire format | AES-256-CBC with a 16-byte HMAC tag |
| Legacy (`eu.siacs.conversations.axolotl`) | Signal v3 protobufs with prefixed Curve25519 keys and an 8-byte ratchet MAC | AES-128-GCM; its 16-byte tag travels with the wrapped key; sends 12-byte IVs and accepts 12- or 16-byte IVs |

Use a single `OmemoAccount` and select the protocol from the stanza namespace. Do not retry a
failed decrypt in another protocol. For legacy, publish `publishableBundleAsync('legacy')`, pass
`{ protocol: 'legacy' }` to `processBundle`, `encrypt`, and `decrypt` or `decryptAuthenticated`,
and map the returned `iv` to the legacy header. Legacy wire keys in a bundle include the `0x05`
prefix. For legacy stanzas, supply the receiving account's JID on each key when mapping to the
library's `OmemoMessage`; the legacy stanza itself only supplies `rid`.

Both versions use the same local identity and device ID. Compare remote authenticated identities
with `sameIdentity` or index decisions by `fingerprint`; raw public-key bytes differ between the
protocols. One decision for a peer and device can apply to both versions when their fingerprints
match. Use the actual session key passed to `encrypt`'s `authorize` callback, not a fresh bundle's
key. The adapter owns decisions across device IDs and historical identities.

When two sessions with the same device start at once, or one replaces another, the library keeps
the session it selected and up to two spare ratchets for that device, so messages already on
their way still open. Only the selected session sends, except that our own legacy start keeps
sending until the other device chooses. A legacy library peer can confirm its selection using an
optional protobuf field covered by the Signal v3 MAC; other peers can confirm by replying on the
selected ratchet. In legacy OMEMO, if we replace our own unanswered starts, we keep any displaced
starts separately for receiving only, even when the peer's crossed start arrives. The list grows
with unanswered replacements; each new start needs a distinct prekey.

A replaced session reads until one hour after the other device confirms the new one. An exchange
that lost a crossed start reads for up to one hour with legacy, and for as long as its sender keeps
using it with OMEMO 2. Each kept ratchet stops at its own deadline: a later replacement neither
extends it nor keeps one that already ended. Archive reads save the position of the session they
continue, never a switch to another ratchet or progress on a receive-only start.

Sessions, prekeys and bundle publication revisions are independent for the two protocols.
Pass the protocol to `sessionPeerKey`, `replenishPreKeys`, `isBundleDirty`, `bundleRevision`, and
`markBundlePublished`. Stores should preserve the full string and integer keys passed by the
library: legacy session peer keys have a reserved prefix, and legacy prekey store IDs can exceed
32 bits. These are storage identifiers, not altered JIDs or wire prekey IDs.

To support OMEMO 2 signed-prekey rotation, a host can provide the optional
`OmemoStore.signedPreKeyRotation` adapter and atomically replace its state record.
Set `trackInitialSignedPreKey` when creating an opted-in account, and call
`prepareInitialSignedPreKey` before its first publication. For a migrated account
whose original key date is unknown, call `confirmSignedPreKeyRegistration`
after the first successful post-upgrade registration. The host schedules
`maintainSignedPreKeys`, serializes publication, and calls `confirmBundlePublication`
with the signed ID and revision from the acknowledged `bundleForPublication` snapshot. Reading a rotated account does not require the
host to schedule new rotations. Do not remove the storage adapter while a
published key may still be read from it. For legacy, provide a separate
`legacySignedPreKeyRotation` adapter, call `prepareLegacyRotation(check, enabled)`
during registration and pass `'legacy'` as the third argument to
`maintainSignedPreKeys`. Continue maintenance with creation disabled after
rollout is suspended. See the [desktop policy](../../docs/OMEMO_LEGACY_ROTATION.md).

The library uses only permissively licensed runtime primitives. Protocol references include
[archived XEP-0384](https://xmpp.org/extensions/attic/xep-0384-0.3.0.html),
[current XEP-0384](https://xmpp.org/extensions/xep-0384.html), and the public Signal
[X3DH](https://signal.org/docs/specifications/x3dh/), [Double Ratchet](https://signal.org/docs/specifications/doubleratchet/)
and [XEdDSA](https://signal.org/docs/specifications/xeddsa/) specifications. The standalone
[interop harness](src/interop/README.md) runs reference packages as test peers; their code is not
part of the library or its distribution.

Keep the implementation clean-room: write it only from the published specifications and from
bytes observed while testing against other clients. Do not read or port libsignal source, or a
GPL or AGPL implementation. The MIT license of this package depends on it.
