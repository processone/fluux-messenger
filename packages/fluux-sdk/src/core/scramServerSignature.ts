import type { Client, Element } from '@xmpp/client'

const NS_SASL = 'urn:ietf:params:xml:ns:xmpp-sasl'
const NS_SASL2 = 'urn:xmpp:sasl:2'
const NS_STREAM = 'http://etherx.jabber.org/streams'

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
 * One SCRAM exchange. It delegates to the installed mechanism, which parses the
 * server-final message but never compares it; `settle()` compares it, and is fed
 * only by the element check below.
 */
class VerifiedScram {
  readonly name: string
  readonly clientFirst: boolean
  private mech: InstalledScram | null
  private outcome: 'pending' | 'verified' | ScramServerVerificationError = 'pending'

  constructor(mech: InstalledScram) {
    this.mech = mech
    this.name = mech.name
    this.clientFirst = mech.clientFirst
  }

  response(credentials: Record<string, unknown>): unknown {
    return this.installed().response(credentials)
  }

  challenge(challenge: string): this {
    if (this.outcome instanceof ScramServerVerificationError) throw this.outcome
    // After the client proof, a challenge can only carry the server-final message
    // (RFC 6120 §6.3.10 lets a server send it this way, then an empty success),
    // and the element check has already compared it.
    if (!this.awaitsServerFinal()) this.installed().challenge(challenge)
    return this
  }

  awaitsServerFinal(): boolean {
    return this.mech?._stage === 'final'
  }

  /** Compare a server-final message, or note a success that carried none. A failure is final. */
  settle(serverFinal: string | null): void {
    if (this.outcome instanceof ScramServerVerificationError) return
    if (serverFinal !== null) this.outcome = this.compare(serverFinal)
    else if (this.outcome === 'pending') this.outcome = new ScramServerVerificationError('missing', this.name)
  }

  error(): ScramServerVerificationError | null {
    if (this.outcome === 'verified') return null
    return this.outcome === 'pending' ? new ScramServerVerificationError('missing', this.name) : this.outcome
  }

  /** Drop the installed mechanism, which holds keys derived from the password. */
  retire(): void {
    this.mech = null
  }

  private installed(): InstalledScram {
    if (!this.mech) throw new Error(`${this.name} exchange already finished`)
    return this.mech
  }

  private compare(serverFinal: string): 'verified' | ScramServerVerificationError {
    const first = serverFinal.split(',')[0]
    if (first.startsWith('e=')) return new ScramServerVerificationError('server-error', this.name, first.slice(2))
    if (!first.startsWith('v=')) return new ScramServerVerificationError('missing', this.name)
    // Unset before the client proof: no signature can match a success sent that early.
    const expected = this.mech?._serverSignature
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

function isSasl(element: Element, name: string): boolean {
  return element.is(name, NS_SASL) || element.is(name, NS_SASL2)
}

function offersSignIn(element: Element): boolean {
  return element.is('features', NS_STREAM)
    && !!(element.getChild('mechanisms', NS_SASL) || element.getChild('authentication', NS_SASL2))
}

export interface ScramServerCheck {
  /**
   * Start this connection's sign-in exchange. Throws when one is already running:
   * a connection signs in once.
   */
  begin(): void
  /**
   * Throw when this sign-in used SCRAM and the server did not prove it knows the
   * password. xmpp.js finishes on any success, so call this before acting on it.
   */
  assertVerified(): void
}

/**
 * Make sign-ins on this client verify the SCRAM server signature, and dispatch
 * nothing but the sign-in itself until it is accepted.
 *
 * xmpp.js 0.14 never compares the SCRAM server-final message: legacy SASL ignores
 * the success data, and SASL2 calls a mechanism's `final()` only when the success
 * carries additional data, which the installed SCRAM mechanism lacks anyway. SASL2
 * also runs the success's inline features (Bind 2, FAST token, Stream Management)
 * before the credentials callback regains control. Nor does xmpp.js wait for a
 * sign-in before it binds a resource, resumes or acknowledges Stream Management,
 * or hands stanzas to their handlers.
 *
 * So the check runs on each element before xmpp.js reads it. Until a success is
 * accepted on this connection, only the first offer of a sign-in, SASL and SASL2
 * negotiation, and stream errors get through. A SCRAM success is accepted only
 * when its server-final message, or one sent as a last challenge, proves the
 * server knows the password. A refused success reaches xmpp.js emptied, so it acts
 * on no inline feature, and nothing the server sends after it is processed. The
 * caller then refuses the sign-in with `assertVerified()`, before the legacy
 * stream restart. Install it before the client starts, after every element hook
 * that dispatches elements itself, so those run behind it.
 */
export function installScramServerCheck(client: Client): ScramServerCheck {
  let state: 'signing-in' | 'signed-in' | 'refused' = 'signing-in'
  let offered = false
  /** The sign-in exchange in progress, and its SCRAM mechanism once xmpp.js creates one. */
  let exchange: { scram: VerifiedScram | null } | null = null
  let refusal: ScramServerVerificationError | null = null

  const finish = (scram: VerifiedScram | null): ScramServerVerificationError | null => {
    const error = scram?.error() ?? null
    scram?.retire()
    exchange = null
    if (error) {
      refusal = error
      state = 'refused'
    }
    return error
  }

  // A new connection, or the end of this one: whatever the server sends next
  // belongs to a stream that signs in afresh.
  const startOver = () => {
    exchange?.scram?.retire()
    state = 'signing-in'
    offered = false
    exchange = null
    refusal = null
  }
  client.on('connecting', startOver)
  client.on('disconnect', startOver)

  const factory = client.saslFactory
  const create = factory.create.bind(factory)
  factory.create = (mechanisms) => {
    const mech = create(mechanisms)
    if (!isScram(mech)) return mech
    exchange ??= { scram: null }
    if (exchange.scram) throw new Error('SASL: a SCRAM exchange is already in progress')
    exchange.scram = new VerifiedScram(mech)
    return exchange.scram
  }

  /** Whether the element is dispatched at all before the sign-in is accepted. */
  const negotiates = (element: Element): boolean => {
    if (element.is('error', NS_STREAM)) return true
    if (element.is(element.name, NS_SASL) || element.is(element.name, NS_SASL2)) return true
    if (offered || !offersSignIn(element)) return false
    offered = true
    return true
  }

  const target = client as unknown as { _onElement?: (element: Element) => unknown }
  const onElement = target._onElement
  if (typeof onElement === 'function') {
    target._onElement = function (this: unknown, element: Element) {
      if (state === 'refused') return
      if (state === 'signing-in') {
        if (!negotiates(element)) return
        if (isSasl(element, 'success')) {
          // No sign-in is running for it to complete.
          if (!exchange) return
          const scram = exchange.scram
          scram?.settle(successData(element))
          if (finish(scram)) element.children = []
          else state = 'signed-in'
        } else if (isSasl(element, 'challenge') && exchange?.scram?.awaitsServerFinal()) {
          const scram = exchange.scram
          scram.settle(decodeBase64(element.text().trim()) ?? '')
          // A verified exchange stays open for the empty success that follows.
          if (scram.error()) finish(scram)
        } else if (isSasl(element, 'failure')) {
          exchange?.scram?.retire()
        }
      }
      return onElement.call(this, element)
    }
  }

  return {
    begin() {
      if (exchange) throw new Error('SASL: a sign-in is already in progress on this connection')
      exchange = { scram: null }
    },
    assertVerified() {
      if (refusal) throw refusal
      // A success the element check never saw does not prove anything.
      const pending = exchange?.scram
      if (pending) throw pending.error() ?? new ScramServerVerificationError('missing', pending.name)
    },
  }
}
