import { E2EEPluginError } from '@fluux/sdk'
import { loadConversationPlaintextOverrides } from '@/stores/conversationPlaintextOverrideStore'
import { loadOmemoEnabled } from '@/stores/encryptionSettingsStore'
import { platform } from '@/platform'
import { knownSealedAccountIdentity, resolveSealedAccountIdentity } from './sealedAccountIdentity'

export function omemoEnabledForAccount(account: string | null): boolean {
  if (platform().shell !== 'desktop') return false
  if (!account || !knownSealedAccountIdentity(account)) {
    throw new E2EEPluginError('transient', 'omemo-not-ready', 'The OMEMO account policy could not be resolved')
  }
  try {
    return loadOmemoEnabled(account)
  } catch (cause) {
    throw new E2EEPluginError('transient', 'omemo-not-ready', 'The OMEMO account policy could not be read', cause)
  }
}

export async function resolveOmemoSendPolicy(account: string | null): Promise<boolean> {
  if (platform().shell === 'desktop' && account && !knownSealedAccountIdentity(account)) {
    try {
      await resolveSealedAccountIdentity(account)
    } catch (cause) {
      throw new E2EEPluginError('transient', 'omemo-not-ready', 'The OMEMO account policy could not be resolved', cause)
    }
  }
  return omemoEnabledForAccount(account)
}

export function assertPlaintextWithoutE2EE(account: string, peer: string): void {
  if (omemoEnabledForAccount(account) && loadConversationPlaintextOverrides(account)[peer] !== true) {
    throw new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO protection is not ready')
  }
}
