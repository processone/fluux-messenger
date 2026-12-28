# Google Play listing and compliance file

Working file for the first Google Play release of Fluux Messenger (application ID
`net.processone.fluux`, release series v0.20). Everything here is prepared in the
repository. Nothing has been entered in Play Console, uploaded, published or sent to
testers. The Play Console account holder (ProcessOne) signs in, makes every declaration
in its own name and approves what is submitted; after the holder consents, an automated browser session
types the prepared entries into the Console.

Settled choices: US English default listing with a French translation, free app,
France as the first public market, internal testing first, adults (18+) as the
proposed target audience. The pilot build is `0.20.0-rc.1` without Firebase.

Contents: [listing](#listing-text-and-graphics) ·
[privacy policy](#privacy-policy-and-links) ·
[data flows](#android-and-play-data-flows) ·
[Data safety](#data-safety-draft) · [content rating](#content-rating-iarc-draft) ·
[target audience and ads](#target-audience-and-ads) ·
[reviewer access](#reviewer-access) ·
[account creation and deletion](#account-creation-and-deletion) ·
[abuse, blocking, reporting and child safety](#abuse-blocking-reporting-and-child-safety) ·
[testers](#minimal-tester-list) · [before a closed test or production](#before-a-closed-test-or-production)

## Listing text and graphics

All files are under [`google-play/`](google-play/). Play's limits are 30 characters for
the title, 80 for the short description, 4,000 for the full description and 500 for
release notes; a test checks them.

| Item | en-US (default) | fr-FR |
| --- | --- | --- |
| Title, short and full description, release notes | `listing/en-US/*.txt` | `listing/fr-FR/*.txt` |
| App icon, 512 × 512 PNG | `graphics/icon-512.png` (same for both) | same |
| Feature graphic, 1024 × 500 | `graphics/feature-graphic-en-US.png` | `graphics/feature-graphic-fr-FR.png` |
| Phone screenshots, 1080 × 1920, four per language | `screenshots/en-US/1…4-*.png` | `screenshots/fr-FR/1…4-*.png` |

Category proposed: Communication. Contact email for the listing:
`contact@process-one.net`, as the settled plan says. Safety reports use the separate
privacy address below.

The icon is the full-bleed square of the icon variant the Android launcher already
uses; Play applies its own corner mask. The four screenshots are the conversation list
with an unread badge, a direct chat with a quoted reply, a room with a mention, and a
chat with an attachment preview. They are native emulator captures of the curated `?scene=showcase` demo
data, with the UI in each language; the message texts in that data are English in both.

Regenerate the screenshots on the Android emulator after an interface change. They are
native captures of the real Android app in demo mode, dark theme, 1080 × 1920. Run it
from the repository root, on a fresh disposable emulator, never a personal device:

```bash
# 1. Debug APK that opens the showcase demo scene (needs the Android SDK, NDK 27.2, JDK 21)
npm run tauri:android:init
npm run tauri:android:build -- --debug --target aarch64 \
  --config src-tauri/tauri.android-demo.conf.json
# 2. Create a new phone-shaped AVD (1080 x 1920, 420 dpi, API 36, arm64), install the APK
#    from apps/fluux/src-tauri/gen/android/app/build/outputs/apk/universal/debug/ with
#    `adb -s <emulator serial> install` (pass the serial to every adb call so another attached device is never touched). Clean status bar: `adb -s <emulator serial> shell cmd uimode night yes`, then the SystemUI
#    demo-mode broadcasts (clock 1000, full battery, wifi level 4 fully connected, no
#    notifications), and grant POST_NOTIFICATIONS so no permission dialog covers the app.
# 3. Per language (Settings -> Language & Region; set the time format too: 12-hour for
#    English, 24-hour for French), capture with `adb -s <emulator serial> exec-out screencap -p`:
#    Chats list; Emma Ward chat one short swipe above the live edge; Rooms -> Launch Crew scrolled so the
#    whole poll and the mention with its quoted reply are visible; Emma Ward chat scrolled
#    up one screen so the whole poster shows under the date pill.
# 4. Play rejects screenshots with an alpha channel, and adb writes RGBA. Convert them to
#    24-bit RGB (the script stops if any pixel is not opaque); the icon needs 32-bit RGBA.
python3 docs/store/google-play/png-encode.py rgb docs/store/google-play/screenshots/*/*.png
python3 docs/store/google-play/png-encode.py rgba docs/store/google-play/graphics/icon-512.png
# 5. Feature graphics (24-bit, no alpha); needs rsvg-convert.
docs/store/google-play/graphics/build-graphics.sh
```

Take each shot where no floating date pill covers text and no Android control is hidden,
and check it by eye. The quote-reply screenshot is taken one short swipe above the live edge, so the whole poster title, the quote and the reply show with the composer and header visible.

`npm run play:screenshots` is a Chromium fallback that needs no emulator. It starts its
own dev server and writes to `test-results/play-screenshots`, never over these files; it
draws no status bar or native WebView, so do not publish it.

## Privacy policy and links

The policy is `docs/PRIVACY.md` (English) and `docs/PRIVACY.fr.md` (French), kept
aligned by a structural test (same sections, contacts and cross-links; it does not prove the two texts mean the same, so review both together). Public, non-PDF URLs that need no sign-in and that the public cannot edit:

- English: `https://github.com/processone/fluux-messenger/blob/main/docs/PRIVACY.md`
- French: `https://github.com/processone/fluux-messenger/blob/main/docs/PRIVACY.fr.md`

Use the English URL as the Play Console privacy policy link. These URLs work once this
change is on `main`. In the app, Settings → About → Privacy policy opens the same page
in the interface language (French for French, English otherwise). The privacy contact is
`privacy@process-one.net`; the older French file listed the general contact address
instead, which is corrected.

## Android and Play data flows

Established from the repository at the commit of this change; items marked *verify*
must be re-checked on the signed bundle (`bundletool`, manifest and dependency
inventory) from the Android build task before they go into the Console.

| Flow | What happens | Evidence |
| --- | --- | --- |
| XMPP | Phone connects over TLS to the server of the account the user types in. ProcessOne operates no server for Android. Cleartext is blocked except loopback. | `tauri-android-prepare.mjs` network security config |
| Messages, profile, contacts, presence | Exchanged with that server and the servers of contacts and rooms. | `docs/PRIVACY.md` |
| Media | Upload to the HTTP upload service the user's server advertises; downloads, avatars and received images can contact hosts named by the server or message, which see the IP address. Files come from Android's picker; share-in copies one link or file (up to 20 MiB) into private storage until sent or deleted. | `docs/ANDROID_DEVELOPMENT.md` (receive shared content) |
| Local storage | Message history, caches, drafts and the remembered login in private app storage; the login is encrypted with an Android Keystore key and excluded from backups. Logging out clears it; clearing storage or uninstalling deletes everything. | `docs/PRIVACY.md` (data kept on your device) |
| Diagnostics | Local logs and an XMPP console only; the user exports them by hand. Nothing is sent. | `docs/PRIVACY.md` (analytics) |
| Push | None in this release: no provider, no Firebase, no closed-app alerts. Local notifications while the app runs. | `docs/ANDROID_DEVELOPMENT.md` (closed-app push bridge) |
| Permissions | `INTERNET`, `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS` added by the repository; *verify* the merged manifest has no others. | `tauri-android-prepare.mjs` |
| Advertising, analytics, crash reporting | None in the source. The lockfile lists Sentry and a Workbox analytics helper only as development tools, not shipped in the app. *Verify* on the bundle. | `package-lock.json` (both marked dev), no matching Rust crate |
| Google Play services | No Firebase, `google-services` or Play services library found. *Verify* on the bundle. | source search |

## Data safety draft

Google's Data safety form is the account holder's to complete and judge; this draft only
organises what the repository shows. Whether the form is needed for the internal track is
for the holder to confirm in the Console; it is needed before a closed or production track.

The app has no ProcessOne backend, so the answers split by flow. Each row says where the
data goes, and the holder decides how Google's definitions of "collect" and "share" apply
to a transfer the user directs to a server they chose. Do not pick the narrower
"user-directed transfer" reading without the holder's agreement.

| Flow | Data types | Where it goes | Purpose | Optional? | Deletion |
| --- | --- | --- | --- | --- | --- |
| Sign-in | User ID (the XMPP address the user types) and authentication data that depends on the mechanism the server negotiates: a proof with SCRAM, the password itself with SASL PLAIN | The server of the account the user types in | App functionality, account management | Required to use the app | Provider deletes the account; the device is cleared by log out, clearing storage or uninstall |
| Messages and rooms | Other in-app messages | That server and the servers of contacts and rooms | App functionality, communications | Required | Same; ProcessOne cannot delete server copies |
| Attachments | Photos and videos, audio, files and documents the user picks or shares in | The HTTP upload service the user's server advertises | App functionality | User's choice, per file | Provider; local copies by clearing storage |
| Profile | Display name and avatar, if the user sets them | The account server, and contacts and rooms that receive them | App functionality, communications | Optional | Provider; local copy by clearing storage |
| Presence | Online status, sent automatically on a fresh or resumed session, and any status text the user sets | The account server and contacts and rooms that see presence | App functionality, communications | Automatic while connected; the user can change the status | Provider; not kept by ProcessOne |
| Contacts | Contact XMPP addresses and nicknames (roster entries the user adds, renames or removes) | The user's account server | App functionality, communications | Roster is part of using the app | Provider; local copy by clearing storage |
| Received images, avatars, downloads | IP address seen by the host contacted | Hosts named by the server or a message | App functionality | Verify in the build whether the user can switch remote images off | Not applicable |
| Diagnostics | None sent; logs stay on the device until the user exports them by hand | The user's chosen destination | Not collected by ProcessOne | Optional | Clear storage |
| Advertising, analytics, crash reporting | None in the source | No destination | None | Not applicable | Not applicable |

Contacts in Google's sense (the phone address book) are not read; the XMPP roster
(addresses and nicknames) is stored on the user's server, hence the row above.

Automatic versus deliberate transfers, for the holder's reading of "share":

- Deliberate: sending a message, attachment, presence or profile edit goes to the server
  the user chose and the recipients they address. The holder decides whether Google's
  user-directed-transfer exception applies; no end-to-end-encryption exception is claimed
  (the app does not provide end-to-end encryption for every message), and no other
  exception is assumed until proven.
- Automatic: opening a chat may fetch avatars and received images from hosts named by the
  server or a message without a tap; those hosts see the IP address. Treat this row as
  possible sharing with third parties until the draft audit shows otherwise.

**Draft audit, required before the Console form.** Walk `packages/fluux-sdk/src`,
`apps/fluux/src`, the Rust code in `apps/fluux/src-tauri/src` (for example the native
`download_file` command the Android media path invokes) and the Android project (manifest
and Kotlin/Java sources) for every outbound request (XMPP stanzas, presence, HTTP upload,
image, avatar and download fetches), list the recipient and whether the user triggered it, and reconcile the
table. The separate signed-candidate check must still verify: transit encryption on the
release network config for every flow, whether remote images can be switched off, that no
SDK or permission added since this draft sends data, and the final Console answers.

**Encryption in transit: pending.** The source blocks cleartext except loopback and the
app connects with TLS, but whether Google's "encrypted in transit" answer is true for
every flow (links, previews and downloads from third-party hosts may use any scheme the
host offers, and a server operator may allow weak settings) is not established. Leave
this answer open until the signed bundle's network security config and a capture on the
pilot build have been checked; do not answer it from this draft.

Security practices: independent security review, no. Follows Play Families policy, no
(adult audience).

## Content rating (IARC) draft

Answers for the questionnaire, as the app stands. Google assigns the rating per market.

- Category: Communication, messaging.
- Users can interact or exchange content: yes. User-generated content: yes. Shares user location: no. Digital purchases: no. Gambling, violence, sexual or drug content produced by the app: none.
- Unrestricted internet access: links open in the phone's browser; the app has no built-in browser. The app does not fetch link-page metadata; it only loads received images and avatars.
- Because chat and rooms are open to third-party content the app cannot moderate, expect a rating above the lowest tier. Answer honestly rather than aiming for a rating.

## Target audience and ads

- Proposed target audience: 18 and over. The app is not directed at children and does not appeal to them by design. This choice is neither an IARC rating nor an exemption from moderation rules.
- Contains ads: no. Proved at source level above (no advertising library, no ad permission). Re-prove on the signed bundle before answering in the Console.

## Reviewer access

Google can review the first fully configured internal-testing release; complete App
content before expecting the internal link to work. Because Fluux needs an
account to show anything, the App access section must give reviewers working sign-in
details. Prepare them, do not create anything yet:

1. A disposable XMPP account on a test server the holder controls, with no real contacts
   or messages, and a second disposable account to exchange messages with.
2. The password lives only in the holder's password manager or Infinitary Secrets, and
   goes into Play Console → App content → App access, where Google stores it. It never
   goes in this repository, an issue, a pull request or a story. Give the reviewer the
   XMPP address, server and password as separate fields, plus any steps.
3. Instructions for the reviewer: "Fluux has no sign-up. Open the app, enter the XMPP
   address and password given, and sign in. Send a message to the second account to see
   a chat." Add that the server is a test server, not operated by ProcessOne.
4. Google reviews a fully configured first internal rollout; later internal updates are
   generally not reviewed beforehand but may be reviewed afterwards. Keep the App access
   credentials valid and reusable for as long as the Console lists them. Rotate or remove
   them in the Console first, and retire the accounts only after that. Removing an
   account early makes any review fail on sign-in.

Which test server hosts the accounts is an open choice for the holder; this task created
nothing. After the holder consents, an automated browser session enters these values in the Console;
the holder keeps only the sign-in, the declarations and the final approval.

## Account creation and deletion

Proposed answer: the app does not let people create an account. Fluux signs in to an existing XMPP account (no sign-up screen; in-band registration is not implemented, only password change), so Play's in-app account deletion requirement and the deletion URL do not apply. The policy states that the provider deletes accounts and that Fluux removes local data. Re-check if registration is ever added.

## Abuse, blocking, reporting and child safety

Checked in the code and policy on this branch.

| Control | State | Evidence |
| --- | --- | --- |
| Block a one-to-one contact | Present, provider-dependent: Block in the one-to-one chat header and in the contact's profile sends an XMPP blocking command (XEP-0191) to the server, and the blocklist syncs. It works only where the account's server supports XEP-0191 and enforces it; Fluux cannot enforce it on a server that does not, and the policy and the store text must not promise otherwise. | `ChatHeader.tsx`, `ContactProfileView.tsx`, `SUPPORTED_XEPS.md` |
| Ignore a room participant | Present: hides their messages for you; stored in your own account. | `docs/XEP-IGNORED_USERS.md` |
| Moderate a room | Moderators can kick and ban from the occupant panel. This is not a report to the developer. | `OccupantPanel.tsx` |
| In-app report of a user or message | **Absent.** No report action, no XEP-0377 spam report, no feedback address in the message or room menus. The only in-app outbound link is "Report an issue", a public GitHub issue tracker, unsuitable for abuse or child-safety reports. | search of `apps/fluux/src`, `packages/fluux-sdk/src` |
| Published rules and point of contact | Policy now has an Abuse and safety section with the privacy address. Whether that mailbox is staffed to receive child-safety notices from Google is not established. | `docs/PRIVACY.md` |
| Terms of use shown or accepted in app | Absent. | search |

Applicability, without confusing federation with an exemption. Google's User
Generated Content policy asks apps with user-to-user content for an in-app way to report
objectionable content and users, and in-app blocking for apps with one-to-one
interaction. The Child Safety Standards policy covers apps in named categories
(social, dating, anonymous or random chat) whatever the audience, and Play Console asks
every app to declare it. Fluux is a general messaging client, filed under
Communication: it is probably not in a named category, but the declaration form still
applies and the UGC rules apply to its chats and rooms. That Fluux does not host the
server does not remove those obligations from the app: Google reviews the app, not the
federated service, and a policy of "ask the server operator" does not give users an in-app report path.
The Windows Store plan reaches the same conclusion for the same code
([`MICROSOFT_STORE.md`](MICROSOFT_STORE.md), reporting row).

Result: blocking is present for one-to-one chat but depends on the user's server supporting it, which the pilot should confirm on the test server. In-app reporting, user-facing rules and a
confirmed safety contact are **not covered**. No closed test and no production
request is prepared until they exist. Internal testing, which does not open the listing,
is unaffected.

## Minimal tester list

No invitation has been sent. Addresses are Google accounts, supplied by the holder in
the Console's own list and not kept in this repository.

| # | Who | Why this person is needed |
| --- | --- | --- |
| 1 | The account holder's own Google account | Sees the internal track and checks the Console. |
| 2 | One QA tester on an ARM64 phone with the GitHub 0.19.3 APK installed | The only way to prove the update from the GitHub APK and a Play-to-Play update. |
| 3 | A second tester on a different phone, no GitHub APK | Fresh-install check and a second device. Drop if no second phone exists; the minimum for the plan is rows 1 and 2. |

Internal testing allows up to 100 testers; add nobody else for the pilot. If Google
requires a closed test for this account, internal testers do not count toward its 12
testers over 14 days.

## Before a closed test or production

Already settled for this release: internal testing first, France as the first public
market, and a pilot with few testers. In-app reporting, published rules and a staffed
safety contact are not built. They are the prerequisite before any closed test or
production request; this file prepares neither. The internal track needs none of them
because it does not open the listing, and the pilot must not be widened until they exist.
Reporting is also open for the Windows Store.
