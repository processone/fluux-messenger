import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { FileAttachment, QuotedMessage } from '@fluux/sdk'
import { useXMPPContext, useRoster, roomStore, forwardQuoteText, forwardRequiresEncryption, getStorageScopeJid } from '@fluux/sdk'
import { useChatStore, useRoomStore } from '@fluux/sdk/react'
import { encryptionSendErrorKey, isKeysAwaitingDecision } from '@/e2ee/encryptionSendError'
import { roomOmemoOn, useRoomOmemoPolicy } from '@/e2ee/roomOmemoPolicy'
import { formatShortcutKey } from '@/hooks/useKeyboardShortcuts'
import { useOmemoPlaintextConfirm } from '@/hooks/useOmemoPlaintextConfirm'
import { useContactSecurityRequestStore } from '@/stores/contactSecurityRequestStore'
import { trackSend } from '@/utils/pendingSends'
import { ContactSelector } from './ContactSelector'
import { usesMobileEnterKey } from './composer/mobileEnter'
import { ModalShell } from './ModalShell'
import { TextArea } from './ui/TextInput'

interface ForwardMessageModalProps {
  /** The room message link; left out for a one-to-one message, which has none. */
  link?: string
  /** The message being forwarded; the SDK decides what of it is quoted. */
  source: QuotedMessage
  /** The source's file, sent again as a file rather than only as a link or caption. */
  attachment?: FileAttachment
  onClose: () => void
}

/** Choose where a message is forwarded and what to say above it. */
export function ForwardMessageModal({ link, source, attachment, onClose }: ForwardMessageModalProps) {
  const { t } = useTranslation()
  const { contacts } = useRoster()
  const conversations = useChatStore(s => s.conversations)
  const rooms = useRoomStore(s => s.rooms)
  const { client } = useXMPPContext()
  const [destination, setDestination] = useState('')
  const [comment, setComment] = useState('')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  // The contact whose keys all wait for a decision: the refusal names them and offers Review keys.
  const [heldPeer, setHeldPeer] = useState<string | null>(null)
  const requestContactSecurity = useContactSecurityRequestStore(s => s.requestContactSecurity)
  const omemoPlaintext = useOmemoPlaintextConfirm(destination.startsWith('chat:') ? destination.slice(5) : null, client)
  const inFlight = useRef(false)
  const commentRef = useRef<HTMLTextAreaElement>(null)
  const pickerId = useId()
  // As in the chat composer, Enter adds a line on phones; Cmd-Enter (Ctrl-Enter) sends everywhere.
  const enterAddsLine = usesMobileEnterKey()

  const chats = new Map(contacts.filter(contact => !rooms.has(contact.jid)).map(contact => [contact.jid, contact.name || contact.jid]))
  for (const conversation of conversations.values()) {
    if (conversation.type === 'chat' && !conversation.id.includes('/') && !rooms.has(conversation.id) && !chats.has(conversation.id)) {
      chats.set(conversation.id, conversation.name || conversation.id)
    }
  }
  // The SDK keeps an encrypted message's quote encrypted only through the copy a chat takes, so it never forwards one into a room.
  const encryptedSource = forwardRequiresEncryption(source) && !!forwardQuoteText(source, attachment).trim()
  const joinedRooms = encryptedSource ? [] : Array.from(rooms.values()).filter(item => item.joined && item.selfOccupant?.role !== 'visitor')
  const validDestination = destination.startsWith('room:')
    ? joinedRooms.some(item => item.jid === destination.slice(5))
    : destination.startsWith('chat:') && chats.has(destination.slice(5))
  const account = getStorageScopeJid()
  const roomPolicy = useRoomOmemoPolicy(account, destination.startsWith('room:') ? destination.slice(5) : undefined)
  // A room with OMEMO turned on takes a quote alone, encrypted, but refuses a forward's link or file.
  const carriesLinkOrFile = !!link || !!attachment
  const omemoRoom = carriesLinkOrFile && roomPolicy !== 'off' && roomPolicy !== 'unknown'
  const destinationNote = !destination ? null
    : !validDestination ? 'chat.forwardUnavailable' : omemoRoom ? 'chat.forwardOmemoRoom' : null
  // A failed send's reason holds only for the destination, and the room's OMEMO setting, it was sent with.
  const failureScope = `${destination}\n${roomPolicy}`
  const [failedScope, setFailedScope] = useState(failureScope)
  if (failedScope !== failureScope) {
    setFailedScope(failureScope)
    setFailed(null)
    setHeldPeer(null)
  }
  // The picker lists roster contacts itself; offer the other chats and the joined rooms beside them,
  // and hide roster entries that are rooms you cannot speak in.
  const suggestions = [
    ...Array.from(chats, ([jid, name]) => ({ jid, name })),
    ...joinedRooms.map(item => ({ jid: item.jid, name: item.name || item.jid })),
  ]
  const hiddenRooms = contacts.filter(contact => rooms.has(contact.jid) && !joinedRooms.some(item => item.jid === contact.jid))
    .map(contact => contact.jid)

  // Keep the kind chosen at pick time, so a room that is left later is never sent to as a chat.
  const pick = (jid: string) => {
    const kind = joinedRooms.some(item => item.jid === jid) ? 'room' : chats.has(jid) ? 'chat' : null
    if (!kind) return
    setDestination(`${kind}:${jid}`)
    commentRef.current?.focus()
  }

  const send = async () => {
    if (inFlight.current || !validDestination || omemoRoom) return
    inFlight.current = true
    setSending(true)
    setFailed(null)
    setHeldPeer(null)
    try {
      const plaintextAllowed = omemoPlaintext.confirm()
      if (plaintextAllowed !== true && !await plaintextAllowed) return
      const jid = destination.slice(5)
      if (destination.startsWith('room:')) {
        const liveRoom = roomStore.getState().rooms.get(jid)
        if (!liveRoom?.joined || liveRoom.selfOccupant?.role === 'visitor') throw new Error('Room unavailable')
      } else if (roomStore.getState().rooms.has(jid)) {
        // The SDK would send to a known room address as a room message.
        throw new Error('Destination changed')
      }
      await trackSend(client.messages.forwardMessage(jid, source, { comment, link, attachment }))
      onClose()
    } catch (err) {
      // Encryption refusals say why: the message stays unsent rather than going out as plaintext.
      if (destination.startsWith('chat:') && isKeysAwaitingDecision(err)) setHeldPeer(destination.slice(5))
      const refusal = encryptionSendErrorKey(err)
      // OMEMO can be turned on for the room after it was picked.
      const refusedByRoom = !!refusal && carriesLinkOrFile && destination.startsWith('room:') && !!account && roomOmemoOn(account, destination.slice(5))
      setFailed(refusedByRoom ? 'chat.forwardOmemoRoom' : refusal ?? 'chat.forwardFailed')
    } finally {
      inFlight.current = false
      setSending(false)
    }
  }

  return (
    <>
    <ModalShell title={t('chat.forwardMessageLink')} dialogLabel={t('chat.forwardMessageLink')}
      dismissable={!sending} onClose={onClose} width="max-w-md" panelClassName="max-h-[90vh] flex flex-col">
      <div className="p-4 space-y-4 overflow-y-auto">
        <p className="text-sm text-fluux-muted">{t(link ? 'chat.forwardLinkOnly' : 'chat.forwardQuoteOnly')}</p>
        {encryptedSource && <p className="text-sm text-fluux-muted">{t('chat.forwardEncryptedOnly')}</p>}
        <div className="text-sm text-fluux-text">
          <label htmlFor={pickerId} className="block mb-1">{t('chat.forwardDestination')}</label>
          <ContactSelector inputId={pickerId} selectedContacts={destination ? [destination.slice(5)] : []}
            onSelectionChange={jids => { if (jids.length === 0) setDestination('') }} onPick={pick}
            extraSuggestions={suggestions} excludeJids={hiddenRooms} allowTypedJid={false} disabled={sending}
            placeholder={t('chat.forwardChoose')} addMorePlaceholder="" />
          {destinationNote && <p className="mt-1 text-xs text-fluux-error">{t(destinationNote)}</p>}
        </div>
        <label className="block text-sm text-fluux-text">
          {t('chat.forwardComment')}
          {/* Enter sends and Shift-Enter adds a line, as in the chat composer; an Enter that confirms an input-method composition is the input method's. */}
          <TextArea ref={commentRef} value={comment} onChange={event => setComment(event.target.value)} disabled={sending} rows={3}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.metaKey || event.ctrlKey || (!event.shiftKey && !usesMobileEnterKey())) {
                event.preventDefault()
                // A held key repeats here after picking a destination with Enter: that press must not also send.
                if (!event.repeat) void send()
              }
            }}
            className="mt-1 w-full p-2 rounded bg-fluux-bg text-fluux-text border border-fluux-hover resize-none" />
        </label>
        {attachment && <p className="text-xs text-fluux-muted break-all">{attachment.name ?? attachment.url}</p>}
        {link && <p className="text-xs text-fluux-muted break-all">{link}</p>}
        {/* A refusal the note under the picker already gives is not repeated. */}
        {failed === destinationNote ? null : failed && heldPeer ? (
          <div role="alert" className="text-sm text-fluux-error space-y-2">
            <p><bdi>{chats.get(heldPeer) ?? heldPeer}</bdi> · {t('contacts.encryption.needsDecisionDescription')}</p>
            <button type="button" onClick={() => { requestContactSecurity(heldPeer); onClose() }}
              className="px-3 py-1 text-xs font-medium rounded bg-fluux-hover text-fluux-text hover:bg-fluux-active">
              {t('chat.encryption.heldKeys.review')}
            </button>
          </div>
        ) : failed && <p role="alert" className="text-sm text-fluux-error">{t(failed)}</p>}
      </div>
      <div className="flex justify-end gap-2 px-4 py-3 border-t border-fluux-hover">
        <button type="button" onClick={onClose} disabled={sending}
          className="px-4 py-2 text-sm rounded text-fluux-muted hover:bg-fluux-hover disabled:opacity-50">{t('common.cancel')}</button>
        <button type="button" onClick={() => { void send() }} disabled={!validDestination || omemoRoom || sending} aria-keyshortcuts={enterAddsLine ? 'Meta+Enter Control+Enter' : 'Enter'}
          className="px-4 py-2 text-sm rounded bg-fluux-brand text-fluux-text-on-accent hover:bg-fluux-brand-hover disabled:opacity-50 disabled:cursor-not-allowed">
          {t(sending ? 'chat.forwardSending' : 'chat.forwardSend')}
          {!sending && <kbd aria-hidden="true" className="hidden sm:inline ms-2 font-sans text-xs">{formatShortcutKey({ key: 'Enter', modifiers: enterAddsLine ? ['meta'] : [] })}</kbd>}
        </button>
      </div>
    </ModalShell>
    {omemoPlaintext.dialog}
    </>
  )
}
