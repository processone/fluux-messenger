import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { E2EEPluginError } from '@fluux/sdk'
import { setPlatformForTesting } from '@/platform'
import { nativeShareInbox } from '@/utils/shareInbox'
import { sharedPhoto } from '@/utils/nativePhoto'
import { setRoomOmemo } from '@/e2ee/roomOmemoPolicy'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { ShareInbox } from './ShareInbox'
import type { ShareInbox as InboxAPI } from '@/utils/shareInbox'

const mocks = vi.hoisted(() => ({ send: vi.fn(), upload: vi.fn(), cancelUpload: vi.fn(), toChat: vi.fn(), toRoom: vi.fn(), account: 'me@example.com', rosterLoaded: true, encryption: { kind: 'disabled' } as Record<string, unknown> | null, e2ee: null as object | null }))
vi.mock('@fluux/sdk', async (original) => ({
  ...await original<typeof import('@fluux/sdk')>(),
  getStorageScopeJid: () => mocks.account,
  useConnectionStatus: () => ({ jid: mocks.account, isConnected: true, status: 'online' }),
  useChatActions: () => ({ sendMessage: mocks.send }),
  useXMPPContext: () => ({ client: { e2ee: mocks.e2ee } }),
  roomStore: { getState: () => ({ rooms }) },
  rosterStore: { getState: () => ({ contacts, accountJid: mocks.account, isLoaded: mocks.rosterLoaded }) },
}))
let rooms = new Map()
const contacts = new Map([['friend@example.com', { name: 'Friend Name' }]])
vi.mock('@fluux/sdk/react', () => ({ useRoomStore: (select: (s: unknown) => unknown) => select({ rooms }), useRosterStore: (select: (s: unknown) => unknown) => select({ contacts, accountJid: mocks.account, isLoaded: mocks.rosterLoaded }) }))
vi.mock('@/platform/ios/shareSuggestions', () => ({ donateIOSConversation: vi.fn() }))
vi.mock('@/hooks/useFileUpload', () => ({ useFileUpload: () => ({ isSupported: true, uploadFile: mocks.upload, cancelUpload: mocks.cancelUpload }) }))
vi.mock('@/hooks/useNavigateToTarget', () => ({ useNavigateToTarget: () => ({ navigateToConversation: mocks.toChat, navigateToRoom: mocks.toRoom }) }))
vi.mock('@/hooks/useConversationEncryptionState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useConversationEncryptionState')>()
  return {
    ...actual,
    // Null reads the real state from `mocks.e2ee`.
    useConversationEncryptionState: (...args: Parameters<typeof actual.useConversationEncryptionState>) => {
      const real = actual.useConversationEncryptionState(...args)
      return mocks.encryption ?? real
    },
  }
})
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('./ModalShell', () => ({ ModalShell: ({ children, onClose }: { children: ReactNode; onClose: () => void }) => <div role="dialog"><button type="button" onClick={onClose}>Close</button>{children}</div> }))
vi.mock('./ContactSelector', () => ({ ContactSelector: ({ onPick }: { onPick: (jid: string) => void }) => <button type="button" onClick={() => onPick('friend@example.com')}>Friend</button> }))
vi.mock('./MessageComposer', () => ({ MessageComposer: ({ value, onSend, disabled, sendDisabled, pendingAttachment, uploadState, encryptionState }: { encryptionState: { kind: string }; uploadState: { cancel: () => void }; value: string; onSend: (text: string) => void; disabled: boolean; sendDisabled: boolean; pendingAttachment: { file: File; photo?: { status: string } } | null }) => <>
  <button type="button" data-encryption={encryptionState.kind} disabled={disabled || sendDisabled} onClick={() => void onSend(value)}>Send {value}</button>
  <button type="button" onClick={uploadState.cancel}>Cancel upload</button>
  {pendingAttachment?.photo && <p>{pendingAttachment.photo.status} {pendingAttachment.file.name} {pendingAttachment.file.size}</p>}
</> }))
vi.mock('@/utils/nativePhoto', () => ({ sharedPhoto: vi.fn() }))

function inbox(): InboxAPI {
  let items = [{ id: 'shared-link', text: 'https://fluux.io', name: null, mime: null, size: 0 }]
  return { list: vi.fn(async () => [...items]), file: vi.fn(async () => undefined), remove: vi.fn(async () => { items = [] }) }
}
beforeEach(() => {
  mocks.send.mockReset().mockResolvedValue('message')
  mocks.upload.mockReset()
  mocks.toChat.mockReset()
  mocks.toRoom.mockReset()
  mocks.account = 'me@example.com'
  mocks.rosterLoaded = true
  mocks.encryption = { kind: 'disabled' }
  mocks.e2ee = null
  useEncryptionSettingsStore.setState({ openpgpEnabled: false })
  rooms = new Map()
})
describe('imported shares', () => {
  // Intent: cancelling a shared file's upload sends nothing, keeps the import and shows no error.
  it('keeps the import without an error after Cancel upload', async () => {
    let finish: (attachment: null) => void
    mocks.upload.mockReturnValue(new Promise(resolve => { finish = resolve }))
    mocks.cancelUpload.mockImplementation(() => finish(null))
    const api = inbox()
    vi.mocked(api.file).mockResolvedValue(new File(['x'], 'test.pdf'))
    render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Friend' }))
    const send = await screen.findByRole('button', { name: 'Send https://fluux.io' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    await waitFor(() => expect(mocks.upload).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }))

    await waitFor(() => expect(send).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(api.remove).not.toHaveBeenCalled()
  })
  it.each([
    ['the contact’s keys all wait for a decision (issue #1452)', { kind: 'unsupported', needsDecision: true }],
    ['the selected device list cannot be read (FLM-1201 part 5)', { kind: 'listUnavailable', retry: vi.fn() }],
  ])('offers no Send when %s, so nothing is uploaded', async (_reason, encryption) => {
    mocks.encryption = encryption
    const api = inbox()
    vi.mocked(api.file).mockResolvedValue(new File(['x'], 'test.pdf'))
    render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Friend' }))
    const send = await screen.findByRole('button', { name: 'Send https://fluux.io' })
    expect(send).toBeDisabled()
    expect(mocks.upload).not.toHaveBeenCalled()
  })

  it.each([
    ['another key could not be read', true, () => true],
    ['the contact’s history cannot be read', false, () => { throw new Error('unreadable') }],
  ])('uploads nothing to a contact with a rejected certificate when %s', async (_reason, inUse, hasPriorTrust) => {
    mocks.encryption = null
    useEncryptionSettingsStore.setState({ openpgpEnabled: true })
    mocks.e2ee = {
      getPlugin: () => ({ hasPriorTrust }),
      onConversationSecurityChanged: () => () => {},
      getConversationSecurity: async () => ({ kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems: [{ id: 'A', code: 'invalid-key', detail: '' }] }),
      listPeerIdentities: async () => [{ protocolId: 'openpgp', displayName: 'OpenPGP', inUse, identities: [
        { id: 'A', fingerprint: 'A', trust: 'unknown', usedForEncryption: false, notUsedReason: 'invalid-key', allowedDecisions: [] },
      ] }],
    }
    const api = inbox()
    vi.mocked(api.file).mockResolvedValue(new File(['x'], 'test.pdf'))
    render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Friend' }))
    const send = await screen.findByRole('button', { name: 'Send https://fluux.io' })
    await waitFor(() => expect(send).not.toHaveAttribute('data-encryption', 'checking'))
    fireEvent.click(send)
    await waitFor(() => expect(send).toBeDisabled())
    expect(send).toHaveAttribute('data-encryption', 'rejected')
    expect(mocks.upload).not.toHaveBeenCalled()
  })

  it('blocks shared files before upload in a protected room', async () => {
    const jid = 'room@example.com'
    rooms.set(jid, { jid, name: 'Room', joined: true })
    const api = inbox()
    vi.mocked(api.file).mockResolvedValue(new File(['x'], 'test.pdf'))
    setRoomOmemo(mocks.account, jid, true)
    // Room protection exists on desktop only, where macOS receives shared files.
    const restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const { unmount } = render(<ShareInbox api={api} />)
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Room' }))
      const send = await screen.findByRole('button', { name: 'Send https://fluux.io' })
      expect(send).toBeDisabled()
      fireEvent.click(send)
      expect(mocks.upload).not.toHaveBeenCalled()
    } finally {
      unmount()
      restorePlatform()
      setRoomOmemo(mocks.account, jid, false)
    }
  })

  it('uploads and publicly sends an imported file to the selected room', async () => {
    rooms.set('room@example.com', { jid: 'room@example.com', name: 'Room', joined: true })
    const api = inbox()
    vi.mocked(api.file).mockResolvedValue(new File(['x'], 'test.pdf'))
    const attachment = { url: 'https://upload.example/test.pdf' }
    mocks.upload.mockResolvedValue(attachment)
    render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Room' }))
    const send = await screen.findByRole('button', { name: 'Send https://fluux.io' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('shared-link'))
    expect(mocks.send).toHaveBeenCalledWith('room@example.com', 'https://fluux.io', { attachment })
    expect(mocks.toRoom).toHaveBeenCalledWith('room@example.com')
  })

  it('preselects a valid suggestion but waits for Send and allows changing it', async () => {
    const api = inbox()
    vi.mocked(api.list).mockResolvedValue([{ id: 'suggested', text: 'link', name: null, mime: null, size: 0,
      suggestedDestination: { account: mocks.account, jid: 'friend@example.com', type: 'chat' } }])
    render(<ShareInbox api={api} />)
    await screen.findByText('Friend Name')
    expect(mocks.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('common.back'))
    await screen.findByText('Friend')
    expect(screen.queryByText('Friend Name')).not.toBeInTheDocument()
  })
  it('keeps a room suggestion pending until the room joins', async () => {
    const api = inbox()
    vi.mocked(api.list).mockResolvedValue([{ id: 'suggested', text: 'link', name: null, mime: null, size: 0,
      suggestedDestination: { account: mocks.account, jid: 'room@example.com', type: 'groupchat' } }])
    const view = render(<ShareInbox api={api} />)
    await screen.findByText('Friend')
    expect(screen.queryByRole('button', { name: 'Send link' })).not.toBeInTheDocument()
    rooms = new Map(rooms)
    rooms.set('room@example.com', { jid: 'room@example.com', name: 'Suggested Room', joined: true })
    view.rerender(<ShareInbox api={api} />)
    await screen.findByText('Suggested Room')
    expect(screen.getByText('common.back')).toBeInTheDocument()
    expect(mocks.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('common.back'))
    rooms = new Map(rooms)
    rooms.set('another@example.com', { jid: 'another@example.com', name: 'Another Room', joined: true })
    view.rerender(<ShareInbox api={api} />)
    expect(screen.queryByText('common.back')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Suggested Room' })).toBeInTheDocument()
  })
  it.each(['Friend', 'Manual Room'])('preserves a manual %s choice when the roster finishes loading', async (choice) => {
    mocks.rosterLoaded = false
    rooms.set('manual@example.com', { jid: 'manual@example.com', name: 'Manual Room', joined: true })
    const api = inbox()
    vi.mocked(api.list).mockResolvedValue([{ id: 'suggested', text: 'link', name: null, mime: null, size: 0,
      suggestedDestination: { account: mocks.account, jid: 'friend@example.com', type: 'chat' } }])
    const view = render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByText(choice))
    await screen.findByRole('button', { name: 'Send link' })
    mocks.rosterLoaded = true
    view.rerender(<ShareInbox api={api} />)
    expect(screen.queryByText('Friend Name')).not.toBeInTheDocument()
    expect(screen.getByText(choice === 'Friend' ? 'friend@example.com' : 'Manual Room')).toBeInTheDocument()
    expect(mocks.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('common.back'))
    mocks.rosterLoaded = false
    view.rerender(<ShareInbox api={api} />)
    mocks.rosterLoaded = true
    view.rerender(<ShareInbox api={api} />)
    expect(screen.queryByText('common.back')).not.toBeInTheDocument()
    expect(screen.getByText('Friend')).toBeInTheDocument()
  })
  it('ignores suggestions owned by a different account', async () => {
    const api = inbox()
    vi.mocked(api.list).mockResolvedValue([{ id: 'suggested', text: 'link', name: null, mime: null, size: 0,
      suggestedDestination: { account: 'other@example.com', jid: 'friend@example.com', type: 'chat' } }])
    render(<ShareInbox api={api} />)
    await screen.findByText('Friend')
    expect(screen.queryByText('Friend Name')).not.toBeInTheDocument()
    expect(mocks.send).not.toHaveBeenCalled()
  })
  it('opens nothing when loading fails, then opens the import on focus', async () => {
    const api = inbox()
    vi.mocked(api.list).mockRejectedValueOnce(new Error('Share storage unavailable'))
    render(<ShareInbox api={api} />)
    await waitFor(() => expect(api.list).toHaveBeenCalledOnce())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.focus(window)
    await screen.findByRole('dialog')
  })
  it('opens nothing for an empty inbox', async () => {
    const api = inbox()
    vi.mocked(api.list).mockResolvedValue([])
    render(<ShareInbox api={api} />)
    await waitFor(() => expect(api.list).toHaveBeenCalledOnce())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
  it('receives native imports on macOS without enabling them on the web', async () => {
    const api = inbox()
    const list = vi.spyOn(nativeShareInbox, 'list').mockImplementation(api.list)
    const file = vi.spyOn(nativeShareInbox, 'file').mockImplementation(api.file)
    const restoreMac = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
    const view = render(<ShareInbox />)
    try {
      await screen.findByRole('dialog')
      expect(list).toHaveBeenCalled()
      view.unmount()
      restoreMac()
      list.mockClear()
      const restoreWeb = setPlatformForTesting({ shell: 'web', os: 'macos' })
      const web = render(<ShareInbox />)
      expect(list).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      web.unmount()
      restoreWeb()
    } finally { view.unmount(); restoreMac(); list.mockRestore(); file.mockRestore() }
  })
  it.each(['common.cancel', 'Close'])('discards the import on %s without choosing a conversation', async (label) => {
    const api = inbox()
    render(<ShareInbox api={api} />)
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByText(label))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('shared-link'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.upload).not.toHaveBeenCalled()
  })
  it('sends to the chosen conversation, removes the import and opens the conversation', async () => {
    const api = inbox()
    render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByText('Friend'))
    const send = await screen.findByRole('button', { name: 'Send https://fluux.io' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('shared-link'))
    expect(mocks.send).toHaveBeenCalledWith('friend@example.com', 'https://fluux.io', { attachment: undefined })
    expect(mocks.toChat).toHaveBeenCalledWith('friend@example.com')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
  // Intent: FLM-22 on iOS — a large shared photo is prepared in place and only the copy chosen is sent.
  it('uploads the reduced copy of a large shared photo without loading its original', async () => {
    const restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    URL.createObjectURL = vi.fn(() => 'blob:reduced')
    URL.revokeObjectURL = vi.fn()
    // Image I/O readings of Fronalpstock_big.jpg, a real 10109 x 4542 photo (see photoReduction.test.ts).
    vi.mocked(sharedPhoto).mockReturnValue({ done: async () => {}, source: {
      probe: async () => ({ type: 'public.jpeg', width: 10109, height: 4542, reducible: true }),
      encode: async () => ({ width: 2560, height: 1150, size: 1_007_172 }),
      read: async () => new ArrayBuffer(1_007_172),
    } })
    try {
      const item = { id: '12345678-1234-1234-1234-123456789abc', text: '', name: 'Fronalpstock_big.jpg', mime: 'image/jpeg', size: 14_679_474 }
      const api: InboxAPI = { list: vi.fn(async () => [item]), file: vi.fn(), remove: vi.fn(async () => {}) }
      mocks.upload.mockResolvedValue({ url: 'https://upload.example/Fronalpstock_big.jpg' })
      render(<ShareInbox api={api} />)
      fireEvent.click(await screen.findByText('Friend'))
      await screen.findByText('ready Fronalpstock_big.jpg 1007172')
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(api.remove).toHaveBeenCalledWith(item.id))
      expect(mocks.upload).toHaveBeenCalledOnce()
      expect(mocks.upload.mock.calls[0][0]).toMatchObject({ name: 'Fronalpstock_big.jpg', size: 1_007_172, type: 'image/jpeg' })
      expect(api.file).not.toHaveBeenCalled()
    } finally { restore() }
  })
  it('explains unavailable OMEMO protection and retains the share for retry (FLM-1201 part 3)', async () => {
    mocks.send.mockRejectedValueOnce(new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO is not ready'))
    const api = inbox()
    render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByText('Friend'))
    const send = await screen.findByRole('button', { name: 'Send https://fluux.io' })
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    expect(await screen.findByRole('alert')).toHaveTextContent('chat.encryption.omemoNotReady')
    expect(api.remove).not.toHaveBeenCalled()
    await waitFor(() => expect(send).toBeEnabled())
    fireEvent.click(send)
    await waitFor(() => expect(api.remove).toHaveBeenCalledOnce())
  })
})
