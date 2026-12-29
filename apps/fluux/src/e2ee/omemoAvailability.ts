import { platform } from '@/platform'

export type OmemoAvailability = 'available' | 'unsupported-platform' | 'flatpak-btrfs' | 'flatpak-filesystem-unknown' | 'unavailable'

export function supportsOmemoEndpoint(): boolean {
  const { shell, os } = platform()
  return shell === 'desktop' || (shell === 'mobile' && (os === 'android' || os === 'ios'))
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
