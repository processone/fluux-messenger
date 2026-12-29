# Fluux Messenger product direction

This summary records the design goals behind the June 2026 proposals.
See the [roadmap](ROADMAP_2026.md) for priorities.

## 4. Architecture

Keep account identity, connection state and stored messages scoped to the same
session. The [multi-account design](MULTI_ACCOUNT.md) explores what that means
when a user switches accounts.

### 4.1 SDK

The SDK should let another XMPP application reuse protocol behavior without
depending on the Fluux interface. See the [extension design](2026-06-09-sdk-extensibility-design.md).

## 5. Joining a community

An invitation should take a new user from a link to the intended conversation.
For the proposed flow, see [invitations](2026-06-09-invitation-flow-design.md).
