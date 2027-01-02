import { useState, useRef, useEffect } from 'react'
import { TextInput } from './ui/TextInput'
import { useTranslation } from 'react-i18next'
import { Zap } from 'lucide-react'
import { useConnection, useRoomActions, resolveDefaultMucNick } from '@fluux/sdk'
import { useChatStore } from '@fluux/sdk/react'
import { useModalInput } from '@/hooks'
import { ModalShell } from './ModalShell'
import { ContactSelector } from './ContactSelector'

interface CreateQuickChatModalProps {
  onClose: () => void
}

export function CreateQuickChatModal({ onClose }: CreateQuickChatModalProps) {
  const { t } = useTranslation()
  const { jid: userJid, ownNickname } = useConnection()
  const { createQuickChat, setActiveRoom } = useRoomActions()
  // NOTE: Use direct store subscription to avoid re-renders from activeMessages changes
  const setActiveConversation = useChatStore((s) => s.setActiveConversation)
  const [topic, setTopic] = useState('')
  const [nickname, setNickname] = useState('')
  const [selectedContacts, setSelectedContacts] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const inputRef = useModalInput<HTMLInputElement>()
  const nicknameInitialized = useRef(false)

  // Default nickname from profile username (PEP nick), else JID local part (only once)
  useEffect(() => {
    if (nicknameInitialized.current) return
    const defaultNick = resolveDefaultMucNick(ownNickname, userJid)
    if (defaultNick) {
      setNickname(defaultNick)
      nicknameInitialized.current = true
    }
  }, [ownNickname, userJid])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    const trimmedNickname = nickname.trim()
    const trimmedTopic = topic.trim()

    if (!trimmedNickname) {
      setError(t('rooms.pleaseEnterNickname'))
      return
    }

    setCreating(true)
    try {
      const invitees = Array.from(selectedContacts)
      const roomJid = await createQuickChat(trimmedNickname, trimmedTopic || undefined, invitees.length > 0 ? invitees : undefined)
      void setActiveConversation(null)
      void setActiveRoom(roomJid)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('rooms.failedToCreateQuickChat'))
    } finally {
      setCreating(false)
    }
  }

  const title = (
    <span className="flex items-center gap-2">
      <Zap className="size-5 text-amber-500" />
      {t('rooms.createQuickChat')}
    </span>
  )

  return (
    <ModalShell title={title} onClose={onClose} width="max-w-md" panelClassName="max-h-[90vh] flex flex-col">
      <form onSubmit={handleSubmit} className="p-4 space-y-4 overflow-y-auto flex-1">
        <p className="text-sm text-fluux-muted">
          {t('rooms.quickChatDescription')}
        </p>

        <div>
          <label htmlFor="quick-chat-topic" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
            {t('rooms.topic')} <span className="normal-case font-normal">({t('common.optional')})</span>
          </label>
          <TextInput
            ref={inputRef}
            id="quick-chat-topic"
            type="text"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder={t('rooms.topicPlaceholder')}
            disabled={creating}
            className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                       border border-transparent
                       placeholder:text-fluux-muted disabled:opacity-50"
          />
        </div>

        <div>
          <label htmlFor="quick-chat-nickname" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
            {t('rooms.nickname')}
          </label>
          <TextInput
            id="quick-chat-nickname"
            type="text"
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            placeholder={t('rooms.nicknamePlaceholder')}
            disabled={creating}
            className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                       border border-transparent
                       placeholder:text-fluux-muted disabled:opacity-50"
          />
        </div>

        {/* Contact selector */}
        <div>
          <label htmlFor="quick-chat-contacts" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
            {t('rooms.inviteContacts')} <span className="normal-case font-normal">({t('common.optional')})</span>
          </label>
          <ContactSelector
            inputId="quick-chat-contacts"
            selectedContacts={selectedContacts}
            onSelectionChange={setSelectedContacts}
            disabled={creating}
          />
        </div>

        {error && (
          <p className="text-sm text-fluux-error">{error}</p>
        )}

        {/* Actions */}
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 px-4 py-2 text-fluux-text bg-fluux-bg rounded hover:bg-fluux-hover transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            disabled={creating || !nickname.trim()}
            className="flex-1 px-4 py-2 text-white bg-amber-500 rounded hover:bg-amber-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {creating ? t('rooms.creating') : t('common.create')}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}
