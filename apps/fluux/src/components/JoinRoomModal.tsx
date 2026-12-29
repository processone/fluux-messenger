import { useState, useRef, useEffect } from 'react'
import { TextInput } from './ui/TextInput'
import { useTranslation } from 'react-i18next'
import { useConnection, useRoomActions, RoomJoinError, resolveDefaultMucNick } from '@fluux/sdk'
import { useAdminStore, useChatStore } from '@fluux/sdk/react'
import { useModalInput } from '@/hooks'
import { useRoomJoinWarning } from '@/hooks/useRoomJoinWarning'
import { ModalShell } from './ModalShell'
import { DialogFormActions } from './DialogFormActions'
import { getRoomJoinErrorMessage } from '@/utils/roomJoinError'
import { defaultServiceCompletion, resolveRoomAddress } from '@/utils/roomAddress'

interface JoinRoomModalProps {
  onClose: () => void
}

export function JoinRoomModal({ onClose }: JoinRoomModalProps) {
  const { t } = useTranslation()
  const { jid: userJid, ownNickname } = useConnection()
  const { joinRoom, joinResult, setActiveRoom } = useRoomActions()
  const { confirmJoin, warningDialog } = useRoomJoinWarning()
  const setActiveConversation = useChatStore((s) => s.setActiveConversation)
  const mucServiceJid = useAdminStore((s) => s.mucServiceJid)
  const [roomJid, setRoomJid] = useState('')
  const [nickname, setNickname] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [joining, setJoining] = useState(false)
  const [focusTarget, setFocusTarget] = useState<'password' | 'nickname' | null>(null)
  const inputRef = useModalInput<HTMLInputElement>()
  const nicknameRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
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

  // Move focus after an error reveals/targets a field (runs post-render so the
  // password input exists when we focus it).
  useEffect(() => {
    if (focusTarget === 'password') passwordRef.current?.focus()
    else if (focusTarget === 'nickname') nicknameRef.current?.focus()
    if (focusTarget) setFocusTarget(null)
  }, [focusTarget])

  const showJoinError = (err: unknown) => {
    // Field side-effects stay here; the message text comes from the shared helper.
    if (err instanceof RoomJoinError) {
      if (err.reason === 'password-required' || err.reason === 'wrong-password') {
        setShowPassword(true)
        setFocusTarget('password')
      } else if (err.reason === 'nickname-taken') {
        setFocusTarget('nickname')
      }
    }
    setError(getRoomJoinErrorMessage(t, err))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    const trimmedNickname = nickname.trim()

    if (!roomJid.trim()) {
      setError(t('rooms.pleaseEnterRoomAddress'))
      return
    }

    const targetRoomJid = resolveRoomAddress(roomJid, mucServiceJid)
    if (!targetRoomJid) {
      setError(mucServiceJid ? t('rooms.invalidRoomName') : t('rooms.invalidRoomAddress'))
      return
    }

    if (!trimmedNickname) {
      setError(t('rooms.pleaseEnterNickname'))
      return
    }

    // Room passwords are opaque XMPP strings — do not trim (preserve any
    // intentional surrounding whitespace).
    setJoining(true)
    try {
      // Issue #37: warn before joining a room that would expose the user's real JID.
      if (!(await confirmJoin(targetRoomJid))) return
      await joinRoom(targetRoomJid, trimmedNickname, password.length > 0 ? { password } : undefined)
      await joinResult(targetRoomJid)
      void setActiveConversation(null)
      void setActiveRoom(targetRoomJid)
      onClose()
    } catch (err) {
      showJoinError(err)
    } finally {
      setJoining(false)
    }
  }

  const serviceCompletion = defaultServiceCompletion(roomJid, mucServiceJid)

  // The service text is part of the field's box: pressing it puts the caret
  // after the typed name, as pressing the empty end of a plain field does.
  const focusAddressEnd = (e: React.MouseEvent<HTMLDivElement>) => {
    const input = e.currentTarget.querySelector('input')
    if (!input || e.target === input || input.disabled) return
    e.preventDefault()
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }

  return (
    <>
    <ModalShell title={t('rooms.joinRoomTitle')} onClose={onClose}>
      <form onSubmit={handleSubmit} className="p-4 space-y-4">
        <div>
          <label htmlFor="room-jid" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
            {t('rooms.roomAddress')}
          </label>
          {/* A room address reads left to right in every locale, so the typed
              name and the service completing it stay in that order. A service
              too long to sit beside the name moves to a second line. */}
          <div
            dir="ltr"
            onMouseDown={focusAddressEnd}
            className="text-field-group flex flex-wrap items-baseline w-full bg-fluux-bg text-fluux-text rounded
                       border border-transparent cursor-text"
          >
            <TextInput
              ref={inputRef}
              id="room-jid"
              type="text"
              value={roomJid}
              onChange={(e) => setRoomJid(e.target.value)}
              placeholder={mucServiceJid ? t('rooms.roomLocalPlaceholder') : t('rooms.roomAddressPlaceholder')}
              aria-describedby={serviceCompletion ? 'room-jid-service' : undefined}
              disabled={joining}
              className={`no-focus-ring flex-1 min-w-28 ps-3 ${serviceCompletion ? 'pe-0' : 'pe-3'} py-2 bg-transparent
                         placeholder:text-fluux-muted disabled:opacity-50`}
            />
            {serviceCompletion && (
              <span
                id="room-jid-service"
                className={`min-w-0 px-3 pb-2 [overflow-wrap:anywhere] text-fluux-muted select-none${joining ? ' opacity-50' : ''}`}
              >
                {serviceCompletion}
              </span>
            )}
          </div>
        </div>

        <div>
          <label htmlFor="room-nickname" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
            {t('rooms.nickname')}
          </label>
          <TextInput
            ref={nicknameRef}
            id="room-nickname"
            type="text"
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
            placeholder={t('rooms.nicknamePlaceholder')}
            disabled={joining}
            className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                       border border-transparent
                       placeholder:text-fluux-muted disabled:opacity-50"
          />
        </div>

        {showPassword ? (
          <div>
            <label htmlFor="room-password" className="block text-xs font-semibold text-fluux-muted uppercase mb-2">
              {t('rooms.roomPassword')}
            </label>
            <TextInput
              ref={passwordRef}
              id="room-password"
              type="password"
              autoComplete="off"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={joining}
              className="w-full px-3 py-2 bg-fluux-bg text-fluux-text rounded
                         border border-transparent
                         placeholder:text-fluux-muted disabled:opacity-50"
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setShowPassword(true)
              setFocusTarget('password')
            }}
            className="text-xs text-fluux-brand hover:underline"
          >
            {t('rooms.passwordProtected')}
          </button>
        )}

        {error && (
          <p className="text-sm text-fluux-error">{error}</p>
        )}
        <p className="text-xs text-fluux-muted">
          {mucServiceJid ? t('rooms.joinRoomHintWithService') : t('rooms.joinRoomHint')}
        </p>

        <DialogFormActions
          cancelLabel={t('common.cancel')}
          submitLabel={joining ? t('rooms.joining') : t('rooms.joinRoom')}
          submitDisabled={joining || !roomJid.trim() || !nickname.trim()}
          onCancel={onClose}
        />
      </form>
    </ModalShell>
    {warningDialog}
    </>
  )
}
