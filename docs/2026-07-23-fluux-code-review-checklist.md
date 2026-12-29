# Fluux Messenger code review checklist

Start with the behavior a user or SDK caller can observe. Name the state that owns it
and add a regression test that fails before the fix. For changes spanning the app and
SDK, check both the state transition and what the user sees.

| Area | Questions for the reviewer |
| --- | --- |
| History and unread counts | Does replaying a message change its identity or count it twice? Can a reconnect advance the read marker without the user reading anything? |
| Encryption | Does an unavailable key prevent plaintext fallback? Does a failed lookup leave trust and recovery data intact? |
| Accounts | Can a late response from the previous account change the current session, credentials or cache? |
| Persistence | Can a delayed save overwrite newer state? Does the fix survive a reload with an existing profile? |
| Conversation list | Does loading earlier history preserve the visible message? Can a background update move the reader to the bottom? |
| Interaction | Can keyboard users reach and dismiss the control and recover focus? Does the narrow layout still work? |

For each affected area, reproduce the failure, apply the change and repeat the same
steps. Include a normal case alongside the regression. Report the platform tested and
any cases you could not run. Use synthetic data in examples and screenshots.

See [contribution checks](../CONTRIBUTING.md), [archive recovery](MAM_CATCHUP.md),
[encryption](ENCRYPTION.md) and the [scroll contract](2026-07-23-scroll-positioning-contract.md).
