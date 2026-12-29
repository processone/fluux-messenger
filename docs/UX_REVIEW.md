# Reviewing the Fluux interface

Use the [demo](DEMO_MODE.md) with synthetic data. Check desktop and narrow
layouts, both themes and keyboard navigation. The section numbers below match
the references in the components and their tests.

## 1. Login

- **1.1** Check how a new user finds the account setup or invitation path.
- **1.4** Enter a malformed address. The form should explain what needs fixing before connecting.

## 3. Conversation list

- **3.1** Compare rows with and without unread messages. The badge should overlay
  the avatar without shifting the name or preview.

## 4. Network changes

- **4.2** Disconnect during a conversation. Check that the composer communicates
  whether a message is queued, then reconnect and check for duplicate sends.

Run `npm run ux:audit` for screenshots. Set `FLUUX_UX_OUTPUT_DIR` to choose
a destination. Include only the relevant, sanitized examples in a bug report.
