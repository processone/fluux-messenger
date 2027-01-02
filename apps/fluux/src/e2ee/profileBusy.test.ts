// Two Fluux processes on one profile used to share the sealed store, so the later one
// could write back an older trust row and undo a refusal or a verified mark. The native
// store now admits only the process holding the profile lock; the other one gets
// e2ee-profile-busy from every store call.
import { afterEach, expect, it, vi } from 'vitest'
import { createPluginStorage, E2EEManager, InMemoryStorageBackend, serializePayloadEnvelope, type StorageBackend } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { xml } from '@xmpp/client'
import { setPlatformForTesting } from '@/platform'
import { saveOmemoEnabled, useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { OmemoPlugin } from '../../../../packages/omemo-plugin/src/OmemoPlugin'
import { createMockPluginContext, withoutOmemo2 } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { setStorageScopeJid } from '../../../../packages/fluux-sdk/src/utils/storageScope'
import { Chat } from '../../../../packages/fluux-sdk/src/core/modules/Chat'
import { MAM } from '../../../../packages/fluux-sdk/src/core/modules/MAM'
import type { ModuleDependencies } from '../../../../packages/fluux-sdk/src/core/modules/BaseModule'
import { createMockRoom, createMockStores } from '../../../../packages/fluux-sdk/src/core/test-utils'
import { OMEMO_ID, registerOmemo } from './registerOmemo'
import { configureAccountEncryption, registerE2EEPlugins } from './registerPlugins'
import { prepareAccountEncryption } from './sealedAccountIdentity'

vi.unmock('@fluux/sdk')
const native = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => native)

type Process = 'first' | 'second'
type Args = { account: string; namespace: string; key: string; valueB64: string; prefix: string }

afterEach(() => {
  useEncryptionSettingsStore.getState().setOmemoRegistration(false)
  useEncryptionSettingsStore.setState({ omemoEnabled: false, openpgpEnabled: false, registrationError: null })
  setStorageScopeJid(null)
  localStorage.clear()
  native.invoke.mockReset()
})

it.each([
  ['legacy', 'direct', 'untrusted'], ['omemo2', 'direct', 'untrusted'], ['legacy', 'room', 'untrusted'], ['omemo2', 'room', 'untrusted'],
  ['legacy', 'direct', 'verified'], ['omemo2', 'direct', 'verified'],
] as const)('a second process keeps the %s %s %s decision, stays unregistered and refuses plaintext', async (version, kind, decision) => {
  const me = `${version}${kind}${decision}@example.org`
  const peer = 'bob@example.org'
  const roomJid = 'team@conference.example.org'
  const row = 'e2ee/omemo:2\0device-trust/2/' + peer
  // One sealed store for the profile. Only the lock holder reaches it, as in the native command gate.
  const records = new Map<string, string>()
  const holder: Process = 'first'
  const denied: string[] = []
  const store = async (process: Process, command: string, args: Args) => {
    if (command === 'e2ee_store_account_key') return args.account
    if (command === 'e2ee_omemo_availability') return 'available'
    if (process !== holder) {
      denied.push(command)
      throw 'e2ee-profile-busy: Fluux is already open on this profile'
    }
    switch (command) {
      case 'e2ee_store_get': return records.get(args.key) ?? null
      case 'e2ee_store_put': records.set(args.key, args.valueB64); return undefined
      case 'e2ee_store_delete': records.delete(args.key); return undefined
      case 'e2ee_store_list': return [...records.keys()].filter((key) => key.startsWith(args.prefix))
      default: throw new Error(`Unexpected native command: ${command}`)
    }
  }
  // The app's own adapter, TauriKeychainStorageBackend, runs in the second process.
  native.invoke.mockImplementation((command: string, args: Args) => store('second', command, args))
  const first: StorageBackend = {
    get: async (key) => {
      const value = await store('first', 'e2ee_store_get', { key } as Args) as string | null
      return value === null ? null : Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
    },
    put: async (key, value) => { await store('first', 'e2ee_store_put', { key, valueB64: btoa(String.fromCharCode(...value)) } as Args) },
    delete: async (key) => { await store('first', 'e2ee_store_delete', { key } as Args) },
    list: (prefix) => store('first', 'e2ee_store_list', { prefix } as Args) as Promise<string[]>,
  }

  const { net } = createMockPluginContext(me)
  const context = (jid: string) => {
    const { ctx } = createMockPluginContext(jid, net)
    if (version === 'legacy') withoutOmemo2(ctx)
    return ctx
  }
  const plugins: OmemoPlugin[] = []
  const start = async (jid: string, storage = context(jid).storage) => {
    const plugin = new OmemoPlugin()
    plugins.push(plugin)
    await plugin.init({ ...context(jid), storage })
    await plugin.ensureIdentity()
    return plugin
  }
  const encrypt = async (p: OmemoPlugin) => {
    try {
      if (kind === 'room') {
        const ready = await p.prepareOmemoRoomText({
          status: 'ready', roomJid, account: me,
          jids: [me, peer], isCurrent: () => true,
        }, 'fixture')
        return ready.isCurrent() && !!ready.payload.stanzaElement
      }
      const handle = await p.openConversation({ kind: 'direct', peer })
      return !!await p.encrypt(handle, new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, 'fixture')])))
    } catch { return false }
  }

  const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  const secondCtx = context(me)
  const manager = new E2EEManager({ storage: new InMemoryStorageBackend(), xmpp: secondCtx.xmpp, account: secondCtx.account, roomOmemo: true })
  const client = { e2ee: manager, subscribe: () => () => {}, getJid: () => `${me}/Fluux`,
    setE2EEStorageBackend: manager.setStorage.bind(manager) } as unknown as XMPPClient
  try {
    await start(peer)
    const owner = await start(me, createPluginStorage(first, 'e2ee/omemo:2'))
    const [id] = await owner.listPeerIdentities(peer)
    expect(id.version).toBe(version)
    await owner.setIdentityTrust(peer, id.id, decision)
    const decided = records.get(row)
    expect(decided).toBeDefined()

    setStorageScopeJid(me)
    await prepareAccountEncryption(me)
    await saveOmemoEnabled(me, true, () => {})
    configureAccountEncryption(manager)
    await registerOmemo(client)
    expect(useEncryptionSettingsStore.getState().omemoRegistrationError?.code).toBe('e2ee-profile-busy')
    expect(manager.getPlugin(OMEMO_ID)).toBeNull()
    expect(denied.length).toBeGreaterThan(0)
    await expect(manager.assertPlaintextPermitted({ kind: 'direct', peer })).rejects.toMatchObject({ code: 'omemo-not-ready' })
    if (kind === 'room') {
      // The SDK's own protected-room send, as the room composer calls it.
      const stores = createMockStores()
      stores.room.getRoom.mockReturnValue(createMockRoom(roomJid, { joined: true }))
      const sendStanza = vi.fn()
      const deps = {
        stores, getCurrentJid: () => me, getXmpp: () => ({}), emitSDK: vi.fn(), sendStanza,
        getE2EEManager: () => manager, requiresRoomOmemo: (jid: string) => jid === roomJid,
        resolveOmemoRecipients: async () => ({ status: 'ready', roomJid, account: me, jids: [me, peer], isCurrent: () => true }),
      } as unknown as ModuleDependencies
      await expect(new Chat(deps, new MAM(deps)).sendMessage(roomJid, 'fixture'))
        .rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
      expect(sendStanza).not.toHaveBeenCalled()
    }

    expect(records.get(row)).toBe(decided)
    if (decision === 'untrusted') expect(await encrypt(owner)).toBe(false)
  } finally {
    await Promise.allSettled(plugins.map(p => p.shutdown()))
    restore()
  }
}, 30000)

it('a second process with only OpenPGP on stays unregistered and writes no stanza', async () => {
  const me = 'pgp-only@example.org'
  const peer = 'bob@example.org'
  native.invoke.mockImplementation(async (command: string, args: Args) => {
    if (command === 'e2ee_store_account_key') return args.account
    throw 'e2ee-profile-busy: Fluux is already open on this profile'
  })
  const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  const { ctx } = createMockPluginContext(me)
  const manager = new E2EEManager({ storage: new InMemoryStorageBackend(), xmpp: ctx.xmpp, account: ctx.account })
  const client = { e2ee: manager, subscribe: () => () => {}, getJid: () => `${me}/Fluux`,
    setE2EEStorageBackend: manager.setStorage.bind(manager) } as unknown as XMPPClient
  try {
    setStorageScopeJid(me)
    useEncryptionSettingsStore.getState().setOpenpgpEnabled(true)
    configureAccountEncryption(manager)
    await registerE2EEPlugins(client)
    expect(useEncryptionSettingsStore.getState().registrationError?.code).toBe('e2ee-profile-busy')
    expect(manager.getPlugin('openpgp')).toBeNull()

    const sendStanza = vi.fn()
    const deps = {
      stores: createMockStores(), getCurrentJid: () => me, getXmpp: () => ({}), emitSDK: vi.fn(), sendStanza,
      getE2EEManager: () => manager,
    } as unknown as ModuleDependencies
    await expect(new Chat(deps, new MAM(deps)).sendMessage(peer, 'fixture'))
      .rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(sendStanza).not.toHaveBeenCalled()
  } finally {
    await manager.shutdown?.().catch(() => {})
    restore()
  }
})
