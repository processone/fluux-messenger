import { useTranslation } from 'react-i18next'
import { detectArmorKind, parseArmorPassphraseFormat } from '@fluux/openpgp-plugin'
import { RestorePassphraseDialog } from './RestorePassphraseDialog'

/** A private key as GnuPG exports it: the key's own passphrase opens it, not a backup's. */
export function hasOwnPassphrase(file: string): boolean {
  return detectArmorKind(file) === 'private-key'
}

interface KeyFilePassphraseDialogProps {
  /** The armored text of the file the user chose. */
  file: string
  onConfirm: (passphrase: string) => Promise<void>
  onCancel: () => void
  title?: string
  body?: string
  confirmLabel?: string
  /** Pass the passphrase on exactly as typed, surrounding spaces included. */
  verbatim?: boolean
  /** Hide the warning about the key being replaced, for a step that only reads the file. */
  hideReplaceWarning?: boolean
}

/**
 * Asks for the passphrase of a chosen key file, whichever program made it.
 *
 * The file settles the field: free text with a reveal toggle and no autofill,
 * or the masked dashed input for a Fluux backup
 * (Passphrase-Format: xep0373).
 */
export function KeyFilePassphraseDialog({ file, title, body, confirmLabel, ...rest }: KeyFilePassphraseDialogProps) {
  const { t } = useTranslation()
  return (
    <RestorePassphraseDialog
      title={title ?? t('settings.encryption.importFileDialogTitle')}
      body={body ?? t('settings.encryption.importFileDialogBody')}
      confirmLabel={confirmLabel ?? t('settings.encryption.importFileAction')}
      mode="import"
      isBackupCode={parseArmorPassphraseFormat(file) === 'xep0373'}
      placeholder={hasOwnPassphrase(file) ? t('settings.encryption.keyFilePassphrasePlaceholder') : undefined}
      warning={t('settings.encryption.importFileWarning')}
      {...rest}
    />
  )
}
