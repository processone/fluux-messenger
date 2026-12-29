/**
 * Room addresses typed in the Join Room form. A room name typed with no MUC
 * service, or with nothing after its `@`, joins on the account's own service.
 */

function splitTypedAddress(input: string): { local: string; service: string } {
  const trimmed = input.trim()
  const at = trimmed.indexOf('@')
  if (at === -1) return { local: trimmed, service: '' }
  return { local: trimmed.slice(0, at).trim(), service: trimmed.slice(at + 1).trim() }
}

/**
 * The room address to join for `input`: the input itself when it names a
 * service, otherwise its room name on `defaultService`. Null when no address
 * can be formed: no room name, or no service typed and none known.
 */
export function resolveRoomAddress(input: string, defaultService: string | null): string | null {
  const { local, service } = splitTypedAddress(input)
  if (!local) return null
  if (service) return input.trim()
  return defaultService ? `${local}@${defaultService}` : null
}

/**
 * The text the form shows after the typed address to complete it with
 * `defaultService`: `@service` while no `@` is typed, the bare service after a
 * trailing `@`, and null once the input names its own service or none is known.
 */
export function defaultServiceCompletion(input: string, defaultService: string | null): string | null {
  if (!defaultService) return null
  const trimmed = input.trim()
  if (!trimmed.includes('@')) return `@${defaultService}`
  return splitTypedAddress(trimmed).service ? null : defaultService
}
