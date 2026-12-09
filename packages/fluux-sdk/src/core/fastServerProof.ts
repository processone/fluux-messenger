import { ConnectionError } from './modules/transportErrors'
import { xml, type Client, type Element, type FastAuthArgs, type FastAuthenticateArgs, type FastModule, type SaslFactory } from '@xmpp/client'
import { SASL_CONDITIONS } from './modules/authentication'

const SASL = 'urn:ietf:params:xml:ns:xmpp-sasl'
const SASL2 = 'urn:xmpp:sasl:2'
const STREAM = 'http://etherx.jabber.org/streams'
/** The failures for which xmpp.js's FAST module drops the token and goes on with the password on the same stream. */
const DECLINED_TOKEN = ['not-authorized', 'credentials-expired']
/** The failure after which the SDK keeps the token: the server could not check it then, which does not say it is wrong. */
const TOKEN_KEPT = 'temporary-auth-failure'

/**
 * The most a FAST exchange holds of what the server sends behind its success
 * while the proof is checked. It is above ejabberd's default limit of 5000
 * unacknowledged stanzas (max_ack_queue), which the server may send again right
 * behind a resumption, so a valid resumption fits.
 */
export const FAST_HOLD_LIMIT = 10_000

/**
 * The most characters of XML those held elements may take, serialized: 5000
 * resent stanzas fit at about 6,700 characters each, several times the size of
 * a chat message as ejabberd resends it.
 */
export const FAST_HOLD_SIZE = 32 * 1024 * 1024

type Proof = 'missing' | 'wrong'

/**
 * A FAST success the client refused: the server did not prove it holds the
 * token. This is not a credential rejection: the password was never tried.
 */
export class FastServerProofError extends ConnectionError {
  constructor(readonly proof: Proof, readonly tokenRemoved = true) {
    super(`The server did not prove it knows this device's sign-in token (${proof} FAST responder proof)`
      + (tokenRemoved ? '' : '. The token could not be removed from this device'), 'unknown')
    this.name = 'FastServerProofError'
  }
}

/**
 * The server answered a FAST sign-in with a failure other than declining the
 * token, such as `aborted`. The sign-in ends there, without the password, and
 * the stored token is deleted, so the next sign-in uses the password. After
 * `temporary-auth-failure` the token is kept instead, so the next sign-in can
 * use it again once the server recovers, and `tokenRemoved` is false.
 * `condition` is the SASL condition the server gave, or null for none the SDK
 * knows. As for FastServerProofError, the message never says the password was wrong.
 */
export class FastTokenFailureError extends ConnectionError {
  constructor(readonly condition: string | null, readonly tokenRemoved = true) {
    super(`The server ended the sign-in with this device's token (${condition ?? 'no known reason'})`
      + (tokenRemoved || condition === TOKEN_KEPT ? '' : '. The token could not be removed from this device'), 'unknown')
    this.name = 'FastTokenFailureError'
  }
}

/**
 * A FAST sign-in whose stream ended, or whose client the SDK discarded, before
 * it was over. Nothing it did counts, and with its stream gone there is no
 * failure to report.
 */
export class FastExchangeEndedError extends Error {
  constructor() {
    super('The stream of this FAST sign-in ended')
    this.name = 'FastExchangeEndedError'
  }
}

interface HashedTokenMechanism {
  final?: (data: string) => Promise<void>
}

type FastExchangeState =
  | { phase: 'preparing' }
  | { phase: 'awaiting-reply' }
  | { phase: 'verifying-proof'; success: Element; missing: boolean }
  | { phase: 'verified'; success: Element }
  | { phase: 'failure-received'; failure: Element }
  | { phase: 'failed'; failure: Element }
  | { phase: 'refused'; proof: Proof }
  | { phase: 'retired' }

/** One FAST exchange on a client, from its request until its proof verifies or it ends. */
class FastExchange {
  private current: FastExchangeState = { phase: 'preparing' }
  private rejectEnded!: (error: Error) => void
  /** Rejects when a refusal or retirement overtakes the pending SASL2 exchange. */
  readonly ended = new Promise<never>((_, reject) => { this.rejectEnded = reject })
  /** What arrived behind the success, withheld until its proof and inline children are applied. */
  held: Element[] = []
  /** Characters of serialized XML in `held`. */
  heldSize = 0
  afterVerified: (() => void)[] = []

  get state(): Readonly<FastExchangeState> {
    return this.current
  }

  requestSent(): void {
    if (this.current.phase === 'preparing') this.current = { phase: 'awaiting-reply' }
  }

  receiveSuccess(success: Element, missing: boolean): boolean {
    if (this.current.phase !== 'awaiting-reply') return false
    this.current = { phase: 'verifying-proof', success, missing }
    return true
  }

  receiveFailure(failure: Element): void {
    if (this.current.phase === 'awaiting-reply') this.current = { phase: 'failure-received', failure }
  }

  proofVerified(): void {
    if (this.current.phase !== 'verifying-proof') throw new FastExchangeEndedError()
    this.current = { phase: 'verified', success: this.current.success }
    for (const action of this.afterVerified.splice(0)) {
      this.assertVerified()
      action()
    }
    this.assertVerified()
  }

  private assertVerified(): void {
    if (this.current.phase !== 'verified') throw new FastExchangeEndedError()
  }

  failSignIn(): void {
    if (this.current.phase === 'failure-received') this.current = { phase: 'failed', failure: this.current.failure }
  }

  refuse(proof: Proof): void {
    switch (this.current.phase) {
      case 'failure-received':
      case 'refused':
      case 'failed':
      case 'verified':
      case 'retired':
        return
      default:
        this.current = { phase: 'refused', proof }
        this.discardHeld()
        this.rejectEnded(new FastServerProofError(proof))
    }
  }

  retire(): void {
    if (this.current.phase === 'retired') return
    this.current = { phase: 'retired' }
    this.discardHeld()
    this.rejectEnded(new FastExchangeEndedError())
  }

  private discardHeld(): void {
    this.held = []
    this.heldSize = 0
    this.afterVerified = []
  }
}

const exchanges = new WeakMap<object, FastExchange>()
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
 * success or failure and a stream error, which ends the exchange first (see
 * holdUntilProof). The stored token is deleted, so the next sign-in uses the
 * password instead of being refused again; the error says when the token could
 * not be removed. A server failure other than a declined token ends the sign-in
 * the same way, with FastTokenFailureError, but keeps the token after
 * `temporary-auth-failure`. An exchange whose stream ended
 * throws FastExchangeEndedError, which the caller drops.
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
    let exchange: FastExchange | undefined
    const accepted = await auth({
      ...args,
      // fast.auth uses its entity only to emit a failed exchange and to pass it
      // on to authenticate, which gets the real client back below. What ends the
      // sign-in is thrown below instead.
      entity: {
        emit: (event: string, ...rest: unknown[]) =>
          event === 'error' && endsSignIn(rest[0]) ? true : entity.emit(event, ...rest),
      } as FastAuthArgs['entity'],
      authenticate: (inner) => {
        exchange = startExchange(entity)
        return authenticateWithProof(args.authenticate, { ...inner, entity }, exchange)
      },
    })
    if (!exchange) return accepted
    const state = exchange.state
    if (state.phase === 'refused' || state.phase === 'failed') {
      const condition = state.phase === 'failed' ? conditionName(state.failure) : null
      const tokenRemoved = condition !== TOKEN_KEPT && await removeToken(fast)
      // Unless the client was discarded meanwhile: nothing waits on its sign-in any more.
      if (exchange.state.phase !== 'retired') {
        throw state.phase === 'refused'
          ? new FastServerProofError(state.proof, tokenRemoved)
          : new FastTokenFailureError(condition, tokenRemoved)
      }
    }
    if (exchange.state.phase === 'retired') throw new FastExchangeEndedError()
    return accepted
  }
}

/**
 * Runs `action`, the SDK's own handling of `element`, now when no FAST exchange
 * is under way on this client. During an exchange it runs only for the success
 * the exchange acts on, once its proof verified and before xmpp.js applies it;
 * for any other element it never runs, and nothing of it is kept.
 */
export function afterFastProof(entity: object, element: Element, action: () => void): void {
  const exchange = exchanges.get(entity)
  if (!exchange) {
    action()
    return
  }
  const state = exchange.state
  if (state.phase !== 'verifying-proof' && state.phase !== 'verified') return
  if (element !== state.success) return
  if (state.phase === 'verified') action()
  else exchange.afterVerified.push(action)
}

/**
 * For a client reporting itself signed in or resumed: while its FAST exchange
 * has not verified the server's proof, that report did not come from a proven
 * server, so the exchange is refused as missing its proof and the caller must
 * ignore the report. Returns whether it was refused.
 */
export function refuseUnverifiedSignIn(entity: object): boolean {
  const exchange = exchanges.get(entity)
  if (!exchange || exchange.state.phase === 'verified') return false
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
 * no handler of xmpp.js or the SDK sees what a FAST exchange keeps back. A
 * stream error, before or after the success, ends the stream: it retires the
 * exchange, so nothing the server sends next counts even before the stream
 * closes, and reaches xmpp.js at once, which reports the server's reason as
 * for any stream error. Otherwise, until the success arrives only the SASL2
 * exchange's success or failure pass, once the client sent its request; one
 * sent before the request is dropped, as it answers none. Anything else, such
 * as a Stream Management acknowledgement, a stanza, a challenge or new stream
 * features, did not come from a server proven to hold the token, and refuses
 * the sign-in. What follows the success is held, then passed on in order once the
 * proof verified and xmpp.js applied the success. What follows a failure,
 * until the exchange ends, is dropped, so a stray reply can neither refuse the
 * token nor stop the password attempt that follows a declined one. After a
 * refusal, a failure that ends the sign-in or retirement everything is
 * dropped. Namespaces are compared resolved, as xmpp.js's own handlers read
 * them, so a prefixed element is no exception. An exchange ends with its
 * stream, at the server's stream close or the socket's close, whichever
 * xmpp.js reports first: one still under way then is retired, and a stream
 * xmpp.js opens next on the same client, as when the server redirects it,
 * starts with none.
 *
 * A stand-in for the client without xmpp.js's entry point is left alone.
 */
function holdUntilProof(client: Client): void {
  const target = client as unknown as { _onElement?: (element: Element) => void }
  const onElement = target._onElement
  if (typeof onElement !== 'function') return
  const dispatch = (element: Element) => onElement.call(client, element)
  dispatchers.set(client, dispatch)
  const end = () => {
    exchanges.get(client)?.retire()
    exchanges.delete(client)
  }
  client.on('close', end)
  client.on('disconnect', end)
  // xmpp.js reports each element once written, before the server can answer it.
  client.on('send', (element: Element) => {
    const exchange = exchanges.get(client)
    if (exchange && element.is('authenticate', SASL2)) exchange.requestSent()
  })
  target._onElement = (element: Element) => {
    const exchange = exchanges.get(client)
    if (!exchange) dispatch(element)
    else if (
      exchange.state.phase === 'refused'
      || exchange.state.phase === 'failed'
      || exchange.state.phase === 'retired'
    ) return
    else if (element.is('error', STREAM)) {
      exchange.retire()
      dispatch(element)
    } else if (exchange.state.phase === 'verifying-proof' || exchange.state.phase === 'verified') hold(client, exchange, element)
    // Until the exchange ends, what follows its failure answers no attempt the
    // client has open: nothing of it counts for or against the token, and once
    // the token is declined the password attempt still runs.
    else if (exchange.state.phase === 'failure-received') return
    else if (element.is('success', SASL2) || element.is('failure', SASL2)) {
      // Sent before the client's request, it answers none: the real reply still counts.
      if (exchange.state.phase !== 'awaiting-reply') return
      note(exchange, element)
      dispatch(element)
    } else exchange.refuse('missing')
  }
}

/**
 * Notes the SASL2 exchange's reply before any listener reads it, by its
 * unprefixed name as xmpp.js's exchange reads it; neither acts on a prefixed
 * reply. A success without proof gets a placeholder as its first
 * additional-data child, which xmpp.js reads: it then calls `final`, which
 * refuses the success before any of its children is read. The leftover
 * exchange of an earlier stream reads that success too, and so also stops in
 * its own `final`.
 */
function note(exchange: FastExchange, element: Element): void {
  if (namespaceOf(element) !== SASL2) return
  if (element.name === 'failure') exchange.receiveFailure(element)
  if (element.name !== 'success') return
  const missing = !element.getChildText('additional-data')
  if (exchange.receiveSuccess(element, missing) && missing) {
    element.children.unshift(xml('additional-data', {}, 'AA=='))
  }
}

function hold(client: Client, exchange: FastExchange, element: Element): void {
  // The SASL2 exchange is over, so a second success or other SASL2 element is no part of it.
  if (namespaceOf(element) === SASL2) return
  exchange.heldSize += element.toString().length
  if (exchange.held.length < FAST_HOLD_LIMIT && exchange.heldSize <= FAST_HOLD_SIZE) {
    exchange.held.push(element)
    return
  }
  exchange.retire()
  // Ending the connection, not the stream, leaves a Stream Management session
  // resumable, so the server sends again what was dropped here.
  ;(client as unknown as { socket?: { end?: () => void } | null }).socket?.end?.()
}

/** Ends a verified exchange: what the server sent after its success reaches the session in order. */
function release(entity: object, exchange: FastExchange): void {
  exchanges.delete(entity)
  const dispatch = dispatchers.get(entity)
  for (const element of exchange.held) dispatch?.(element)
}

/** The element's namespace with its prefix resolved, read through ltx's getNS, which the SDK's declaration omits. */
function namespaceOf(element: Element): string | undefined {
  return (element as Element & { getNS(): string | undefined }).getNS()
}

/**
 * A SASL failure's condition as xmpp.js reads it, its first child, only when
 * that child is in the SASL namespace. The SDK's order-tolerant wrapper,
 * which xmpp.js's dispatch goes through, already put a condition in that
 * namespace first, as ejabberd sends its text ahead of it, under its name
 * without a prefix (see putErrorConditionFirst).
 */
function conditionOf(failure: Element): Element | undefined {
  const condition = failure.children.find((child): child is Element => typeof child !== 'string')
  return condition && namespaceOf(condition) === SASL ? condition : undefined
}

/** Whether the failure declines the token, both as xmpp.js's FAST module reads it and in the SASL namespace. */
function declinesToken(failure: Element): boolean {
  const condition = conditionOf(failure)
  return !!condition && DECLINED_TOKEN.includes(condition.name)
}

function conditionName(failure: Element): string | null {
  const name = conditionOf(failure)?.name
  return name && SASL_CONDITIONS.includes(name) ? name : null
}

/** The errors with which a FAST exchange ends the sign-in, thrown again by the wrapped fast.auth. */
function endsSignIn(error: unknown): boolean {
  return error instanceof FastServerProofError || error instanceof FastTokenFailureError || error instanceof FastExchangeEndedError
}

function startExchange(entity: Client): FastExchange {
  const exchange = new FastExchange()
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
  exchange: FastExchange,
): Promise<void> {
  const { entity, saslFactory } = args
  const factory: SaslFactory = {
    create(names) {
      const mechanism = saslFactory.create(names) as HashedTokenMechanism | null
      if (!mechanism) return mechanism
      const verify = mechanism.final?.bind(mechanism)
      mechanism.final = async (data) => {
        const state = exchange.state
        if (state.phase !== 'verifying-proof' || state.missing || !verify) exchange.refuse('missing')
        else {
          try {
            await verify(data)
          } catch {
            exchange.refuse('wrong')
          }
        }
        // A refusal or retirement can overtake the asynchronous proof check.
        // Throwing stops xmpp.js before it applies the success and removes its listener.
        const result = exchange.state
        if (result.phase === 'refused') throw new FastServerProofError(result.proof)
        if (result.phase === 'retired') throw new FastExchangeEndedError()
        exchange.proofVerified()
      }
      return mechanism
    },
  }
  try {
    const exchanged = authenticate({ ...args, saslFactory: factory })
    // After a refusal or retirement nothing awaits the SASL2 exchange, whose own failure is then expected.
    exchanged.catch(() => {})
    await Promise.race([exchanged, exchange.ended])
  } catch (error) {
    throw failure(entity, exchange, error)
  }
  release(entity, exchange)
}

/** What a FAST exchange that failed throws to xmpp.js's FAST module. */
function failure(entity: object, exchange: FastExchange, error: unknown): unknown {
  if (exchange.state.phase === 'retired') return new FastExchangeEndedError()
  // Whatever failed between the success and its verified proof, such as
  // additional-data that is not base64, the success is refused.
  if (exchange.state.phase === 'verifying-proof') exchange.refuse('wrong')
  const state = exchange.state
  if (state.phase === 'refused') return new FastServerProofError(state.proof)
  // A failure the server answered with ends the sign-in unless it declines the
  // token. xmpp.js's FAST module does not read FastTokenFailureError as a
  // declined token, so it neither deletes the token nor goes on with the password.
  if (state.phase === 'failure-received' && !declinesToken(state.failure)) {
    exchange.failSignIn()
    return new FastTokenFailureError(conditionName(state.failure))
  }
  // xmpp.js's FAST module goes on with the password on this stream when the
  // server declined the token, when it never answered, as when the connection
  // failed, and when xmpp.js could not apply a verified success.
  exchanges.delete(entity)
  return error
}
