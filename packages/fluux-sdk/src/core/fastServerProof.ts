import { xml, type Client, type Element, type FastAuthArgs, type FastAuthenticateArgs, type FastModule, type SaslFactory } from '@xmpp/client'

const SASL2 = 'urn:xmpp:sasl:2'
const STREAM = 'http://etherx.jabber.org/streams'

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
  /** The first success xmpp.js's SASL2 exchange acts on. */
  success: Element | null
  /** What the server sent after the success, kept from xmpp.js and the SDK until the proof verifies. */
  held: Element[]
  afterVerified: { element: Element; action: () => void }[]
}

const exchanges = new WeakMap<object, Exchange>()
/** xmpp.js's own handling of an element the server sent, per client. */
const dispatchers = new WeakMap<object, (element: Element) => void>()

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
 * of the success is applied, with no password sent. Until the proof verifies,
 * xmpp.js and the SDK see nothing the server sends besides the SASL2 exchange
 * and a stream error ahead of the success (see holdUntilProof). The stored
 * token is deleted, so the next sign-in uses the password instead of being
 * refused again; the error says when the token could not be removed.
 *
 * Call it before the client connects, as xmpp.js binds its element entry
 * point when it first attaches a parser, and after any other wrapper of that
 * entry point.
 */
export function requireFastServerProof(client: Client, fast: FastModule): void {
  holdUntilProof(client)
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
 * Runs `action`, the SDK's own handling of `element`, now when no FAST exchange
 * is under way on this client. During an exchange it runs only for the success
 * the exchange accepts, once its proof verified and before xmpp.js applies it.
 */
export function afterFastProof(entity: object, element: Element, action: () => void): void {
  const exchange = exchanges.get(entity)
  if (!exchange) action()
  else if (exchange.refusal) return
  else if (!exchange.verified) exchange.afterVerified.push({ element, action })
  else if (element === exchange.success) action()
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

/**
 * Stands in front of xmpp.js's dispatch of each element the server sends, so
 * no handler of xmpp.js or the SDK sees what a FAST exchange keeps back. Until
 * the success arrives only SASL2 elements and stream errors pass: anything
 * else, such as a Stream Management acknowledgement, a stanza or new stream
 * features, did not come from a server proven to hold the token, and refuses
 * the sign-in. What follows the success is held, then passed on in order once
 * the proof verified and xmpp.js applied the success. After a refusal
 * everything is dropped. Namespaces are compared resolved, as xmpp.js's own
 * handlers read them, so a prefixed element is no exception. An exchange ends
 * with its stream: a stream xmpp.js opens next on the same client, as when the
 * server redirects it, starts with none.
 *
 * A stand-in for the client without xmpp.js's entry point is left alone.
 */
function holdUntilProof(client: Client): void {
  const target = client as unknown as { _onElement?: (element: Element) => void }
  const onElement = target._onElement
  if (typeof onElement !== 'function') return
  const dispatch = (element: Element) => onElement.call(client, element)
  dispatchers.set(client, dispatch)
  client.on('disconnect', () => exchanges.delete(client))
  target._onElement = (element: Element) => {
    const exchange = exchanges.get(client)
    if (!exchange) dispatch(element)
    else if (exchange.refusal) return
    else if (exchange.success) exchange.held.push(element)
    else if (namespaceOf(element) === SASL2 || element.is('error', STREAM)) dispatch(element)
    else exchange.refuse('missing')
  }
}

/** Ends a verified exchange: what the server sent after its success reaches the session in order. */
function release(entity: object, exchange: Exchange): void {
  endExchange(entity, exchange)
  const dispatch = dispatchers.get(entity)
  // The SASL2 exchange is over, so a second success or other SASL2 element is no part of it.
  for (const element of exchange.held) if (namespaceOf(element) !== SASL2) dispatch?.(element)
}

/** Its stream may have ended, and the client started another exchange since. */
function endExchange(entity: object, exchange: Exchange): void {
  if (exchanges.get(entity) === exchange) exchanges.delete(entity)
}

/** The element's namespace with its prefix resolved, read through ltx's getNS, which the SDK's declaration omits. */
function namespaceOf(element: Element): string | undefined {
  return (element as Element & { getNS(): string | undefined }).getNS()
}

function startExchange(entity: Client): Exchange {
  let reject!: (error: FastServerProofError) => void
  const exchange: Exchange = {
    verified: false,
    refusal: null,
    refused: new Promise<never>((_, onRefused) => { reject = onRefused }),
    refuse(proof) {
      exchange.refusal ??= proof
      exchange.held = []
      exchange.afterVerified = []
      reject(new FastServerProofError(exchange.refusal))
    },
    success: null,
    held: [],
    afterVerified: [],
  }
  exchanges.set(entity, exchange)
  return exchange
}

/** Whether the stored token is gone. A token that cannot be read back may still be stored. */
async function removeToken(fast: FastModule): Promise<boolean> {
  try {
    return (await fast.deleteToken()) !== false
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
        for (const { element, action } of exchange.afterVerified.splice(0)) {
          if (element === exchange.success) action()
        }
      }
      return mechanism
    },
  }
  // Registered before the SASL2 exchange's own listener, which xmpp.js adds
  // once the <authenticate/> is sent, and matching the success as that
  // listener does. The placeholder goes first because xmpp.js reads the first
  // additional-data child; it makes xmpp.js call `final`, which refuses the
  // success before any of its children is read.
  const onNonza = (element: Element) => {
    if (exchange.success || element.name !== 'success' || namespaceOf(element) !== SASL2) return
    exchange.success = element
    if (element.getChildText('additional-data')) return
    missing = true
    element.children.unshift(xml('additional-data', {}, 'AA=='))
  }
  entity.on('nonza', onNonza)
  try {
    const exchanged = authenticate({ ...args, saslFactory: factory })
    // After a refusal nothing awaits the SASL2 exchange, whose own failure is then expected.
    exchanged.catch(() => {})
    await Promise.race([exchanged, exchange.refused])
  } catch (error) {
    // Whatever failed between the success and its verified proof, such as
    // additional-data that is not base64, the success is refused.
    if (exchange.success && !exchange.verified) exchange.refuse('wrong')
    if (exchange.refusal) throw new FastServerProofError(exchange.refusal)
    // The server refused the token, or xmpp.js could not apply a verified
    // success, whose held followers are dropped: the password exchange that
    // follows on this stream is not a FAST one.
    endExchange(entity, exchange)
    throw error
  } finally {
    entity.removeListener('nonza', onNonza)
  }
  release(entity, exchange)
}
