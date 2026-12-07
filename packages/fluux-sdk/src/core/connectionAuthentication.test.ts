import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockStores } from './test-utils'
import { createInMemoryFastTokenStorage, saveFastToken, fetchFastToken } from './fastTokenStorage'
import { classifyConnectionError } from './modules/transportErrors'
import { FAST_HOLD_LIMIT, FAST_HOLD_SIZE } from './fastServerProof'
import { SASL_AUTH_TIMEOUT_MS } from './modules/connectionTimeouts'
import { ScramServerVerificationError } from './scramServerSignature'
import { scramSha1Server } from './scramTestServer'

const JID = 'fixture@example.invalid'
const GOOD = "local-only-ô-Ł-'\"-secret"
const STALE = 'local-only-stale'
const TOKEN = { mechanism: 'HT-SHA-256-NONE', token: 'fixture-token', expiry: '2099-01-01T00:00:00Z' }
const ROTATED = { token: 'rotated-fixture-token', expiry: '2099-01-02T00:00:00Z' }

type Proof = 'valid' | 'missing' | 'wrong' | 'malformed'
/** What the server sends back for the FAST authenticate. */
type FastAnswer = 'success' | 'resumption' | 'resumed-without-success' | 'bound-without-success' | 'second-success' | 'redirected' | keyof typeof FAILURES | keyof typeof DECLINES | keyof typeof AHEAD
const NS_SM = 'urn:xmpp:sm:3'
const NS_STREAM = 'http://etherx.jabber.org/streams'
const NS_SASL2 = 'urn:xmpp:sasl:2'
const NS_SASL = 'urn:ietf:params:xml:ns:xmpp-sasl'
const UNCONFIRMED = xml('message', { to: 'peer@example.invalid', id: 'unconfirmed-1', type: 'chat' }, xml('body', {}, 'sent before the reconnect'))

function serverShutdown() {
  return xml('error', { xmlns: NS_STREAM }, xml('system-shutdown', { xmlns: 'urn:ietf:params:xml:ns:xmpp-streams' }))
}

function peerMessage(id = 'peer-1') {
  return xml('message', { from: 'peer@example.invalid/desk', to: `${JID}/fixture-resource`, id, type: 'chat' }, xml('body', {}, 'sent while you were away'))
}

/** A SASL2 failure other than the token being declined, with the condition it carries. */
const FAILURES = {
  'failed': () => xml('aborted', { xmlns: NS_SASL }),
  'failed-without-condition': () => null,
  // xmpp.js reads a condition by its name alone, so it would take this one for a declined token.
  'declined-in-another-namespace': () => xml('not-authorized', { xmlns: 'urn:example:not-sasl' }),
  'temporarily-failed': () => xml('temporary-auth-failure', { xmlns: NS_SASL }),
}

/** The server declines the token, writing its condition under a namespace prefix, as XML allows. */
const DECLINES = {
  'declined-with-prefix': () => xml('sasl:not-authorized', { 'xmlns:sasl': NS_SASL }),
  'expired-with-prefix': () => xml('sasl:credentials-expired', { 'xmlns:sasl': NS_SASL }),
}

/** What the server sends ahead of a resumption's success. */
const AHEAD = {
  'acked-before-success': () => xml('a', { xmlns: NS_SM, h: '1' }),
  'prefixed-ack-before-success': () => xml('sm:a', { 'xmlns:sm': NS_SM, h: '1' }),
  'message-before-success': peerMessage,
  // An address xmpp.js cannot parse, as in ejabberd 26.09's error reply to <iq to='@'>.
  'unparsable-message-before-success': () => xml('message', { from: '@', to: `${JID}/fixture-resource`, id: 'bad-address', type: 'chat' }, xml('body', {}, 'x')),
  // xmpp.js counts and delivers a stanza by its name alone, whatever its namespace.
  'sasl2-message-before-success': () => xml('message', { xmlns: NS_SASL2, from: 'peer@example.invalid/desk', to: `${JID}/fixture-resource`, id: 'sasl2-message', type: 'chat' }, xml('body', {}, 'x')),
  // HT-SHA-256-NONE has no challenge; xmpp.js answers one by going on with the password.
  'challenge-before-success': () => xml('challenge', { xmlns: NS_SASL2 }),
  'shutdown-before-success': () => serverShutdown(),
  // A success with a new session, namespace-prefixed, which xmpp.js's SASL2 exchange does not read as one.
  'prefixed-success-before-success': () => {
    const prefixed = fastSuccess('missing', false)
    prefixed.name = 'sasl2:success'
    prefixed.attrs = { 'xmlns:sasl2': 'urn:xmpp:sasl:2' }
    return prefixed
  },
}

/**
 * What ejabberd 26.09 sends right behind a FAST success, before the client has
 * read it: new stream features, a message waiting for the account and a request
 * for the client's count. An acknowledgement follows them, as any server may send one.
 */
function trailingTraffic(resumption: boolean) {
  return [
    xml('features', { xmlns: NS_STREAM }, xml('sm', { xmlns: NS_SM })),
    peerMessage(),
    xml('r', { xmlns: NS_SM }),
    xml('a', { xmlns: NS_SM, h: resumption ? '1' : '0' }),
  ]
}

/** The responder message ejabberd's xmpp_sasl_fast sends: 32 raw bytes of HMAC-SHA-256(token, "Responder"). */
function responder(token: string): string {
  return createHmac('sha256', token).update('Responder').digest('base64')
}

function proofData(proof: Proof) {
  if (proof === 'missing') return []
  if (proof === 'malformed') return [xml('additional-data', {}, 'not base64!')]
  return [xml('additional-data', {}, responder(proof === 'valid' ? TOKEN.token : 'another-device-token'))]
}

/**
 * A FAST success with the inline children ejabberd 26.09 sends, in its order: a
 * new session through Bind 2, or the resumption of the hydrated one, whose `h`
 * says the server received the unconfirmed message.
 */
function fastSuccess(proof: Proof, resumption: boolean) {
  return xml('success', { xmlns: 'urn:xmpp:sasl:2' },
    xml('token', { xmlns: 'urn:xmpp:fast:0', token: ROTATED.token, expiry: ROTATED.expiry }),
    resumption
      ? xml('resumed', { xmlns: NS_SM, previd: 'previous-sm-id', h: '1' })
      : xml('bound', { xmlns: 'urn:xmpp:bind:0' },
        xml('enabled', { xmlns: NS_SM, id: 'fixture-sm-id', resume: 'true', max: '300' })),
    ...proofData(proof),
    xml('authorization-identifier', {}, `${JID}/fixture-resource`))
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks() })

async function negotiate({ token, acceptToken, password, sasl2 = true, typedJid = JID, proof = 'valid', answer = 'success', trailing = false, then, stall = false, afterDeadline = false, handshake = false, tokenDeleteFails = false, lateSuccess = false, strayAhead }: {
  token: boolean; acceptToken: boolean; password?: string; sasl2?: boolean; typedJid?: string; proof?: Proof
  answer?: FastAnswer
  /** The server sends trailingTraffic, or these elements, right behind the success, in the same read. */
  trailing?: boolean | (() => unknown[])
  /**
   * Right behind that, while the proof is checked, the server closes the stream, the
   * socket closes or the SDK discards the client (with `handshake`).
   */
  then?: 'close' | 'disconnect' | 'discard'
  /** The server answers no password authenticate; the stream ends as `then` says once one is sent. */
  stall?: boolean
  /** Then the SDK's deadline for the sign-in passes. */
  afterDeadline?: boolean
  /** Also run the SDK's connection handshake, which decides when the sign-in is ready. */
  handshake?: boolean
  /** Storage that fails to delete the token and cannot be read from then on, as a locked keychain. */
  tokenDeleteFails?: boolean
  /** Once the sign-in failed, the server still sends a success without proof, with a new session and token. */
  lateSuccess?: boolean
  /**
   * The server sends this SASL2 reply while the client is still writing its FAST
   * request, after the FAST exchange began: a success without proof, or a failure
   * that would end the sign-in.
   */
  strayAhead?: 'success' | 'failure'
}) {
  vi.useFakeTimers()
  const memory = createInMemoryFastTokenStorage()
  let locked = false
  const storage = tokenDeleteFails
    ? {
        ...memory,
        getToken: (jid: string) => { if (locked) throw new Error('Keychain is locked'); return memory.getToken(jid) },
        deleteToken: () => { locked = true; throw new Error('Keychain item could not be deleted') },
      }
    : memory
  if (token) saveFastToken(JID, TOKEN, storage)
  const sdk = new XMPPClient({ debug: false, fastTokenStorage: storage, userAgentId: 'local-fixture' })
  const stores = createMockStores()
  bindStoresForTesting(sdk, stores)
  // Drive the real credentials callback and xmpp.js negotiation without opening a socket.
  const entity = (sdk as any).connection.createXmppClient({
    jid: typedJid, password, server: 'wss://example.invalid/xmpp', rememberSession: true,
  })
  entity.isSecure = () => true // Model the established WSS transport without opening a socket.
  // Ended by the SDK or the client; neither waits for the socket to close. What the
  // client writes itself, such as its stream close, is never reported written, so
  // the stream ends only where a test closes it.
  let socketEnds = 0
  entity.socket = { end: () => { socketEnds++ }, write: () => {} }
  let streamEnded = false
  const verifications = vi.spyOn(crypto.subtle, 'verify')
  // Every error the client emits, also once the SDK removed its listeners, when emitting one throws.
  const emitted = vi.spyOn(entity, 'emit')
  const attempts: string[] = []
  const errors: any[] = []
  let accepted = false
  let onlineEvents = 0
  const sentPasswords: string[] = []
  const sentUsernames: string[] = []
  entity.on('error', (error: unknown) => errors.push(error))
  // Each element the server sent that reached the handlers of xmpp.js and the SDK, by name.
  const received: string[] = []
  entity.on('element', (element: any) => received.push(element.getName()))
  const smSent: string[] = []
  entity.on('online', () => { onlineEvents++ })
  const ready: boolean[] = []
  const handshakeErrors: Error[] = []
  const settledResumptions = vi.spyOn((sdk as any).connection.smPersistence, 'settleResumed')
  if (handshake) {
    // A reconnect that kept one message the previous session never confirmed.
    Object.assign(entity.streamManagement, { id: 'previous-sm-id', outbound: 0, outbound_q: [{ stanza: UNCONFIRMED }] })
    ;(sdk as any).connection.xmpp = entity
    entity.start = () => new Promise(() => {})
    ;(sdk as any).connection.setupConnectionHandlers(
      (isResumption: boolean) => { ready.push(isResumption) },
      (error: Error) => { handshakeErrors.push(error) },
    )
  }
  // xmpp.js's entry point for each element its parser reads from the server.
  const reply = (element: any) => entity._onElement(element)
  const authFeatures = () => xml('features', { xmlns: NS_STREAM },
    xml(sasl2 ? 'authentication' : 'mechanisms', { xmlns: sasl2 ? 'urn:xmpp:sasl:2' : 'urn:ietf:params:xml:ns:xmpp-sasl' },
      xml('mechanism', {}, 'PLAIN'),
      ...(sasl2 ? [xml('inline', {}, xml('fast', { xmlns: 'urn:xmpp:fast:0' }, xml('mechanism', {}, TOKEN.mechanism)))] : [])))
  let redirected = false
  entity.send = async (stanza: any) => {
    if (stanza.attrs.xmlns === NS_SM) smSent.push(stanza.toString())
    if (stanza.is('iq') && stanza.getChild('bind', 'urn:ietf:params:xml:ns:xmpp-bind')) {
      queueMicrotask(() => reply(xml('iq', { type: 'result', id: stanza.attrs.id },
        xml('bind', { xmlns: 'urn:ietf:params:xml:ns:xmpp-bind' }, xml('jid', {}, `${JID}/fixture-resource`)))))
      return
    }
    if (!['authenticate', 'auth'].includes(stanza.name)) return
    if (strayAhead && stanza.attrs.mechanism === TOKEN.mechanism) {
      reply(strayAhead === 'success'
        ? fastSuccess('missing', false)
        : xml('failure', { xmlns: 'urn:xmpp:sasl:2' }, xml('aborted', { xmlns: NS_SASL })))
    }
    entity.emit('send', stanza)
    attempts.push(stanza.attrs.mechanism)
    let valid = acceptToken
    if (stanza.attrs.mechanism === 'PLAIN') {
      const raw = sasl2 ? stanza.getChildText('initial-response') : stanza.text()
      const fields = new TextDecoder().decode(Uint8Array.from(atob(raw), c => c.charCodeAt(0))).split('\0')
      sentUsernames.push(fields[1])
      sentPasswords.push(fields[2])
      valid = fields[2] === GOOD
      if (stall) {
        queueMicrotask(endStream)
        return
      }
    }
    queueMicrotask(() => {
      accepted = valid
      const ns = sasl2 ? 'urn:xmpp:sasl:2' : 'urn:ietf:params:xml:ns:xmpp-sasl'
      const fast = valid && stanza.attrs.mechanism === TOKEN.mechanism
      if (fast && answer === 'redirected' && !redirected) {
        // The stream ends unanswered, and the server the client was sent to offers a sign-in again.
        redirected = true
        entity.emit('disconnect', { clean: false })
        reply(authFeatures())
        return
      }
      if (fast && answer in AHEAD) {
        reply(AHEAD[answer as keyof typeof AHEAD]())
        reply(fastSuccess(proof, true))
        return
      }
      if (fast && answer === 'second-success') {
        reply(fastSuccess(proof, false))
        reply(fastSuccess('valid', true))
        return
      }
      if (fast && (answer === 'resumed-without-success' || answer === 'bound-without-success')) {
        reply(answer === 'resumed-without-success'
          ? xml('resumed', { xmlns: NS_SM, previd: 'previous-sm-id', h: '1' })
          : xml('features', { xmlns: NS_STREAM }, xml('bind', { xmlns: 'urn:ietf:params:xml:ns:xmpp-bind' })))
        return
      }
      if (fast && answer in DECLINES) {
        reply(xml('failure', { xmlns: ns }, xml('text', {}, 'Invalid username or password'), DECLINES[answer as keyof typeof DECLINES]()))
        return
      }
      if (fast && answer in FAILURES) {
        const condition = FAILURES[answer as keyof typeof FAILURES]()
        reply(xml('failure', { xmlns: ns }, ...(condition ? [condition] : [])))
        return
      }
      reply(!valid
        // As ejabberd 26.09 refuses a token or a password over SASL2: text first, then the condition.
        ? xml('failure', { xmlns: ns }, ...(sasl2 ? [xml('text', {}, 'Invalid username or password')] : []), xml('not-authorized', { xmlns: NS_SASL }))
        : fast ? fastSuccess(proof, answer === 'resumption')
          : xml('success', { xmlns: ns }, ...(sasl2 ? [xml('authorization-identifier', {}, JID)] : [])))
      if (fast && trailing) for (const element of trailing === true ? trailingTraffic(answer === 'resumption') : trailing()) reply(element)
      if (fast) endStream()
    })
  }
  const endStream = () => {
    // As xmpp.js reads the server's stream close: it stops reading, then reports it.
    if (then === 'close') { entity._detachParser(); entity._status('close', { clean: true }) }
    if (then === 'disconnect') entity.emit('disconnect', { clean: false })
    if (then === 'discard') (sdk as any).connection.cleanupClient()
    if (then) streamEnded = true
  }
  entity.sendMany = async (stanzas: any[]) => { for (const stanza of stanzas) await entity.send(stanza) }
  entity.restart = async () => {}
  reply(authFeatures())
  const logs = () => stores.console.addEvent.mock.calls.map(call => call[0] as string)
  // Settled once the credentials callback resolved (it logs the success), xmpp.js reported its failure, or the
  // stream ended, then once the proof checks still running finished.
  await vi.waitFor(() => expect(errors.length > 0 || streamEnded || socketEnds > 0 || logs().some(line => line.startsWith('Auth succeeded'))).toBe(true))
  await Promise.allSettled(verifications.mock.results.map(result => result.value))
  for (let i = 0; i < 20; i++) await Promise.resolve()
  if (lateSuccess) {
    reply(fastSuccess('missing', false))
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  if (afterDeadline) await vi.advanceTimersByTimeAsync(SASL_AUTH_TIMEOUT_MS)
  const sm = entity.streamManagement
  const result = { attempts, accepted, sentPasswords, sentUsernames, streamUser: entity.jid?.local, jid: entity.jid?.toString(), onlineEvents, received, smSent, smInbound: sm.inbound, smEnabled: sm.enabled, smQueue: sm.outbound_q.map((item: any) => item.stanza?.attrs.id), smOutbound: sm.outbound, settledResumptions: settledResumptions.mock.calls, ready, handshakeErrors, errors, emittedErrors: emitted.mock.calls.filter(([event]) => event === 'error').map(([, error]) => error), thrownEmits: emitted.mock.results.filter(result => result.type === 'throw').map(result => result.value), socketEnds, remainingToken: fetchFastToken(JID, memory), authMethod: stores.connection.setAuthMethod.mock.calls.at(-1)?.[0], authMechanism: stores.connection.setAuthMechanism.mock.calls.at(-1)?.[0], logs: logs() }
  sdk.cancelReconnect()
  return result
}

describe('local socketless iOS/web authentication counterfactuals', () => {
  it('a rejected FAST token falls back to the supplied correct password in the same SASL2 negotiation', async () => {
    const r = await negotiate({ token: true, acceptToken: false, password: GOOD })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE', 'PLAIN'])
    expect(r.accepted).toBe(true)
    expect(r.sentPasswords).toEqual([GOOD])
    expect(r.errors).toEqual([])
    expect(r.remainingToken).toBeNull()
    expect([r.authMethod, r.authMechanism]).toEqual(['password', 'PLAIN'])
    expect(r.logs).toContain('Auth refused: FAST token (SASL: HT-SHA-256-NONE, source: SASL2, condition: not-authorized)')
    expect(r.logs).toContain('Auth succeeded: password (SASL: PLAIN)')
    expect(JSON.stringify(r.logs)).not.toContain(GOOD)
    expect(JSON.stringify(r.logs)).not.toContain(TOKEN.token)
  })
  it('a rejected token plus stale saved password surfaces not-authorized from the password attempt', async () => {
    const r = await negotiate({ token: true, acceptToken: false, password: STALE })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE', 'PLAIN'])
    expect(r.accepted).toBe(false)
    expect(r.errors[0].condition).toBe('not-authorized')
    expect(r.remainingToken).toBeNull()
    expect(r.logs).toContain('Auth refused: password (SASL: PLAIN, source: SASL2, condition: not-authorized)')
  })
  it.each([
    ['not-authorized', 'declined-with-prefix'],
    ['credentials-expired', 'expired-with-prefix'],
  ] as const)('a FAST token the server declines with a prefixed %s falls back to the supplied correct password', async (condition, answer) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE', 'PLAIN'])
    expect(r.accepted).toBe(true)
    expect(r.sentPasswords).toEqual([GOOD])
    expect(r.errors).toEqual([])
    expect(r.remainingToken).toBeNull()
    expect(r.logs).toContain(`Auth refused: FAST token (SASL: HT-SHA-256-NONE, source: SASL2, condition: ${condition})`)
  })
  // The server never answers the password and then closes the stream: the SDK discards the
  // client at once, and the sign-in deadline still running on it passes later.
  it('a password sign-in still pending when the server closes the stream ends at once, and its deadline later raises nothing', async () => {
    const r = await negotiate({ token: false, acceptToken: false, password: GOOD, stall: true, then: 'close', handshake: true, afterDeadline: true })
    expect(r.attempts).toEqual(['PLAIN'])
    expect(r.handshakeErrors.map(error => error.message)).toEqual(['Stream closed by the server during connection handshake'])
    expect(r.socketEnds).toBe(1)
    expect(r.emittedErrors).toMatchObject([{ message: 'SASL authentication timed out' }])
    expect(r.thrownEmits).toEqual([])
  })
  it('a working FAST token masks a stale password, matching a possible successful web path', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: STALE })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.accepted).toBe(true)
    expect(r.sentPasswords).toEqual([])
    expect([r.authMethod, r.authMechanism]).toEqual(['fast-token', 'HT-SHA-256-NONE'])
    expect(r.logs).toContain('Auth succeeded: FAST token (SASL: HT-SHA-256-NONE)')
  })
  it('correct password succeeds without a token under SASL2 and preserves Unicode', async () => {
    const r = await negotiate({ token: false, acceptToken: false, password: GOOD })
    expect(r.attempts).toEqual(['PLAIN'])
    expect(r.accepted).toBe(true)
    expect(r.sentPasswords).toEqual([GOOD])
  })
  it('the same correct Unicode password succeeds over legacy SASL', async () => {
    const r = await negotiate({ token: false, acceptToken: false, password: GOOD, sasl2: false })
    expect(r.attempts).toEqual(['PLAIN'])
    expect(r.accepted).toBe(true)
    expect(r.sentPasswords).toEqual([GOOD])
  })
  // Bug: FLM-397 — Adrien's sign-in refused with valid credentials. ejabberd SASL2 compares the
  // lowercased stream from= with the authenticated identity, so both must be lowercase.
  it.each([true, false])('a typed address with capitals authenticates as the lowercase stream user (sasl2=%s)', async (sasl2) => {
    const r = await negotiate({ token: false, acceptToken: false, password: GOOD, sasl2, typedJid: 'Fixture@example.invalid' })
    expect(r.streamUser).toBe('fixture')
    expect(r.sentUsernames).toEqual(['fixture'])
    expect(r.accepted).toBe(true)
  })
})

// A FAST sign-in completes only when the server's success carries an HT responder
// proof that verifies: draft-schmaus-kitten-sasl-ht §3.3.1 says the initiator MUST check it.
type Negotiation = Awaited<ReturnType<typeof negotiate>>

/** `successRead`: whether the refused success reached xmpp.js, which reads its proof. */
function expectRefused(r: Negotiation, proof: 'missing' | 'wrong', successRead: boolean) {
  expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
  expect(r.sentPasswords).toEqual([])
  expect(r.errors).toHaveLength(1)
  expect(r.errors[0]).toMatchObject({
    name: 'FastServerProofError',
    tokenRemoved: true,
    message: `The server did not prove it knows this device's sign-in token (${proof} FAST responder proof)`,
  })
  expect(classifyConnectionError(r.errors[0].message)).toBe('unknown')
  expect(r.ready).toEqual([])
  expect(r.handshakeErrors).toEqual([r.errors[0]])
  // Nothing the server sent besides its success, before or after it, reached a handler.
  expect(r.received).toEqual(successRead ? ['features', 'success'] : ['features'])
  expect([r.jid, r.onlineEvents]).toEqual([JID, 0])
  expect([r.smEnabled, r.smInbound, r.smSent]).toEqual([false, 0, []])
  // The message the previous session never confirmed still waits to be resent.
  expect([r.smQueue, r.smOutbound, r.settledResumptions]).toEqual([['unconfirmed-1'], 0, []])
  // Neither the token sent in the refused success nor the one it was refused for remains.
  expect(r.remainingToken).toBeNull()
  expect(r.logs.some(line => line.startsWith('Auth succeeded'))).toBe(false)
}

/** Nothing the exchange did once its stream ended counted, nothing was reported, and the token it was answered for stays. */
function expectRetired(r: Negotiation) {
  expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
  expect(r.sentPasswords).toEqual([])
  expect([r.errors, r.emittedErrors]).toEqual([[], []])
  expect(r.ready).toEqual([])
  expect(r.received).toEqual(['features', 'success'])
  expect([r.jid, r.onlineEvents]).toEqual([JID, 0])
  expect([r.smEnabled, r.smInbound, r.smSent]).toEqual([false, 0, []])
  expect([r.smQueue, r.smOutbound, r.settledResumptions]).toEqual([['unconfirmed-1'], 0, []])
  expect(r.remainingToken?.token).toBe(TOKEN.token)
}

describe('FAST server proof', () => {
  it.each([['success', false], ['resumption', true]] as const)('accepts a %s whose responder proof matches the token, then applies it', async (answer, resumed) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer, handshake: true })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.errors).toEqual([])
    expect([r.authMethod, r.authMechanism]).toEqual(['fast-token', 'HT-SHA-256-NONE'])
    expect(r.jid).toBe(`${JID}/fixture-resource`)
    expect(r.ready).toEqual([resumed])
    expect(r.smEnabled).toBe(true)
    // The resumption's h confirmed the message; a new session drops the old queue.
    expect([r.smQueue, r.settledResumptions]).toEqual([[], resumed ? [['previous-sm-id', 1]] : []])
    expect(r.remainingToken?.token).toBe(ROTATED.token)
  })

  it.each([['success', false], ['resumption', true]] as const)('accepts a %s the server follows at once with session traffic, handing it on in order once the proof verified', async (answer, resumed) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer, trailing: true, handshake: true })
    expect(r.errors).toEqual([])
    expect(r.ready).toEqual([resumed])
    expect(r.received).toEqual(['features', 'success', 'features', 'message', 'r', 'a'])
    // The message counts in the session the success enabled or resumed, and that count answers the server's request.
    expect([r.smEnabled, r.smInbound, r.smSent]).toEqual([true, 1, ['<a xmlns="urn:xmpp:sm:3" h="1"/>']])
    expect([r.smQueue, r.settledResumptions]).toEqual([[], resumed ? [['previous-sm-id', 1]] : []])
  })

  it('settles the resumption of the success xmpp.js acts on, not the new session of a prefixed one ahead of it', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'prefixed-success-before-success', handshake: true })
    expect(r.errors).toEqual([])
    expect(r.ready).toEqual([true])
    expect([r.smQueue, r.smOutbound, r.settledResumptions]).toEqual([[], 1, [['previous-sm-id', 1]]])
  })

  it('starts the next stream on the same client afresh when a FAST sign-in\'s stream ends unanswered, with nothing reported for the earlier one past its deadline', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'redirected', afterDeadline: true })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE', 'HT-SHA-256-NONE'])
    expect([r.errors, r.emittedErrors]).toEqual([[], []])
    expect(r.jid).toBe(`${JID}/fixture-resource`)
    expect(r.remainingToken?.token).toBe(ROTATED.token)
  })

  // The FAST exchange begins before xmpp.js has written its request: a reply the
  // server sends before then answers none of it.
  it.each(['success', 'failure'] as const)('ignores a %s sent before the request, then accepts the token\'s proven success', async (strayAhead) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, strayAhead, handshake: true })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.errors).toEqual([])
    expect(r.received).toEqual(['features', 'success'])
    expect([r.authMethod, r.authMechanism]).toEqual(['fast-token', 'HT-SHA-256-NONE'])
    expect(r.jid).toBe(`${JID}/fixture-resource`)
    expect(r.ready).toEqual([false])
    expect(r.remainingToken?.token).toBe(ROTATED.token)
  })

  it.each(['success', 'failure'] as const)('ignores a %s sent before the request, then falls back to the password when the token is declined', async (strayAhead) => {
    const r = await negotiate({ token: true, acceptToken: false, password: GOOD, strayAhead })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE', 'PLAIN'])
    expect(r.accepted).toBe(true)
    expect(r.sentPasswords).toEqual([GOOD])
    expect(r.errors).toEqual([])
    expect(r.received).toEqual(['features', 'failure', 'success'])
    expect(r.remainingToken).toBeNull()
  })

  it('applies only the first success when the server sends a second one behind it', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'second-success', handshake: true })
    expect(r.errors).toEqual([])
    expect(r.ready).toEqual([false])
    expect(r.received).toEqual(['features', 'success'])
    // The first success started a new session; the second one's resumption settles nothing.
    expect([r.smQueue, r.smOutbound, r.settledResumptions]).toEqual([[], 0, []])
  })

  it.each([
    ['missing', 'success'],
    ['wrong', 'success'],
    ['malformed', 'success'],
    ['wrong', 'resumption'],
  ] as const)('refuses a %s proof in a %s before applying it, without trying the password', async (proof, answer) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, proof, answer, handshake: true })
    expectRefused(r, proof === 'missing' ? 'missing' : 'wrong', true)
  })

  it('refuses a wrong proof whose success the server follows at once with session traffic, handing none of it on', async () => {
    expectRefused(await negotiate({ token: true, acceptToken: true, password: GOOD, proof: 'wrong', trailing: true, handshake: true }), 'wrong', true)
  })

  it('refuses a sign-in the server reports as a resumed session instead of a success', async () => {
    expectRefused(await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'resumed-without-success', handshake: true }), 'missing', false)
  })

  it('refuses a sign-in the server completes through resource binding instead of a success', async () => {
    expectRefused(await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'bound-without-success', handshake: true }), 'missing', false)
  })

  it.each([
    ['an acknowledgement', 'acked-before-success'],
    ['a namespace-prefixed acknowledgement', 'prefixed-ack-before-success'],
    ['a message', 'message-before-success'],
    ['a message from an address xmpp.js cannot parse', 'unparsable-message-before-success'],
    ['a stanza in the SASL2 namespace', 'sasl2-message-before-success'],
    ['a SASL2 challenge', 'challenge-before-success'],
  ] as const)('refuses %s sent ahead of the success, keeping the unconfirmed message queued', async (_label, answer) => {
    expectRefused(await negotiate({ token: true, acceptToken: true, password: GOOD, answer, handshake: true }), 'missing', false)
  })

  it.each([
    ['a failure other than a declined token', 'failed', 'aborted'],
    ['a failure without a condition', 'failed-without-condition', null],
    ['a declined token outside the SASL namespace', 'declined-in-another-namespace', null],
  ] as const)('ends the sign-in on %s from the server, without trying the password, and deletes the token', async (_label, answer, condition) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer, handshake: true })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.sentPasswords).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatchObject({
      name: 'FastTokenFailureError',
      condition,
      tokenRemoved: true,
      message: `The server ended the sign-in with this device's token (${condition ?? 'no known reason'})`,
    })
    expect(classifyConnectionError(r.errors[0].message)).toBe('unknown')
    expect(r.handshakeErrors).toEqual([r.errors[0]])
    expect([r.jid, r.onlineEvents, r.ready]).toEqual([JID, 0, []])
    expect(r.remainingToken).toBeNull()
  })

  // A temporary failure does not say the token is wrong: keeping it lets the
  // remembered sign-in work again once the server recovers.
  it('ends the sign-in on a temporary failure from the server, without trying the password, and keeps the token', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'temporarily-failed', handshake: true })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.sentPasswords).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatchObject({
      name: 'FastTokenFailureError',
      condition: 'temporary-auth-failure',
      tokenRemoved: false,
      message: "The server ended the sign-in with this device's token (temporary-auth-failure)",
    })
    expect(classifyConnectionError(r.errors[0].message)).toBe('unknown')
    expect(r.handshakeErrors).toEqual([r.errors[0]])
    expect([r.jid, r.onlineEvents, r.ready]).toEqual([JID, 0, []])
    expect(r.remainingToken?.token).toBe(TOKEN.token)
  })

  // The handshake ends with the stream, at the server's close as at the socket's, without waiting for its deadline.
  const CLOSED = 'Stream closed by the server during connection handshake'
  const DISCONNECTED = 'Socket disconnected during connection handshake'
  it.each([
    ['valid', 'the server closes the stream', 'close', [CLOSED]],
    ['valid', 'the socket closes', 'disconnect', [DISCONNECTED]],
    ['valid', 'the SDK discards the client', 'discard', []],
    ['wrong', 'the server closes the stream', 'close', [CLOSED]],
    ['wrong', 'the socket closes', 'disconnect', [DISCONNECTED]],
    ['wrong', 'the SDK discards the client', 'discard', []],
  ] as const)('applies nothing from a resumption with a %s proof when %s while the proof is checked, reports nothing past the sign-in deadline, and keeps the token', async (proof, _label, then, handshakeEnd) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, proof, answer: 'resumption', trailing: true, then, afterDeadline: true, handshake: true })
    expectRetired(r)
    expect(r.handshakeErrors.map(error => error.message)).toEqual(handshakeEnd)
  })

  // The stream stays open here: what ends the exchange is the stream error itself.
  it.each([
    ['ahead of', 'valid', { answer: 'shutdown-before-success' }, ['features', 'error']],
    ['ahead of', 'wrong', { answer: 'shutdown-before-success' }, ['features', 'error']],
    ['behind', 'valid', { answer: 'resumption', trailing: () => [peerMessage(), serverShutdown()] }, ['features', 'success', 'error']],
    ['behind', 'wrong', { answer: 'resumption', trailing: () => [peerMessage(), serverShutdown()] }, ['features', 'success', 'error']],
  ] as const)('reports the server\'s stream error %s a success with a %s proof, applies nothing from that success and keeps the token', async (_position, proof, server, received) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, proof, ...server, handshake: true, afterDeadline: true })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.sentPasswords).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatchObject({ name: 'StreamError', condition: 'system-shutdown' })
    expect([r.emittedErrors, r.handshakeErrors]).toEqual([r.errors, r.errors])
    expect(r.received).toEqual(received)
    expect([r.ready, r.jid, r.onlineEvents]).toEqual([[], JID, 0])
    expect([r.smEnabled, r.smInbound, r.smQueue, r.settledResumptions]).toEqual([false, 0, ['unconfirmed-1'], []])
    expect(r.remainingToken?.token).toBe(TOKEN.token)
  })

  it('refuses a success without proof on the stream after a redirect, which the earlier stream\'s exchange does not apply', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'redirected', proof: 'missing' })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE', 'HT-SHA-256-NONE'])
    expect(r.sentPasswords).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatchObject({ name: 'FastServerProofError', proof: 'missing' })
    expect([r.jid, r.onlineEvents]).toEqual([JID, 0])
    expect(r.remainingToken).toBeNull()
  })

  it('accepts a resumption the server follows with the 5000 unacknowledged stanzas ejabberd resends at most by default', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'resumption', handshake: true,
      trailing: () => Array.from({ length: 5000 }, (_, i) => peerMessage(`peer-${i}`)) })
    expect([r.errors, r.socketEnds, r.ready]).toEqual([[], 0, [true]])
    expect(r.received).toHaveLength(2 + 5000)
    expect(r.smInbound).toBe(5000)
  })

  it('ends the connection, applying nothing, when the server sends more behind its success than the client holds', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'resumption', handshake: true,
      trailing: () => Array.from({ length: FAST_HOLD_LIMIT + 1 }, (_, i) => peerMessage(`peer-${i}`)) })
    expect(r.socketEnds).toBe(1)
    expectRetired(r)
  })

  it('ends the connection, applying nothing, when what the server sends behind its success is larger than the client holds', async () => {
    const body = 'x'.repeat(FAST_HOLD_SIZE / 2)
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'resumption', handshake: true,
      trailing: () => Array.from({ length: 2 }, (_, i) => xml('message', { from: 'peer@example.invalid/desk', id: `large-${i}`, type: 'chat' }, xml('body', {}, body))) })
    expect(r.socketEnds).toBe(1)
    expectRetired(r)
  })

  it('holds none of the SASL2 elements the server sends behind its success', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'resumption', handshake: true,
      trailing: () => Array.from({ length: FAST_HOLD_LIMIT + 1 }, () => xml('success', { xmlns: NS_SASL2 })) })
    expect([r.errors, r.socketEnds, r.ready]).toEqual([[], 0, [true]])
    expect(r.received).toEqual(['features', 'success'])
  })

  it('applies nothing from a success the server sends after the sign-in was refused', async () => {
    expectRefused(await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'bound-without-success', handshake: true, lateSuccess: true }), 'missing', false)
  })

  it('says so when the refused token cannot be removed from storage', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, proof: 'wrong', handshake: true, tokenDeleteFails: true })
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatchObject({
      name: 'FastServerProofError',
      tokenRemoved: false,
      message: "The server did not prove it knows this device's sign-in token (wrong FAST responder proof). The token could not be removed from this device",
    })
    expect(r.remainingToken?.token).toBe(TOKEN.token)
  })
})

// The SDK's own credentials callback and wiring, against a server that runs SCRAM-SHA-1
// with the right password but chooses the server signature it sends back.
async function negotiateScram({ sasl2, signature, beforeProof = [], final = 'success', closeAfterFinal, fastDeclined, handshake = false }: {
  sasl2: boolean; signature: 'right' | 'wrong'
  /** Server elements sent right behind the client proof, before the server-final message. */
  beforeProof?: ReturnType<typeof xml>[]
  /** How the server sends its server-final message: in the success, or as a last challenge that is not base64. */
  final?: 'success' | 'malformed-challenge'
  /**
   * Right behind its server-final message the server closes the stream, in the same
   * WebSocket message, which xmpp.js's own WebSocket parser reads; or the socket closes.
   */
  closeAfterFinal?: 'close' | 'disconnect'
  /**
   * The client holds a FAST token, which the server declines before the password
   * attempt. The server also sends a success of its own that starts a new session
   * and issues a token: in the same read as its decline, with a message behind it,
   * while the FAST exchange is still winding down; or once it ended, as the
   * password attempt starts.
   */
  fastDeclined?: 'with-the-decline' | 'before-the-password'
  /** Also run the SDK's connection handshake, which decides how the sign-in ends. */
  handshake?: boolean
}) {
  const password = 'local-only-scram-secret'
  const storage = createInMemoryFastTokenStorage()
  if (fastDeclined) saveFastToken(JID, TOKEN, storage)
  const sdk = new XMPPClient({ debug: false, fastTokenStorage: storage, userAgentId: 'local-fixture' })
  const stores = createMockStores()
  bindStoresForTesting(sdk, stores)
  const entity = (sdk as any).connection.createXmppClient({
    jid: JID, password, server: 'wss://example.invalid/xmpp', rememberSession: true,
  })
  entity.isSecure = () => true
  const server = scramSha1Server(password, { iterations: 256 })
  const ns = sasl2 ? 'urn:xmpp:sasl:2' : 'urn:ietf:params:xml:ns:xmpp-sasl'
  const errors: unknown[] = []
  const sent: string[] = []
  const dispatched: string[] = []
  let restarted = false
  let online = false
  let streamClosed = false
  // Stream Management kept from an earlier session, as a reload restores it, with
  // one message that session never confirmed.
  Object.assign(entity.streamManagement, { id: 'retained', inbound: 5, outbound: 0, outbound_q: [{ stanza: UNCONFIRMED }] })
  entity.on('element', (element: any) => dispatched.push(element.name))
  entity.on('error', (error: unknown) => errors.push(error))
  entity.on('online', () => { online = true })
  entity.on('close', () => { streamClosed = true })
  entity.restart = async () => { restarted = true }
  entity.socket = { end: () => {}, write: () => {} }
  const handshakeErrors: Error[] = []
  if (handshake) {
    ;(sdk as any).connection.xmpp = entity
    entity.start = () => new Promise(() => {})
    ;(sdk as any).connection.setupConnectionHandlers(() => {}, (error: Error) => { handshakeErrors.push(error) })
  }
  const forged = () => xml('success', { xmlns: ns },
    xml('authorization-identifier', {}, `${JID}/forged`),
    xml('bound', { xmlns: 'urn:xmpp:bind:0' }, xml('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'forged', resume: 'true' })),
    xml('token', { xmlns: 'urn:xmpp:fast:0', token: 'forged-token', expiry: TOKEN.expiry }))
  if (fastDeclined === 'before-the-password') {
    const create = entity.saslFactory.create.bind(entity.saslFactory)
    let sent = false
    entity.saslFactory.create = (names: string[]) => {
      if (names.includes('SCRAM-SHA-1') && !sent) {
        sent = true
        entity._onElement(forged())
      }
      return create(names)
    }
  }
  const reply = (element: any) => queueMicrotask(() => entity._onElement(element))
  entity.send = async (stanza: any) => {
    entity.emit('send', stanza)
    sent.push(stanza.name)
    if (stanza.name === 'authenticate' && stanza.attrs.mechanism === TOKEN.mechanism) {
      const decline = xml('failure', { xmlns: ns }, xml('not-authorized', { xmlns: NS_SASL }))
      queueMicrotask(() => {
        entity._onElement(decline)
        if (fastDeclined === 'with-the-decline') {
          entity._onElement(forged())
          entity._onElement(xml('message', { from: 'mallory@example.invalid', to: JID, type: 'chat' }, xml('body', {}, 'hi')))
        }
      })
    } else if (stanza.name === 'auth' || stanza.name === 'authenticate') {
      const clientFirst = atob(sasl2 ? stanza.getChildText('initial-response') : stanza.text())
      reply(xml('challenge', { xmlns: ns }, btoa(server.first(clientFirst))))
    } else if (stanza.name === 'response') {
      const result = server.final(atob(stanza.text()))
      expect(result.proofValid).toBe(true)
      const serverFinal = btoa(`v=${signature === 'right' ? result.signature : Buffer.alloc(20).toString('base64')}`)
      beforeProof.forEach(element => entity._onElement(element))
      const finalElement = final === 'malformed-challenge'
        ? xml('challenge', { xmlns: ns }, '%not-base64%')
        : sasl2
          ? xml('success', { xmlns: ns }, xml('additional-data', {}, serverFinal),
            xml('authorization-identifier', {}, `${JID}/inline`),
            xml('bound', { xmlns: 'urn:xmpp:bind:0' }),
            xml('token', { xmlns: 'urn:xmpp:fast:0', token: TOKEN.token, expiry: TOKEN.expiry }))
          : xml('success', { xmlns: ns }, serverFinal)
      queueMicrotask(() => {
        if (closeAfterFinal === 'close') {
          // RFC 7395 closes the stream with <close/>; its parser reports that as the stream's end.
          const parser = new (entity._findTransport('wss://example.invalid/xmpp').prototype.Parser)()
          entity._attachParser(parser)
          parser.write(`${finalElement}<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>`)
          return
        }
        entity._onElement(finalElement)
        if (closeAfterFinal === 'disconnect') entity.emit('disconnect', { clean: false })
      })
    }
  }
  entity._onElement(xml('features', { xmlns: 'http://etherx.jabber.org/streams' },
    xml(sasl2 ? 'authentication' : 'mechanisms', { xmlns: ns },
      xml('mechanism', {}, 'SCRAM-SHA-1'),
      ...(sasl2 ? [xml('inline', {},
        xml('bind', { xmlns: 'urn:xmpp:bind:0' }),
        xml('fast', { xmlns: 'urn:xmpp:fast:0' }, xml('mechanism', {}, TOKEN.mechanism)))] : []))))
  // The client derives its SCRAM keys with WebCrypto, one await per iteration.
  await vi.waitFor(() => expect(online || restarted || errors.length > 0 || handshakeErrors.length > 0).toBe(true), { timeout: 10_000 })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  const tracker = (sdk as any).connection.authentications.get(entity)
  const { id, inbound, outbound_q } = entity.streamManagement
  const result = {
    errors, sent, online, restarted, authenticated: tracker.result(), dispatched, handshakeErrors, streamClosed,
    sm: { id, inbound, queue: outbound_q.map((item: any) => item.stanza?.attrs.id) },
    jid: entity.jid?.toString(),
    savedToken: fetchFastToken(JID, storage),
    logs: stores.console.addEvent.mock.calls.map(call => call[0]),
  }
  sdk.cancelReconnect()
  return result
}

describe.each([false, true])('SDK sign-in checks the SCRAM-SHA-1 server signature (SASL2: %s)', (sasl2) => {
  it('completes when the server proves it knows the password', async () => {
    const r = await negotiateScram({ sasl2, signature: 'right' })
    expect(r.errors).toEqual([])
    expect(r.authenticated).toEqual({ method: 'password', mechanism: 'SCRAM-SHA-1' })
    expect(r.logs).toContain('Auth succeeded: password (SASL: SCRAM-SHA-1)')
    expect(sasl2 ? r.online : r.restarted).toBe(true)
    expect(r.savedToken?.token ?? null).toBe(sasl2 ? TOKEN.token : null)
  })

  it('refuses a wrong signature without signing in, binding or keeping a FAST token', async () => {
    const r = await negotiateScram({ sasl2, signature: 'wrong' })
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toBeInstanceOf(ScramServerVerificationError)
    expect(r.authenticated).toBeNull()
    expect(r.logs.some(line => line.startsWith('Auth succeeded'))).toBe(false)
    expect(r.online).toBe(false)
    expect(r.restarted).toBe(false)
    expect(r.savedToken).toBeNull()
    expect(r.sent).toEqual([sasl2 ? 'authenticate' : 'auth', 'response'])
  })

  // The SDK's own element hooks dispatch some stanzas themselves, such as one with an
  // unparsable address; none of them may run ahead of the proof.
  it.each(['right', 'wrong'] as const)('dispatches nothing the server sends before its proof (%s signature)', async (signature) => {
    const r = await negotiateScram({ sasl2, signature, beforeProof: [
      xml('features', { xmlns: 'http://etherx.jabber.org/streams' },
        xml('bind', { xmlns: 'urn:ietf:params:xml:ns:xmpp-bind' }), xml('sm', { xmlns: 'urn:xmpp:sm:3' })),
      xml('r', { xmlns: 'urn:xmpp:sm:3' }),
      xml('message', { from: 'mallory@', to: JID, type: 'chat' }, xml('body', {}, 'unparsable sender')),
      xml('message', { from: 'mallory@example.invalid', to: JID, type: 'chat' }, xml('body', {}, 'hi')),
    ] })

    expect(r.dispatched).toEqual(['features', 'challenge', 'success'])
    expect(r.sent).toEqual([sasl2 ? 'authenticate' : 'auth', 'response'])
    expect(r.sm.inbound).toBe(5)
    if (signature === 'wrong') expect(r.errors[0]).toBeInstanceOf(ScramServerVerificationError)
    else expect(r.authenticated).toEqual({ method: 'password', mechanism: 'SCRAM-SHA-1' })
  })

  // A stream close in the same read as the refused reply ends the handshake before
  // the credentials callback reads the refusal; neither may turn it into a transport failure.
  it.each([
    ['success', 'close'],
    ['malformed-challenge', 'close'],
    ['success', 'disconnect'],
  ] as const)('ends the handshake with the proof error when a refused %s is followed at once by a %s', async (final, end) => {
    const r = await negotiateScram({ sasl2, signature: 'wrong', final, closeAfterFinal: end, handshake: true })

    expect(r.streamClosed).toBe(end === 'close')
    expect(r.handshakeErrors).toHaveLength(1)
    expect(r.handshakeErrors[0]).toBeInstanceOf(ScramServerVerificationError)
    expect(classifyConnectionError(r.handshakeErrors[0].message)).toBe('unknown')
    expect(r.online).toBe(false)
    expect(r.sm).toEqual({ id: 'retained', inbound: 5, queue: ['unconfirmed-1'] })
  })
})

describe('SDK sign-in after a declined FAST token', () => {
  // The success arrives between the two attempts: xmpp.js's exchange never reads
  // it, but the SDK's own listeners would act on its new session, and the FAST
  // exchange, until it ended, would take it for its own.
  it.each([
    ['right', 'with-the-decline'],
    ['wrong', 'with-the-decline'],
    ['right', 'before-the-password'],
    ['wrong', 'before-the-password'],
  ] as const)('dispatches no success the password attempt did not get (%s signature, success sent %s)', async (signature, fastDeclined) => {
    const r = await negotiateScram({ sasl2: true, signature, fastDeclined })

    expect(r.sent).toEqual(['authenticate', 'authenticate', 'response'])
    expect(r.dispatched).toEqual(['features', 'failure', 'challenge', 'success'])
    if (signature === 'wrong') {
      expect(r.errors[0]).toBeInstanceOf(ScramServerVerificationError)
      expect(r.jid).toBe(JID)
      expect(r.savedToken).toBeNull()
      // The new session the forged success announced never replaced the kept one.
      expect(r.sm).toEqual({ id: 'retained', inbound: 5, queue: ['unconfirmed-1'] })
    } else {
      expect(r.errors).toEqual([])
      expect(r.authenticated).toEqual({ method: 'password', mechanism: 'SCRAM-SHA-1' })
      expect(r.jid).toBe(`${JID}/inline`)
      expect(r.savedToken?.token).toBe(TOKEN.token)
      expect(r.sm.queue).toEqual(['unconfirmed-1'])
    }
  })
})
