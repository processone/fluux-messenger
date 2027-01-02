import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { E2EEPluginError, getBareJid, getStorageScopeJid, useConnectionStatus, useXMPPContext } from '@fluux/sdk'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { SettingsSection } from '@/components/ui/SettingsSection'
import { Toggle } from '@/components/ui/Toggle'
import { nativeStorageFailure, profileAccessMessage, retryKeychainAccess } from '@/e2ee/keychainAccess'
import { resolveOmemoSendPolicy } from '@/e2ee/encryptionSendPolicy'
import { getOmemoAvailability, supportsOmemoEndpoint, type OmemoAvailability } from '@/e2ee/omemoAvailability'
import { eraseSealedAccount, watchLinuxOmemoStorageMode, type LinuxOmemoStorageMode } from '@/e2ee/TauriKeychainStorageBackend'
import { pauseOmemoPublicationForErasure, registerOmemo, resumeOmemoMaintenance, turnOffOmemo, unregisterOmemoForAccount } from '@/e2ee/registerOmemo'
import { platform } from '@/platform'
import { saveOmemoEnabled, useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { useToastStore } from '@/stores/toastStore'
import { OmemoDevicesSection } from './OmemoDevicesSection'

function OmemoStorageStatus({ account }: { account: string }) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<LinuxOmemoStorageMode | null>(null)
  const key = 'settings.encryption.omemo.storage'

  useEffect(() => watchLinuxOmemoStorageMode(account, setMode), [account])

  if (!mode) return null
  return (
    <div className="mt-3 space-y-1 text-sm text-fluux-muted" role="status">
      <dl className="flex flex-wrap gap-x-2">
        <dt className="font-medium text-fluux-text">{t(`${key}.title`)}</dt>
        <dd>{t(`${key}.${mode}`)}</dd>
      </dl>
      {mode === 'local-file' && <p>{t(`${key}.localFileExplanation`)}</p>}
    </div>
  )
}

export function OmemoSettings() {
  const { t } = useTranslation()
  const { client } = useXMPPContext()
  const { jid, status } = useConnectionStatus()
  const enabled = useEncryptionSettingsStore((state) => state.omemoEnabled)
  const registered = useEncryptionSettingsStore((state) => state.omemoRegistered)
  const failure = useEncryptionSettingsStore((state) => state.omemoRegistrationError)
  const addToast = useToastStore((state) => state.addToast)
  const [availability, setAvailability] = useState<OmemoAvailability | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmAccount, setConfirmAccount] = useState<string | null>(null)
  const { os } = platform()
  const endpoint = supportsOmemoEndpoint()
  const account = jid ? getBareJid(jid) : null
  const online = status === 'online' && !!account
  const key = 'settings.encryption.omemo'

  useEffect(() => {
    if (!endpoint) return
    let cancelled = false
    void getOmemoAvailability().then((result) => {
      if (!cancelled) setAvailability(result)
    })
    return () => { cancelled = true }
  }, [endpoint])

  const refused = os === 'macos' && enabled && failure?.code === 'e2ee-keychain-refused'
  const setEnabled = async (value: boolean) => {
    if (busy || !online || (value && availability !== 'available')) return
    setBusy(true)
    try {
      if (value) {
        const manager = client.e2ee
        if (refused) {
          if (!account || !await retryKeychainAccess(client, account, () => useEncryptionSettingsStore.getState().omemoEnabled)) return
        }
        await resolveOmemoSendPolicy(account)
        if (!manager || client.e2ee !== manager || getStorageScopeJid() !== account) return
        const checkAccount = () => {
          if (client.e2ee !== manager || getStorageScopeJid() !== account) throw new Error('Account changed')
        }
        await saveOmemoEnabled(account, true, checkAccount)
        await registerOmemo(client)
        // The plugin was already registered when the keychain refused the
        // first read, so there is no new plugin event to wake deferred MAM.
        if (refused && client.e2ee === manager && getStorageScopeJid() === account &&
            useEncryptionSettingsStore.getState().omemoEnabled) client.notifyE2EEKeyUnlocked()
      } else {
        await turnOffOmemo(client)
      }
    } catch (error) {
      const code = error instanceof E2EEPluginError ? error.code : undefined
      if (value && refused) return addToast('error', t('settings.encryption.keychainRetry.failed'))
      addToast('error', t(`${key}.failure.${code}`, { defaultValue: t(`${key}.${value ? 'activateFailed' : 'turnOffFailed'}`) }))
    } finally {
      setBusy(false)
    }
  }

  const erase = async () => {
    if (busy || !confirmAccount || confirmAccount !== account || !online) return
    const manager = client.e2ee
    if (!manager || manager.getAccountJid() !== confirmAccount) return
    setBusy(true)
    let releasePublication: (() => void) | undefined
    try {
      releasePublication = pauseOmemoPublicationForErasure(confirmAccount, manager)
      const checkAccount = () => {
        if (client.e2ee !== manager || getBareJid(client.getJid() ?? '') !== confirmAccount) throw new Error('Account changed')
      }
      // Recovery can restore an opt-in while the confirmation is open.
      const enabledForAccount = await resolveOmemoSendPolicy(confirmAccount)
      checkAccount()
      if (enabledForAccount) {
        try {
          await turnOffOmemo(client)
        } catch (error) {
          // The native store admits nothing for this profile: keep the opt-in, so no send falls back to plaintext.
          if (profileAccessMessage(nativeStorageFailure(error)?.code)) throw error
          const code = error instanceof E2EEPluginError ? error.code : undefined
          addToast('error', t(`${key}.failure.${code}`, { defaultValue: t(`${key}.failure.omemo-withdraw-list`) }))
          checkAccount()
          await unregisterOmemoForAccount(manager, checkAccount)
        }
      }
      await eraseSealedAccount(confirmAccount, checkAccount)
      addToast('success', t(`${key}.erased`))
      setConfirmAccount(null)
    } catch (error) {
      const access = profileAccessMessage(nativeStorageFailure(error)?.code)
      addToast('error', access ? { text: t(access), wrap: true } : t(`${key}.eraseFailed`))
    } finally {
      releasePublication?.()
      resumeOmemoMaintenance(client)
      setBusy(false)
    }
  }

  return (
    <section className="w-full space-y-6">
      {endpoint && (
        <SettingsSection title={t(`${key}.experimental`)}>
          <div className="flex items-center justify-between gap-3">
            <p id="omemo-availability" className="text-sm text-fluux-muted">
              {availability === 'available' ? t(`${key}.description`)
                : t(`${key}.availability.${availability ?? 'checking'}`)}
            </p>
            <Toggle checked={enabled && availability === 'available'} disabled={!online || availability !== 'available'}
              loading={busy} onChange={(value) => void setEnabled(value)}
              aria-label={t(`${key}.label`)} aria-describedby="omemo-availability" />
          </div>
          {enabled && !registered && failure && availability === 'available' && (
            <div className="mt-2 text-sm text-fluux-error" role="status">
              {failure.code === 'e2ee-store-missing' ? t('settings.encryption.storeMissing')
                : profileAccessMessage(failure.code) ? t(profileAccessMessage(failure.code)!)
                : refused ? t('settings.encryption.keychainRetry.failed') : t(`${key}.failure.${failure.code}`, { defaultValue: t(`${key}.activateFailed`) })}{' '}
              <button type="button" className="underline" disabled={busy || !online} onClick={() => void setEnabled(true)}>
                {refused ? t('settings.encryption.keychainRetry.action') : t('contacts.encryption.tryAgain')}
              </button>
            </div>
          )}
          {os === 'linux' && availability === 'available' && account && enabled && !busy && (
            <OmemoStorageStatus key={JSON.stringify([account, registered, failure?.code])} account={account} />
          )}
          {availability === 'available' && account && (
            <button type="button" className="mt-3 text-sm text-fluux-error underline disabled:opacity-50" disabled={busy || !online}
              onClick={() => setConfirmAccount(account)}>{t(`${key}.eraseAction`)}</button>
          )}
        </SettingsSection>
      )}
      <OmemoDevicesSection onTurnOff={() => void setEnabled(false)} />
      {confirmAccount && confirmAccount === account && (
        <ConfirmDialog title={t(`${key}.eraseTitle`)} message={t(`${key}.eraseWarning`)} confirmLabel={t(`${key}.eraseAction`)}
          busy={busy} onConfirm={() => void erase()} onCancel={() => setConfirmAccount(null)} />
      )}
    </section>
  )
}
