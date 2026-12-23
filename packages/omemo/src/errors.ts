/**
 * Why an OMEMO operation failed, so callers can tell a genuinely broken
 * session (worth repairing) from failures that must never reset one.
 *
 * - `duplicate`: the message was already consumed (a replay or double delivery).
 * - `not-addressed`: the message carries no key for this device and account.
 * - `malformed`: the wire data or payload is unreadable or fails its own check,
 *   including a message whose MAC does not verify and a key exchange naming a
 *   signed prekey we never published. Anyone able to inject a stanza can produce
 *   these, so one alone is never a reason to replace a session.
 *   A counter further ahead than one message may move a chain is read before the MAC, so it is also malformed.
 * - `session-broken`: there is no session for the sender and the message is not a key exchange.
 */
export type OmemoErrorCode = 'duplicate' | 'not-addressed' | 'malformed' | 'session-broken'

export class OmemoError extends Error {
  readonly code: OmemoErrorCode
  /** For `duplicate`: the identity key the session recorded for the sender. */
  readonly senderIdentityKey?: Uint8Array
  /**
   * For `malformed`: the message is well formed, but no key we hold opens it. The sender may be
   * using a session or a prekey we no longer have, or the message may be forged.
   */
  readonly noMatchingKey: boolean
  constructor(code: OmemoErrorCode, message: string, senderIdentityKey?: Uint8Array, noMatchingKey = false) {
    super(message)
    this.name = 'OmemoError'
    this.code = code
    this.noMatchingKey = noMatchingKey
    if (senderIdentityKey) this.senderIdentityKey = senderIdentityKey
  }
}
