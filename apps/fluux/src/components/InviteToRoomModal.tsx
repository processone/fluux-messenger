import { useId, useState } from 'react'
import { TextInput } from './ui/TextInput'
import { useTranslation } from 'react-i18next'
import { getBareJid, useRoomActions, type Room } from '@fluux/sdk'
import { UserPlus, Send } from 'lucide-react'
import { ContactSelector } from './ContactSelector'
import { ModalShell } from './ModalShell'
import { useToastStore } from '@/stores/toastStore'

interface InviteToRoomModalProps {
  isOpen: boolean
  onClose: () => void
  room: Room
}

/**
 * Modal for inviting contacts to a MUC room.
 * Uses XEP-0045 mediated invitations (fire-and-forget).
 *
 * Invitations are `<message>` stanzas — sendStanza() resolves immediately
 * when bytes are sent. Server rejections arrive as separate async error
 * stanzas, handled via the `room:invite-error` SDK event and surfaced
 * through the toast system.
 *
 * The wrapper returns null when closed so the inner content (and its hooks)
 * does not subscribe while the modal isn't visible. Always-mounted callers
 * would otherwise re-render on every room store update.
 */
export function InviteToRoomModal(props: InviteToRoomModalProps) {
  if (!props.isOpen) return null
  return <InviteToRoomModalContent {...props} />
}

function InviteToRoomModalContent({ onClose, room }: InviteToRoomModalProps) {
  const { t } = useTranslation()
  const contactsId = useId()
  const reasonId = useId()
  const { inviteMultipleToRoom } = useRoomActions()
  const addToast = useToastStore((s) => s.addToast)
  const [selectedContacts, setSelectedContacts] = useState<string[]>([])
  const [reason, setReason] = useState('')

  // Occupants' real JIDs usually carry a resource, while the roster holds bare JIDs.
  const occupantBareJids = new Set(
    Array.from(room.occupants.values())
      .flatMap(o => (o.jid ? [getBareJid(o.jid).toLowerCase()] : [])),
  )
  const isInRoom = (jid: string) => occupantBareJids.has(getBareJid(jid).toLowerCase())
  const alreadyInRoom = t('rooms.alreadyInRoom')

  // Someone chosen before they joined the room is cleared for good: if they leave
  // again, they are invited only after being chosen again.
  const invitees = selectedContacts.filter(jid => !isInRoom(jid))
  if (invitees.length !== selectedContacts.length) setSelectedContacts(invitees)

  const handleInvite = () => {
    if (invitees.length === 0) return

    try {
      void inviteMultipleToRoom(room.jid, invitees, reason || undefined)
      addToast('success', t('rooms.invitationsSent'))
      onClose()
    } catch (err) {
      // Only catches synchronous errors (e.g., not connected)
      console.error('Failed to send invitations:', err)
      addToast('error', t('rooms.inviteError'))
    }
  }

  const title = (
    <span className="flex items-center gap-2">
      <UserPlus className="size-5 text-fluux-brand" />
      {t('rooms.inviteToRoom')}
    </span>
  )

  return (
    <ModalShell title={title} onClose={onClose} width="max-w-md" panelClassName="max-h-[80vh] flex flex-col">
      {/* Content */}
      <div className="p-4 space-y-4 overflow-y-auto">
        {/* Room info */}
        <div className="text-sm text-fluux-muted">
          {t('rooms.invitingTo', { room: room.name || room.jid })}
        </div>

        {/* Contact selector */}
        <div>
          <label htmlFor={contactsId} className="block text-sm text-fluux-muted mb-1">
            {t('rooms.selectContacts')}
          </label>
          <ContactSelector
            inputId={contactsId}
            selectedContacts={invitees}
            onSelectionChange={setSelectedContacts}
            placeholder={t('rooms.searchContactsToInvite')}
            getUnavailableNote={jid => (isInRoom(jid) ? alreadyInRoom : undefined)}
          />
        </div>

        {/* Optional reason */}
        <div>
          <label htmlFor={reasonId} className="block text-sm text-fluux-muted mb-1">
            {t('rooms.inviteReason')}
          </label>
          <TextInput
            id={reasonId}
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('rooms.inviteReasonPlaceholder')}
            className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                       border border-transparent
                       placeholder:text-fluux-muted"
          />
        </div>
      </div>

      {/* Footer */}
      <div className="flex justify-end gap-2 px-4 py-3 border-t border-fluux-hover">
        <button
          type="button"
          onClick={onClose}
          className="px-4 py-2 text-sm text-fluux-muted hover:text-fluux-text
                     hover:bg-fluux-hover rounded transition-colors"
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          onClick={handleInvite}
          disabled={invitees.length === 0}
          className="px-4 py-2 text-sm bg-fluux-brand text-fluux-text-on-accent rounded
                     hover:bg-fluux-brand-hover transition-colors
                     disabled:opacity-50 disabled:cursor-not-allowed
                     flex items-center gap-2"
        >
          <Send className="rtl-mirror size-4" />
          {t('rooms.sendInvitations', { count: invitees.length })}
        </button>
      </div>
    </ModalShell>
  )
}
