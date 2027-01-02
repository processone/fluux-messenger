import { E2EEEncryptionRequiredError, E2EEPluginError } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { loadConversationPlaintextOverrides } from '@/stores/conversationPlaintextOverrideStore'
import { loadOmemoEnabled, requiresOpenpgpCheck } from '@/stores/encryptionSettingsStore'
import { supportsOmemoEndpoint } from './omemoAvailability'
import { knownSealedAccountIdentity, resolveSealedAccountIdentity } from './sealedAccountIdentity'

export function omemoEnabledForAccount(account: string | null): boolean {
  if (!supportsOmemoEndpoint()) return false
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
  if (supportsOmemoEndpoint() && account && !knownSealedAccountIdentity(account)) {
    try {
      await resolveSealedAccountIdentity(account)
    } catch (cause) {
      throw new E2EEPluginError('transient', 'omemo-not-ready', 'The OMEMO account policy could not be resolved', cause)
    }
  }
  return omemoEnabledForAccount(account)
}

/** Called only when no OpenPGP plugin can check this contact's history. */
export function assertOpenpgpNotRequired(account: string, peer: string): void {
  try {
    if (!requiresOpenpgpCheck(account)) return
  } catch {
    // An inaccessible preference is not evidence that the account opted out.
  }
  throw new E2EEEncryptionRequiredError({ kind: 'direct', peer })
}

export function assertPlaintextWithoutE2EE(account: string, peer: string): void {
  if (loadConversationPlaintextOverrides(account)[peer] === true) return
  if (omemoEnabledForAccount(account)) {
    throw new E2EEPluginError('transient', 'omemo-not-ready', 'OMEMO protection is not ready')
  }
  assertOpenpgpNotRequired(account, peer)
}

/** The SDK's own decision for this contact: false when it would encrypt or refuse. */
export async function wouldSendPlaintext(manager: XMPPClient['e2ee'], peer: string): Promise<boolean> {
  if (!manager) return true
  const target = { kind: 'direct' as const, peer }
  // Turning encryption off for this chat already was the user's decision.
  if (manager.isForcedPlaintext(target)) return false
  try {
    if (await manager.canEncryptTo(target)) return false
    await manager.assertPlaintextPermitted(target)
    return true
  } catch {
    return false
  }
}
