# End-to-End Encryption

This guide explains how end-to-end encryption (E2EE) works in Fluux Messenger and walks you through enabling it, sharing your identity with contacts, backing up your key, and moving to a new device.

For OpenPGP, turn it on in **Settings → Encryption → OpenPGP** and keep your backup code somewhere safe. For experimental OMEMO, opt in from **Settings → Encryption → OMEMO**.

## What end-to-end encryption means

When E2EE is on, the messages you send and receive are scrambled on your device before they leave it, and only the people in the conversation can read them. Your XMPP server relays the ciphertext but cannot decrypt it. Neither can anyone who intercepts the traffic between servers, nor an administrator with access to server logs.

Fluux supports experimental **OMEMO 2 and legacy OMEMO** for one-to-one chats on supported desktops, Android and iOS. The OpenPGP instructions below describe the separate **OpenPGP for XMPP** method, standardised as [XEP-0373](https://xmpp.org/extensions/xep-0373.html) (often called *"OX"*), the modern redesign of OpenPGP encryption for XMPP. If you have come across [XEP-0027](https://xmpp.org/extensions/xep-0027.html) (the older "Current Jabber OpenPGP Usage"), that is a different, now-deprecated approach with known security weaknesses: no authenticated message envelope, signed-plaintext exposure, and no multi-device story. Fluux uses XEP-0373 rather than XEP-0027 for OpenPGP. XEP-0373 uses a proper content-encryption layer ([XEP-0420](https://xmpp.org/extensions/xep-0420.html)) that authenticates the full message context and hides metadata from the server. It is built on the same OpenPGP cryptography used by email tools like GnuPG, adapted correctly to fit instant messaging.

## How OpenPGP works, in plain terms

Each account has a **key pair**:

- A **public key**, which you publish to your XMPP server so contacts can look it up.
- A **secret key**, which stays on your device and never leaves it unencrypted.

When you send a message, Fluux encrypts it to every valid active public key your contact has announced, as well as the active keys announced for your own account, and signs it with your secret key. When your contact receives the message, their client uses their secret key to decrypt it and your public key to verify the signature. The message is authenticated (it really came from you) and confidential (only the recipient can read it).

Every key has a **fingerprint**, a long identifier (64 hex characters) that uniquely represents it. When you want to be sure you are really talking to the right person and not someone impersonating them, you compare fingerprints out of band (in person, over the phone, on a verified channel).

## Turning encryption on

1. Open **Settings → Encryption**, then **OpenPGP**.
2. Toggle **Enable OpenPGP encryption**.
3. Fluux generates a key pair for your account. This takes a few seconds: the app uses strong settings (Argon2id key derivation) so the work happens in the background.
4. Your public key is published to your XMPP server under [PEP](https://xmpp.org/extensions/xep-0163.html) so contacts can discover it automatically.
5. Your fingerprint now appears in the Encryption panel. You can copy it and share it with contacts as proof of your identity.

That is the full setup. You don't need to do anything per-conversation: as soon as a contact also has encryption enabled, Fluux starts encrypting messages to them automatically.

## Sending encrypted messages

Once encryption is on for both sides, you don't have to think about it:

- A **🔒 lock icon** appears above the message composer when Fluux can send encrypted to the person you are chatting with. The tooltip shows their OpenPGP fingerprint.
- For a new contact with no known keys, the default policy allows messages protected only by transport encryption.
- Encrypted messages include a small plain-text fallback body for clients that don't understand OX, so those clients at least see a hint that an encrypted message was sent.

Fluux may not notice right away that a contact has withdrawn their last key. Once it does, and no other encryption method is available, it sends them nothing if this device remembers a key for them or cannot check whether it did; it does not fall back to unencrypted messages. Your text stays in the message field. The contact's Security details say why, or offer **Try again** when the check failed. Neither the chat header nor Security details offers to turn encryption off then: that control appears only while Fluux is ready to send encrypted messages. Ask your contact to publish a valid key; you may have to trust or verify it before sending resumes. If you had already turned encryption off for that conversation, your messages keep going out unencrypted.

If a contact you verified announces a new key, Fluux does not use it until you decide. Messages keep going only to the keys you already trust, and the conversation explains that the new key receives nothing until you trust or verify it. **Review keys** opens the contact's Security details. If every key the contact announces is new, Fluux sends them nothing until you decide; it never falls back to unencrypted messages. A contact you never verified keeps the simpler rule: their new keys are used right away.

## Trusting a contact's key

The first time Fluux sees a contact's key, it trusts it automatically, a model called **Trust On First Use (TOFU)**. This is convenient and safe in most situations, but it cannot catch a deliberate impersonator who slipped a fake key in before you first spoke.

To be certain, **verify** the fingerprint:

1. Ask your contact for their fingerprint over a channel you already trust (in person, a phone call, a signed email).
2. Compare it to the fingerprint Fluux shows for them.
3. If they match, the key is verified.

Each key is decided on its own. A contact's Security details list every key they announce, with what you decided for it and whether it receives your messages. For each key you can:

- **Verify** it after comparing its fingerprint.
- **Trust** it without verifying, so it receives your messages.
- **Refuse** it, so it receives nothing. If you refuse every key of a contact, Fluux sends them nothing.

Once you verify any key of a contact, Fluux holds each new key they announce until you decide about it, as described above. A held key stays held even if the contact later has no verified key left, for example after you refuse or unverify the key you had verified: only your own decision about the held key lets it receive messages.

Your verifications reach your other devices through your server, signed and encrypted to your own key, so the server cannot read or forge them. So do the keys held for your decision: a key held on one of your devices is held on all of them, including a device you add later. Until a device has read that list from your server, a contact's key you have not decided about on that device receives nothing and shows as waiting for your trust decisions from your other devices; Fluux keeps trying. Keys you trusted or verified on that device keep receiving messages, and verifying a contact there meanwhile approves none of their other keys. A decision to trust or refuse a key without verifying it stays on the device where you made it.

Upgrading from an earlier version keeps your verified contacts verified. If an earlier version had flagged a contact's key change, the key you had verified stays verified and the newer key waits for your decision. If the upgrade cannot finish at once, Fluux tries again in the background and before each trust decision you make. Meanwhile, keys of contacts the earlier version may have verified receive nothing, and so do keys you have not decided about on this device, since the list from your other devices is read only once the upgrade finishes. The conversation says they wait for your trust decisions from an earlier version or your other devices.

## Using encryption on several devices

If you log into Fluux on another device (a second laptop, the web client, a new phone down the line) that device does not automatically have your secret key. Without it, the new device cannot decrypt messages sent to you.

Fluux solves this with an **encrypted server backup** of your secret key, defined by XEP-0373 §5.

### Backing up your key

1. In **Settings → Encryption → OpenPGP**, click **Back up**.
2. Fluux generates a **backup code**. 24 upper-case characters drawn from an unambiguous alphabet (no `O` or `0`), grouped into 4-character chunks with dashes (e.g. `TWNK-KD5Y-MT3T-E1GS-DRDB-KVTW`). This format follows XEP-0373 §5.4 and is accepted by other compliant clients such as Gajim. The code carries ~121 bits of entropy.
3. **Write it down** or save it in a password manager. Confirm with the checkbox that you have stored it.
4. Fluux encrypts your secret key with this code and publishes the encrypted blob to your XMPP server under a private PEP node that only you can read.

The backup code never leaves your device and is never sent to the server. Only the encrypted blob is.

### Restoring on a new device

1. Log into Fluux on the new device with the same XMPP account.
2. Open **Settings → Encryption → OpenPGP**. Fluux detects the backup on the server and prompts for the backup code.
3. Enter the backup code. Fluux downloads the encrypted blob, decrypts it locally, and installs your secret key.

From that point on, the new device can read your encrypted history and send encrypted messages under the same identity.

### Exporting your key to a file

Besides the server backup, **Settings → Encryption → OpenPGP → Export to file** saves your secret key as an encrypted `.asc` file (named `openpgp-backup-<your-jid>.asc`). It uses the same XEP-0373 §5 format as the server backup (an OpenPGP message locked with your backup code) so nothing readable leaves your device.

You can hand this file to another device or client:

- **Another Fluux device, or another XMPP client that supports XEP-0373** (such as Gajim): use its *import key from file* option and enter the backup code.
- **OpenKeychain** (Android): use *Restore backup* and enter the backup code.
- **A desktop OpenPGP keyring (GnuPG, Kleopatra):** these import a raw key, not an encrypted message, so decrypt the file first and import the result. With the GnuPG command line:

  ```
  gpg --decrypt openpgp-backup-<your-jid>.asc | gpg --import
  ```

  GnuPG asks for your backup code (the file's passphrase), then imports the recovered key. In Kleopatra, *Decrypt/Verify* the file and import the output the same way.

The file is only as safe as the backup code that locks it. Store it with the same care.

### What happens if you lose the backup code

**It cannot be recovered.** Not by Fluux, not by your server administrator, not by anyone. If you lose the backup code and you don't have a device that still holds the secret key, the only option is to generate a new key pair. You will keep your account, but:

- Messages encrypted to your old key will no longer be readable.
- Contacts will see that your fingerprint changed and will need to re-verify.

Treat the backup code like the recovery phrase of a cryptocurrency wallet: write it down, store it somewhere durable, and do not rely on memory alone.

## Media and file sharing

Fluux checks attachment support before requesting an upload slot and keeps your draft if the selected devices cannot receive the file. It checks recipients again at send time. If they change after upload, the message may fail and the encrypted file may remain on the server until it expires.

In OpenPGP and OMEMO direct chats, attachments are protected along with your messages. Fluux follows the approach described in [XEP-0454](https://xmpp.org/extensions/xep-0454.html), used with OpenPGP and experimental OMEMO 2 in direct chats:

1. **Your device encrypts the file.** Before the file leaves your machine, Fluux encrypts its bytes with a fresh AES-256-GCM key. A new key is generated for every file you send, and keys are never reused.
2. **Only ciphertext is uploaded.** The upload server (the XMPP HTTP File Upload service) receives only the encrypted bytes. The server sees the encrypted size, a random filename and `application/octet-stream`.
3. **The key travels inside the encrypted message.** All eligible devices receive the same file URL, AES key and IV inside their encrypted messages. OpenPGP and OMEMO 2 also carry the original filename, size and type. Legacy OMEMO carries only the `aesgcm://` URI, so a recipient may see a random filename ending in `.bin`.
4. **The recipient's device decrypts the file.** When your contact opens the message, their client fetches the ciphertext, decrypts it locally with the key from the envelope, and shows the file.

For OpenPGP and OMEMO 2, thumbnails for images and videos are encrypted with their own separate key so a preview cannot leak the contents of the protected file.

**Caveat on link previews.** The ciphertext URL is still visible to your upload server (since it hosts the file), and to any proxy or monitoring tool between your client and that server. The *contents* are not. Anyone who grabs the URL by itself gets only ciphertext bytes they cannot decrypt without the AES key.

**Caveat for the web client.** Step 4 above downloads the ciphertext from your upload server before decrypting it. In the web version that download is a cross-origin browser request, so the host serving uploaded files (the XMPP HTTP File Upload service) must send [CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/CORS) headers allowing the origin from which Fluux is served. Without it, encrypted attachments cannot be fetched and decrypted, so they will not open or preview. The desktop app downloads files through its native HTTP client and is not subject to this.

**Compatibility.** Clients that don't yet implement this will see a message saying the content is encrypted, with a fallback notice, same as they would for text. Plain (non-encrypted) file attachments, sent in conversations where E2EE is off, keep working exactly as before.

## Encrypt-to-self and message history

When you send an encrypted message, Fluux also encrypts copies to the active public keys announced for **your own account**. This is what lets other devices you own, and message replays from the server's [Message Archive](https://xmpp.org/extensions/xep-0313.html), decrypt your outgoing history. Without it, you could send a message from your laptop and never be able to read it back on your phone.

## Saved messages

While OpenPGP is on, the **Saved** list is sealed too. Each saved message is signed with your key and encrypted to it, then stored on your server under a random name, so your server keeps no text, no conversation and no message identity. A server cannot add a message to your list: anything not signed by your key is not shown as yours. Encrypted messages you saved keep their text on all your devices, even after your server's archive expired.

The list needs your key. Until it is unlocked (on the web, with your passphrase), the Saved view says it is locked and a message you save waits on this device instead of being stored in clear. Saved messages from before OpenPGP was on are sealed the first time your key is available; a plain entry that shows up later is marked "Not verified". If you lose your key and its backup, you lose the saved messages with it. See [XEP-SAVED_MESSAGES](XEP-SAVED_MESSAGES.md) §7.

## Where your key lives

| Where                        | What is stored                                                                           |
|------------------------------|------------------------------------------------------------------------------------------|
| Your device (desktop)        | Secret key, encrypted with a random per-device passphrase held in the OS keychain        |
| Your device (iOS)            | Secret key in a file in the app's private storage, encrypted with a random passphrase held in the iOS Keychain. The passphrase does not transfer to another device. Fluux unlocks it without asking you for a passphrase |
| Your device (Android)        | Secret key in the app's WebView storage (IndexedDB), encrypted with the passphrase you unlock it with, as in the web row below. Not in the Android Keychain |
| Your device (web)            | Secret key in the browser's storage (IndexedDB), encrypted with the passphrase you unlock it with: the one you chose when you set up encryption in that browser, or the backup code or file passphrase you restored it with. The unlocked key is kept in memory only, for that session |
| Your XMPP server (optional)  | Secret key encrypted with your backup code; public key published for contacts      |
| Your contacts' devices       | Your public key, so they can encrypt messages to you                                     |

On Linux and Windows the secret key falls back to a file with restricted permissions if the OS keychain is unavailable.

On the web, the encrypted key stays in the browser when you log out, even if you choose to clear local data. In the Android app, it stays in the app's storage in the same way. It cannot be unlocked without your passphrase. If you tick **Keep my passphrase on this device for 24 hours** when you unlock, the website or app also keeps your passphrase, encrypted, and Fluux uses it to unlock the key by itself when you come back within 24 hours. Until then, anyone who opens Fluux in that browser, or on that Android device, with your account signed in can use your key without typing the passphrase. Logging out normally deletes the kept passphrase. The 24 hours only limit these automatic unlocks: a page where the key is already unlocked stays unlocked after they pass, until you close or reload it or log out. To remove the key from a browser, for example on a shared computer, clear Fluux's site data in the browser's settings. To remove it from the Android app, clear the app's storage in the system's app settings instead, because browser settings cannot clear the app's WebView. Either way this also deletes everything else Fluux keeps there, such as messages, settings and the keys of other accounts.

## What encryption does and doesn't protect

**Protected**

- Message content (text, formatting, replies) while in transit.
- Mention and room-message link references in encrypted one-to-one chats. Their addresses and archive ids stay inside the encrypted envelope, alongside the body.
- Message content stored on your server's archive.
- Message content stored at your contact's server.
- **Reactions, edits, retractions, link previews, and fun animations** in one-to-one chats. These ride inside the same encrypted envelope as the message body, so the server cannot see which emoji you reacted with, what you edited a message to say, which message you deleted, or which links you shared a preview of.
- **Edits of decrypted messages** must be encrypted too. An unencrypted edit could have been forged by a server, so it never replaces the decrypted text: one that arrives live appears as a separate, unencrypted message, and one found in the archive is ignored. Fluux likewise refuses to send an unencrypted edit of an encrypted message.
- **Reactions to and retractions of encrypted messages** must be encrypted too, by a device you have not refused or left untrusted. Fluux ignores the others, because a server could have forged them. If the signature of an encrypted one cannot be checked yet, it waits as a placeholder and is applied once its author is confirmed. Legacy OMEMO is the exception: it can only encrypt text, so apps that use it send reactions and retractions unencrypted. Fluux accepts those from a person who has a legacy OMEMO device you accept, which means that a server can still forge a reaction or retraction in that person's name. A device that Fluux has seen using OMEMO 2 counts as one only if you allow the older version for it (see [below](#devices-that-stop-offering-omemo-2)).
- **Link previews on encrypted messages** must be encrypted too, by a device you have not refused or left untrusted. Fluux ignores the others: a server could have forged one to show its own link under a genuine message, with an image that can load without a click. There is no exception for legacy OMEMO, even for a message Fluux cannot decrypt. If an encrypted edit replaces an unencrypted message, that message loses its preview. In a one-to-one chat, Fluux itself creates a preview only for a message it has confirmed was sent without encryption, so an encrypted message, or one whose sending it cannot confirm, gets none (see [Other network requests](PRIVACY.md#other-network-requests)).
- **Which message an edit replaces**, with OpenPGP and OMEMO 2. Legacy OMEMO can only encrypt text: when a device on either side uses it, Fluux also names the edited message outside the encryption so that device can apply the edit. The new text stays encrypted. On an encrypted message Fluux ignores a name found outside the encryption: an edit sent only that way, as Fluux 0.19.2 and earlier do, appears as a separate message. An edit that cannot be decrypted yet, or whose signature cannot be checked yet, also waits as a separate message and is applied once its author is confirmed. An edit from an OMEMO device you have not trusted, or have refused, also appears as a separate message. It stays separate if you trust that device later, because Fluux cannot decrypt the same OMEMO message twice.

**Not protected**

- **Metadata**: who you talk to, when, and how often. XMPP routing information is always visible to the server.
- **Typing indicators**: whether you are currently typing (XEP-0085 chat states) is sent in the clear. This is timing metadata only (it carries no message content) and running a separate encryption step on every keystroke transition would be disproportionate. Most encrypted messengers make the same choice. It may be revisited if a future threat model calls for hiding composition activity.
- **Group chats** (multi-user rooms): the current OX implementation covers one-to-one conversations only.
- **Compromised devices**: if someone can read your device's storage and the OS keychain, they can decrypt your messages. Use full-disk encryption.
- **Local message cache**: for responsiveness, Fluux stores decrypted messages and attachment metadata in the browser/webview's local database. They are not re-encrypted at rest today. Your OpenPGP key does not protect this cache. Only the device's own storage protections, such as file-system permissions, do. Use full-disk encryption for best protection. Encrypting this cache is planned as a follow-up.
- **Lost backup code**: see above. There is no recovery side channel.

## Frequently asked questions

**Why does a conversation preview show a decryption notice?**
The preview uses a localized notice when the message cannot yet be decrypted. When
decryption succeeds, the preview updates even if the message keeps its original
time. Once decrypted, a reaction or retraction does not remain as a message
preview: the conversation list falls back to the newest remaining previewable message
available in loaded history or the local cache.

When a contact's key becomes available, Fluux retries pending decryption in that
conversation, including messages stored only in the local cache. Recovered
content is saved locally. Reactions and retractions are applied to their targets
and their temporary message placeholders are removed from the cache before
reconciling unread counts, even when the conversation is open. This does not mark
messages as read; if archive coverage is incomplete, the unread count remains
conservative until synchronization establishes it.

**My contact's lock icon is not showing.**
Open the contact's **Security details** first. They say whether your messages go out unencrypted or can't be sent, and offer **Try again** when Fluux couldn't read the contact's keys. If there is nothing to retry or decide there, the contact's client doesn't support OpenPGP for XMPP, they haven't enabled it, or they have withdrawn their key. Only they can change that, so ask them.

**I see "OpenPGP" above a fingerprint in tooltips. What is that?**
It's just a label so the fingerprint's purpose is clear. The number below it is the actual fingerprint you compare.

**Can I turn encryption off for one conversation?**
Yes, in a one-to-one chat where Fluux is ready to send encrypted messages. Use either place; they change the same setting:

- **Chat header**: click the shield icon, then **Disable encryption for this conversation**.
- **Security details**: open the contact's profile, click the encryption status (for example **Encrypted, not verified**) to open **Security details**, then choose **Disable encryption for this contact**.

Messages and files you then send to this contact are not end-to-end encrypted. Fluux remembers the choice for your account on this device. To undo it, choose **Re-enable encryption** in either place.

**I reinstalled Fluux and lost my key. What now?**
If you had published a backup, restore it: open Settings → Encryption → OpenPGP and enter the backup code. If you had not, generate a new key and your old encrypted messages will no longer be readable.

**Will this work with OMEMO?**
On supported desktops, Android and iPhone, Fluux can send and receive [OMEMO 2](https://xmpp.org/extensions/xep-0384.html) and legacy OMEMO in one-to-one chats. To try it, turn it on under **Settings → Encryption → OMEMO**. It is experimental and off by default. On supported desktops, room encryption requires a separate opt-in. OMEMO is not available in a browser or in rooms on Android and iPhone. There, an encrypted room message shows a note that this device does not support its encryption method, in place of the sender's fallback text. In a browser or on a phone with OMEMO off, Fluux asks once per one-to-one chat, until the app reloads, before sending an unencrypted message in a chat that contains OMEMO messages it cannot read. Flatpak cannot enable it with Btrfs app storage because the sandbox hides the mount records needed to protect the original key.

For text in a hidden, non-anonymous, members-only room, open the OMEMO control above the composer. The sending protocol applies to this account and room on this device. Other participants choose their own settings. Changing it leaves incoming messages and history readable in either version.

- **Automatic** prefers OMEMO 2 for each device. If that would require two versions in one message, sending pauses.
- **OMEMO 2** or **Legacy OMEMO** requires that version for every allowed device, including your other devices. A device advertising both versions can receive legacy text only when its legacy bundle matches its identity. If the check fails, Fluux keeps the draft. It never switches to another version or to plaintext on its own.

A room with both dual-version and legacy-only devices may therefore work with **Legacy OMEMO**. A room with an OMEMO 2-only device and a legacy-only device has no common version. See [private room interoperability](OMEMO_INTEROP.md#private-room-interoperability).

An encrypted room message is never sent again as it was prepared, because the room's members or devices may have changed. If the connection drops before the server confirms one, Fluux says delivery is unconfirmed and keeps its text above that room's message field, apart from your draft; select the text to read all of it. Retry sends it again encrypted only, after checking the members and devices afresh; if the room's protection is off or a check fails, the text stays for a later try. A retry goes to the whole room, so the text waits while you whisper to one member. Dismiss discards it. The text is kept in memory only, so it is lost if the app reloads or you sign out.


On Linux, this screen shows **Key storage** for the selected account when OMEMO is on. **OS keyring** means Fluux confirmed the key is stored in the system keyring. **Local file** means Linux file permissions protect the key instead. **Unknown** means Fluux could not confirm the backing through ordinary storage use. The label updates if ordinary OMEMO use confirms the backing or can no longer confirm it. Opening Settings does not unlock or change storage.

A device on both lists receives OMEMO 2; legacy-only devices receive the legacy envelope in the same stanza. Fluux uploads each encrypted file once. If a contact device needs legacy OMEMO, Fluux automatically sends the file first and its caption in a second encrypted message. Both messages reach the same devices, including OMEMO 2 devices. If the second send fails, retry the caption on its own. Your own legacy-only devices receive standalone files but skip copies of unsupported content. Fluux does not send unsupported protected content in cleartext. See [OMEMO interoperability](OMEMO_INTEROP.md) for what the checks cover.

An OMEMO 2 signed prekey is due for replacement 28 elapsed days after the server confirms it. Fluux replaces it while connected, or checks for an overdue replacement when you reconnect. The previous private key stays available for 28 days after the server confirms its replacement. This does not change your device fingerprint, verification decisions or established sessions. A delayed first message that still needs a retired key may be unreadable. Legacy OMEMO keys are not rotated.

If a contact device and one of your other devices share a legacy device ID, Fluux blocks the send. The legacy format cannot distinguish the two recipients.

Reading OMEMO history does not use up message keys: a message read from the archive can be read again until Fluux has stored it, and a live copy of it stays readable. If Fluux only receives a device's messages through the archive, Fluux moves that session forward from time to time so it does not fall too far behind. If the same authenticated OMEMO message arrives again under a different message ID, Fluux keeps the original chat row while it is still in memory or the local cache. With OMEMO 2, this also stops a server from showing you an old message again as a new one.

Fluux sends some OMEMO messages without content on its own: one to confirm a device's key exchange, and one after every 53 messages in a row from a device you have not answered, which renews the encryption keys. They go to your own devices and to a contact's devices that Fluux would encrypt to, never to a refused device or to someone you have not allowed to see when you are online, and only in response to a message received live. The contact's server and devices can tell from them that this device is online.

When both methods are available, Fluux prefers OMEMO unless you verified the contact with OpenPGP and no verified OMEMO device can currently receive the message. The chat notes the change of method. Saved Messages sealing still uses OpenPGP only.

## Reference

| Specification                                                                | Role                                                    |
|------------------------------------------------------------------------------|---------------------------------------------------------|
| [XEP-0373](https://xmpp.org/extensions/xep-0373.html) OpenPGP for XMPP       | Encrypted message format, key publication, backup       |
| [XEP-0380](https://xmpp.org/extensions/xep-0380.html) Explicit Encryption    | Hints to clients that a stanza is encrypted             |
| [XEP-0420](https://xmpp.org/extensions/xep-0420.html) Stanza Content         | Authenticated envelope used inside the encrypted blob   |
| [XEP-0163](https://xmpp.org/extensions/xep-0163.html) Personal Eventing      | Distributes your public key and encrypted backup        |
| [XEP-0363](https://xmpp.org/extensions/xep-0363.html) HTTP File Upload       | Transport for file attachments                          |
| [XEP-0454](https://xmpp.org/extensions/xep-0454.html) Encrypted Media        | AES-256-GCM scheme reused for encrypted file attachments |
| [XEP-0066](https://xmpp.org/extensions/xep-0066.html) Out of Band Data       | Carries the file URL in encrypted messages              |
| [XEP-0446](https://xmpp.org/extensions/xep-0446.html) File Metadata          | Original filename, size, mimetype, encrypted with body  |
| [RFC 9580](https://www.rfc-editor.org/rfc/rfc9580) OpenPGP                   | The underlying cryptography (via Sequoia-PGP)           |

## When an OMEMO 2 message did not include this device

If Fluux shows **Device not included**, the sender did not encrypt the original message for this device. Reopening the chat or downloading its archive cannot add the missing key. Read the message on a device that can already open it, or ask the sender to verify this device and resend the message with fresh encryption.

## OMEMO device trust

Fluux shows an OMEMO 2 name only when the device’s published bundle verifies the name’s signature. A signed name does not make the key trusted; compare the fingerprint when you verify a key.

Enabling OMEMO publishes this installation's device ID and a bundle for each version, using the same identity. **Turn off OMEMO**
withdraws only this installation's device ID and bundles from both versions, keeping its local keys and trust.
**Remove** on another own device edits the account's list and refuses the
fingerprint Fluux showed, if available. **Trust** lifts that refusal without
adding the device back to the list. Removing a lost device cannot wipe it or
recall messages it already received; revoke its account access. If OMEMO is
unavailable or off, Remove edits only the list.

The OMEMO plugin keeps trust separately for each account owner and key fingerprint, including
for your own other devices. A decision applies on both lists. A device becomes Inactive only when it is absent from both lists. Before you verify a contact, it can accept a new
key by blind trust when it is first used, not when it appears in the device list.
After verification, new keys wait for your decision. A
known device that changes keys waits too, even if you have never verified it.
Fluux remembers the old key’s decision while the replacement is active.
If the device leaves both lists and returns with a superseded key, Fluux
requires a new decision before encrypting to it. An explicit refusal stays
in effect. A key already waiting stays held when the last
verified device leaves.

To verify a contact's OMEMO device, open their **Security details** and choose
**Trust** on its row. Ask the contact to show the fingerprint on that device
using a channel you already trust. Compare the full fingerprint and choose
**Fingerprints match, verify** only if it matches exactly. Fluux names the
selected device and displays its ID and OMEMO version when available. It can
show your own fingerprint for the contact to check, but you can compare
theirs even when yours is unavailable. OMEMO does not use the OpenPGP short code.

**Don't trust** explicitly refuses a fingerprint. Renumbering the device does
not lift that refusal. An ordinary departure and return with the same
unchanged key preserves its decision.
**Inactive** means a successful read of both device lists found the device
on neither list. Fluux ignores notifications marked as delayed or replayed.
Other valid list notifications invalidate pending sends and trigger a fresh
check of both lists before Fluux records a departure or return. The plugin keeps the departure time and shows
its fingerprint and decision; it does not send anything to the device. A list
error or a missing key bundle does not mark a device inactive. If a contact
with stored trust has no eligible device, the plugin blocks an automatic
plaintext fallback, including when it cannot read the device list. If the list
cannot be read, Security keeps the saved decisions visible and offers a retry.

On disconnect, the desktop invalidates pending device lookups and attachment
routes. After reconnect, Fluux reads both OMEMO lists for the contact and its
own account before encrypting. It can discover withdrawals even if the server
never replays a notification. Stored fingerprint decisions survive the outage.

If a list request times out or the service is temporarily unavailable, Fluux
retries discovery twice, waiting 250 ms and then 750 ms between attempts.
Each attempt reads both lists again. If discovery succeeds, the pending send
continues automatically. A persistent failure, an access denial or another
disconnect stops the send. Fluux does not queue it for later delivery.

Concurrent sends to the same contact share pending device discovery and its
retry delays. Fluux processes them in order and rechecks the route before
each encryption. A contact waiting for discovery does not block other chats.

The plugin does not age out trust decisions, held keys or sessions. It drops
only the listing for the oldest undecided inactive devices beyond five per
contact, keeping their IDs and fingerprints. The library consumes one-time
prekeys after authenticated use and keeps at most 1,000 skipped message keys
per session, oldest removed first. Keys of messages read from the archive count
towards that limit. One message can be up to 25,000 ahead of the last one read,
so a session left far behind can catch up. A retained session can still decrypt a late archive message
after a device leaves or you accept and use a replacement key. Erasing all
local OMEMO data requires choosing **Erase local OMEMO data** for the account
and confirming the warning in Settings. You may then lose access to unread
messages. A normal logout does not erase OMEMO keys.

### Sessions that stop working

Two devices can lose track of each other's session, for example after one is restored from a
backup. Its messages then stop opening. Fluux starts a new session with that device after three
different live messages in a row fail to open. Archive, delayed and retried messages do not count,
nor does a message that its session opened but whose content was changed. A device with no session
at all gets one after the first message.

Anyone able to deliver a message can fake such a failure, so:

- failures alone replace a session at most once a day per device;
- the replaced session still opens messages sent before the other device answered on the new one,
  for up to an hour after that answer;
- the new session uses the identity key already known for the device, and trust does not change. A
  device you refused, or whose key waits for your decision, gets nothing.

A new session is announced with a message, so this is skipped for a sender who may not see your
presence; your next message to them starts the new session instead. You can also start one with
**Reset session**, next to the device in the contact's security details or in your own list of
OMEMO devices. Messages that already failed stay unreadable.

Two devices that start sessions at the same moment settle on one of them. If a device starts over
again after its start lost, Fluux accepts the new one: the other device may not be able to use ours.
It may also not have heard of ours yet, so until it answers on the new session, and for an hour
after, Fluux still opens what it sends on ours.

A legacy OMEMO client can start a new session and then return to the previous one after receiving a
message that was still in flight. Fluux can read replies on the previous session for up to an hour
after accepting the new one. Fluux sends its own replies on the new session.

### If Fluux stops while reading a first message

The first message from a device starts a session and uses up a one-time key. Fluux deletes that key
last, after saving the session and the trust record. If it stops before that, for example in a crash,
the message still opens once when the server delivers it again. The key is deleted then, or with the
next message read from that device.

### Devices that stop offering OMEMO 2

A server controls the device lists, so it could hide the OMEMO 2 list to make Fluux use the weaker legacy
version. Fluux remembers each device and key it has seen with OMEMO 2, from a device list or from a
message that device encrypted. If the device is later listed for legacy OMEMO only, Fluux sends it
nothing, even if you verified it. Your other devices and the contact's other devices still receive
messages. If no device is left, the message is not sent.

This can also happen for an ordinary reason, for example if the contact went back to an older app. Ask
them through a channel you already trust, then choose **Allow the older OMEMO version** on the device in
their **Security details**, or in **Settings → Encryption → OMEMO** for one of your own devices. This does
not change whether you trust the key. It applies to that key only, and ends when the device offers OMEMO 2
again. Fluux then uses OMEMO 2 without asking.

Fluux still reads legacy messages from such a device. It cannot detect a device whose OMEMO 2 support was
hidden from the start.
