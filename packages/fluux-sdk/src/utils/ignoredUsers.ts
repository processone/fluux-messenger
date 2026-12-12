import type { IgnoredUser } from '../stores/ignoreStore'

export function isValidIgnoreEntry(user: IgnoredUser): boolean {
  return typeof user?.identifier === 'string' && user.identifier !== '' &&
    typeof user.displayName === 'string' && user.displayName !== ''
}
