import { xml, type Element, type FastAuthArgs, type FastAuthenticateArgs, type FastModule, type SaslFactory } from '@xmpp/client'

const SASL2 = 'urn:xmpp:sasl:2'

/**
 * A FAST success the client refused: the server did not prove it holds the
 * token. The message avoids the words that make classifyConnectionError report
 * a wrong password: the password was never tried.
 */
export class FastServerProofError extends Error {
  constructor(readonly proof: 'missing' | 'wrong') {
    super(`The server did not prove it knows this device's sign-in token (${proof} FAST responder proof)`)
    this.name = 'FastServerProofError'
  }
}

interface HashedTokenMechanism {
  final?: (data: string) => Promise<void>
}

/**
 * Accept a FAST (XEP-0484) success only when its HT responder message verifies
 * (draft-schmaus-kitten-sasl-ht §3.3.1: the initiator MUST verify it).
 *
 * xmpp.js 0.14 calls the mechanism's `final` only when the success carries
 * additional-data, and applies the authorization identifier and inline Bind 2,
 * Stream Management and token children right after it. When `final` throws,
 * `fast.auth` emits the error and starts a password exchange on the same
 * stream. Here a missing or wrong proof instead makes `fast.auth` throw
 * FastServerProofError before any child of the success is applied, with no
 * password sent. The stored token is deleted, so the next sign-in uses the
 * password instead of being refused again.
 */
export function requireFastServerProof(fast: FastModule): void {
  const auth = fast.auth.bind(fast)
  fast.auth = async (args: FastAuthArgs) => {
    const attempt: { refusal: FastServerProofError | null } = { refusal: null }
    const entity = args.entity
    const accepted = await auth({
      ...args,
      // fast.auth uses its entity only to emit a failed exchange and to pass it
      // on to authenticate, which gets the real client back below.
      entity: {
        emit: (event: string, ...rest: unknown[]) =>
          event === 'error' && rest[0] instanceof FastServerProofError
            ? true
            : entity.emit(event, ...rest),
      } as FastAuthArgs['entity'],
      authenticate: (inner) => authenticateWithProof(args.authenticate, { ...inner, entity }, attempt),
    })
    if (attempt.refusal) {
      await fast.delete()
      throw attempt.refusal
    }
    return accepted
  }
}

async function authenticateWithProof(
  authenticate: FastAuthArgs['authenticate'],
  args: FastAuthenticateArgs,
  attempt: { refusal: FastServerProofError | null },
): Promise<void> {
  const { entity, saslFactory } = args
  let missing = false
  function refuse(proof: FastServerProofError['proof']): never {
    attempt.refusal = new FastServerProofError(proof)
    throw attempt.refusal
  }
  const factory: SaslFactory = {
    create(names) {
      const mechanism = saslFactory.create(names) as HashedTokenMechanism | null
      if (!mechanism) return mechanism
      const verify = mechanism.final?.bind(mechanism)
      mechanism.final = async (data) => {
        if (missing || !verify) refuse('missing')
        try {
          await verify(data)
        } catch {
          refuse('wrong')
        }
      }
      return mechanism
    },
  }
  // Registered before the SASL2 exchange's own listener, which xmpp.js adds
  // once the <authenticate/> is sent. The placeholder goes first because
  // xmpp.js reads the first additional-data child; it makes xmpp.js call
  // `final`, which refuses the success before any of its children is read.
  const onNonza = (element: Element) => {
    if (!element.is('success', SASL2) || element.getChildText('additional-data')) return
    missing = true
    element.children.unshift(xml('additional-data', {}, 'AA=='))
  }
  entity.on('nonza', onNonza)
  try {
    await authenticate({ ...args, saslFactory: factory })
  } finally {
    entity.removeListener('nonza', onNonza)
  }
}
