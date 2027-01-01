/**
 * Wire the E2EE plugin stack onto a live {@link XMPPClient}.
 *
 * Platform selection:
 * - **Tauri (desktop)** → {@link SequoiaPgpPlugin}: Rust crypto via IPC,
 *   OS keychain for key protection, transparent unlock.
 * - **Web (browser)** → {@link WebOpenPGPPlugin}: openpgp.js crypto,
 *   IndexedDB for encrypted key storage, session passphrase required.
 *
 * Called when the account's E2EE manager is ready so plugins see a valid JID.
 */

import { E2EEPluginError, getStorageScopeJid, type E2EEManager } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { nativeStorageFailure } from './keychainAccess'
import { platform } from '@/platform'
import { isOpenpgpEnabled, loadOmemoEnabled, useEncryptionSettingsStore } from '../stores/encryptionSettingsStore'
import { loadConversationPlaintextOverrides } from '../stores/conversationPlaintextOverrideStore'
import { classifyBoundaryError, OPENPGP_DESCRIPTOR, SequoiaPgpPlugin } from '@fluux/openpgp-plugin'
import { createAppDesktopHost } from './appDesktopHost'
import { setOpenPGPTrustView, type OpenPGPTrustView } from './openpgpTrustView'
import { OMEMO_ID } from './registerOmemo'
import { supportsOmemoEndpoint } from './omemoAvailability'
import { assertOpenpgpNotRequired, resolveOmemoSendPolicy } from './encryptionSendPolicy'
import { installOmemoProtocolPreference } from './omemoProtocolPreference'

/**
 * Protocol declarations let incoming messages wait for a plugin that has not registered yet.
 * Browser builds have no sealed native store and do not install OMEMO.
 */
export const E2EE_PLUGIN_IDS: readonly string[] = supportsOmemoEndpoint()
  ? [OPENPGP_DESCRIPTOR.id, OMEMO_ID]
  : [OPENPGP_DESCRIPTOR.id]

export function configureAccountEncryption(manager: E2EEManager): void {
  const account = manager.getAccountJid()
  for (const jid of Object.keys(loadConversationPlaintextOverrides(account))) {
    manager.setForcedPlaintext({ kind: 'direct', peer: jid }, true)
  }
  const omemo = supportsOmemoEndpoint()
  if (omemo && platform().shell === 'mobile') {
    manager.setExpectedPluginFilter((id) => {
      if (id !== OMEMO_ID) return true
      // Only a known opt-out can make an OMEMO message unsupported. A temporary
      // storage failure must not discard a message intended for this device.
      try { return loadOmemoEnabled(account) } catch { return true }
    })
  }
  if (omemo) installOmemoProtocolPreference(manager, () => getStorageScopeJid() === account)
  manager.setPlaintextGuard(async (peer) => {
    if (!manager.getPlugin(OPENPGP_DESCRIPTOR.id)) assertOpenpgpNotRequired(account, peer)
    if (!omemo) return
    const enabled = await resolveOmemoSendPolicy(account)
    if (getStorageScopeJid() !== account) {
      throw new E2EEPluginError('transient', 'omemo-not-ready', 'The OMEMO account changed')
    }
    if (!enabled) return
    const plugin = manager.getPlugin(OMEMO_ID)
    if (!useEncryptionSettingsStore.getState().omemoRegistered || !plugin) {
      throw new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO protection is not ready')
    }
    // A failed sealed read is not proof the peer has no OMEMO devices or trust.
    const support = await plugin.probePeer(peer).catch((cause) => {
      throw new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO protection could not be checked', cause)
    })
    if (support.supported) {
      throw new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO protection changed before the send')
    }
  })
}

type Manager = NonNullable<XMPPClient['e2ee']>
const pendingRegistrations = new WeakMap<Manager, { controller: AbortController; promise: Promise<void> }>()
const pendingRemovals = new WeakMap<Manager, Promise<void>>()

export function registerE2EEPlugins(client: XMPPClient): Promise<void> {
  if (!isOpenpgpEnabled()) return Promise.resolve()
  const manager = client.e2ee
  if (!manager) {
    console.warn('[Fluux] Cannot register OpenPGP: E2EE manager is not ready')
    return Promise.resolve()
  }
  const retryOnSameManager = () => client.e2ee === manager ? registerE2EEPlugins(client) : undefined
  const removing = pendingRemovals.get(manager)
  if (removing) return removing.then(retryOnSameManager)
  const pending = pendingRegistrations.get(manager)
  if (pending) {
    if (!pending.controller.signal.aborted) return pending.promise
    return pending.promise.then(retryOnSameManager)
  }
  if (manager.getPlugin('openpgp')) {
    manager.getDiagnosticLogger().info('OpenPGP registration: state=ready phase=already-registered elapsedMs=0')
    return Promise.resolve()
  }
  // A retry can outlive the Settings view. Contact and chat indicators
  // should show a pending check until this attempt supplies its own result.
  if (useEncryptionSettingsStore.getState().registrationError) {
    useEncryptionSettingsStore.setState({ registrationError: null })
  }
  const controller = new AbortController()
  const promise = registerPluginsOnManager(client, manager, controller.signal).finally(() => {
    pendingRegistrations.delete(manager)
  })
  pendingRegistrations.set(manager, { controller, promise })
  return promise
}

async function registerPluginsOnManager(
  client: XMPPClient,
  manager: Manager,
  signal: AbortSignal,
): Promise<void> {
  const isCurrent = () => !signal.aborted && client.e2ee === manager && isOpenpgpEnabled()
  const logger = manager.getDiagnosticLogger()
  const startedAt = performance.now()
  const engine = platform().nativeOpenpgp ? 'native' : 'web'
  let phase = `load-${engine}`
  const progress = (state: 'started' | 'ready') => logger.info(
    `OpenPGP registration: state=${state} phase=${phase} elapsedMs=${Math.max(0, Math.round(performance.now() - startedAt))}`,
  )
  progress('started')
  try {
    if (platform().nativeOpenpgp) {
      // Desktop and iOS: Rust crypto via Tauri IPC. Key is managed by the OS
      // keychain; no user passphrase needed for day-to-day use.
      const { invoke } = await import('@tauri-apps/api/core')
      if (!isCurrent()) return
      const account = manager.getAccountJid()
      const backend = platform().shell === 'desktop'
        ? new (await import('./NativeOpenPgpStorage')).NativeOpenPgpStorage(account, invoke)
        : new (await import('./LocalStorageStorageBackend')).LocalStorageStorageBackend(account)
      if (!isCurrent()) return
      client.setE2EEStorageBackend(backend, OPENPGP_DESCRIPTOR.id)
      const plugin = new SequoiaPgpPlugin({ invoke, ...createAppDesktopHost() })
      phase = 'initialize-native'
      progress('started')
      await manager.register(plugin)
    } else {
      // Web: openpgp.js crypto. Private key is stored encrypted in IndexedDB;
      // the user must enter a passphrase each session to unlock it.
      const { IndexedDBStorageBackend } = await import('./IndexedDBStorageBackend')
      if (!isCurrent()) return
      const backend = new IndexedDBStorageBackend(manager.getAccountJid())
      phase = 'open-web-storage'
      progress('started')
      await backend.open()
      if (!isCurrent()) return
      client.setE2EEStorageBackend(backend)
      phase = 'load-web-plugin'
      progress('started')
      const { WebOpenPGPPlugin } = await import('@fluux/openpgp-plugin/web')
      if (!isCurrent()) return
      phase = 'initialize-web'
      progress('started')
      await manager.register(new WebOpenPGPPlugin())
    }

    if (!isCurrent()) return

    // The app reads trust decisions, the verdict and the own-key conflict from the plugin.
    const registered = manager.getPlugin(OPENPGP_DESCRIPTOR.id) as unknown as OpenPGPTrustView | undefined
    if (registered) setOpenPGPTrustView(registered, manager)

    // Signal React that the plugin is ready so probe effects re-run reliably.
    useEncryptionSettingsStore.getState().notifyPluginRegistered()

    phase = 'complete'
    progress('ready')
  } catch (err) {
    if (!isCurrent()) return
    const { kind, code } = nativeStorageFailure(err) ?? (err instanceof E2EEPluginError ? err : classifyBoundaryError(err))
    logger.error(
      `OpenPGP registration: state=failed phase=${phase} elapsedMs=${Math.max(0, Math.round(performance.now() - startedAt))} kind=${kind} code=${code}`,
    )
    // Surface the typed cause so the settings UI can explain the failure
    // immediately (e.g. `pep-unsupported` on servers without XEP-0163)
    // instead of spinning until the key-generation poll times out.
    useEncryptionSettingsStore.getState().notifyPluginRegistrationFailed({ kind, code })
  }
}

export async function unregisterE2EEPlugins(client: XMPPClient, { pendingOnly = false } = {}): Promise<void> {
  const manager = client.e2ee
  if (!manager) return
  const removing = pendingRemovals.get(manager)
  if (removing) return removing
  const pending = pendingRegistrations.get(manager)
  const active = manager.getPlugin('openpgp')
  if (pendingOnly && active) return
  if (!pending && !active) return
  pending?.controller.abort()
  if (active) setOpenPGPTrustView(null)
  const removal = manager.unregister('openpgp').catch(() => {
    console.error('[Fluux] E2EE plugin unregistration failed')
  }).finally(() => { pendingRemovals.delete(manager) })
  pendingRemovals.set(manager, removal)
  return removal
}
