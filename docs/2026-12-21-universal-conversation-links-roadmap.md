# Joining Fluux by invitation, linking contacts and choosing who can interrupt

**Roadmap proposal · 2026-12-21**

Scope covers Fluux Messenger, the Fluux SDK and ejabberd. The baseline comes from source review of Fluux `7fca6cd2a` and ejabberd `4fbfd1483`. Live interoperability remains to be tested.

## Product goal

Alice shares a link by SMS or email. Bob opens it in a browser and sees **Join Alice** and **I already have an account** together. If the invitation allows registration, Fluux suggests Alice's provider. Bob chooses a username, sees his full address and confirms. He can reply without installing an app, comparing providers or uploading his contacts.

**Make invitations the default way to join.** Build account creation around a provider that keeps public signup closed. Keep provider choice available without requiring a decision up front.

| How Bob arrives | Primary action | Alternative |
| --- | --- | --- |
| Registration-enabled invitation | Join Alice on her provider. Show the provider and proposed address before submission. | Use an existing account or choose another provider. |
| Existing account, signed in or signed out | Sign in if needed, confirm the account and add Alice locally or through federation. | Switch accounts explicitly. |
| Contact-only link | Sign in to add Alice. | Register independently, then resume the contact request. |
| No invitation or account | Suggest one deployment-approved provider accepting signups, if available. | Change provider, enter a domain or request an invitation from a contact. |

Explain that the domain is part of the address. Changing provider later can mean a new address. Never silently switch hosts or send an invitation token to a different registration service.

The first release promises **“Open a chat with Alice.”** Bob sends the first message. [Echo](https://gaelduval.com/echo-a-messenger-the-way-it-should-be/) goes further by letting Alice write before Bob has an identity. Delivering that message while Alice is offline is a separate milestone.

This extends the [June invitation design](2026-06-09-invitation-flow-design.md) to person-to-person conversations. The admin console, team room provisioning and bulk invitations can build on the same registration flow. None is a prerequisite for a direct chat.

## What we can reuse

| Capability | ejabberd | Fluux work remaining |
| --- | --- | --- |
| [XEP-0077 registration](https://xmpp.org/extensions/xep-0077.html) | `mod_register` serves registration forms and enforces provider policy. | Add pre-login registration. The existing password change in [Profile](../packages/fluux-sdk/src/core/modules/Profile.ts) assumes an authenticated user. |
| [XEP-0445 invited signup](https://xmpp.org/extensions/xep-0445.html) | `mod_invites_register` handles token authorization before registration. | Detect the stream feature and authorize on the same connection used for the form. |
| [XEP-0379 contact subscription](https://xmpp.org/extensions/xep-0379.html) | `mod_invites` handles local and federated subscription requests with a token. | Extend [Roster](../packages/fluux-sdk/src/core/modules/Roster.ts) to send pre-authorized presence and reconcile reciprocal subscriptions. |
| [XEP-0401 invitation generation](https://xmpp.org/extensions/xep-0401.html) | `mod_invites` issues tokens and renders optional landing URLs. | Discover user commands independently of [Admin](../packages/fluux-sdk/src/core/modules/Admin.ts), which filters for administrative commands. |
| Link handling | An external HTTPS landing page can point to Fluux Web. | Extend [URL handling](URL_SCHEMES.md) before login. The [URI parser](../packages/fluux-sdk/src/utils/xmppUri.ts) requires an @ sign and the [router](../apps/fluux/src/utils/deepLinkRouter.ts) treats registration as ordinary navigation. |

ejabberd declares support for the three invitation extensions since 26.01. **No new server module is expected for the first release.** Discover capabilities per provider and account. A server version alone says nothing about enabled modules or permissions.

## Delivery sequence

### 1. Register on an invitation-only server

Start with a server-issued invitation in [LoginScreen](../apps/fluux/src/components/LoginScreen.tsx). Reuse endpoint discovery and the [TLS trust policy](TLS_TRUST_POLICY.md). The same registration code can later support standalone **Create account** where public signup is available.

- **SDK** — Open a short-lived registration stream separate from the [authenticated connection](../packages/fluux-sdk/src/core/modules/Connection.ts). For invited signup, require the `urn:xmpp:ibr-token:0` feature and submit the preauthorization IQ before requesting the form. Fetch and submit the form on that stream, close it and sign in normally. Keep registration out of reconnect, stream resumption and saved account state.
- **App** — Support username and password first. Respect reserved usernames, explain duplicate names and password rejection, and handle closed registration. For required fields, CAPTCHA or redirects the client cannot complete, offer the provider's registration page when available or explain the limitation.
- **ejabberd** — Verify that registration fails without a valid invitation on the pilot host. Exercise public signup separately without changing production access rules.

**Avoid account enumeration.** Generate address suggestions locally. Submit the chosen name only to the selected provider during registration, after token authorization on an invitation-only host. Handle a conflict by offering another name. Avoid a public availability endpoint or parallel probes across domains. Limit attempts per token and source, including repeated conflicts. Check the deployed server's enforcement before rollout. Invitations reduce abuse but a valid token can still be misused.

**Exit test** — With public signup closed, Bob can register, sign in, reconnect and send a message. An invalid token or missing feature never triggers a public registration retry. A name conflict stays on the selected domain. Cancellation leaves an existing session intact. If the registration response is lost, try signing in before repeating registration.

### 2. Accept an invitation before login

Use server-generated test links before building the sender UI. Capture the HTTPS fragment before the web hash router starts. Route native XMPP links to the same invitation handler. Parse the action explicitly and restrict domain-only addresses to actions that support them.

| Incoming link | Recipient experience |
| --- | --- |
| `xmpp:alice@example.org?roster;preauth=TOKEN;ibr=y` | Alice is the inviter. Offer signup on example.org or an existing account. |
| Same roster link without `ibr=y` | Offer an existing account or independent signup elsewhere. The link gives no permission to register on Alice's server. |
| `xmpp:example.org?register;preauth=TOKEN` | Offer registration on example.org. No conversation target is implied. |
| `xmpp:bob@example.org?register;preauth=TOKEN` | Bob is the proposed account name. Never treat Bob as the inviter. |

For invited signup, run step 1 only after Bob confirms the provider. **I already have an account** must work before signup, even on a fresh browser. Keep the pending roster invitation through sign-in. Use Bob's own provider for authentication and send the token only in the subscription to Alice. If already signed in, show **Continue as bob@elsewhere.org** with a switch-account option. Ask before sharing presence. If Bob signs up elsewhere, resume the same contact request. Never create a second account on a failed login or blocked federation.

A registration-only URI has no contact target. Offer normal sign-in and explain that adding Alice requires a contact invitation. Use roster links for every person-to-person invitation Fluux creates.

After login with a **roster invitation**, send subscription presence containing the token to Alice. Confirm the reciprocal roster state and open Alice's chat. ejabberd can provision both sides automatically for its separate `account_subscription` invitation type. Do not assume every successful registration has done so.

**Exit test** — Test new, local and remote accounts. A failed subscription after successful signup can be retried without creating another account. Expired, revoked and already used links have a clear recovery path.

### 3. Generate and share a conversation link

Expose **Invite by link** in New conversation. Execute `urn:xmpp:invite#invite` on the sender's domain and read `uri`, `expire` and optional `landing-url`. Prefer the HTTPS link for recipients without an app. Only advertise browser signup when both the landing page and registration permission are available. Reserve `urn:xmpp:invite#create-account` for account provisioning.

On ejabberd, follow the [module configuration](https://docs.ejabberd.im/admin/configuration/modules/#mod_invites).

- Enable secure WebSocket access, roster handling, ad-hoc commands, `mod_invites` and `mod_register`.
- For invite-only signup, restrict `mod_register.allow_modules` to `[mod_invites]`. Grant `mod_invites.access_create_account` to trusted issuers. Ordinary users have no such grant by default. Set an expiry and account invitation quota. Test quota exhaustion, token revocation and expiry for both account and roster invitations.
- Point `landing_page` at a Fluux deployment, for example `https://chat.example.org/invite/#{{ invite.uri|strip_protocol }}`. Serve the web entry point there and test encoding through the actual proxy and browser.

#### One link, several ways to accept

Show Alice's address and provider on the HTTPS landing page. Keep **I already have an account** visible beside the signup action. Choosing an application and choosing an account are independent.

| Action | Handoff |
| --- | --- |
| **Continue in Fluux Web** | Default when an operator has configured a compatible web deployment. Resume the selected sign-in or registration path in the browser without installation. |
| **Open in my XMPP app** | Pass the original `xmpp:` roster URI on a user gesture. Keep the web option available if no handler opens. |
| **Get another app** | Offer a short platform-specific list. Label support for existing-account contact invitations and invited signup separately. After installation, ask Bob to reopen the original link. |

For ejabberd-hosted pages, reuse [the invitation templates and client catalogue](https://github.com/processone/ejabberd/tree/master/priv/mod_invites) through `templates_dir`. Start compatibility tests with Conversations, Monal and Dino from `apps.json`. List only tested flows and versions. The existing `webchat_url` button after successful registration does not handle pre-login invitations. Add an explicit Fluux Web handoff or serve the landing page directly in Fluux via `landing_page`. Keep installation URLs free of tokens, including app store referrer parameters.

**Acceptance checks** — With and without an installed handler, verify that opening the page or following a download link leaves the invitation usable. Test an existing remote account signed out, an already active local account and a cancelled account switch. Confirm no registration IQ is sent on the existing-account path.

**First release gate** — Alice shares a link and goes offline. Bob opens it in a fresh browser, creates an account on Alice’s invitation-only server without choosing a domain and replies. With offline delivery configured, Alice receives one copy on reconnect. Repeat with Bob's existing federated account. Measure time from opening the link to the first successful reply and compare with the June design's 60-second goal.

### 4. Link a direct conversation to a local contact

This work can start independently with existing accounts. Sharing a link through Messages, Mail, copy or QR must work without Contacts access. For someone Fluux already knows, a local link lets Alice find Bob again using the details she has saved.

1. Alice opens Bob's profile and selects **Link to contact**. Use a system picker where available. Show the selected contact and Bob's bare JID (his address without a device resource) for confirmation. Offer the same action after accepting an invitation. A forwarded link alone cannot establish identity.
2. Store the association on this device, scoped to Alice's Fluux account and Bob's bare JID. Keep only the local contact reference where supported. Resolve name, phone and email on device for search within authorized contacts. Keep the JID visible for disambiguation.
3. For an unmatched contact, offer **Invite**. Never assume an email address is also a JID. Keep contact details and their hashes out of server queries, roster updates, analytics and logs.
4. Support **Change contact** and **Unlink** without modifying the system address book or removing the XMPP contact. On revoked access or a missing contact, fall back to roster details. Never infer a new association from a recycled number. Clear local links when removing the account.

**Exit test** — Alice finds the same chat by local name, phone or email. Duplicate names require explicit selection. Test a forwarded invite, two Fluux accounts on one device, permission denial, deletion and unlinking. Sharing works without granting access and contains no private message body. Sending a link does not mark a message delivered.

### 5. Allow selected direct messages during Do Not Disturb

Add **Allow during Do Not Disturb** to the direct contact profile and a reviewable exception list in notification settings. A linked contact helps Alice recognize Bob. The exception also works with a roster contact alone. Linking, accepting an invitation or matching a phone number never grants permission to interrupt.

- **Scope** — Default off. Key each exception by receiving account and confirmed sender bare JID on this device. Show the JID beside the local name. Require separate approval for every address. Unlinking the address book entry leaves this explicit rule visible under the JID. Removing the account clears its rules.
- **Policy** — Use one decision in [desktop alerts](../apps/fluux/src/hooks/useDesktopNotifications.ts) and [sounds](../apps/fluux/src/hooks/useSoundNotification.ts). An allowed direct sender bypasses only Fluux DND. Preserve blocks, conversation mutes, notification permissions, sound preferences and existing read and duplicate checks. Recheck before delayed delivery. Keep room messages, mentions, invitations, reactions and subscription events under their existing rules.
- **Platforms** — Start with app-generated direct message alerts. Treat remote push separately where the app may be asleep or the sender unknown. Do not promise delivery through system Focus. Evaluate opt-in local contact attribution against the [macOS communication notification constraints](MACOS_COMMUNICATION_PROTOTYPE.md) and [notification contract](NOTIFICATION_CONTENT.md) on real devices.

**Exit test** — During DND, Bob's direct message can alert Alice while another sender and Bob's room mention stay silent. A muted Bob stays silent. Disabled sounds stay off. Test the same JID on another account, removal of an exception during delayed decryption, revoked Contacts access and normal delivery after DND ends.

## Later decisions requiring separate designs

| Goal | Decision needed before implementation |
| --- | --- |
| Reply before choosing permanent credentials | Compare a generated regular account with a time-limited guest identity. Define recovery, quotas, deletion and how to keep the same JID, keys and history. Anonymous login alone provides no durable account upgrade. |
| Read Alice's first message while she is offline | Define where an introduction waits before Bob has a JID, who may claim it, expiry, revocation and how it becomes one history entry across devices. A local draft requires Alice to reconnect. Ordinary offline delivery needs a known recipient. |
| End-to-end encrypted introduction | Specify what the link holder can read, how Bob verifies Alice and how the first exchange transitions to [Fluux encryption](ENCRYPTION.md). Require a security review before promising confidentiality. |
| Team onboarding | Reuse signup and add operator-managed invitations, room bookmarks and roster provisioning from the June design. Verify each provisioning feature separately. |

## Safety and verification across milestones

- Treat invitation tokens as secrets. Remove fragments from browser history after capture. Redact deep links, XML traces, diagnostics and server logs. The sharing channel can still see the link.
- Require explicit acceptance. Opening a URL or fetching a link preview must never create an account or establish a subscription. Test simultaneous claims, retries and expiration between registration and subscription.
- Test unsupported providers, blocked federation and interrupted sessions. Preserve ordinary login, room links and message links. Keep protocol tests in the SDK, navigation tests in the app and end-to-end checks on two federated test domains.
