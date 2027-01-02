import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, useId, Suspense, lazy, type ReactNode, type RefObject, type Ref, useImperativeHandle } from 'react'
import { useTranslation } from 'react-i18next'
import { detectRenderLoop, notifyUserInput } from '@/utils/renderLoopDetector'
import { Send, Smile, Paperclip, Reply, X, Pencil, Image, FileText, Trash2, BarChart3, Plus, Lock, Shield, ShieldCheck, ShieldAlert, Loader2, Terminal } from 'lucide-react'
import { useClickOutside, useEmojiAutocomplete } from '@/hooks'
import { useFloatingLayerBounds } from '@/hooks/useFloatingLayerBounds'
import { EmojiAutocompleteMenu } from './composer/EmojiAutocompleteMenu'
import { usesMobileEnterKey } from './composer/mobileEnter'
import { composerAutocompleteAriaProps, type ComposerAutocompleteAriaProps } from './composer/autocompleteAria'
import { Tooltip } from './Tooltip'
import { TextArea } from './ui/TextInput'
import type { InputClass } from '../commands/types'

// Lazy-load emoji picker — keeps ~150KB of emoji data out of the main bundle
const emojiPickerImport = () => import('./EmojiPicker').then(m => ({ default: m.EmojiPicker }))
const EmojiPicker = lazy(emojiPickerImport)
import type { FileAttachment } from '@fluux/sdk'
import { useConnectionStore } from '@fluux/sdk/react'
import { mergeFailedDraft } from '@/utils/mergeFailedDraft'
import { encryptionSendErrorKey, encryptionSendErrorMessage } from '@/e2ee/encryptionSendError'
import type { ConversationEncryptionState } from '@/hooks/useConversationEncryptionState'
import { trustVisual } from '@/e2ee/trustVisual'
import { encryptionUnavailableCopy } from '@/e2ee/encryptionSendError'
import { encryptionLabel } from '@/e2ee/encryptionLabel'
import { useToastStore } from '@/stores/toastStore'
import { isMobileDevice, platform } from '@/platform'
import { photoBlocksSend, type PendingAttachment } from '@/hooks/usePendingAttachment'
import { PendingPhotoDetails } from './composer/PendingPhotoDetails'
import type { ComposerChangeEvent, ComposerInputElement, ComposerSelectEvent } from './composer/composerInput'
import { useTypingNotifications, type TypingStateWriter } from './composer/useTypingNotifications'

// Format file size for display
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

const COMPOSING_UI_TIMEOUT_MS = 1500

/**
 * Focuses the input and puts the caret at `position` in `text` once the new text
 * has rendered. `position` only means something for `text`: when the person typed
 * before this runs (a busy page handles queued keystrokes before timers), their
 * caret already sits after what they typed, and moving it would pull it back.
 */
function restoreTextareaCursor(
  inputRef: RefObject<ComposerInputElement | null>,
  text: string,
  position: number,
) {
  // The text may not have rendered yet when this is scheduled.
  const scheduledOver = inputRef.current?.value
  setTimeout(() => {
    const input = inputRef.current
    if (!input) return
    if (input.value !== text && input.value !== scheduledOver) return
    input.focus()
    input.setSelectionRange(position, position)
  }, 0)
}

// Base textarea classes - exported for custom renderInput implementations to reuse.
// `no-focus-ring` opts the textarea out of the global `.user-interacted :focus-visible`
// outline (index.css): the composer card's own `:focus-within` accent edge is the
// focus affordance now, so the textarea's inner outline would be a doubled ring.
// The action buttons keep their outlines for keyboard navigation.
// Default to overflow-y-hidden: a scrollbar is only meaningful once the content
// reaches the 8-line cap. resizeToContent() flips overflow-y to `auto` at max
// height. Starting at `auto` makes Blink (mobile Brave) paint a scrollbar track
// for even a single line, since the integer height we write can round below the
// fractional content height. Desktop WebKit hides this behind overlay scrollbars.
//
// Deliberately NO block padding: the composer's block padding lives on the frame
// around the input (MESSAGE_INPUT_FRAME_CLASSES), never on the textarea itself.
// Padding on a scroll container offsets the line grid inside the scrollport by a
// fraction of a line, so every scroll position shows a half-clipped line at one
// edge. Padding-free, the scrollport is an exact multiple of the line height and
// the offsets the browser scrolls to are exact multiples of it, so lines are
// always whole. Inline padding is fine — it does not affect the line grid.
export const MESSAGE_INPUT_BASE_CLASSES = 'message-input no-focus-ring flex-1 px-2 bg-transparent resize-none overflow-y-hidden'
/**
 * The frame that wraps the input and carries the block padding the textarea must
 * not have. Applied by MessageComposer around both the default textarea and any
 * `renderInput`, so custom inputs inherit the spacing without re-adding it.
 */
export const MESSAGE_INPUT_FRAME_CLASSES = 'composer-input-frame min-w-0 flex items-center py-3'
export const MESSAGE_INPUT_TEXT_CLASSES = 'text-fluux-text placeholder:text-fluux-muted'
// For overlay-based inputs (e.g., mention highlighting) - text is transparent, caret visible via style
export const MESSAGE_INPUT_OVERLAY_CLASSES = 'text-transparent placeholder:text-fluux-muted'

/** Composer line box, in px. Must match the `.message-input` line-height (index.css). */
const COMPOSER_LINE_HEIGHT = 24
/** Text lines the composer grows to before it starts scrolling. */
const COMPOSER_MAX_LINES = 8

export interface ReplyInfo {
  id: string
  senderName: string
  body: string
  // Full data for constructing reply
  from: string
  /** Per-person Aurora color (auroraSenderColor of the replied sender); falls back to the brand accent. */
  senderColor?: string
}

/**
 * A key that confirms or edits an input-method composition belongs to the input
 * method: the composer's suggestions and Enter-to-send must not take it.
 */
function isInputMethodKey(e: React.KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229
}

/** A forward's edited comment followed by its unchanged quote and link, as it is sent. */
function withForwardQuote(comment: string, quote?: string): string {
  return quote ? (comment ? `${comment}\n${quote}` : quote) : comment
}

export interface EditInfo {
  id: string
  rowId?: string
  /** The text the editor holds; for a forward, only its comment. */
  body: string
  /** A forward's generated quote and link: kept as sent, never shown or edited here. */
  forwardQuote?: string
  attachment?: FileAttachment
}

export interface MessageComposerHandle {
  focus: () => void
  getText: () => string
  setText: (text: string) => void
  /**
   * Position the caret after the parent rewrote the text itself (a room
   * inserting a mention). Programmatically replacing a textarea's value leaves
   * the caret at the end, so the insertion point has to be restored explicitly
   * — the same step the composer's own emoji completion performs inline.
   */
  placeCaret: (text: string, position: number) => void
}

interface UploadState {
  isUploading: boolean
  progress: number
  error: string | null
  clearError: () => void
  /** The file being uploaded. */
  file?: File
  cancel?: () => void
}

export type { ComposerAutocompleteAriaProps }
export type { ComposerChangeEvent, ComposerInputElement, ComposerSelectEvent }

export type { PendingAttachment }

interface MessageComposerProps {
  onExplicitTextEdit?: (text: string) => void
  /** Ref for the textarea element (for focus zones) */
  textareaRef?: React.RefObject<ComposerInputElement | null>
  /** Placeholder text for the input */
  placeholder: string
  /** Reply info if replying to a message */
  replyingTo?: ReplyInfo | null
  /** Callback when reply is cancelled */
  onCancelReply?: () => void
  /** When true, the reply quote is hidden because the source message was encrypted and this reply is plaintext */
  replyQuoteHidden?: boolean
  /** Edit info if editing a message */
  editingMessage?: EditInfo | null
  /** Callback when edit is cancelled */
  onCancelEdit?: () => void
  /** Callback to send the correction (edit) - attachment is undefined if removed */
  onSendCorrection?: (messageId: string, newBody: string, attachment?: FileAttachment) => Promise<boolean>
  /** Callback to retract (delete) the message being edited when all content is removed */
  onRetractMessage?: (messageId: string) => Promise<void>
  /** Callback when input height changes */
  onInputResize?: () => void
  /** Callback when composing state changes (for hiding toolbars) */
  onComposingChange?: (isComposing: boolean) => void
  /** Send message callback - returns true if handled */
  onSend: (text: string) => Promise<boolean>
  /** Consume the persisted draft at submission; return a rollback for a failed send. */
  onConsumeDraft?: () => () => void
  /** Callback to open poll creator — when set, shows a poll button in the toolbar */
  onCreatePoll?: () => void
  /** Identifies the typing recipient when the editor is reused across conversations. */
  typingConversationId?: string
  onSendTypingState?: TypingStateWriter
  /** Whether typing notifications are enabled (e.g., disabled for large rooms) */
  typingNotificationsEnabled?: boolean
  /** Custom input renderer for mention overlay support */
  renderInput?: (props: {
    inputRef: RefObject<ComposerInputElement | null>
    mergedRef: (node: ComposerInputElement | null) => void
    value: string
    onChange: (e: ComposerChangeEvent) => void
    onKeyDown: (e: React.KeyboardEvent<ComposerInputElement>) => void
    onSelect?: (e: ComposerSelectEvent) => void
    onPaste?: (e: React.ClipboardEvent<HTMLElement>) => void
    placeholder: string
    ariaProps: ComposerAutocompleteAriaProps
  }) => ReactNode
  /** Content to render above the input (e.g., mention autocomplete dropdown) */
  aboveInput?: ReactNode
  /** Whether a higher-priority command, mention, or help overlay currently owns the composer overlay slot. */
  hasExternalOverlay?: boolean
  /** Text value (controlled) - if provided, component is controlled */
  value?: string
  /** Text change handler (for controlled mode) */
  onValueChange?: (value: string) => void
  /** Selection/cursor change handler */
  onSelectionChange?: (position: number) => void
  /** File upload handler */
  onFileSelect?: (file: File) => void
  /** Current upload state */
  uploadState?: UploadState
  /** Whether file upload is supported */
  isUploadSupported?: boolean
  /** Visible reason why this compose mode cannot accept attachments. */
  attachmentDisabledReason?: string
  /** Pending attachment staged for sending */
  pendingAttachment?: PendingAttachment | null
  /** Private room drafts cannot be reopened as ordinary drafts. */
  privateDraft?: boolean
  /** Callback to remove pending attachment */
  onRemovePendingAttachment?: () => void
  /** Choose between a large photo's reduced copy and its original */
  onChoosePhoto?: (mode: 'reduced' | 'original') => void
  /** Whether sending is disabled (e.g., when offline) */
  disabled?: boolean
  /**
   * Disable only the Send action (button + Enter) while keeping the textarea
   * editable. Unlike {@link disabled}, the typed text is preserved and can still
   * be edited — used when a whisper counterpart has left the room, so the private
   * draft is held but must not be sent (XEP-0045 §7.5).
   */
  sendDisabled?: boolean
  /** Callback when Up arrow is pressed in empty field (to edit last message) */
  onEditLastMessage?: () => void
  /** Encryption state for the current conversation (badge on send button) */
  encryptionState?: ConversationEncryptionState
  /**
   * The conversation header already shows the checking and unavailable states, so the
   * composer leaves them out and the status is seen and announced once.
   */
  encryptionStatusInHeader?: boolean
  /**
   * Small badge overlaid on the Send button (bottom-end corner), mirroring the
   * encryption padlock. Used to signal a non-default send mode — e.g. a whisper
   * (private message). Hidden when an encryption badge is shown (encryption wins).
   */
  sendBadge?: ReactNode
  /**
   * Open the verify/trust UI for the current peer. Wired by the 1:1 wrapper
   * (the same handler the header's EncryptionIcon uses). When set, the leading
   * lock and the key-change escalation are interactive; when absent they are
   * non-interactive reminders.
   */
  onEncryptionClick?: () => void
  /** Resolve slash-command input. Returns the text to send, or 'consumed' when a command ran. */
  resolveInput?: (text: string) => Promise<string | 'consumed'>
  /** Classify current input for the send-button indicator. */
  classifyInput?: (text: string) => InputClass
  /**
   * When false, slash input is NOT interpreted as a command; it is sent as
   * literal text. Set by callers for non-default send modes such as whisper,
   * where a typed "/kick ..." must go to the recipient as text, never execute.
   * Reply mode disables commands automatically (see {@link replyingTo}).
   */
  commandsEnabled?: boolean
}

export function MessageComposer({
  textareaRef,
  placeholder,
  replyingTo,
  onCancelReply,
  replyQuoteHidden,
  editingMessage,
  onCancelEdit,
  onSendCorrection,
  onRetractMessage,
  onInputResize,
  onComposingChange,
  onSend,
  onConsumeDraft,
  onCreatePoll,
  typingConversationId,
  onSendTypingState,
  typingNotificationsEnabled = true,
  renderInput,
  aboveInput,
  hasExternalOverlay = false,
  value: controlledValue,
  onValueChange,
  onExplicitTextEdit,
  onSelectionChange,
  onFileSelect,
  uploadState,
  attachmentDisabledReason,
  isUploadSupported = false,
  pendingAttachment,
  privateDraft,
  onRemovePendingAttachment,
  onChoosePhoto,
  disabled = false,
  sendDisabled: sendGated = false,
  onEditLastMessage,
  encryptionState,
  encryptionStatusInHeader,
  sendBadge,
  onEncryptionClick,
  resolveInput,
  classifyInput,
  commandsEnabled,
  ref,
}: MessageComposerProps & { ref?: Ref<MessageComposerHandle> }) {
  detectRenderLoop('MessageComposer')
  const { t } = useTranslation()
  const addToast = useToastStore((s) => s.addToast)
  // Degraded mid-session states only (UX_REVIEW §4.2): sends are queued by the
  // SDK, so the composer stays enabled but the placeholder says so.
  // 'disconnected'/'error' route to LoginScreen, unmounting the composer.
  const connectionStatus = useConnectionStore((s) => s.status)
  const typing = useTypingNotifications(
    typingConversationId, connectionStatus,
    !disabled && typingNotificationsEnabled ? onSendTypingState : undefined,
  )
  const isConnectionDegraded =
    connectionStatus === 'reconnecting' ||
    connectionStatus === 'connecting' ||
    connectionStatus === 'verifying'
  const effectivePlaceholder = isConnectionDegraded ? t('chat.offlinePlaceholder') : placeholder
  // Internal state for uncontrolled mode
  const [internalText, setInternalText] = useState('')
  const text = controlledValue !== undefined ? controlledValue : internalText
  const editBufferVersion = useRef(0)
  const editedRowId = editingMessage?.rowId ?? editingMessage?.id
  useLayoutEffect(() => { editBufferVersion.current += 1 }, [editedRowId])
  const textRef = useRef(text)
  useLayoutEffect(() => {
    if (textRef.current !== text) editBufferVersion.current += 1
    textRef.current = text
  }, [text])
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const controlled = controlledValue !== undefined
  const textSetterRef = useRef({ controlled, onValueChange })
  useLayoutEffect(() => { textSetterRef.current = { controlled, onValueChange } }, [controlled, onValueChange])
  const setText = useCallback((t: string) => {
    // An explicit restore replaces the buffer even when its text happens to match.
    editBufferVersion.current += 1
    textRef.current = t
    const setter = textSetterRef.current
    if (setter.controlled) {
      setter.onValueChange?.(t)
    } else {
      setInternalText(t)
    }
  }, [])

  const [sending, setSending] = useState(false)
  const submitting = useRef(false)
  // A large photo still being prepared, failed, or too large for the server cannot be sent yet.
  const photoBlocked = !editingMessage && photoBlocksSend(pendingAttachment, encryptionState?.kind === 'encrypted')
  // The staged file can differ from the uploading one: switching conversation drops
  // the preview while the upload runs on, and another file can be staged after it.
  const uploadingPreview = !!uploadState?.isUploading && !editingMessage && !!pendingAttachment && pendingAttachment.file === uploadState.file
  const cancelUploadButton = uploadState?.isUploading && uploadState.cancel ? (
    <button
      type="button"
      onClick={uploadState.cancel}
      className="px-2 py-1 rounded text-xs font-medium text-fluux-muted hover:text-fluux-error hover:bg-fluux-hover transition-colors flex-shrink-0"
    >
      {t('upload.cancelUpload')}
    </button>
  ) : null
  const sendDisabled = sendGated || photoBlocked
  const [showEmojiPicker, setShowEmojiPicker] = useState(false)
  const [editAttachmentRemoved, setEditAttachmentRemoved] = useState(false)
  // A caret offset only means something for the text it was measured against.
  // Storing the two together lets an externally swapped value — a conversation
  // switch, a mention or command insertion, an edit recall — be recognised as
  // "caret unknown" instead of being sliced at a caret from the previous draft.
  const [caret, setCaret] = useState<{ text: string; position: number } | null>(null)
  const cursorPosition = caret?.text === text ? caret.position : null
  // The single place the caret is recorded. Owners of the external overlay slot
  // drive their own completion (room mentions, slash commands) off the reported
  // position, so anything that moves the caret — typing included, not just
  // selection events — has to go through here or their menus never open.
  const onSelectionChangeRef = useRef(onSelectionChange)
  useLayoutEffect(() => { onSelectionChangeRef.current = onSelectionChange })
  const updateCaret = useCallback((nextText: string, position: number) => {
    // Keeping the previous object when nothing moved lets React bail out, the way
    // it did when this was a plain number: a selection event that lands on the
    // caret it already had should not cost a render.
    setCaret((previous) =>
      previous && previous.text === nextText && previous.position === position
        ? previous
        : { text: nextText, position }
    )
    onSelectionChangeRef.current?.(position)
  }, [])
  const emojiAutocomplete = useEmojiAutocomplete(text, cursorPosition)
  const emojiAutocompleteListboxId = `${useId()}-emoji-autocomplete`
  // External overlays are already ordered by their owner (help, command, then
  // mention). Inline emoji completion is the final fallback in that priority.
  const isEmojiAutocompleteActive = !hasExternalOverlay && emojiAutocomplete.state.isActive
  const selectedEmojiMatch = emojiAutocomplete.state.matches[emojiAutocomplete.state.selectedIndex]
  // Emoji completion is the composer's own overlay. An owner of the external
  // overlay slot (a room's mention list) replaces these with its own.
  const autocompleteAriaProps = composerAutocompleteAriaProps({
    label: effectivePlaceholder,
    listboxId: emojiAutocompleteListboxId,
    isOpen: isEmojiAutocompleteActive,
    activeOptionKey: selectedEmojiMatch?.id,
  })
  // Which glyph the send button shows (send / command / unknown). Derived from
  // the live text so it can never go stale — clearing the input after a command
  // runs, an edit cancels, etc. reverts the icon automatically, whereas a
  // separately-stored state only refreshed on keystrokes would stay stuck.
  // Commands are inert in reply/whisper modes, so the indicator stays 'send'
  // there, matching handleSubmit's gate (the button never implies a command).
  const inputClass: InputClass = useMemo(
    () => (commandsEnabled !== false && !replyingTo && classifyInput ? classifyInput(text) : 'send'),
    [text, commandsEnabled, replyingTo, classifyInput]
  )
  const inputRef = useRef<ComposerInputElement>(null)

  // Merged ref callback to assign to both internal and external refs
  const mergedInputRef = (node: ComposerInputElement | null) => {
    // Assign to internal ref
    (inputRef as React.MutableRefObject<ComposerInputElement | null>).current = node
    // Assign to external ref if provided
    if (textareaRef) {
      textareaRef.current = node
    }
  }

  // Compute if current edit state would result in message deletion
  const willDeleteMessage = (() => {
    if (!editingMessage) return false
    const hasText = text.trim().length > 0
    const hasAttachment = editingMessage.attachment && !editAttachmentRemoved
    return !hasText && !hasAttachment && !editingMessage.forwardQuote
  })()
  // Brief "press + glow pulse" gesture fired on a successful send; cleared when
  // the CSS `send-press` animation ends. Keeps the aurora glow mounted for the
  // pulse even though the input (and thus the enabled state) has already cleared.
  const [launching, setLaunching] = useState(false)
  const [showAttachMenu, setShowAttachMenu] = useState(false)
  const attachMenuRef = useRef<HTMLDivElement>(null)
  const attachPanelRef = useRef<HTMLDivElement>(null)
  useFloatingLayerBounds(attachPanelRef, showAttachMenu)
  const emojiPickerRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const composingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const lastEditedRowIdRef = useRef<string | undefined>(undefined)
  const pendingEditPlacement = useRef<string | undefined>(undefined)

  // Expose imperative handle
  useImperativeHandle(ref, () => ({
    focus: () => inputRef.current?.focus(),
    getText: () => textRef.current,
    setText: (t: string) => setText(t),
    placeCaret: (t: string, position: number) => {
      updateCaret(t, position)
      restoreTextareaCursor(inputRef, t, position)
    },
  }), [text, setText, updateCaret])

  // Close menus when clicking outside
  const closeAttachMenu = () => setShowAttachMenu(false)
  useClickOutside(attachMenuRef, closeAttachMenu, showAttachMenu)
  const closeEmojiPicker = () => setShowEmojiPicker(false)
  // A press on a drawer control (or a tap, which arrives as a synthesized mouse
  // down) can blur the card and collapse the drawer before the click lands.
  // Keep focus on the persistent textarea: outside-click cleanup can unmount a
  // focused attachment-menu item during the press.
  const keepDrawerOpenOnPress = (event: React.MouseEvent<HTMLElement>) => {
    const card = event.currentTarget.closest('.composer-card')
    if (
      event.button !== 0 || !card?.matches(':focus-within') ||
      getComputedStyle(event.currentTarget).getPropertyValue('--composer-drawer-collapsible').trim() !== '1'
    ) return
    event.preventDefault()
    inputRef.current?.focus({ preventScroll: true })
  }
  const handleEmojiMouseDown = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!showEmojiPicker) keepDrawerOpenOnPress(event)
  }
  useClickOutside(emojiPickerRef, closeEmojiPicker, showEmojiPicker)
  // Opening a drawer dismisses the token being typed, so suggestions that arrive late
  // for it, such as app-language names, do not close the drawer. The next keystroke
  // starts a new token and opens suggestions again.
  const toggleAttachMenu = () => {
    if (!showAttachMenu) emojiAutocomplete.dismiss()
    setShowAttachMenu(!showAttachMenu)
  }
  const toggleEmojiPicker = () => {
    if (!showEmojiPicker) emojiAutocomplete.dismiss()
    setShowEmojiPicker(!showEmojiPicker)
  }

  // Inline completion owns the composer overlay slot while active. Close the
  // toolbar drawers so only one popover can occupy the area above the composer.
  useEffect(() => {
    if (!isEmojiAutocompleteActive) return
    setShowAttachMenu(false)
    setShowEmojiPicker(false)
  }, [isEmojiAutocompleteActive])

  // Cleanup timeouts on unmount
  useEffect(() => {
    return () => {
      if (composingTimeoutRef.current) {
        clearTimeout(composingTimeoutRef.current)
      }
    }
  }, [])

  const editBody = editingMessage?.body
  useLayoutEffect(() => {
    let placement = pendingEditPlacement.current
    pendingEditPlacement.current = undefined
    if (editedRowId !== lastEditedRowIdRef.current) {
      lastEditedRowIdRef.current = editedRowId
      setEditAttachmentRemoved(false)
      placement = editBody
      if (placement !== undefined) {
        setText(placement)
        if (placement !== text) {
          pendingEditPlacement.current = placement
          return
        }
      }
    }

    // The room editor applies the new value in its child layout effect. Place
    // the caret in that commit, using the editor's possibly normalized value.
    const input = inputRef.current
    if (placement === undefined || text !== placement || !input) return
    const end = input.value.length
    input.focus()
    input.setSelectionRange(end, end)
  }, [editedRowId, editBody, setText, text])

  // Auto-resize the textarea to its content, up to the current line limit.
  // Kept identity-stable (refs for the callback prop) so the width observer
  // below doesn't re-subscribe on parent re-renders.
  const onInputResizeRef = useRef(onInputResize)
  useLayoutEffect(() => { onInputResizeRef.current = onInputResize })
  // Appends can be measured at the current height. Deletions need an intrinsic
  // measurement, with the input frame holding its space until the final height
  // is known so the browser cannot clamp the adjacent message list's scrollTop.
  const inputFrameRef = useRef<HTMLDivElement>(null)
  const lineLimitRef = useRef(COMPOSER_MAX_LINES)
  const prevValueRef = useRef('')
  const lastSetHeightRef = useRef(0)
  const lastOverflowRef = useRef('')
  // Block padding participates in every bound below. Cached because reading it
  // per keystroke would force the style recalc the fast path exists to avoid;
  // a width change re-reads it, which is also the only moment a responsive
  // padding utility could have changed it.
  const paddingBlockRef = useRef(-1)
  // This imperative DOM operation closes only over refs. Keep its identity
  // mount-scoped for the resize observer, independently of compiler inference.
  const [resizeToContent] = useState(() => (forceRemeasure = false) => {
    const textarea = inputRef.current
    // A contenteditable input sizes itself between its CSS bounds; only a
    // textarea needs an explicit height.
    if (!(textarea instanceof HTMLTextAreaElement)) return

    if (paddingBlockRef.current < 0 || forceRemeasure) {
      const cs = getComputedStyle(textarea)
      paddingBlockRef.current =
        (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0)
    }
    // The bounds are compared against `scrollHeight`, which is padding-inclusive,
    // and written to `height` on a border-box element — so they have to carry the
    // block padding too. A bare `lineHeight * MAX_LINES` cap is short by exactly
    // that padding: the height saturates one line early, so the last line is
    // clipped, and because `newHeight` then stops changing, the overflow flip
    // below is skipped as well — leaving content clipped inside an
    // overflow:hidden box with no scrollbar to explain it.
    const paddingBlock = paddingBlockRef.current
    const minHeight = COMPOSER_LINE_HEIGHT + paddingBlock
    const maxHeight = COMPOSER_LINE_HEIGHT * lineLimitRef.current + paddingBlock

    const value = textarea.value
    const prev = prevValueRef.current
    prevValueRef.current = value

    // A shrink is only possible when characters or whole lines were removed,
    // and never below the single-line minimum. `forceRemeasure` (a width
    // change) can re-wrap in either direction, so it always remeasures.
    const couldShrink = value.length < prev.length || countLines(value) < countLines(prev)
    const mayShrink = forceRemeasure || (couldShrink && lastSetHeightRef.current > minHeight)

    const savedScrollTop = textarea.scrollTop
    const measuringFrame = mayShrink ? inputFrameRef.current : null
    const previousMinHeight = measuringFrame?.style.minHeight ?? ''
    if (measuringFrame) {
      measuringFrame.style.minHeight = `${measuringFrame.getBoundingClientRect().height}px`
    }
    // Only collapse to `auto` when a shrink is possible. Even with overflow-y
    // hidden, scrollHeight still reflects the full content height without the
    // reset, so growth is still detected — without dirtying the surrounding
    // layout.
    if (mayShrink) textarea.style.height = 'auto'
    const scrollHeight = textarea.scrollHeight
    const newHeight = Math.min(Math.max(scrollHeight, minHeight), maxHeight)

    // Only allow scrolling once content reaches the cap. Below the cap the
    // textarea grows to fit, so a scrollbar is spurious (and Blink/mobile Brave
    // paints one for a single line when the integer height rounds under the real
    // content height). At the cap the content genuinely overflows → auto.
    const nextOverflow = scrollHeight > maxHeight ? 'auto' : 'hidden'
    const wasOverflowing = lastOverflowRef.current === 'auto'

    // Fast path: a non-shrinking edit that leaves the height unchanged touched
    // nothing, so there is no height to write, no scroll to restore, and no
    // listener to notify. This is what keeps continuous typing off the
    // message-list reflow path. The overflow state is part of the check: a draft
    // that is already at the cap crosses the overflow boundary without changing
    // newHeight, and skipping that write is what left the last line clipped with
    // no scrollbar.
    if (!mayShrink && newHeight === lastSetHeightRef.current && nextOverflow === lastOverflowRef.current) return

    const heightChanged = newHeight !== lastSetHeightRef.current
    textarea.style.overflowY = nextOverflow
    textarea.style.height = `${newHeight}px`
    if (measuringFrame) measuringFrame.style.minHeight = previousMinHeight
    lastSetHeightRef.current = newHeight
    lastOverflowRef.current = nextOverflow

    // Restore the scroll offset that a height change can reset — but only when
    // the textarea was ALREADY scrollable. At the moment overflow first appears
    // there is no prior offset to preserve, and writing the pre-overflow 0 back
    // would undo the browser's caret-into-view scroll and leave the caret parked
    // off-screen until the next keystroke.
    if (nextOverflow === 'auto' && wasOverflowing) {
      textarea.scrollTop = savedScrollTop
    }

    if (heightChanged) onInputResizeRef.current?.()
  })

  useLayoutEffect(() => {
    if (platform().shell !== 'web' || !isMobileDevice() || typeof ResizeObserver === 'undefined') return
    const editor = inputRef.current
    const tail = editor?.closest<HTMLElement>('[data-conversation-tail]')
    const column = tail?.closest<HTMLElement>('[data-conversation-column]')
    const messages = column?.querySelector(':scope > [data-conversation-messages]')
    if (!editor || !tail || !column || !messages) return

    column.dataset.fitMobileComposer = ''
    const thread = column.closest('[data-conversation-thread]')
    let unreadJumpBand: HTMLElement | null = null
    const previousMaxHeight = editor.style.maxHeight
    let frame = 0
    const fit = () => {
      frame = 0
      if (!column.clientHeight) return
      const listStyle = getComputedStyle(messages)
      const listPadding = parseFloat(listStyle.paddingTop) + parseFloat(listStyle.paddingBottom)
      const available = column.getBoundingClientRect().bottom - messages.getBoundingClientRect().top - listPadding
      const footerChrome = tail.getBoundingClientRect().height - editor.getBoundingClientRect().height
      // The jump shortcut floats, so the list can collapse under it. Reserve its
      // natural height and a line of history to give the divider somewhere to land.
      const jumpHeight = unreadJumpBand?.getBoundingClientRect().height ?? 0
      const historySpace = jumpHeight > 0 ? jumpHeight + COMPOSER_LINE_HEIGHT : 0
      const lines = Math.max(1, Math.min(COMPOSER_MAX_LINES, Math.floor((available - footerChrome - historySpace) / COMPOSER_LINE_HEIGHT)))
      if (lines === lineLimitRef.current) return
      lineLimitRef.current = lines
      if (editor instanceof HTMLTextAreaElement) resizeToContent(true)
      else editor.style.maxHeight = `${lines * COMPOSER_LINE_HEIGHT}px`
    }
    const observer = new ResizeObserver(() => {
      // The write can resize the observed footer, so apply it outside observer delivery.
      if (!frame) frame = requestAnimationFrame(fit)
    })
    const observeLayout = () => {
      observer.disconnect()
      observer.observe(column)
      observer.observe(tail)
      unreadJumpBand = messages.querySelector<HTMLElement>('[data-unread-jump-band]')
      if (unreadJumpBand) observer.observe(unreadJumpBand)
      // A late banner can move a collapsed message area without resizing it.
      for (const child of column.children) {
        observer.observe(child, { box: 'border-box' })
        if (child === messages) break
      }
    }
    const layout = new MutationObserver(observeLayout)
    layout.observe(column, { childList: true })
    // Changing conversations remounts the message list, not necessarily the column or composer.
    if (thread) layout.observe(thread, { attributeFilter: ['data-conversation-thread'] })
    observeLayout()
    fit()
    return () => {
      layout.disconnect()
      observer.disconnect()
      cancelAnimationFrame(frame)
      delete column.dataset.fitMobileComposer
      editor.style.maxHeight = previousMaxHeight
      lineLimitRef.current = COMPOSER_MAX_LINES
    }
  }, [resizeToContent])

  useEffect(() => {
    resizeToContent()
  }, [text, resizeToContent])

  // Re-measure when the textarea's WIDTH changes. The [text] effect alone is
  // not enough: a measurement taken while the layout is transiently narrow
  // (window size restored at startup, sidebar drag, viewport resize) wraps the
  // content, clamps the height at the 8-line max, and the wrong height then
  // sticks until the next keystroke. Width-guarded so our own style.height
  // writes (which also fire the observer) don't re-measure; no React state is
  // touched, so this never causes re-renders.
  useEffect(() => {
    const textarea = inputRef.current
    if (!textarea || typeof ResizeObserver === 'undefined') return

    let lastWidth = -1 // first callback (fires on observe) establishes the baseline and re-measures once layout settled
    let lastHeight = -1
    const selfSizing = !(textarea instanceof HTMLTextAreaElement)
    const observer = new ResizeObserver((entries) => {
      const { width, height } = entries[0]?.contentRect ?? {}
      if (width === undefined) return
      // A self-sizing input grows on its own, so a height change is what
      // tells the surrounding layout the composer moved.
      if (selfSizing && height !== undefined && height !== lastHeight) {
        const first = lastHeight < 0
        lastHeight = height
        if (!first) onInputResizeRef.current?.()
      }
      if (width === lastWidth) return
      lastWidth = width
      resizeToContent(true)
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [resizeToContent])

  // Control character filtering (Tauri macOS arrow-key bug) is handled by
  // the TextArea component — see ui/TextInput.tsx
  const handleTextChange = (e: ComposerChangeEvent) => {
    // A keystroke legitimately re-renders this controlled input (text + caret)
    // ~1-2× — fast typing / key-repeat would otherwise trip the render-loop
    // *warning*. Arm the interaction grace so warnings stay quiet while typing;
    // the hard loop-break threshold is unaffected.
    notifyUserInput()
    // A completed `:name:` resolves to the emoji straight away, so the closing
    // colon never lands in the message. Gated like the menu: an overlay that
    // owns the composer keeps its own completion semantics.
    const closedShortcode = hasExternalOverlay
      ? null
      : emojiAutocomplete.completeClosedShortcode(e.target.value, e.target.selectionStart)
    if (closedShortcode) {
      onExplicitTextEdit?.(closedShortcode.newText)
      setText(closedShortcode.newText)
      updateCaret(closedShortcode.newText, closedShortcode.newCursorPosition)
      restoreTextareaCursor(inputRef, closedShortcode.newText, closedShortcode.newCursorPosition)
    } else {
      setText(e.target.value)
      updateCaret(e.target.value, e.target.selectionStart)
    }
    // inputClass is derived from `text` (see declaration), so it updates here
    // automatically — no manual sync needed.

    // Update toolbar visibility based on typing activity
    onComposingChange?.(true)
    if (composingTimeoutRef.current) {
      clearTimeout(composingTimeoutRef.current)
    }
    composingTimeoutRef.current = setTimeout(() => {
      onComposingChange?.(false)
    }, COMPOSING_UI_TIMEOUT_MS)

    typing.edited(e.target.value)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    // A queued requestSubmit can still reach the outgoing conversation.
    if (e.currentTarget instanceof Element && e.currentTarget.closest('[inert]')) return

    const trimmed = text.trim()

    // Check if we're editing and the result would be empty (no text, no attachment)
    const attachmentToKeep = editAttachmentRemoved ? undefined : editingMessage?.attachment
    const isEmptyEdit = editingMessage && !trimmed && !attachmentToKeep && !editingMessage.forwardQuote
    const hasAttachmentOnly = editingMessage && !trimmed && attachmentToKeep

    // For normal messages, require text OR pending attachment. For edits, allow empty to trigger retraction or attachment-only.
    const keepsForward = !!editingMessage?.forwardQuote
    if (!trimmed && !isEmptyEdit && !hasAttachmentOnly && !pendingAttachment && !keepsForward) return
    if (submitting.current || photoBlocked) return

    // Transfer ownership out of the draft before any asynchronous work. Otherwise
    // unmounting can save this pending message as a fresh, sendable draft.
    submitting.current = true
    setSending(true)
    const submittedText = text
    const finishTypingOnSend = typing.onContentSent()
    const submittedEditVersion = editBufferVersion.current
    const ownsSubmittedEdit = () => mounted.current && editBufferVersion.current === submittedEditVersion
    const rollbackDraft = !editingMessage ? onConsumeDraft?.() : undefined
    if (!editingMessage) setText('')
    const restore = () => {
      if (rollbackDraft) rollbackDraft()
      else if (mounted.current) setText(mergeFailedDraft(textRef.current, submittedText))
    }

    let failureKey = 'chat.failedToSendMessage'
    await runComposerAction(async () => {
      let outgoingText = trimmed
      if (commandsEnabled !== false && !replyingTo && !editingMessage && trimmed && resolveInput) {
        const outcome = await resolveInput(trimmed)
        if (outcome === 'consumed') {
          inputRef.current?.focus()
          return
        }
        outgoingText = outcome
      }

      if (editingMessage && isEmptyEdit && onRetractMessage) {
        // Edit resulted in empty message - retract it instead
        failureKey = 'chat.failedToDeleteMessage'
        await onRetractMessage(editingMessage.id)
        if (!ownsSubmittedEdit()) return
        setText('')
        onCancelEdit?.()
        inputRef.current?.focus()
      } else if (editingMessage && onSendCorrection) {
        // Pass the kept attachment, or undefined to remove it.
        failureKey = 'chat.failedToEditMessage'
        const handled = await onSendCorrection(editingMessage.id, withForwardQuote(trimmed, editingMessage.forwardQuote), attachmentToKeep)
        if (handled && ownsSubmittedEdit()) {
          setText('')
          setLaunching(true)
          onCancelEdit?.()
          inputRef.current?.focus()
        }
      } else {
        const handled = await onSend(outgoingText)
        if (handled) {
          finishTypingOnSend()
          // Do not clear again: the user may have started their next draft.
          setLaunching(true)
          onCancelReply?.()
          inputRef.current?.focus()
        } else {
          restore()
        }
      }
    }, (err) => {
      if (!editingMessage) restore()
      const toastKey = encryptionSendErrorKey(err)
      const key = toastKey ?? failureKey
      addToast('error', encryptionSendErrorMessage(key, t(key)))
      if (!toastKey) console.error('Failed to send message:', err)
    }, () => {
      submitting.current = false
      setSending(false)
    })
  }

  const selectEmoji = (index: number) => {
    const { newText, newCursorPosition } = emojiAutocomplete.selectMatch(index)
    onExplicitTextEdit?.(newText)
    setText(newText)
    updateCaret(newText, newCursorPosition)
    emojiAutocomplete.dismiss()
    restoreTextareaCursor(inputRef, newText, newCursorPosition)
  }

  // A modal's focus trap listens on its panel and sees Tab before React's bubble handlers.
  // Accepting the suggestion in the capture phase marks the key as used before the trap runs.
  const handleKeyDownCapture = (e: React.KeyboardEvent<ComposerInputElement>) => {
    if (e.key !== 'Tab' || !isEmojiAutocompleteActive || isInputMethodKey(e)) return
    e.preventDefault()
    selectEmoji(emojiAutocomplete.state.selectedIndex)
  }

  const handleKeyDown = (e: React.KeyboardEvent<ComposerInputElement>) => {
    // The capture handler above already accepted the suggestion for this key.
    if (e.key === 'Tab' && e.defaultPrevented) return
    const enterSends = e.key === 'Enter' && !e.shiftKey && !usesMobileEnterKey()
    if (isEmojiAutocompleteActive) {
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        emojiAutocomplete.moveSelection('up')
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        emojiAutocomplete.moveSelection('down')
        return
      }
      if (enterSends || e.key === 'Tab') {
        e.preventDefault()
        selectEmoji(emojiAutocomplete.state.selectedIndex)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        emojiAutocomplete.dismiss()
        return
      }
    }

    if (enterSends) {
      e.preventDefault()
      // Don't submit if disabled (e.g., offline) or send-gated (e.g., whisper
      // counterpart left the room — keep the draft, just refuse to send).
      if (disabled || sendDisabled) return
      void handleSubmit(e)
    } else if (e.key === 'Escape') {
      // Cancel edit mode on Escape
      if (editingMessage && onCancelEdit) {
        e.preventDefault()
        setText('')
        onCancelEdit()
      }
      // Cancel reply mode on Escape
      if (replyingTo && onCancelReply) {
        e.preventDefault()
        onCancelReply()
      }
    } else if (e.key === 'ArrowUp' && !text.trim() && !editingMessage && onEditLastMessage) {
      // Up arrow in empty field triggers editing last message
      e.preventDefault()
      onEditLastMessage()
    }
  }

  const handleSelect = (e: ComposerSelectEvent) => {
    updateCaret(e.currentTarget.value, e.currentTarget.selectionStart)
  }

  const attachmentPolicyRef = useRef({ attachmentDisabledReason, onFileSelect })
  useLayoutEffect(() => { attachmentPolicyRef.current = { attachmentDisabledReason, onFileSelect } })
  const selectFile = (file: File) => {
    const policy = attachmentPolicyRef.current
    if (policy.attachmentDisabledReason) {
      useToastStore.getState().addToast('info', policy.attachmentDisabledReason)
      return
    }
    policy.onFileSelect?.(file)
  }

  // Handle clipboard paste - stage files as pending attachment
  // Supports: screenshots, "Copy Image" from browsers, pasted files
  // On Linux/Tauri, WebKitGTK may not expose clipboard images through the web API,
  // so we fall back to native clipboard reading via tauri-plugin-clipboard-manager.
  const handlePaste = (e: React.ClipboardEvent<HTMLElement>) => {
    if (!onFileSelect) return

    const clipboardData = e.clipboardData
    if (!clipboardData) return

    // Prefer the original file (Finder copy, Safari "Copy Image") over image
    // representations: the native clipboard may offer a document icon as well.
    const files = clipboardData.files
    if (attachmentDisabledReason && (files?.length || Array.from(clipboardData.items || []).some(item => item.kind === 'file'))) {
      e.preventDefault()
      useToastStore.getState().addToast('info', attachmentDisabledReason)
      return
    }
    if (files && files.length > 0) {
      e.preventDefault()
      selectFile(files[0])
      return
    }

    // Fallback: check clipboardData.items for image data (screenshots, Chrome "Copy Image")
    const items = clipboardData.items
    if (items) {
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) {
            e.preventDefault() // Prevent pasting URL as text
            selectFile(file)
            return
          }
        }
      }
    }

    const types = clipboardData.types || []
    const hasTextContent = types.includes('text/plain') || types.includes('text/html')
    // Safari’s share sheet can expose only a URL. Let the iOS editor insert it.
    const isIosLink = types.includes('text/uri-list') && platform().os === 'ios'
    // Native fallback: on Tauri (especially Linux/WebKitGTK), the web clipboard API
    // may not expose image data. Try reading from the native system clipboard.
    if (!hasTextContent && !isIosLink) {
      e.preventDefault()
      void pasteNativeImage(selectFile)
    }
  }

  // File upload handlers
  const handleFileClick = () => {
    if (!attachmentDisabledReason) fileInputRef.current?.click()
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file && onFileSelect) {
      selectFile(file)
    }
    // Reset file input so the same file can be selected again
    e.target.value = ''
  }

  // Insert emoji at cursor position
  const handleEmojiSelect = (emoji: string) => {
    if (!inputRef.current) return

    const cursorPos = inputRef.current.selectionStart ?? text.length
    const newText = text.slice(0, cursorPos) + emoji + text.slice(cursorPos)
    onExplicitTextEdit?.(newText)
    setText(newText)
    setShowEmojiPicker(false)

    // Restore focus and set cursor after emoji
    const newCursorPos = cursorPos + emoji.length
    updateCaret(newText, newCursorPos)
    restoreTextareaCursor(inputRef, newText, newCursorPos)
  }

  // Default input renderer (simple textarea)
  const defaultRenderInput = () => (
    <TextArea
      ref={mergedInputRef}
      value={text}
      onChange={handleTextChange}
      onKeyDownCapture={handleKeyDownCapture}
      onKeyDown={(e) => {
        // The room composer's editor drops these keys before they reach handleKeyDown.
        if (!isInputMethodKey(e)) handleKeyDown(e)
      }}
      onSelect={handleSelect}
      onPaste={handlePaste}
      placeholder={effectivePlaceholder}
      rows={1}
      spellCheck={true}
      autoCorrect="on"
      autoCapitalize="sentences"
      enterKeyHint="enter"
      {...autocompleteAriaProps}
      className={`${MESSAGE_INPUT_BASE_CLASSES} ${MESSAGE_INPUT_TEXT_CLASSES}`}
    />
  )

  // Wrapped cancel handler that clears text before calling onCancelEdit
  const handleCancelEdit = () => {
    setText('')
    onCancelEdit?.()
  }

  // Aurora encryption reminder. Colors flow from trustVisual() — the single
  // source of truth shared with the per-message bubble shield: calm gray for a
  // routine encrypted-but-unverified peer, teal only once verified, amber on a
  // real key change ('blocked'). Everything else shows nothing.
  const enc = encryptionState
  const lockInfo: { Icon: typeof Shield; colorClass: string; label: string } | null =
    enc?.kind === 'encrypted'
      ? enc.trust === 'verified'
        ? { Icon: ShieldCheck, colorClass: trustVisual('verified').colorClass, label: encryptionLabel(t, enc) }
        : {
            Icon: Shield,
            colorClass: trustVisual('trusted').colorClass,
            label: encryptionLabel(t, enc),
          }
      : enc?.kind === 'blocked'
        ? { Icon: ShieldAlert, colorClass: trustVisual('keyChanged').colorClass, label: t('chat.encryption.blockedTooltip') }
        : null
  const keyChanged = enc?.kind === 'blocked'

  return (
    <form
      onSubmit={handleSubmit}
      data-block-conversation-close={!!(editingMessage || privateDraft || pendingAttachment || uploadState?.isUploading || showAttachMenu || showEmojiPicker || isEmojiAutocompleteActive || hasExternalOverlay) || undefined}
      className={`composer-form px-4 ${platform().os === 'ios' ? 'pb-safe-2' : 'pb-safe'} relative`}
    >
      {/* Custom content above input (e.g., mention autocomplete) */}
      {aboveInput}

      {/* Inline emoji autocomplete dropdown */}
      {isEmojiAutocompleteActive && (
        <EmojiAutocompleteMenu
          id={emojiAutocompleteListboxId}
          matches={emojiAutocomplete.state.matches}
          selectedIndex={emojiAutocomplete.state.selectedIndex}
          navSerial={emojiAutocomplete.state.navSerial}
          onSelect={selectEmoji}
          onDismiss={emojiAutocomplete.dismiss}
        />
      )}

      <div className="composer-card bg-fluux-hover">
      {/* Edit indicator */}
      {editingMessage && (
        <div className={`px-3 py-2 flex items-start gap-2 border-s-2 border-b border-fluux-border ${willDeleteMessage ? 'border-s-red-500' : 'border-s-green-500'}`}>
          {willDeleteMessage ? (
            <Trash2 className="size-4 text-red-500 flex-shrink-0 mt-0.5" />
          ) : (
            <Pencil className="size-4 text-green-500 flex-shrink-0 mt-0.5" />
          )}
          <div className="flex-1 min-w-0">
            <p className={`text-xs font-medium ${willDeleteMessage ? 'text-red-500' : 'text-green-500'}`}>
              {willDeleteMessage ? t('chat.deleteMessage') : t('chat.editingMessage')}
            </p>
            <p className="text-xs text-fluux-muted truncate">
              {editingMessage.body}
            </p>
            {/* Show attachment if present and not removed */}
            {editingMessage.attachment && !editAttachmentRemoved && (
              <div className="flex items-center gap-2 mt-1 p-1.5 bg-fluux-bg rounded">
                {editingMessage.attachment.mediaType?.startsWith('image/') ? (
                  <Image className="size-4 text-fluux-muted flex-shrink-0" />
                ) : (
                  <FileText className="size-4 text-fluux-muted flex-shrink-0" />
                )}
                <span className="text-xs text-fluux-muted truncate flex-1">
                  {editingMessage.attachment.name || t('chat.attachment')}
                </span>
                <Tooltip content={t('chat.removeAttachment')} position="top">
                  <button
                    type="button"
                    onClick={() => setEditAttachmentRemoved(true)}
                    className="p-0.5 text-fluux-muted hover:text-fluux-error transition-colors flex-shrink-0"
                    aria-label={t('chat.removeAttachment')}
                  >
                    <X className="size-3" />
                  </button>
                </Tooltip>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handleCancelEdit}
            className="text-fluux-muted hover:text-fluux-text transition-colors flex-shrink-0"
          >
            <X className="size-4" />
          </button>
        </div>
      )}

      {/* Reply preview */}
      {replyingTo && !editingMessage && (() => {
        const replyColor = replyingTo.senderColor || 'var(--fluux-brand)'
        return (
        <div className="relative px-3 py-2 flex items-start gap-2 border-b border-fluux-border">
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-1.5 start-1.5 w-0.5 rounded-full" style={{ background: replyColor }} />
          <Reply className="rtl-mirror size-4 flex-shrink-0 mt-0.5" style={{ color: replyColor }} />
          <div className="flex-1 min-w-0">
            <p className="text-xs font-medium" style={{ color: replyColor }}>
              {/* Isolate the name so its punctuation stays in place in right-to-left text. */}
              {t('chat.replyingTo', { name: `\u2068${replyingTo.senderName}\u2069` })}
            </p>
            {replyQuoteHidden ? (
              <p className="text-xs text-fluux-muted italic truncate flex items-center gap-1">
                <Lock aria-hidden="true" className="size-3 flex-shrink-0" />
                {t('chat.replyQuoteHiddenEncrypted')}
              </p>
            ) : (
              <p className="text-xs text-fluux-muted truncate">
                {replyingTo.body}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onCancelReply}
            className="text-fluux-muted hover:text-fluux-text transition-colors flex-shrink-0"
          >
            <X className="size-4" />
          </button>
        </div>
        )
      })()}

      {attachmentDisabledReason && <p role="note" className="px-4 py-2 text-xs text-fluux-muted">{attachmentDisabledReason}</p>}

      {/* Pending attachment preview */}
      {pendingAttachment && !editingMessage && (
        <div className="px-3 py-2 flex items-center gap-3 border-s-2 border-b border-fluux-border border-s-fluux-brand">
          {/* Thumbnail preview for images/videos */}
          {pendingAttachment.previewUrl && pendingAttachment.file.type.startsWith('image/') ? (
            <img
              src={pendingAttachment.previewUrl}
              alt={pendingAttachment.file.name}
              className="size-12 object-cover rounded flex-shrink-0"
            />
          ) : pendingAttachment.previewUrl && pendingAttachment.file.type.startsWith('video/') ? (
            <div className="size-12 relative flex-shrink-0">
              <img
                src={pendingAttachment.previewUrl}
                alt={pendingAttachment.file.name}
                className="w-full h-full object-cover rounded"
              />
              <div className="absolute inset-0 flex items-center justify-center bg-black/30 rounded">
                <div className="size-4 border-2 border-white rounded-full flex items-center justify-center">
                  <div className="size-0 border-s-[5px] border-s-white border-y-[3px] border-y-transparent ms-0.5" />
                </div>
              </div>
            </div>
          ) : (
            <div className="size-12 flex items-center justify-center bg-fluux-bg rounded flex-shrink-0">
              {pendingAttachment.file.type.startsWith('image/') ? (
                <Image className="size-6 text-fluux-muted" />
              ) : (
                <FileText className="size-6 text-fluux-muted" />
              )}
            </div>
          )}
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-fluux-text truncate">
              {pendingAttachment.file.name}
            </p>
            {pendingAttachment.photo ? (
              <PendingPhotoDetails photo={pendingAttachment.photo} file={pendingAttachment.file}
                encrypted={encryptionState?.kind === 'encrypted'} disabled={sending || disabled}
                onChoose={onChoosePhoto} formatSize={formatFileSize} />
            ) : (
              <p className="text-xs text-fluux-muted">
                {formatFileSize(pendingAttachment.file.size)}
              </p>
            )}
          </div>
          {uploadingPreview ? cancelUploadButton : (
            <Tooltip content={t('chat.removeAttachment')} position="top">
              <button
                type="button"
                onClick={() => {
                  onRemovePendingAttachment?.()
                  uploadState?.clearError()
                }}
                className="p-1 text-fluux-muted hover:text-fluux-error transition-colors flex-shrink-0"
                aria-label={t('chat.removeAttachment')}
              >
                <X className="size-4" />
              </button>
            </Tooltip>
          )}
        </div>
      )}

      {!uploadingPreview && cancelUploadButton && (
        <div className="px-3 py-1 flex items-center gap-2 border-b border-fluux-border">
          <p className="text-xs text-fluux-muted flex-1 min-w-0 truncate">
            {t('upload.uploadingFile', { name: uploadState?.file?.name ?? '' })}
          </p>
          {cancelUploadButton}
        </div>
      )}

      {/* Upload error banner */}
      {uploadState?.error && (
        <div className="bg-fluux-red/10 px-3 py-2 flex items-center gap-2 border-b border-fluux-border">
          <p role="alert" className="text-xs text-fluux-error flex-1 min-w-0 break-words">{uploadState.error}</p>
          <button
            type="button"
            onClick={uploadState.clearError}
            className="p-0.5 text-fluux-error/60 hover:text-fluux-error transition-colors flex-shrink-0"
            aria-label={t('sidebar.dismiss')}
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Key-change escalation (amber) — docked in the card, calls out the one moment that matters */}
      {keyChanged && (
        <button
          type="button"
          data-encryption-escalation
          onClick={onEncryptionClick}
          disabled={!onEncryptionClick}
          className="w-full text-start px-3 py-2 flex items-center gap-2 border-s-2 border-b border-fluux-border"
          style={{ borderInlineStartColor: 'var(--fluux-status-warning)' }}
          title={t('chat.encryption.blockedTooltip')}
        >
          <ShieldAlert className="size-4 flex-shrink-0" style={{ color: 'var(--fluux-status-warning)' }} />
          <span className="text-xs font-medium" style={{ color: 'var(--fluux-status-warning)' }}>
            {t('chat.encryption.blocked')}
          </span>
        </button>
      )}

      <div className="composer-actions">
        {/* Hidden file input */}
        <input
          ref={fileInputRef}
          type="file"
          disabled={!!attachmentDisabledReason}
          className="hidden"
          onChange={handleFileChange}
        />

        {/* Attach menu — combines attachment + poll into a single "+" button */}
        <div className="relative [grid-area:add] composer-drawer-item" ref={attachMenuRef} onMouseDown={keepDrawerOpenOnPress}>
          {uploadState?.isUploading ? (
            <button type="button" disabled className="p-3 text-fluux-brand">
              <div className="relative size-5 flex items-center justify-center">
                {/* No animation: an animated icon costs processor time for the whole upload (#2195). */}
                <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" data-testid="upload-ring">
                  <circle cx="12" cy="12" r="10" opacity="0.25" />
                  {uploadState.progress > 0 && (
                    <circle
                      cx="12" cy="12" r="10" pathLength="100" transform="rotate(-90 12 12)" data-testid="upload-ring-fill"
                      // A 100-long dash leaves a hairline seam at the top, so a full ring is undashed.
                      strokeDasharray={uploadState.progress < 100 ? `${uploadState.progress} 100` : undefined}
                    />
                  )}
                </svg>
                <span className="absolute text-[8px] font-bold">
                  {uploadState.progress}
                </span>
              </div>
            </button>
          ) : (
            <button
              type="button"
              onClick={toggleAttachMenu}
              aria-label={t('upload.attachFile')}
              className={`p-3 transition-colors ${showAttachMenu ? 'text-fluux-brand' : 'text-fluux-muted hover:text-fluux-text'}`}
            >
              <Plus className={`size-5 transition-transform ${showAttachMenu ? 'rotate-45' : ''}`} />
            </button>
          )}

          {showAttachMenu && (
            <div ref={attachPanelRef} className="absolute bottom-full start-0 mb-2 z-50 fluux-popover rounded-lg py-1 min-w-[180px]">
              <button
                type="button"
                onClick={() => {
                  setShowAttachMenu(false)
                  handleFileClick()
                }}
                disabled={!isUploadSupported || !!attachmentDisabledReason}
                className={`w-full flex items-center gap-3 px-3 py-2 touch:py-3 text-sm text-start transition-colors ${
                  isUploadSupported && !attachmentDisabledReason
                    ? 'text-fluux-text hover:bg-fluux-hover'
                    : 'text-fluux-muted/50 cursor-not-allowed'
                }`}
              >
                <Paperclip className="size-4 flex-shrink-0" />
                {t('upload.attachFile')}
              </button>
              {onCreatePoll && (
                <button
                  type="button"
                  onClick={() => {
                    setShowAttachMenu(false)
                    onCreatePoll()
                  }}
                  className="w-full flex items-center gap-3 px-3 py-2 touch:py-3 text-sm text-start text-fluux-text hover:bg-fluux-hover transition-colors"
                >
                  <BarChart3 className="size-4 flex-shrink-0" />
                  {t('poll.create', 'Create Poll')}
                </button>
              )}
            </div>
          )}
        </div>

        {enc?.kind === 'checking' && !encryptionStatusInHeader && (
          <span role="status" aria-label={t('chat.encryption.checking')} className="p-1.5 [grid-area:lock] composer-drawer-item">
            <Loader2 className="size-4 animate-spin text-fluux-muted" />
          </span>
        )}
        {(enc?.kind === 'listUnavailable' || (enc?.kind === 'unsupported' && enc.listError)) && !encryptionStatusInHeader && (
          <span role="status" aria-label={t(encryptionUnavailableCopy(enc.kind === 'listUnavailable' ? enc.reason : undefined).title)} className="p-1.5 [grid-area:lock] composer-drawer-item">
            <ShieldAlert className="size-4 text-fluux-yellow" />
          </span>
        )}
        {/* Leading encryption lock — calm gray reminder, teal once verified, amber ShieldAlert on blocked */}
        {lockInfo && (
          onEncryptionClick ? (
            <button
              type="button"
              data-encryption-lock
              onClick={onEncryptionClick}
              aria-label={lockInfo.label}
              className="p-1.5 flex-shrink-0 rounded-lg hover:bg-fluux-bg transition-colors [grid-area:lock] composer-drawer-item"
            >
              <lockInfo.Icon className={`size-4 ${lockInfo.colorClass}`} />
            </button>
          ) : (
            <span data-encryption-lock aria-label={lockInfo.label} className="p-1.5 flex-shrink-0 [grid-area:lock] composer-drawer-item">
              <lockInfo.Icon className={`size-4 ${lockInfo.colorClass}`} />
            </span>
          )
        )}

        {/* Text input — either custom or default. The frame owns the block
            padding so the textarea stays padding-free and its scrollport is a
            whole number of lines (see MESSAGE_INPUT_BASE_CLASSES). */}
        <div ref={inputFrameRef} className={`[grid-area:input] ${MESSAGE_INPUT_FRAME_CLASSES}`}>
          {renderInput ? (
            // An inner box that hugs the textarea exactly. A `renderInput` that
            // stacks an overlay on the textarea positions it against this box,
            // so `inset-0` lands on the textarea's edges rather than on the
            // frame's padded box a half-line taller.
            <div className="relative flex min-w-0 flex-1">
              {renderInput({
                inputRef,
                mergedRef: mergedInputRef,
                value: text,
                onChange: handleTextChange,
                onKeyDown: handleKeyDown,
                onSelect: handleSelect,
                onPaste: handlePaste,
                placeholder: effectivePlaceholder,
                ariaProps: autocompleteAriaProps,
              })}
            </div>
          ) : (
            defaultRenderInput()
          )}
        </div>

        {/* Emoji button */}
        <div className="relative [grid-area:emoji] composer-drawer-item" ref={emojiPickerRef}>
          <button
            type="button"
            onMouseDown={handleEmojiMouseDown}
            onClick={toggleEmojiPicker}
            onMouseEnter={() => { void emojiPickerImport() }}
            className={`p-3 transition-colors ${showEmojiPicker ? 'text-fluux-brand' : 'text-fluux-muted hover:text-fluux-text'}`}
          >
            <Smile className="size-5" />
          </button>

          {/* Emoji picker popup (lazy-loaded) */}
          {showEmojiPicker && (
            <div className="absolute bottom-full end-0 mb-2 z-50">
              <Suspense fallback={null}>
                <EmojiPicker
                  onSelect={handleEmojiSelect}
                  onClose={() => setShowEmojiPicker(false)}
                />
              </Suspense>
            </div>
          )}
        </div>

        {/* Send button — liquid glass lit by the aurora when a message is ready
            to send (identity tied to the brand action); muted while empty.
            Encryption state is shown by the leading lock (not here). */}
        <div
          className={`composer-send relative m-1 flex [grid-area:send]${launching ? ' send-launching' : ''}`}
          onAnimationEnd={(e) => {
            if (e.animationName === 'send-press') setLaunching(false)
          }}
        >
          {(!((!text.trim() && !pendingAttachment) || sending || disabled || sendDisabled) || launching) && (
            <span className="send-aurora-glow" aria-hidden="true" />
          )}
          <button
            type="submit"
            disabled={(!text.trim() && !pendingAttachment) || sending || disabled || sendDisabled}
            aria-label={t('chat.send', 'Send')}
            title={
              inputClass === 'command'
                ? t('commands.indicator.willRun')
                : inputClass === 'unknown'
                  ? t('commands.indicator.unknownHint')
                  : undefined
            }
            className={`group/send send-aurora relative z-10 p-2.5 rounded-xl tap-target flex items-center justify-center
                       disabled:cursor-not-allowed transition-colors ${
                         inputClass === 'command'
                           ? 'text-fluux-brand'
                           : inputClass === 'unknown'
                             ? 'text-fluux-muted'
                             : ''
                       }`}
          >
            {inputClass === 'command' ? (
              <Terminal className="size-5" aria-hidden />
            ) : (
              <Send className="rtl-mirror icon-optical-send size-5" />
            )}
            {sendBadge}
          </button>
        </div>
      </div>
      </div>
    </form>
  )
}

// Keep the clipboard fallback lazy; the compiler cannot lower dynamic imports.
async function pasteNativeImage(selectFile: (file: File) => void) {
  const { readClipboardImage } = await import('@/utils/nativeClipboard')
  const file = await readClipboardImage()
  if (file) selectFile(file)
}

function countLines(s: string): number {
  let n = 1
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

/** Keep cleanup unconditional, including when the action returns early. */
async function runComposerAction(
  action: () => Promise<void>,
  onError: (error: unknown) => void,
  cleanup: () => void,
): Promise<void> {
  try {
    await action()
  } catch (error) {
    onError(error)
  } finally {
    cleanup()
  }
}
