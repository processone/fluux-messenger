## What's New in v0.19.0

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
- Invite, room management and saved messages are now in the conversation's ⋮ menu. Your profile, presence, status message and Log out share one account menu, with What's New, keyboard shortcuts, Report an issue and About in its Help & info submenu at the bottom of the sidebar, also opened with Alt+Y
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

---
[Full Changelog](https://github.com/processone/fluux-messenger/blob/main/CHANGELOG.md) | [All changes](https://github.com/processone/fluux-messenger/compare/v0.18.3...v0.19.0)
