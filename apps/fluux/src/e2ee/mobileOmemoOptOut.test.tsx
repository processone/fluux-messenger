import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { chatStore, E2EEManager, InMemoryStorageBackend, serializePayloadEnvelope, type Message } from '@fluux/sdk'
import { xml } from '@fluux/sdk/xmpp'
import { OmemoPlugin } from '@fluux/omemo-plugin'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { Chat } from '../../../../packages/fluux-sdk/src/core/modules/Chat'
import { MAM } from '../../../../packages/fluux-sdk/src/core/modules/MAM'
import type { ModuleDependencies } from '../../../../packages/fluux-sdk/src/core/modules/BaseModule'
import { createPresenceReader } from '../../../../packages/fluux-sdk/src/core/presenceReader'
import { setStorageScopeJid } from '../../../../packages/fluux-sdk/src/utils/storageScope'
import { dataToElement } from '../../../../packages/omemo-plugin/src/stanzaData'
import { createMockPluginContext } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { UnsupportedEncryptionNotice } from '@/components/conversation/UnsupportedEncryptionNotice'
import { useOmemoPlaintextConfirm } from '@/hooks/useOmemoPlaintextConfirm'
import en from '@/i18n/locales/en.json'
import { setPlatformForTesting } from '@/platform'
import { buildLocalMessageNotification } from '@/utils/localMessageNotification'
import { formatLocalizedPreview } from '@/utils/messagePreviewText'
import { configureAccountEncryption } from './registerPlugins'
import { prepareAccountEncryption } from './sealedAccountIdentity'

vi.unmock('@fluux/sdk')
const native = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => native)

// FLM-1950 review: the notice and notification must explain opt-out, not lack
// of support, and a plaintext reply still needs consent.
it.each(['android', 'ios'] as const)('explains unreadable OMEMO and asks before replying on an opted-out %s phone', async (os) => {
  const owner = `${os}.reader@example.test`
  const peer = 'sam@example.test'
  const restore = setPlatformForTesting({ shell: 'mobile', os })
  setStorageScopeJid(owner)
  native.invoke.mockImplementation(async (command: string) => {
    if (command === 'e2ee_store_account_key') return owner
    if (command === 'e2ee_omemo_opt_in') return false
    throw new Error(`Unexpected native command: ${command}`)
  })
  const sender = createMockPluginContext(peer)
  const recipient = createMockPluginContext(owner, sender.net)
  const phone = new E2EEManager({ account: { jid: owner }, xmpp: recipient.ctx.xmpp,
    storage: new InMemoryStorageBackend(), expectedPlugins: ['openpgp', 'omemo:2'] })
  const sam = new OmemoPlugin()
  const otherDevice = new OmemoPlugin()
  try {
    await prepareAccountEncryption(owner)
    configureAccountEncryption(phone)
    await otherDevice.init(recipient.ctx)
    await otherDevice.ensureIdentity()
    await sam.init(sender.ctx)
    await sam.ensureIdentity()
    const handle = await sam.openConversation({ kind: 'direct', peer: owner })
    const plaintext = new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, 'Meet at the library after lunch.')]))
    const encrypted = await sam.encrypt(handle, plaintext)
    const stanza = xml('message', { type: 'chat', id: 'library-plans', from: `${peer}/laptop`, to: `${owner}/phone` },
      dataToElement(encrypted.stanzaElement),
      xml('encryption', { xmlns: 'urn:xmpp:eme:0', namespace: 'urn:xmpp:omemo:2', name: 'OMEMO' }),
      xml('body', {}, encrypted.fallbackBody ?? ''))
    const conversation = { id: peer, name: 'Sam', type: 'chat' as const, unreadCount: 1 }
    let received: Message | undefined
    const deps: ModuleDependencies = {
      stores: null, presence: createPresenceReader(), getCurrentJid: () => `${owner}/phone`, getXmpp: () => null,
      getE2EEManager: () => phone as unknown as NonNullable<ReturnType<NonNullable<ModuleDependencies['getE2EEManager']>>>,
      sendStanza: async () => {}, sendIQ: async () => xml('iq', {}), emit: () => {},
      emitSDK: (event, payload) => {
        if (event === 'chat:message') received = (payload as { message: Message }).message
      },
    }
    new Chat(deps, new MAM(deps)).handle(stanza)
    expect(received).toBeDefined()
    const message = received!
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    const notification = buildLocalMessageNotification({ kind: 'chat', entity: conversation, message }, i18n.t.bind(i18n), 'en', false)
    const notice = 'OMEMO was off · Encrypted message'
    expect(notification).toMatchObject({ title: 'Sam', body: notice, messageId: 'library-plans' })
    expect(message.body).toBe('[This message is OMEMO-encrypted.]')
    expect(message.encryptedPayload).toBeUndefined()

    chatStore.setState({ conversations: new Map([[peer, conversation]]), messages: new Map([[peer, [message]]]), activeConversationId: peer })
    const sent: string[] = []
    function Reply() {
      const { confirm, dialog } = useOmemoPlaintextConfirm(peer, { e2ee: phone })
      return <><button type="button" onClick={async () => { if (await confirm()) sent.push('See you there.') }}>Reply</button>{dialog}</>
    }
    render(<I18nextProvider i18n={i18n}>
      {message.unsupportedEncryption && <UnsupportedEncryptionNotice info={message.unsupportedEncryption} messageType={message.type} />}
      <Reply />
    </I18nextProvider>)
    fireEvent.mouseEnter(screen.getByText(notice))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('OMEMO was off when this message arrived. This device can’t read it.')
    fireEvent.mouseLeave(screen.getByText(notice))
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
    expect(await screen.findByText('Send without encryption?')).toBeVisible()
    expect(sent).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText('Send without encryption?')).not.toBeInTheDocument())
    expect(sent).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send unencrypted' }))
    await waitFor(() => expect(sent).toEqual(['See you there.']))
  } finally {
    chatStore.getState().reset()
    await Promise.all([sam.shutdown(), otherDevice.shutdown(), phone.shutdown()])
    native.invoke.mockReset()
    setStorageScopeJid(null)
    restore()
  }
})

// FLM-1950 review: mobile OMEMO support is limited to one-to-one chats.
it('reports room OMEMO as unsupported even on a phone that supports one-to-one OMEMO', async () => {
  const restore = setPlatformForTesting({ shell: 'mobile', os: 'android' })
  try {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    const roomMessage = {
      type: 'groupchat',
      body: '[This message is OMEMO-encrypted.]',
      unsupportedEncryption: { namespace: 'urn:xmpp:omemo:2', name: 'OMEMO 2' },
    } as const
    expect(formatLocalizedPreview(roomMessage, i18n.t.bind(i18n))).toBe('Encrypted message: OMEMO 2 not supported')
  } finally {
    restore()
  }
})
