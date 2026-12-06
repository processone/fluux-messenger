import { xml, type Client, type Element, type FastAuthArgs, type FastAuthenticateArgs, type FastModule, type SaslFactory } from '@xmpp/client'

const SASL2 = 'urn:xmpp:sasl:2'
const STREAM = 'http://etherx.jabber.org/streams'
/** The failures for which xmpp.js's FAST module drops the token and goes on with the password on the same stream. */
const DECLINED_TOKEN = ['not-authorized', 'credentials-expired']

/**
 * The most a FAST exchange holds of what the server sends behind its success
 * while the proof is checked. It is above ejabberd's default limit of 5000
 * unacknowledged stanzas (max_ack_queue), which the server may send again right
 * behind a resumption, so a valid resumption fits.
 */
export const FAST_HOLD_LIMIT = 10_000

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
  /**
   * Its stream ended, or the SDK discarded the client, before the exchange was
   * over: nothing it still does counts, and the token is neither saved nor removed.
   */
  retired: boolean
  /** Settles only by rejecting, when the exchange is refused or retired while it waits on the server. */
  ended: Promise<never>
  refuse(proof: Proof): void
  retire(): void
  /** The first success xmpp.js's SASL2 exchange acts on. */
  success: Element | null
  /** Whether the server answered with a SASL2 failure. */
  failed: boolean
  /** The server's failure the sign-in ends with, instead of going on with the password. */
  fatal: unknown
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
 * xmpp.js and the SDK see nothing the server sends besides the SASL2 exchange's
 * success or failure and a stream error ahead of the success (see
 * holdUntilProof). The stored token is deleted, so the next sign-in uses the
 * password instead of being refused again; the error says when the token could
 * not be removed. A server failure other than a declined token ends the sign-in
 * with that failure, also without the password.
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
      // on to authenticate, which gets the real client back below. The errors
      // kept from it are thrown below instead, ending the sign-in.
      entity: {
        emit: (event: string, ...rest: unknown[]) =>
          event === 'error' && (rest[0] instanceof FastServerProofError || (exchange?.fatal !== undefined && rest[0] === exchange.fatal))
            ? true
            : entity.emit(event, ...rest),
      } as FastAuthArgs['entity'],
      authenticate: (inner) => {
        exchange = startExchange(entity)
        return authenticateWithProof(args.authenticate, { ...inner, entity }, exchange)
      },
    })
    if (exchange?.refusal) throw new FastServerProofError(exchange.refusal, await removeToken(fast))
    if (exchange?.fatal !== undefined) throw exchange.fatal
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
  else if (exchange.refusal || exchange.retired) return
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
 * For a client the SDK discards: a FAST exchange still under way on it ends as
 * when its stream ends, and what the client still reads is dropped.
 */
export function retireFastExchange(client: object): void {
  exchanges.get(client)?.retire()
}

/**
 * Stands in front of xmpp.js's dispatch of each element the server sends, so
 * no handler of xmpp.js or the SDK sees what a FAST exchange keeps back. Until
 * the success arrives only the SASL2 exchange's success or failure and stream
 * errors pass: anything else, such as a Stream Management acknowledgement, a
 * stanza, a challenge or new stream features, did not come from a server
 * proven to hold the token, and refuses the sign-in. What follows the success
 * is held, then passed on in order once the proof verified and xmpp.js applied
 * the success. After a refusal or retirement everything is dropped. Names and
 * namespaces are compared resolved, as xmpp.js's own handlers read them, so a
 * prefixed element is no exception. An exchange ends with its stream: one
 * still under way then is retired, and a stream xmpp.js opens next on the same
 * client, as when the server redirects it, starts with none.
 *
 * A stand-in for the client without xmpp.js's entry point is left alone.
 */
function holdUntilProof(client: Client): void {
  const target = client as unknown as { _onElement?: (element: Element) => void }
  const onElement = target._onElement
  if (typeof onElement !== 'function') return
  const dispatch = (element: Element) => onElement.call(client, element)
  dispatchers.set(client, dispatch)
  client.on('disconnect', () => {
    exchanges.get(client)?.retire()
    exchanges.delete(client)
  })
  target._onElement = (element: Element) => {
    const exchange = exchanges.get(client)
    if (!exchange) dispatch(element)
    else if (exchange.refusal || exchange.retired) return
    else if (exchange.success) hold(client, exchange, element)
    else if (element.is('success', SASL2) || element.is('failure', SASL2) || element.is('error', STREAM)) dispatch(element)
    else exchange.refuse('missing')
  }
}

function hold(client: Client, exchange: Exchange, element: Element): void {
  // The SASL2 exchange is over, so a second success or other SASL2 element is no part of it.
  if (namespaceOf(element) === SASL2) return
  if (exchange.held.length < FAST_HOLD_LIMIT) {
    exchange.held.push(element)
    return
  }
  exchange.retire()
  // Ending the connection, not the stream, leaves a Stream Management session
  // resumable, so the server sends again what was dropped here.
  ;(client as unknown as { socket?: { end?: () => void } | null }).socket?.end?.()
}

/** Ends a verified exchange: what the server sent after its success reaches the session in order. */
function release(entity: object, exchange: Exchange): void {
  exchanges.delete(entity)
  const dispatch = dispatchers.get(entity)
  for (const element of exchange.held) dispatch?.(element)
}

/** The element's namespace with its prefix resolved, read through ltx's getNS, which the SDK's declaration omits. */
function namespaceOf(element: Element): string | undefined {
  return (element as Element & { getNS(): string | undefined }).getNS()
}

function startExchange(entity: Client): Exchange {
  let reject!: (error: Error) => void
  const exchange: Exchange = {
    verified: false,
    refusal: null,
    retired: false,
    ended: new Promise<never>((_, onEnded) => { reject = onEnded }),
    refuse(proof) {
      exchange.refusal ??= proof
      exchange.held = []
      exchange.afterVerified = []
      reject(new FastServerProofError(exchange.refusal))
    },
    retire() {
      exchange.retired = true
      exchange.held = []
      exchange.afterVerified = []
      reject(new Error('The stream of this FAST exchange ended'))
    },
    success: null,
    failed: false,
    fatal: undefined,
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

/** Whether `error` is one xmpp.js's FAST module reads as the server declining the token. */
function declinesToken(error: unknown): boolean {
  const { name, condition } = (error ?? {}) as { name?: unknown; condition?: unknown }
  return name === 'SASLError' && DECLINED_TOKEN.includes(condition as string)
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
        // Also set when the exchange was refused or retired while verify was
        // running. Throwing stops xmpp.js's SASL2 exchange before it applies
        // the success, and removes its listener.
        if (exchange.refusal) throw new FastServerProofError(exchange.refusal)
        if (exchange.retired) throw new Error('The stream of this FAST exchange ended')
        exchange.verified = true
        for (const { element, action } of exchange.afterVerified.splice(0)) {
          if (element === exchange.success) action()
        }
      }
      return mechanism
    },
  }
  // Placed ahead of every SASL2 exchange's own listener, which xmpp.js adds
  // once the <authenticate/> is sent, and matching the success as they do.
  // That includes the listener of an exchange whose stream ended: it reads the
  // next stream's success too, and the placeholder makes it call its retired
  // `final`, which stops it. The placeholder goes first because xmpp.js reads
  // the first additional-data child; it makes xmpp.js call `final`, which
  // refuses the success before any of its children is read.
  const onNonza = (element: Element) => {
    if (namespaceOf(element) !== SASL2) return
    if (element.name === 'failure') exchange.failed = true
    if (exchange.success || element.name !== 'success') return
    exchange.success = element
    if (element.getChildText('additional-data')) return
    missing = true
    element.children.unshift(xml('additional-data', {}, 'AA=='))
  }
  entity.prependListener('nonza', onNonza)
  try {
    const exchanged = authenticate({ ...args, saslFactory: factory })
    // After a refusal or retirement nothing awaits the SASL2 exchange, whose own failure is then expected.
    exchanged.catch(() => {})
    await Promise.race([exchanged, exchange.ended])
  } catch (error) {
    if (!exchange.retired) throw failure(entity, exchange, error)
  } finally {
    entity.removeListener('nonza', onNonza)
  }
  if (exchange.retired) {
    // Its stream is gone, so this sign-in goes no further, as xmpp.js's own
    // exchange does when its stream ends: no error for a stream that no longer
    // matters, and no password sent on the client's next stream.
    await new Promise<never>(() => {})
  }
  release(entity, exchange)
}

/** What a FAST exchange that failed on a stream still up throws to xmpp.js's FAST module. */
function failure(entity: object, exchange: Exchange, error: unknown): unknown {
  // Whatever failed between the success and its verified proof, such as
  // additional-data that is not base64, the success is refused.
  if (exchange.success && !exchange.verified) exchange.refuse('wrong')
  if (exchange.refusal) return new FastServerProofError(exchange.refusal)
  exchanges.delete(entity)
  // xmpp.js's FAST module then goes on with the password on this stream. That
  // stays so when the server declined the token, when it never answered, as
  // when the connection failed, and when xmpp.js could not apply a verified
  // success. Any other failure the server answered with ends the sign-in.
  if (exchange.failed && !declinesToken(error)) exchange.fatal = error
  return error
}
