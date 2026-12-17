## What's New in v0.19.1

### Added

- Pin your favourite chats and rooms from their list or conversation menu. Pins appear at the top of Messages and their sections in Rooms, sync across your devices, and also show in the desktop top bar. Use Ctrl+1–9 (⌘+1–9 on Mac) to open the first nine pins in the desktop app
- Control how securely Fluux connects to your server. New accounts on supported desktop and iPhone builds require TLS Level 1 or higher by default. Existing accounts keep their settings. Profile settings show the current level where available and explain what each minimum requires. If you use a WebSocket address, choose No minimum before signing in
- Connect to a self-hosted server that uses a self-signed certificate. In the desktop or iPhone app, choose Review certificate at sign-in and verify its fingerprint with your server administrator. Fluux remembers the trusted certificate for that account and stops sign-in if the certificate changes
- Search for emoji in your app language or in English when writing a message, adding a reaction or creating a poll
- Windows now shows a red mark on the system tray icon when you have unread activity
- On macOS and Windows, choose Stable or Beta in Settings → Updates. Beta also offers newer stable releases. If you switch back to Stable, you will get the next stable release newer than your installed beta
- Press Ctrl+W (⌘W on Mac) in the desktop app to close the current chat or room and return to the list. Your draft is there when you reopen the conversation
- Desktop diagnostics can be saved as one file from Settings → Storage → Logs. The export includes app and system details and up to seven days of logs, with chat addresses replaced. Fluux saves the file locally

### Changed

- Recently opened rooms are quicker to reopen, and busy rooms stay more responsive as messages and typing indicators arrive
- On iPhone in landscape, the conversation list sits beside the chat when there is room and opens over it on smaller screens. A shorter header and single-row message box leave more room to read above the keyboard
- File uploads show their progress in the message box and can be cancelled. A stalled upload stops with an error after 60 seconds without progress
- Find What's New, About, Report an issue and desktop keyboard shortcuts under Help & info in the account menu
- On macOS, Fluux stops asking for access to old, separate Keychain entries. If your sign-in was saved only in those entries, sign in again. If your OpenPGP key still depends on an old entry, restore the original key from a backup to recover encrypted history. A local integration may need a new MCP token

### Fixed

- Reopening a chat or room keeps your place as messages load. If you read further on another device, direct chats open at the first unread message after that synced position
- After a brief disconnect, missed room messages count as unread and replayed direct messages count only once. This also covers rooms with a message archive when the server starts a new session
- Room read positions survive presence changes and switching windows. Edits and reactions to encrypted messages stay out of shared read markers
- Fluux verifies the server's identity proof when you sign in with a password over SCRAM or resume sign-in with a saved token. A missing or invalid proof stops sign-in
- Desktop sign-in and reconnect now use the right server after you switch accounts. Cancelling a reconnect takes you back to sign-in with your saved details
- Windows can show message notifications and flash the taskbar while Fluux is minimized, without bringing the window forward
- Chats keep your archive or unarchive choice after reconnecting
- Updating your profile or a room picture preserves details set by other apps. Fluux also clears your profile picture when you remove it on another device
- Search results stay accurate while the search index finishes updating, and switching accounts cancels indexing for the previous account
- Wide screenshots are easier to read inline, and adding a reaction while you are at the bottom of a conversation keeps the latest message in view
- The caret stays where you move it while editing a message. Dragging a file over the sidebar highlights the destination chat without covering the open conversation
- Dialogs open with focus on their content and return focus to the control that opened them. In the desktop update dialog, Tab stays inside during the download and when Restart Now appears
- File and poll previews, missing-reply notices, copied date headings and contact statuses now follow the app language more consistently
- The web app prepares for offline access on the first online visit in Chromium
- **Windows installer warning:** The MSI and NSIS installers are not Authenticode-signed. Windows will show an unsigned-publisher warning. Fluux still verifies Tauri updater signatures for both installers.

---
[Full Changelog](https://github.com/processone/fluux-messenger/blob/main/CHANGELOG.md) | [All changes](https://github.com/processone/fluux-messenger/compare/v0.19.0...v0.19.1)
