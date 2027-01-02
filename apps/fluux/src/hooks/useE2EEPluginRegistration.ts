import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { getBareJid, getStorageScopeJid, type E2EEManager } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { registerE2EEPlugins } from '@/e2ee/registerPlugins'
import { setOmemoMessageTrustManager } from '@/e2ee/omemoMessageTrustView'
import { endOmemoSleep, pauseOmemoMaintenance, registerOmemo } from '@/e2ee/registerOmemo'
import { knownSealedAccountIdentity, onSealedAccountIdentityResolved, prepareAccountEncryption } from '@/e2ee/sealedAccountIdentity'
import { supportsOmemoEndpoint } from '@/e2ee/omemoAvailability'
import { isOpenpgpEnabled, refreshOmemoEnabled, useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'

/** Register plugins when their account-bound host is ready, including a late mount. */
export function useE2EEPluginRegistration(
  client: XMPPClient,
  onRegistered: (manager: E2EEManager) => Promise<void>,
): void {
  const subscribe = useCallback((onChange: () => void) => {
    const ready = client.subscribe('e2ee:manager-ready', onChange)
    const status = client.subscribe('connection:status', onChange)
    return () => { ready(); status() }
  }, [client])
  const getManager = useCallback(() => client.e2ee, [client])
  const manager = useSyncExternalStore(subscribe, getManager, () => null)

  useEffect(() => {
    setOmemoMessageTrustManager(manager)
    return () => setOmemoMessageTrustManager(null)
  }, [manager])

  useEffect(() => {
    if (!manager || client.e2ee !== manager || !supportsOmemoEndpoint()) return
    const account = manager.getAccountJid()
    const current = () => client.e2ee === manager && getStorageScopeJid() === account
    const register = () => {
      if (!current()) return
      refreshOmemoEnabled()
      void registerOmemo(client)
    }
    const stopWatchingIdentity = onSealedAccountIdentityResolved((resolved) => {
      if (resolved === account) register()
    })
    const prepareOrRegister = () => {
      if (!current()) return
      if (knownSealedAccountIdentity(account)) register()
      else void prepareAccountEncryption(account)
    }
    const unsubscribe = client.subscribe('connection:status', ({ status }) => {
      if (status === 'online') {
        endOmemoSleep(client)
        prepareOrRegister()
      } else pauseOmemoMaintenance(manager)
    })
    const stopWatchingOptIn = useEncryptionSettingsStore.subscribe((state, previous) => {
      if (!state.omemoEnabled && previous.omemoEnabled) pauseOmemoMaintenance(manager)
    })
    prepareOrRegister()
    return () => {
      stopWatchingIdentity()
      stopWatchingOptIn()
      unsubscribe()
      pauseOmemoMaintenance(manager)
    }
  }, [client, manager])

  // Run in React's effect order so account-scoped settings rehydrate before
  // the plugin reads them; the SDK signal can arrive before that render.
  useEffect(() => {
    if (!manager || client.e2ee !== manager) return
    let disposed = false
    let running = false
    let retryEligible = false
    let accountCurrent = true
    const isCurrent = () => !disposed && accountCurrent
      && client.e2ee === manager && isOpenpgpEnabled()
    const register = async () => {
      running = true
      try {
        do {
          retryEligible = false
          await registerE2EEPlugins(client)
        } while (retryEligible && isCurrent() && !manager.getPlugin('openpgp'))
        if (isCurrent() && manager.getPlugin('openpgp')) await onRegistered(manager)
      } catch (error: unknown) {
        console.error('[Fluux] OpenPGP post-registration initialization failed:', error)
      } finally {
        running = false
      }
    }
    const unsubscribe = client.subscribe('connection:authenticated', ({ jid }) => {
      accountCurrent = manager.getAccountJid() === getBareJid(jid)
      if (!isCurrent() || manager.getPlugin('openpgp')) return
      if (running) retryEligible = true
      else void register()
    })
    void register()
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [client, manager, onRegistered])
}
