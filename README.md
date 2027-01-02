<div align="center">

# Fluux Messenger

[![Release](https://img.shields.io/github/v/release/processone/fluux-messenger?logo=github)](https://github.com/processone/fluux-messenger/releases)
[![Downloads](https://img.shields.io/github/downloads/processone/fluux-messenger/total?logo=files&logoColor=white)](https://github.com/processone/fluux-messenger/releases)
[![Repo Size](https://img.shields.io/github/repo-size/processone/fluux-messenger?logo=github&logoColor=white)](https://github.com/processone/fluux-messenger)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg?logo=opensourceinitiative&logoColor=white)](https://www.gnu.org/licenses/agpl-3.0)
[![Build Status](https://github.com/processone/fluux-messenger/workflows/CI/badge.svg)](https://github.com/processone/fluux-messenger/actions)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?logo=git&logoColor=white)](CONTRIBUTING.md)

*A modern, cross-platform XMPP client for communities and organizations*

[![Try the Live Demo](https://img.shields.io/badge/🚀_Try_the_Live_Demo-demo.fluux.io-2ea44f?style=for-the-badge)](https://demo.fluux.io)



<a href="assets/readme/fluux-demo.mp4">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="screenshots/showcase/02-chat-light.png">
    <img src="screenshots/showcase/01-chat-dark.png" alt="Fluux Messenger: a conversation with a shared image, reactions and a reply" width="760">
  </picture>
</a>

[Watch the Fluux Messenger demo](assets/readme/fluux-demo.mp4)

*A quick tour: messaging, search, saved messages, end-to-end encryption, and theming.*

[Watch the iOS preview](assets/readme/fluux-ios-preview.mp4) · 1:02 · Pinned chats, notifications, and photo import.

</div>

## Table of Contents

- [Screenshots](#screenshots)
- [Features](#features)
- [Quick Start](#quick-start)
- [Command-Line Options](#command-line-options)
- [Technology Stack](#technology-stack)
- [Support & Community](#support-and-community)
- [Frequently Asked Questions](#frequently-asked-questions)
  - [How do I use Fluux on an e-ink Android device?](#how-do-i-use-fluux-on-an-e-ink-android-device)
- [Contributing](#contributing)
- [License](#license)
- [Star History](#star-history)

## Screenshots

<div align="center">

<a href="screenshots/showcase/04-room-dark.png">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="screenshots/showcase/04-room-light.png">
    <img src="screenshots/showcase/04-room-dark.png" width="760" alt="Group room with a poll, mentions, replies, a private whisper and the member list"/>
  </picture>
</a>

*Group rooms with polls, mentions, replies, private whispers, and roles*

| End-to-End Encryption | Command Palette |
|-----------------------|-----------------|
| <a href="screenshots/showcase/03-encrypted-dark.png"><img src="screenshots/showcase/03-encrypted-dark.png" width="380" alt="End-to-end encrypted conversation with a verified contact"/></a> | <a href="screenshots/showcase/05-command-palette-dark.png"><img src="screenshots/showcase/05-command-palette-dark.png" width="380" alt="Command palette for jumping to any conversation"/></a> |
| *Verified contacts and encrypted messages at a glance* | *Jump anywhere with ⌘K / Ctrl+K* |

| Light Theme | Themes & Customization |
|-------------|------------------------|
| <a href="screenshots/showcase/02-chat-light.png"><img src="screenshots/showcase/02-chat-light.png" width="380" alt="Light theme"/></a> | <a href="screenshots/08-settings-dark.png"><img src="screenshots/08-settings-dark.png" width="380" alt="Themes"/></a> |
| *Light and dark modes follow your system* | *14 built-in themes, custom accents, and font settings* |

| Saved Messages | Search |
|----------------|--------|
| <a href="screenshots/showcase/06-saved-dark.png"><img src="screenshots/showcase/06-saved-dark.png" width="380" alt="Saved messages: the list of five entries beside the selected message, highlighted in its conversation with the nearby replies"/></a> | <a href="screenshots/showcase/07-search-dark.png"><img src="screenshots/showcase/07-search-dark.png" width="380" alt="Message search for poster narrowed to messages with an image, with the match highlighted in a preview of the conversation"/></a> |
| *Keep a private copy of any message, one click from the original* | *Search chats and rooms, and filter by sender, date or content* |

[See pinned conversations on desktop and phone](screenshots/OVERVIEW.md#pinned-conversations-in-0191) · [See the full visual overview](screenshots/OVERVIEW.md)

</div>

## Features

### Messaging
- **Reactions, Replies & Styling** - Emoji reactions with quick toolbar, threaded replies, and rich text formatting (bold, italic, code blocks with syntax highlighting). On touch screens, long-press a reaction chip to see names and avatars in a bottom sheet, starting on that emoji, with a tab for each emoji. You can also choose **Reactions** from the message's long-press menu. A short tap still toggles your own reaction; desktop hover tooltips remain available. Room reactors are shown by occupant nickname.
- **Emoji Autocomplete** - Type `:` and a keyword to complete emojis inline, with arrow-key navigation and Enter or Tab to insert
- **Direct-chat History** - Messages remain separate when a sender reuses a message ID and the archive distinguishes them. See [message identity and targeting limits](docs/MESSAGE_IDENTIFIERS.md#4-a-row-is-not-a-message) for remaining edge cases.
- **Message Retraction & Moderation** - Delete your own messages or remove room messages for all participants. Connected moderators can open **Bulk moderation** from the room management menu, filter by sender or message text, select messages, then **Review selection** before removal. The single-message removal dialog also offers **Review messages from…** when a stable author identity is available; a reused nickname does not identify the same author.

  Each batch contains only messages already loaded when its dialog opened. To include older messages, close the dialog, scroll back in the room, then reopen it. Messages with uncertain IDs from an older local cache remain readable, but individual and bulk moderator removal are unavailable until normal loading confirms their room-assigned IDs. Moderation does not fetch history to verify them, scan the full archive, or purge the server database.

  Requests run sequentially with a pause between them and recheck connection and permissions. **Stop after current message** leaves later requests unattempted. Results count removals, failures, skips and unattempted messages; **Retry** reviews failures and unattempted messages without resending successful removals.

  Both removal dialogs offer a translated **Spam** preset that sends the reason `Spam`. Fluux hides the entire row and its previews when trusted room moderation carries that reason, ignoring case and surrounding whitespace; other removals retain a deletion notice. Known Spam quotations also disappear from replies and search context. A staged reply loses the hidden quotation while preserving your draft text and attachment, including during upload. Local cache checks for these previews do not fetch server history. **Load earlier messages** and keyboard history navigation remain available when every loaded row is hidden.

- **Link Previews** - Automatic Open Graph previews for shared URLs, including previews received while a chat or room is inactive or opening
- **File Sharing** - HTTP uploads with drag-and-drop, thumbnails, progress indicators, image lightbox, and text file preview
- **Polls** - Create polls in rooms with emoji voting, deadlines, single or multi-vote modes, and live result tallies

### Group Chat & Collaboration
- **Multi-user Chat** - Complete MUC support with roles, affiliations, custom hats (role badges), @mentions, and bookmarks. When the server provides affiliation lists, the participants panel separates affiliated accounts who are absent from the room under **Offline members**, with each account's affiliation shown. This section starts collapsed when it contains more than 10 offline members; select its heading to expand or collapse it.
- **Room Read Positions** - See who has read through each message in verified private rooms with fewer than 20 occupants. Sharing starts off: choose each room in its details, with no additional Privacy switch. The room and its archive can retain this metadata. [Privacy, limits and behavior](docs/ROOM_READ_MARKERS.md).
- **Room Unread Badges** - Joined rooms show their total unread count over the avatar, like direct chats. The badge is grey for ordinary unread activity and uses the attention colour for mentions or notify-all rooms; muted rooms keep a grey unread badge. The separate `@N` marker shows mentions. Where sidebar tooltips are available, they show room status, or occupants and your nickname, without repeating unread counts. The iOS and Android apps do not show sidebar tooltips.
- **Nickname Mentions** - Room mentions such as `@James` and `james:` match the person's name color even when typed in another letter case; mentions of you use your own-name color. Matching uses identities learned from occupants and loaded messages while viewing that room, remembered for the current app session after people leave or you switch rooms. An author not yet seen in that view may use a JID or nickname color until their messages load. If someone else takes a nickname, mentions follow its current holder.
- **Permission to Speak** - In moderated rooms, visitors choose **Request voice** in place of the public message composer. Room moderators review **Voice requests** and choose **Grant voice** or **Dismiss**. Visitors can request voice again after an unanswered request or an error; the button is disabled while offline or sending. Public messaging becomes available only when the server grants permission. Dismissing a request only removes it locally; whisper permissions remain governed by the room's existing private-message policy.
- **Private Messages in Rooms** - Mediated private messages (whispers, XEP-0045 §7.5) to a single occupant, shown as a distinct private thread you can reply to privately. Choose **Whisper** from a member's right-click or long-press menu. On mobile, this closes the member list and focuses the whisper composer. Long-pressing member, contact, conversation, and room rows opens their menus without selecting the row text. Whispers support attachments, with confirmation before upload about server retention and recipient copies. Fluux shows the server's applied retention when available, or a warning when it is unknown. See the [upload retention specification](docs/XEP_HTTP_UPLOAD_RETENTION.md) for policy and compatibility details.
- **Quick Chat** - Instantly create ad-hoc group conversations and invite contacts by name
- **Per-User Ignore** - Mute specific users per room, synced across devices

  Messages from ignored users, and replies hidden by the same ignore filter, do not add unread or mention/alert counts when they arrive. Changing the ignore list requests a filtered recount in rooms with server archive support (MAM), once history and local cache writes are ready. A recount that finds no visible unread messages clears both badges; if visible unread messages remain, it preserves the existing mention/alert count.

  In rooms without MAM and in Quick Chats, ignoring someone leaves existing counts until the room is read. Ignore/unignore cycles do not reconstruct past mention/alert counts, and messages excluded on arrival are not guaranteed to reappear in unread counts without an archive recount.

- **Activity Log** - Persistent feed of events: invitations, subscription requests, reactions, poll votes, joins and leaves

### Search
- **Full-text Search** - Instant offline search powered by an IndexedDB inverted index, supplemented by live server archive queries
- **Go to Message** - Open a search result's conversation at the exact matched message, including deep in history. A brief highlight marks the target, with a steady background under reduced motion. The button stays visible on touch devices.
- **Find on Page** - Cmd/Ctrl+F to search within the current conversation with highlight and scroll
- **Smart Filters** - Type filter pills, `in:` prefix autocomplete, quoted exact-phrase matching, and keyboard-navigable results with context preview

### Theming & Personalization
- **Reading Width** - Chats and rooms use the full available width by default. Enable **Limit conversation width** in Settings > Accessibility for a centered message column, initially 760 px wide and adjustable from 560 to 1120 px. The column fits narrower windows; the width and toggle are saved locally on this device.
- **14 Built-in Themes** - Catppuccin, Nord, Dracula, Gruvbox, Tokyo Night, Rosé Pine, Solarized and more, in light and dark mode
- **Custom Themes** - Import/export themes as JSON, pick a custom accent color, or write CSS overrides in the built-in editor
- **Synced Across Devices** - Theme, accent, and font size preferences are stored server-side and follow you everywhere
- **Internationalization** - 34 languages including complete EU coverage

### Privacy & Security

Read the [privacy policy](docs/PRIVACY.md) ([français](docs/PRIVACY.fr.md)) for data
handling, optional push notifications and third-party services.

- **Self-hostable** - Connect to any XMPP server, no vendor lock-in, no third-party dependency
- **End-to-End Encryption** - OpenPGP (OX-IM, XEP-0373/0374) for 1:1 chats; messages are encrypted and signed; automatic key discovery, peer verification with cross-device sync, secret key backup, and encrypted MAM history decryption
- **FAST Authentication** - Modern SASL2 with token-based reconnection for instant, password-less session resumption
- **Contact Blocking** - Full block/unblock support with a dedicated management screen
- **In-Band Password Change** - Change your account password without leaving the app

### Desktop & Cross-Platform
- **Cross-platform** - Available on the web, macOS (Intel & Apple Silicon), Windows, and Linux (deb, rpm, flatpak, AUR). Experimental iPhone and iPad support through TestFlight ([iOS development](docs/IOS_DEVELOPMENT.md))
- **Auto Updates** - Built-in update checker with release notes and one-click install (desktop)
- **Native Notifications** - Desktop notifications with click-to-focus; web push notifications even when the tab is closed. On iOS, remote notifications can show cached contact or room avatars. Room alerts keep the room name first, with the sender nickname starting the message. [OpenPGP notification previews](docs/IOS_DEVELOPMENT.md#openpgp-notification-previews) are available for direct messages as a per-account opt-in. Contact requests, room invitations, and voice requests raise actionable alerts that respect Do Not Disturb and open the relevant request or room.
- **Auto-Away** - Automatically sets your status to away on system idle and restores it on activity
- **Offline Support** - IndexedDB storage with automatic sync and stream management session resumption on reconnect

### Power User Tools
- **Command Palette** - Cmd/Ctrl+K opens a launcher for conversations, contacts, rooms, and actions. Search by contact name or username, including the currently open conversation; it stays hidden from ordinary empty-query suggestions. When local text drafts exist, choose **Drafts** to find unarchived chats and joined rooms by name and reopen their existing composers, including the open conversation. Choosing the current conversation's draft while editing a message or whispering asks before discarding that buffer; Cancel keeps its text, attached file and mode. Draft text stays on this device and is not shown in the finder. Older room text is kept, but stays out of Drafts until you edit it in the room's public message box.
- **Keyboard Shortcuts** - Shortcuts for navigation and message actions, with a categorized help overlay and AZERTY support
- **Built-in XMPP Console** - Inspect live traffic, use **Copy stanza** on a packet row to copy its complete XML, or export connection-health diagnostics for scheduler suspension, sleep, reconnection, and deferred unread-badge updates. From the focused log, use the arrow keys to select a packet, then press Tab to reach **Copy stanza**.
- **Server Administration** - Manage users, rooms, and server commands right from the client (for admins)
- **User Profiles** - User info popovers with vCard details, connected devices, timezone, and last seen status
- **Avatar Loading** - Each avatar query stops waiting after 10 seconds; a fallback query may follow. Repeated timeouts are remembered across sessions on this device, with progressively longer pauses before retrying, up to 24 hours. A new announced avatar hash allows a fresh lookup.

### Siri and Shortcuts on iOS

On iOS 16 or later, find Fluux in the Shortcuts app to **Open conversation or
room** or get the **Unread count**. Siri phrases are available in English and
French, for example “Open a conversation in Fluux” or “Nombre de non lus dans
Fluux”. Choose an existing chat or room for the open action. A saved shortcut
whose destination was removed or belongs to another account opens the
conversation list; it does not switch accounts, create chats, join rooms or
send messages.

Tapping a Siri suggestion such as “Send a message to …” on the Home Screen or
in search opens that chat or room, with the same checks, whether Fluux was
running or closed.

The unread action returns the latest app icon badge snapshot without opening
Fluux or querying the server. This counts unread conversations/eligible rooms
plus pending events, rather than individual messages; a missing or unreadable
snapshot returns zero. These actions require iOS 16; Fluux still supports iOS 15.

### Developer-Friendly
- **Headless SDK** - Reusable `@fluux/sdk` package for building custom XMPP clients or bots
- **50+ XEPs Implemented** - MAM, MUC, Stream Management, Message Carbons, HTTP File Upload, Reactions, OpenPGP (OX-IM), FAST, and [many more](./SUPPORTED_XEPS.md).
- **Compatible** - see [Compliance of Fluux](https://xmpp.org/software/fluux-messenger/).
- **Open Source** - AGPL-3.0 licensed

## Quick Start

> **Want to try it first?** Head over to [demo.fluux.io](https://demo.fluux.io) for a live demo, no installation needed.

1. **Download** the latest release for your platform from the [releases page](https://github.com/processone/fluux-messenger/releases/latest).

2. **Install** using the instructions for your platform below.

3. **Connect** to any XMPP server with your credentials and start chatting!

<details>
<summary><b>Windows (x64)</b></summary>

| Format | How to install                                                                |
|--------|-------------------------------------------------------------------------------|
| `.exe` | Run the setup wizard (recommended)                                            |
| `.msi` | Run `msiexec /i Fluux-Messenger_*_Windows_x64.msi` or double-click to install |

See [Windows title bar](docs/APP_BAR.md#windows-the-bar-is-the-title-bar) for
window controls, shortcuts, and the Snap Layouts hover limitation.

</details>

<details>
<summary><b>macOS (Intel & Apple Silicon)</b></summary>

| Format        | How to install                                                                |
|---------------|-------------------------------------------------------------------------------|
| `.dmg`        | Open the image and drag **Fluux Messenger** to **Applications** (recommended) |
| `.app.tar.gz` | Extract with `tar xzf` and move the `.app` to **Applications**                |

Both `x64` (Intel) and `arm64` (Apple Silicon) builds are available.

</details>

<details>
<summary><b>Linux (x64 & arm64)</b></summary>

| Format     | How to install                                                  |
|------------|-----------------------------------------------------------------|
| `.deb`     | `sudo dpkg -i Fluux-Messenger_*.deb` (Debian, Ubuntu, Mint...)  |
| `.rpm`     | `sudo rpm -i Fluux-Messenger_*.rpm` (Fedora, RHEL, openSUSE...) |
| `.flatpak` | `flatpak install Fluux-Messenger_*.flatpak`                     |
| `.tar.gz`  | Extract with `tar xzf` and run the binary directly              |

Both `x64` and `arm64` builds are available for all formats.

**Arch Linux** users can install from the AUR: [`fluux-messenger`](https://aur.archlinux.org/packages/fluux-messenger)

</details>

<details>
<summary><b>Web (self-hosted)</b></summary>

Download the `fluux-messenger-*-web.zip` asset from the [releases page](https://github.com/processone/fluux-messenger/releases/latest), extract it, and serve it with any web server (the app must be served over HTTP). This also works as a PWA on mobile devices when served from your own domain.

</details>

<details>
<summary><b>Build from source</b></summary>

See the [Developer Guide](docs/DEVELOPER.md) for instructions on building and running Fluux Messenger locally.
For experimental mobile builds, see [Android development](docs/ANDROID_DEVELOPMENT.md) and [iOS development](docs/IOS_DEVELOPMENT.md).

</details>

Need help? See the [support options](#support-and-community) below.

## Command-Line Options

The desktop app accepts a few command-line flags. Run `fluux-messenger --help` to list them:

| Flag | Description |
|------|-------------|
| `-v`, `--verbose` | Enable verbose logging to stderr (no XMPP traffic) |
| `--verbose=xmpp` | Enable verbose logging including XMPP packet content |
| `--log-file=PATH` | Override the log file directory (default: platform log dir) |
| `-c`, `--clear-storage` | Clear local storage (localStorage, sessionStorage, IndexedDB) on startup |
| `--dangerous-insecure-tls` | Disable TLS certificate verification. **Insecure**, for development and testing only. |
| `-h`, `--help` | Show the help message |

> **Warning:** `--dangerous-insecure-tls` turns off TLS certificate validation for the connection to your XMPP server, which exposes it to man-in-the-middle attacks. Use it only for local development or testing (for example, against a server with a self-signed certificate), never in production.

## Technology Stack

- **Frontend**: React 18 + TypeScript
- **Desktop**: Tauri 2.x (Rust-based, lightweight)
- **Styling**: Tailwind CSS
- **State Management**: Zustand + XState
- **Build System**: Vite + Vitest
- **XMPP**: @xmpp/client + @fluux/sdk
- **Storage**: IndexedDB with idb

## Support and Community

We have a lot planned for Fluux Messenger, and we welcome questions, feedback, and bug reports.  

- **GitHub Issues** - Use [Issues](https://github.com/processone/fluux-messenger/issues) to report bugs, request features, or track tasks. We use Issues as our lightweight roadmap for upcoming improvements, and we're open to new ideas, so tell us about yours.  
- **GitHub Discussions** - Use [Discussions](https://github.com/processone/fluux-messenger/discussions) for questions, ideas, or general conversations that don't require formal tracking. Great for brainstorming, getting help without opening an Issue, or suggesting documentation improvements.  
- **XMPP Chatroom** - Join [fluux-messenger@conference.process-one.net](xmpp:fluux-messenger@conference.process-one.net?join) for live chat with the community and maintainers.

## Frequently Asked Questions

See the [Technical FAQ](docs/TECHNICAL_FAQ.md) for help with self-signed XMPP server certificates.

*Have suggestions for this FAQ? Ask questions or propose additions in our [Q&A Discussions](https://github.com/processone/fluux-messenger/discussions/categories/q-a).*

### Installation & Compatibility

#### Which XMPP servers are compatible with Fluux Messenger?

We test Fluux with [ejabberd](https://github.com/processone/ejabberd). We've also verified sign-in to [Prosody](https://prosody.im/) over direct TLS and STARTTLS with a self-signed certificate. Compatibility can vary by server and feature, so we welcome feedback on other servers.

#### Will there be other installations methods? Can I run it on my own server?

Yes. A pre-built static web bundle (`-web.zip`) is available on the [releases page](https://github.com/processone/fluux-messenger/releases/latest). Extract it and serve it with any web server.

We also plan to publish Fluux Messenger on F-Droid, and possibly on the Google Play Store.

#### My XMPP server only listens on the standard TCP port (5222), can I still use Fluux Messenger?

Yes. See [Connection Schemes](docs/CONNECTION.md) for native TCP/TLS support by platform, WebSocket requirements, and diagnosing connection failures.

#### Encrypted attachments don't open or preview in the web version

The web version downloads each encrypted attachment and decrypts it in the browser before displaying it, so the host serving your uploaded files (HTTP File Upload) must send [CORS](https://developer.mozilla.org/en-US/docs/Web/HTTP/CORS) headers allowing the origin from which Fluux is served. The desktop app downloads files through its native HTTP client, so it is not affected.

### Features & Roadmap

#### Does Fluux Messenger support end-to-end encryption?

Yes. **OpenPGP (OX-IM, XEP-0373/0374)** is implemented for one-to-one chats. Messages in 1:1 conversations are encrypted and signed using each participant's published OpenPGP key. Features include automatic key discovery, peer verification with cross-device sync, secret key backup, and MAM history decryption. OpenPGP does not encrypt group chats (MUC). **OMEMO 2 and legacy OMEMO** are experimental for one-to-one chats on supported desktops, Android and iPhone. When a contact uses legacy OMEMO, Fluux automatically sends the file and its caption as two encrypted messages. It is off by default and can be enabled under Settings → Encryption → OMEMO. On supported desktops, text in eligible private rooms can also be encrypted: each room has its own opt-in above the message field. OMEMO is not available in a browser, and Android and iPhone do not encrypt room text. We're also watching **MLS** as an option for large-scale group chats.

While Fluux is running in the background, app-generated notifications wait for encrypted messages to become readable before showing a preview. A message read before decryption completes does not produce a late notification. Encryption methods unavailable on the device, such as OMEMO in a browser, produce an unsupported-method notice. Remote iOS push previews have a separate [per-account opt-in](docs/IOS_DEVELOPMENT.md#openpgp-notification-previews). See the [notification content contract](docs/NOTIFICATION_CONTENT.md) for remote push fallback text and platform differences.

#### When will voice and video calls be available?

We know it's important and we want to bring it. We can't commit to a timeline yet: there's real work to do on both the client and server side, especially for group calls which need a media-mixing SFU to be reliable.

#### Does Fluux Messenger support read receipts?

Fluux supports opt-in cumulative read positions in small, verified private rooms. Choose each room in its details; its switch starts off and is the only consent needed. The room and its occupants can see this reading metadata, and its archive may retain it. Direct-chat read markers and delivery receipts remain separate planned work. See [room read positions](docs/ROOM_READ_MARKERS.md).

#### Does Fluux Messenger support Spaces (bundles of rooms)?

Not yet. Spaces ([XEP-0503](https://xmpp.org/extensions/xep-0503.html)) have started to appear in the ecosystem (Movim has an experimental implementation) and we're watching how it evolves before committing to an approach.

#### Can I contribute a translation for my language?

Yes, translations are welcome. Locale files live under `apps/fluux/src/i18n/locales/`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the general contribution workflow. Open an issue or discussion first if you have questions.

#### Is there a roadmap?

Yes. [ROADMAP_2026.md](docs/ROADMAP_2026.md) describes the overall direction and priorities. Day-to-day work is tracked in GitHub [Milestones](https://github.com/processone/fluux-messenger/milestones) and [Issues](https://github.com/processone/fluux-messenger/issues). Follow, comment or open a new issue for anything you'd like to see.

### Troubleshooting

#### How do I use Fluux on an e-ink Android device?

In **Settings → Appearance**, choose:

1. **Mode: Light** (not **System**), so Android's dark mode doesn't switch Pure to its dark variant.
2. **Theme: Pure**, for black text on white backgrounds. Pure already makes glass panels solid, so you don't need to change **Transparency**.
3. **Accent Color: Theme Default**. Tap the circular reset arrow to clear any accent override and restore Pure's default accent without restarting or reloading.

To minimize app animations, you can also choose **Reduced** under **Settings → Accessibility → Motion**. This choice applies only to this device. Your account can sync **Mode**, **Theme**, and **Accent Color** to other devices.

Your Android device controls screen refresh speed and ghosting; these Fluux settings don't change them.

#### Why don’t links show a preview in an end-to-end encrypted chat?

In a one-to-one chat, Fluux creates an automatic link preview only when it has confirmed that the message was sent without end-to-end encryption. It skips the preview for an encrypted message, whether you use OpenPGP or OMEMO, and when it cannot confirm how the message was sent. Creating a preview would contact the linked website, which could see the requested URL and your IP address even if you didn’t open the link. You can still open the link yourself.

See [Other network requests](docs/PRIVACY.md#other-network-requests) in the privacy policy.

#### How do I turn off notification sounds?

Open **Settings → Notifications** and turn off **Play notification sounds**. The setting is saved on this device and controls both Fluux's own sounds and the sound requested with system notifications; banners can still appear when notification permission is granted. For iOS background alert tones and silence, see [native alert tones](docs/IOS_DEVELOPMENT.md#native-alert-tones-and-snapshot-privacy). See the [Android notification limitations](docs/ANDROID_DEVELOPMENT.md#proxy-generated-configuration-and-limitations) for older Android versions.

Background Web Push uses a saved copy of this preference after the tab closes. Updating that copy is best-effort: simultaneous writes from multiple tabs or storage failures can leave it out of date. If the saved copy is missing or cannot be read, background notifications request silence. The browser and operating system ultimately control notification delivery and sound.

#### Why is my Mac not showing an app icon badge?

Open **Settings → Notifications**. Fluux reads macOS notification authorization and the separate badge, alert and alert-style settings. A highlighted warning identifies blocked notifications, disabled badges or disabled alerts. Use **Open system notification settings** to review them, then return to Fluux to refresh the status. If permission has never been requested, use **Enable** first. Unknown or unsupported states are shown separately; Fluux does not change permissions automatically from this panel.

Use **Export badge diagnostics** in the same section to save the separate badge-decision log; advanced mode and the XMPP console are not required.

The permission panel shows current system settings, not the history of an earlier missing badge. A successful badge update does not prove that macOS displayed it. macOS notification authorization and presentation settings are separate from Fluux's own sound and in-app banner preferences. On macOS, Fluux plays its own chime, controlled by **Play notification sounds**; its native notifications carry no sound.

#### My antivirus flags the Windows installer as malicious, is the app safe?

Yes. Two things can trigger warnings right now:

- Starting with 0.15, the Windows binary is temporarily **not code-signed** while we work through the signing infrastructure (see [#290](https://github.com/processone/fluux-messenger/issues/290)).
- The combination of [Tauri](https://tauri.app/) and [NSIS](https://nsis.sourceforge.io/) used to package the app is also a known source of antivirus false positives affecting many legitimate apps.

If you'd rather verify for yourself, [build the app from source](docs/DEVELOPER.md).

#### Closing the window doesn't quit the app, is that normal?

Yes. On Windows and Linux, **Keep Fluux in the system tray** in **Settings → Notifications** is enabled by default. When a compatible tray is available, closing the main window hides Fluux there so it can keep your XMPP session alive and deliver notifications. On Windows, the tray icon shows a red dot while there is unread activity and returns to normal when everything is read. Use **Show Fluux** in the tray menu to restore the window, or **Quit** to exit. Disable the setting if you want closing the window to quit.

Linux supports StatusNotifier trays and, when Fluux runs on X11 without a StatusNotifier watcher, XEmbed trays such as Polybar under i3. An XWayland-only tray cannot serve a native Wayland Fluux window. If no usable tray is detected or the availability check fails, closing the window quits Fluux instead of leaving it running invisibly.

On macOS, closing the window keeps Fluux running. To quit, use **Fluux Messenger → Quit Fluux Messenger** or **⌘Q**.

#### On the web version, why do I have to log in again after closing the tab?

Fluux never persists your password to local storage. If your XMPP server supports [FAST](https://xmpp.org/extensions/xep-0484.html) authentication tokens (SASL2), Fluux stores a short-lived token in local storage so reconnection across page reloads works without storing the password. Without FAST support, the session credentials disappear when the tab closes and you must log in again.

## Contributing

Contributions are welcome! See [CONTRIBUTING](CONTRIBUTING.md) for detailed guidelines.

To get started with development, see the [Developer Guide](docs/DEVELOPER.md).

## License

Fluux Messenger is licensed under the **GNU Affero General Public License v3.0 or later**. See [LICENSE](LICENSE)

## Star History

[![Star History Chart](https://star-history.dera.page/svg?repos=processone/fluux-messenger&type=Date&theme=dark&legend=bottom-right)](https://star-history.dera.page/#processone/fluux-messenger&Date&legend=bottom-right)

---

<div align="center">

**Built with ❤️ by [ProcessOne](https://github.com/processone).**

</div>
