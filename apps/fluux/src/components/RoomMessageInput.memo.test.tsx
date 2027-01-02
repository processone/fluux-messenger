import { roomMessageFixture } from '@/test-utils/roomMessages'
import 'fake-indexeddb/auto'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState, type ComponentProps, type ReactElement } from 'react'
import { flushSync } from 'react-dom'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'

// Count MessageComposer renders via a spy module mock.
const composerRenders = { count: 0 }
interface CapturedComposerProps {
  replyingTo?: ReplyInfo | null
  value?: string
  onValueChange?: (value: string) => void
  pendingAttachment?: PendingAttachment | null
  onSend?: (body: string) => Promise<boolean>
  onConsumeDraft?: () => () => void
  renderInput?: ComponentProps<typeof import('./MessageComposer').MessageComposer>['renderInput']
  onSendCorrection?: (messageId: string, body: string) => Promise<boolean>
  onRetractMessage?: (messageId: string) => Promise<void>
}
const capturedComposer = { props: null as CapturedComposerProps | null }
vi.mock('./MessageComposer', () => ({
  MessageComposer: (props: CapturedComposerProps) => {
    composerRenders.count++
    capturedComposer.props = props
    return <div data-testid="composer" />
  },
  MESSAGE_INPUT_BASE_CLASSES: '',
  MESSAGE_INPUT_OVERLAY_CLASSES: '',
}))

// RoomMessageInput now builds a slash-command context (useRoomCommandContext ->
// useRoomActions/useRoomModeration/useRoomManagement). Those hooks reach
// useXMPPContext via a relative import inside the SDK package, so mocking the
// @fluux/sdk barrel's useXMPPContext export does not intercept it -- stub the
// three composed hooks directly instead (same pattern as RoomView.test.tsx).
// Keep everything else from the real SDK (the global test-setup mock already
// spreads the actual module).
vi.mock('@fluux/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fluux/sdk')>()
  return {
    ...actual,
    useRoomActions: () => ({
      joinRoom: vi.fn(),
      joinResult: vi.fn(),
      leaveRoom: vi.fn(),
    }),
    useRoomModeration: () => ({
      setRole: vi.fn(),
      setAffiliation: vi.fn(),
    }),
    useRoomManagement: () => ({
      setSubject: vi.fn(),
      inviteToRoom: vi.fn(),
    }),
  }
})

import { RoomMessageInput } from './RoomView'
import type { RoomMessage, FileAttachment, MentionReference } from '@fluux/sdk'
import { clearAllMessages, saveMessage, getMessage } from '@fluux/sdk/cache'
import { roomStore } from '@fluux/sdk/stores'
import type { PendingAttachment, ReplyInfo } from './MessageComposer'

vi.unmock('@fluux/sdk/react')

// Stable props defined once so only the parent's own state changes between renders.
const STABLE: ComponentProps<typeof RoomMessageInput> = {
  roomJid: 'room@conf.example.com',
  sendMessage: vi.fn(), sendCorrection: vi.fn(), retractMessage: vi.fn(),
  sendChatState: vi.fn(), sendWhisperChatState: vi.fn(), sendEasterEgg: vi.fn(), sendPoll: vi.fn(),
  replyingTo: null, onCancelReply: vi.fn(), editingMessage: null, onCancelEdit: vi.fn(),
  isConnected: true, sendWhisper: vi.fn(), whisperTarget: null,
}

function Harness() {
  const [, setTick] = useState(0)
  return (
    <>
      <button type="button" onClick={() => setTick((t) => t + 1)}>tick</button>
      <RoomMessageInput {...STABLE} />
    </>
  )
}

describe('RoomMessageInput memoization', () => {
  beforeEach(() => {
    composerRenders.count = 0
    capturedComposer.props = null
  })

  it('does not re-render MessageComposer when the parent re-renders with identical props', () => {
    render(<Harness />)
    const afterMount = composerRenders.count
    fireEvent.click(screen.getByText('tick'))
    fireEvent.click(screen.getByText('tick'))
    expect(composerRenders.count).toBe(afterMount) // memo bailout
  })

  it('passes the edited row for corrections and archive references for edit retractions', async () => {
    const sendCorrection = vi.fn().mockResolvedValue(undefined)
    const retractMessage = vi.fn().mockResolvedValue(undefined)
    const editingMessage = {
      id: 'client-id',
      occupantId: undefined,
      stanzaId: 'archive-id',
      originId: 'origin-id',
      roomJid: STABLE.roomJid,
      from: `${STABLE.roomJid}/Me`,
      nick: 'Me',
      body: 'Original',
      timestamp: new Date(),
      isOutgoing: true,
      type: 'groupchat',
    } satisfies RoomMessage

    render(<RoomMessageInput
      {...STABLE}
      editingMessage={editingMessage}
      sendCorrection={sendCorrection}
      retractMessage={retractMessage}
    />)

    await act(async () => {
      await capturedComposer.props?.onSendCorrection?.('client-id', 'Updated')
      await capturedComposer.props?.onRetractMessage?.('client-id')
    })
    // The SDK derives the sender reference from the row and finds it when it left the resident window.
    expect(sendCorrection).toHaveBeenCalledWith(STABLE.roomJid, editingMessage, 'Updated', undefined)
    expect(retractMessage).toHaveBeenCalledWith(STABLE.roomJid, 'archive-id')
  })
})

const stagedOriginal: RoomMessage = roomMessageFixture({
  type: 'groupchat', roomJid: STABLE.roomJid, from: `${STABLE.roomJid}/Spammer`, nick: 'Spammer',
  id: 'staged-client', originId: undefined, stanzaId: 'staged-archive', occupantId: 'spammer',
  body: 'Staged spam quotation', timestamp: new Date(), isOutgoing: false,
})
const stagedAttachment: PendingAttachment = { file: new File(['photo'], 'photo.png', { type: 'image/png' }) }
const uploadedAttachment: FileAttachment = { url: 'https://files.example.com/photo.png', mediaType: 'image/png', name: 'photo.png', size: 5 }

function moderateStagedReply() {
  roomStore.setState({ messages: new Map([[STABLE.roomJid, [{
    ...stagedOriginal, isRetracted: true, isModerated: true, moderationReason: 'Spam',
  }]]]) })
}

// N2: captain requires real mention references, not plain text, after remount.
it.each([
  ['', false], ['Oups', false], ['@Emma ', false], ['@Emma ', true],
] as const)('retains room mentions with newer %s and failure while unmounted %s', async (newer, unmounted) => {
  roomStore.setState({ drafts: new Map() })
  const sendMessage = vi.fn().mockResolvedValue('sent')
  const first = render(<RoomMessageInput {...STABLE} sendMessage={sendMessage} />)
  const body = '@James '
  const reference: MentionReference = { begin: 0, end: '@James'.length, type: 'mention', uri: `xmpp:${STABLE.roomJid}/James` }
  // Same contract RoomComposerEditor reports after selecting a mention.
  const editor = capturedComposer.props!.renderInput!({} as never) as ReactElement<{
    onEdit: (text: string, references: MentionReference[]) => void
  }>
  act(() => {
    editor.props.onEdit(body, [reference])
    capturedComposer.props!.onValueChange!(body)
  })
  let restore!: () => void
  act(() => {
    restore = capturedComposer.props!.onConsumeDraft!()
    capturedComposer.props!.onValueChange!('')
  })
  first.unmount()
  let second = render(<RoomMessageInput {...STABLE} sendMessage={sendMessage} />)
  const newerReferences: MentionReference[] = newer.startsWith('@')
    ? [{ begin: 0, end: '@Emma'.length, type: 'mention', uri: `xmpp:${STABLE.roomJid}/Emma` }] : []
  if (newer) act(() => {
    const currentEditor = capturedComposer.props!.renderInput!({} as never) as typeof editor
    currentEditor.props.onEdit(newer, newerReferences)
    capturedComposer.props!.onValueChange!(newer)
  })
  if (unmounted) {
    // I4: a saved newer mention must survive failure with no active owner.
    await waitFor(() => expect(roomStore.getState().getDraft(STABLE.roomJid)).toBe(newer))
    second.unmount()
    act(() => restore())
    second = render(<RoomMessageInput {...STABLE} sendMessage={sendMessage} />)
  } else act(() => restore())
  const recovered = capturedComposer.props!.value!
  expect(recovered).toBe(newer ? `${newer}\n\n${body}` : body)
  second.unmount()
  render(<RoomMessageInput {...STABLE} sendMessage={sendMessage} />)
  expect(capturedComposer.props!.value).toBe(recovered)
  act(() => capturedComposer.props!.onValueChange!(`${recovered}!`))
  await act(async () => { await capturedComposer.props!.onSend!(`${recovered}!`) })
  const offset = newer ? newer.length + 2 : 0
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(STABLE.roomJid, `${recovered}!`, expect.objectContaining({
    references: [...newerReferences, { ...reference, begin: offset, end: offset + reference.end }],
  }))
})

describe('ordinary room sends', () => {
  beforeEach(async () => {
    await clearAllMessages()
    roomStore.setState({ messages: new Map(), pendingRetractions: new Map(), drafts: new Map() })
  })

  it.each([false, true])('sends without a reply with attachment %s', async attachment => {
    const sendMessage = vi.fn().mockResolvedValue('sent')
    const uploadFile = vi.fn().mockResolvedValue(uploadedAttachment)
    render(<RoomMessageInput {...STABLE} sendMessage={sendMessage} uploadFile={uploadFile}
      pendingAttachment={attachment ? stagedAttachment : null} />)
    act(() => capturedComposer.props!.onValueChange!('Ordinary draft'))
    let sent = false
    await act(async () => { sent = await capturedComposer.props!.onSend!('Ordinary draft') })
    expect(sent).toBe(true)
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(STABLE.roomJid, 'Ordinary draft', expect.objectContaining({
      replyTo: undefined, attachment: attachment ? uploadedAttachment : undefined,
    }))
    expect(uploadFile).toHaveBeenCalledTimes(attachment ? 1 : 0)
  })
})

// Typing in a joined room must not raise "Maximum update depth exceeded", however
// quickly the keys arrive. Each key is a discrete update, as the editor's input event
// is, and no task runs between keys, as when keys arrive back to back: work React
// defers to an idle moment never runs. React's limit is 50 nested updates, so the
// message is longer than that.
describe('typing', () => {
  const NESTED_UPDATE_LIMIT = 50
  const MESSAGE = 'first message in the room, typed with no pause between the keys'

  it('takes a long message typed with no pause between keys', () => {
    expect(MESSAGE.length).toBeGreaterThan(NESTED_UPDATE_LIMIT)
    roomStore.setState({ drafts: new Map() })
    render(<RoomMessageInput {...STABLE} />)
    const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false
    try {
      for (let typed = 1; typed <= MESSAGE.length; typed++) {
        flushSync(() => capturedComposer.props!.onValueChange!(MESSAGE.slice(0, typed)))
      }
    } finally {
      ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = actEnvironment
    }
    expect(capturedComposer.props!.value).toBe(MESSAGE)
  })
})

describe('staged Spam replies', () => {
  beforeEach(async () => {
    await clearAllMessages()
    roomStore.setState({ messages: new Map([[STABLE.roomJid, [stagedOriginal]]]), drafts: new Map(), pendingRetractions: new Map() })
  })

  it('removes a live Spam quotation without losing the draft or staged attachment', async () => {
    const sendMessage = vi.fn().mockResolvedValue('sent')
    const onCancelReply = vi.fn()
    const uploadFile = vi.fn().mockResolvedValue(uploadedAttachment)
    render(<RoomMessageInput {...STABLE} replyingTo={stagedOriginal} onCancelReply={onCancelReply}
      sendMessage={sendMessage} pendingAttachment={stagedAttachment} uploadFile={uploadFile} />)
    expect(capturedComposer.props?.replyingTo?.body).toBe(stagedOriginal.body)
    act(() => capturedComposer.props?.onValueChange?.('My draft stays'))
    act(moderateStagedReply)
    expect(capturedComposer.props?.replyingTo).toBeNull()
    expect(onCancelReply).toHaveBeenCalledOnce()
    expect(capturedComposer.props?.value).toBe('My draft stays')
    expect(capturedComposer.props?.pendingAttachment).toBe(stagedAttachment)
    expect(uploadFile).not.toHaveBeenCalled()
    await act(async () => { await capturedComposer.props?.onSend?.('My draft stays') })
    expect(sendMessage).toHaveBeenCalledWith(STABLE.roomJid, 'My draft stays', expect.objectContaining({
      replyTo: undefined, attachment: uploadedAttachment,
    }))
  })

  it('checks moderation again after an in-flight attachment upload before sending reply options', async () => {
    let finishUpload!: (attachment: FileAttachment) => void
    const uploadFile = vi.fn(() => new Promise<FileAttachment>(resolve => { finishUpload = resolve }))
    const sendMessage = vi.fn().mockResolvedValue('sent')
    render(<RoomMessageInput {...STABLE} replyingTo={stagedOriginal} sendMessage={sendMessage}
      pendingAttachment={stagedAttachment} uploadFile={uploadFile} />)
    let sending!: Promise<boolean>
    act(() => { sending = capturedComposer.props!.onSend!('Draft with photo') })
    expect(uploadFile).toHaveBeenCalledWith(stagedAttachment.file)
    act(moderateStagedReply)
    await act(async () => { finishUpload(uploadedAttachment); await sending })
    expect(sendMessage).toHaveBeenCalledWith(STABLE.roomJid, 'Draft with photo', expect.objectContaining({
      replyTo: undefined, attachment: uploadedAttachment,
    }))
  })

  it('keeps a legitimate staged reply when a different occupant has a colliding client id', async () => {
    roomStore.setState({ messages: new Map([[STABLE.roomJid, [{
      ...stagedOriginal, stanzaId: 'other-archive', occupantId: 'other',
      isRetracted: true, isModerated: true, moderationReason: 'Spam',
    }]]]) })
    const sendMessage = vi.fn().mockResolvedValue('sent')
    render(<RoomMessageInput {...STABLE} replyingTo={stagedOriginal} sendMessage={sendMessage} />)
    expect(capturedComposer.props?.replyingTo?.body).toBe(stagedOriginal.body)
    await act(async () => { await capturedComposer.props?.onSend?.('Legitimate reply') })
    expect(sendMessage).toHaveBeenCalledWith(STABLE.roomJid, 'Legitimate reply', expect.objectContaining({
      replyTo: { message: expect.objectContaining({ id: stagedOriginal.id, stanzaId: stagedOriginal.stanzaId, from: stagedOriginal.from, body: stagedOriginal.body }) },
    }))
  })
})


describe('evicted staged replies', () => {
  beforeEach(async () => {
    await clearAllMessages()
    roomStore.setState({ messages: new Map([[STABLE.roomJid, [stagedOriginal]]]), drafts: new Map(), pendingRetractions: new Map() })
    await saveMessage('room', stagedOriginal)
  })

  it('omits a stale legacy quotation when its confirmed Spam row is cached behind an unrelated wire-ID hit', async () => {
    const legacy = { ...stagedOriginal, stanzaId: 'foreign' }
    await clearAllMessages()
    await saveMessage('room', { ...stagedOriginal, localRowRef: { id: legacy.id, occupantId: legacy.occupantId, stanzaId: legacy.stanzaId, unconfirmed: true } })
    roomStore.setState({ messages: new Map([[STABLE.roomJid, [legacy]]]) })
    let finish!: (attachment: FileAttachment) => void
    const uploadFile = vi.fn(() => new Promise<FileAttachment>(resolve => { finish = resolve }))
    const sendMessage = vi.fn().mockResolvedValue('sent')
    render(<RoomMessageInput {...STABLE} replyingTo={legacy} sendMessage={sendMessage}
      pendingAttachment={stagedAttachment} uploadFile={uploadFile} />)
    let sending!: Promise<boolean>
    act(() => { sending = capturedComposer.props!.onSend!('Preserved draft') })
    await act(async () => {
      await saveMessage('room', stagedOriginal)
      await saveMessage('room', { ...stagedOriginal, isRetracted: true, isModerated: true, moderationReason: 'Spam' })
      await saveMessage('room', roomMessageFixture({ ...stagedOriginal, id: 'other-client', stanzaId: 'foreign', body: 'Keep B', timestamp: new Date(+stagedOriginal.timestamp + 1000) }))
      roomStore.setState({ messages: new Map(), pendingRetractions: new Map() })
      finish(uploadedAttachment)
      await sending
    })
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(STABLE.roomJid, 'Preserved draft', expect.objectContaining({ replyTo: undefined, attachment: uploadedAttachment }))
  })

  function moderateNonresident(reason = 'Spam', targetId = stagedOriginal.stanzaId!, roomJid = STABLE.roomJid) {
    roomStore.setState({ pendingRetractions: new Map([[roomJid, [{
      targetId, actorJid: roomJid, retractedAt: Date.now(),
      moderation: { isModerated: true, moderationReason: reason },
    }]]]) })
  }

  it('hides a quotation moderated after eviction and retains the draft and attachment', async () => {
    const onCancelReply = vi.fn()
    render(<RoomMessageInput {...STABLE} replyingTo={stagedOriginal} onCancelReply={onCancelReply}
      pendingAttachment={stagedAttachment} />)
    expect(capturedComposer.props?.replyingTo?.body).toBe(stagedOriginal.body)
    act(() => capturedComposer.props?.onValueChange?.('My retained draft'))
    act(() => roomStore.setState({ messages: new Map() }))
    act(() => moderateNonresident())
    await waitFor(() => expect(capturedComposer.props?.replyingTo).toBeNull())
    expect(onCancelReply).toHaveBeenCalledOnce()
    expect(capturedComposer.props?.value).toBe('My retained draft')
    expect(capturedComposer.props?.pendingAttachment).toBe(stagedAttachment)
  })

  it.each(['pending', 'cache'])('omits evicted Spam from outgoing options after upload using %s knowledge', async source => {
    let finishUpload!: (attachment: FileAttachment) => void
    const uploadFile = vi.fn(() => new Promise<FileAttachment>(resolve => { finishUpload = resolve }))
    const sendMessage = vi.fn().mockResolvedValue('sent')
    render(<RoomMessageInput {...STABLE} replyingTo={stagedOriginal} sendMessage={sendMessage}
      pendingAttachment={stagedAttachment} uploadFile={uploadFile} />)
    let sending!: Promise<boolean>
    act(() => { sending = capturedComposer.props!.onSend!('Draft with photo') })
    act(() => roomStore.setState({ messages: new Map() }))
    if (source === 'pending') act(() => moderateNonresident())
    else await act(async () => { await saveMessage('room', { ...stagedOriginal, isRetracted: true, isModerated: true, moderationReason: 'Spam' }) })
    await act(async () => { finishUpload(uploadedAttachment); await sending })
    expect(sendMessage).toHaveBeenCalledWith(STABLE.roomJid, 'Draft with photo', expect.objectContaining({
      replyTo: undefined, attachment: uploadedAttachment,
    }))
  })

  it.each(['ordinary', 'other-room', 'client-collision', 'occupant-collision'])('retains evicted reply fallbacks for %s', async kind => {
    const sendMessage = vi.fn().mockResolvedValue('sent')
    render(<RoomMessageInput {...STABLE} replyingTo={stagedOriginal} sendMessage={sendMessage} />)
    act(() => roomStore.setState({ messages: new Map() }))
    if (kind === 'occupant-collision') {
      await act(async () => { await saveMessage('room', { ...stagedOriginal, stanzaId: 'another-archive', occupantId: 'another-occupant',
        isRetracted: true, isModerated: true, moderationReason: 'Spam' }) })
    } else act(() => moderateNonresident(kind === 'ordinary' ? 'Off topic' : 'Spam',
      kind === 'client-collision' ? stagedOriginal.id : stagedOriginal.stanzaId!,
      kind === 'other-room' ? 'other@conference.example.com' : STABLE.roomJid))
    await act(async () => { await capturedComposer.props?.onSend?.('Legitimate reply') })
    expect(sendMessage).toHaveBeenCalledWith(STABLE.roomJid, 'Legitimate reply', expect.objectContaining({
      replyTo: { message: expect.objectContaining({ id: stagedOriginal.id, stanzaId: stagedOriginal.stanzaId, from: stagedOriginal.from, body: stagedOriginal.body }) },
    }))
  })
})


it.each(['display', 'upload'])('retains a staged ordinary quotation after cache scrubbing during %s', async mode => {
  await clearAllMessages()
  roomStore.setState({ messages: new Map([[STABLE.roomJid, [stagedOriginal]]]), drafts: new Map(), pendingRetractions: new Map() })
  await saveMessage('room', stagedOriginal)
  let finishUpload!: (attachment: FileAttachment) => void
  const uploadFile = vi.fn(() => new Promise<FileAttachment>(resolve => { finishUpload = resolve }))
  const sendMessage = vi.fn().mockResolvedValue('sent')
  const onCancelReply = vi.fn()
  render(<RoomMessageInput {...STABLE} replyingTo={stagedOriginal} onCancelReply={onCancelReply}
    sendMessage={sendMessage} pendingAttachment={stagedAttachment} uploadFile={uploadFile} />)
  act(() => capturedComposer.props?.onValueChange?.('Retained draft'))
  let sending: Promise<boolean> | undefined
  if (mode === 'upload') act(() => { sending = capturedComposer.props!.onSend!('Retained draft') })
  act(() => roomStore.setState({ messages: new Map() }))
  act(() => roomStore.getState().recordPendingRetraction(STABLE.roomJid, stagedOriginal.stanzaId!, STABLE.roomJid,
    undefined, { isModerated: true, moderationReason: 'Off topic' }))
  await waitFor(async () => expect((await getMessage('room', STABLE.roomJid, stagedOriginal.id, stagedOriginal.from, stagedOriginal.occupantId))?.body).toBe(''))
  await waitFor(() => expect(roomStore.getState().pendingRetractions.get(STABLE.roomJid)).toBeUndefined())
  await act(async () => {})
  if (mode === 'display') {
    expect(capturedComposer.props?.replyingTo?.body).toBe(stagedOriginal.body)
    expect(capturedComposer.props?.value).toBe('Retained draft')
    expect(capturedComposer.props?.pendingAttachment).toBe(stagedAttachment)
    expect(onCancelReply).not.toHaveBeenCalled()
    act(() => { sending = capturedComposer.props!.onSend!('Retained draft') })
  }
  await act(async () => { finishUpload(uploadedAttachment); await sending })
  expect(sendMessage).toHaveBeenCalledWith(STABLE.roomJid, 'Retained draft', expect.objectContaining({
    replyTo: { message: expect.objectContaining({ id: stagedOriginal.id, stanzaId: stagedOriginal.stanzaId, from: stagedOriginal.from, body: stagedOriginal.body }) },
    attachment: uploadedAttachment,
  }))
})


describe('selected reply archive identity', () => {
  beforeEach(async () => {
    await clearAllMessages()
    roomStore.setState({ messages: new Map(), pendingRetractions: new Map(), drafts: new Map() })
  })

  it.each(['none', 'sibling', 'target'])('preserves the selected archive during upload with %s moderation', async moderated => {
    const sibling = roomMessageFixture({ ...stagedOriginal, stanzaId: 'sibling-archive', body: 'Sibling quotation' })
    const selected = roomMessageFixture({ ...stagedOriginal, stanzaId: 'selected-archive', body: 'Selected quotation' })
    roomStore.setState({ messages: new Map([[STABLE.roomJid, [sibling, selected]]]) })
    let finish!: (attachment: FileAttachment) => void
    const uploadFile = vi.fn(() => new Promise<FileAttachment>(resolve => { finish = resolve }))
    const sendMessage = vi.fn().mockResolvedValue('sent')
    render(<RoomMessageInput {...STABLE} replyingTo={selected} sendMessage={sendMessage}
      pendingAttachment={stagedAttachment} uploadFile={uploadFile} />)
    let sending!: Promise<boolean>
    act(() => { sending = capturedComposer.props!.onSend!('Keep my draft') })
    if (moderated !== 'none') act(() => roomStore.setState({ pendingRetractions: new Map([[STABLE.roomJid, [{
      targetId: moderated === 'target' ? selected.stanzaId! : sibling.stanzaId!, actorJid: STABLE.roomJid,
      retractedAt: Date.now(), moderation: { isModerated: true, moderationReason: 'Spam' },
    }]]]) }))
    await act(async () => { finish(uploadedAttachment); await sending })
    expect(sendMessage).toHaveBeenCalledWith(STABLE.roomJid, 'Keep my draft', expect.objectContaining({
      attachment: uploadedAttachment,
      replyTo: moderated === 'target' ? undefined : {
        message: expect.objectContaining({ id: selected.id, stanzaId: selected.stanzaId, from: selected.from, body: selected.body }),
      },
    }))
    expect(JSON.stringify(sendMessage.mock.calls)).not.toContain(sibling.body)
  })
})

// W1/W2 must preserve the existing XEP-0045 rule: exiting a whisper discards
// private text rather than recovering it into a public room composer.
describe('failed whisper draft isolation', () => {
  beforeEach(() => { roomStore.setState({ drafts: new Map() }) })

  function consumePrivateDraft() {
    let restore!: () => void
    act(() => capturedComposer.props!.onValueChange!('Private note for James'))
    act(() => {
      restore = capturedComposer.props!.onConsumeDraft!()
      capturedComposer.props!.onValueChange!('')
    })
    return restore
  }

  it('does not recover private text after an explicit Escape cancellation', () => {
    const onClearWhisper = vi.fn()
    render(<RoomMessageInput {...STABLE} whisperTarget={{ nick: 'James' }} onClearWhisper={onClearWhisper} />)
    const restore = consumePrivateDraft()
    fireEvent.keyDown(screen.getByTestId('composer'), { key: 'Escape' })
    expect(onClearWhisper).toHaveBeenCalledOnce()
    act(() => restore())
    expect(capturedComposer.props!.value).toBe('')
    expect(roomStore.getState().getDraft(STABLE.roomJid)).toBe('')
  })

  it('does not recover an unmounted whisper into a newly mounted public composer', () => {
    const old = render(<RoomMessageInput {...STABLE} whisperTarget={{ nick: 'James' }} />)
    const restore = consumePrivateDraft()
    old.unmount()
    render(<RoomMessageInput {...STABLE} />)
    act(() => restore())
    expect(capturedComposer.props!.value).toBe('')
    expect(roomStore.getState().getDraft(STABLE.roomJid)).toBe('')
  })
})
