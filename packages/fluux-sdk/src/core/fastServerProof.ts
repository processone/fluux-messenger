import { xml, type Element, type FastAuthArgs, type FastAuthenticateArgs, type FastModule, type SaslFactory } from '@xmpp/client'

const SASL2 = 'urn:xmpp:sasl:2'

type Proof = 'missing' | 'wrong'

/**
 * A FAST success the client refused: the server did not prove it holds the
 * token. The message avoids the words that make classifyConnectionError report
 * a wrong password: the password was never tried.
 */
export class FastServerProofError extends Error {
  constructor(readonly proof: Proof, readonly tokenRemoved = true) {
    super(`The server did not prove it knows this device's sign-in token (${proof} FAST responder proof)`
      + (tokenRemoved ? '' : '. The token could not be removed from this device'))
    this.name = 'FastServerProofError'
  }
}

interface HashedTokenMechanism {
  final?: (data: string) => Promise<void>
}

/** One FAST exchange on a client, from its <authenticate/> until its proof verified or was refused. */
interface Exchange {
  verified: boolean
  refusal: Proof | null
  /** Settles only by rejecting, when the exchange is refused while it waits on the server. */
  refused: Promise<never>
  refuse(proof: Proof): void
  afterVerified: (() => void)[]
}

const exchanges = new WeakMap<object, Exchange>()

/**
 * Accept a FAST (XEP-0484) success only when its HT responder message verifies
 * (draft-schmaus-kitten-sasl-ht §3.3.1: the initiator MUST verify it).
 *
 * xmpp.js 0.14 calls the mechanism's `final` only when the success carries
 * additional-data, decodes that data first, and applies the authorization
 * identifier and inline Bind 2, Stream Management and token children right
 * after it. When the exchange throws, `fast.auth` emits the error and starts a
 * password exchange on the same stream. Here a missing, undecodable or wrong
 * proof instead makes `fast.auth` throw FastServerProofError before any child
 * of the success is applied, with no password sent. The stored token is
 * deleted, so the next sign-in uses the password instead of being refused
 * again; the error says when the token could not be removed.
 */
export function requireFastServerProof(fast: FastModule): void {
  const auth = fast.auth.bind(fast)
  fast.auth = async (args: FastAuthArgs) => {
    const entity = args.entity
    let exchange: Exchange | undefined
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
      authenticate: (inner) => {
        exchange = startExchange(entity)
        return authenticateWithProof(args.authenticate, { ...inner, entity }, exchange)
      },
    })
    if (exchange?.refusal) throw new FastServerProofError(exchange.refusal, await removeToken(fast))
    return accepted
  }
}

/**
 * Runs `action` once this client's FAST exchange verified the server's proof,
 * before xmpp.js applies the success, or now when no exchange waits for a
 * proof. A refused exchange drops it.
 */
export function afterFastProof(entity: object, action: () => void): void {
  const exchange = exchanges.get(entity)
  if (!exchange || exchange.verified) action()
  else if (!exchange.refusal) exchange.afterVerified.push(action)
}

/**
 * For a client reporting itself signed in or resumed: while its FAST exchange
 * has not verified the server's proof, that report did not come from a proven
 * server, so the exchange is refused as missing its proof and the caller must
 * ignore the report. Returns whether it was refused.
 */
export function refuseUnverifiedSignIn(entity: object): boolean {
  const exchange = exchanges.get(entity)
  if (!exchange || exchange.verified) return false
  exchange.refuse('missing')
  return true
}

function startExchange(entity: object): Exchange {
  let reject!: (error: FastServerProofError) => void
  const exchange: Exchange = {
    verified: false,
    refusal: null,
    refused: new Promise<never>((_, onRefused) => { reject = onRefused }),
    refuse(proof) {
      exchange.refusal ??= proof
      exchange.afterVerified = []
      reject(new FastServerProofError(exchange.refusal))
    },
    afterVerified: [],
  }
  exchanges.set(entity, exchange)
  return exchange
}

/** Deletes the stored token and reads it back: a failing storage adapter can leave it in place. */
async function removeToken(fast: FastModule): Promise<boolean> {
  try {
    await fast.deleteToken()
    return !(await fast.fetchToken())
  } catch {
    return false
  }
}

async function authenticateWithProof(
  authenticate: FastAuthArgs['authenticate'],
  args: FastAuthenticateArgs,
  exchange: Exchange,
): Promise<void> {
  const { entity, saslFactory } = args
  let success = false
  let missing = false
  const factory: SaslFactory = {
    create(names) {
      const mechanism = saslFactory.create(names) as HashedTokenMechanism | null
      if (!mechanism) return mechanism
      const verify = mechanism.final?.bind(mechanism)
      mechanism.final = async (data) => {
        if (missing || !verify) exchange.refuse('missing')
        else {
          try {
            await verify(data)
          } catch {
            exchange.refuse('wrong')
          }
        }
        // Also set when the exchange was refused while verify was running.
        if (exchange.refusal) throw new FastServerProofError(exchange.refusal)
        exchange.verified = true
        for (const action of exchange.afterVerified.splice(0)) action()
      }
      return mechanism
    },
  }
  // Registered before the SASL2 exchange's own listener, which xmpp.js adds
  // once the <authenticate/> is sent. The placeholder goes first because
  // xmpp.js reads the first additional-data child; it makes xmpp.js call
  // `final`, which refuses the success before any of its children is read.
  const onNonza = (element: Element) => {
    if (!element.is('success', SASL2)) return
    success = true
    if (element.getChildText('additional-data')) return
    missing = true
    element.children.unshift(xml('additional-data', {}, 'AA=='))
  }
  entity.on('nonza', onNonza)
  try {
    const exchanged = authenticate({ ...args, saslFactory: factory })
    // Once refused, nothing waits for the SASL2 exchange; a success arriving
    // later still reaches `final`, which refuses it again.
    exchanged.catch(() => {})
    await Promise.race([exchanged, exchange.refused])
  } catch (error) {
    // Whatever failed between the success and its verified proof, such as
    // additional-data that is not base64, the success is refused.
    if (success && !exchange.verified) exchange.refuse('wrong')
    if (exchange.refusal) throw new FastServerProofError(exchange.refusal)
    // The server refused the token: the password exchange that follows on this
    // stream is not a FAST one.
    exchanges.delete(entity)
    throw error
  } finally {
    entity.removeListener('nonza', onNonza)
  }
}
