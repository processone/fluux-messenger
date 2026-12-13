import { extractTransportErrorClass } from '@fluux/sdk'

/** Why a minimum connection level refused a sign-in, as far as the person can act on it. */
export type MinimumRefusal = 'notSaved' | 'changed' | 'account' | 'endpoint' | 'invalid' | 'storage' | 'unavailable' | 'server' | 'setup'

/**
 * The SDK carries a refusal's category through its state machine and store, but not its cause,
 * so the cause is read from the text the SDK, this app and the native bridge write. Phrases are
 * matched anywhere because the SDK wraps a native start failure in its own words ("could not be
 * established: … is invalid"). Text this does not recognize gets the panel that asks to connect
 * again, never advice about the server.
 */
export function minimumRefusal(rawError: string): MinimumRefusal {
  const text = rawError.toLowerCase()
  if (text.includes('was not saved')) return 'notSaved'
  if (text.includes('level changed') || text.includes('is being saved')) return 'changed'
  // The floor is keyed on the account, so an address it cannot key (a port, a path) refuses every
  // sign-in on this device, even with No minimum; only correcting the address helps.
  if (text.includes('valid account')) return 'account'
  if (text.includes('not websocket')) return 'endpoint'
  if (text.includes('storage unavailable')) return 'storage'
  if (text.includes('invalid') || text.includes('could not be read')) return 'invalid'
  if (text.includes('native tcp connection') || text.includes('unsupported by this tls provider')
    || text.includes('cannot be configured') || text.includes('identity verification')) return 'unavailable'
  if (text.includes('not met') || text.includes('forbids') || extractTransportErrorClass(rawError) === 'minimum-level') return 'server'
  return 'setup'
}
