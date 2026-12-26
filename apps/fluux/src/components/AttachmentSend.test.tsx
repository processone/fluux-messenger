import { useRef, useState } from 'react'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { E2EEManager, InMemoryStorageBackend } from '@fluux/sdk'
import { OmemoPlugin } from '@fluux/omemo-plugin'
import { setStorageScopeJid } from '../../../../packages/fluux-sdk/src/utils/storageScope'
import { deviceListToXml, publishDeviceList } from '../../../../packages/omemo-plugin/src/pep'
import { createMockPluginContext, seedPeer, type MockNetwork } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { devicesNode } from '../../../../packages/omemo-plugin/src/namespaces'
import { elementToData } from '../../../../packages/omemo-plugin/src/stanzaData'
import { setPlatformForTesting } from '@/platform'
import { useFileUpload } from '@/hooks/useFileUpload'
import en from '@/i18n/locales/en.json'
import { MessageInput } from './ChatView'
import { ShareInbox } from './ShareInbox'

const alice = 'alice@example.org'
const bob = 'bob@example.org'
const meeting = 'Agenda for Friday'
const bytes = new TextEncoder().encode(meeting)
const agenda = () => Object.assign(new File([bytes], 'agenda.txt', { type: 'text/plain' }), { arrayBuffer: async () => bytes.buffer })
const encrypted = { kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO', trust: 'tofu' } as const
const mock = vi.hoisted(() => ({ slot: vi.fn(), send: vi.fn(), invoke: vi.fn(), listen: vi.fn() }))
const client: { server: { requestUploadSlot: typeof mock.slot }; e2ee: E2EEManager | null } = { server: { requestUploadSlot: mock.slot }, e2ee: null }
const managers: E2EEManager[] = []
let restorePlatform: () => void

vi.mock('@fluux/sdk', async original => ({
  ...await original<typeof import('@fluux/sdk')>(),
  useXMPP: () => ({ client }),
  useChatActions: () => ({ sendMessage: mock.send }),
  useXMPPContext: () => ({ client }),
  useConnectionStatus: () => ({ jid: alice, isConnected: true }),
}))
vi.mock('@fluux/sdk/react', async original => ({
  ...await original<typeof import('@fluux/sdk/react')>(),
  useConnectionStore: (select: (state: { httpUploadService: { jid: string } }) => unknown) =>
    select({ httpUploadService: { jid: 'upload.example.org' } }),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: mock.listen }))
vi.mock('@/hooks/useNavigateToTarget', () => ({ useNavigateToTarget: () => ({}) }))
vi.mock('@/hooks/useConversationEncryptionState', async original => ({
  ...await original<typeof import('@/hooks/useConversationEncryptionState')>(),
  useConversationEncryptionState: () => encrypted,
}))
vi.mock('./ContactSelector', () => ({
  ContactSelector: ({ onPick }: { onPick: (jid: string) => void }) => <>
    <button type="button" onClick={() => onPick(bob)}>Bob</button>
    <button type="button" onClick={() => onPick('carol@example.org')}>Carol</button>
  </>,
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string) => key === 'chat.encryption.omemoNoTrustedDevices' ? en.chat.encryption.omemoNoTrustedDevices : key,
  i18n: { resolvedLanguage: 'en' },
}) }))

async function device(jid: string, network?: MockNetwork) {
  const { ctx, net } = createMockPluginContext(jid, network)
  const storage = new InMemoryStorageBackend()
  const manager = new E2EEManager({ xmpp: ctx.xmpp, account: ctx.account, storage })
  managers.push(manager)
  const plugin = new OmemoPlugin()
  await manager.register(plugin)
  const identity = await plugin.ensureIdentity()
  return { plugin, manager, storage, net, xmpp: ctx.xmpp, id: Number(identity?.devices?.[0]?.deviceId) }
}

async function routes(scenario: 'legacy-only' | 'mixed' | 'modern') {
  const sender = await device(alice)
  const recipient = await device(bob, sender.net)
  if (scenario === 'mixed') await device(bob, sender.net)
  if (scenario !== 'modern') await publishDeviceList(recipient.xmpp, scenario === 'mixed' ? [recipient.id] : [])
  client.e2ee = sender.manager
  return { sender, recipient }
}

const noAction = () => {}
const noMutation = async () => {}
function DirectComposer() {
  const upload = useFileUpload(bob)
  const [file, stage] = useState<File | null>(agenda)
  const composer = useRef(null)
  const draft = useRef(meeting)
  return <MessageInput composerRef={composer} conversationId={bob} conversationName="Bob" type="chat"
    replyingTo={null} onCancelReply={noAction} editingMessage={null} onCancelEdit={noAction} sendMessage={mock.send}
    encryptionClient={client} sendCorrection={noMutation} retractMessage={noMutation} sendChatState={noMutation}
    isArchived={() => false} unarchiveConversation={noAction} setDraft={(_, text) => { draft.current = text }}
    getDraft={() => draft.current} clearDraft={() => { draft.current = '' }} clearFirstNewMessageId={noAction}
    contactsByJid={new Map()} sendEasterEgg={noMutation} isConnected encryptionState={encrypted}
    uploadState={{ ...upload }} isUploadSupported={upload.isSupported} uploadFile={upload.uploadFile}
    pendingAttachment={file ? { file } : null} onRemovePendingAttachment={() => stage(null)} />
}

beforeEach(() => {
  restorePlatform = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  setStorageScopeJid(alice)
  mock.slot.mockReset().mockResolvedValue({ putUrl: 'https://upload.example.org/put/1', getUrl: 'https://upload.example.org/get/1', headers: {} })
  mock.send.mockReset().mockResolvedValue('message-1')
  mock.invoke.mockReset().mockResolvedValue({ key: btoa('k'.repeat(32)), iv: btoa('i'.repeat(12)) })
  mock.listen.mockReset().mockResolvedValue(noAction)
})
afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.shutdown()))
  client.e2ee = null
  setStorageScopeJid(null)
  restorePlatform()
})

async function expectKeptWithoutUpload() {
  expect(await screen.findAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert')).toHaveTextContent(en.chat.encryption.omemoNoTrustedDevices)
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'chat.messageTo' })).toHaveValue(meeting))
  expect(screen.getByText('agenda.txt')).toBeVisible()
  expect(mock.slot).not.toHaveBeenCalled()
  expect(mock.invoke).not.toHaveBeenCalled()
  expect(mock.send).not.toHaveBeenCalled()
}

async function untrustedRecipient() {
  const { sender } = await routes('modern')
  const [identity] = await sender.plugin.listPeerIdentities(bob)
  await sender.plugin.setIdentityTrust(bob, identity.id, 'untrusted')
}

describe('Encrypted attachment delivery', () => {
  it.each(['legacy-only', 'mixed'] as const)('uploads once and sends the file and caption for %s contact routes', async scenario => {
    await routes(scenario)
    render(<DirectComposer />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.send' }))
    await waitFor(() => expect(mock.send).toHaveBeenCalledExactlyOnceWith(bob, meeting, expect.objectContaining({
      attachment: expect.objectContaining({ name: 'agenda.txt' }),
    })))
    expect(mock.slot).toHaveBeenCalledOnce()
    expect(mock.invoke).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the file and caption when the contact has no trusted device', async () => {
    await untrustedRecipient()
    render(<DirectComposer />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.send' }))
    await expectKeptWithoutUpload()
    fireEvent.click(screen.getByRole('button', { name: 'chat.removeAttachment' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'chat.send' }))
    await waitFor(() => expect(mock.send).toHaveBeenCalledExactlyOnceWith(bob, meeting, { attachment: undefined, replyTo: undefined }))
    expect(mock.slot).not.toHaveBeenCalled()
  })

  it('keeps the import and shows one explanation only for the recipient who cannot receive it', async () => {
    await untrustedRecipient()
    const item = { id: 'agenda', name: 'agenda.txt', text: meeting, mime: 'text/plain', size: bytes.length }
    const api = { list: async () => [item], file: async () => agenda(), remove: vi.fn() }
    render(<ShareInbox api={api} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Bob' }))
    fireEvent.click(await screen.findByRole('button', { name: 'chat.send' }))
    await expectKeptWithoutUpload()
    expect(api.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Carol' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'chat.messageTo' })).toHaveValue(meeting)
    expect(screen.getByText('agenda.txt')).toBeVisible()
  })

  it.each(['new stream', 'PEP list change', 'device-list refresh without a notification'] as const)('does not start the PUT after a %s invalidates the slot decision', async change => {
    const { sender, recipient } = await routes('modern')
    let release!: () => void
    const holdTrustWrite = new Promise<void>(resolve => { release = resolve })
    const put = sender.storage.put.bind(sender.storage)
    let writingChangedList = false
    const write = vi.spyOn(sender.storage, 'put').mockImplementation(async (key, value) => {
      if (writingChangedList && key.endsWith(`/2/${bob}`)) await holdTrustWrite
      await put(key, value)
    })
    mock.slot.mockImplementationOnce(async () => {
      if (change === 'new stream') sender.manager.notifyReconnected({ resumed: false })
      else if (change === 'PEP list change') {
        writingChangedList = true
        await publishDeviceList(recipient.xmpp, [])
      } else {
        seedPeer(sender.net, bob, devicesNode(), elementToData(deviceListToXml([])))
        await sender.manager.listPeerIdentities(bob)
      }
      return { putUrl: 'https://upload.example.org/put/1', getUrl: 'https://upload.example.org/get/1', headers: {} }
    })
    try {
      const { result } = renderHook(() => useFileUpload(bob))
      await act(async () => {
        expect(await result.current.uploadFile(agenda(), { directRecipient: bob, encrypt: true })).toBeNull()
      })
      expect(result.current.error).toBe(change === 'device-list refresh without a notification'
        ? 'chat.encryption.omemoDeviceListChanged'
        : 'contacts.encryption.unavailableNowTitle')
      expect(mock.slot).toHaveBeenCalledOnce()
      expect(mock.invoke).not.toHaveBeenCalled()
      if (change === 'device-list refresh without a notification') {
        seedPeer(sender.net, bob, devicesNode(), elementToData(deviceListToXml([recipient.id])))
        await act(async () => {
          expect(await result.current.uploadFile(agenda(), { directRecipient: bob, encrypt: true })).toMatchObject({ name: 'agenda.txt' })
        })
        expect(mock.slot).toHaveBeenCalledTimes(2)
        expect(mock.invoke).toHaveBeenCalledOnce()
      }
    } finally {
      release()
      write.mockRestore()
    }
  })
})
