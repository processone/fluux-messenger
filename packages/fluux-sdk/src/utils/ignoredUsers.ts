export function isValidIgnoreEntry(user: { identifier?: unknown; displayName?: unknown } | null | undefined): boolean {
  return typeof user?.identifier === 'string' && user.identifier !== '' &&
    typeof user.displayName === 'string' && user.displayName !== ''
}
