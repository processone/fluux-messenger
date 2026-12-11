import { useState } from 'react'
import { TextInput } from './ui/TextInput'
import { useTranslation } from 'react-i18next'
import { useRoster } from '@fluux/sdk'
import { useModalInput } from '@/hooks'
import { ModalShell } from './ModalShell'
import { DialogFormActions } from './DialogFormActions'

interface AddContactModalProps {
  onClose: () => void
  /** Address to fill in, such as from an xmpp: subscribe link. */
  initialJid?: string
}

export function AddContactModal({ onClose, initialJid = '' }: AddContactModalProps) {
  const { t } = useTranslation()
  const { addContact } = useRoster()
  const [jid, setJid] = useState(initialJid)
  const [nick, setNick] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const inputRef = useModalInput<HTMLInputElement>()

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    const trimmedJid = jid.trim()
    const trimmedNick = nick.trim()

    if (!trimmedJid) {
      setError(t('contacts.pleaseEnterJid'))
      return
    }

    // Basic JID validation
    if (!trimmedJid.includes('@')) {
      setError(t('contacts.invalidJidFormat'))
      return
    }

    setSending(true)
    try {
      await addContact(trimmedJid, trimmedNick || undefined)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('contacts.failedToSendRequest'))
    } finally {
      setSending(false)
    }
  }

  return (
    <ModalShell title={t('contacts.addContact')} onClose={onClose}>
      <form onSubmit={handleSubmit} className="p-4 space-y-4">
        <div>
          <label htmlFor="contact-jid" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
            {t('contacts.jidLabel')}
          </label>
          <TextInput
            ref={inputRef}
            id="contact-jid"
            type="text"
            value={jid}
            onChange={(e) => setJid(e.target.value)}
            placeholder={t('login.jidPlaceholder')}
            disabled={sending}
            className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                       border border-transparent
                       placeholder:text-fluux-muted disabled:opacity-50"
          />
        </div>

        <div>
          <label htmlFor="contact-nick" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
            {t('contacts.nicknameLabel')} <span className="font-normal normal-case">{t('contacts.nicknameOptional')}</span>
          </label>
          <TextInput
            id="contact-nick"
            type="text"
            value={nick}
            onChange={(e) => setNick(e.target.value)}
            placeholder={t('contacts.nicknamePlaceholder')}
            disabled={sending}
            className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                       border border-transparent
                       placeholder:text-fluux-muted disabled:opacity-50"
          />
        </div>

        {error && (
          <p className="text-sm text-fluux-error">{error}</p>
        )}
        <p className="text-xs text-fluux-muted">
          {t('contacts.subscriptionNote')}
        </p>

        <DialogFormActions
          cancelLabel={t('common.cancel')}
          submitLabel={sending ? t('contacts.sending') : t('contacts.addContact')}
          submitDisabled={sending || !jid.trim()}
          onCancel={onClose}
        />
      </form>
    </ModalShell>
  )
}
