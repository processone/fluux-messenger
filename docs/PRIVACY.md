# Fluux Messenger privacy policy

[Version française](PRIVACY.fr.md)

Effective date: **5 November 2026**

This policy covers Fluux Messenger for iOS, desktop and the web. Fluux is an
XMPP client developed by ProcessOne. You choose your XMPP account and server;
ProcessOne does not operate that server as part of Fluux. ProcessOne operates
the optional iOS push notification service described below.

Policy operator: **ProcessOne SAS, 168, rue Saint-Denis, 75002 Paris (France)**.

Privacy contact: **[privacy@process-one.net](mailto:privacy@process-one.net)**.

## Your account and communications

Fluux connects to your chosen XMPP server to authenticate and exchange messages,
files, contact information, avatars, presence and account settings. That server
and the servers of your contacts or chat rooms handle the communications you
send. Their operators determine their own storage and retention practices;
ask your XMPP provider about its privacy policy and account deletion.

OpenPGP encryption is available for one-to-one chats. When used, message content
and encrypted attachments are encrypted on your device before transmission;
account and routing information still reach the servers. Group chats are not
OpenPGP encrypted. Public keys and synchronized settings are published to your
XMPP account; if you choose server key backup, the private-key backup is
encrypted before it is uploaded to your XMPP server.

## Optional room read positions

Room read-position sharing starts off until a private server choice is confirmed.
Choose each room separately in its details; no additional Privacy switch is needed.
That account-wide choice follows your updated clients. Old device-local grants
are not uploaded. Older apps may still use their own local choices.
Only focused viewing of incoming unencrypted messages in verified, unlisted,
members-only, non-anonymous rooms with fewer than 20 occupants can share a
position. Direct chats and private messages to a room occupant do not share
these markers.

A marker identifies your room occupant and the message you have read through.
The room and its occupants can see this metadata, and the room archive may retain
it. Turning sharing off stops future updates; it does not remove markers already
stored by the server or other participants. Fluux hides other people’s markers while
your own sharing is off in that room. A failed server save keeps Off suppressed
locally and warns that other devices may still share; a failed local save warns
that reopening may lose that suppression. The server stores only the private
room/key/On-Off choice, never message positions in that preference item.
Private read-position synchronization between your own devices remains separate.
See [room read positions](ROOM_READ_MARKERS.md).

## Optional iOS push notifications

Push notifications require iOS notification permission and support from your
XMPP server. The push setting starts enabled: when permission is granted and
server support is available, Fluux can register automatically. You can turn
push off in **Settings → Notifications** and continue using the app.

During registration, Fluux sends the APNs device token and a randomly generated
installation identifier to ProcessOne's push service through your authenticated
XMPP connection. Your XMPP server supplies your account identity with that
request. The service associates the token with your bare JID (your account
address without its device/resource suffix), and returns a push node and,
where supplied, a registration secret. Fluux passes those registration details
to your XMPP server so it can request notifications for your device. Registration
is renewed on a fresh session or a changed token while push remains enabled.

Production builds use `push.fluux.io`; development builds use
`pushdev.fluux.io`. These identifiers are used for notification
delivery, consistent with the iOS privacy manifest's device ID and user ID
categories, linked to the user for app functionality.

Your XMPP server supplies the notification payload that ProcessOne forwards
through Apple's Push Notification service (APNs). Depending on that server,
the payload can include the sender's address and notification text or a message
summary. Do not assume that push payloads contain no communication information.
OpenPGP preview decryption, described below, happens on the device; Fluux does
not send that decrypted preview back to ProcessOne.

Turning push off while connected asks your XMPP server to stop sending
notifications to this device's registered node. After success, Fluux removes
the locally saved registration and token. This does not send a deletion request
to ProcessOne's push service. Logout disconnects the account and clears login
credentials, but does not explicitly send the push-disable request; clearing
local account data also does not delete the push-service record. Disable push
while connected before logging out if you want to request that delivery stops.
Deleting local data does not delete your XMPP account.

The push service is hosted in France by OVH. It stores only the device token
and your bare JID, together. It deletes both when Apple's push service reports
that the token is no longer valid, for example after uninstalling the app when
a later push attempt reveals this. Otherwise, it stores them for at most one
year after their last use.

## OpenPGP notification previews on iOS

This separate per-account option is on by default, and you can turn it off for
each account in Notifications settings. It does nothing until OpenPGP is enabled
for the account with a usable key; accounts without OpenPGP export nothing.
While it is on, Fluux makes unlocked decryption subkeys, public-key/trust information and an account login credential
available locally to the notification extension in a dedicated shared keychain
group. The snapshot is restricted to this device and accessible after its first
unlock. It is removed when you disable previews, log out or change accounts.

The extension briefly connects to your XMPP server over TLS, authenticates and
fetches recent entries from your account's message archive for the sender. It
verifies and decrypts eligible encrypted messages locally, and can show the text
of an unencrypted one, without publishing presence or read markers. It uses locally cached names and avatars; it does not
download notification avatars. A local ledger keeps message identifiers and
notification/read state, without message bodies or secrets. Entries older than
seven days expire during subsequent ledger activity, so they can remain longer
while the ledger is inactive. Opting out, logout or an account change purges it.

Previews follow iOS **Show Previews**. **Always** can display decrypted text on
the lock screen after the first unlock; **Never** skips preview decryption.
Missing credentials or keys, or failed verification/fetching, can leave a
generic notification. Preview text is handed to iOS for notification display.

## Data kept on your device

Fluux keeps preferences, drafts, account/session information, contact and room
data, message history, search indexes, avatars and downloaded media in local
storage, IndexedDB, browser caches or native app files. Local message and media
caches can contain decrypted content. Some preferences and encryption trust
settings also synchronize through your XMPP server.

On iOS and supported desktop platforms, remembered login credentials use the
system credential store. On Android, Fluux keeps the one remembered login in a
file in its private app storage, encrypted with a key that the Android Keystore
generates and never exports. The file is left out of cloud backups and device
transfers. Logging out or signing in without Remember me deletes it; when
Android reports that the deletion failed, the app says so and no longer uses the
password.
Clearing Fluux's storage in Android settings deletes it together with all other
local Fluux data. Session credentials also use session storage. Native OpenPGP
keys use app files and keychain protection where available; some desktop
systems without a working keychain use a local file fallback with an in-app
warning. Web OpenPGP keys use IndexedDB. These local
stores are not uploaded to ProcessOne's push service.

Logout offers a choice to retain or clear local data. Either way, logout erases
every remembered password from the system credential store, including those
earlier versions saved, as does signing in with Remember me unticked. Windows
cannot list one app's saved passwords, so there Fluux erases those of the
accounts it saved or this device remembers using; a password an earlier version
saved for an account Fluux no longer remembers can remain. Fluux keeps the
addresses of the accounts it saved passwords for, and of the accounts an erase
still owes, in a file in its app data folder, also after clearing local data,
until the erase succeeds. Each saved password carries a number telling when it
was saved, next to the password in the system credential store. The first time
Fluux saves or erases a password after it starts, it reads those numbers from
the passwords it finds, so a logout comes after every password saved before it
even if that file was lost. An erase that waits across a restart removes only
the passwords saved before you asked for it, never one you saved since. When
Fluux cannot tell whether a saved password came before or after an erase,
because it cannot read the password or its number, or did not read it before
numbering the logout, it leaves that password and keeps the erase owed, loading
and saving no password until it can tell. If the store refuses the erase, does not answer in
time, or the app quits first, Fluux stops filling in the saved password and
asks the store again before it next saves or reads a saved password, whenever
the sign-in form opens, or at the next logout; until then it saves no new
password, and says so when you sign in with Remember me. On macOS, if you
refuse the system's request to remove a password an earlier version saved,
Fluux asks again only after it restarts or when you clear local data. If Fluux
cannot keep the erase it owes until it runs, the sign-in form, or the chat view
after you sign in with Remember me unticked, says a saved password may remain
and how to try again. Clearing account data does not erase every shared
avatar/media cache or OpenPGP key; key deletion has its own encryption-settings
controls. Copies on servers or recipients' devices
are outside local cleanup.

The local minimum connection preference, including its bare-account address key,
survives both Clear local data and the app's full local-data wipe. Cleanup must not
silently lower a security requirement; lower it explicitly in connection settings
instead.

On iOS and in released macOS builds, Fluux also supplies conversation identities,
names, room participant nicknames and cached images to the system for notification
display and share suggestions. On macOS, donated communication interactions use
account-scoped hashed handles rather than raw addresses and contain no message
body. These hashes are pseudonyms, not anonymization. macOS may use the
interactions for Siri, suggestions and Focus classification; the system still
receives the existing notification preview.

## Other network requests

- **Files and media:** uploads go to the HTTP upload service discovered through
  your XMPP server. It receives file bytes and upload metadata; encrypted uploads
  use encrypted bytes and a generated filename. Downloads, remote avatars and
  preview images can contact hosts identified by your server or message content.
  Those hosts can see your network IP address and the requested URL. Media
  autoload settings control supported incoming media loads.
- **Link previews:** on iOS and desktop, sending an eligible unencrypted message
  containing a link can fetch that site's Open Graph metadata directly from your
  device. The linked site (and any redirect destination) can see your IP address
  and requested URL even if you do not open the link. Extracted metadata is sent
  to the conversation through XMPP. The web app does not perform this native
  metadata fetch, but may load preview images received in messages.
- **Web notifications:** optional browser push registers a subscription endpoint
  and its encryption/authentication keys with your XMPP server, using the service
  it advertises and the browser's push provider, rather than the iOS APNs
  registration described above.
- **App delivery and updates:** the web host receives requests for the app and
  its assets. Supported desktop update checks and downloads contact GitHub
  release infrastructure. These services can see your IP address and request
  information. Store distribution and TestFlight are provided by Apple under
  Apple's own privacy terms.
- **Desktop automation:** if you enable the local MCP interface and give another
  program its access token, that program can list conversations, read message
  history (including decrypted text) and send messages. The interface is off by
  default; the program you connect controls any subsequent use of that data.

## Analytics, advertising and privacy requests

Fluux includes no advertising or analytics service, remote telemetry reporting,
or automatic crash-reporting integration. It does keep local diagnostic logs
and an XMPP console, which can contain account or communication information.
You can export diagnostic information yourself; review it before sharing. The
desktop apps' Save diagnostics export writes a text file you choose, holding
your system details and the last seven days of the log with chat and server
addresses replaced; it uploads nothing. Room names, nicknames and other text a
log line carries can remain.

For requests concerning ProcessOne's push-service data, contact the privacy
address above. For messages, uploads or account records held by your chosen
providers, contact those providers.
