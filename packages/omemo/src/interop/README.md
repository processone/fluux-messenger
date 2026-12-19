# OMEMO interoperability harness (vs `python-omemo`)

Run the Docker-free harness from the repository root:

```bash
packages/omemo/src/interop/venv/run.sh
```

It requires Python 3.11 or newer, Node, npm and, on first setup, PyPI access. The runner builds
the current library, prepares a venv for `OMEMO`, `twomemo[xml]` and `oldmemo[xml]` at 2.1.0, and
runs the following checks. Set `OMEMO_INTEROP_PYTHON` to an existing Python executable with
these versions installed to reuse a disposable environment. Exchange files are temporary; only
the venv is kept under `venv/_run/` by default.

1. The OMEMO 2 reference decrypts an initial library message (`twomemo`).
2. The library and legacy reference (`oldmemo`) each initiate and decrypt the other's key exchange
   and ordinary ratchet messages. Both send 12-byte IVs. The same reference ratchet also delivers
   an older-style 16-byte IV message generated with Python's AES-GCM primitive. Changing the
   ciphertext in an incoming key exchange must fail without consuming the intact message.
3. Packaged library accounts cross their starts on both versions, retain one trust decision for the
   same fingerprint, and reject a message under the wrong protocol or a send to a replacement key.
4. The library and `oldmemo` cross their starts in both identity sort orders. The library reads
   queued starts both before its first reply and after the reference reply, rejects an altered
   reply, and continues the confirmed ratchet in both directions.

`oldmemo` is AGPL-licensed and is invoked in a separate Python test process. No reference
implementation code is included in `@fluux/omemo` or its npm distribution. The check covers
crypto interoperability, not transport over a live XMPP server or desktop client behavior.

The older Docker harness only covers OMEMO 2 and is tagged and opt-in (`VITEST_INTEROP=1`); the
default Vitest run excludes `interop/**`. Prefer the Docker-free runner above.

## What OMEMO 2 interoperability validates (and what it does not)

The peer and test exercise the **crypto-transport layers** end to end:

- **X3DH** session establishment on the reference from *our* published bundle;
- the **Double Ratchet** (root/chain KDFs, `mk = HMAC(ck, 0x01)`, DH ratchet);
- the **protobuf wire format** — `OMEMOKeyExchange` / `OMEMOAuthenticatedMessage` /
  `OMEMOMessage`, field numbers and wire types (verified identical to `twomemo_pb2`);
- the **payload-key transport** — the 48-byte `key(32) || auth_tag(16)` carried as the ratchet
  plaintext (matches twomemo's `PlainKeyMaterialImpl.key + .auth_tag`);
- the **AES-256-CBC payload cipher** — HKDF-SHA-256 over the 32-byte key with salt = 32 zero
  bytes and info `"OMEMO Payload"` → `encKey(32) || authKey(32) || iv(16)`, PKCS#7 padding,
  16-byte truncated HMAC tag (byte-for-byte identical to twomemo's `encrypt_plaintext`).

If the reference `decrypt` succeeds without throwing, all of the above interoperate; a failure
localises to a single constant/layout mismatch — first suspects: the HKDF label/salt, the
associated-data ordering (`AD = IK_initiator || IK_responder`, both Ed25519 RFC 8032 form), a
protobuf field number, or the ratchet KDF labels.

### Content-format scope limitation (important)

`@fluux/omemo` is **content-agnostic**: `encrypt` transports the caller's opaque `content` bytes
verbatim — it does **not** wrap them in any envelope. Producing real XEP-0420 `<envelope>` SCE
XML is the **SDK adapter's** job (`@fluux/omemo-plugin`),
not this crypto core's. Consequence: a full
**body-level** round-trip against a *strict XEP-0420* reference is **not** achievable from this
library alone — this harness only proves the transport recovers our content bytes byte-for-byte.

The harness handles this honestly:

- `python-omemo`'s `Backend.decrypt_plaintext` returns the recovered payload plaintext as
  **opaque bytes** (it does not itself parse SCE), so the peer writes **those raw bytes**
  (base64) to `/shared/plaintext.b64`.
- The TS test then asserts the recovered bytes equal the `content` we encrypted (`interop hello`).

So the reference proves it recovered our exact content **bytes**; the envelope **XML semantics**
are explicitly out of scope of this core harness. The adapter's own gated test
(`packages/omemo-plugin/src/interop/plugin_interop.test.ts`, run with `VITEST_INTEROP=1`) covers the
body level: the plugin encrypts the host's real payload shape and the reference parses the SCE
envelope. That test seeds device bundles on the standard shared bundles node (one item per
device id). The same file also covers the reverse direction: the reference (`venv/interop_encrypt_to_plugin.py`)
encrypts two XEP-0420 envelopes to the plugin's published bundle (a key exchange, then an
ordinary ratchet message) and the plugin, registered in the SDK's `E2EEManager`, decrypts them
through the manager's normal receive entry point. PEP itself is still the in-memory mock in both
directions; a live XMPP server is not part of this harness.

The dual-backend protocol matrix uses the same pinned reference environment:

```bash
VITEST_INTEROP=1 OMEMO_INTEROP_PYTHON=/path/to/venv/bin/python \
  npm run test:run --workspace=@fluux/omemo-plugin -- src/interop/dualInterop.test.ts
```

This test exercises a Python peer with both backends registered and a peer with
only the legacy backend registered. It checks which XML envelope the plugin
sends and checks the recovered body in both directions. Its PEP is in-memory;
it is not a substitute for native desktop proof against ejabberd.

## Dependency pin

- **`OMEMO>=2,<3`** — PyPI package name of `python-omemo`; the crypto round-trip was validated
  against **2.1.0** (the current 2.x major). `==1.*` is wrong and pulls an incompatible API.
- **`twomemo[xml]`** — the `urn:xmpp:omemo:2` backend, with the `[xml]` extra (pulls `xmlschema`)
  for the `twomemo.etree` XEP-0384 (de)serializers the driver bridges our JSON through.

These two dependencies are MIT. The separate legacy test peer uses `oldmemo[xml]`, as noted above.

## Optional OMEMO 2 Docker runner

```bash
# 1. start the reference peer container (installs OMEMO + twomemo[xml])
cd packages/omemo/src/interop
rm -f shared/peer_storage.json   # gen-bundle wants a fresh identity
docker compose up -d

# 2. run only the tagged interop test
cd -
VITEST_INTEROP=1 npx vitest run packages/omemo/src/interop/interop.test.ts

# 3. tear down
cd packages/omemo/src/interop && docker compose down
```

Expected on a green run: the reference establishes a session from our bundle, decrypts our
message, and the recovered envelope's `body` field is `interop hello`. A failure means a wire
constant diverges from the reference — fix it in the owning task (see suspects above) and re-run.

## File contract

- **`bundle.json`** (peer → us): `{ deviceId, ik, spkId, spk, spkSig, preKeys: [{ id, key }] }`,
  all byte fields base64. Maps to our `Bundle` in `processBundle`.
- **`msg.json`** (us → peer): `{ sid, payload | null, keys: [{ rid, kex, data }] }`, `payload`
  and each `data` base64. `data` is the byte-serialized `OMEMOKeyExchange` (when `kex`) or
  `OMEMOAuthenticatedMessage`. Mirrors our `OmemoMessage`.
- **`plaintext.b64`** (peer → us): base64 of the raw recovered payload bytes (our opaque content).
- **`msg_from_peer.json`** (peer → us): same shape as `msg.json`, for the reverse direction.

## Peer script integration points

`peer/omemo_peer.py` is written against the documented `python-omemo` 1.x public API
(`SessionManager` + `twomemo` + `twomemo.etree`). Because the harness could not be executed here,
two spots are marked as integration points whose exact behaviour depends on the installed
version and can only be confirmed on a real run:

1. Which network callbacks `SessionManager.decrypt()` invokes for the **sender** during a
   first-contact key exchange (device-list vs bundle download). The stubs advertise the sender
   device and raise on bundle download, which suffices when the sender IK travels inside the
   `OMEMOKeyExchange`; a stricter build may want alice's bundle cross-checked.
2. Registering **our** bundle with the manager for the reverse (`encrypt`) direction.

Both are commented in the script with the exact expected wiring.
