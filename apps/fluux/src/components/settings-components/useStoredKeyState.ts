import { useLayoutEffect, useState } from 'react'
import { useConnection, useXMPPContext } from '@fluux/sdk'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { platform } from '@/platform'
import { useWebKeyLocked } from '@/hooks/useWebKeyLocked'

interface StoredKeyState {
  /** The own key waits for its passphrase, also while one is being tried. */
  locked: boolean
  /** This browser has not yet said whether it stores a key. */
  checking: boolean
}

/**
 * The own OpenPGP key before it opens, as both settings screens report it.
 * `fingerprint` is the one the screen holds for the opened key, else null.
 *
 * An unlock sets the passphrase before trying it, so a key stored in this
 * browser is locked until it opens. A registered plugin may have no stored key:
 * it makes none while the server holds an identity, and the identity choice
 * settles that. A registration failure means no plugin to unlock with.
 */
export function useStoredKeyState(fingerprint: string | null): StoredKeyState {
  const { status, jid } = useConnection()
  const { client } = useXMPPContext()
  const enabled = useEncryptionSettingsStore((s) => s.openpgpEnabled)
  const registrationError = useEncryptionSettingsStore((s) => s.registrationError)
  const pluginRegisteredAt = useEncryptionSettingsStore((s) => s.pluginRegisteredAt)
  const passphraseMissing = useWebKeyLocked()
  // Null until the browser's storage answers.
  const [keyStored, setKeyStored] = useState<boolean | null>(null)
  const online = status === 'online'
  const needsPassphrase = platform().keyNeedsSessionPassphrase

  // Before paint, so a plugin with nothing to read never shows as being checked.
  useLayoutEffect(() => {
    if (!enabled || !online || !needsPassphrase) return
    const plugin = client.e2ee?.getPlugin('openpgp') as
      | { hasNoLocalKey?: () => Promise<boolean> }
      | null
    let cancelled = false
    const settle = (stored: boolean) => { if (!cancelled) setKeyStored(stored) }
    if (plugin?.hasNoLocalKey) {
      // An unreadable store counts as holding a key, as in the unlock dialog.
      void plugin.hasNoLocalKey().then((none) => settle(!none), () => settle(true))
    } else {
      settle(false)
    }
    return () => {
      cancelled = true
      setKeyStored(null)
    }
  }, [enabled, online, needsPassphrase, client, jid, pluginRegisteredAt])

  if (!enabled || registrationError) return { locked: false, checking: false }
  return {
    locked: passphraseMissing || (!fingerprint && keyStored === true),
    checking: needsPassphrase && !passphraseMissing && !fingerprint && keyStored === null,
  }
}
