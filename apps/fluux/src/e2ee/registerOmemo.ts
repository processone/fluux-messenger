import { connectionStore, E2EEPluginError, getBareJid, getStorageScopeJid } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import type { OmemoPlugin } from '@fluux/omemo-plugin'
import { platform } from '@/platform'
import { loadOmemoEnabled, saveOmemoEnabled, useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { roomProtocol } from './roomOmemoPolicy'
import { getOmemoAvailability, supportsOmemoEndpoint } from './omemoAvailability'
import { OMEMO_ID } from './omemoProtocolPreference'
import { knownSealedAccountIdentity, resolveSealedAccountIdentity } from './sealedAccountIdentity'

export { OMEMO_ID } from './omemoProtocolPreference'

type Manager = NonNullable<XMPPClient['e2ee']>
type RegistrationAttempt = { operation: Promise<void>; interrupted: boolean; readyAgain: boolean }
const pending = new WeakMap<Manager, RegistrationAttempt>()
const published = new WeakSet<Manager>()
const sleeping = new WeakSet<XMPPClient>()
const withdrawing = new WeakSet<Manager>()
const erasing = new Set<string>()
const settings = useEncryptionSettingsStore.getState

function publicationPaused(account: string): boolean {
  const canonical = knownSealedAccountIdentity(account)
  return erasing.has(account) || (!!canonical &&
    [...erasing].some((held) => knownSealedAccountIdentity(held) === canonical))
}

export function pauseOmemoPublicationForErasure(account: string, manager: Manager): () => void {
  if (publicationPaused(account)) throw new Error('OMEMO account erasure is already in progress')
  erasing.add(account)
  pauseOmemoMaintenance(manager)
  return () => { erasing.delete(account) }
}

function installedOmemo(manager: Manager): OmemoPlugin | undefined {
  return (manager.getPlugin(OMEMO_ID) as OmemoPlugin | null) ?? undefined
}

export function pauseOmemoMaintenance(manager: Manager): void {
  const attempt = pending.get(manager)
  if (attempt) {
    attempt.interrupted = true
    attempt.readyAgain = false
  }
  installedOmemo(manager)?.pauseSignedPreKeyMaintenance()
}

export function pauseOmemoForSleep(client: XMPPClient): void {
  sleeping.add(client)
  if (client.e2ee) pauseOmemoMaintenance(client.e2ee)
}

export function endOmemoSleep(client: XMPPClient): boolean {
  return sleeping.delete(client)
}

function optedIn(manager: Manager): boolean {
  if (platform().shell !== 'mobile') return settings().omemoEnabled
  // A new mobile session cannot borrow a previous account's displayed setting.
  try { return loadOmemoEnabled(manager.getAccountJid()) } catch { return false }
}

function readyForMaintenance(client: XMPPClient, manager: Manager): boolean {
  return supportsOmemoEndpoint() && connectionStore.getState().status === 'online' && !sleeping.has(client) &&
    belongsToSession(client, manager) && optedIn(manager) && !withdrawing.has(manager) &&
    !publicationPaused(manager.getAccountJid())
}

export function registerOmemoWhenReady(client: XMPPClient): void {
  const manager = client.e2ee
  if (manager && readyForMaintenance(client, manager)) void registerOmemo(client)
}

export function resumeOmemoMaintenance(client: XMPPClient): void {
  const manager = client.e2ee
  // Only the explicit Settings retry should resume a refused registration.
  // A background retry can otherwise race the click and publish the pending key twice.
  if (!manager || !readyForMaintenance(client, manager) ||
      settings().omemoRegistrationError?.code === 'e2ee-keychain-refused') return
  const attempt = pending.get(manager)
  if (attempt) {
    if (attempt.interrupted) attempt.readyAgain = true
    return
  }
  void installedOmemo(manager)?.resumeSignedPreKeyMaintenance(published.has(manager) ? undefined : () => {
    if (readyForMaintenance(client, manager)) void registerOmemo(client)
  })
}

function belongsToSession(client: XMPPClient, manager: Manager): boolean {
  const jid = client.getJid()
  return client.e2ee === manager && !!jid && getBareJid(jid) === manager.getAccountJid()
}

function accountGuard(client: XMPPClient, manager: Manager): () => void {
  return () => {
    if (!belongsToSession(client, manager)) {
      throw new E2EEPluginError('transient', 'omemo-account-changed', 'OMEMO needs the original signed-in account')
    }
  }
}

async function getOrRegisterOmemo(client: XMPPClient, manager: Manager, checkAccount: () => void): Promise<OmemoPlugin> {
  const existing = installedOmemo(manager)
  if (existing) return existing
  const availability = await getOmemoAvailability()
  if (availability !== 'available') throw new E2EEPluginError('permanent', availability, 'OMEMO storage is unavailable on this installation')
  const [{ OmemoPlugin }, { TauriKeychainStorageBackend }] = await Promise.all([
    import('@fluux/omemo-plugin'), import('./TauriKeychainStorageBackend'),
  ])
  checkAccount()
  // The native namespace accepts lowercase ASCII names; the SDK ID also versions the plugin’s record prefix.
  client.setE2EEStorageBackend(new TauriKeychainStorageBackend(manager.getAccountJid(), 'omemo'), OMEMO_ID)
  const plugin = new OmemoPlugin({
    roomProtocol,
    legacyRotation: platform().shell === 'desktop' && import.meta.env.VITE_OMEMO_LEGACY_ROTATION === 'true',
    rotationGuard: () => {
      accountGuard(client, manager)()
      if (sleeping.has(client) || !optedIn(manager) || publicationPaused(manager.getAccountJid())) {
        throw new E2EEPluginError('transient', 'omemo-publication-paused', 'OMEMO publication is paused for this account')
      }
    },
  })
  await manager.register(plugin)
  return plugin
}

export function registerOmemo(client: XMPPClient): Promise<void> {
  const manager = client.e2ee
  if (!manager || !supportsOmemoEndpoint() || !optedIn(manager) || !belongsToSession(client, manager)) {
    return Promise.resolve()
  }
  const account = manager.getAccountJid()
  if (sleeping.has(client) || publicationPaused(account) || withdrawing.has(manager)) return Promise.resolve()
  if (published.has(manager)) {
    resumeOmemoMaintenance(client)
    return Promise.resolve()
  }
  const existing = pending.get(manager)
  if (existing) {
    if (existing.interrupted && readyForMaintenance(client, manager)) existing.readyAgain = true
    return existing.operation
  }
  const attempt: RegistrationAttempt = { operation: Promise.resolve(), interrupted: false, readyAgain: false }
  const checkAccount = accountGuard(client, manager)
  const checkPublication = () => {
    checkAccount()
    if (sleeping.has(client) || !optedIn(manager) || publicationPaused(account)) throw new Error('OMEMO publication is paused')
  }
  attempt.operation = (async () => {
    try {
      const plugin = await getOrRegisterOmemo(client, manager, checkPublication)
      checkPublication()
      await plugin.ensureIdentity(checkPublication)
      checkPublication()
      published.add(manager)
      settings().setOmemoRegistration(true)
    } catch (error) {
      if (sleeping.has(client) || publicationPaused(account) || withdrawing.has(manager) || !belongsToSession(client, manager) ||
        (attempt.readyAgain && readyForMaintenance(client, manager))) return
      const message = error instanceof Error ? error.message : String(error)
      const failure = message.startsWith('e2ee-keychain-refused:')
        ? { kind: 'transient' as const, code: 'e2ee-keychain-refused' }
        : error instanceof E2EEPluginError ? error : { kind: 'transient' as const, code: 'omemo-publication-failed' }
      settings().setOmemoRegistration(false, { kind: failure.kind, code: failure.code })
    }
  })().finally(() => {
    pending.delete(manager)
    if (attempt.readyAgain && !published.has(manager) && readyForMaintenance(client, manager)) return registerOmemo(client)
    resumeOmemoMaintenance(client)
  })
  pending.set(manager, attempt)
  return attempt.operation
}

// Logout must withdraw both versions even if an earlier attempt already disabled OMEMO.
// Unlike the local-only Settings action, never discard keys after a failed withdrawal.
export async function eraseOmemoForLogout(client: XMPPClient, account: string, current: () => boolean): Promise<void> {
  const manager = client.e2ee
  if (!manager || manager.getAccountJid() !== account) throw new Error('Missing OMEMO account')
  const checkSession = () => {
    if (!current() || !belongsToSession(client, manager) || getStorageScopeJid() !== account) {
      throw new Error('Account changed during OMEMO logout')
    }
  }
  checkSession()
  const release = pauseOmemoPublicationForErasure(account, manager)
  try {
    const { eraseSealedAccount } = await import('./TauriKeychainStorageBackend')
    await resolveSealedAccountIdentity(account)
    checkSession()
    await turnOffOmemo(client, checkSession)
    checkSession()
    await eraseSealedAccount(account, checkSession)
  } finally {
    release()
    resumeOmemoMaintenance(client)
  }
}

export async function turnOffOmemo(client: XMPPClient, guard?: () => void): Promise<void> {
  const manager = client.e2ee
  if (!manager || !supportsOmemoEndpoint()) {
    throw new E2EEPluginError('transient', 'omemo-offline', 'Connect to withdraw this OMEMO device')
  }
  const checkAccount = guard ?? accountGuard(client, manager)
  withdrawing.add(manager)
  pauseOmemoMaintenance(manager)
  try {
    await pending.get(manager)?.operation
    checkAccount()
    const plugin = await getOrRegisterOmemo(client, manager, checkAccount)
    await plugin.withdrawIdentity(checkAccount)
    checkAccount()
    await unregisterOmemoForAccount(manager, checkAccount)
  } finally {
    withdrawing.delete(manager)
    resumeOmemoMaintenance(client)
  }
}

export async function unregisterOmemoForAccount(manager: Manager, checkAccount: () => void): Promise<void> {
  pauseOmemoMaintenance(manager)
  await saveOmemoEnabled(manager.getAccountJid(), false, checkAccount)
  checkAccount()
  settings().setOmemoRegistration(false)
  published.delete(manager)
  await manager.unregister(OMEMO_ID)
}
