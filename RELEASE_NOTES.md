## What's New in v0.19.1

### Added

- Desktop and mobile: open About TLS levels under Connection for a guide to the security levels, or About minimum levels below the minimum picker to see what each choice accepts. The guides explain the connection to your server, not message encryption, without changing your settings
- Desktop and mobile: set a minimum connection level for each account, and Fluux refuses to sign in over a weaker connection. It is an advanced option: turn on Advanced mode to see it on the sign-in screen and in Profile › Account. Only the levels this device can check are offered, and a level you saved stays visible and enforced with Advanced mode off. When Fluux refuses, it says why and what can help. On iPhone, notification previews also sign in only when the level is met
- Desktop and web: pin chats and rooms to the top bar from a row menu or the conversation menu, reorder them by dragging or from a menu, and pin or unpin the open conversation with Alt+P (Option+P on macOS). Pinned contacts show their current presence. On desktop, open the first nine pins with Ctrl/Cmd+1 to 9; each pinned tab shows its shortcut if it has one. Keyboard Shortcuts lists the available pin commands together. Pins sync across your devices
- Desktop and mobile: Profile settings now show the live connection security level and measured TLS details where available. Over a WebSocket, a secure connection shows an unknown level instead of a guess and a plain one shows Not encrypted; sign-in and encryption negotiation are unchanged. The web version shows no level: over a secure WebSocket it shows Encrypted beside the transport, because the browser does not report the TLS it negotiates, and a plain WebSocket shows Not encrypted
- Desktop: when a server's certificate has an unknown issuer (self-signed or a private authority), the sign-in screen offers Review certificate. Check its fingerprint against the one your server administrator gave you, or trust it on your own answer, and Fluux trusts that one certificate for the account, over native TLS only. If the server later sends a different certificate, sign-in stops and shows both fingerprints; Forget certificate in Profile › Account or on the sign-in screen returns to the usual checks
- iPhone and Android: review a self-signed server certificate at sign-in and verify its fingerprint to trust it for one account. iPhone notification previews honor the certificate that account trusts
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

- Your picture returns when you reload Fluux on Settings → Profile and the session resumes
- Editing your profile details or a room's picture now keeps the other information stored with them on the server, including details set by other apps. If Fluux cannot read what is stored, it saves nothing instead of overwriting it
- The picture you publish now carries the fingerprint and size other XMPP apps expect, and Fluux stops showing your old picture once it has been removed
- Reacting to a message above the newest one no longer pushes the newest message out of view when you were at the bottom of the conversation
- A file upload that stops moving now fails after 60 seconds with a message, instead of keeping the progress ring up for as long as 10 minutes on desktop, and a new Cancel upload button stops an upload at once
- Desktop: pressing Cancel reconnection beside your account now leaves you on the login screen with your saved details kept, instead of signing you straight back in
- Search results stay accurate when Fluux finishes preparing its search index in the middle of a search, and switching accounts now stops search preparation for the previous one
- Rooms: read positions are no longer lost when someone joins, leaves or changes status in the room while Fluux sends or shows them, or when you switch to or away from the Fluux window as one arrives
- Rooms: messages no longer jump when you return to a window while Fluux rechecks permission to show who has read through a message
- The first message no longer shows over the conversation header's shadow and coloured line when you scroll it under the header
- Last-seen statuses use the correct singular for one week in Arabic, German, Hebrew, Italian and Portuguese
- Desktop: after you switch accounts or servers, a sign-in or reconnect that falls back from WebSocket to a direct connection now goes to the new account's own server, instead of through a connection set up for the previous one
- Signing in with a remembered session now stops when the server cannot prove it knows this device's sign-in token, or answers that token with an unexpected error; Fluux then forgets that token so the next sign-in uses your password, or says in the error that it could not. After a temporary server failure, Fluux keeps the token for the next sign-in
- Rooms: messages that arrive while the connection briefly drops now count as unread after Fluux reconnects, as they do when it stays connected. When the server starts a new session instead of resuming, this applies to rooms that keep a message archive
- Chats: a message you had already received no longer counts as a second unread when the server sends it again after a brief disconnect
- File cards and the notice in replies with no original message now use the language you selected in Fluux
- Signing in with a password over SCRAM now checks the server's proof that it knows your password. If the proof is wrong or missing, Fluux stops and says so instead of connecting
- Previews of closed polls and of attachments without a file name, and a contact's idle time, now appear in your language instead of partly in English
- Rooms: when you remove a message and also ban its author, the ban is sent only once the removal succeeds, and a failure stays visible in the dialog instead of being lost
- Closing a dialog returns focus to the control that opened it right away, and the fading dialog can no longer catch a click or take focus back
- macOS: a window that was maximized when you quit Fluux now returns to its earlier size and place when you unmaximize it after relaunch
- Android: the navigation handle no longer overlaps the message box after the keyboard closes
- Linux desktop: search results no longer wait on the app redrawing its panel shadow while the search runs
- When you copy several messages, the date headings use the language and date format you use in Fluux
- Web: Fluux now prepares offline access on the first online visit in a fresh Chromium profile
- XMPP console: Enter and Space open or close the selected packet once per keypress, and Server Information keeps keyboard focus when it opens

---
[Full Changelog](https://github.com/processone/fluux-messenger/blob/main/CHANGELOG.md) | [All changes](https://github.com/processone/fluux-messenger/compare/v0.19.0...v0.19.1)
