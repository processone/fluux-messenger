import { useEffect, useState } from 'react'
import { useConnection, useXMPPContext } from '@fluux/sdk'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { platform } from '@/platform'
import { useWebKeyLocked } from '@/hooks/useWebKeyLocked'

/**
 * Whether the own OpenPGP key waits for its passphrase, as both settings screens report it.
 * `fingerprint` is the one the screen holds for the opened key, else null.
 *
 * An unlock sets the passphrase before trying it, so a key stored in this
 * browser is locked until it opens. A registered plugin may have no stored key:
 * it makes none while the server holds an identity, and the identity choice
 * settles that. A registration failure means no plugin to unlock with.
 */
export function useStoredKeyLocked(fingerprint: string | null): boolean {
  const { status, jid } = useConnection()
  const { client } = useXMPPContext()
  const enabled = useEncryptionSettingsStore((s) => s.openpgpEnabled)
  const registrationError = useEncryptionSettingsStore((s) => s.registrationError)
  const pluginRegisteredAt = useEncryptionSettingsStore((s) => s.pluginRegisteredAt)
  const passphraseMissing = useWebKeyLocked()
  const [keyStored, setKeyStored] = useState(false)
  const online = status === 'online'

  useEffect(() => {
    if (!enabled || !online || !platform().keyNeedsSessionPassphrase) return
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { hasNoLocalKey?: () => Promise<boolean> }
      | null
    let cancelled = false
    void plugin?.hasNoLocalKey?.().then(
      (none) => { if (!cancelled) setKeyStored(!none) },
      () => {},
    )
    return () => {
      cancelled = true
      setKeyStored(false)
    }
  }, [enabled, online, client, jid, pluginRegisteredAt])

  return enabled && !registrationError && (passphraseMissing || (keyStored && !fingerprint))
}
