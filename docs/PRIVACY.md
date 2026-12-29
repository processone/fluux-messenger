# Fluux Messenger privacy policy

[Version française](PRIVACY.fr.md)

Effective date: **5 November 2026**

This policy covers Fluux Messenger for Android, iOS, desktop and the web, including
the Android app distributed through Google Play. Fluux is an XMPP client developed
by ProcessOne. You choose your XMPP account and server; ProcessOne does not operate
that server as part of Fluux. ProcessOne operates the optional iOS push notification
service described below. The Android app has no ProcessOne service of its own.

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

## Android and Google Play

The Android app (application ID `net.processone.fluux`) connects directly from your
phone to the XMPP server of the account you sign in with, over TLS. Fluux does not
create XMPP accounts and has no sign-up screen: you need an account that you already
hold with an XMPP provider, and that provider handles any account deletion
(see [Deleting your data](#deleting-your-data)). ProcessOne does not receive your
messages, contacts, files, address or any Fluux usage data from the Android app.

- **Permissions:** Internet and network state, to connect and to read the current
  network's DNS servers, and notifications, which Android asks you to allow. Fluux
  asks for no contacts, location, camera, microphone, phone or storage permission.
  Files you attach come from Android's own file picker, and the system share sheet
  can hand Fluux one link or file (up to 20 MiB), which Fluux copies to private app
  storage until you send or delete it.
- **Notifications:** this release uses local notifications while Fluux is running.
  It uses no Firebase Cloud Messaging and no other Google or ProcessOne push
  service, so a closed app is not woken by a message and ProcessOne holds no device
  token for Android. The connection closes about 20 seconds after the app leaves
  the foreground and resumes when you return.
- **No advertising or analytics:** the Android app contains no advertising, analytics,
  crash-reporting or Firebase library, and sends no automatic diagnostics. Google
  Play itself reports installation and crash data to the developer under Google's own
  terms, independently of Fluux.
- **Updates:** Google Play delivers updates for installs made through it. The app does
  not check for updates itself on Android.
- **Cleartext traffic:** Android blocks unencrypted network traffic for Fluux, except
  to the phone itself.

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
Clearing Fluux's storage or uninstalling the app in Android settings deletes it
together with all other local Fluux data. Session credentials also use session storage. Native OpenPGP
keys use app files and keychain protection where available; some desktop
systems without a working keychain use a local file fallback with an in-app
warning. Web OpenPGP keys use IndexedDB. These local
stores are not uploaded to ProcessOne's push service.

Logout offers a choice to retain or clear local data. Either way, logout erases
every remembered password from the system credential store, including those
earlier versions saved, as does signing in with Remember me unticked. Windows
cannot list one app's saved passwords alone, so at the first logout or sign-in
with Remember me unticked after updating, Fluux lists every credential saved in
your Windows account once, to find the passwords earlier versions saved.
Windows returns each credential with its secret: Fluux keeps only the names of
its own sign-ins, reads no secret, and clears the list from its memory at once.
When that listing and the erases it led to succeeded, Fluux records it on this
PC and does not list again; if saving that record fails, the next logout saves
it without listing. If Fluux quits during that listing or before saving its
record, it does not list again either: the next logout or sign-in with
Remember me unticked says a saved password may remain and that you can remove
it in Windows Credential Manager, where its name is exactly your account address
followed by `.com.processone.fluux`. Other entries there whose names end in
`com.processone.fluux`, such as your OpenPGP passphrases, are not sign-ins and
should stay. If the listing or an erase failed, or Fluux cannot read or
write that record, in which case it does not list, the erase counts as refused,
as described below, until the next logout or sign-in with Remember me unticked
lists again. From then on, Fluux erases the
passwords of the accounts this device remembers using, and erases an account's
password when you sign in to another account with Remember me. The window hands
each erase to the native part of Fluux, which keeps it. If the store refuses a
kept erase or does not answer in time, Fluux stops filling in the saved
password and asks the store again before it next saves or reads a saved
password, when the sign-in form opens after logout, or at the next logout;
until then it saves no new password, and says so when you sign in with
Remember me. Fluux keeps an erase it still owes only while it runs: if it quits
before the erase succeeds, a saved password can remain until you log out again
or sign in with Remember me unticked. An erase the native part did not take,
because it refused it or did not answer in time, or because the window could
not keep track of it, is not asked for again on a later read, save or reload:
a saved password can remain until you log out again or sign in with Remember
me unticked, and a window that cannot keep track of its erases saves no
password until it can. On macOS, if you refuse the system's request to remove a password an
earlier version saved, Fluux asks again only after it restarts or when you
clear local data. When Fluux could not make sure a saved password was removed,
the sign-in form, or the chat view after you sign in with Remember me unticked,
says a saved password may remain and how to try again; the store can refuse
again. Clearing account data
does not erase every shared avatar/media cache or OpenPGP key; key deletion has
its own encryption-settings controls. Copies on servers or recipients' devices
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
or automatic crash-reporting integration. On Android it contains no Firebase or
Google services library. It does keep local diagnostic logs and an XMPP console,
which can contain account or communication information. You can export diagnostic
information yourself; review it before sharing. The desktop apps' Save diagnostics
export writes a text file you choose, holding your system details and the last seven
days of the log with chat and server addresses replaced; it uploads nothing. Room
names, nicknames and other text a log line carries can remain.

For requests concerning ProcessOne's push-service data, contact the privacy
address above. For messages, uploads or account records held by your chosen
providers, contact those providers.

## Deleting your data

- **On your device:** log out and choose to clear local data, or clear the app's
  storage or uninstall it in your system settings. Android removes everything Fluux
  stored, including the remembered login.
- **Your XMPP account and its server copies:** only your XMPP provider can delete
  them. Fluux cannot delete an account or other people's copies of your messages.
  Ask your provider, or use its own deletion page.
- **ProcessOne's iOS push record:** contact the privacy address above. Android
  keeps no such record.

## Abuse and safety

Fluux does not host conversations: your XMPP provider and the operators of the rooms
you join do, and they set and enforce the rules there. In a one-to-one chat you can
block a contact from the chat or their profile, and in a room you can ignore a participant, a
choice saved to your own XMPP account. These controls act on your own account and view. Blocking is carried out by your XMPP
server, so it works only if your provider supports and enforces it. Fluux does not yet offer a
report button, and ProcessOne cannot remove content held by other operators. Report
abuse to the operator of the room or server, or email
[privacy@process-one.net](mailto:privacy@process-one.net) to tell ProcessOne about
abusive use of Fluux itself, including content involving minors. Fluux is meant for
adults, aged 18 and over, and is not directed at children.
