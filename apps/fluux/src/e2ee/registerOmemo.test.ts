import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildScopedStorageKey, connectionStore, E2EEManager, InMemoryStorageBackend } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { NS_BUNDLES, type OmemoPlugin } from '@fluux/omemo-plugin'
import { setPlatformForTesting } from '@/platform'
import { renderHook, waitFor } from '@testing-library/react'
import { useE2EEPluginRegistration } from '@/hooks/useE2EEPluginRegistration'
import { saveOmemoEnabled, useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { createMockPluginContext } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { DummyPlaintextPlugin } from '../../../../packages/fluux-sdk/src/core/e2ee/DummyPlaintextPlugin'
import { configureAccountEncryption } from './registerPlugins'
import { setStorageScopeJid } from '../../../../packages/fluux-sdk/src/utils/storageScope'
import { prepareAccountEncryption } from './sealedAccountIdentity'
import { assertPlaintextWithoutE2EE } from './encryptionSendPolicy'
import { eraseOmemoForLogout, endOmemoSleep, OMEMO_ID, pauseOmemoForSleep, registerOmemo, resumeOmemoMaintenance, turnOffOmemo } from './registerOmemo'

vi.unmock('@fluux/sdk')

const native = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => native)

const account = 'camille@example.org'
function setup(host: Parameters<typeof setPlatformForTesting>[0], availability = 'available', owner = account) {
  const restore = setPlatformForTesting(host)
  const { ctx } = createMockPluginContext(owner)
  const manager = new E2EEManager({ storage: new InMemoryStorageBackend(), xmpp: ctx.xmpp, account: ctx.account })
  const records = new Map<string, string>()
  let mobileOptIn = false
  native.invoke.mockImplementation(async (command: string, args: { account: string; namespace: string; key: string; valueB64: string; prefix: string; enabled: boolean }) => {
    if (command === 'e2ee_omemo_availability') return availability
    if (command === 'e2ee_store_account_key') return args.account
    if (command === 'e2ee_omemo_opt_in') return mobileOptIn
    if (command === 'e2ee_omemo_set_opt_in') {
      if (args.account !== owner) throw new Error('Wrong sealed store scope')
      mobileOptIn = args.enabled
      return undefined
    }
    if (command === 'e2ee_store_erase_account' && args.account === owner) return records.clear()
    if (args.account !== owner || args.namespace !== 'omemo') throw new Error('Wrong sealed store scope')
    switch (command) {
      case 'e2ee_store_get': return records.get(args.key) ?? null
      case 'e2ee_store_put': records.set(args.key, args.valueB64); return undefined
      case 'e2ee_store_delete': records.delete(args.key); return undefined
      case 'e2ee_store_list': return [...records.keys()].filter((key) => key.startsWith(args.prefix))
      default: throw new Error(`Unexpected native command: ${command}`)
    }
  })
  const events = new EventTarget()
  const view = { e2ee: manager, subscribe: (name: string, handler: (args: unknown) => void) => {
    const listen = (event: Event) => handler((event as CustomEvent).detail)
    events.addEventListener(name, listen)
    return () => events.removeEventListener(name, listen)
  }, getJid: () => `${owner}/Fluux`, setE2EEStorageBackend: manager.setStorage.bind(manager) }
  useEncryptionSettingsStore.setState({ omemoEnabled: true })
  return { client: view as unknown as XMPPClient, manager, ctx, records, restore,
    emit: (name: string, detail: unknown) => events.dispatchEvent(new CustomEvent(name, { detail })) }
}

afterEach(() => {
  const settings = useEncryptionSettingsStore.getState()
  settings.setOmemoRegistration(false)
  useEncryptionSettingsStore.setState({ omemoEnabled: false })
  native.invoke.mockReset()
})

describe('Desktop OMEMO opt-in (FLM-1201 part 3)', () => {
  it.each([undefined, 'false', 'true'])('gates only legacy rotation storage with flag %s', async flag => {
    vi.stubEnv('VITE_OMEMO_LEGACY_ROTATION', flag)
    const { client, manager, records, restore } = setup({ shell: 'desktop', os: 'macos' })
    try {
      setStorageScopeJid(account)
      await prepareAccountEncryption(account)
      await registerOmemo(client)
      expect(records.has('e2ee/omemo:2\0omemo2/signed-prekeys')).toBe(true)
      expect(records.has('e2ee/omemo:2\0legacy/signed-prekeys')).toBe(flag === 'true')
      expect(records.has('e2ee/omemo:2\0spk/4294967297')).toBe(flag !== 'true')
    } finally {
      vi.unstubAllEnvs()
      await manager.unregister(OMEMO_ID)
      setStorageScopeJid(null)
      restore()
    }
  })

  it('withdraws this device before erasing the sealed account at logout', async () => {
    const { client, manager, ctx, records, restore } = setup({ shell: 'desktop', os: 'macos' })
    try {
      setStorageScopeJid(account)
      await prepareAccountEncryption(account)
      await registerOmemo(client)
      await expect(eraseOmemoForLogout(client, 'other@example.org', () => true)).rejects.toThrow()
      await expect(eraseOmemoForLogout(client, account, () => false)).rejects.toThrow()
      expect(await ctx.xmpp.queryPEP(account, NS_BUNDLES)).toHaveLength(1)
      const retract = vi.spyOn(ctx.xmpp, 'retractPEP').mockRejectedValueOnce(new Error('offline'))
      await expect(eraseOmemoForLogout(client, account, () => true)).rejects.toThrow()
      expect(records.has('e2ee/omemo:2\0identity')).toBe(true)
      expect(manager.getPlugin(OMEMO_ID)).not.toBeNull()
      retract.mockRestore()
      await eraseOmemoForLogout(client, account, () => true)
      expect(await ctx.xmpp.queryPEP(account, NS_BUNDLES)).toEqual([])
      expect(records.size).toBe(0)
      expect(native.invoke).toHaveBeenCalledWith('e2ee_store_erase_account', { account, confirmed: true })
      expect(manager.getPlugin(OMEMO_ID)).toBeNull()
    } finally { setStorageScopeJid(null); restore() }
  })

  it('uses the account’s sealed adapter and leaves the other registered method alone when withdrawn', async () => {
    const { client, manager, ctx, records, restore } = setup({ shell: 'desktop', os: 'macos' })
    const other = new DummyPlaintextPlugin()
    try {
      setStorageScopeJid(account)
      await prepareAccountEncryption(account)
      await manager.register(other)
      await Promise.all([registerOmemo(client), registerOmemo(client)])
      const firstBundle = await ctx.xmpp.queryPEP(account, NS_BUNDLES)
      expect(firstBundle).toHaveLength(1)
      expect(records.has('e2ee/omemo:2\0identity')).toBe(true)
      expect(manager.getPlugin(OMEMO_ID)?.descriptor.displayName).toBe('OMEMO')
      await turnOffOmemo(client)
      expect(await ctx.xmpp.queryPEP(account, NS_BUNDLES)).toEqual([])
      expect(records.has('e2ee/omemo:2\0identity')).toBe(true)
      expect(manager.getPlugin(OMEMO_ID)).toBeNull()
      expect(manager.getPlugin(other.descriptor.id)).toBe(other)
    } finally { setStorageScopeJid(null); restore() }
  })

  it.each([
    [{ shell: 'web' as const, os: 'macos' as const }, 'available', null],
    [{ shell: 'mobile' as const, os: 'other' as const }, 'available', null],
    [{ shell: 'desktop' as const, os: 'linux' as const }, 'flatpak-btrfs', 'flatpak-btrfs'],
    [{ shell: 'desktop' as const, os: 'linux' as const }, 'flatpak-filesystem-unknown', 'flatpak-filesystem-unknown'],
  ])('does not open a sealed store or publish an unavailable device: %j %s', async (host, availability, error) => {
    const { client, manager, ctx, records, restore } = setup(host, availability)
    try {
      await registerOmemo(client)
      expect(manager.getPlugin(OMEMO_ID)).toBeNull()
      expect(records.size).toBe(0)
      expect(await ctx.xmpp.queryPEP(account, NS_BUNDLES)).toEqual([])
      expect(useEncryptionSettingsStore.getState().omemoRegistrationError?.code ?? null).toBe(error)
    } finally { restore() }
  })
})

// FLM-1950: both phone apps persist opt-in before publishing an account device.
it.each(['android', 'ios'] as const)('publishes and withdraws the opted-in device on %s', async (os) => {
  const owner = `${os}@example.org`
  const { client, manager, ctx, records, restore } = setup({ shell: 'mobile', os }, 'available', owner)
  const peer = { kind: 'direct' as const, peer: 'alice@example.org' }
  setStorageScopeJid(owner)
  try {
    await prepareAccountEncryption(owner)
    configureAccountEncryption(manager)
    await registerOmemo(client)
    expect(await ctx.xmpp.queryPEP(owner, NS_BUNDLES)).toHaveLength(0)
    await saveOmemoEnabled(owner, true, () => {})
    await expect(manager.assertPlaintextPermitted(peer)).rejects.toMatchObject({ code: 'omemo-not-ready' })

    await Promise.all([registerOmemo(client), registerOmemo(client)])
    expect(await ctx.xmpp.queryPEP(owner, NS_BUNDLES)).toHaveLength(1)
    expect(records.has('e2ee/omemo:2\0identity')).toBe(true)
    expect(useEncryptionSettingsStore.getState().omemoRegistered).toBe(true)

    await turnOffOmemo(client)
    expect(await ctx.xmpp.queryPEP(owner, NS_BUNDLES)).toHaveLength(0)
    expect(records.has('e2ee/omemo:2\0identity')).toBe(true)
    await expect(manager.assertPlaintextPermitted(peer)).resolves.toBeUndefined()
  } finally {
    await manager.unregister(OMEMO_ID)
    setStorageScopeJid(null)
    restore()
  }
})

// FLM-1950: a lost response to an opt-in write is not permission to send plaintext.
it('re-reads the durable opt-in after an uncertain mobile write', async () => {
  const owner = 'camille.phone@example.org'
  const { manager, restore } = setup({ shell: 'mobile', os: 'android' }, 'available', owner)
  const peer = { kind: 'direct' as const, peer: 'robin@example.org' }
  const invoke = native.invoke.getMockImplementation()!
  setStorageScopeJid(owner)
  try {
    await prepareAccountEncryption(owner)
    configureAccountEncryption(manager)
    native.invoke.mockImplementation(async (command, args) => {
      const answer = await invoke(command, args)
      if (command === 'e2ee_omemo_set_opt_in') throw new Error('IPC response lost')
      return answer
    })
    await expect(saveOmemoEnabled(owner, true, () => {})).rejects.toThrow('IPC response lost')
    expect(() => assertPlaintextWithoutE2EE(owner, peer.peer)).toThrow(expect.objectContaining({ code: 'omemo-not-ready' }))
    await expect(manager.assertPlaintextPermitted(peer)).rejects.toMatchObject({ code: 'omemo-not-ready' })
  } finally {
    setStorageScopeJid(null)
    restore()
  }
})

it('checks an overdue signed prekey at ready reconnect with the same registered manager (FLM-2002)', async () => {
  const { client, manager, ctx, restore, emit } = setup({ shell: 'desktop', os: 'macos' })
  const connectionStatus = connectionStore.getState().status
  let now = Date.UTC(2026, 9, 1, 12)
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  const preference = buildScopedStorageKey('fluux-e2ee-omemo-enabled', account)
  setStorageScopeJid(account)
  try {
    await prepareAccountEncryption(account)
    useEncryptionSettingsStore.getState().setOmemoEnabled(true)
    connectionStore.getState().setStatus('online')
    await registerOmemo(client)
    const plugin = manager.getPlugin(OMEMO_ID)
    const [original] = await ctx.xmpp.queryPEP(account, NS_BUNDLES)
    const hook = renderHook(() => useE2EEPluginRegistration(client, async () => {}))
    try {
      connectionStore.getState().setStatus('reconnecting')
      emit('connection:status', { status: 'reconnecting' })
      now += 28 * 24 * 60 * 60 * 1000
      expect(await ctx.xmpp.queryPEP(account, NS_BUNDLES)).toEqual([original])
      connectionStore.getState().setStatus('online')
      emit('connection:status', { status: 'online' })
      await waitFor(async () => {
        const [replacement] = await ctx.xmpp.queryPEP(account, NS_BUNDLES)
        expect(replacement.id).toBe(original.id)
        const signedId = (bundle: typeof original) => {
          const spk = bundle.payload.children.find((child) => typeof child !== 'string' && child.name === 'spk')
          return typeof spk === 'object' ? spk.attrs.id : undefined
        }
        expect(Number(signedId(replacement))).toBeGreaterThan(Number(signedId(original)))
      })
      expect(manager.getPlugin(OMEMO_ID)).toBe(plugin)
      expect(useEncryptionSettingsStore.getState().omemoRegistered).toBe(true)
    } finally { hook.unmount() }
  } finally {
    await manager.unregister(OMEMO_ID)
    clock.mockRestore()
    connectionStore.getState().setStatus(connectionStatus)
    localStorage.removeItem(preference)
    setStorageScopeJid(null)
    restore()
  }
})

it.each(['reconnect', 'wake'])('replays a ready %s after the prior registration write drains (FLM-2002)', async (ready) => {
  const { client, manager, ctx, restore, emit } = setup({ shell: 'desktop', os: 'macos' })
  const connectionStatus = connectionStore.getState().status
  const preference = buildScopedStorageKey('fluux-e2ee-omemo-enabled', account)
  const publish = ctx.xmpp.publishPEP.bind(ctx.xmpp)
  let release = () => {}
  let received = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  const firstWrite = new Promise<void>((resolve) => { received = resolve })
  let attempts = 0
  ctx.xmpp.publishPEP = async (...args) => {
    await publish(...args)
    if (args[0] === NS_BUNDLES && ++attempts === 1) {
      received()
      await held
    }
  }
  setStorageScopeJid(account)
  try {
    await prepareAccountEncryption(account)
    useEncryptionSettingsStore.getState().setOmemoEnabled(true)
    connectionStore.getState().setStatus('online')
    const hook = renderHook(() => useE2EEPluginRegistration(client, async () => {}))
    try {
      await firstWrite
      if (ready === 'wake') {
        const drained = registerOmemo(client)
        const plugin = manager.getPlugin(OMEMO_ID) as OmemoPlugin
        const resume = vi.spyOn(plugin, 'resumeSignedPreKeyMaintenance')
        pauseOmemoForSleep(client)
        resumeOmemoMaintenance(client)
        release()
        await drained
        resumeOmemoMaintenance(client)
        expect(resume).not.toHaveBeenCalled()
        expect(attempts).toBe(1)
        expect(useEncryptionSettingsStore.getState().omemoRegistered).toBe(false)
        endOmemoSleep(client)
        await registerOmemo(client)
      } else {
        connectionStore.getState().setStatus('reconnecting')
        emit('connection:status', { status: 'reconnecting' })
        connectionStore.getState().setStatus('online')
        emit('connection:status', { status: 'online' })
        expect(useEncryptionSettingsStore.getState().omemoRegistered).toBe(false)
        release()
      }
      await waitFor(() => expect(useEncryptionSettingsStore.getState().omemoRegistered).toBe(true))
      expect(attempts).toBe(2)
      expect(await ctx.xmpp.queryPEP(account, NS_BUNDLES)).toHaveLength(1)
    } finally { release(); hook.unmount() }
  } finally {
    await manager.unregister(OMEMO_ID)
    connectionStore.getState().setStatus(connectionStatus)
    localStorage.removeItem(preference)
    setStorageScopeJid(null)
    restore()
  }
})

it('blocks implicit plaintext while opted-in OpenPGP is unavailable', async () => {
  const { manager, restore } = setup({ shell: 'desktop', os: 'macos' })
  const target = { kind: 'direct' as const, peer: 'robin@example.org' }
  setStorageScopeJid(account)
  try {
    await prepareAccountEncryption(account)
    useEncryptionSettingsStore.getState().setOpenpgpEnabled(true)
    // The account's opt-in can precede React rehydrating its settings.
    useEncryptionSettingsStore.setState({ openpgpEnabled: false })
    configureAccountEncryption(manager)
    await expect(manager.assertPlaintextPermitted(target)).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(() => assertPlaintextWithoutE2EE(account, target.peer)).toThrow()
    manager.setForcedPlaintext(target, true)
    await expect(manager.assertPlaintextPermitted(target)).resolves.toBeUndefined()
  } finally {
    useEncryptionSettingsStore.getState().setOpenpgpEnabled(false)
    setStorageScopeJid(null)
    restore()
  }
})

it('blocks plaintext before OMEMO starts or when sealed reads fail, but preserves an explicit override (FLM-1201 part 3)', async () => {
  const { client, manager, restore } = setup({ shell: 'desktop', os: 'macos' })
  const overrideKey = buildScopedStorageKey('fluux-e2ee-plaintext-overrides', account)
  const allowed = { kind: 'direct' as const, peer: 'robin@example.org' }
  const other = { kind: 'direct' as const, peer: 'sasha@example.org' }
  setStorageScopeJid(account)
  try {
    await prepareAccountEncryption(account)
    useEncryptionSettingsStore.getState().setOmemoEnabled(true)
    localStorage.setItem(overrideKey, JSON.stringify({ [allowed.peer]: true }))
    configureAccountEncryption(manager)
    await expect(manager.assertPlaintextPermitted(other)).rejects.toMatchObject({ code: 'omemo-not-ready' })
    await expect(manager.assertPlaintextPermitted(allowed)).resolves.toBeUndefined()
    await registerOmemo(client)
    await expect(manager.assertPlaintextPermitted(other)).resolves.toBeUndefined()
    native.invoke.mockRejectedValue(new Error('Sealed store unavailable'))
    await expect(manager.assertPlaintextPermitted(other)).rejects.toMatchObject({ code: 'omemo-not-ready' })
    await expect(manager.assertPlaintextPermitted(allowed)).resolves.toBeUndefined()
  } finally {
    useEncryptionSettingsStore.getState().setOmemoEnabled(false)
    localStorage.removeItem(overrideKey)
    setStorageScopeJid(null)
    restore()
  }
})

it('uses the same first-send policy across equivalent sign-ins, not across accounts (FLM-1201 part 3)', async () => {
  const restore = setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  const alias = 'Casey@example.org'
  const canonical = 'casey@example.org'
  const unrelated = 'jordan@example.org'
  const peer = 'robin@example.org'
  const explicitPlaintext = 'sasha@example.org'
  native.invoke.mockImplementation(async (_command, { account: jid }) => jid === alias ? canonical : jid)
  const canonicalOverrides = buildScopedStorageKey('fluux-e2ee-plaintext-overrides', canonical)
  const aliasOverrides = buildScopedStorageKey('fluux-e2ee-plaintext-overrides', alias)
  try {
    localStorage.setItem(canonicalOverrides, '{}')
    localStorage.setItem(aliasOverrides, JSON.stringify({ [explicitPlaintext]: true }))
    setStorageScopeJid(alias)
    await prepareAccountEncryption(alias)
    useEncryptionSettingsStore.getState().setOmemoEnabled(true)
    setStorageScopeJid(canonical)
    await prepareAccountEncryption(canonical)
    useEncryptionSettingsStore.setState({ omemoEnabled: false })
    expect(() => assertPlaintextWithoutE2EE(canonical, peer)).toThrow(expect.objectContaining({ code: 'omemo-not-ready' }))
    expect(() => assertPlaintextWithoutE2EE(canonical, explicitPlaintext)).toThrow(expect.objectContaining({ code: 'omemo-not-ready' }))
    setStorageScopeJid(alias)
    expect(() => assertPlaintextWithoutE2EE(alias, explicitPlaintext)).not.toThrow()
    setStorageScopeJid(unrelated)
    await prepareAccountEncryption(unrelated)
    expect(() => assertPlaintextWithoutE2EE(unrelated, peer)).not.toThrow()
  } finally {
    setStorageScopeJid(alias)
    useEncryptionSettingsStore.getState().setOmemoEnabled(false)
    localStorage.removeItem(canonicalOverrides)
    localStorage.removeItem(aliasOverrides)
    setStorageScopeJid(null)
    restore()
  }
})

it.each([true, false])('recovers account policy without assuming opt-in=%s on a rejected lookup (FLM-1201 part 3)', async (enabled) => {
  const owner = enabled ? 'sasha@example.org' : 'robin@example.org'
  const { client, manager, ctx, restore } = setup({ shell: 'desktop', os: 'macos' }, 'available', owner)
  const preference = buildScopedStorageKey('fluux-e2ee-omemo-enabled', owner)
  const peer = { kind: 'direct' as const, peer: 'alice@example.org' }
  setStorageScopeJid(owner)
  if (enabled) localStorage.setItem(preference, '1')
  useEncryptionSettingsStore.setState({ openpgpEnabled: false, omemoEnabled: !enabled })
  native.invoke.mockRejectedValueOnce(new Error('Account identity lookup unavailable'))
    .mockRejectedValueOnce(new Error('Account identity lookup still unavailable'))
  try {
    await prepareAccountEncryption(owner)
    expect(() => assertPlaintextWithoutE2EE(owner, peer.peer)).toThrow(expect.objectContaining({ code: 'omemo-not-ready' }))
    configureAccountEncryption(manager)
    await expect(manager.assertPlaintextPermitted(peer)).rejects.toMatchObject({ code: 'omemo-not-ready' })
    const hook = renderHook(() => useE2EEPluginRegistration(client, async () => {}))
    try {
      await waitFor(async () => {
        if (enabled) expect(useEncryptionSettingsStore.getState().omemoRegistered).toBe(true)
        await expect(manager.assertPlaintextPermitted(peer)).resolves.toBeUndefined()
      })
      expect(useEncryptionSettingsStore.getState().omemoEnabled).toBe(enabled)
      expect(await ctx.xmpp.queryPEP(owner, NS_BUNDLES)).toHaveLength(enabled ? 1 : 0)
    } finally { hook.unmount() }
  } finally {
    localStorage.removeItem(preference)
    setStorageScopeJid(null)
    restore()
  }
})

it.each([
  ['e2ee-keychain-refused: access to protected items was refused', 'e2ee-keychain-refused'],
  ['e2ee-store-tampered: missing-initialized-store', 'e2ee-store-missing'],
])('preserves %s without publishing or automatically requesting keychain access', async (message, code) => {
  const { client, manager, ctx, restore } = setup({ shell: 'desktop', os: 'macos' })
  const status = connectionStore.getState().status
  try {
    setStorageScopeJid(account)
    await prepareAccountEncryption(account)
    connectionStore.getState().setStatus('online')
    const invoke = native.invoke.getMockImplementation()!
    native.invoke.mockImplementation((command, args) => command === 'e2ee_store_get'
      ? Promise.reject(message)
      : invoke(command, args))
    await registerOmemo(client)
    expect(useEncryptionSettingsStore.getState().omemoRegistrationError?.code).toBe(code)
    expect(await ctx.xmpp.queryPEP(account, NS_BUNDLES)).toEqual([])
    const plugin = manager.getPlugin(OMEMO_ID) as OmemoPlugin
    const maintenance = vi.spyOn(plugin, 'resumeSignedPreKeyMaintenance')
    resumeOmemoMaintenance(client)
    expect(maintenance).not.toHaveBeenCalled()
    expect(native.invoke).not.toHaveBeenCalledWith('e2ee_store_retry_keychain_access', expect.anything())
  } finally {
    connectionStore.getState().setStatus(status)
    await manager.unregister(OMEMO_ID)
    setStorageScopeJid(null)
    restore()
  }
})
