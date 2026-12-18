import { E2EEPluginError, getBareJid } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import type { OmemoPlugin } from '@fluux/omemo-plugin'
import { platform } from '@/platform'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { getOmemoAvailability } from './omemoAvailability'
import { OMEMO_ID } from './omemoProtocolPreference'
import { knownSealedAccountIdentity } from './sealedAccountIdentity'

export { OMEMO_ID } from './omemoProtocolPreference'

type Manager = NonNullable<XMPPClient['e2ee']>
const pending = new WeakMap<Manager, Promise<void>>()
const published = new WeakSet<Manager>()
const erasing = new Set<string>()
const settings = useEncryptionSettingsStore.getState

function publicationPaused(account: string): boolean {
  const canonical = knownSealedAccountIdentity(account)
  return erasing.has(account) || (!!canonical &&
    [...erasing].some((held) => knownSealedAccountIdentity(held) === canonical))
}

export function pauseOmemoPublicationForErasure(account: string): () => void {
  if (publicationPaused(account)) throw new Error('OMEMO account erasure is already in progress')
  erasing.add(account)
  return () => { erasing.delete(account) }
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
  const existing = manager.getPlugin(OMEMO_ID) as OmemoPlugin | undefined
  if (existing) return existing
  const availability = await getOmemoAvailability()
  if (availability !== 'available') throw new E2EEPluginError('permanent', availability, 'OMEMO storage is unavailable on this installation')
  const [{ OmemoPlugin }, { TauriKeychainStorageBackend }] = await Promise.all([
    import('@fluux/omemo-plugin'), import('./TauriKeychainStorageBackend'),
  ])
  checkAccount()
  // The native namespace accepts lowercase ASCII names; the SDK ID also versions the plugin’s record prefix.
  client.setE2EEStorageBackend(new TauriKeychainStorageBackend(manager.getAccountJid(), 'omemo'), OMEMO_ID)
  const plugin = new OmemoPlugin()
  await manager.register(plugin)
  return plugin
}

export function registerOmemo(client: XMPPClient): Promise<void> {
  const manager = client.e2ee
  if (!manager || platform().shell !== 'desktop' || !settings().omemoEnabled || !belongsToSession(client, manager)) {
    return Promise.resolve()
  }
  const account = manager.getAccountJid()
  if (publicationPaused(account) || published.has(manager)) return Promise.resolve()
  const existing = pending.get(manager)
  if (existing) return existing
  const checkAccount = accountGuard(client, manager)
  const checkPublication = () => {
    checkAccount()
    if (publicationPaused(account)) throw new Error('OMEMO account erasure is in progress')
  }
  const operation = (async () => {
    try {
      const plugin = await getOrRegisterOmemo(client, manager, checkPublication)
      checkPublication()
      await plugin.ensureIdentity(checkPublication)
      checkPublication()
      published.add(manager)
      settings().setOmemoRegistration(true)
    } catch (error) {
      if (publicationPaused(account) || !belongsToSession(client, manager)) return
      const failure = error instanceof E2EEPluginError ? error : { kind: 'transient' as const, code: 'omemo-publication-failed' }
      settings().setOmemoRegistration(false, { kind: failure.kind, code: failure.code })
    }
  })().finally(() => pending.delete(manager))
  pending.set(manager, operation)
  return operation
}

export async function turnOffOmemo(client: XMPPClient): Promise<void> {
  const manager = client.e2ee
  if (!manager || platform().shell !== 'desktop') {
    throw new E2EEPluginError('transient', 'omemo-offline', 'Connect to withdraw this OMEMO device')
  }
  const checkAccount = accountGuard(client, manager)
  await pending.get(manager)
  checkAccount()
  const plugin = await getOrRegisterOmemo(client, manager, checkAccount)
  await plugin.withdrawIdentity(checkAccount)
  checkAccount()
  await unregisterOmemoForAccount(manager)
}

export async function unregisterOmemoForAccount(manager: Manager): Promise<void> {
  settings().setOmemoEnabled(false)
  settings().setOmemoRegistration(false)
  published.delete(manager)
  await manager.unregister(OMEMO_ID)
}
