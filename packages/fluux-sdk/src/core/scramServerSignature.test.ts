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
const DOMAIN = 'example.invalid'
const WRONG_SIGNATURE = Buffer.alloc(20, 7).toString('base64')

interface Scenario {
  sasl2: boolean
  /** What the server-final message says, or nothing at all. */
  final: 'right' | 'wrong' | 'missing' | 'error'
  /** Deliver the server-final as a last challenge, followed by an empty success. */
  asChallenge?: boolean
  /** Answer the client-first message with a success carrying this server-final, skipping the exchange. */
  premature?: string | null
  install?: boolean
  username?: string
  password?: string
  clientNonce?: string
  server?: Parameters<typeof scramSha1Server>[1]
}

interface TestConnection {
  _onElement(element: Element): void
  restart(): Promise<void>
  fast: { saveToken(token: unknown): void }
  streamManagement: { enabled: boolean }
  jid: { toString(): string } | null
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

  const conn = xmppClient as unknown as TestConnection
  conn.restart = async () => { restarted = true }
  conn.fast.saveToken = (token) => { savedTokens.push(token) }
  xmppClient.on('online', () => { online = true })
  xmppClient.on('error', () => {})

  const reply = (element: Element) => queueMicrotask(() => conn._onElement(element))
  xmppClient.send = async (element: Element) => {
    sent.push(element.name)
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
    const serverFinal = { right: `v=${signature}`, wrong: `v=${WRONG_SIGNATURE}`, error: 'e=invalid-proof', missing: null }[s.final]
    if (serverFinal !== null) serverFinals.push(serverFinal)
    reply(s.asChallenge && serverFinal !== null
      ? xml('challenge', { xmlns: ns }, btoa(serverFinal))
      : success(s.sasl2, serverFinal))
  }

  conn._onElement(features(s.sasl2))
  await vi.waitFor(() => expect(outcome).toBeDefined(), { timeout: 10_000 })
  const error = await outcome!.then(() => null, (err: unknown) => err)
  for (let i = 0; i < 10; i++) await Promise.resolve()
  return {
    error, sent, clientFinals, serverFinals, savedTokens, restarted, online, conn, xmppClient,
    smEnabled: conn.streamManagement.enabled,
    jid: conn.jid?.toString(),
  }
}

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

  it('without the check, a wrong signature signs in (control)', async () => {
    const r = await signIn({ sasl2, final: 'wrong', install: false })

    expect(r.error).toBeNull()
    expect(sasl2 ? r.online : r.restarted).toBe(true)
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
