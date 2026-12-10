import type { BaseMessage } from '../core/types'

/**
 * A message arrived end-to-end encrypted if it was successfully decrypted
 * (`securityContext` set), is still awaiting a deferred decrypt
 * (`encryptedPayload` set), or used an encryption protocol this client cannot
 * decrypt (`unsupportedEncryption` set). Quoting it in a cleartext reply would
 * leak the original.
 */
export function isEncryptedSource(
  message: Pick<BaseMessage, 'securityContext' | 'encryptedPayload' | 'unsupportedEncryption'>,
): boolean {
  return !!(message.securityContext || message.encryptedPayload || message.unsupportedEncryption)
}
