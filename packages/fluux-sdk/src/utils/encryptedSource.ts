import type { RenderabilityCheckFields } from './messageRenderability'
import type { BaseMessage } from '../core/types/message-base'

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

export type EncryptedContent = Pick<RenderabilityCheckFields, 'encryptedPayload' | 'unsupportedEncryption'> &
  Pick<BaseMessage, 'contentAvailability'>

/** Signature verification can retain ciphertext even after the content is known. */
export function hasUnresolvedContent(row: EncryptedContent): boolean {
  const state = row.contentAvailability?.state
  return !!row.unsupportedEncryption || (!!row.encryptedPayload && state !== 'verification' && state !== 'ready')
}
