# From account creation to universal conversation links

**Roadmap proposal · 2026-12-21**

Scope covers Fluux Messenger, the Fluux SDK and ejabberd. The baseline comes from source review of Fluux `7fca6cd2a` and ejabberd `4fbfd1483`. Live interoperability remains to be tested.

## Product goal

Alice can reach Bob without knowing whether he uses XMPP. She shares one HTTPS link through a channel they already use. Bob opens it in a browser, chooses an existing account or creates one with the suggested provider, and replies to Alice. He can install Fluux later.

**Build account creation first.** Both ordinary signup and invited signup need the same registration machinery. Operators must be able to offer the second while keeping the first closed. Existing XMPP users can skip registration entirely.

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

### 1. Create an account in Fluux

Add **Create account** to [LoginScreen](../apps/fluux/src/components/LoginScreen.tsx). Start with a deployment default or a domain entered by the user. Reuse endpoint discovery and the [TLS trust policy](TLS_TRUST_POLICY.md).

- **SDK** — Open a short-lived registration stream separate from the [authenticated connection](../packages/fluux-sdk/src/core/modules/Connection.ts). Fetch the registration form, submit it, close the stream and sign in normally. Allow an optional authorization step before fetching the form. Keep registration out of reconnect, stream resumption and saved account state.
- **App** — Support username and password first. Respect reserved usernames, explain duplicate names and password rejection, and handle closed registration. For required fields, CAPTCHA or redirects the client cannot complete, offer the provider's registration page when available or explain the limitation.
- **ejabberd** — Exercise ordinary signup on a controlled test host. Keep a second host invitation-only. No change to production signup policy is required.

**Exit test** — A new user can create an account, sign in, reconnect and send a message. Cancellation leaves an existing session intact. If the registration response is lost, try signing in before repeating registration.

### 2. Accept an invitation before login

Use server-generated test links before building the sender UI. Capture the HTTPS fragment before the web hash router starts. Route native XMPP links to the same invitation handler. Parse the action explicitly and restrict domain-only addresses to actions that support them.

| Incoming link | Recipient experience |
| --- | --- |
| `xmpp:alice@example.org?roster;preauth=TOKEN;ibr=y` | Alice is the inviter. Offer signup on example.org or an existing account. |
| Same roster link without `ibr=y` | Offer an existing account or independent signup elsewhere. The link gives no permission to register on Alice's server. |
| `xmpp:example.org?register;preauth=TOKEN` | Offer registration on example.org. No conversation target is implied. |
| `xmpp:bob@example.org?register;preauth=TOKEN` | Bob is the proposed account name. Never treat Bob as the inviter. |

For invited signup, check for `urn:xmpp:ibr-token:0`, submit the preauthorization IQ, then run step 1 on that stream. For an existing account, use its own provider and skip registration. Ask before switching accounts or sharing presence.

After login with a **roster invitation**, send subscription presence containing the token to Alice. Confirm the reciprocal roster state and open Alice's chat. ejabberd can provision both sides automatically for its separate `account_subscription` invitation type. Do not assume every successful registration has done so.

**Exit test** — Test new, local and remote accounts. A failed subscription after successful signup can be retried without creating another account. Expired, revoked and already used links have a clear recovery path.

### 3. Generate and share a conversation link

Expose **Invite by link** in New conversation. Execute `urn:xmpp:invite#invite` on the sender's domain and read `uri`, `expire` and optional `landing-url`. Prefer the HTTPS link for recipients without an app. Only advertise browser signup when both the landing page and registration permission are available. Reserve `urn:xmpp:invite#create-account` for account provisioning.

On ejabberd, follow the [module configuration](https://docs.ejabberd.im/admin/configuration/modules/#mod_invites).

- Enable secure WebSocket access, roster handling, ad-hoc commands, `mod_invites` and `mod_register`.
- For invite-only signup, restrict `mod_register.allow_modules` to `[mod_invites]`. Grant `mod_invites.access_create_account` to trusted issuers. Set an expiry and account invitation quota. Verify how limits apply to roster invitations separately.
- Point `landing_page` at a Fluux deployment, for example `https://chat.example.org/invite/#{{ invite.uri|strip_protocol }}`. Serve the web entry point there and test encoding through the actual proxy and browser.

**First release gate** — Alice shares a link and goes offline. Bob opens it in a fresh browser, creates an account and replies. With offline delivery configured, Alice receives one copy on reconnect. Repeat with Bob's existing federated account. Measure time from opening the link to the first successful reply and compare with the June design's 60-second goal.

### 4. Reach phone and email contacts privately

Start with system sharing, copy link and QR. Alice can choose Bob in Messages or Mail without granting Fluux address book access. Add a native contact picker later if it reduces friction. Keep phone numbers and email addresses out of the server request.

An email address and a JID can look identical. Let Alice choose between messaging a JID and sending an invitation. Never probe both. A forwarded link does not prove who accepted it. Ask before associating the resulting JID with a local contact.

**Exit test** — Sharing works with contacts permission denied. The shared text contains no private message body. The UI distinguishes handing a link to another application from delivery or acceptance.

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
