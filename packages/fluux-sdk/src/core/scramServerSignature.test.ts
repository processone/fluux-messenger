/**
 * SCRAM-SHA-1 sign-ins through the installed `@xmpp/client`, against a scripted
 * server that runs the exchange correctly but chooses what its server-final
 * message says. Every server element goes through the client's own element
 * entry point, as parsed input does.
 */
import { describe, it, expect, vi } from 'vitest'
import { client, xml, type Element } from '@xmpp/client'
import { installScramServerCheck, ScramServerVerificationError } from './scramServerSignature'
import { scramSha1Server } from './scramTestServer'

const SASL = 'urn:ietf:params:xml:ns:xmpp-sasl'
const SASL2 = 'urn:xmpp:sasl:2'
const STREAM = 'http://etherx.jabber.org/streams'
const BIND = 'urn:ietf:params:xml:ns:xmpp-bind'
const SM = 'urn:xmpp:sm:3'
const DOMAIN = 'example.invalid'
const WRONG_SIGNATURE = Buffer.alloc(20, 7).toString('base64')

interface Scenario {
  sasl2: boolean
  /** What the server-final message says, or nothing at all, or a SASL failure, or a last challenge that is not base64, in its place. */
  final: 'right' | 'wrong' | 'missing' | 'error' | 'failure' | 'malformed'
  /** Deliver the server-final as a last challenge, followed by an empty success. */
  asChallenge?: boolean
  /** Answer the client-first message with a success carrying this server-final, skipping the exchange. */
  premature?: string | null
  install?: boolean
  username?: string
  password?: string
  clientNonce?: string
  server?: Parameters<typeof scramSha1Server>[1]
  /** Server elements sent in the same frame as the stream features, or right behind the client proof. */
  inject?: { after: 'features' | 'proof'; elements: Element[] }
  /** Stream Management state kept from an earlier session, with one unacknowledged message. */
  retained?: boolean
}

interface SmState {
  enabled: boolean
  id: string
  inbound: number
  outbound: number
  outbound_q: { stanza: Element; stamp: string }[]
  on(event: 'ack', listener: (stanza: Element) => void): void
}

interface TestConnection {
  _onElement(element: Element): void
  restart(): Promise<void>
  fast: { saveToken(token: unknown): void }
  streamManagement: SmState
  jid: { toString(): string } | null
}

/**
 * What a server could send before proving itself, each acted on by a separate
 * xmpp.js route: resource binding, Stream Management resumption and its
 * top-level acknowledgements, and stanza handlers, which take a stanza by its
 * name whatever its namespace.
 */
function trafficBeforeProof(): Element[] {
  return [
    xml('message', { xmlns: SASL2, from: `mallory@${DOMAIN}`, to: `alice@${DOMAIN}`, type: 'chat' }, xml('body', {}, 'in SASL2')),
    xml('presence', { xmlns: SASL, from: `mallory@${DOMAIN}/x` }),
    xml('iq', { xmlns: SASL2, from: DOMAIN, type: 'get', id: 'probe' }, xml('query', { xmlns: 'jabber:iq:version' })),
    xml('features', { xmlns: STREAM }, xml('bind', { xmlns: BIND })),
    xml('features', { xmlns: STREAM }, xml('sm', { xmlns: SM })),
    xml('enabled', { xmlns: SM, id: 'forged', resume: 'true' }),
    xml('a', { xmlns: SM, h: '3' }),
    xml('r', { xmlns: SM }),
    xml('message', { from: `mallory@${DOMAIN}`, to: `alice@${DOMAIN}`, type: 'chat' }, xml('body', {}, 'hi')),
  ]
}

function features(sasl2: boolean): Element {
  return xml('features', { xmlns: 'http://etherx.jabber.org/streams' }, sasl2
    ? xml('authentication', { xmlns: SASL2 },
      xml('mechanism', {}, 'SCRAM-SHA-1'),
      xml('inline', {},
        xml('bind', { xmlns: 'urn:xmpp:bind:0' }),
        xml('fast', { xmlns: 'urn:xmpp:fast:0' }, xml('mechanism', {}, 'HT-SHA-256-NONE')),
        xml('sm', { xmlns: 'urn:xmpp:sm:3' })))
    : xml('mechanisms', { xmlns: SASL }, xml('mechanism', {}, 'SCRAM-SHA-1')))
}

/** A success with everything a SASL2 server may act on inline. */
function success(sasl2: boolean, serverFinal: string | null): Element {
  if (!sasl2) return xml('success', { xmlns: SASL }, serverFinal === null ? '' : btoa(serverFinal))
  return xml('success', { xmlns: SASL2 },
    serverFinal === null ? null : xml('additional-data', {}, btoa(serverFinal)),
    xml('authorization-identifier', {}, `alice@${DOMAIN}/inline`),
    xml('bound', { xmlns: 'urn:xmpp:bind:0' }, xml('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'sm-1', resume: 'true' })),
    xml('token', { xmlns: 'urn:xmpp:fast:0', token: 'issued-token', expiry: '2099-01-01T00:00:00Z' }))
}

async function signIn(s: Scenario) {
  const username = s.username ?? 'alice'
  const password = s.password ?? 'correct-horse'
  const server = scramSha1Server(password, s.server ?? { iterations: 256 })
  const ns = s.sasl2 ? SASL2 : SASL
  const sent: string[] = []
  const clientFinals: string[] = []
  const serverFinals: string[] = []
  const savedTokens: unknown[] = []
  const stanzas: string[] = []
  const elements: string[] = []
  const acked: string[] = []
  const errors: unknown[] = []
  const mechanisms: unknown[] = []
  let restarted = false
  let online = false
  let outcome: Promise<void> | undefined
  let check: ReturnType<typeof installScramServerCheck> | undefined

  const xmppClient = client({
    service: `wss://${DOMAIN}/ws`, domain: DOMAIN, username,
    credentials: async (authenticate: (creds: Record<string, unknown>, mechanism: string) => Promise<void>) => {
      outcome = (async () => {
        check?.begin()
        await authenticate({ username, password }, 'SCRAM-SHA-1')
        check?.assertVerified()
      })()
      await outcome
    },
  })
  if (s.clientNonce) {
    const create = xmppClient.saslFactory.create.bind(xmppClient.saslFactory)
    xmppClient.saslFactory.create = (mechanisms) => {
      const mech = create(mechanisms) as { _genNonce?: () => string }
      mech._genNonce = () => s.clientNonce!
      return mech
    }
  }
  if (s.install !== false) check = installScramServerCheck(xmppClient)
  const created = xmppClient.saslFactory.create.bind(xmppClient.saslFactory)
  xmppClient.saslFactory.create = (names) => {
    const mech = created(names)
    mechanisms.push(mech)
    return mech
  }

  const conn = xmppClient as unknown as TestConnection
  conn.restart = async () => { restarted = true }
  conn.fast.saveToken = (token) => { savedTokens.push(token) }
  if (s.retained) {
    Object.assign(conn.streamManagement, {
      id: 'retained', inbound: 5, outbound: 2,
      outbound_q: [{ stanza: xml('message', { id: 'unacknowledged' }), stamp: '' }],
    })
  }
  conn.streamManagement.on('ack', (stanza) => acked.push(stanza.attrs.id))
  xmppClient.on('online', () => { online = true })
  xmppClient.on('stanza', (stanza: Element) => stanzas.push(stanza.name))
  xmppClient.on('element', (element: Element) => elements.push(element.name))
  xmppClient.on('error', (error: unknown) => { errors.push(error) })

  const reply = (element: Element) => queueMicrotask(() => conn._onElement(element))
  xmppClient.send = async (element: Element) => {
    // As xmpp.js's own send reports each element it wrote.
    ;(xmppClient as unknown as { emit(event: string, element: Element): void }).emit('send', element)
    sent.push(element.name)
    if (element.is('iq') && element.getChild('bind', BIND)) {
      reply(xml('iq', { type: 'result', id: element.attrs.id },
        xml('bind', { xmlns: BIND }, xml('jid', {}, `alice@${DOMAIN}/bound`))))
      return
    }
    if (element.is('resume', SM)) {
      reply(xml('resumed', { xmlns: SM, h: '3', previd: element.attrs.previd }))
      return
    }
    if (element.is('auth', SASL) || element.is('authenticate', SASL2)) {
      const clientFirst = atob(s.sasl2 ? element.getChildText('initial-response')! : element.text())
      reply(s.premature !== undefined
        ? success(s.sasl2, s.premature)
        : xml('challenge', { xmlns: ns }, btoa(server.first(clientFirst))))
      return
    }
    if (!element.is('response', ns)) return
    const clientFinal = atob(element.text())
    if (clientFinal === '') {
      reply(success(s.sasl2, null))
      return
    }
    clientFinals.push(clientFinal)
    const { proofValid, signature } = server.final(clientFinal)
    expect(proofValid).toBe(true)
    if (s.final === 'failure') {
      reply(xml('failure', { xmlns: ns }, xml('not-authorized', { xmlns: ns })))
      return
    }
    if (s.final === 'malformed') {
      reply(xml('challenge', { xmlns: ns }, '%not-base64%'))
      return
    }
    const serverFinal = { right: `v=${signature}`, wrong: `v=${WRONG_SIGNATURE}`, error: 'e=invalid-proof', missing: null }[s.final as 'right']
    if (serverFinal !== null) serverFinals.push(serverFinal)
    if (s.inject?.after === 'proof') s.inject.elements.forEach(element => conn._onElement(element))
    reply(s.asChallenge && serverFinal !== null
      ? xml('challenge', { xmlns: ns }, btoa(serverFinal))
      : success(s.sasl2, serverFinal))
  }

  conn._onElement(features(s.sasl2))
  if (s.inject?.after === 'features') s.inject.elements.forEach(element => conn._onElement(element))
  await vi.waitFor(() => expect(outcome).toBeDefined(), { timeout: 10_000 })
  const error = await outcome!.then(() => null, (err: unknown) => err)
  for (let i = 0; i < 10; i++) await Promise.resolve()
  const { enabled, id, inbound, outbound, outbound_q } = conn.streamManagement
  return {
    error, sent, clientFinals, serverFinals, savedTokens, restarted, online, conn, xmppClient,
    stanzas, elements, acked, errors, mechanisms, check,
    smEnabled: enabled,
    sm: { enabled, id, inbound, outbound, queued: outbound_q.length },
    jid: conn.jid?.toString(),
  }
}

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

describe.each([false, true])('SCRAM-SHA-1 server signature (SASL2: %s)', (sasl2) => {
  const initial = sasl2 ? 'authenticate' : 'auth'

  it('signs in when the server proves it knows the password', async () => {
    const r = await signIn({ sasl2, final: 'right' })

    expect(r.error).toBeNull()
    expect(r.sent).toEqual([initial, 'response'])
    if (sasl2) {
      expect(r.online).toBe(true)
      expect(r.jid).toBe(`alice@${DOMAIN}/inline`)
      expect(r.smEnabled).toBe(true)
      expect(r.savedTokens).toHaveLength(1)
    } else {
      expect(r.restarted).toBe(true)
    }
  })

  it.each([
    ['wrong', 'server signature did not match'],
    ['missing', 'server signature missing'],
    ['error', 'server error: invalid-proof'],
  ] as const)('refuses a %s server signature before acting on the success', async (final, detail) => {
    const r = await signIn({ sasl2, final })

    expect(r.error).toBeInstanceOf(ScramServerVerificationError)
    expect((r.error as Error).message).toBe(
      `The server did not prove it knows the account password (SCRAM-SHA-1 ${detail})`)
    expect(r.sent).toEqual([initial, 'response'])
    expect(r.restarted).toBe(false)
    expect(r.online).toBe(false)
    expect(r.jid).toBe(`alice@${DOMAIN}`)
    expect(r.smEnabled).toBe(false)
    expect(r.savedTokens).toEqual([])
  })

  it('ignores everything the server sends after a refused success', async () => {
    const r = await signIn({ sasl2, final: 'wrong' })
    r.conn._onElement(xml('features', { xmlns: 'http://etherx.jabber.org/streams' },
      xml('bind', { xmlns: 'urn:ietf:params:xml:ns:xmpp-bind' })))
    for (let i = 0; i < 10; i++) await Promise.resolve()

    expect(r.sent).toEqual([initial, 'response'])
    expect(r.online).toBe(false)
  })

  it.each([
    [null, 'missing'],
    ['v=', 'mismatch'],
  ] as const)('refuses a success sent before the client proof (server-final %s)', async (premature, failure) => {
    const r = await signIn({ sasl2, final: 'right', premature })

    expect((r.error as ScramServerVerificationError).failure).toBe(failure)
    expect(r.sent).toEqual([initial])
    expect(r.online).toBe(false)
    expect(r.restarted).toBe(false)
  })

  it('accepts the server-final message delivered as a last challenge', async () => {
    const r = await signIn({ sasl2, final: 'right', asChallenge: true })

    expect(r.error).toBeNull()
    expect(r.sent).toEqual([initial, 'response', 'response'])
    expect(sasl2 ? r.online : r.restarted).toBe(true)
  })

  it('refuses a wrong server-final challenge without answering it', async () => {
    const r = await signIn({ sasl2, final: 'wrong', asChallenge: true })

    expect((r.error as ScramServerVerificationError).failure).toBe('mismatch')
    expect(r.sent).toEqual([initial, 'response'])
    expect(r.online).toBe(false)
    expect(r.restarted).toBe(false)
  })

  // xmpp.js decodes a challenge before its mechanism reads it, and would fail on
  // the encoding with an error of its own.
  it('refuses a last challenge that is not base64 with the proof error', async () => {
    const r = await signIn({ sasl2, final: 'malformed' })

    expect(r.error).toBeInstanceOf(ScramServerVerificationError)
    expect((r.error as ScramServerVerificationError).failure).toBe('missing')
    expect(r.sent).toEqual([initial, 'response'])
    expect(r.online).toBe(false)
    expect(r.restarted).toBe(false)
  })

  it('takes only the open attempt\'s own replies, so one in the other dialect or prefixed reaches no listener', async () => {
    const other = sasl2 ? SASL : SASL2
    const ns = sasl2 ? SASL2 : SASL
    const r = await signIn({ sasl2, final: 'right', inject: { after: 'proof', elements: [
      xml('success', { xmlns: other }),
      xml('s:success', { 'xmlns:s': ns }),
      xml('s:challenge', { 'xmlns:s': ns }, btoa(`v=${WRONG_SIGNATURE}`)),
    ] } })

    expect(r.error).toBeNull()
    expect(r.elements).toEqual(['features', 'challenge', 'success'])
    expect(sasl2 ? r.jid : r.restarted).toBe(sasl2 ? `alice@${DOMAIN}/inline` : true)
  })

  it('without the check, a wrong signature signs in (control)', async () => {
    const r = await signIn({ sasl2, final: 'wrong', install: false })

    expect(r.error).toBeNull()
    expect(sasl2 ? r.online : r.restarted).toBe(true)
  })

  describe.each(['features', 'proof'] as const)('with traffic before the proof, right behind the %s', (after) => {
    it('acts on none of it and refuses a wrong signature', async () => {
      const r = await signIn({ sasl2, final: 'wrong', retained: true, inject: { after, elements: trafficBeforeProof() } })

      expect((r.error as ScramServerVerificationError).failure).toBe('mismatch')
      expect(r.sent).toEqual([initial, 'response'])
      expect(r.online).toBe(false)
      expect(r.stanzas).toEqual([])
      expect(r.acked).toEqual([])
      expect(r.sm).toEqual({ enabled: false, id: 'retained', inbound: 5, outbound: 2, queued: 1 })
    })

    it('acts on none of it and still signs in a server that proves itself', async () => {
      const r = await signIn({ sasl2, final: 'right', inject: { after, elements: trafficBeforeProof() } })

      expect(r.error).toBeNull()
      expect(r.sent).toEqual([initial, 'response'])
      expect(r.stanzas).toEqual([])
      expect(sasl2 ? r.jid : r.restarted).toBe(sasl2 ? `alice@${DOMAIN}/inline` : true)
    })

    it('without the check, binds, resumes and delivers before any proof (control)', async () => {
      const r = await signIn({ sasl2, final: 'wrong', install: false, retained: true, inject: { after, elements: trafficBeforeProof() } })

      expect(r.sent).toEqual(expect.arrayContaining(['iq', 'resume', 'a']))
      expect(r.online).toBe(true)
      expect(r.stanzas).toContain('message')
      expect(r.acked).toEqual(['unacknowledged'])
    })
  })

  it('keeps a verified session working when a late success arrives, which reaches no listener', async () => {
    const r = await signIn({ sasl2, final: 'right' })
    const jid = r.jid
    r.conn._onElement(success(sasl2, `v=${WRONG_SIGNATURE}`))
    r.conn._onElement(xml('message', { from: `bob@${DOMAIN}`, to: `alice@${DOMAIN}`, type: 'chat' }, xml('body', {}, 'hi')))
    await flush()

    expect(r.errors).toEqual([])
    expect(r.conn.jid?.toString()).toBe(jid)
    expect(r.sent).toEqual([initial, 'response'])
    expect(r.stanzas).toEqual(['message'])
    expect(r.elements).toEqual(['features', 'challenge', 'success', 'message'])
  })

  it.each(['right', 'wrong', 'failure'] as const)('keeps no SCRAM keys once a sign-in with a %s server-final finishes', async (final) => {
    const r = await signIn({ sasl2, final })

    expect(r.mechanisms).toHaveLength(1)
    const [scram] = r.mechanisms as { mech: unknown; response(credentials: object): unknown }[]
    expect(scram.mech).toBeNull()
    expect(() => scram.response({ username: 'alice', password: 'correct-horse' })).toThrow('SCRAM-SHA-1 exchange already finished')
  })
})

describe('SCRAM-SHA-1 exchange lifetime', () => {
  const connection = () => {
    const xmppClient = client({ service: `wss://${DOMAIN}/ws`, domain: DOMAIN, username: 'alice', password: 'x' })
    return { xmppClient, check: installScramServerCheck(xmppClient) }
  }

  it('runs one sign-in and one SCRAM exchange at a time on a connection', () => {
    const { xmppClient, check } = connection()
    check.begin()
    expect(() => check.begin()).toThrow('a sign-in is already in progress')
    xmppClient.saslFactory.create(['SCRAM-SHA-1'])
    expect(() => xmppClient.saslFactory.create(['SCRAM-SHA-1'])).toThrow('a SCRAM exchange is already in progress')
  })

  it.each(['connecting', 'disconnect'])('starts over on %s, so the next stream signs in afresh', (event) => {
    const { xmppClient, check } = connection()
    const entity = xmppClient as unknown as { emit(event: string): void; _onElement(element: Element): void }
    const offers: string[] = []
    xmppClient.on('element', element => offers.push(element.name))
    // xmpp.js reports that the empty offer has no mechanism it can use.
    xmppClient.on('error', () => {})
    const offer = () => entity._onElement(xml('features', { xmlns: STREAM }, xml('mechanisms', { xmlns: SASL })))
    offer()
    offer()
    expect(offers).toEqual(['features'])
    check.begin()
    const first = xmppClient.saslFactory.create(['SCRAM-SHA-1']) as unknown as { mech: unknown }

    entity.emit(event)

    expect(first.mech).toBeNull()
    expect(() => check.begin()).not.toThrow()
    expect(() => xmppClient.saslFactory.create(['SCRAM-SHA-1'])).not.toThrow()
    offer()
    expect(offers).toEqual(['features', 'features'])
  })
})

describe('SCRAM-SHA-1 server signature against RFC 5802', () => {
  it('accepts the RFC 5802 §5 example exchange', async () => {
    const r = await signIn({
      sasl2: false, final: 'right', username: 'user', password: 'pencil',
      clientNonce: 'fyko+d2lbbFgONRv9qkxdawL',
      server: { salt: Buffer.from('QSXCR+Q6sek8bf92', 'base64'), nonce: '3rfcNHYJY1ZVvWVs7j', iterations: 4096 },
    })

    // Anchors the scripted server on the RFC's own values, not on the code under test.
    expect(r.clientFinals).toEqual(['c=biws,r=fyko+d2lbbFgONRv9qkxdawL3rfcNHYJY1ZVvWVs7j,p=v0X8v3Bz2T0CJGbJQyF0X+HI4Ts='])
    expect(r.serverFinals).toEqual(['v=rmF9pqV8S7suAoZWja4dJRkFsKQ='])
    expect(r.error).toBeNull()
    expect(r.restarted).toBe(true)
  })
})
