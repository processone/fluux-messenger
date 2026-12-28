# Loopback OMEMO live tests

The default test run stays offline. These opt-in tests require Node (see the root `package.json`), fresh SDK and OMEMO builds, and a disposable ejabberd instance with the provided [`ejabberd.live.yml`](ejabberd.live.yml). Never use a real account or server. The server needs the `localhost` XMPP domain, an HTTP WebSocket listener on `127.0.0.1`, PEP, Carbons, Ping, and initial presence. The config also enables MAM for follow-on lifecycle tests.

## Start a clean server and run

The native launcher below uses unpacked ejabberd 26.09 and Elixir 1.20.5, OTP 29.1.3, OpenSSL 4 and libyaml on arm64 macOS. It does not install or start a system service. Use an existing OTP and libraries; `EJABBERD_LIVE_OTP` overrides the default `$HOME/.local/otp/29.1.3`. For another host, start a disposable ejabberd node with the same config and empty database, register `alice bob carol dave sender modern legacy dual mixed` on `localhost` (fixture password pattern `pw-<name>-1`), and set reciprocal `both` roster subscriptions between `sender` and each messaging contact. The native launcher does this registration itself and also creates the lifecycle pairs described below.

From the repository root, build the packages and stage the verified native bottles in scratch storage:

```bash
npm run build:sdk
npm run build -w @fluux/omemo
npm run build -w @fluux/omemo-plugin

LAB=$(mktemp -d "${TMPDIR:-/tmp}/fluux-omemo-live.XXXXXXXX")
printf 'LAB=%s\n' "$LAB"
mkdir "$LAB/bottles"
fetch_bottle() {
  name=$1 digest=$2
  curl -fsSL --proto '=https' --proto-redir '=https' -H 'Authorization: Bearer QQ==' \
    "https://ghcr.io/v2/homebrew/core/$name/blobs/sha256:$digest" -o "$LAB/$name.tgz" &&
  printf '%s  %s\n' "$digest" "$LAB/$name.tgz" | shasum -a 256 -c - &&
  tar -xzf "$LAB/$name.tgz" -C "$LAB/bottles" && rm "$LAB/$name.tgz"
}
fetch_bottle ejabberd b87da71b6087fc4d6e0f14529d5e2ace6e084bce4b2034eb53f9768055feaea0
fetch_bottle elixir a1e59d4ce68758273299a6d1a4540e344578b18e5888b0624c2a5ce95d2a7326
```

In a second terminal at the repository root, set `LAB` to the absolute directory printed above. Start the server there; check readiness and run the suite from the first terminal.

```bash
# Replace this value with the printed LAB directory.
LAB=/absolute/path/to/fluux-omemo-live.XXXXXXXX
bash packages/omemo-plugin/src/live/ejabberd-native.sh run "$LAB/run-1" 45281 "$LAB/bottles"
```

Once `$LAB/run-1/ready` exists, confirm the listed PID has only the `127.0.0.1:45281` listener, then run:

```bash
lsof -nP -a -p "$(cat "$LAB/run-1/ready")" -iTCP -sTCP:LISTEN
OMEMO_LIVE_WS=ws://127.0.0.1:45281/ws OMEMO_LIVE_STATE="$LAB/run-1" \
  OMEMO_LIVE_EVIDENCE="$LAB/run-1/observations" \
  npm run test:run -w @fluux/omemo-plugin -- src/live
bash packages/omemo-plugin/src/live/ejabberd-native.sh stop "$LAB/run-1"
```

Wait for the launcher to exit and verify `lsof -nP -iTCP:45281 -sTCP:LISTEN` finds no listener. Repeat with `run-2` for a second clean-state run. After the checks below, keep only sanitized results and remove the disposable directory with `rm -rf -- "$LAB"`. `omemo-messaging-observations.json` records routing formats, counts, and expected rejection codes, not bodies, attachment fields, credentials, device IDs or raw stanzas. The older device-list suite writes fixture PEP samples to its separate observations file; leave those in scratch storage.

## What the messaging fixture proves

| Contact’s advertised devices | Contact text and file envelopes | Sender’s legacy sibling | Attachment metadata |
| --- | --- | --- | --- |
| Modern only | OMEMO 2 | One protected sent carbon per message | Original metadata on OMEMO 2 |
| Legacy only | Legacy | One protected sent carbon per message | URI only |
| Dual capable | OMEMO 2 | One protected sent carbon per message | Original metadata on OMEMO 2 |
| Mixed | OMEMO 2 and legacy in one stanza | One protected sent carbon per message | Original metadata on OMEMO 2, URI only on legacy |

Every device uses a separate SDK worker with its own in-memory installation. The public plugin publishes genuine keys through PEP. All devices run Fluux’s code. For a legacy-only installation the fixture omits the OMEMO 2 list publication during registration and checks both lists on the server. Publishing both and immediately removing the modern entry would let a watching sender observe a downgrade. For a modern-only installation the fixture removes its legacy entry. The tests compare the envelope recipients against the participating installations and count both server copies and SDK delivery events. A subsequent protected message bounds observations and confirms text still works after the attachment attempt. Captioned files use one stanza for modern contacts and two for legacy or mixed contacts. The fixture checks the recovered URL, key and IV on each device without uploading or downloading files.

[`messagingFixture.ts`](messagingFixture.ts) owns peer startup, message observation and cleanup. `connect(user, resource, formats)` starts a new installation. `send`, `wait` and `observe` operate over the live SDK connection. The delivery matrix uses ephemeral installations. A lifecycle peer can instead reopen the same private scratch directory after its worker exits.

## What the lifecycle fixture proves

[`lifecycle.live.test.ts`](lifecycle.live.test.ts) runs each scenario once for OMEMO 2 and once for legacy OMEMO. Each combination uses a separate account pair. On a non-native server, register `<case><format>a` and `<case><format>b` on `localhost`, using the fixture password pattern above, and set reciprocal `both` roster subscriptions. The case prefixes are `offline`, `archive`, `restart`, `trust`, `withdraw`, `unlock`, and `list`; the format letters are `m` and `l`. Enable MAM with `default: always` and leave offline stanza spooling off so that offline delivery is observed through the archive, not mistaken for live catch-up. Start with a new server database for every suite run.

| Scenario | Observable behavior |
| --- | --- |
| Keychain unlock | Keep both workers online. Reject store reads with the native unavailable code while four concurrent desktop texts wait. Restore reads alone and check zero writes during lock, ordered encrypted IDs, single decryptions and the next live text. |
| Offline catch-up | After logout, two protected messages are fetched through MAM in send order; the next live message is present once. |
| Archive first | Query MAM before the next live message. Confirm the earlier entry arrives again over MAM and the active timeline keeps its order and counts across replay. |
| Persistent restart | A new worker preserves the local identity, a verified fingerprint and the session needed for a previously unread archive message. A separate local erase resets that installation, not its sibling. |
| Trust lifecycle | A new key and a changed key under the same device number wait for a decision. Refusal survives departure and return. A verified sibling keeps receiving; without it the blocked send never reaches the transport. |
| Withdrawal and re-enable | The selected installation's entries and bundles are withdrawn from both PEP formats while the sibling keeps both. After deliberate dual publication, removing OMEMO 2 must block delivery until each affected fingerprint receives explicit downgrade approval. Advertising OMEMO 2 again resets that approval. Re-enabling retains identity and trust. The fixture defers automatic MAM for that peer so an explicit query proves it can still decrypt a previously unread entry. |
| List recovery | One selected list IQ fails at the SDK transport boundary. The saved verification remains, the next send after restoring the real PEP read stays protected, and the transport sees no retry of the blocked send through recovery. |

A restart terminates the previous Node worker and starts another with fresh SDK stores. Only the test OMEMO store persists; previously read messages are not rehydrated from a desktop message cache. Explicit erasure is a separate fixture operation after logout, not a check of the desktop confirmation dialog or the OS key store. Put `OMEMO_LIVE_STATE` in a disposable directory (it defaults to Node's temporary directory). The fixture removes each private installation after the scenario. Keep neither that state nor the MAM server database as evidence.

`omemo-lifecycle-observations.json` records per-protocol outcomes, counts and ordinal positions. It does not record IDs, fingerprints, message bodies, credentials or stanzas. Run these cases separately from any desktop or reference-client matrix: the workers all run Fluux's SDK and plugin, and the list failure is injected locally rather than a claim about a particular server's error response.

## Independent implementations

### Signed-prekey rotation

[`rotation.live.test.ts`](rotation.live.test.ts) shares the lifecycle messaging
fixture and advances a test clock without changing the host clock. For a
non-native server, register `rotationtarget` paired with `rotationstable`,
`rotationdelayed`, `rotationexpired`, `rotationarchive`, `rotationfresh`, and
`rotationlegacy`; also register the pairs `publishreceiver` / `publishsender`,
`retryreceiver` / `retryobserver` and `legacyreceiver` / `legacyobserver`. Give each pair reciprocal `both` roster
subscriptions and use the same fixture password pattern.

The suite injects a rejection before forwarding an IQ and simulates a dropped
acknowledgement after ejabberd commits another IQ. An independent peer reads the
same item. The suite also checks retry without traffic after a rejected restart
publication, refill during a pending acknowledgement, an interrupted loopback
connection with the same SDK manager, and a worker restart with the same profile.
While the acknowledgement is held, the first message must decrypt once and the
local pool must replace exactly one consumed key. After release the independent
peer must see the exact replenished pool under the same signed key.

Three independent old-key starts cover live delivery, MAM and expiry. A MAM
read just before expiry must leave the session and prekeys unchanged. A delayed
live message consumes its own one-time key. At expiry a different old start
must arrive encrypted and remain unreadable, with no change to the published
bundle, local keys, session writes or trust, and no response. The test
compares the legacy `current` item's signed public key before and after rotation. It records
sanitized IDs and outcomes in `omemo-rotation-observations.json` when
`OMEMO_LIVE_EVIDENCE` is set. It uses the SDK and plugin against real PEP and MAM
with disposable file storage. The separate legacy pair exercises rejected
and unacknowledged writes, restart recovery of the same key and a second
rotation with an established session. Native keychain storage is outside
this suite.

The [desktop interoperability report](../../../../docs/OMEMO_INTEROP.md#live-compatibility-results) records earlier real-server exchanges with Python reference peers, Gajim and Dino. Those are versioned external-client observations, not results from these simulated capability profiles.

Run the [pinned Python checks](../../../omemo/src/interop/README.md) separately, with Python 3.11+ and `OMEMO`, `twomemo[xml]` and `oldmemo[xml]` pinned to 2.1.0:

Set `PYTHON` to an available Python 3.11 or newer if `python3` on your PATH is older.

```bash
PYTHON=${PYTHON:-python3}
"$PYTHON" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else "Python 3.11 or newer is required")' &&
  "$PYTHON" -m venv "$LAB/python-ref"
REF_PYTHON="$LAB/python-ref/bin/python"
"$REF_PYTHON" -m pip install 'OMEMO==2.1.0' 'twomemo[xml]==2.1.0' 'oldmemo[xml]==2.1.0'
OMEMO_INTEROP_PYTHON="$REF_PYTHON" packages/omemo/src/interop/venv/run.sh
VITEST_INTEROP=1 OMEMO_INTEROP_PYTHON="$REF_PYTHON" \
  npm run test:run -w @fluux/omemo-plugin -- src/interop/dualInterop.test.ts
```

These verify functional interoperability, not transport over ejabberd, native app behavior, or independent security assurance.

## Conversations Android exchange

Run this separately from the other live suites. On arm64 macOS, build the
three packages and stage the two bottles as above. Leave ports 45281, 45282, 45283,
5580 and 5581 free. Use Python 3.11+, ADB on PATH and the Android SDK emulator
with the Google APIs Android 14 ARM64 image installed. UI selectors expect
the default English locale. No existing AVD or running server is required.

```bash
export ANDROID_HOME="$HOME/Library/Android/sdk"
# For Homebrew Erlang 29.0.5 instead of the default OTP 29.1.3
export EJABBERD_LIVE_OTP=/opt/homebrew/opt/erlang@29/lib/erlang
curl -fLSs https://f-droid.org/repo/eu.siacs.conversations_4218804.apk -o "$LAB/conversations.apk"
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles"
```

The driver checks the F-Droid 2.21.5+free APK digest, creates a temporary
AVD and ejabberd database, then forwards Android localhost:5222 to the
loopback-only STARTTLS listener on port 45282. It compares the certificate
fingerprint shown by Conversations with the generated certificate before
accepting it inside that profile. Both processes stop and their temporary
state is removed when the command exits normally or a test fails.

The test uses the real Conversations UI and a dual-protocol Fluux SDK worker.
It checks the incoming message bubble and OMEMO indicator on Android, types
a distinct reply and checks its decrypted SDK event. It then terminates the
Fluux worker, force-stops Conversations and relaunches the Android app with its existing
data. The driver checks that the process ID changed and the chat is still
listed. A fresh worker reopens the same disposable file-backed installation
and repeats the exchange with new message bodies.

The test checks both device IDs and fingerprints across the restart. Each
of the four stanzas must use legacy OMEMO, address the expected device and
omit the cleartext test body. Only the initial Fluux message may carry a
prekey exchange, and the test requires it on that first message. This
exercises SDK session persistence with test storage. The native desktop
keystore and Android OS reboot are outside this test.

### Offline delivery in both directions

The same run then takes each client offline in turn. Only the Conversations
fixture shortens the stream resumption window to one second. Offline spooling
is disabled. The [ejabberd observer](conversations-mam.erl) records the
recipient and encrypted message ID when no resource is connected and when
a MAM result is sent. The test matches those IDs before accepting delivery.
The temporary observation file is deleted with the server state.

1. Force-stop Conversations and send from Fluux. Relaunch the app and check
   that automatic MAM catch-up displays the exact text once.
2. Terminate the Fluux worker and send from Conversations. Reopen the same
   installation with automatic MAM disabled. Explicitly query the archive
   twice. Both queries must return the message on the wire. The first must
   decrypt it, and each must leave one readable copy in the timeline.
   No live SDK delivery of this offline message is allowed.
3. Exchange fresh live messages in both directions without a new prekey
   exchange. Check the original offline text again in the Android chat
   and Fluux timeline, and compare the device IDs and fingerprints.

Exactly-once checks count visible Android text and readable SDK messages.
They do not measure internal decryption calls or inspect the Android database.

### Legacy signed-prekey rotation

Run this scenario separately with the same prerequisites and pinned APK.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --legacy-rotation
```

Conversations initiates one chat with four legacy-only Fluux installations.
The disposable server holds the first payload in memory before routing it.
The test reads each device's signed and one-time prekey IDs from that message
and compares them with the published bundles.

- One device establishes a session before rotation and continues after expiry.
- One publishes the replacement before Conversations starts the session.
- Two rotate while the message is held and reopen their original profiles.
  One retains the key until one millisecond before expiry. The other reaches
  expiry and must expose no plaintext, consume no prekey and write no session.

The 28-day overlap uses a simulated elapsed time from confirmed publication.
The workers opt in to the production plugin's legacy rotation and call
maintenance with a controlled clock. The devices publish IDs 1, 2 and 3.
Only receipt of the actual publish acknowledgement starts each overlap.
The host and Android clocks stay unchanged. No desktop build flag is needed.

#### Python Oldmemo, Gajim and Dino

Use the same arm64 macOS build, bottles and OTP as above. Run each peer
separately with ports 45281–45283 free. The APK and Android SDK are only
needed for Conversations. For Oldmemo, create a Python 3.14 environment.

```bash
python3.14 -m venv "$LAB/rotation-python"
export OMEMO_INTEROP_PYTHON="$LAB/rotation-python/bin/python"
"$OMEMO_INTEROP_PYTHON" -m pip install 'OMEMO==2.1.0' 'twomemo[xml]==2.1.0' 'oldmemo[xml]==2.1.0' 'slixmpp==1.18.0'
bash packages/omemo-plugin/src/live/legacy-peers.sh "$LAB/bottles" oldmemo
```

For the Linux clients, create a new dedicated Lima VM named
`fluux-rotation`. The driver uses its SSH config, an isolated D-Bus session,
Xvfb and fresh profiles. It forwards guest loopback port 5222 to the
disposable server and supplies its public certificate per process.

```bash
limactl start -y --name=fluux-rotation --plain --cpus=3 --memory=4 --disk=20 template:ubuntu-26.04
ssh -F "$HOME/.lima/fluux-rotation/ssh.config" lima-fluux-rotation \
  'sudo apt-get update && sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gajim=2.4.3-1 dino-im=0.5.1-1build2 xvfb xauth xdotool dbus-x11 fonts-dejavu-core python3-gi bubblewrap gstreamer1.0-plugins-base gstreamer1.0-plugins-good'
bash packages/omemo-plugin/src/live/legacy-peers.sh "$LAB/bottles" gajim
bash packages/omemo-plugin/src/live/legacy-peers.sh "$LAB/bottles" dino
limactl stop fluux-rotation
limactl delete fluux-rotation
```

Oldmemo uses Slixmpp for STARTTLS, real PEP discovery and stanza delivery.
Gajim runs its GTK application and sends through the client API. Gajim
immediately sends key transport when it discovers each bundle. Only in
this case, the server simulates loss of those initial payload-free controls
so the first text carries a real prekey exchange. Dino creates its profile
schema, then the driver seeds the account and encrypted chat preference
and types into the chat with xdotool. The driver checks the decrypted text
and encryption markers in both Linux clients' local message databases.
It never seeds sessions or modifies their OMEMO databases.

### Encrypted attachments

Run the attachment scenario separately using the same build, APK and bottles.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --attachments
```

The driver uses a fresh profile and server for each run. Android forwards
localhost:45283 to ejabberd's loopback HTTPS upload service. The test process
trusts the temporary server certificate via `NODE_EXTRA_CA_CERTS`. SDK file
requests accept only the fixture's HTTPS upload path and reject redirects.
The service stores up to 1 MiB per file under the disposable server home.

The test sends one file per direction with the recipient online, then repeats
with each recipient offline. It checks both the file and caption stanza IDs
against the MAM results for the offline cases.

- Fluux encrypts random binary data with the SDK, requests an XEP-0363 slot,
  uploads the ciphertext and sends a captioned file. Conversations must
  display the caption after the file. The driver uses **Save** and compares
  the saved file's SHA-256 digest with the original.
- Conversations selects a generated text document through Android's file
  picker. Its attachment preview has no caption field, so the driver sends
  the caption as the next encrypted message. Fluux must receive both in
  order, fetch the ciphertext and decrypt the exact original bytes.

The Fluux side uses the SDK and Node HTTP client. This test does not cover
desktop UI, image transcoding or thumbnail generation.

### Multi-device interoperability

Use the same APK, SDK builds and server bottles as the text scenario.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --multi-device
```

The sender is a Fluux SDK worker. The contact starts with Conversations
alone, then connects a separate Fluux SDK worker to the same account.
Both Fluux installations advertise both OMEMO versions. The sender records
trust decisions through the plugin API using the fixture fingerprints.
This exercises stored decisions, not manual fingerprint comparison.

- After the sender verifies the phone, the new desktop key waits for a decision.
  The phone continues to receive and reply to protected messages.
- Once verified, the desktop receives OMEMO 2 and the phone receives legacy
  OMEMO in one stanza. The test checks the exact recipient lists, the
  decrypted SDK event and the visible Android text. The contact also replies
  from Fluux. The sender receives the OMEMO 2 message while Conversations
  displays its synchronized legacy copy.
- The contact withdraws its desktop identity while keeping XMPP connected.
  The test reads both PEP lists and bundles, checks that the key is inactive
  and verifies that the desktop cannot read the next message.
- The sender restarts from its existing storage. The contact republishes
  the same desktop identity. The test repeats this cycle for a verified
  fingerprint and a refused one. Only the verified device resumes delivery.

This scenario changes the contact's Fluux device. The Conversations
installation stays active throughout the device changes.

### Reconnect after missed device changes

Use the multi-device setup and a fresh plugin build.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --reconnect
```

The sender verifies both the Android phone and the contact's Fluux device
and sends to both. The test breaks the sender's loopback WebSocket and
holds reconnect traffic while the contact withdraws the Fluux device.
It checks both published lists before letting the same SDK manager reconnect.
The fixture suppresses any replayed contact list events at the plugin boundary.

The first send starts before any manual trust refresh. The fixture withholds
the legacy list reply and checks that no message body or ciphertext leaves
the sender. After release, only the phone receives a key. The withdrawn
fingerprint remains verified and inactive. The sender then refuses it and
repeats the outage while the contact republishes it. This time the fixture
holds the OMEMO 2 reply. The returning fingerprint stays refused, the phone
can reply, and the other installation cannot read the message.

The worker uses the desktop's plugin pause and resume calls. The lifecycle
tests also hold a pre-disconnect reply across reconnect and check that no
encryption starts before the fresh reads finish, for both peer and own devices.

### Partial synchronization failures

Use the reconnect setup with the current plugin build.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --partial-sync
```

The sender starts a single send after each reconnect. The worker simulates
two service-unavailable errors at the SDK transport boundary for the legacy
list during withdrawal and the OMEMO 2 list during republication. It counts
three requests for each list and holds the last real reply from ejabberd.
No message body or encrypted payload may leave Fluux before release.

After release, the original send must deliver exactly one protected message
to Conversations. The desktop device stays excluded, first as withdrawn and
then as refused. Conversations replies using the surviving session.

The plugin tests also exercise failures on the sender’s own lists, alternating
failures, retry exhaustion, access denial and a disconnect during backoff.

### Concurrent sends during recovery

Use the partial synchronization setup and rebuild the plugin before running.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --concurrent
```

The sender starts eight SDK sends together after each of two reconnects.
The transport fixture fails the first two requests for the legacy list on
withdrawal and the OMEMO 2 list on republication. Each burst must issue
three requests per list in total. The worker holds the last successful reply
and checks that no message body or encrypted payload leaves early.

The test compares IDs in submission order with the SDK's outgoing stanza
observer and ejabberd's online delivery log. Each message must have a unique
ID and only the verified phone as recipient. The Android driver reads the
numbered messages in display order, including messages that Conversations
combines into one bubble. It expects each number exactly once.

The plugin tests also submit 32 messages in three waves across the retry
delays for a contact or own-account outage. They decrypt in handoff order,
check list and bundle request counts, and exercise refusal during a stalled
send. A separate 16-message failure case checks that a different contact
can still receive a message and that the failed sends never replay.

### Automatic recovery after keychain unlock

Use the Android exchange setup above and a fresh disposable server.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --keychain-unlock
```

The Fluux SDK worker uses a dedicated OMEMO store like the desktop client.
After a bidirectional exchange, the fixture rejects reads with the native
keychain unavailable code and submits eight texts. It checks for repeated
blocked reads and no outgoing messages before restoring access. The original
send calls must complete on the same connection. The test compares submission
order, outgoing IDs, ejabberd delivery IDs and the numbered texts displayed
by Conversations. A further bidirectional exchange bounds the duplicate check.
The host keychain is untouched.

### Connection loss during an encrypted burst

Use the same setup as the concurrent recovery test. Run the scenarios separately.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --burst-loss
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --burst-expiry
```

Fluux submits eight numbered messages together. The loopback proxy withholds
acknowledgements from the first message onward. Once ejabberd records the
first three IDs, the proxy stops forwarding writes. The SDK writes the last
five messages to its socket before the fixture resets the connection.

* `--burst-loss` gives the stream 60 seconds to resume. XEP-0198 must recover
  only the missing five messages. The server must record all eight original
  IDs once in order and Conversations must display the same sequence.
* `--burst-expiry` holds reconnection past the one-second timeout. Fluux must
  start a fresh session and emit `chat:message-unconfirmed` for all eight IDs.
  The sender cannot tell which writes reached the server. Only the first
  three messages should appear in the delivery log and on Android.

Both runs check a new encrypted reply from Conversations and a follow-up
from Fluux, then check the delivery log again for late duplicates.

### MAM reconciliation after stream expiry

Rebuild the SDK with `npm run build:sdk` and use the same local setup.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --burst-mam
```

This repeats the expired-stream case with explicit recovery. The worker passes
the unconfirmed IDs and original text to `client.messages.reconcileEncryptedBurst`
in submission order. Only the test controller knows where the connection broke.
The SDK reads the latest account archive pages back to the first pending ID,
matches outgoing messages for the intended peer and retries the missing suffix
sequentially with the original IDs and encryption required.

The controller compares ejabberd's MAM results with the three accepted IDs,
checks the five retries on the wire and repeats reconciliation. The second
query must find all eight IDs and cause zero writes. The online delivery log
and Android conversation must each contain the full sequence exactly once.

Use this opt-in operation only with a server known to archive all outbound
messages synchronously and preserve their identifiers. Keep new sends paused
during recovery. MAM records server acceptance, not a read receipt. An
unavailable archive, unstable page, missing first ID or gap inside the batch
leaves delivery uncertain. The normal reconnect path does not opt users in.

### Missing and changed keys during encrypted outbox recovery

Use the same ejabberd and Conversations setup as `--burst-mam`.

```sh
npm run build:sdk
npm run build -w @fluux/omemo
npm run build -w @fluux/omemo-plugin
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --burst-keys
```

The Fluux SDK sender uses opportunistic encryption and persists eight texts.
Conversations receives the first three before the stream expires. After the
driver checks their order on Android, it stops Conversations and connects a
legacy-only Fluux peer on the same account with the same device ID and a
different key. This gives the test an independent receiver that can report
which ciphertexts it decrypted.

Each recovery reads the original outbox and checks MAM before retrying.
The sender must emit no content while the replacement awaits approval,
after explicit refusal, or after approval while its bundle is retracted.
The old session cannot stand in for the missing new key. The test reopens
the sender between decisions and checks both fingerprints' trust records.
Restoring the bundle must deliver only the five outstanding IDs, encrypted
and in order. A final cold reconciliation must send nothing.

### Seeded disconnect and crash stress test

Build the three packages and prepare the native bottles as described at
the top of this file. The runner starts and stops its own loopback
ejabberd on port 45381 for each seed. Use `--port` to change it.

```sh
python3 packages/omemo-plugin/src/live/recovery_stress.py "$LAB/bottles" --runs 16
# Replay one schedule from the output
python3 packages/omemo-plugin/src/live/recovery_stress.py "$LAB/bottles" --seed 1734 --runs 1
```

By default the runner chooses a random starting seed and runs eight
consecutive seeds. Even seeds use OMEMO 2 and odd seeds use legacy OMEMO.
Each seed reproduces the failure boundaries. Device keys, stanza IDs,
message bodies and network timing remain independent. The runner stops
at the first failure and removes the disposable database and profiles.

Each run uses three Fluux SDK workers, a file-backed sender outbox and
standard ejabberd MAM and PEP. The sender verifies one receiving device,
refuses another and keeps opportunistic encryption enabled. The harness
interrupts an 8–24 message burst after a prefix reaches the recipient.
After stream expiry it can kill the sender during the MAM read. It also
terminates the sender worker and cuts the transport at two distinct
retry boundaries in seeded order. One recovery attempt must send no
content when the harness makes a device list unavailable.

Every restart reopens the sender's installation. Recovery must read the
outbox and rediscover the delivered prefix itself. Checks cover persisted
trust, rejected stale writes, encrypted recipients, archive order, raw
delivery order, decrypted events, the chat timeline and claim cleanup.
A final reconciliation must perform zero retries. The live harness tests
SDK workers. Use the signed desktop lab for native Keychain and UI checks.

### Concurrent recovery from two Fluux devices

Rebuild the SDK with `npm run build:sdk` and use the same local setup.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --dual-recovery
```

The desktop and tablet are independent Fluux SDK workers signed into the
same disposable account, with separate XMPP resources and OMEMO stores.
After stream expiry the fixture supplies overlapping copies of the original
ordered outbox. Both start at the same message ID. The desktop initially
knows the first five messages and the tablet knows all eight. MAM cannot
supply text that never reached the server. This scenario does not synchronize
outboxes or drive the desktop's individual Retry buttons.

The test holds each worker's MAM response until the other worker encounters
a real conflict creating the same private PEP node. The desktop sees three
archived messages and recovers 4–5. The tablet must then read five and
recover only 6–8. While the tablet holds its claim the desktop requests
recovery again with all eight IDs. Both workers subsequently find all eight
and send nothing. The test checks each worker's outgoing IDs, ejabberd's
delivery order, the decrypted Android sequence and a fresh two-way exchange.

The explicit SDK operation requires synchronous outgoing archiving and
exclusive XEP-0060 node creation on the account's PEP service. The temporary
node is named using a digest of the first message ID and contains no items.
A contender waits for a bounded time and reads MAM only after it acquires
the claim. An unsupported operation or persistent conflict stops recovery.
If the owner crashes before deletion, that batch may remain blocked. Fluux
never takes over an existing claim based on elapsed time alone.

### Recovery after an owner crash

Rebuild the SDK and plugin, then run with the disposable Android setup above.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --owner-crash
```

The tablet acquires the claim, finds messages 1–3 in MAM, retries 4–5
and pauses before writing 6. The desktop must encounter a real claim
conflict before the harness terminates the tablet worker without logout.
After ejabberd expires the tablet stream, the desktop must acquire the
claim, find five archived IDs and retry only 6–8. The restarted tablet
and desktop must both find eight and send nothing. The test verifies
the exact outgoing MAM ID sequence, decrypted recipient messages and
a fresh encrypted exchange. Neither crash scenario installs an ejabberd
hook, including the delivery observer used by other scenarios.

The harness explicitly sets `authoritativeResourceDiscovery: true` on
`reconcileEncryptedBurst`. A private PEP node title carries a fresh nonce
and a salted digest of the bound full JID. On conflict, Fluux queries the
account's bare JID using XEP-0030. While the owner is listed, including
during XEP-0198 resumption, the contender waits. After the owner disappears,
contenders compete to create the same successor node for that generation.
The winner verifies the chain of titles and absent owners again before
reading MAM. The SDK checks the original stream immediately before each
retry and releases the root first after the writes.

Keep this option off unless the server supplies complete, current resource
and private node listings, keeps resumable resources listed, and commits
all PEP and outgoing archive writes before removing the resource. XEP-0030
alone gives no completeness guarantee. An undetectably filtered listing
or a lagging archive could cause duplicate sends. A reused resource can
block takeover. Missing ownership data, explicit pagination, or a busy
claim beyond the bounded retry window stops recovery. Retry later with the
same ordered outbox. The lab uses a one-second resumption window. The
client never treats elapsed time alone as proof that the owner has gone.

To exercise the same interruption with a third Fluux worker as the
recipient, use a fresh server in one terminal and wait for its `ready`
file. Use the same `LAB` directory and Erlang setup in both terminals.

```sh
export OMEMO_LIVE_CLAIMS=1
bash packages/omemo-plugin/src/live/ejabberd-native.sh run "$LAB/claims" 45381 "$LAB/bottles"
```

```sh
export OMEMO_LIVE_CLAIMS=1 OMEMO_LIVE_WS=ws://127.0.0.1:45381/ws OMEMO_LIVE_STATE="$LAB/claims"
npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts
bash packages/omemo-plugin/src/live/ejabberd-native.sh stop "$LAB/claims"
```

For a crash before the first retry, repeat with a fresh state directory
and set `OMEMO_CRASH_BEFORE_RETRY=1` for the test command. The tablet
stops on the MAM reply and the desktop must retry messages 4–8.

### Original owner reconnects during takeover

Use the [owner crash setup](#recovery-after-an-owner-crash) with a fresh
disposable server. For Android Conversations run

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --owner-reconnect
```

For a Fluux recipient, start the same stock server with
`OMEMO_LIVE_CLAIMS=1` and use the same WebSocket and state variables as
above. Run the test with

```sh
OMEMO_OWNER_RECONNECT=1 npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts
```

Both variants keep the tablet worker and encryption manager alive. The
tablet recovers messages 4–5 and pauses just before writing 6. The test
cuts its socket and holds reconnect traffic until the desktop acquires
the successor claim, sends 6 and pauses on 7. The tablet then reconnects
on a fresh stream. Releasing its pending write must abort the old recovery
without sending a message or attempting to delete a claim.

A new tablet recovery request must encounter a conflict while the desktop
is paused. After the desktop finishes 7–8, both devices must find all
eight IDs in MAM and send nothing more from the batch. The recipient
must show the original order exactly once and exchange fresh encrypted
messages. The same authoritative discovery and synchronous archive
requirements apply.

### Competing takeovers after an owner crash

Use the [owner crash setup](#recovery-after-an-owner-crash) on a fresh
stock server. For Android Conversations run

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --competing-takeover
```

For a Fluux recipient, keep the same `OMEMO_LIVE_CLAIMS=1`, WebSocket
and state settings from the owner crash setup and run

```sh
OMEMO_COMPETING_TAKEOVER=1 npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts
```

Three independent sender installations share the same ordered outbox.
The tablet recovers 4–5 and pauses before 6. Both desktop and laptop
must encounter the live claim before the test terminates the tablet.
After stream expiry the harness holds both successor requests until
they target the same node, then releases them together. The server
chooses the winner. The test holds its MAM result until the other
device receives a conflict and returns to the root claim.

Only the winner may send 6–8. The losing device resumes its root request
after the winner finishes and must find all eight original IDs archived
without sending anything. The restarted tablet must reach the same result.
The test checks archive order, recipient delivery and fresh two-way
encrypted messaging under the same discovery and archive assumptions.

### Cascading recovery crashes

Use the [competing takeover setup](#competing-takeovers-after-an-owner-crash)
with a fresh server. For Android Conversations run

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --cascading-crash
```

For a Fluux recipient, keep the same `OMEMO_LIVE_CLAIMS=1`, WebSocket
and state settings and run

```sh
OMEMO_CASCADING_CRASH=1 npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts
```

After the tablet crashes, the first winner sends 6 and pauses before 7.
Once the recipient shows exactly 1–6, the test terminates that worker too.
The losing contender continues its original request. It must win a new
successor claim, find 1–6 in MAM, send only 7–8 and release all three
claims. Both crashed installations restart with their original identities
and must find the complete batch with no retries. The same recipient,
archive order and two-way messaging checks apply.

The SDK allows up to 12 waits for live owners and separately limits
traversal to 12 retired ancestors across all polls. Exhaustion stops
recovery. Each takeover still requires authoritative discovery and
synchronous archive writes.

### Delayed reconnections after cascading takeovers

Use the [competing takeover setup](#competing-takeovers-after-an-owner-crash)
with a fresh stock server. For Android Conversations run

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --cascading-reconnect
```

For a Fluux recipient, keep `OMEMO_LIVE_CLAIMS=1` and the same WebSocket
and state settings and run

```sh
OMEMO_CASCADING_RECONNECT=1 npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts
```

The [crash scenario](#cascading-recovery-crashes) tests process death.
This variant cuts the two owners' sockets and blocks reconnect traffic
until both streams expire. Their workers retain the encryption managers
and pending writes for 6 and 7. The final owner must recover 7 and pause
before 8. Once the recipient shows exactly 1–7, both former owners
reconnect on fresh streams before the harness releases either pending
write. Both old requests must fail with a stream change, send nothing
and leave all claims intact.

Both former owners then explicitly request recovery again. Each must
hit a new conflict while the final owner is paused. After 8 is sent,
both requests must find all eight IDs in MAM and retry nothing.
The test checks ordered delivery, archive IDs, claim cleanup and fresh
two-way encrypted messaging under the same server assumptions.

### Restarting ejabberd during recovery

Use the [owner crash setup](#recovery-after-an-owner-crash) with a fresh
state directory. For Android Conversations run

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --server-restart
```

For a Fluux recipient, set the restart flag in **both** terminals.
Start the disposable server in the first terminal.

```sh
export OMEMO_LIVE_CLAIMS=1 OMEMO_SERVER_RESTART=1
bash packages/omemo-plugin/src/live/ejabberd-native.sh run "$LAB/server-restart" 45381 "$LAB/bottles"
```

Wait for `$LAB/server-restart/ready`, then run in the second terminal.

```sh
export OMEMO_LIVE_CLAIMS=1 OMEMO_SERVER_RESTART=1
export OMEMO_LIVE_WS=ws://127.0.0.1:45381/ws OMEMO_LIVE_STATE="$LAB/server-restart"
npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts
bash packages/omemo-plugin/src/live/ejabberd-native.sh stop "$OMEMO_LIVE_STATE"
```

After the tablet sends 4–5 and pauses before 6, the desktop records the
claim node and title through account discovery and the MAM IDs for 1–5.
The test requests one graceful shutdown. The launcher waits for the Erlang
VM to exit and starts a new process using the same Mnesia spool, accounts,
configuration and certificates. It never repeats account or roster setup.

The desktop must reconnect on a fresh stream and observe the same claim
and five archive IDs before attempting takeover. The harness waits for
fresh recipient presence on that stream, allowing for Android reconnect
backoff. The desktop retries only 6–8. The tablet returns while 7 is paused and must abandon its old write,
wait for the desktop and find the completed batch. The test checks claim
cleanup, recipient order and counts, the outgoing archive and fresh
two-way encrypted messaging. This covers a clean restart on one node.
Power loss, database rollback and cluster failover are outside its scope.

### Abrupt ejabberd termination with a pending archive write

Use the [server restart setup](#restarting-ejabberd-during-recovery) with
a new directory. For Android Conversations run

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --server-crash
```

For a Fluux recipient, run the following in the server terminal.

```sh
export OMEMO_LIVE_CLAIMS=1 OMEMO_SERVER_CRASH=1
bash packages/omemo-plugin/src/live/ejabberd-native.sh run "$LAB/server-crash" 45381 "$LAB/bottles"
```

After `$LAB/server-crash/ready` appears, run in the test terminal.

```sh
export OMEMO_LIVE_CLAIMS=1 OMEMO_SERVER_CRASH=1
export OMEMO_LIVE_WS=ws://127.0.0.1:45381/ws OMEMO_LIVE_STATE="$LAB/server-crash"
npm run test:run -w @fluux/omemo-plugin -- src/live/conversations.live.test.ts
bash packages/omemo-plugin/src/live/ejabberd-native.sh stop "$OMEMO_LIVE_STATE"
```

The abrupt termination scenarios load `archive-delay.erl` into the first disposable VM.
The hook queues one outgoing MAM write in memory for three minutes while
normal delivery continues. It targets the exact ID of message 5 and leaves
the recipient's archive alone. The driver requires delivery of 1–5, a
pending write for 5 and only 1–4 in outgoing MAM before it requests an
abrupt VM halt. Before halting, the launcher syncs the disk-only DETS
archive table so that the test loses only the deliberately held write.
The sender copy of 5 has never reached that table. The launcher checks exit 137 and
starts ejabberd again from the same spool without the hook. The test
checks the original claim and all four durable MAM IDs. It never removes
an archived row or rolls the database back.

The Android run uses [XEP-0184 delivery receipts](https://xmpp.org/extensions/xep-0184.html).
Fluux enables `requestDeliveryReceipts` for the encrypted recovery retries.
Conversations acknowledges the stanza ID directly to the tablet. The
desktop independently sees the sent request and the incoming receipt via
[XEP-0280 carbons](https://xmpp.org/extensions/xep-0280.html). The test
waits for both observations before halting ejabberd. It sends no
confirmation text. The SDK-only run uses a receipt-capable test peer.

After restart the caller enables `recoverArchiveGap` for the affected
batch. Each installation locates the first missing ID by comparing the
ordered outbox with stable MAM results. It must have observed a matching
request and receipt for that peer and account. Neither device receives
the missing ID or a delivery flag from the driver. The desktop retries
only 6–8. The sender archive contains 1–4 and 6–8. The SDK reports
message 5 separately as confirmed.

This opt-in path assumes one lost archive write, an archived first
message, unique stanza IDs, trusted XMPP routing and synchronous storage
for the other writes. Receipts signal client delivery. They do not prove
decryption or reading. The test checks the actual decrypted chat separately.
The SDK keeps up to 1,024 requests per account with their peer, stanza ID
and confirmation status. A persistent E2EE backend (the OMEMO override
or shared default) retains that history across restarts. The SDK default
is in-memory. Eviction or missing evidence leaves a known gap unresolved.
Use the same recovery mode on every subsequent check of that batch.
A receiver may decline to send receipts.

### Delivery receipts across two Fluux restarts and an ejabberd crash

Use the same disposable setup with Android Conversations.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --receipt-restart
```

For the SDK recipient, repeat the server crash commands above with a
fresh directory and also export `OMEMO_RECEIPT_RESTART=1` in the test
terminal.

After the direct receipt and its carbon arrive, the driver waits for
`flushDeliveryReceipts()` on each installation, terminates both SDK
workers and halts ejabberd with the archive write still pending. Each
new worker must restore its own device identity from its own directory
without receiving a new receipt for message 5. The desktop takes over
and sends 6. The tablet returns before 7, contends for the claim, then
reconciles the completed batch without sending anything. Both report 5
as confirmed. The test checks ordered delivery of 1–8 exactly once and
a subsequent encrypted exchange in both directions.

The same run tests outbox persistence. The desktop uses
`sendEncryptedBurst` to allocate IDs and save the complete ordered text
batch before transmission. Before the crash, the fixture relays the
desktop's stored copy to the tablet via `saveEncryptedOutbox`. This models
a trusted transfer between installations. It does not implement device
synchronization. Both workers subsequently load their own local copies
with `loadEncryptedOutbox`. The driver compares all restored IDs and
bodies against its original expectations. It supplies neither to recovery.
The pause before 7 is specified by position.

Each worker keeps its outbox until a fresh reconciliation reports no
remaining retries. The test explicitly calls `clearEncryptedOutbox` with
the original first ID and checks that the batch is gone. One unresolved
batch per account and peer is supported per installation. The storage
backend must protect message bodies at rest. The disposable lab uses
separate temporary directories, and the SDK default is memory only.

The tablet loses the response to its first successful outbox write.
It reloads that copy without importing it again. Each restarted worker
then attempts recovery with a simulated unavailable keychain and a
truncated outbox read. Both attempts must fail before any message is
sent. Removing the faults exposes the original file, and the delivery
checks above still apply.

The native sealed-store tests use a temporary profile and a test keychain.
They check that an interrupted replacement leaves the previous snapshot
intact, keychain errors preserve existing data, and a damaged snapshot
cannot be overwritten. The SDK tests also cover invalid individual
records, delayed acknowledgements and retries across account switches.
Corrupt bytes are retained. Recovering a destroyed sole copy requires
a separate intact source.

### Desktop MAM recovery across restarts

Use the macOS lab setup from the desktop Settings test and rebuild all three
layers from the repository root.

```sh
npm run build:sdk
npm run build:app
bash scripts/native-tests/omemo/build.sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --desktop-mam
```

The driver verifies the phone and uses the desktop composer to send eight
numbered messages. A loopback WebSocket proxy on port 45285 withholds stream
acknowledgements, forwards the first three encrypted messages and drops the
last five. It terminates the connection and delays the next handshake past
ejabberd's one-second resumption window.

The runner waits for unresolved delivery warnings and restarts the entire
Tauri process with its disposable home and mock keychain. It verifies the
same OMEMO identity and reads the rendered rows in order. The first three
must have archive IDs and no warning. Only the other five may show
**Delivery unconfirmed** and **Retry**. The driver clicks each Retry in
order and checks the archive ID and the server delivery log after each click.

A second restart must restore all eight original IDs with archive IDs and
no warning or Retry control. Conversations must display the ordered sequence
exactly once both before and after that restart. The automatic desktop check
looks for positive matches on the latest 50 archive entries for the contact.
Absent results never trigger automatic resends. A matching archive ID proves
server acceptance. The independent Android check verifies actual decryption.

### Desktop and server crashes during recovery

Use the same macOS build and disposable setup as desktop MAM recovery.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --desktop-crash
```

The test kills its own Tauri process with SIGKILL after the composer
displays eight encrypted texts. Only 1–3 reached the server. No unload
handler runs. After a cold launch, the driver checks the original IDs,
body order, archive IDs and individual Retry controls, then clicks Retry
on 4, 5 and 6. The proxy drops 6 and withholds acknowledgements and MAM
confirmation for 5 and 6. Conversations must display 1–5 in order and
send a standard delivery receipt for 5.

The driver kills Fluux again and halts the disposable ejabberd VM with
the outgoing archive write for 5 still pending. Both restart with their
original storage. Row 5 must have neither a fabricated archive ID nor a
Retry button. Only 6–8 can be retried. After those clicks, a final app
restart must restore eight rows with no warnings. The test compares the
server delivery log, the outgoing MAM results and the decrypted Android
chat independently. The driver never inserts pending rows into Fluux.

This covers plain one-to-one OMEMO texts on desktops with the sealed
account backend. Attachments, quotes and forwards use their existing
paths. Recovery checks recent MAM history when opening the chat. The
user decides whether to retry a message whose delivery remains uncertain.

### Connection loss during desktop retries

Use the same macOS build and disposable setup as desktop MAM recovery.
Rebuild the Tauri lab after changing the UI driver.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --desktop-retry
```

This variant repeats the eight-message burst and first restart. Once the
desktop offers five retries, the driver clicks the first three in order.

- Message 4 reaches ejabberd and Fluux sees its archive ID.
- Message 5 reaches ejabberd while the proxy withholds stream acknowledgements
  and the desktop's immediate archive queries.
- Message 6 leaves the desktop but the proxy drops it. Messages 7 and 8 have
  yet to be retried.

The runner cuts the stream again, waits for expiry and the unresolved warning
on message 6, and checks that Conversations has exactly messages 1 through 5.
It restarts the entire desktop process. Only messages 6 through 8 may show
**Delivery unconfirmed** and **Retry**. The driver completes those retries
and restarts once more. The test compares the original IDs with the desktop
rows, retry attempts, MAM results and ejabberd delivery log. It also checks
the decrypted sequence on Android before and after the final restart.

### Conversations reinstall and recovery

Use the same build, APK and bottles. This scenario uninstalls Conversations
only on the temporary emulator provisioned by this run. The driver checks
the AVD name, a random per-run marker and the APK digest before uninstalling.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --replacement
```

The test exchanges encrypted text, marks the original phone fingerprint
verified, then uninstalls the APK without keeping app data. It installs the
same version and logs into the same disposable XMPP account. Fluux must
observe a different fingerprint and hold it for a decision.

If the original key is still eligible, a probe may target only that device.
The test then refuses the old fingerprint locally. This is a separate trust
action from uninstalling the app. With no eligible recipient, a send must
fail without an outgoing message. The sender reopens its stored identity and
checks the replacement is still held and another send is blocked. After
marking that fingerprint verified through the plugin API, the test requires a fresh legacy OMEMO exchange with
the replacement and an encrypted reply.

This covers a real reinstall. It does not force reuse of the old device
number, perform manual fingerprint comparison, or restore old message keys.

### Reusing a verified Conversations device ID

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --reuse
```

This scenario starts with a bidirectional encrypted exchange on the emulator.
The Fluux sender verifies the phone's fingerprint. The driver stops Conversations
and leaves its legacy ID listed. A fresh Fluux SDK installation on the phone's
account advertises a different public bundle at that ID. Both peers advertise
only legacy OMEMO for the exchange. This controls the device number without
changing the Android app or copying its private keys.

Before any explicit trust refresh and again after a sender restart, a send
must fail without emitting a message. The replacement must be awaiting a
decision and the original fingerprint must retain its verified status.
The test explicitly verifies the new fingerprint through the plugin API.
It then requires a fresh key exchange at the reused ID, a single decrypted
delivery to the replacement and an encrypted reply.

### Retiring the previous Conversations device

Run the reinstall scenario with the same-account removal checks enabled.

```bash
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --retirement
```

This scenario includes the reinstall and recovery steps above. It requires
the previous Android device to remain on the legacy list and to appear in
the recipient list of the replacement phone’s encrypted reply.
A second Fluux worker signs into the phone's account. It confirms the old
device ID and fingerprint, removes that device from the applicable PEP
lists and records a local refusal. It uses the SDK and plugin operations
behind Settings. It does not automate the desktop Settings UI.

The test reads both lists again and checks the exact recipients for three
messages while the clients remain online and again after both restart.

- The other account sends to the current phone via legacy OMEMO and to
  the account's Fluux installation via OMEMO 2.
- Fluux sends to the other account and synchronizes a legacy copy to the
  current phone.
- Conversations replies using legacy OMEMO. The other account and the
  account's Fluux installation must each receive a readable copy.

Removing the listing does not erase the old bundle, revoke login access
or recall earlier messages.

### Removing the previous device through desktop Settings

On macOS, use the same emulator, APK, server bottles and environment as
above. Build the app and then the isolated Tauri test binary from the
repository root. Rebuild the binary after changing the frontend or driver.

```sh
npm run build:app
bash scripts/native-tests/omemo/build.sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --desktop
```

This variant replaces the same-account SDK worker with a native Fluux
window. It uses a temporary home, in-memory credentials and the English UI.
The driver is bundled only into the lab build and coordinates with the test
over loopback port 45284. It selects the local WebSocket connection in the
disposable login form and enables OMEMO in Settings → Encryption → OMEMO.

The driver matches the previous phone by device ID and full fingerprint,
clicks Remove, confirms and waits for Inactive and Not trusted on that row.
The other account checks the active device IDs independently. The test
uses the desktop composer and checks the same three recipient sets as
`--retirement`, first live and again after restarting Conversations while
the desktop window stays open.

The last two phases of `--desktop` simulate the old phone returning. A temporary
XMPP connection on the phone’s account republishes the retained public
Conversations bundle and restores its original legacy device ID. It registers
no additional OMEMO identity. After testing the original ID, the fixture
withdraws that ID and publishes the same public bundle under a fresh legacy
device ID distinct from all participants. It makes no new trust decision.

For each ID the test reopens Settings and requires the
same fingerprint to be listed again as **Not trusted**, without **Inactive**.
The other Fluux account independently checks that the returned fingerprint
is refused before and after the exchange. After renumbering, only the new ID
and the two current devices may appear on the active list.

Both Fluux senders must exclude both refused IDs from the encrypted recipient
lists. The current phone must decrypt the incoming message and the desktop’s
synchronized reply. The test checks Fluux’s refusal decisions. It does
not assume Conversations shares them or restore the old phone’s private keys.

### Approving a replacement key through the desktop UI

Use the macOS lab build and emulator setup described above.

```sh
npm run build:app
bash scripts/native-tests/omemo/build.sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --approval
```

This variant of `--reuse` drives the sender through the isolated Fluux
window. It verifies the initial Conversations key in the contact profile
and exchanges messages with the emulator. The initial reference fingerprint
comes from the disposable server's published bundle. The driver stops
Conversations and a fresh SDK installation publishes a new key at that ID.

The driver tries to send, checks the warning that sending is blocked, and
opens **Review keys**. It compares all 64 hexadecimal digits in the row
and confirmation dialog with the replacement installation's independently
reported fingerprint. It also checks the device ID and the warning about
using a trusted second channel. Cancelling must leave the key pending.
The test checks the server's message count before confirming **Fingerprints
match, verify** and requires a fresh encrypted exchange with the replacement.

### Replacement approval across a desktop restart

Rebuild the macOS lab as for `--approval`, then run the restart variant.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --persistence
```

This runs the approval scenario, terminates the native process and waits for
it to exit. The runner launches a new process with the same temporary home.
The desktop must retain its device ID, show the replacement fingerprint as
verified and exchange encrypted messages without a new trust decision.

This variant and desktop MAM recovery keep the mock keychain available across launches via
a private, unlinked file descriptor owned by the runner. The app reads
its normal sealed OMEMO store. The installed macOS Keychain is never used.
Closing the last descriptor releases the fixture data.

The original Conversations installation reconnects, sends an encrypted
control message and goes offline. The fixture republishes its original
public bundle without withdrawing the shared ID. It checks the original
fingerprint before and after the exchange. Fluux sends one fresh message
with a single legacy recipient. The replacement must decrypt it exactly
once. Conversations then retrieves the same stanza through MAM. The test
requires the Android chat to show the readable control and no plaintext
from the new message. It also checks the encrypted reply in Fluux.

This covers a return at the same continuously listed ID with an established
replacement session. It does not test a new device-list entry after removal.

### Withdrawal and republication of a superseded identity

Rebuild the plugin, app and macOS lab before running this variant with the
same emulator and server setup as above.

```sh
npm run build -w @fluux/omemo-plugin
npm run build:app
bash scripts/native-tests/omemo/build.sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --withdrawal
```

This variant repeats desktop approval and restart through the successful
exchange with the replacement. It removes the replacement from the legacy
list after checking its fingerprint, reads both device lists back as empty,
and attempts a desktop send. The fixture waits for Fluux to report no active
OMEMO devices before republishing the original bundle and device ID.

The original Conversations installation reconnects. A second send must
remain blocked. The driver opens **Review keys** and matches the original
fingerprint on an active row marked **Waiting for your decision**. Across
both attempts the server must see no new message with a body or encrypted
payload. The test leaves the returning key unapproved.

### Delayed and out-of-order device lists

Use the same plugin, app and lab build steps as for `--withdrawal`.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --notifications
```

This variant repeats approval and restart, then restores the original
Conversations public bundle while the shared ID remains listed. A client on
the disposable phone account sends five synthetic legacy list notifications
to the desktop through ejabberd. It sends a delayed empty list, then alternates
the current list and an obsolete empty list twice. These are headline events
only. Neither published list changes.

The server records delivery of each event and a fresh desktop list request
after each unmarked event. The approved replacement must decrypt the next
message exactly once and reply. The original phone must retrieve the same
stanza from MAM without showing its plaintext. The driver reopens the
contact’s security details and checks that the replacement fingerprint
is still verified. The plugin tests additionally control the order of query replies and cover unavailable lists, duplicate
notifications and retained trust after reopening storage.

### Packaged macOS rotation and explicit keychain retry

Use the Android prerequisites above, including the verified Conversations APK,
Homebrew bottles, SDK and loopback ports. Build from the repository root on
macOS with the SDK and OMEMO packages compiled.

```sh
bash scripts/native-tests/omemo/build.sh rotation
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --desktop-rotation
```

The build produces an ad hoc signed Fluux Rotation Lab.app with bundled
frontend assets. The lab-only Cargo feature requires the startup lab identity
and disposable HOME. It directs the macOS secrets backend to an explicit
temporary keychain and disables interactive system dialogs. The test driver
uses rendered controls for login, OMEMO activation, fingerprint verification,
keychain retry and messaging. Only this build opts into legacy rotation and
advances the plugin clock by 29 days after the initial exchange.

The WebSocket proxy on 127.0.0.1:45285 forwards traffic to ejabberd on 45281.
It withholds the first successful result for the replacement legacy bundle.
The driver kills the process, locks the test keychain, checks that registration
is blocked, unlocks it externally and clicks **Ask macOS again** in Settings.
It compares the acknowledged public keys and inspects the legacy message
headers before and after a further forced restart. The Android driver checks
the decrypted text in Conversations and sends a fresh reply in the same chat.

### Delayed Conversations starts in MAM during keychain recovery

Use the same macOS and Android prerequisites and rebuild the packaged lab.

```sh
bash scripts/native-tests/omemo/build.sh rotation
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --desktop-rotation-mam
```

Two installations of the packaged app register on the same account, each
with a separate home and macOS keychain. Conversations encrypts a single
first message for both. The disposable ejabberd fixture holds the stanza
before routing until both installations have rotated and gone offline.
The proxy suppresses direct offline copies. The driver matches the offline
ID to the server's MAM log, inspects the forwarded key exchange for each
device and requires the original signed prekey ID.

Each installation opens the archived chat while locked, then retries access
through Settings. The plugin clock is advanced relative to the first
rotation. At 29 days the old key has expired and the row must show a
terminal decryption failure. At 27 days it must open exactly once. Neither
archive read spends the one-time prekey. An archived start cannot establish
a live session. Fluux starts one on its first live send, then reuses it
after a forced restart and the next rotation. The driver checks plaintext
in both UIs and checks encrypted headers and absence of test plaintext on
the wire.

### Mixed MAM backlog across a desktop crash

Use the same isolated macOS keychain, Android emulator and ejabberd prerequisites.

```sh
bash scripts/native-tests/omemo/build.sh rotation
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam
```

Conversations establishes a verified session with Fluux. Two independent
Fluux OMEMO senders on the Android account then use previously published
bundles to generate delayed first messages. The lab advances only the
rotation clock on the desktop, rotating on days 29 and 58. The driver
checks the five MAM results in order against ejabberd's offline IDs and
inspects each encrypted header.

| Position | Sender and expected outcome | At crash |
| --- | --- | --- |
| 1 | Conversations session, readable | Recorded at interruption |
| 2 | Expired first key, terminal failure | Saved |
| 3 | Retained second key, readable | Saved |
| 4–5 | Conversations session, readable | Pending |

After **Ask macOS again**, the private build pauses before the fourth
row’s deferred read. The driver records which IDs are complete in IndexedDB
and sends SIGKILL. Completion order can differ from display order. On relaunch,
the proxy suppresses all five messages, including MAM replays. With the
keychain locked, both the chat and cache must retain the partial result.
After another retry, both must contain exactly five rows in order. The
expired row must remain unreadable and the other four texts must each
appear once. A live exchange in both directions must reuse the session.

### Live Conversations traffic during a second recovery crash

Run the extended variant with the same lab prerequisites.

```sh
bash scripts/native-tests/omemo/build.sh rotation
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-live
```

The first crash follows two durable archive outcomes. Fluux restores the
five rows and unlocks. After one more outcome is saved, the lab pauses
deferred decryption with two archive rows still pending. The checkpoints
use actual saved IDs because the pending index can differ from display order.

Conversations sends two new messages on the established session while the
proxy blocks MAM copies. The driver compares their direct encrypted stanza
IDs with ejabberd's online deliveries. Both new texts must be durable with
the same two archive rows still pending before the driver kills Fluux again.

On the next launch, the proxy blocks redelivery of all seven messages.
Before unlock, the cache and chat must match the second crash checkpoint.
After unlock, both must show the five archived rows followed by the two live
rows, with six unique plaintexts and one terminal failure. A final round trip
checks that the session still works without a new key exchange.

### Overlapping MAM replay and live delivery during recovery

Use the same packaged lab and disposable accounts as the two-crash test.

```sh
bash scripts/native-tests/omemo/build.sh rotation
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-overlap
```

With two deferred rows pending after the first crash, Conversations sends
one live message. Fluux must save it before Conversations sends the next.
The proxy holds the second direct stanza while the desktop requests the
latest page using the SDK's normal chat MAM query. The test checks the
following order for the seven message IDs on the desktop connection.

1. The five original archive results, including the saved outcomes.
2. The archive copy of the first live message.
3. The second live message delivered directly.
4. The archive copy of that second message.

The replay can resolve pending rows. It must preserve every saved outcome
and leave both live messages readable. The driver kills Fluux again and
blocks further copies on restart. The cache and chat must restore exactly
the recorded progress, then show all seven rows in order with six readable
texts and one terminal failure. A final encrypted round trip must reuse the
existing session.

### Duplicate and out-of-order archive pages during recovery

Use the same isolated macOS keychain, Android emulator and local ejabberd
setup as the other mixed-backlog tests.

```sh
bash scripts/native-tests/omemo/build.sh rotation
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-pages
```

The desktop crashes after saving two outcomes in the five-message mixed
backlog. When it saves a third on restart, deferred decryption pauses.
Conversations sends messages 6, 7 and 8 on its existing session. The proxy
withholds the direct copies of 6 and 7. Message 8 must be readable before
either missing row arrives.

The private desktop driver uses the SDK's ordinary MAM query with an RSM
page size of two. The proxy buffers each selected page and forwards its
original results in reverse order, keeping the server's page boundaries.

| Query | Delivery to Fluux | Expected result |
| --- | --- | --- |
| Latest, twice | 8, 7, then the original fin | One row per ID, with 7 before 8 |
| Before 7 | 6 only, no fin | Kill Fluux after the SDK observes 6 |
| Before 7 after restart | 6, 5, then the original fin | Fill the gap and preserve the original order |
| Latest again, then before 7 again | 8, 7 followed by 6, 5 | Neither replay changes the eight rows |

With the keychain locked, the desktop must restore the committed rows and
leave 6 absent. After unlock, the driver reads the cursor from 7's own
archive ID in the cache and requests the interrupted page again. It checks
the cache and chat after each completed request following restart. The proxy verifies the
same cursor and server boundaries on retry and blocks incidental redelivery.
The final eight rows must contain seven readable messages, each once, and
the expired-key failure in its original position. A live exchange in both
directions must reuse the session.

The driver initiates each query explicitly. This scenario tests replay and
recovery through the SDK. It does not assert automatic background gap discovery.

### Automatic archive catch-up after an interrupted page

Use the same isolated lab and rotation build as above.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-auto
```

After Fluux saves two outcomes from the five-message backlog and crashes,
Conversations sends four more messages while Fluux is offline. The driver
opens the chat with the keychain locked. The desktop's manual replay helper
is disabled for this scenario. Only Fluux chooses when to query the archive
and which cursor to use.

The proxy caps chat pages at two results and reverses the results within
each page. Fluux must continue from message 5, receive 7 and 6, then request
the next page after 7. The proxy forwards 9 and withholds 8 and the final
IQ. Once the desktop observes 9 on that query, the harness kills Fluux.

On restart, Fluux must request the interrupted page again and restore all
nine rows in order before unlock. After the Settings retry, the chat and
IndexedDB must each contain eight readable messages and the expected
expired-key failure exactly once. A final live round trip checks session
continuity. This covers a gap at the end of cached history.

### Automatic recovery below newer saved OMEMO messages

With the same rotation build and disposable lab, run

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-inside
```

Conversations sends ten more messages after the first crash. The proxy
limits chat pages to two results and reverses each page. Fluux exhausts
its three forward pages after message 11 and fetches the latest two
messages. The driver checks that 14 and 15 are saved while 12 and 13 are
absent, then kills the desktop again.

On restart, Fluux must select the recorded cursor after 11 itself. The
next two pages must supply 12 and 13 and overlap the saved 14 and 15.
The driver never issues archive queries or writes cache entries. It checks
the order and uniqueness of all 15 rows in the chat and IndexedDB before
and after keychain unlock, including the one expected expired-key failure.
The final live exchange must continue the established session.

### Crash while filling two disjoint gaps in one chat

Use the same signed rotation build, Android emulator and disposable ejabberd.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-disjoint
```

With a one-result server limit, Fluux saves messages 6–8 and the latest
preview, 13. After another offline burst, the next launch saves 9–11 and
16. The driver checks IndexedDB while the chat is closed, then kills the
app. On the following launch the SDK must read two persisted gaps, bounded
by 11 and 13, and by 13 and 16. The driver observes those boundaries
without writing gap metadata or requesting any archive page.

The proxy now allows two results per page. It forwards 13 and 12, then 15
without 14 or the completion IQ. Once the SDK collector receives 15, the
driver checks that only the previous durable rows remain and kills Fluux.
The final launch must repeat the uncommitted walk from 11, retry the
interrupted page once and reach 16. Both markers must clear. The chat
and IndexedDB must agree on all 16 rows in order before and after unlock,
with one expired-key failure and no duplicate messages. A bidirectional
live exchange verifies the session still works.

### Live encrypted delivery during a second interrupted gap recovery

Use the same rotation build and disposable lab.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-disjoint-live
```

After the first crash on the page containing 14 and 15, the proxy repeats
the interruption on a fresh automatic walk. Once the desktop sees 15,
Conversations sends 17 and 18 over the existing session. The driver
matches both direct stanza IDs to ejabberd's online delivery log. It
kills Fluux again only after both encrypted rows are durable, both gaps
remain unfilled and the same page request is still pending. The lab
observes the request lifetime without changing its timeout.

With direct redelivery suppressed, the next automatic walk must fill
both gaps, overlap 17 on the third forward page and fetch 18 and 17
again in the latest preview. The driver checks all 18 rows in order
and exactly once in IndexedDB and the rendered chat before and after
unlock. The expected expired-key failure stays in place. Both gap markers
must disappear and the final encrypted exchange must reuse the session.

### Aborted IndexedDB save after an OMEMO session checkpoint

Use the disposable macOS Keychain, ejabberd and Android emulator setup above.
Rebuild the signed lab to include the checkpoint probe.

```sh
bash scripts/native-tests/omemo/build.sh rotation
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-save-failure
```

Conversations sends three encrypted messages on an established session while
Fluux is offline. The proxy admits only their MAM copies. With the Keychain
locked, the driver checks the three pending rows in storage and in the chat.
On unlock the lab requests an early checkpoint for the middle ciphertext
only. This exercises the real session write and key retention with a short
Android exchange. The plugin suite separately tests the production
250-step checkpoint for legacy OMEMO and OMEMO 2.

After the native write completes and the ratchet changes, the lab aborts
the middle row's WebKit transaction after the put request succeeds. Both
neighbors must commit while the middle ciphertext remains pending. Fluux
is killed with SIGKILL and relaunched against the same profile. The proxy
blocks further copies. A local digest checks that the new process loaded
the saved ratchet. Only the middle row may need decryption. The driver
checks all three messages exactly once in order in IndexedDB and in the
chat, then verifies encrypted replies in both directions without a new
key exchange.

### Connection loss during multi-gap recovery

Use the same signed rotation build, Android emulator and disposable ejabberd.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-reconnect
```

The setup uses the same cold launches as the disjoint-gap test to leave
12 and 14–15 missing. From the start of gap filling through the final
encrypted exchange, Fluux stays in the same process.

Once the desktop observes 15 without the final IQ and saves live messages
17 and 18, the proxy terminates its WebSocket. The proxy delays the next
handshake for at least 2.5 seconds, past the lab's one-second XEP-0198
resumption window. The test requires a fresh XMPP resource binding.
It covers expired streams. A short interruption with successful stream
resumption is a separate case.

The driver waits in Settings for background catch-up to restore all 18
rows in IndexedDB. It never requests a page or supplies a cursor. The
test checks the repeated walk from 11, the overlapping archive copies of
17 and 18, both cleared gaps and the original process ID. The chat and
cache must agree on every row in order, exactly once, before and after
keychain unlock. The expected expired-key failure stays in place. A live
exchange in both directions must reuse the OMEMO session.

### Successful XEP-0198 resumption during a partial archive page

Use the same signed rotation build and disposable lab.

```sh
python3 packages/omemo-plugin/src/live/conversations.py run "$LAB/conversations.apk" "$LAB/bottles" --mixed-mam-resume
```

The lab sets ejabberd's resumption window to ten seconds. Setup waits
for the earlier desktop sessions to expire before each offline burst.
During recovery the proxy preserves server order and stops forwarding
all traffic from the server after message 14, before 15 and the final
IQ. It closes the socket and permits a new handshake after 250 ms.

The same desktop process must negotiate XEP-0198 with matching stream
IDs in enabled, resume and resumed. A fresh resource binding fails the
test. Only ejabberd can supply the missing suffix. The proxy checks that
the original page completes with 14 and 15, followed by a bounded retry
from 11 on the new transport. The driver stays in Settings until the
cache recovers automatically. All 16 rows must appear in order once in
both IndexedDB and the chat, including the expected expired-key failure.
Both gaps must clear and the next live exchange must use the same OMEMO
session. This scenario covers one-to-one chats.
