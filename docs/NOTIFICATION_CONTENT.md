# Notification content contract

This is the content policy for app-generated message notifications, web service
worker pushes and the iOS notification service extension (NSE). The executable
examples are owned by `tests/fixtures/notification-content.json`; both
`apps/fluux/src/utils/notificationContent.test.ts` and
`scripts/native-tests/NotificationContentTests.swift` consume that file. Update the
contract and fixtures together when changing notification text.

Each fixture names a scenario and supplies the inputs and expected outputs for
the platforms that can represent it: `app` uses SDK message fields, `push` uses
the server's JSON payload, and `ios` uses notification content and optional
synthetic archive events. A missing platform projection means the input is not
available there, not that the platform may invent that information. `null` app
output means silence. The fixtures' English `words` are checked against the
current app translations and passed to the native reducer as its localized words.
An `app` projection may name a `language`; its expected output is then worded from
that locale file.
No executable formatter is shared between Swift and TypeScript.

## Message content

| Input | App-generated notification | Web push | iOS remote push |
| --- | --- | --- | --- |
| Plain body | SDK preview text | Transport body, quotes dropped | Transport body or selected archived plain body, quotes dropped |
| Decrypted and accepted body | SDK preview text | Already-rendered transport body only | Verified, opted-in OX archive body |
| Pending decryption/verification, failed or rejected content | Silent; the existing arrival may be reconsidered once on recovery | Generic `New message` when marked encrypted | Generic localized `New activity` unless an opted-in preview succeeds |
| Unsupported encryption | Localized named or unnamed unsupported-method notice; never the sender's fallback | Keep an already-rendered notice when supplied as plain content | Keep an already-rendered plain notice even when the archive lookup is unknown |
| Empty/whitespace body without another previewable feature | Silent | Generic `New message` | Generic `New activity`; a blank archive body is not a candidate |
| Attachment or poll | Emoji with the caption or file name, or the attachment kind in the app's language when there is neither; a poll's title, or the app-language closed-poll sentence with its title. The SDK supplies these parts and no words | Server-rendered text only | Archive body only; the NSE does not synthesize attachment or poll labels |
| Correction | Current resolved message preview; eligibility/dedup belong to the SDK, not the builder | Server-rendered text only | Ledger replaces a unique verified candidate, or formats the existing localized edit notice |
| Reaction | Not a new message body; separate reaction-notification eligibility and text remain in the app's reaction path | Server-rendered text only | Ledger formats the localized reaction notice |
| Retraction | Deleted-message notice; Spam is silent | Server-rendered text only | Ledger hides the deleted body and uses the localized deletion notice |

The app uses `isNotificationMessageReady` before `formatLocalizedPreview`, so a
recoverable encrypted fallback cannot be mistaken for content. An attachment,
poll or unsupported-method notice may be previewable without a body. Styling is stripped by the SDK preview the app uses. The SW and NSE do not run that
preview: server/plain archive text retains styling. Quoted text is previewed the same on
every surface: every line starting with `>` outside a code fence is dropped, so the preview
shows the comment, not what it quotes. A message made only of quote lines keeps its quote,
`>` included, so it never previews as the sender's own words (and is never blank). The rule
applies to conversation and room rows, app notifications, web push and iOS push (transport
and archive bodies); the SDK owns it in `stripQuotedLines` (`previewQuotes.ts`), the SW imports that
dependency-free file, and the NSE has a Swift twin, `NotificationContent.previewText`.
Reply cards inside a chat keep their nested quotes and copied messages stay verbatim. The
NSE's bounded engine supplies bodies and typed mutation events, not SDK attachment/poll
objects. Long plaintext bodies fetched from the archive use the same 240-Unicode-scalar
preview budget as verified OpenPGP bodies: the engine filters quoted lines before
cutting the plaintext preview and adds an ellipsis when it cuts the text. Short
plaintext still reaches the Swift formatter unchanged. The cap keeps the archive text
from overflowing the native result buffer; it does not change the message, which
archive results are eligible, or what fits in an incoming APNs payload. Other differences
are intentional.

## Transport fallback and privacy

The optional push `encrypted: true` means its body is a fallback, not readable
content. Both remote paths replace it with generic text. With no encryption flag,
they also recognize these exact legacy fallback bodies (ignoring surrounding
whitespace): `This message is encrypted`, `[OpenPGP-encrypted message]`, and
`[Encrypted message: could not decrypt]`. An explicit `encrypted: false` preserves
literal nonblank plaintext, including those same words. Arbitrary sender-selected
fallbacks cannot be recognized without encryption metadata; an unmarked,
nonblank body remains opaque server text. Neither remote path decrypts the push
body itself. No push-server schema change is required. When the signed-in account's
preview snapshot publishes app wording, the NSE uses its `words.activity` for generic
transport fallback, even if the device language differs. Without matching published
wording, it falls back to the extension's device-localized wording; readable transport text
is never replaced solely to localize an alert.

The web SW cannot inspect SDK message state or keys. It must surface an alert for
a received push; lookup/show failures retain its existing generic fallback.

The NSE checks the signed-in account before presentation and again before handoff.
It drops a push, by handing iOS an empty `UNNotificationContent`, in exactly five
cases, each recorded as its own diagnostic decision before the handoff:

| Case | Decision | Needs |
| --- | --- | --- |
| A room message the user sent from another client (the push's occupant nick is the room's last-known own nick) | `droppedOwnRoomMessage` | A named signed-in account and a known own nick |
| The push's `to` names a valid account other than the signed-in one | `droppedOtherAccount` | A named signed-in account |
| A push after an explicit logout | `droppedSignedOut` | The `NotificationSignedOut` marker, written only by the app's logout and removed by the next sign-in |
| A push from a room set to Off | `droppedQuietRoom` | A named signed-in account and the room in both the mirror's `rooms` and `quietRooms` |
| A readable room message at Mentions only that does not mention the user | `droppedNotMentioned` | The room in the mirror's `mentionsOnlyRooms` (listed only while its current nick is confirmed), a known own nick, and readable text (see below) |

A Mentions-only room (the default level, `resolveNotifyLevel` of the app, shared next to the Off list) alerts only for a
mention. A room at Off is a separate drop that takes precedence: it is dropped as `droppedQuietRoom` before any mention is
looked for, even when a stale Mentions-only entry lists it. For the rest, the extension applies the SDK's
`checkForMention` rule to the whole push body, quoted lines included, so a doubtful case alerts: `@nick` anywhere,
`nick:` or `nick,` at the start and a bare `nick ` of five or more characters at the start, all matched
case-insensitively against the room nick in `roomParticipants` (`ownNick`). `@all` is a separate keep condition that does
not depend on the nick. `RoomMention` in `NotificationPresentation.swift` is the Swift twin;
`tests/fixtures/mention-detection.json` holds the examples both the SDK and the Swift tests read. The push is kept when
the extension cannot judge it: an encrypted push, a recognized or generic placeholder (`New message`, the account's
published generic wording or the device's `New activity`), blank text, an unknown own nick, and a room the mirror does
not list at Mentions only (including a room at All messages). A message that mentions the user in a way the rule does not
match, such as a different spelling of the nick, is dropped like any other.

`SharedNames.load()` also returns an empty mirror when the file is missing or unreadable (before
first unlock) and while an account switch is in flight, so an empty mirror alone never drops. Those
cases, an unreadable marker and an unusable `to` (non-string, empty or not a JID) keep the neutral
`Fluux` / `New activity` content, with no sender, routing, badge or sound metadata. The deadline,
system expiry and every error path deliver content; none of them drops. Missing optional `to`
remains compatible with signed-in legacy pushes. Only covered direct senders with
a current opted-in snapshot may use OX previews; rooms and explicitly unencrypted
pushes bypass that work. Preview opt-out, hidden previews, expiry, unavailable keys,
incomplete/unknown results, duplicate/read messages or revoked capability cannot
reveal a decrypted body. These outcomes retain the individual push's transport-safe
body: readable unmarked server text stays readable, while an encrypted or recognized
placeholder remains generic activity. This includes duplicate-only results after an
earlier lookup claimed every message in a burst. The extension does not infer an exact
push-to-message identity from a standard push. The Mentions-only drop applies only to pushes received while Fluux is closed: an open app still notifies by its own rules. A drop takes effect only when the extension is signed
with Apple's notification-filtering entitlement (`com.apple.developer.usernotifications.filtering`) and the
gateway sends the push with `apns-push-type: alert`; otherwise iOS shows the push as sent. Duplicate, read and
ignored-sender status is not a drop criterion, and a readable room message at Mentions only is dropped only when the room is listed with a confirmed nick.

When the server has no archive, the transport-safe push is the only content
source: apply the transport fallback rules above. The catch-up ledger still owns identity, read/notification claims,
mutation-target resolution, retraction removal and conservative unknown-event
handling. The content contract changes neither that persisted format nor its
bounded query/deadline/memory rules.

## Titles and counts

| Context | Title | Body with several unread/new candidates |
| --- | --- | --- |
| App native chat | Contact name or sender local part; append formatted unread count | Latest resolved preview |
| App ordinary iOS/macOS system room | `room name — nick`; room alone without a nick | Latest resolved preview |
| App other native room | `nick @ room name` | Latest resolved preview |
| App web chat | Contact name or sender local part | Localized `N new messages` |
| App web room | `nick @ room name` for one, room name for several | Localized `N new messages` |
| Web push | Payload title, else `from`, else `Fluux Messenger` | Localized `N new messages`; count displayed notifications for the same tag |
| iOS remote chat | Mirrored contact name, else sender local part | Localized `nickname: N new messages` for fresh ledger candidates |
| iOS remote room | Mirrored room name, attributed to the room's bare identity with its cached room picture | Nick on the first message line, then the unchanged transport-safe body; no prefix without a nick; OX room preview is not supported |

Room-first order is a system-presentation policy, not a change to the shared
local formatter or in-app banners. iOS remote rooms use communication enrichment
with the room as the notification origin, never an occupant with a room picture.
Missing or corrupt room pictures never select a contact picture. The nickname
starts the message instead of becoming an occupant-first group heading. This room
attribution can change Focus filtering and needs physical-device qualification.
Direct messages and outgoing share suggestions retain their existing communication
behavior. Local iOS room alerts keep their attachments and use one headline because
the plugin has no subtitle field. Ordinary macOS uses the same headline, including
ordinary fallbacks in its disabled-by-default communication experiment. Successful
macOS communication enrichment still uses the system-controlled layout; its sender
and group metadata are unchanged.

Counts intentionally have different sources: the app's unread count, the SW's
still-displayed notification count, and the NSE's fresh claimed archive candidates.
These are not interchangeable. Transport tags, navigation, sound and badge policy
remain owned by their existing paths.

## Validation

Run from the repository root:

```sh
npm exec -w @xmpp/fluux -- vitest run src/utils/notificationContent.test.ts src/utils/pushNotificationCoalesce.test.ts src/sw.test.ts src/hooks/useDesktopNotifications.decryption.test.tsx
npm run test:ios-notifications
```

On macOS, the native runner compiles the actual Swift service/presentation,
completion gate and SQLite ledger with `swiftc`, a synthetic engine, synthetic
account names and isolated temporary storage. For room rows it compares the iOS
contract against the real incoming intent and separately checks the ordinary
fallback, since macOS cannot apply iOS content enrichment. The qualified simulator
journey in [iOS development](IOS_DEVELOPMENT.md#remote-push-notifications) covers rendered
room alerts separately. The macOS runner requires no device, signing, installed
app or network. The project template has no extension test target or
XCTest scheme; these standalone Swift checks provide device-free coverage.
They do not prove APNs delivery, real archive fetching/decryption, system preview
presentation or physical-device resource limits.
