import { E2EEPluginError, getStorageScopeJid } from '@fluux/sdk'
import { loadConversationPlaintextOverrides } from '@/stores/conversationPlaintextOverrideStore'
import { loadOmemoEnabled, useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { platform } from '@/platform'

export function omemoEnabledForAccount(account: string | null): boolean {
  return !!account && platform().shell === 'desktop' && (loadOmemoEnabled(account) ||
    (getStorageScopeJid() === account && useEncryptionSettingsStore.getState().omemoEnabled))
}

export function assertPlaintextWithoutE2EE(account: string, peer: string): void {
  if (omemoEnabledForAccount(account) && loadConversationPlaintextOverrides(account)[peer] !== true) {
    throw new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO protection is not ready')
  }
}
