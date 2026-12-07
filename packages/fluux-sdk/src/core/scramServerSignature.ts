import type { Client, Element } from '@xmpp/client'

const NS_SASL = 'urn:ietf:params:xml:ns:xmpp-sasl'
const NS_SASL2 = 'urn:xmpp:sasl:2'

/** RFC 5802 §7 server-error-value names. Any other value is server text and is not repeated. */
const SERVER_ERRORS = new Set([
  'invalid-encoding', 'extensions-not-supported', 'invalid-proof', 'channel-bindings-dont-match',
  'server-does-support-channel-binding', 'channel-binding-not-supported',
  'unsupported-channel-binding-type', 'unknown-user', 'invalid-username-encoding', 'no-resources',
  'other-error',
])

export type ScramServerFailure = 'missing' | 'mismatch' | 'server-error'

/**
 * The server accepted a SCRAM sign-in without proving it knows the password
 * (RFC 5802 §5: the client MUST verify the server signature).
 */
export class ScramServerVerificationError extends Error {
  constructor(readonly failure: ScramServerFailure, mechanism: string, serverError?: string) {
    const detail = failure === 'missing' ? `${mechanism} server signature missing`
      : failure === 'mismatch' ? `${mechanism} server signature did not match`
        : `${mechanism} server error: ${serverError && SERVER_ERRORS.has(serverError) ? serverError : 'unrecognized'}`
    super(`The server did not prove it knows the account password (${detail})`)
    this.name = 'ScramServerVerificationError'
  }
}

/** The fields of the installed sasl-scram-sha-1 mechanism this check relies on. */
interface InstalledScram {
  name: string
  clientFirst: boolean
  response(credentials: Record<string, unknown>): unknown
  challenge(challenge: string): unknown
  /** 'initial', then 'challenge' after the client-first message, then 'final' once the proof is computed. */
  _stage?: string
  /** HMAC(ServerKey, AuthMessage), computed with the client proof. */
  _serverSignature?: Uint8Array
}

function isScram(mech: unknown): mech is InstalledScram {
  return !!mech && typeof mech === 'object' && 'name' in mech
    && typeof mech.name === 'string' && mech.name.startsWith('SCRAM-')
}

function decodeBase64(text: string): string | null {
  try {
    return atob(text)
  } catch {
    return null
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/**
 * Delegates the exchange to the installed mechanism and checks its server-final
 * message, which that mechanism parses but never compares.
 */
class VerifiedScram {
  readonly name: string
  readonly clientFirst: boolean
  private outcome: 'pending' | 'verified' | ScramServerVerificationError = 'pending'

  constructor(private readonly mech: InstalledScram) {
    this.name = mech.name
    this.clientFirst = mech.clientFirst
  }

  response(credentials: Record<string, unknown>): unknown {
    return this.mech.response(credentials)
  }

  challenge(challenge: string): this {
    // After the client proof, a challenge can only carry the server-final message:
    // RFC 6120 §6.3.10 lets a server send it this way, followed by an empty success.
    if (this.mech._stage === 'final') this.check(challenge)
    else this.mech.challenge(challenge)
    return this
  }

  /** @xmpp/sasl2 calls this with a success's additional data, and only when there is some. */
  final(serverFinal: string): void {
    this.check(serverFinal)
  }

  /** Close the exchange on a success, with its additional data if it carried any. */
  settle(serverFinal: string | null): ScramServerVerificationError | null {
    if (serverFinal !== null) this.verify(serverFinal)
    else if (this.outcome === 'pending') this.outcome = new ScramServerVerificationError('missing', this.name)
    return this.error()
  }

  error(): ScramServerVerificationError | null {
    if (this.outcome === 'verified') return null
    return this.outcome === 'pending' ? new ScramServerVerificationError('missing', this.name) : this.outcome
  }

  private check(serverFinal: string): void {
    this.verify(serverFinal)
    const error = this.error()
    if (error) throw error
  }

  /** A failure is final: a later correct signature does not undo it. */
  private verify(serverFinal: string): void {
    if (this.outcome instanceof ScramServerVerificationError) return
    this.outcome = this.compare(serverFinal)
  }

  private compare(serverFinal: string): 'verified' | ScramServerVerificationError {
    const first = serverFinal.split(',')[0]
    if (first.startsWith('e=')) return new ScramServerVerificationError('server-error', this.name, first.slice(2))
    if (!first.startsWith('v=')) return new ScramServerVerificationError('missing', this.name)
    // Unset before the client proof: no signature can match a success sent that early.
    const expected = this.mech._serverSignature
    const received = decodeBase64(first.slice(2))
    if (!expected || received === null) return new ScramServerVerificationError('mismatch', this.name)
    const bytes = Uint8Array.from(received, ch => ch.charCodeAt(0))
    return sameBytes(bytes, expected) ? 'verified' : new ScramServerVerificationError('mismatch', this.name)
  }
}

/**
 * Additional data of a success: the SASL text or the SASL2 element, '=' and empty
 * meaning none. Undecodable data carries no usable signature, so it reads as empty.
 */
function successData(element: Element): string | null {
  const text = element.is('success', NS_SASL)
    ? element.text()
    : element.getChild('additional-data')?.text() ?? ''
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === '=') return null
  return decodeBase64(trimmed) ?? ''
}

export interface ScramServerCheck {
  /** Start a sign-in: forget the SCRAM exchange of any earlier one on this client. */
  begin(): void
  /**
   * Throw when this sign-in used SCRAM and the server did not prove it knows the
   * password. xmpp.js finishes on any success, so call this before acting on it.
   */
  assertVerified(): void
}

/**
 * Make SCRAM sign-ins on this client verify the server signature.
 *
 * xmpp.js 0.14 never compares the server-final message: legacy SASL ignores the
 * success data, and SASL2 calls the mechanism's `final()` only when the success
 * carries additional data, which the installed SCRAM mechanism lacks anyway.
 * SASL2 also runs the success's inline features (Bind 2, FAST token, Stream
 * Management) before the credentials callback regains control.
 *
 * So the check runs on the element itself, before xmpp.js reads it: an
 * unverified success reaches xmpp.js emptied, so it acts on no inline feature,
 * and nothing else this server sends on the stream is processed. The caller
 * then refuses the sign-in with `assertVerified()`, before the legacy stream
 * restart. Install it before the client starts.
 */
export function installScramServerCheck(client: Client): ScramServerCheck {
  let current: VerifiedScram | null = null
  let refused = false

  const factory = client.saslFactory
  const create = factory.create.bind(factory)
  factory.create = (mechanisms) => {
    const mech = create(mechanisms)
    if (!isScram(mech)) return mech
    current = new VerifiedScram(mech)
    return current
  }

  const target = client as unknown as { _onElement?: (element: Element) => unknown }
  const onElement = target._onElement
  if (typeof onElement === 'function') {
    target._onElement = function (this: unknown, element: Element) {
      if (refused) return
      if (current && (element.is('success', NS_SASL) || element.is('success', NS_SASL2))) {
        if (current.settle(successData(element))) {
          refused = true
          element.children = []
        }
      }
      return onElement.call(this, element)
    }
  }

  return {
    begin() {
      current = null
    },
    assertVerified() {
      const error = current?.error()
      if (error) throw error
    },
  }
}
