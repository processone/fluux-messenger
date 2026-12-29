import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import { Lock } from 'lucide-react'
import { Tooltip } from '@/components/Tooltip'
import { unsupportedEncryptionCopy } from '@/utils/messagePreviewText'
import type { BaseMessage } from '@fluux/sdk'

interface UnsupportedEncryptionNoticeProps {
  info: NonNullable<BaseMessage['unsupportedEncryption']>
  messageType: BaseMessage['type']
}

/**
 * Rendered inside a message bubble when {@link BaseMessage.unsupportedEncryption}
 * is set — the SDK received an encrypted stanza whose protocol no registered
 * plugin handles (e.g. OMEMO). We deliberately suppress the sender's plaintext
 * fallback `<body>` (its wording and language are chosen by the sender's client,
 * so it reads like a real message) and show a localized notice instead.
 *
 * The notice has no recovery action: enabling a method later cannot recover
 * the payload of a message already stored without it.
 */
export const UnsupportedEncryptionNotice = memo(function UnsupportedEncryptionNotice({
  info,
  messageType,
}: UnsupportedEncryptionNoticeProps) {
  const { t } = useTranslation()
  const { label, tooltip } = unsupportedEncryptionCopy(info, messageType, t)
  return (
    <Tooltip
      content={tooltip}
      position="top"
      className="flex items-center gap-2 text-fluux-muted italic"
    >
      <Lock className="size-3.5 flex-shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </Tooltip>
  )
})
