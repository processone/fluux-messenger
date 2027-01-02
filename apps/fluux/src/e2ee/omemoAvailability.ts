import { platform } from '@/platform'

export type OmemoAvailability = 'available' | 'unsupported-platform' | 'flatpak-btrfs' | 'flatpak-filesystem-unknown' | 'unavailable'

export function supportsOmemoEndpoint(): boolean {
  const { shell, os } = platform()
  return shell === 'desktop' || (shell === 'mobile' && (os === 'android' || os === 'ios'))
}

/** Private room text is qualified on desktop only; phones use OMEMO for one-to-one chats. */
export function roomOmemoOffered(): boolean {
  return platform().shell === 'desktop'
}

export function isOmemoNamespace(namespace: string): boolean {
  return namespace === 'urn:xmpp:omemo:2' || namespace === 'eu.siacs.conversations.axolotl'
}

export async function getOmemoAvailability(): Promise<OmemoAvailability> {
  if (!supportsOmemoEndpoint()) return 'unsupported-platform'
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const result = await invoke<unknown>('e2ee_omemo_availability')
    return result === 'available' || result === 'flatpak-btrfs' || result === 'flatpak-filesystem-unknown'
      ? result
      : 'unavailable'
  } catch {
    return 'unavailable'
  }
}
