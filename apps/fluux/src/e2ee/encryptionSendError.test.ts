import { describe, it, expect } from 'vitest'
import { E2EEEncryptionRequiredError, E2EEPluginError } from '@fluux/sdk'
import { encryptionSendErrorKey, encryptionUnavailableCopy } from './encryptionSendError'

describe('encryptionSendErrorKey', () => {
  it('maps E2EEEncryptionRequiredError to the generic encryption-required key', () => {
    const err = new E2EEEncryptionRequiredError({ kind: 'direct', peer: 'bob@example.com' })
    expect(encryptionSendErrorKey(err)).toBe('chat.encryption.sendBlockedEncryptionRequired')
  })

  it('maps a contact whose keys all wait for a decision without assuming a key change', () => {
    expect(encryptionSendErrorKey(new E2EEPluginError('permanent', 'peer-keys-awaiting-decision', 'waiting')))
      .toBe('contacts.encryption.needsDecisionDescription')
  })

  // FLM-311: keys that wait only for earlier trust data to be moved need no
  // decision; the message must not say the contact changed keys.
  it('maps a contact whose keys all wait for earlier trust data to its own message', () => {
    expect(encryptionSendErrorKey(new E2EEPluginError('permanent', 'peer-keys-trust-pending', 'pending')))
      .toBe('chat.encryption.sendBlockedTrustPending')
  })

  it('maps a contact whose keys were all refused to the refused-keys message', () => {
    expect(encryptionSendErrorKey(new E2EEPluginError('permanent', 'peer-keys-distrusted', 'refused')))
      .toBe('chat.encryption.sendBlockedKeysDistrusted')
  })

  it('maps key-locked to the unlock message', () => {
    expect(encryptionSendErrorKey(new E2EEPluginError('transient', 'key-locked', 'locked')))
      .toBe('chat.encryption.sendBlockedKeyLocked')
  })

  it('maps own-key-conflict to the conflict message', () => {
    expect(encryptionSendErrorKey(new E2EEPluginError('permanent', 'own-key-conflict', 'conflict')))
      .toBe('chat.encryption.sendBlockedKeyConflict')
  })

  // FLM-1201 part 3: blocked OMEMO sends show the reason from the plugin.
  it.each([
    ['omemo-no-active-devices', 'omemoNoActiveDevices'],
    ['omemo-no-trusted-devices', 'omemoNoTrustedDevices'],
    ['omemo-no-reachable-devices', 'omemoNoReachableDevices'],
    ['omemo-device-list-unavailable', 'omemoDeviceListUnavailable'],
    ['omemo-device-list-changed', 'omemoDeviceListChanged'],
  ])('maps %s to its own send error', (code, key) => {
    expect(encryptionSendErrorKey(new E2EEPluginError('transient', code, 'Send blocked'))).toBe(`chat.encryption.${key}`)
  })

  it.each([
    ['permanent', 'omemo-legacy-text-only', 'chat.encryption.omemoLegacyTextOnly'],
    ['transient', 'omemo-protocol-downgrade', 'chat.encryption.omemoDowngraded'],
    ['transient', 'omemo-legacy-device-id-collision', 'chat.encryption.omemoLegacyDeviceIdCollision'],
  ] as const)('maps a %s %s error to its dedicated translation', (kind, code, key) => {
    expect(encryptionSendErrorKey(new E2EEPluginError(kind, code, 'Send blocked'))).toBe(key)
  })

  it('P3: describes registration churn as temporary encryption unavailability', () => {
    expect(encryptionSendErrorKey(new E2EEPluginError('transient', 'strategy-unavailable', 'Encryption plugins are changing')))
      .toBe('contacts.encryption.unavailableNowTitle')
  })

  it('maps any other plugin error to the generic encryption-failed message', () => {
    expect(encryptionSendErrorKey(new E2EEPluginError('transient', 'peer-key-missing', 'probe')))
      .toBe('chat.encryption.sendBlockedGeneric')
  })

  it('returns null for a non-encryption error (caller logs instead)', () => {
    expect(encryptionSendErrorKey(new Error('network down'))).toBeNull()
  })
})

describe('encryptionUnavailableCopy', () => {
  it.each([['profile-busy', 'profileBusy'], ['keys-unconfirmed', 'keysUnconfirmed']] as const)('explains %s', (reason, message) => {
    expect(encryptionUnavailableCopy(reason)).toEqual({
      title: 'contacts.encryption.unavailableNowTitle', description: `settings.encryption.${message}`,
    })
  })
})
