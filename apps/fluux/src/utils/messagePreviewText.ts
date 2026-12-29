import { isSpamModerated } from './spamModeration'
import { getMessagePreview, type BaseMessage, type DecryptFailureReason } from '@fluux/sdk'
import { isOmemoNamespace, supportsOmemoEndpoint } from '@/e2ee/omemoAvailability'
import { platform } from '@/platform'

/** Minimal shape of the i18next `t` we rely on — avoids coupling to its generics. */
type TranslateFn = (key: string, options?: Record<string, unknown>) => string

type PreviewMessage = Parameters<typeof getMessagePreview>[0] &
  Pick<BaseMessage, 'isRetracted' | 'isModerated' | 'moderationReason' | 'unsupportedEncryption' | 'encryptedPayload' | 'securityContext' | 'contentAvailability'> &
  Partial<Pick<BaseMessage, 'type'>>

export function isOmittedDevice(message: Pick<BaseMessage, 'contentAvailability'>): boolean {
  return message.contentAvailability?.state === 'failed' && message.contentAvailability.reason === 'not-addressed'
}

export interface PreviewEncryptionState {
  decrypting: boolean
  locked: boolean
  enabled: boolean
}

/** Conversation-list policy only; other preview surfaces keep their existing policy. */
export function conversationDecryptionKey(message: PreviewMessage, state: PreviewEncryptionState): string | undefined {
  if (message.isRetracted || isSpamModerated(message) || message.unsupportedEncryption) return undefined
  if (isOmittedDevice(message)) return decryptFailureKey('not-addressed')
  if (message.encryptedPayload) {
    if (message.contentAvailability?.state === 'verification') return 'chat.encryption.previewVerification'
    if (!state.enabled) return 'chat.encryption.previewDisabled'
    if (state.locked) return 'chat.encryption.previewLocked'
    if (state.decrypting) return 'chat.encryption.previewDecrypting'
  }
  if (message.contentAvailability?.state === 'failed') return decryptFailureKey(message.contentAvailability.reason)
  return message.encryptedPayload ? 'chat.encryption.previewWaiting' : undefined
}

/**
 * Localized last-message preview / notification text.
 *
 * Words {@link getMessagePreview} through {@link wordMessagePreview}, substituting a localized notice for
 * messages whose `<body>` must not — or cannot — be surfaced verbatim:
 *
 *  1. **Retracted messages.** The store deliberately preserves `body` through a
 *     retraction, so the SDK preview would echo the text the sender just
 *     deleted; and a bodiless retraction would collapse to an empty preview.
 *     Ordinary retractions read "message deleted". Moderated Spam is hidden
 *     under the same policy as the conversation timeline.
 *  2. **Encrypted content.** Conversation rows pass explicit account/activity
 *     state for status wording. Other callers retain the message-bubble failure
 *     policy. Neither policy exposes a sender-supplied fallback as plaintext.
 *  3. **Unsupported-encryption messages.** The plaintext fallback body is chosen
 *     by the sender's client (e.g. "You received a message encrypted with
 *     OMEMO…"), so it reads like a real message. This keeps preview surfaces
 *     consistent with the in-bubble {@link UnsupportedEncryptionNotice}.
 *
 * Retraction is checked first: a retracted message is deleted regardless of how
 * it was encrypted.
 *
 * The retraction notice lives here rather than in each caller so every present
 * and future preview surface — sidebar, rooms list, command palette, desktop
 * notifications, reaction quotes, clipboard — is covered without repeating the
 * test. Callers that style a retraction (the sidebars italicise it) still read
 * `message.isRetracted` themselves: that is a presentation choice this shared
 * text derivation has no business making.
 */
export function formatLocalizedPreview(message: PreviewMessage, t: TranslateFn, encryption?: PreviewEncryptionState): string {
  if (isSpamModerated(message)) return ''
  if (message.isRetracted) return t('chat.messageDeleted')

  if (encryption) {
    const status = conversationDecryptionKey(message, encryption)
    if (status) return t(status)
  } else {
    if (isOmittedDevice(message)) return t(decryptFailureKey('not-addressed'))
    if (message.encryptedPayload) return t(decryptFailureKey(message.securityContext?.failureReason))
  }

  const unsupported = message.unsupportedEncryption
  if (unsupported) return unsupportedEncryptionCopy(unsupported, message.type, t).label
  // Previews show the comment, not what it quotes (reply cards in a chat use wordMessagePreview directly).
  return wordMessagePreview(message, t, { dropQuotes: true })
}

export function unsupportedEncryptionCopy(
  info: NonNullable<BaseMessage['unsupportedEncryption']>,
  messageType: BaseMessage['type'] | undefined,
  t: TranslateFn,
) {
  // Rooms cannot opt into OMEMO. In direct chats the notice describes the
  // setting at receipt, which may differ from the current setting.
  if (messageType === 'chat' && platform().shell === 'mobile' && supportsOmemoEndpoint() && isOmemoNamespace(info.namespace)) {
    return { label: t('chat.encryption.omemoWasOff'), tooltip: t('chat.encryption.omemoWasOffTooltip') }
  }
  return {
    label: info.name
      ? t('chat.encryption.unsupportedMessage', { method: info.name })
      : t('chat.encryption.unsupportedMessageGeneric'),
    tooltip: t('chat.encryption.unsupportedMethodTooltip', { method: info.name }),
  }
}

/** The SDK's preview parts as text in the reader's language, with no retraction or encryption policy. */
export function wordMessagePreview(
  message: Parameters<typeof getMessagePreview>[0],
  t: TranslateFn,
  options?: Parameters<typeof getMessagePreview>[1],
): string {
  const preview = getMessagePreview(message, options)
  switch (preview.type) {
    case 'text': return preview.text
    case 'poll': return `📊 ${preview.title}`
    case 'pollClosed': return `📊 ${t('preview.pollClosed', { title: preview.title })}`
    case 'attachment': return `${preview.emoji} ${preview.text ?? t(`preview.${preview.kind}`)}`
  }
}

/** Shared failure text for message bubbles and compact previews. */
export function decryptFailureKey(reason?: DecryptFailureReason): string {
  switch (reason) {
    case 'key-unavailable': return 'chat.encryption.couldNotDecryptKeyUnavailable'
    case 'signature-invalid': return 'chat.encryption.couldNotDecryptSignature'
    case 'not-addressed': return 'chat.encryption.deviceNotIncluded'
    default: return 'chat.encryption.couldNotDecryptUnreadable'
  }
}
