/**
 * Room addresses typed in the Join Room form. A room name typed with no MUC
 * service, or with nothing after its `@`, joins on the account's own service.
 */

// RFC 7622 §3.3.1 forbids these in a localpart; whitespace is not allowed
// either. A completed name keeps none of them: with a `/` in it, the service
// added after the name would land in the resource and the join would go to the
// text before the `/`.
const INVALID_ROOM_NAME_CHARS = /[\s"&'/:<>@]/

function splitTypedAddress(input: string): { local: string; service: string } {
  const trimmed = input.trim()
  const at = trimmed.indexOf('@')
  if (at === -1) return { local: trimmed, service: '' }
  return { local: trimmed.slice(0, at).trim(), service: trimmed.slice(at + 1).trim() }
}

/**
 * The room address to join for `input`: the input itself when it names a
 * service, otherwise its room name on `defaultService`. Null when no address
 * can be formed: no room name, a room name that is not a valid address part,
 * or no service typed and none known.
 */
export function resolveRoomAddress(input: string, defaultService: string | null): string | null {
  const { local, service } = splitTypedAddress(input)
  if (!local) return null
  if (service) return input.trim()
  if (!defaultService || INVALID_ROOM_NAME_CHARS.test(local)) return null
  return `${local}@${defaultService}`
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
