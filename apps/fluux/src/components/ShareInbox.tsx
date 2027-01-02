import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getStorageScopeJid, roomStore, rosterStore, useChatActions, useConnectionStatus, useXMPPContext } from '@fluux/sdk'
import { useRoomStore, useRosterStore } from '@fluux/sdk/react'
import { platform } from '@/platform'
import { encryptionSendErrorKey } from '@/e2ee/encryptionSendError'
import { useFileUpload } from '@/hooks/useFileUpload'
import { usePendingAttachment } from '@/hooks/usePendingAttachment'
import { encryptionSendBlock, useConversationEncryptionState } from '@/hooks/useConversationEncryptionState'
import { useNavigateToTarget } from '@/hooks/useNavigateToTarget'
import { useOmemoPlaintextConfirm } from '@/hooks/useOmemoPlaintextConfirm'
import { useWebUnlockDialogStore } from '@/stores/webUnlockDialogStore'
import { nativeShareInbox, deliverShare, resolveShareDestination, type ShareInbox as InboxAPI, type SharedItem } from '@/utils/shareInbox'
import { ModalShell } from './ModalShell'
import { ContactSelector } from './ContactSelector'
import { MessageComposer } from './MessageComposer'
import { requiresRoomOmemo, useRoomOmemoPolicy } from '@/e2ee/roomOmemoPolicy'
import { donateIOSConversation } from '@/platform/ios/shareSuggestions'
import { trackSend } from '@/utils/pendingSends'

/**
 * Imports require recipient confirmation, including account-bound system suggestions.
 *
 * A pending import is the share the user just started, so it opens at once and
 * stays open until it is sent or cancelled; cancelling discards it.
 */
export function ShareInbox({ api: suppliedAPI }: { api?: InboxAPI }) {
  const api = suppliedAPI ?? ((platform().shell === 'mobile' || (platform().shell === 'desktop' && platform().os === 'macos')) ? nativeShareInbox : null)
  const { jid } = useConnectionStatus()
  const [items, setItems] = useState<SharedItem[]>([])
  const refresh = useCallback(async () => {
    if (!api) return
    // A failed listing keeps the imports already shown; the next focus retries.
    try { setItems(await api.list()) } catch { /* keep the current items */ }
  }, [api])
  useEffect(() => {
    if (!api) return
    const resume = () => { if (document.visibilityState === 'visible') void refresh() }
    void refresh()
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener('focus', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [api, refresh])
  if (!api || !items[0]) return null
  // An account change starts the import over, so it is never sent to a recipient chosen under another account.
  return <SharedItemDialog key={`${items[0].id}:${jid ?? ''}`} item={items[0]} api={api} onRemoved={refresh} />
}

function SharedItemDialog({ item, api, onRemoved }: {
  item: SharedItem; api: InboxAPI; onRemoved: () => Promise<void>
}) {
  const { t } = useTranslation()
  const { jid, isConnected } = useConnectionStatus()
  const account = useRef({ jid, scope: getStorageScopeJid() })
  const [target, setTarget] = useState<{ jid: string; name: string; type: 'chat' | 'groupchat' } | null>(null)
  const [text, setText] = useState(item.text)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const busyRef = useRef(false)
  const rooms = useRoomStore(s => s.rooms)
  const contacts = useRosterStore(s => s.contacts)
  const rosterAccount = useRosterStore(s => s.accountJid)
  const rosterLoaded = useRosterStore(s => s.isLoaded)
  const suggestionHandled = useRef(false)
  const [suggested, setSuggested] = useState(false)
  useEffect(() => {
    if (suggestionHandled.current || !rosterLoaded) return
    const destination = resolveShareDestination(item.suggestedDestination, jid ?? null, rosterAccount, contacts, rooms)
    if (destination) { suggestionHandled.current = true; setTarget(destination); setSuggested(true) }
  }, [item.suggestedDestination, jid, rosterAccount, rosterLoaded, contacts, rooms])
  const selectTarget = (destination: typeof target) => {
    suggestionHandled.current = true
    setSuggested(false)
    setSendError(null)
    setTarget(destination)
  }
  const { sendMessage } = useChatActions()
  const upload = useFileUpload(target?.jid ?? null)
  // A large photo is prepared from the import in place; only the representation chosen is loaded.
  const { pendingAttachment, stageShared, choosePhoto, clear } = usePendingAttachment(upload.maxFileSize)
  const file = pendingAttachment?.file
  const encryption = useConversationEncryptionState(target?.jid ?? null, target?.type ?? 'chat')
  const roomPolicy = useRoomOmemoPolicy(getStorageScopeJid(), target?.type === 'groupchat' ? target.jid : undefined)
  const protectedRoom = roomPolicy !== 'off'
  const current = useRef({ jid, isConnected, encryption, target })
  current.current = { jid, isConnected, encryption, target }
  const { client } = useXMPPContext()
  const omemoPlaintext = useOmemoPlaintextConfirm(target?.type === 'chat' ? target.jid : null, client)
  const unlock = useWebUnlockDialogStore(s => s.openWebUnlockDialog)
  const { navigateToConversation, navigateToRoom } = useNavigateToTarget()
  const load = useCallback(async () => {
    setError(false)
    try { await stageShared(item, api); setLoaded(true) } catch { setError(true) }
  }, [api, item, stageShared])
  useEffect(() => { void load() }, [load])
  // A contact whose keys all wait for a decision would otherwise receive the file unencrypted.
  const blocked = roomPolicy === 'unknown' || (protectedRoom && !!pendingAttachment) || ['checking', 'blocked', 'rejected', 'keyLocked'].includes(encryption.kind) || encryptionSendBlock(encryption) !== null
  const remove = async () => { await api.remove(item.id); await onRemoved() }
  const cancel = () => {
    if (busyRef.current) return
    setSendError(null)
    busyRef.current = true
    setBusy(true)
    void remove().catch(() => setError(true)).finally(() => { busyRef.current = false; setBusy(false) })
  }
  const send = async (body: string) => {
    if (!target || busyRef.current || sent) return false
    if (encryption.kind === 'keyLocked') { unlock(); return false }
    setSendError(null)
    busyRef.current = true
    setBusy(true)
    setError(false)
    const snapshot = current.current
    try {
      const plaintextAllowed = omemoPlaintext.confirm()
      if (plaintextAllowed !== true && !await plaintextAllowed) return false
      return await trackSend(deliverShare(body, file, {
        check: () => {
          const live = current.current
          if (getStorageScopeJid() !== account.current.scope || live.jid !== account.current.jid || !live.isConnected || live.target !== snapshot.target ||
              live.encryption.kind !== snapshot.encryption.kind || blocked) throw new Error('Share context changed')
          if (suggested) {
            const roster = rosterStore.getState()
            if (!roster.isLoaded || !resolveShareDestination(item.suggestedDestination, live.jid ?? null, roster.accountJid, roster.contacts, roomStore.getState().rooms)) throw new Error('Suggested destination unavailable')
          }
          if (target.type === 'groupchat') {
            const scope = getStorageScopeJid()
            if (!scope || (file && requiresRoomOmemo(scope, target.jid))) throw new Error('Room attachment unavailable')
            const room = roomStore.getState().rooms.get(target.jid)
            if (!room?.joined || room.selfOccupant?.role === 'visitor') throw new Error('Room unavailable')
          }
        },
        upload: f => upload.uploadFile(f, {
          encrypt: encryption.kind === 'encrypted',
          ...(target.type === 'chat' && { directRecipient: target.jid }),
        }),
        send: (value, attachment) => sendMessage(target.jid, value, protectedRoom ? { requireOmemoRoom: true } : { attachment }),
        sent: () => {
          setSent(true)
          void donateIOSConversation(account.current.jid?.split('/')[0] ?? null, target.jid, target.type)
          if (target.type === 'groupchat') navigateToRoom(target.jid)
          else navigateToConversation(target.jid)
        },
        remove,
      }))
    } catch (error) {
      setSendError(encryptionSendErrorKey(error) ?? 'contacts.error')
      return false
    }
    finally { busyRef.current = false; setBusy(false) }
  }
  return <>
  <ModalShell align="top" dialogLabel={t('sharing.title')} title={t('sharing.title')} onClose={cancel} width="max-w-md" panelClassName="max-h-[80dvh] flex flex-col">
    <div className="p-4 space-y-3 overflow-y-auto min-h-0">
      <p className="text-sm text-fluux-muted">{sent ? t('sharing.sent') : t('sharing.choose')}</p>
      {!target && !sent && <>
        <ContactSelector inlineList selectedContacts={[]} onSelectionChange={() => {}}
          onPick={value => selectTarget({ jid: value, name: value, type: 'chat' })} />
        {Array.from(rooms.values()).filter(room => room.joined && room.selfOccupant?.role !== 'visitor').map(room =>
          <button type="button" key={room.jid} className="block w-full rounded p-2 text-start hover:bg-fluux-hover break-words" onClick={() => selectTarget({ jid: room.jid, name: room.name, type: 'groupchat' })}>{room.name}</button>)}
      </>}
      {target && <div className="flex items-center gap-2 min-w-0">
        <span className="truncate flex-1">{target.name}</span>
        <button type="button" disabled={busy || sent} className="p-2 text-fluux-muted" onClick={() => selectTarget(null)}>{t('common.back')}</button>
      </div>}
      {!target && <p className="whitespace-pre-wrap break-words max-h-32 overflow-y-auto">{item.text}</p>}
      {!target && item.name && <p className="break-words">{item.name}</p>}
      {(error || sendError) && <p role="alert" className="text-fluux-red text-sm">{t(sendError ?? 'contacts.error')}</p>}
      {!loaded && error && <button type="button" onClick={() => void load()}>{t('chat.retry')}</button>}
      {target && !sent && <MessageComposer
        placeholder={t('chat.messageTo', { name: target.name })}
        value={text} onValueChange={setText} onSend={send} commandsEnabled={false}
        onRemovePendingAttachment={clear}
        onChoosePhoto={mode => { choosePhoto(mode).catch(() => setError(true)) }}
        pendingAttachment={pendingAttachment}
        isUploadSupported={!protectedRoom && upload.isSupported}
        attachmentDisabledReason={protectedRoom ? t('rooms.omemoInfo') : undefined}
        uploadState={{ isUploading: upload.isUploading, progress: upload.progress, file: upload.file, error: upload.error, clearError: upload.clearError, cancel: upload.cancelUpload }}
        encryptionState={encryption} onEncryptionClick={encryption.kind === 'keyLocked' ? unlock : undefined}
        disabled={(!loaded && !pendingAttachment?.photo) || busy || !isConnected || sent}
        sendDisabled={blocked || (!!file && !upload.isSupported)}
      />}
    </div>
    {!sent && <div className="shrink-0 flex justify-end border-t border-fluux-border p-3">
      <button type="button" disabled={busy} className="px-3 py-2 rounded text-fluux-muted hover:bg-fluux-hover" onClick={cancel}>{t('common.cancel')}</button>
    </div>}
  </ModalShell>
  {omemoPlaintext.dialog}
  </>
}
