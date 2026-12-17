# Changelog

All notable changes to Fluux Messenger are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.19.1] - 2026-12-14

### Added

- Desktop and mobile: open About TLS levels under Connection for a guide to the security levels, or About minimum levels below the minimum picker to see what each choice accepts. The guides explain the connection to your server, not message encryption, without changing your settings
- Desktop and mobile: new accounts start with Level 1 or higher on builds that support it. You can see the minimum on the sign-in screen without Advanced mode. Existing accounts keep their choices. If a numbered minimum applies, choose No minimum before signing in to a WebSocket address. Turn on Advanced mode to find the picker in Profile › Account. On iPhone, notification previews also honor the account’s minimum
- macOS and Windows: choose Stable or Beta in Settings → Updates. Beta also offers newer Stable releases without changing your choice. Switching back to Stable keeps your installed Beta until a newer Stable release is available
- Pin chats and rooms from their row or conversation menus on phones, tablets and desktops. Pinned chats appear at the top of Messages. Pinned rooms appear first in their own section in Rooms and count toward its total. Pins scroll with the list. The desktop app bar uses the same pins, so reordering its chips also changes their sidebar order. Where the app bar shows, Alt+P (Option+P on macOS) still toggles the open conversation’s pin. The desktop app opens the first nine pins with Ctrl/Cmd+1 to 9. Pins sync across your devices
- Desktop and mobile: Profile settings now show the live connection security level and measured TLS details where available. Over a WebSocket, a secure connection shows an unknown level instead of a guess and a plain one shows Not encrypted; sign-in and encryption negotiation are unchanged. The web version shows no level: over a secure WebSocket it shows Encrypted beside the transport, because the browser does not report the TLS it negotiates, and a plain WebSocket shows Not encrypted
- Desktop: when a server's certificate has an unknown issuer (self-signed or a private authority), the sign-in screen offers Review certificate. Check its fingerprint against the one your server administrator gave you, or trust it on your own answer, and Fluux trusts that one certificate for the account, over native TLS only. If the server later sends a different certificate, sign-in stops and shows both fingerprints; Forget certificate in Profile › Account or on the sign-in screen returns to the usual checks
- iPhone: review a self-signed server certificate at sign-in and verify its fingerprint to trust it for one account. iPhone notification previews honor the certificate that account trusts
- Desktop: Save diagnostics in Settings → Storage → Logs saves one text file with your app and system details and the last 7 days of the log, with chat addresses replaced. Nothing is uploaded
- Desktop: the log now records slow scrolling, long frames on Windows (WebView2) and memory use on Linux and Windows, to help investigate reports of sluggishness

### Changed

- A reply quoting your own message now names you by your published nickname, when you have set one, instead of the first part of your address, and forwarding your own room message quotes the nickname you sent it under
- Fluux uses less processor time while many messages arrive, such as when catching up after a reconnect: it now saves its badge diagnostics at most once a second instead of after every badge decision
- macOS: Fluux no longer imports old individual keychain items at launch. Existing combined secrets still work; if your sign-in was saved only in the old items, sign in again. Old items are kept
- macOS: OpenPGP no longer reads old individual passphrases at launch or during recovery, so those items cannot prompt again. If your key depends on one, it stays locked until you restore from a backup or create a new key. Signing in again or creating a new key does not recover encrypted history
- macOS: if your MCP token was saved only in an old individual keychain item, Fluux creates a new token at the next MCP start. Set up your MCP clients again with the new token
- While a file uploads, the message box shows a ring that fills with the percentage without spinning
- The login screen's Advanced mode is now an on/off switch on its own row under Remember me, the same switch as in Settings, with the server field opening right after it
- A search result preview now holds up to 300 messages, then says the earlier ones are in the conversation and offers Go to message. A message request preview shows the newest 300; accepting the request still moves every message to the chat
- iPhone: every screen's colour now reaches the top edge, behind the clock. In landscape, the conversation list stays beside the chat when there is room for both, whatever the model, Display Zoom or text size, and otherwise the list slides over the chat from the Messages or Rooms button. The header is shorter, and the message box stays on one row while you type, so more messages show above the keyboard
- The account menu groups What's New, keyboard shortcuts (on desktop), Report an issue and About under one Help & info entry, with View profile next to Log out

### Fixed

- When you start editing a message, the caret starts at the end and no longer jumps back there after you move it
- Dragging a file over a chat in the sidebar highlights that chat without covering the open conversation. When uploads are available, a paperclip marks where dropping will attach the file without sending it
- iOS: sidebar tooltips no longer get in the way when you tap sidebar controls
- A fresh click or tap opens a sidebar chat after you close its touch-hold menu. Selecting the same chat again while its messages load no longer restarts the load
- If a reconnect fails and you sign in as someone else, Fluux keeps the two accounts’ profile, devices and server information separate
- Your picture returns when you reload Fluux on Settings → Profile and the session resumes
- Editing your profile details or a room's picture now keeps the other information stored with them on the server, including details set by other apps. If Fluux cannot read what is stored, it saves nothing instead of overwriting it
- The picture you publish now carries the fingerprint and size other XMPP apps expect. If you remove your picture on another device, Fluux clears it when the live notice arrives or when it next reads your profile
- Reacting to a message above the newest one no longer pushes the newest message out of view when you were at the bottom of the conversation
- Keyboard Shortcuts, Server Information, updates, avatar editing and previews, and Reactions now open with focus on their heading, preview or selected reaction instead of the close icon. Existing keyboard dismissal and Tab stops are unchanged
- A file upload that stops moving now fails after 60 seconds with a message, instead of keeping the progress ring up for as long as 10 minutes on desktop, and a new Cancel upload button stops an upload at once
- Desktop: waiting more than three minutes on the sign-in screen no longer causes Fluux to reload and sign in a second time
- Desktop: pressing Cancel reconnection beside your account now leaves you on the login screen with your saved details kept, instead of signing you straight back in
- Windows: eligible messages can flash the taskbar and send a notification while Fluux is minimized, without bringing Fluux to the front
- Search results stay accurate when Fluux finishes preparing its search index in the middle of a search, and switching accounts now stops search preparation for the previous one
- Rooms: read positions are no longer lost when someone joins, leaves or changes status in the room while Fluux sends or shows them, or when you switch to or away from the Fluux window as one arrives
- Rooms: messages no longer jump when you return to a window while Fluux rechecks permission to show who has read through a message
- The first message no longer shows over the conversation header's shadow and coloured line when you scroll it under the header
- Last-seen statuses use the correct singular for one week in Arabic, German, Hebrew, Italian and Portuguese
- Desktop: after you switch accounts or servers, a sign-in or reconnect that falls back from WebSocket to a direct connection now goes to the new account's own server, instead of through a connection set up for the previous one
- Signing in with a remembered session now stops when the server cannot prove it knows this device's sign-in token, or answers that token with an unexpected error; Fluux then forgets that token so the next sign-in uses your password, or says in the error that it could not. After a temporary server failure, Fluux keeps the token for the next sign-in
- Rooms: recent discussion history appears in posting order when you join a room without a message archive, even when several messages were posted together
- Rooms: messages that arrive while the connection briefly drops now count as unread after Fluux reconnects, as they do when it stays connected. When the server starts a new session instead of resuming, this applies to rooms that keep a message archive
- Chats open at the first unread message after the position you reached on another device, even when that position is older than the messages already loaded
- Pinned and unpinned chats skip unnecessary server history requests on reopen when the saved read position already covers the synced position
- A direct chat now shows its header as soon as you select it, pinned or not. Messages and the composer wait until Fluux can open at the right position
- Chats: a message you had already received no longer counts as a second unread when the server sends it again after a brief disconnect
- Web: a crashed tab can recover messages it was still receiving. Messages already saved no longer come back as unread when the resumed connection later ends
- File cards and the notice in replies with no original message now use the language you selected in Fluux
- Signing in with a password over SCRAM now checks the server's proof that it knows your password. If the proof is wrong or missing, Fluux stops and says so instead of connecting
- Previews of closed polls and of attachments without a file name, and a contact's idle time, now appear in your language instead of partly in English
- Rooms: when you remove a message and also ban its author, the ban is sent only once the removal succeeds, and a failure stays visible in the dialog instead of being lost
- Closing a dialog returns focus to the control that opened it right away, and the fading dialog can no longer catch a click or take focus back
- macOS: a window that was maximized when you quit Fluux now returns to its earlier size and place when you unmaximize it after relaunch
- Linux desktop: search results no longer wait on the app redrawing its panel shadow while the search runs
- When you copy several messages, the date headings use the language and date format you use in Fluux
- Web: Fluux now prepares offline access on the first online visit in a fresh Chromium profile
- XMPP console: Enter and Space open or close the selected packet once per keypress, and Server Information keeps keyboard focus when it opens
- Desktop: after you press Update Now, Tab stays inside the update dialog while the update downloads and when Restart Now appears
- **Windows installer warning:** The MSI and NSIS installers are not Authenticode-signed. Windows will show an unsigned-publisher warning. Fluux still verifies Tauri updater signatures for both installers.

## [0.19.0] - 2026-11-30

### Added

- Saved messages: keep any message in a private list stored on your server, so it follows you to every Fluux session. While OpenPGP is on, saved messages are encrypted to your own key; without it, plain messages keep their text and encrypted ones keep none
- Forward a message, with its photos and files, to any contact, chat or joined room, and add an optional comment. A message from an encrypted chat can only be forwarded into another encrypted chat
- Search filters: narrow results by sender, date, or content such as images, links, files and polls, without learning any syntax
- Jump to date: open a chat or room at the first message of a day, from a calendar-marked day pill or the conversation menu
- Drafts in the quick switcher: find chats and joined rooms with unfinished text and pick up where you left off. Drafts stay on this device
- Small private rooms can show who has read through each message. Sharing is off until you turn it on in a room's details, and you only see other people's positions there while you share yours. It is limited to verified, unlisted, members-only, non-anonymous rooms below 20 occupants and excludes encrypted messages. The room archive may retain this metadata
- OpenPGP: once you have verified a contact, a new key they add receives nothing until you trust or verify it. If all their keys are waiting for your decision, Fluux sends nothing, files included. Security details now list every key and what you can decide about it. Contacts you never verified are unaffected
- Encryption settings now tell you when your OpenPGP server backup was replaced by another device or is missing part of your key. They also list the OMEMO devices on your account and let you remove one; Fluux does not use OMEMO itself yet
- xmpp: links now act inside Fluux, and nothing is sent or joined until you press the button. You can also copy a link to an archived room message and open one to jump straight to it. Sharing sends the link, never a copy of the message
- Rooms: a new Off notification level silences a room while Fluux is open, mentions included, and follows you to your other Fluux sessions. Push notifications that arrive while Fluux is closed are not silenced yet
- Right-click a message to open Fluux's own menu, with quick reactions and actions for selected text, links and images. Shift with a right-click still gives you the browser menu
- Drop a file on a conversation in the sidebar to add it to that conversation's composer. Nothing is uploaded until you press Send

### Changed

- Fluux has a refreshed look: the conversation floats inside a frame formed by the icon rail, sidebar and app bar, and everyone's messages share one flat layout, without a tinted bubble for your own. Sidebar rows leave more room for names
- Settings, contact profiles and the server overview now group their rows in cards. Room settings are a wide dialog with a list of sections
- Invite, room management and saved messages are now in the conversation's ⋮ menu. Your profile, presence, status message, What's New and Log out share one account menu at the bottom of the sidebar, also opened with Alt+Y
- Aurora is retuned in light and dark modes, and accent choices are easier to read in every built-in theme. An accent you picked before this update now follows it instead of keeping its old shade
- Capital I and lowercase l now look different everywhere in Fluux, so look-alike names such as Ilia and llia can no longer pass for one another
- Reply previews in conversation rows, the command palette and notifications now show what the sender wrote instead of repeating the quoted lines

### Fixed

- Reconnecting is more reliable: messages sent as the connection drops are resent once or marked not delivered with Retry, and long sessions no longer get cut off by strict servers
- You are no longer signed out at the next reconnect after changing your password, or when reloading Fluux on an HTTP page where the browser does not provide Web Crypto hashing
- Fluux no longer silently falls back to plain text for a contact whose key you refused or have not decided on, and an OpenPGP verification you removed can no longer come back when two of your devices update your verified contacts at once
- Fluux now rejects message copies and archive results that do not come from your own account or the archive it asked
- Resuming a session no longer joins a room that exposes your real address before you confirm the warning, and replies no longer reveal the private name you gave a contact
- People on servers named chat., muc., rooms., conference. or groupchat. are no longer mistaken for rooms, and private room messages no longer appear in a one-to-one chat for the room's address
- Saving a room bookmark no longer restores old data, resets notifications, changes your nickname or erases another app's settings
- A failure in one part of the window no longer takes down the whole app, and Fluux no longer hangs when another tab holds an older local cache
- Search on server now works with servers that advertise archive full-text search, such as ejabberd with a MySQL archive, and deleted conversations no longer appear in search
- You can now reply to the latest message in a chat or room, where the Reply action used to be missing
- Messages keep following while you hover, and scrolling to the latest message now reaches the very bottom
- Large contact lists open and filter faster, with exact matches first
- Keyboard and screen reader use is fixed in dialogs and contact pickers
- macOS: a file pasted from Finder now attaches as the original file instead of an image copy
- iOS: links, widget rows and room Siri suggestions now open the right place when Fluux was closed

## [0.18.3] - 2026-11-16

### Added

- Badge diagnostics now record anonymous local decisions automatically, including decryption, unread counts and native badge results. Export them separately from the XMPP console when investigating a missing badge; nothing uploads automatically
- macOS: a native desktop widget lists unread conversations with names, avatars, counts, mention markers and times, without message text. Clicking a row opens the conversation; an old saved list is marked when Fluux stops updating it
- iOS: a new widget shows your unread conversations on the home screen. The lock screen shows the unread total. Tap a row to open that conversation. Message text is never shown
- macOS: message notifications now show who wrote to you, with the sender and room details. They look like those of other chat apps

### Fixed

- OpenPGP: importing a key file now checks that your server backup matches it. You see a clear status when the backup is not confirmed, and a warning before you replace it. Rotating a key refreshes the backup and gives you a new code
- macOS: Fluux cleans up old keychain copies without asking for access again. Copies that differ are kept, so you never lose a secret
- macOS: a keychain prompt waiting for your answer no longer blocks saving other secrets, such as your credentials, MCP token or encrypted OpenPGP key
- iOS: room notifications show the room picture. The room name stays first, with the sender above the message
- Scrolling up in conversations and rooms no longer jumps or skips messages when Fluux corrects its size estimate for older messages, for example after a long run of your own short replies
- Scrolling back through a very long conversation or room no longer gets stuck or returns to the newest messages once you go past the latest 5,000 messages, so you can read back to the start
- In long conversations and rooms, the messages you are reading no longer jump away when older messages finish loading while your pointer rests on a message or you keep scrolling
- Reading stays put when a conversation or room grows, when media finishes loading, and while you keep scrolling. On iOS, pulling past the end of a conversation while it grows brings you back to its newest messages when you let go
- When the message box grows as you type a longer message, the latest message stays visible above it, in conversations and rooms
- A reaction added to the last message now shows right away, even while your pointer rests on that message or you use it from the keyboard
- macOS: reading a conversation or room now also clears its notifications that arrived before Fluux was last restarted
- iOS: the app icon badge now shows Fluux's own unread count as soon as the app is open and connected, instead of keeping an old saved number until the archive catch-up ends
- iOS: the unread widget now asks the system to refresh itself about once an hour and re-reads its list, instead of relying only on redraw requests from the app
- When the system keychain is locked or unavailable as you sign in with Remember me, Fluux now tells you your password was not saved instead of failing silently. On Linux, a keyring still locked at startup no longer makes Fluux forget your saved password, so the next start with the keyring unlocked signs you in
- Changing your password no longer reports a failure when the server accepted the new password but the system keychain could not save it. Fluux now tells you the new password was not saved, and the next start no longer tries the old saved password

## [0.18.2] - 2026-11-05

### Added

- macOS: when your OpenPGP key can no longer be unlocked, Fluux offers to restore it from your server backup or a backup file. The same recovery is available from Encryption settings. You confirm the account and the full key fingerprint before anything is saved, your existing keychain items and backup files are kept, and messages waiting to be decrypted show their text once the restore is done
- macOS: if your OpenPGP key stays locked because the keychain refused access and you have no backup, Fluux offers an advanced option to ask macOS again, in Encryption settings or in the recovery choice it shows. Fluux asks only when you press its button, and it unlocks the same key without creating a new one
- iOS and iPadOS: drag down on a conversation to hide the keyboard, in the app and in Safari
- iOS: on iPhone Duo held half open, Fluux arranges itself around the fold. In landscape, the conversation list sits on one side and the chat on the other; in portrait, messages stay above the fold and the message box below it, leaving room for the keyboard

### Changed

- Room notifications show the room name first, then the nickname of the person who wrote the message, now on iOS as well as macOS. On iPhone, room push alerts use the app icon. In-app room banners on the web and iOS show the room picture or # fallback, with the sender above the room name and message, and combined browser message counts show the room name instead of the latest sender
- iOS: Fluux asks the server to keep a disconnected session resumable for up to 24 hours, so it can pick up where it left off after a long time in the background. On every platform, Fluux follows the duration your server actually grants and no longer tries to resume a session the server has already closed

### Fixed

- Room history stays readable while you join a room: only the message box is replaced by a joining status. Reopening a room no longer shows the cached-history warning or asks you to join while it is already rejoining, and a failed join brings back the join button
- On desktop, new messages no longer move the message, action buttons or menu you are using. Typing resumes following new messages if you were following before, unless a menu is open, and the jump-to-latest button stays hidden while a message menu is open
- Scrolling up in conversations and rooms no longer jumps backward when messages above the view become shorter, and private messages in rooms no longer make the messages around them jump as you scroll. On iOS, your reading position also holds when you pull past the top or bottom and when you lift your finger
- When a delayed message arrives while older messages are still loading, the messages you are reading no longer move, whether it lands above them or, after you scrolled during the load, below them, including when you are partway through a long expanded message
- iOS: the jump-to-latest button and the Home key now take you to the latest or oldest loaded message even while the list is still moving after a swipe
- A Fluux window that is minimized or otherwise not visible no longer marks messages as read or holds back their notifications
- Encrypted messages that arrive before Fluux has the sender's key now show their text once decrypted, instead of staying encrypted
- Scrolling back now reaches older history even when the server archive holds long stretches without visible messages, and edits to older messages still appear once those messages load
- iOS: tapping a Siri suggestion to send a message to a contact now opens that conversation, instead of leaving Fluux on the screen it was showing. A suggestion for a room does the same while Fluux is running in the background
- Typing right after picking a mention no longer moves the cursor back
- The message box no longer sends the same message twice, and a message that fails to send stays in the message box so you can try again. Errors when sending, editing or deleting a message now each have their own wording, in every language
- iOS: notifications keep the message text when the preview cannot be prepared in time, and the generic wording follows the app language
- macOS: if Fluux stopped in the middle of restoring an encryption backup, it puts your previous key back at the next launch instead of leaving encryption locked
- macOS: refusing or failing one old keychain item during the first migration no longer blocks your other saved secrets. Fluux keeps the readable items available and does not repeat the full migration on every call
- macOS: a startup display check now offers native Restart Fluux, Copy diagnostics and Quit controls if Fluux cannot display, with at most one automatic recovery attempt and no clearing of saved data
- Forgetting your OpenPGP key while Fluux is still unlocking, importing or rotating it now waits for that work to finish, so a key can no longer be saved with the passphrase being deleted

## [0.18.1] - 2026-10-28

### Added

- While Fluux is reconnecting for more than two seconds, the open conversation or room shows the connection step ("Reconnecting in 5s", "Connecting...") under its name, and so does the list title on narrow screens
- After reconnecting, the open conversation's header briefly says it is fetching missed messages, then shows a small icon next to the status or topic until they have arrived
- When the Fluux window is focused, a message in another conversation, or a room message that would notify you, shows a Fluux banner instead of a system notification. Tap it to open the message. When Fluux is not focused, system notifications work as before. Turn the banner off with "Show banner" in Notifications settings

### Changed

- The push server component was updated for better compliance with Prosody

### Fixed

- A room whose picture no longer loads now shows the # tile in the Rooms list, like the Messages list and room header, and rooms keep their picture after long reconnects, on any server
- The message box no longer promises that messages will be sent on reconnection while sending is paused: it now says you can send once you are back online
- New-message dividers include all unread messages when new messages arrive after scrolling an unfocused room or chat
- Scrolling up while a message above you finishes loading no longer snaps the conversation or room back to where you were a moment earlier
- In long conversations and rooms, older messages that finish loading just after a delayed message arrives above you no longer push the messages you are reading out of view
- When older messages finish loading, the messages you are reading stay where you last saw them, even if you kept scrolling meanwhile. On iPhone this includes the bounce past the top of a conversation or room
- The room message box is now a single editor: the caret can no longer drift from the text (seen with inline predictive text on macOS), and @mentions stay coloured while you type
- macOS: saved sign-in, encryption keys and local integrations share one keychain approval after a one-time migration. Existing secrets remain available to the previous release
- Encrypted messages that arrive while your network is briefly down now show their text when Fluux reconnects, instead of "[OpenPGP-encrypted message]"
- Encrypted text files you receive now show their content in the preview and download decrypted, under their real name
- An open conversation you have read no longer keeps an unread badge in the list
- iOS: conversations follow your finger from the start of a swipe, no longer snap back to the bottom while your finger is on it, and messages in unsupported encryption no longer shift the view after opening
- Windows: Fluux no longer shrinks to a tiny window after "Show desktop" or minimizing all windows, and a window already stuck that small opens at a normal size again
- iOS: tapping a notification Fluux showed while running now opens its conversation or room
- iOS: long-press menus in the contact, room and conversation lists are no longer cut off at the bottom of the list
- A member's menu in a room, or a menu in the conversation, room or contact list, no longer disappears when a new message scrolls the open conversation. Scrolling the list the menu came from still closes it. Escape now closes an open menu without jumping the conversation to its newest message. When one overlay sits over another, such as a menu over the image viewer, the emoji picker in the poll window, or keyboard shortcut help over a menu, the emoji picker or the encryption setup dialog, Escape closes only the one on top

## [0.18.0] - 2026-10-20

### Added

- iOS: export a local, content-free notification diagnostic from Notifications settings using the iPhone share sheet. The log keeps up to 200 decisions for 48 hours and clears on logout
- Experimental native iOS support lets Fluux run on iPhone and iPad, with push notifications, system sharing, native file transfers and OpenPGP encryption
- iOS: notifications show contact and room avatars and the text of unencrypted messages, can optionally preview OpenPGP-encrypted messages on the device, and offer a choice of notification tones. Recent conversations appear as suggestions in the Share sheet, long presses and reactions give haptic feedback, and the app switcher shows a blurred cover in the app's theme instead of your conversations. Signing out turns off push for the device and hides that account's content from notifications, and opening the app clears notifications that do not belong to a specific conversation
- iOS: use Siri or Shortcuts to open an existing conversation or room, or check the unread count shown on the app icon without opening Fluux. Requires iOS 16 or later
- iOS: OpenPGP notification previews now start on for every account that has OpenPGP enabled with a usable key. You can turn them off for each account in Notifications settings
- Conversations can be read in a centred column: turn on "Limit conversation width" in Appearance settings and set the column width with the slider. Small windows keep using the full width
- Group chats: whispers to a room member can now carry attachments. Fluux first warns that the file is stored on the server and that the recipient keeps a copy, and shows how long the server keeps it when the server says so
- macOS: share links, documents and images to Fluux from any app through the system Share menu. Fluux opens so you can pick the conversation and send the content
- Notifications for room invitations and voice requests now join contact-request alerts on desktop and the web; contact-request alerts also work in Android Chrome
- On touch screens, you can now see who reacted to a message
- iOS: photos shared from other apps now open in Fluux ready to send
- iOS: large photos are reduced before sharing, with a choice to send the original when it fits the server limit

### Changed

- The search tab is now translated into the selected language, including the "Go to message" tooltip on results
- The new-message divider is labelled with the number of messages actually below it, instead of repeating the unread count of the scroll-to-bottom badge
- Moderation dialogs (single message and bulk) follow the app theme, with clearer selection and hover highlights and consistent buttons
- Joined room avatars now show the unread message count; mentions still have their own badge, so activity is easier to scan in the room list
- Windows: the app bar now serves as the window title bar, with window controls that remain available above dialogs and the image viewer
- Desktop packages, including Flatpak, now use the net.processone.fluux app identifier. Fluux migrates existing local data on first launch; macOS may ask once to allow access to saved keychain items
- Long conversations open more smoothly, even with large blocks of text, and busy rooms no longer stall or crash during message and presence bursts. Catching up on archived history is much faster in conversations with thousands of loaded messages
- The scroll-to-bottom button appears as soon as you scroll away from the latest messages
- Presence indicators are easier to tell apart, including with colour-vision deficiencies: Away is now an orange rounded square and Do Not Disturb a red ring
- Room member lists show absent members under "Offline members", with their count and their owner, admin or member role. Lists with more than 10 offline members start collapsed
- When a WebSocket sign-in fails, the error and connection log now explain which server address was tried and why discovery failed
- Privacy settings now show your server's message archiving setting (everything, contacts only or nothing) and let you override it. Until you do, Fluux leaves your server's default alone
- Fluux saves a password only after the server has accepted it, so a quick reconnection can no longer replace your saved password with an unverified one. Spaces around the account address are ignored at sign-in
- When you reopen Fluux, your conversations stay on screen while the app reconnects instead of briefly showing the login form

### Fixed

- Contact requests disappear when accepted on another device, without needing to accept them again on desktop
- Encrypted (OpenPGP) conversations interoperate better with other clients: using Fluux and Gajim on the same account no longer stops Gajim from encrypting to Fluux, and edits, replies, receipts and read markers sent by Gajim inside an encrypted message now show up correctly instead of as new messages or not at all
- Search: "Go to message" now lands on, and highlights, results buried far back in a conversation's history, in rooms and in direct chats
- Cmd-K finds the conversation you already have open when you search for its contact name or JID, instead of only showing another conversation whose latest message matches
- Unread badges are reliable after reconnecting: conversations and rooms no longer keep a stale or empty badge once their missed messages have been fetched, a room read up to its latest message clears its badge, and a read position from another device that Fluux cannot place no longer blocks unread counts. Messages from ignored room members do not add to unread or mention badges
- A sign-in on a fresh install, a cleared browser or a new machine no longer shows contacts as bare names with missing recent messages, or an empty conversation list
- The last message stays visible above the typing indicator and composer, keyboard scrolling no longer snaps back after a cancelled jump, and selecting a message with the keyboard no longer reflows its text or its quotes
- Messages no longer show a thin gap after a link preview when the same sender follows up, including at larger text sizes
- Native apps now reject connections using compromised eMudhra certificates
- macOS: Fluux no longer crashes when it wakes from sleep while running in the background
- Desktop: attaching or opening files whose names contain non-Latin characters (Cyrillic, for example) works again
- Linux: closing the window keeps Fluux running in the tray under i3 and other desktops that use XEmbed trays
- Contact photos update when a contact removes or changes their avatar, while existing photos survive temporary network failures; Fluux also stops repeatedly fetching profiles that have no photo. Quick successive avatar changes no longer leave an outdated photo, and contacts whose server never answers are no longer queried again on every launch
- Encrypted conversations and rooms keep an accurate last-message preview once messages are decrypted, and stop showing placeholders for decrypted reactions and deletions. Encrypted reactions, edits and deletions that arrive before the sender's key is available are applied once the key arrives, and reconnecting no longer brings back their placeholders or unread badges
- Notifications for encrypted messages wait until the message is decrypted and then show its current text. Web push notifications for encrypted messages show generic text instead of an encryption placeholder
- Deleted messages stay deleted: a retraction now survives an app restart, so a later archive sync cannot bring the text back into the conversation or into search, and text left over from messages deleted in earlier versions is cleared from the local cache
- Group chats: a message from someone who reuses a nickname freed by a departed member is no longer swallowed by that member's deleted message, and the new-message count no longer includes messages removed as spam
- When history has more than one gap, each gap in the loaded conversation or room can now be shown and filled separately instead of silently leaving messages missing
- When another client reuses a message ID, both direct messages remain visible and searchable, and editing or deleting one no longer affects the other
- Conversations with reply quotes no longer crash from repeated layout updates, and quotes stay inside their message bubbles
- Moderators now see when a room leaves a voice approval unanswered and can retry or dismiss the request
- An archived conversation returns to the conversation list when a newer message arrives
- System notifications now stay silent when notification sounds are turned off, and messages the app does not show no longer ring
- Notifications for a conversation you already read on another client are removed, including when Fluux reconnects and catches up on that conversation
- Group chats: messages you send from another device under a different nickname are recognised as yours, so they no longer trigger notifications or count as unread
- Link previews are no longer lost when they arrive while a conversation is in the background or still opening
- Reopening a room with short multi-line messages no longer makes the view jump, and the view stays on the latest message when a message above it changes
- On narrow screens, the member list offers Whisper again and opens the private composer directly; a long press on a member, conversation, contact or room no longer selects its text

## [0.17.4] - 2026-09-15

### Added

- Moderated rooms: a visitor can now ask for permission to speak, and moderators see the pending requests and can grant or dismiss them. A request left unanswered can be sent again, and the composer unlocks only once the room confirms the new role
- Group chats: moderators can clear a flood of unwanted messages in one pass. "Bulk moderation" in the room management menu lists the loaded messages, filters them by sender or text, and removes the selection for everyone, with progress, a way to stop part-way and a retry for whatever did not go through. The single-message dialog can also pull up a sender's other messages for review
- Group chats: a moderator can mark a removal as spam, and the message then disappears from the conversation entirely — including its quotations in replies and in search results — instead of leaving a deletion notice behind

### Changed

- Opening a room with a long local history is faster, and returning to an older position in a large room no longer freezes the interface while it loads
- Group chats: removing many messages at once no longer slows down as the room history grows

### Fixed

- An unread badge no longer lingers on a conversation you have read: reading the newest message clears it straight away instead of waiting for the window to regain focus, a room drops its mention badge once nothing is left unread, and a badge no longer comes back while Fluux catches up on the archive
- The message action buttons now line up with the message you are pointing at, so they no longer disappear as you move towards them — including just under the "New messages" line and in private replies, in both comfortable and compact spacing
- Windows: dialogs and the command palette are readable again — the conversation behind them no longer shows through, in light and dark themes and with full transparency selected
- Windows: Fluux takes keyboard input again as soon as you come back to it, whether you switch to it with Alt-Tab or restore it from the system tray — no click needed first, and no flickering focus

## [0.17.3] - 2026-09-09

### Added

- Korean joins the supported interface languages, contributed by the community
- Desktop (Windows and Linux): a "Keep Fluux in the system tray" setting, so closing the window either quits Fluux or keeps it running in the tray — and when the tray is off, Storage settings offers a shortcut to the logs folder
- Messages render Markdown strikethrough (~~text~~) alongside the XEP-0393 form that was already supported

### Changed

- Unread counts are now derived from your read position instead of being tallied as messages arrive, so the sidebar, the "New messages" divider, the floating pill and the scroll-to-bottom badge always agree. A conversation left in the background no longer under-counts, opening a conversation no longer zeroes its badge before you have read anything, and the divider stays put while you are looking at it
- Group chats: a room row tooltip now tells you how many messages are unread, and the unread dot and mention badge moved after the timestamp so they line up down the list
- Encryption: a message that cannot be read now says why — a key this device does not have, an invalid signature, or content that could not be parsed — instead of always blaming a missing key
- Fluux now tells you when something failed instead of staying silent: older messages that could not be loaded show a marker above the button that retries, and a bookmarked room that could not be rejoined says why — a password is required, the nickname is taken, the room is members-only
- Opening a conversation now shows a loading indicator and lets you go back while history loads. When an app update needs to upgrade your local history, a progress bar shows how far it has got
- Launching after a long absence and opening a conversation are faster, and Fluux writes less to local storage while it catches up on history. Upgrading local history after an app update is also faster for large archives
- Server administrators can identify Fluux and its platform more easily in session metrics: newly generated resource names start with "fluux-w" (web), "fluux-d" (desktop) or "fluux-m" (native mobile). Existing resource names are preserved

### Fixed

- Your read position now reaches your other devices in the cases where it used to stall: after you reply in a one-to-one chat, in a conversation with nothing currently loaded, and after a first attempt that did not go through. Other clients stop showing a stale "New messages" line and an inflated unread badge
- A conversation whose oldest messages have been removed from the server archive no longer freezes your read position: Fluux could stop publishing it altogether, leaving your other devices months behind
- The "New messages" line no longer comes back every time you reopen a conversation you have already read through, and your read position no longer moves backwards when the last message you read is missing from the loaded history
- A conversation or room no longer keeps an unread badge that reading cannot clear, with no new messages to explain it
- A read position arriving from another device is no longer discarded when it cannot yet be ordered against your own; it is applied once the conversation is opened
- Group chats: a room read elsewhere no longer shows zero unread and no read marker while other XMPP clients show both
- The conversation stops jumping and drifting: closing an image or a dialog with Escape keeps your place, a late-arriving older message no longer pushes a scrolled-up reader backwards in time, returning to a room lands on the position you left, opening a room whose read position predates the loaded history no longer strands you at the oldest message, and Home works right after opening a conversation
- The view stays on the newest message when a late link preview, reaction or attachment makes the last message taller, and when the composer collapses back to one line after you send. Deleting text in the composer also keeps your place, whether you are at the bottom or reading older messages
- The typing indicator no longer covers messages, and its label wraps to two lines instead of being cut off
- One-to-one messages you sent from another device while this one was asleep now come back in the order you sent them, instead of after the replies you have already read
- One-to-one messages no longer overwrite each other in local history when another client reuses a message identifier, and deleting one message no longer removes an unrelated one
- Edited messages keep their latest text when you load older history or restart Fluux, in both chats and rooms. Conversation previews and search results also reflect the current text
- Group chats: a room whose archive starts near the bottom of your local cache no longer claims "Beginning of conversation" and refuses to load older messages
- Group chats: after a reconnect, a joined room no longer sits inert in the sidebar with no preview and no timestamp, and history no longer loads in two visible phases on mobile and the web app
- Group chats: joining a password-protected room now asks for the password wherever you join from — the sidebar, an invitation, or Browse Rooms — and remembers it for next time
- Group chats: hat management stops waiting sooner when the room service does not reply, explains when the command timed out, reports the server's reason when available, and deleting a hat no longer appears to revert on ejabberd 26.01-26.04
- Group chats: messages keep the right avatar after their author leaves the room or the app restarts
- A slow or failed profile lookup no longer leaves an avatar missing for a day or profile details stuck empty for the rest of the session
- Group chats: joining a busy room no longer announces its recent history as new arrivals
- Encryption: OpenPGP keys generated by Fluux can now be imported by Gajim, existing keys are repaired when you unlock them, and Fluux no longer removes your other clients' keys from the shared key list
- Encryption: re-publishing an unchanged key no longer locks encryption behind a reconcile warning, a backup check that could not complete is no longer reported as "no backup", a backup that fails to re-publish during key rotation is now surfaced, and the backup dialog's Copy and Regenerate buttons no longer publish the key behind your back
- Encryption: OMEMO session-setup messages no longer show up as empty bubbles with unread badges in builds without OMEMO support
- Encryption: saving an image from the lightbox or its context menu no longer writes the raw encrypted file to disk
- A retracted message no longer leaves a stray "This message has been retracted" bubble next to its tombstone
- macOS: repeated notifications from the same contact or room keep their avatar
- Desktop (Windows and Linux): clicking a notification while Fluux is running now restores the window and opens the conversation and message it came from, and notification failures are recorded in the log
- Linux: the notification settings button opens the right panel on Cinnamon, KDE, XFCE, Budgie and LXQt instead of doing nothing
- Desktop: quitting from the system tray no longer reconnects on the way out, the window can be resized narrow enough to reach the single-pane layout, and the log file is named so Windows can open it
- Windows: the xmpp: link association now belongs to the installed app rather than whichever build ran last, and returning to the window with Alt-Tab restores keyboard focus
- Composer: a line is no longer clipped mid-glyph, and the caret no longer drifts away from the text in rooms
- A message containing emoji no longer shifts what follows: reply quotes are no longer cut one character short and mention highlights land on the mention, in both directions
- A reaction to a poll or to a message that only carries a file now names what was reacted to, instead of quoting nothing
- Accepting a contact request no longer re-announces the messages they sent you before you accepted
- The contact list in the "New message" dialog is no longer cut off at the bottom of the dialog, and no longer puts a second scrollbar inside it
- A deleted message no longer turns up in search, and it no longer shows its old text anywhere Fluux summarises a conversation — the sidebar, notifications, the command palette and the clipboard all read "Message deleted"
- Removing your profile picture now clears it for your contacts too, instead of leaving your old picture showing in their client
- Switching between Conversations and Rooms no longer flashes the empty state of the tab you are leaving
- Relative dates in conversations, sidebar timestamps and search results now update after midnight, including when Fluux stays open overnight
- Copying several messages at once now includes polls and messages that only carry a file, instead of dropping them — and no longer falls back to a plain copy when the selection was mostly such messages
- Quoted-message and reply cards stay visible when their message is part of a bulk selection, sidebar and search previews keep code spans literal instead of stripping the formatting inside them, and the frosted background of modal panels paints correctly
- Fluux now asks your server where to connect before falling back to its own list of known addresses, so an account on a server whose address changed is no longer locked out. If you were affected and had typed an address into the advanced server field, clear it once and Fluux will find the server on its own
- A password containing accented or non-Latin characters is now sent to the server exactly as you typed it, so accounts that were refused with "invalid username or password" can sign in

## [0.17.2] - 2026-07-21

### Added

- Emoji autocomplete in the composer: type ":" followed by a keyword to complete emoji inline, with arrow-key navigation and Enter or Tab to insert
- The send button responds with a press and glow-pulse animation when a message goes out
- Web (PWA): an unread badge on the app icon, service-worker media caching for fewer re-downloads, and repeated messages from one sender coalesced into a single "N new messages" notification

### Changed

- The new-messages divider and the unread badge on the scroll-to-bottom button now follow your read position, staying consistent with the sidebar and read-marker sync
- Encryption: end-to-end-encrypted attachments now decrypt when you download or save them, not only in the inline preview, so files of every type arrive readable
- Desktop: file uploads and media downloads are handled by native code, making transfers of large files much faster and more reliable
- Updated dependencies (Rust crates)

### Fixed

- Conversation history no longer shows silent gaps: interruptions while syncing the archive are detected and healed from both directions
- History sync: opening a conversation you had already read elsewhere no longer shows an empty history on a new or freshly cleared device — the archive now downloads independently of your read position
- A conversation read on another device now opens at its live edge instead of an outdated saved scroll position after multi-device sync
- Encryption: a leftover unread badge from an undecryptable reaction now clears once its placeholder is dropped
- Web (PWA): an update already downloaded but parked is now applied automatically at launch instead of trailing the deployed build indefinitely
- Clicking a reaction notification now always jumps to the reacted message
- Reopening a conversation no longer re-posts a notification for a message you have already seen
- An encrypted message with no readable content stays silent until it is decrypted, instead of posting a blank notification and playing a sound
- A delayed message (an offline replay or a catch-up copy older than what you already have) no longer drags the sidebar preview back to older text, in both 1:1 chats and group chats
- The sidebar keeps its scroll position when conversations reorder during catch-up
- Authentication: a wrong saved password no longer triggers an endless keychain retry loop
- Connecting to a server whose domain contains non-ASCII characters now works
- Encryption: the key-backup passphrase is now used exactly as displayed, so backups restore in other XMPP clients; older backups still open and are healed to the portable format on restore
- Desktop: downloading an update no longer risks freezing the app while showing progress
- Linux: fixed a performance issue when many new messages arrived at once
- Group chats: the public room directory no longer lists duplicate rooms and no longer pulls in results beyond your server's directory
- Group chats: a room notification banner no longer reappears when the room is reopened
- Group chats: removed a redundant tooltip on the room header title
- The quoted-message and reply cards stay visually distinct when a message is selected
- Your own message group re-fits its width once an image inside it finishes loading
- The typing indicator is vertically centered between the last message and the composer
- Group-chat unread dots and mention badges now sit after the timestamp as vertically aligned activity indicators
- macOS: the traffic-light window buttons stay centered in the app bar
- Web: the notification permission card in Settings uses platform-neutral wording instead of "Desktop Notifications"

## [0.17.1] - 2026-07-13

### Added

- New "Pure" theme optimized for OLED and e-ink displays: flat, high-contrast chrome in pure-black and pure-white variants
- A "Play notification sounds" toggle in Accessibility settings, so incoming-message sounds can be turned on or off
- Group chats: slash commands in the composer, including /nick to change your nickname (reflected in the occupant list and timeline)
- Group chats: joined rooms now show a typing indicator in the sidebar, but only when a caught-up room lights up — busy or unread rooms keep their badge instead
- Copy a link from any message using right click menu
- Group chats: view a room's full topic from the Room Info modal

### Changed

- Group chats: redesigned catch-up and read-state handling so a room no longer discards your read position on launch, adopting the standard last-read anchor used by other modern chat apps
- Encryption status now uses a shield, while a lock is reserved for content that cannot be read — the two metaphors are applied consistently across the chat header, message indicators, composer reminder bar, and security panel
- Consecutive messages you send hug their content and form clean rectangular groups
- Aurora refinements: gradients harmonize with your accent color per theme, a subtler typing-indicator shimmer, a room-header hairline, a light-mode send button, and refreshed login and app-icon artwork
- The command palette surfaces rooms where you were mentioned or whispered at the top, in the "Needs attention" group
- Updated dependencies (sequoia-openpgp and other Rust crates)

### Fixed

- Read markers now sync with other XMPP clients
- A native notification is dismissed when its conversation is read on another device, and read markers synced while a room was inactive are now applied
- Read-marker sync advances correctly when you reach the live edge of a conversation
- Authentication: the saved keychain password is kept after a transient "not authorized" error, so you are no longer logged out on the next restart
- Jumping to a reacted, replied-to, or poll message now works even when the target is outside the loaded window
- Search: the message preview stays centered on the matched message instead of drifting
- Room avatars render as rounded squares instead of circles consistently across the app, including in search and lists
- Scroll no longer repaints or jumps while a group chat catches up its archive, and returning to a room at the bottom no longer causes a one-time content jump
- The jump-to-last-read pill works again after jumping to the present, and the own-message hover toolbar keeps a stable position
- Reduced the oversized gap below the last message and tightened the conversation-header spacing on mobile
- Group chats: an avatar is shown again for a message following a /me action from the same sender; occupant badges stay inline in the members panel; and Quick Chat rooms detect the allow-invites configuration correctly
- Group chats: hardened nicknames against whitespace and invisible-character impersonation
- Group chats: your profile username is now used as the default nickname everywhere you join a room from
- Encrypted conversation previews in the sidebar now heal once their decryption key becomes available
- The room identity modal is centered and no longer pulls focus to its close button on open
- Composer: the encryption lock color matches the rest of the app, the reply accent bar is inset to clear the card corner, and the send icon reverts after a slash command runs
- Typing an @domain.tld address no longer turns into a fake mention
- Link previews: interop-correct OGP fastening with a non-blocking metadata fetch
- macOS: the window title is set so system media controls show "Fluux Messenger"
- Platform-specific settings panels no longer appear on the wrong platform
- Admin: ban and delete are never offered on the signed-in admin's own account
- The message-row hover highlight is more visible, in-body blockquotes hug their longest line, and the sidebar rail activity dot stays inside its button
- Command palette: no border flash on theme toggle, and the Ctrl+K separator shows correctly on non-macOS

## [0.17.0] - 2026-07-06

### Added

- Aurora: a redesigned visual identity is now the default look, with refreshed app icon and logo, display headings, per-person sender colors, softer avatar shapes, frosted-glass modals, and a curated set of accent presets (the previous look is still available as the "Indigo classic" theme)
- Conversation-first navigation: the standalone Events view is gone. Contact and subscription requests, room invitations, and message requests now appear as headed sections inside the relevant lists; Contacts moves to the bottom navigation cluster with a pending-request badge; a message request from someone not in your roster opens as a read-only thread preview with an Accept / Ignore / Block banner; and archived conversations are reached from a toggle in the Messages header
- Redesigned contact detail view: a person-forward hero over a card grid (About, Devices, Groups, Security) that surfaces organisation and role, per-device presence, and roster groups, with fingerprint verification moved into a focused Security detail (a side panel on desktop, full-screen on mobile)
- Command palette (Cmd/Ctrl-K) to jump between conversations and actions, with avatars and density-aware rows, an Unread section that surfaces unread chats and mentioned rooms first, and unread-count badges. The conversation you are already in is no longer proposed
- Web and desktop: a calm, user-triggered "Update available" button in the icon rail replaces the automatic reload when a new version is ready
- Message-list virtualization is now on by default for better performance in handling long conversations
- Read markers now sync across your devices, so a conversation you have already read elsewhere opens at the right position (XEP-0490)
- Desktop: a window app bar with back/forward navigation and affordance
- Reduce-motion setting to minimize animations, which also follows your system preference
- Admin: a friendly server overview dashboard, a usable user list (search, online status, last login), and a mobile admin launchpad
- Floating date header that shows the current day while you scroll through a conversation
- Advanced mode: an in-app toggle that reveals advanced settings and the XMPP console
- Web: opt-in 24-hour passphrase cache so OpenPGP unlock is not required on every page reload
- Login: prefill account details from xmpp: links (desktop) and URL parameters (web)
- Bulk message copy (Cmd/Ctrl-A and shift-click) that works with virtualized message lists
- Sliding-window message history: scroll back through unlimited conversation history instead of a fixed 5,000-message cap, loaded incrementally from the local cache and MAM
- Composer adapts to narrow widths: the text field takes the full row, with secondary controls (attach, encryption, emoji) tucked into a drawer that expands while typing
- Desktop: the native right-click menu (Reload, Inspect Element, …) is suppressed outside text fields on packaged builds
- Archived and unarchived conversations now sync live across your devices instead of only on the next reconnect

### Changed

- Settings are grouped and reordered for easier navigation, with a new Accessibility pane
- Scrollbars are thinner and subtler, with an always-visible thumb
- Consistent focus rings, elevated popover and menu surfaces, and empty-state screens across the app
- The encryption affordance color is unified across the chat header, message locks, and composer
- Reworked reply and quote presentation: recessed quotes and a compact, avatar-less reply chip
- Consecutive messages you send are merged into a single tinted surface
- A command-palette trigger in the app bar has been added as a compact icon button, visually distinct from the sidebar message search
- Sidebar header actions are unified across tabs, and the navigation-tab notification badges are calmer
- A 1:1 contact name in the chat header is no longer clickable: open the profile from the header overflow menu
- Rooms header: Quick Chat is now a dedicated bolt button, and room creation options fold into a single overflow menu alongside Catch up all
- Unread badges across the icon rail and room list follow a two-tier model: red for what needs attention (DMs, mentions, contact requests), grey for ambient room activity
- Admin: the raw ad-hoc command list is replaced by purpose-built screens; the user detail view adds a Ban account action and adopts the shared settings layout; the offline presence dot is dropped from user lists; user/room lists and detail panels are capped to a readable width
- Login screen footer condensed to a single credit line

### Fixed

- Scroll: new messages reliably stick to the bottom under virtualization on WebKit, and returning to a conversation restores where you were reading — including deep in history — instead of drifting in time
- Own outgoing encrypted messages now show their real trust instead of a grey lock
- Group chats: reactions left by ignored users are now hidden
- Group chats: whisper corrections, reactions, retractions, and typing stay private (XEP-0045 §7.5)
- Group chats: rooms fetch their archive on first open after a resumed session (autojoin and bookmarked rooms)
- OpenPGP: expired web passphrase cache is purged at startup, malformed ciphertext is no longer retried forever, and deferred decryption runs after catch-up
- Avatars: animated GIF, APNG, and WebP avatars are frozen so they no longer distract, and the cached MIME type is sniffed from the image bytes
- Typing no longer causes the message list to reflow on every keystroke
- macOS: traffic-light buttons are vertically centered in the window app bar, and the app no longer aborts at startup when it is not launched from an app bundle
- Windows: keyboard focus is restored to the webview after alt-tab
- Contrast and readability improvements across all built-in themes (WCAG AA)
- Empty messages that strip down to a blank body are dropped instead of shown as empty bubbles
- Web: encrypted attachments that failed to decrypt because of a Cache API scheme guard now work
- Login screen centers safely on short viewports
- Keyboard focus is trapped inside modals, the command palette, and overlays instead of leaking to the interface underneath
- Screen navigation now follows a standard browser back stack
- Group chats: after a resumed session, rooms not yet caught up to live are re-synced and autojoined room previews are seeded
- Alt+3 now opens Search following the contacts relocation
- Admin: the main area uses the chat background, and the sidebar scrollbar color matches the main list across themes
- Message list stays pinned to the bottom when the occupant sidebar is toggled, not just on window resize
- Jumping to a message (search results, replies, unread marker, reactions, polls) lands it a third of the way down the viewport instead of flush against the floating date header
- Sidebar: room invitation Join/Refuse buttons no longer overflow the card on narrow widths
- Own-sent encrypted messages no longer show the "[OpenPGP-encrypted message]" placeholder as the sidebar preview
- Clicking a reaction toast now opens the correct room or conversation
- Blockquotes no longer double up their quote cue with an extra serif mark
- Group chats and DMs: the synced read position (XEP-0490) now lands correctly on the very first open of a conversation, not only after reopening it
- Search "go to message" highlight flash restored in virtualized conversations
- Icon-rail unread badges render as full filled circles and stay visible when their tab is selected
- Contact detail and admin overview cards: borders are visible again in dark mode
- DjVu attachments render as a document instead of a broken image, including previously received messages
- Composer no longer shows a spurious scrollbar on mobile Blink browsers
- Web (PWA): clicking a notification on Android now opens the right conversation instead of a blank page
- macOS: reading a conversation dismisses only its own notification instead of clearing all of them
- Admin: room counts refresh after deleting a room, and the Ban account form pre-fills user/host from the selected account
- Rooms are ordered by their last message immediately at launch instead of jumping into place only after being opened

## [0.16.2] - 2026-06-22

### Added

- Touch-friendly mobile and tablet UI: long-press a message to open an action sheet, larger tap targets throughout the app, pinch-to-zoom, and the tablet occupant list as a slide-over drawer
- Login screen now explains TLS and certificate connection failures (expired, untrusted, or wrong-host certificates; timeouts; refused connections) with cause-specific guidance instead of a generic error
- Auto-download media setting (Always / Private only / Never) under a new Privacy category — media in public channels and from strangers is no longer fetched automatically
- Overflow (kebab) menu in the 1:1 chat header with View profile and Archive/Unarchive
- Join Room dialog gains a password field for password-protected rooms
- Warning before joining a non-anonymous room that would expose your real JID, shown once per room
- MUC join and invitation errors now appear in the exportable XMPP console
- Notifications for 1:1 messages that arrived while you were offline, delivered when you reconnect

### Changed

- OpenPGP: a single "Export to file" now produces one encrypted backup carrying a Passphrase-Format hint, so importing it here, in OpenKeychain, or in other XEP-0373 clients picks the right passphrase field automatically; the separate raw private-key export was removed
- OpenPGP: exported key files now include the account JID in their filename
- Already-cached media is shown even when auto-download is deferred, so you no longer re-fetch media you have already seen
- Group chats: surface why a room join fails (password required or incorrect, nickname in use, members-only, banned, full, …) across every join entry point instead of silently spinning

### Fixed

- 1:1 message history was empty on Prosody servers — MAM support is now discovered on the account bare JID as well as the server domain (XEP-0313)
- OpenPGP: import keys exported from OpenKeychain or GnuPG — the passphrase field and public-then-private key payloads are now handled
- OpenPGP: automatically recover when the stored key passphrase no longer decrypts the on-disk secret key, instead of failing encryption with an opaque error after connecting
- OpenPGP: no longer show a false "local trust data may have been tampered with" warning after a benign key recovery, since the certificate and verified peers are unchanged
- Message history: recover stale catch-up cursors and forward-fill gaps so stretches of messages (including your own sent messages) are no longer silently skipped after offline periods
- Link previews: the "Show image" control no longer opens the link when tapped, and now shows the link title
- Own-message sender name now meets WCAG AA contrast in both light and dark themes
- Group chats: reactions, edits, and retractions are hidden in IRC gateway rooms that cannot support them (replies still work)
- Group chats: the "delete for all" moderation action is only offered in rooms whose server supports message moderation (XEP-0425)
- Group chats: @mention pills now match the mentioned person's name color
- Bookmarks added or removed on another device now sync live instead of only after the next reconnect (XEP-0402)
- Sidebar conversation preview no longer stays stuck on an encrypted placeholder after the message is decrypted
- The targeted message or cell is now highlighted while its long-press menu is open
- Conversation context menu is kept within the viewport instead of overflowing the screen edge
- Mobile: fixed dropdown, device-card, search-field, and emoji-picker layout issues, and the desktop hover toolbar no longer appears on touch devices
- Web (PWA): the app reloads automatically when a new version is installed and re-checks on focus
- The new-message marker is no longer placed on replayed history, and the scroll-to-bottom button no longer makes a wasted stop at it

## [0.16.1] - 2026-06-15

### Added

- macOS: clicking a notification now opens the exact conversation it belongs to (native notification routing)
- Desktop: relaunching the app focuses the already-running window instead of opening a second instance
- Linux: quit when the window is closed if the system tray is unavailable, so the app can always be reopened
- Login screen validates JID format locally before attempting to connect
- Enhanced freeze-triage diagnostic probes in fluux.log for troubleshooting

### Changed

- Group chats: skip member-list discovery for rooms that forbid affiliation lists, reducing traffic and avoiding errors
- Group chats: occupant avatar updates coalesced on room join to reduce re-renders
- Empty state screens use consistent icons from the icon rail

### Fixed

- Group chat history: closed catch-up gaps that could silently drop a stretch of messages after long offline periods, with a "load missing messages" marker to recover them (also applied to 1:1 history)
- Connections: race IPv4 and IPv6 addresses (Happy Eyeballs) so a broken IPv6 route no longer stalls connecting
- OpenPGP: publish your public-key fingerprint in upper-case as required by XEP-0373, improving cross-client key discovery
- Presence pills shown in grey while reconnecting instead of disappearing
- Encrypted reactions no longer surface as a blank conversation preview
- Show a "decrypting…" placeholder while the encryption plugin is still loading instead of a blank message
- Opening a contact profile no longer bounces back to the conversation
- Link-preview images retried once before being hidden
- Stream Management: keep sm in stream features unless it was negotiated inline, fixing some reconnection cases
- Desktop: downloading an image now uses the native save dialog
- About dialog width reduced
- Reconnection details (spinner, retry countdown, cancel) moved back to the sidebar status area — the top connection banner made the UI jump on unstable connections
- OpenPGP: fingerprint case normalized in peer-verification trust checks (green lock now reliable across clients)
- MUC occupant avatar preserved across presence updates
- Desktop: system proxy bypassed for loopback XMPP bridge hop to prevent connection failures
- Whisper: allow continuing a whispered conversation from its conversation frame
- Whisper menu action uses correct verb form across all locales
- Reply-quote bubble uses the same sender color as the original message
- Message list: fixed undefined React key on certain message rows
- Reply-quote previews render as nested vertical bars instead of raw quote markers
- Composer resize scroll correction coalesced into animation frame for smoother behavior
- Content ResizeObserver correctly created on same-commit mounts
- Image attachment placeholder reserved in error state to prevent layout shift
- MAM: bodiless encrypted messages from archive surfaced instead of dropped
- MAM: backward-pagination cursor corrected for scroll-up history loading

## [0.16.0] - 2026-06-10

### Added

- OpenPGP end-to-end encryption (XEP-0373 / XEP-0374) — encrypted 1:1 messaging with passphrase-protected key storage and secret-key backup/restore
- OpenPGP end-to-end encryption support in the web version
- Multi-TSK (Transferable Secret Key) handling in the XEP-0373 backup restore flow for accounts with multiple OpenPGP keys
- Mediated private messages in group chats ("whispers", XEP-0045 §7.5) — reply privately to a single occupant, shown as a distinct private thread
- Unread message count badge on conversation avatars
- Connection status banner shown while the app is reconnecting
- Compose messages while offline — they queue and send once you reconnect

### Changed

- XMPP Console hides Stream Management packets by default for less noise (toggle remains available)
- Major render-performance pass: cut store over-subscription across the conversation list, command palette, room config and modals, contact picker, MUC message lists, occupant panel, roster, search, and message rows — eliminating re-render storms during background sync and group-chat presence churn
- Message corrections and reactions no longer attach a duplicate plain-text fallback to outgoing messages (incoming fallbacks are still rendered)
- Simplified Chinese translation updated
- Updated dependencies

### Fixed

- Composer textarea resizes correctly when the window or panel width changes
- Group chat: message corrections (XEP-0308) are attributed via origin-id and limited to the original author
- Fixed UI freezes when search results, reply quotes, or poll results loaded after their row first rendered
- SASL2 inline Stream Management resumption handled correctly; duplicate <enable/> suppressed
- Proxy/auth: forward <open/> from= attribute so SASL2/FAST works through the desktop proxy, plus keychain fallback
- SDK: client-side FAST token cleared on logout to prevent silent re-authentication
- Wake and reconnect resilience: stale-timer detection, DarkWake handling, reload cooldown, and settle-time scaling
- Activity log: subscription events now navigate to the contact profile
- Sidebar user panel: prevent status label truncation
- RTL sidebar lists: truncate Latin names at the end instead of the start
- Blockquote decorative quote marks no longer clipped at the edge

## [0.15.2] - 2026-04-21

### Added

- Right-to-left (RTL) layout support for RTL languages
- Arabic and Hebrew translations (beta quality, please report any error or issue to help improve them)
- Decorative quotation marks for blockquotes

### Changed

- SASL2 user-agent identifier and server-side FAST token invalidation on logout
- Faster reconnection: skip redundant MAM queries on stream-management resume
- Perf: Per-conversation typing and draft subscriptions for smoother list rendering during background sync
- Security updates for several dependencies (brace-expansion, rustls-webpki, tar, rand, serialize-javascript; trust-dns-resolver migrated to hickory-resolver)

### Fixed

- Preserve MUC room state across stream-management resume and interrupted fresh sessions
- Prevent reconnection loops and UI freezes after system sleep/wake
- Keep FAST token rotation working across page-reload reconnect
- Retry FAST token authentication when the server field was initially empty
- Suppress spurious FAST token deletion log message on first login
- Set websocket stream "from" attribute so SASL2 is accepted on compliant servers
- Hydrate outbound stream-management state on resume to avoid ackQueue crash
- Recover Tauri reconnect stalls via native keepalive with proxy fallback
- fetchBookmarks no longer wipes stored room messages on reconnect
- Write live room messages directly to IndexedDB to prevent loss on reconnect
- Restore saved rooms through the connect call so history loads after SM resume
- Skip unnecessary webview reload when the app was hidden but the machine stayed awake
- Lightbox displays the full-resolution original without upscaling past its natural size
- Run discovery calls before the serial session-setup chain
- Recover when post-wake auto-connect stalls after SASL
- Handle superseded connection attempts with a dedicated error class
- Grow reconnect attempt counter past the backoff ceiling
- Probe runtime before reloading on dynamic import failure; auto-reload otherwise
- Fall back to direct URL when the web image cache fetch fails
- Display upload errors in the UI and allow HTTP upload URLs
- Use inert instead of aria-hidden on the scroll-to-bottom FAB (accessibility)
- Use ServiceWorker.showNotification() on web for reliable notifications
- Fix vertical alignment of the message toolbar "more" menu button

## [0.15.1] - 2026-04-06

### Changed

- Skip PEP avatar requests for domains that block PubSub access (reduces unnecessary traffic)

### Fixed

- Blank screen during initial connection sync caused by render loop
- False reconnections triggered by macOS timer throttling after sleep
- MUC MAM catch-up gaps after long offline periods
- Added a temporary button in the rooms sidebar, under the + menu to force catch up all joined rooms.

## [0.15.0] - 2026-03-26

### Added

- Reaction-based polls for MUC rooms with deadlines, custom emojis, close/reopen, unanswered banner, and result visualization
- Full-text message search across all conversations and rooms with local IndexedDB inverted index, prefix matching, and highlighted snippets
- Font size adjustment buttons in Appearance settings
- Theme system with 3-tier CSS design tokens (Foundation, Semantic, Component), theme picker, CSS snippets, and 12 built-in themes (Fluux, Dracula, Nord, Gruvbox, Catppuccin Mocha, Solarized, One Dark, Tokyo Night, Monokai, Rosé Pine, Kanagawa, GitHub)
- Theme import and CSS snippets
- Add reaction and vote summary to the activity log
- XEP-0388: SASL2 and XEP-0484: FAST token authentication for faster reconnection
- XEP-0012: Last Activity — display how long ago offline contacts were last seen
- Full emoji picker (emoji-mart) with dynamic viewport positioning
- Media cache: downloaded images cached to filesystem to avoid re-downloading, with storage management screen
- Per-tab XMPP resources and BroadcastChannel tab coordination for multi-tab support
- Proto-XEP drafts for appearance sync, conversation sync, ignored users, and `@all` mentions
- Unread message badge on scroll-to-bottom button with two-step scroll: first click jumps to new message marker, second click to bottom
- IRC-style mention detection with fallback highlighting in MUC rooms
- Highlight effect when navigating to a specific message from activity log
- Activity log events are clickable and navigate to the relevant conversation and message
- Scoped reaction muting in activity log (per-conversation instead of global)
- Ability to disable push notifications from settings
- Syntax highlighting for code blocks with theme integration
- Expandable code block modal with fullscreen mobile support
- MAM server archive search to supplement local IndexedDB results
- Find-on-page search within conversations (Cmd+F)
- Search rebuild progress UI and empty state improvements
- XEP-0359: Origin-id support for outgoing stanzas
- Global accent color picker with theme-specific presets
- Own nick and avatar use accent color instead of hardcoded green
- Message send slide-up animation
- Particle burst animation on reaction add
- Sidebar view fade-in transition on view switch
- VCard info popover on occupant and member list nicks
- Lazy-loaded syntax highlighting grammars per language
- Web persistent media cache with improved unavailable media UI
- Inline context preview for reaction and vote events in activity log
- Interactive demo mode with guided tutorial, room browsing, mock IQ responses, and admin panel
- Show ignored users section in MUC occupant panel
- Render markdown headings as rich messages

### Changed

- Room sorting by latest message with muted room flag
- Inline reactions limited to 9 with overflow indicator, sorted by count
- Inline hat badges limited to 3 with overflow tooltip
- Reaction tooltips limited to 9 names in large rooms
- Plural-aware "months ago" and "years ago" duration formatting across all locales
- External links now open in system default browser instead of Tauri webview
- Upgraded to React 19 with React Compiler for automatic memoization
- Upgraded to Vite 8 with lazy-loaded infrequent views
- Color `@mentions` with per-user consistent colors / XEP-0392
- Hide reactions UI in chat rooms when disco#info fails

### Fixed

- SM session resumption now properly attempts <resume/> on reconnect
- Draft text no longer leaks to active room on conversation switch
- Message retraction and moderation in MUC rooms
- Avatar falls back to letter display when image fails to load
- Hide typing indicator for ignored users in MUC rooms
- Prevent continuous video flickering on Linux/KDE by stabilizing dimensions
- XMPP Console blanking prevented with restored memoization and virtualization
- Resolve display name via occupant-id when message nick mismatches
- Blank screen on re-login after data clear prevented by resetting URL hash
- Message correction uses replace target ID when original is missing
- Reconnect backoff reset on wake from sleep
- Cached MUC occupant avatars restored across sessions
- More-options dropdown no longer overlaps bottom of chat on last message
- New message marker shown for conversations not yet opened in session
- Header misalignment and sidebar item spacing consistency
- Tauri control characters filtered from text input fields
- Delayed messages skipped when computing MAM catch-up cursor
- Admin user list refreshed after closing completed command
- New messages marker cleared when user scrolls past it
- Wire destroy room button to SDK MUC implementation
- Exclude ignored users from MUC room sidebar preview 

## [0.14.0] - 2026-03-16

### Added

- XEP-0425: Message Moderation — moderators can retract other users' messages in MUC rooms, with moderator attribution and reason display
- MUC room creation, configuration, and destruction support
- MUC room user management: affiliation/role changes, kick, and ban
- MUC hat management UI for room owners (XEP-0317): define, assign, and remove hats via ad-hoc commands
- Per-room ignored user management with server-side storage (XEP-0223)
- RSM pagination support for MUC room browsing
- Contact management dropdown in the occupant room sidebar
- Contact addition button in profile screen
- Occupant context menu on right-click/long-press of nicknames in room messages
- Suppress sound and desktop notifications when presence is Do Not Disturb
- Open external links in Tauri webview popup instead of system browser
- XEP-0054: vCard info display in contact popover (full name, organisation, email, country)
- XEP-0054: vCard editing in profile settings — add, edit, and remove vCard fields (full name, company, email, country)
- XEP-0054: vCard info display in contact profile view
- Avatar lightbox overlay on click in message view
- Full-screen occupant panel on small screens
- Font size setting in appearance preferences
- PEP-based conversation list synchronisation (ConversationSync module)
- XEP-0202: Entity Time — display contact local time in chat header and contact popover
- Display message delivery errors, and offer the options to retry sending the message
- Add modal to join a room using its JID

### Changed

- Improved mobile rendering layout
- Context menus close on scroll for better UX
- Reply arrow moved to avatar column in reply context for better visual alignment
- Dropdown menus aligned to the left on small screens
- Extracted reusable ModalShell, ConfirmDialog, and useNotificationPermission components
- Switched to HashRouter and relative asset paths for sub-path deployable static builds

### Fixed

- Active room not moving to top of sidebar on new messages
- New message marker lagging behind when switching conversations
- Blank window in MUC rooms caused by stale ResizeObserver ref
- Reactions UI disabled in rooms without stable occupant identity
- Lazy loading pagination in room discovery
- Ignored user filtering improved by cross-matching JIDs and occupant IDs
- Notifications suppressed for replies quoting ignored users in MUC rooms
- Native window theme syncing for 'system' mode in Tauri
- Contacts sidebar button alignment
- Navigation stack management to help on mobile
- Chevron rotation logic in RoomHeader
- Modals closing when click-dragging from inside to outside
- Notification lastSeenMessageId not advancing on outgoing messages
- Devices section rendering in UserInfoPopover
- Fallback to occupant JID username when contact JID is unavailable
- Owner showing as moderator in chat view

## [0.13.3] - 2026-03-04

### Added

- MUC room member affiliation discovery for avatars, panel, and mentions
- MUC message history authors included in mention autocomplete
- Session persistence scoped by JID for multi-account isolation
- XMPP Console log batching with increased entry limit

### Changed

- Windows installer defaults to passive install mode
- Keyboard shortcut listener dependencies stabilized
- Stanza-id references enforced in MUCs when available

### Fixed

- SM resumption now detects cache clear and triggers full sync
- Roster subscription refusal no longer creates ghost entries
- Message reactions normalized for consistent reactor identifiers
- Viewport pending reports flushed on conversation switch to avoid stale states
- Reply behavior uses client-generated IDs for chat messages (XEP-0461)
- Unicode normalization improved for MUC nickname mention matching
- Media URLs with special characters in path handled correctly
- Linux keyring uses Secret Service backend for persistent credential storage
- Linux WebKitGTK dmabuf renderer disabled to prevent Wayland crash
- iOS safe area insets for camera cutout and home indicator (PWA)
- Deep link async URI processing errors handled explicitly
- Service worker install and audio notification guards hardened
- Clear-storage event listener made unmount-safe
- Flatpak runtime updated to GNOME 49

## [0.13.2] - 2026-02-19

### Added

- SDK: Connection state machine for more predictable connection lifecycle
- `--dangerous-insecure-tls` CLI flag to disable TLS certificate verification
- SDK diagnostic logging for user troubleshooting, with shortcut to access log file
- Russian, Belarusian, Ukrainian, and Simplified Chinese translations (31 languages total)
- Linux system tray support with close-to-tray functionality
- Mod+Q full quit shortcut on Windows/Linux
- SCRAM authentication mechanism support with browser polyfills and UI display
- Windows drag and drop support

### Changed

- Beta release process for pre-release testing
- Separated SM resumption and fresh session initialization paths
- Optimized active conversation rendering with `useChatActive` hook
- MAM guards to skip unnecessary operations during SM resumption
- Improved connection fallback: proper WebSocket URL resolution and proxy restart
- XMPP Console performance with `useCallback`/`React.memo`
- Reduced MAM traffic on connect
- Use system DNS as default with fallback to Tokio resolver

### Fixed

- Connection error handling with firewall hint for proxy mode failures
- harden shutdown/cleanup flow and add DNS timing logs
- Proxy memory handling with buffer size limits and better stanza extraction
- Reconnection logic and login display optimizations
- Connection error message formatting
- Multiple freeze conditions on reconnect after sleep/network change or server restart
- SRV priority sorting and TLS SNI domain handling
- Room avatar loss when occupant goes offline
- Duplicate messages from IRC bridges in MAM queries
- Avatar blob URL memory leak with deduplication pool
- Status message updates while staying online
- MUC nick preserved on reconnect short-circuit
- Linux logout lockups on proxy disconnect
- Non-fatal errors now keep reconnecting with capped backoff
- WebSocket protocol header compliance (RFC 7395) preventing browser rejection on Windows
- Try all SRV record endpoints on connection failure instead of only the first
- macOS reconnect reliability during sleep and focus events
- Flatpak build updated for system tray support

## [0.13.1] - 2026-02-13

### Added

- Enhanced logging and diagnostics for connection troubleshooting
- Tracing for keychain, idle detection, link preview, and startup operations

### Changed

- Improved XMPP proxy robustness and TCP streaming error handling
- Streamlined avatar restoration logic

### Fixed

- Memory and CPU leaks on connection loss
- SRV flip and double-connect on reconnect after sleep
- Background MAM catchup after reconnection
- New message marker rewinding to earlier position
- Room sorting after connection
- Occupant avatar negative cache handling
- Stuck tooltips on rapid hover
- Room members sidebar state lost across view switches
- HTTP upload discovery on server domain
- Pointer cursor missing on interactive buttons
- Windows code signing

## [0.13.0] - 2026-02-12

### Added

- Native TCP connection support via WebSocket proxy (desktop)
- Clipboard image paste support (Cmd+V / Ctrl+V)
- Clear local data option on logout
- Complete EU language coverage (26 languages)
- Improved Linux packaging with native distro tools

### Changed

- Smarter MAM strategy for better message history loading
- Dynamic locale loading for faster initial load
- Centralized notification state with viewport observer
- Windows tray behavior improvements

### Fixed

- Attachment styling consistency across themes
- Sidebar switching with Cmd+U
- Scroll-to-bottom reliability on media load
- "Copy Image" paste support (only tested with Safari)
- New message marker position on conversation switch
- Duplicate avatar fetches for unchanged hashes
- macOS layout corruption after sleep
- Markdown bold/strikethrough stripped from message previews
- Context menu positioning within viewport bounds

## [0.12.1] - 2026-02-09

### Added

- Time format preference (12-hour, 24-hour, or auto)
- Collapsible long messages with Show more/less
- Negative avatar cache to reduce redundant vCard queries
- Azure Trusted Signing for Windows builds

### Changed

- Skip MAM preview refresh on SM resume (performance)
- File attachment card styling improvements in both themes

### Fixed

- Typing indicators for group chats (room:typing event)
- Socket error handling improved with reduced redundant logs
- Failed media URLs cached to prevent repeated retry loops
- Wide horizontal images limited to prevent thin strips
- Link preview card border softened in dark mode
- Stable IDs generated for messages without ID (prevents duplicates)
- MUC occupant avatar event listener improved
- Autoscroll and input alignment improvements

## [0.12.0] - 2026-02-06

### Added

- XEP-0398: MUC occupant avatars displayed in room participant list
- Message styling for bullet points and support for markdown bold
- Toast notifications for room invites and error feedback

### Changed

- File drag-and-drop now stages files for preview before sending
- XMPP Console keyboard interaction and feedback improvements

### Fixed

- Scroll behavior for typing indicators and reactions
- Performance: improvements
- URL parsing for angle-bracketed URLs
- Profile editing disabled when offline
- Disabled room menu items render at full width
- Missing media files handled gracefully (404 errors)
- Update check no longer auto-triggers when viewing settings

## [0.11.3] - 2026-02-03

### Added

- ARM64 builds for Linux
- Password visibility toggle on login screen

### Changed

- Reply quote border uses quoted person's XEP-0392 consistent color and user's avatar
- MUC rooms now sorted by last message time
- Copy behavior preserved for single message selection
- Show room info in tooltip instead of inline preview
- Standardized release asset names across platforms

### Fixed

- Rooms with MAM disabled no longer fallback to service-level MAM
- Scroll to new message marker when entering room with unread messages
- Emoji picker buttons no longer submit form accidentally
- Own MUC message detection improved for unread clearing
- Double reconnection race condition after wake from sleep
- Restored keychain credentials saving on login
- Android status bar color syncs with app theme
- Mobile layout improvements for e/OS/ and Android
- Image loading no longer proxied via Tauri HTTP plugin
- Date separator and cursor alignment in message list
- MAM catchup reliability improvements
- Sidebar message preview shows correct content
- OOB attachment URL stripped from message body
- Room avatar fetch no longer logs error when avatar missing
- Reply quotes show avatar for own messages
- Quick Chats section spacing in sidebar

## [0.11.2] - 2026-01-31

### Added

- Keyboard shortcut improvements (Cmd+K in composer, better macOS Alt shortcuts)
- Debian packaging and aarch64 Linux support
- Developer documentation (DEVELOPMENT.md)

### Changed

- Command palette selection is now more visually distinct
- Reply quote text size increased for better readability
- Thumbnail resolution increased from 256px to 512px
- Fonts embedded locally (removed Google Fonts dependency)

### Fixed

- Connection stability: fixed reconnection loops and race conditions
- MAM loading race conditions in both chats and rooms
- Wake-from-sleep detection when app stays in background (macOS)
- Scroll-to-original message with special characters in IDs
- Message view alignment when clicking notification to open conversation
- German and Polish translation diacritics
- Reaction tooltip now shows localized "you" with proper nickname

## [0.11.1] - 2026-01-28

### Added

- Background refresh of conversation previews after connect
- Windows system tray with hide-to-tray on close
- Native save dialog for console log export on desktop

### Changed

- Verifying connection status indicator when waking from sleep
- Quick Chat room history is now transient (XEP-0334 noStore hint)
- Linux Flatpak distribution (replaces AppImage)

### Fixed

- XEP-0446 File Metadata for image dimensions (prevents layout shift)
- Room avatar caching restored for bookmarked rooms
- Various cosmetic and mobile UX improvements

## [0.11.0] - 2026-01-26

### Added

- Room MAM detection: rooms supporting message archives skip MUC history (faster joins)
- Loading indicator while fetching message history
- Priority shown in contact profile connected devices

### Changed

- Message toolbar locks when emoji picker or menu is open
- Event-based SDK infrastructure to make the app more reactive

### Fixed

- Tooltips hide immediately when their trigger menu opens

## [0.0.1] - 2025-12-19

### Added

- First commit: Initial XMPP web client with React SDK

[0.19.1]: https://github.com/processone/fluux-messenger/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/processone/fluux-messenger/compare/v0.18.3...v0.19.0
[0.18.3]: https://github.com/processone/fluux-messenger/compare/v0.18.2...v0.18.3
[0.18.2]: https://github.com/processone/fluux-messenger/compare/v0.18.1...v0.18.2
[0.18.1]: https://github.com/processone/fluux-messenger/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/processone/fluux-messenger/compare/v0.17.4...v0.18.0
[0.17.4]: https://github.com/processone/fluux-messenger/compare/v0.17.3...v0.17.4
[0.17.3]: https://github.com/processone/fluux-messenger/compare/v0.17.2...v0.17.3
[0.17.2]: https://github.com/processone/fluux-messenger/compare/v0.17.1...v0.17.2
[0.17.1]: https://github.com/processone/fluux-messenger/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/processone/fluux-messenger/compare/v0.16.2...v0.17.0
[0.16.2]: https://github.com/processone/fluux-messenger/compare/v0.16.1...v0.16.2
[0.16.1]: https://github.com/processone/fluux-messenger/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/processone/fluux-messenger/compare/v0.15.2...v0.16.0
[0.15.2]: https://github.com/processone/fluux-messenger/compare/v0.15.1...v0.15.2
[0.15.1]: https://github.com/processone/fluux-messenger/compare/v0.15.0...v0.15.1
[0.15.0]: https://github.com/processone/fluux-messenger/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/processone/fluux-messenger/compare/v0.13.3...v0.14.0
[0.13.3]: https://github.com/processone/fluux-messenger/compare/v0.13.2...v0.13.3
[0.13.2]: https://github.com/processone/fluux-messenger/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/processone/fluux-messenger/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/processone/fluux-messenger/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/processone/fluux-messenger/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/processone/fluux-messenger/compare/v0.11.3...v0.12.0
[0.11.3]: https://github.com/processone/fluux-messenger/compare/v0.11.2...v0.11.3
[0.11.2]: https://github.com/processone/fluux-messenger/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/processone/fluux-messenger/compare/v0.11.0...v0.11.1
