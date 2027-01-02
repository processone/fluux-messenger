import { E2EEEncryptionRequiredError, isE2EEPluginError } from '@fluux/sdk'

export type EncryptionUnavailableReason = 'strategy-unavailable' | 'keychain' | 'profile-busy' | 'keys-unconfirmed' | 'registration'

export function encryptionUnavailableCopy(reason?: EncryptionUnavailableReason): { title: string; description?: string } {
  if (reason === 'keychain') {
    return { title: 'chat.encryption.keyLocked', description: 'settings.encryption.keychainRetry.locked' }
  }
  if (reason === 'profile-busy') {
    return { title: 'contacts.encryption.unavailableNowTitle', description: 'settings.encryption.profileBusy' }
  }
  if (reason === 'keys-unconfirmed') {
    return { title: 'contacts.encryption.unavailableNowTitle', description: 'settings.encryption.keysUnconfirmed' }
  }
  if (reason === 'registration') return { title: 'contacts.encryption.unavailableNowTitle' }
  return reason === 'strategy-unavailable'
    ? { title: 'contacts.encryption.unavailableNowTitle' }
    : { title: 'contacts.encryption.listErrorTitle', description: 'contacts.encryption.listErrorDescription' }
}

/**
 * Map a thrown send error to an i18n key for a user-facing toast, or `null`
 * when the error is unrelated to encryption (the caller should log it).
 *
 * After the SDK stopped silently downgrading to plaintext, an outbound send
 * can reject with either `E2EEEncryptionRequiredError` (no usable encryption
 * for a peer that requires it) or a plugin `E2EEPluginError` (encryption was
 * attempted and failed). The user's typed message is preserved by the
 * composer, so the toast tells them why it did not send and what to do.
 */
export function encryptionSendErrorKey(err: unknown): string | null {
  if (err instanceof E2EEEncryptionRequiredError) {
    return 'chat.encryption.sendBlockedEncryptionRequired'
  }
  if (isE2EEPluginError(err)) {
    switch (err.code) {
      case 'strategy-unavailable':
        return encryptionUnavailableCopy(err.code).title
      case 'peer-keys-awaiting-decision':
        return 'contacts.encryption.needsDecisionDescription'
      case 'peer-keys-trust-pending':
        return 'chat.encryption.sendBlockedTrustPending'
      case 'peer-keys-distrusted':
        return 'chat.encryption.sendBlockedKeysDistrusted'
      case 'key-locked':
        return 'chat.encryption.sendBlockedKeyLocked'
      case 'own-key-conflict':
        return 'chat.encryption.sendBlockedKeyConflict'
      case 'omemo-not-ready':
        return 'chat.encryption.omemoNotReady'
      case 'omemo-no-active-devices':
        return 'chat.encryption.omemoNoActiveDevices'
      case 'omemo-no-trusted-devices':
        return 'chat.encryption.omemoNoTrustedDevices'
      case 'omemo-no-reachable-devices':
        return 'chat.encryption.omemoNoReachableDevices'
      case 'omemo-device-list-unavailable':
        return 'chat.encryption.omemoDeviceListUnavailable'
      case 'omemo-device-list-changed':
        return 'chat.encryption.omemoDeviceListChanged'
      case 'omemo-protocol-downgrade':
        return 'chat.encryption.omemoDowngraded'
      case 'omemo-legacy-text-only':
        return 'chat.encryption.omemoLegacyTextOnly'
      case 'omemo-legacy-device-id-collision':
        return 'chat.encryption.omemoLegacyDeviceIdCollision'
      default:
        return 'chat.encryption.sendBlockedGeneric'
    }
  }
  return null
}

const LONG_SEND_ERRORS = new Set([
  'chat.encryption.omemoDowngraded', 'chat.encryption.omemoLegacyTextOnly', 'chat.encryption.omemoLegacyDeviceIdCollision',
])

export function encryptionSendErrorMessage(key: string, text: string) {
  return LONG_SEND_ERRORS.has(key) ? { text, wrap: true as const } : text
}

/** True when every key of the contact waits for the user's decision, so Review keys can unblock the send. */
export function isKeysAwaitingDecision(err: unknown): boolean {
  return isE2EEPluginError(err) && err.code === 'peer-keys-awaiting-decision'
}
