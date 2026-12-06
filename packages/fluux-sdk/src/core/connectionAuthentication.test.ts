import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockStores } from './test-utils'
import { createInMemoryFastTokenStorage, saveFastToken, fetchFastToken } from './fastTokenStorage'
import { classifyConnectionError } from './modules/transportErrors'

const JID = 'fixture@example.invalid'
const GOOD = "local-only-ô-Ł-'\"-secret"
const STALE = 'local-only-stale'
const TOKEN = { mechanism: 'HT-SHA-256-NONE', token: 'fixture-token', expiry: '2099-01-01T00:00:00Z' }
const ROTATED = { token: 'rotated-fixture-token', expiry: '2099-01-02T00:00:00Z' }

type Proof = 'valid' | 'missing' | 'wrong' | 'malformed'
/** What the server sends back for the FAST authenticate. */
type FastAnswer = 'success' | 'resumption' | 'resumed-without-success' | 'bound-without-success' | 'second-success' | 'redirected' | keyof typeof AHEAD
const NS_SM = 'urn:xmpp:sm:3'
const NS_STREAM = 'http://etherx.jabber.org/streams'
const UNCONFIRMED = xml('message', { to: 'peer@example.invalid', id: 'unconfirmed-1', type: 'chat' }, xml('body', {}, 'sent before the reconnect'))

function peerMessage() {
  return xml('message', { from: 'peer@example.invalid/desk', to: `${JID}/fixture-resource`, id: 'peer-1', type: 'chat' }, xml('body', {}, 'sent while you were away'))
}

/** What the server sends ahead of a resumption's success. */
const AHEAD = {
  'acked-before-success': () => xml('a', { xmlns: NS_SM, h: '1' }),
  'prefixed-ack-before-success': () => xml('sm:a', { 'xmlns:sm': NS_SM, h: '1' }),
  'message-before-success': peerMessage,
  // An address xmpp.js cannot parse, as in ejabberd 26.09's error reply to <iq to='@'>.
  'unparsable-message-before-success': () => xml('message', { from: '@', to: `${JID}/fixture-resource`, id: 'bad-address', type: 'chat' }, xml('body', {}, 'x')),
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

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

async function negotiate({ token, acceptToken, password, sasl2 = true, typedJid = JID, proof = 'valid', answer = 'success', trailing = false, handshake = false, tokenDeleteFails = false, lateSuccess = false }: {
  token: boolean; acceptToken: boolean; password?: string; sasl2?: boolean; typedJid?: string; proof?: Proof
  answer?: FastAnswer
  /** The server sends trailingTraffic right behind the success, in the same read. */
  trailing?: boolean
  /** Also run the SDK's connection handshake, which decides when the sign-in is ready. */
  handshake?: boolean
  /** Storage that fails to delete the token and cannot be read from then on, as a locked keychain. */
  tokenDeleteFails?: boolean
  /** Once the sign-in failed, the server still sends a success without proof, with a new session and token. */
  lateSuccess?: boolean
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
    entity.emit('send', stanza)
    attempts.push(stanza.attrs.mechanism)
    let valid = acceptToken
    if (stanza.attrs.mechanism === 'PLAIN') {
      const raw = sasl2 ? stanza.getChildText('initial-response') : stanza.text()
      const fields = new TextDecoder().decode(Uint8Array.from(atob(raw), c => c.charCodeAt(0))).split('\0')
      sentUsernames.push(fields[1])
      sentPasswords.push(fields[2])
      valid = fields[2] === GOOD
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
      reply(!valid
        ? xml('failure', { xmlns: ns }, xml('not-authorized', { xmlns: 'urn:ietf:params:xml:ns:xmpp-sasl' }))
        : fast ? fastSuccess(proof, answer === 'resumption')
          : xml('success', { xmlns: ns }, ...(sasl2 ? [xml('authorization-identifier', {}, JID)] : [])))
      if (fast && trailing) for (const element of trailingTraffic(answer === 'resumption')) reply(element)
    })
  }
  entity.sendMany = async (stanzas: any[]) => { for (const stanza of stanzas) await entity.send(stanza) }
  entity.restart = async () => {}
  reply(authFeatures())
  const logs = () => stores.console.addEvent.mock.calls.map(call => call[0] as string)
  // Settled once the credentials callback resolved (it logs the success) or xmpp.js reported its failure.
  await vi.waitFor(() => expect(errors.length > 0 || logs().some(line => line.startsWith('Auth succeeded'))).toBe(true))
  for (let i = 0; i < 20; i++) await Promise.resolve()
  if (lateSuccess) {
    reply(fastSuccess('missing', false))
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  const sm = entity.streamManagement
  const result = { attempts, accepted, sentPasswords, sentUsernames, streamUser: entity.jid?.local, jid: entity.jid?.toString(), onlineEvents, received, smSent, smInbound: sm.inbound, smEnabled: sm.enabled, smQueue: sm.outbound_q.map((item: any) => item.stanza?.attrs.id), smOutbound: sm.outbound, settledResumptions: settledResumptions.mock.calls, ready, handshakeErrors, errors, remainingToken: fetchFastToken(JID, memory), authMethod: stores.connection.setAuthMethod.mock.calls.at(-1)?.[0], authMechanism: stores.connection.setAuthMechanism.mock.calls.at(-1)?.[0], logs: logs() }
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

  it('starts the next stream on the same client afresh when a FAST sign-in\'s stream ends unanswered', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, answer: 'redirected' })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE', 'HT-SHA-256-NONE'])
    expect(r.errors).toEqual([])
    expect(r.jid).toBe(`${JID}/fixture-resource`)
    expect(r.remainingToken?.token).toBe(ROTATED.token)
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
  ] as const)('refuses %s sent ahead of the success, keeping the unconfirmed message queued', async (_label, answer) => {
    expectRefused(await negotiate({ token: true, acceptToken: true, password: GOOD, answer, handshake: true }), 'missing', false)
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
