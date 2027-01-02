/**
 * Why the server backup never opened: the request for it failed (`lookup`), or
 * what the server sent is not a readable OpenPGP message (`data`). A passphrase
 * the backup refused, and anything after it opened, is neither.
 *
 * Travels as the `cause` of the plugin error, whose message stays that of the
 * original failure. Internal to the plugin: a host reads the codes of `unlock`.
 */
export class BackupNotOpenedError extends Error {
  override readonly cause: unknown
  constructor(readonly stage: 'lookup' | 'data', failure: unknown) {
    super(failure instanceof Error ? failure.message : String(failure))
    this.name = 'BackupNotOpenedError'
    this.cause = failure
  }
}
