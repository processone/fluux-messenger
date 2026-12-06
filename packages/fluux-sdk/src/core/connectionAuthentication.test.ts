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

type Proof = 'valid' | 'missing' | 'wrong'

/** The responder message ejabberd's xmpp_sasl_fast sends: 32 raw bytes of HMAC-SHA-256(token, "Responder"). */
function responder(token: string): string {
  return createHmac('sha256', token).update('Responder').digest('base64')
}

/** A FAST success with the inline children ejabberd 26.09 sends, in its order. */
function fastSuccess(proof: Proof) {
  return xml('success', { xmlns: 'urn:xmpp:sasl:2' },
    xml('token', { xmlns: 'urn:xmpp:fast:0', token: ROTATED.token, expiry: ROTATED.expiry }),
    xml('bound', { xmlns: 'urn:xmpp:bind:0' },
      xml('enabled', { xmlns: 'urn:xmpp:sm:3', id: 'fixture-sm-id', resume: 'true', max: '300' })),
    ...(proof === 'missing' ? [] : [xml('additional-data', {}, responder(proof === 'valid' ? TOKEN.token : 'another-device-token'))]),
    xml('authorization-identifier', {}, `${JID}/fixture-resource`))
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })

async function negotiate({ token, acceptToken, password, sasl2 = true, typedJid = JID, proof = 'valid' }: {
  token: boolean; acceptToken: boolean; password?: string; sasl2?: boolean; typedJid?: string; proof?: Proof
}) {
  vi.useFakeTimers()
  const storage = createInMemoryFastTokenStorage()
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
  entity.on('online', () => { onlineEvents++ })
  entity.send = async (stanza: any) => {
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
      const reply = !valid
        ? xml('failure', { xmlns: ns }, xml('not-authorized', { xmlns: 'urn:ietf:params:xml:ns:xmpp-sasl' }))
        : stanza.attrs.mechanism === TOKEN.mechanism ? fastSuccess(proof)
          : xml('success', { xmlns: ns }, ...(sasl2 ? [xml('authorization-identifier', {}, JID)] : []))
      entity.emit('element', reply)
      entity.emit('nonza', reply)
    })
  }
  entity.restart = async () => {}
  entity.emit('element', xml('features', { xmlns: 'http://etherx.jabber.org/streams' },
    xml(sasl2 ? 'authentication' : 'mechanisms', { xmlns: sasl2 ? 'urn:xmpp:sasl:2' : 'urn:ietf:params:xml:ns:xmpp-sasl' },
      xml('mechanism', {}, 'PLAIN'),
      ...(sasl2 ? [xml('inline', {}, xml('fast', { xmlns: 'urn:xmpp:fast:0' }, xml('mechanism', {}, TOKEN.mechanism)))] : []))))
  const logs = () => stores.console.addEvent.mock.calls.map(call => call[0] as string)
  // Settled once the credentials callback resolved (it logs the success) or xmpp.js reported its failure.
  await vi.waitFor(() => expect(errors.length > 0 || logs().some(line => line.startsWith('Auth succeeded'))).toBe(true))
  for (let i = 0; i < 20; i++) await Promise.resolve()
  const result = { attempts, accepted, sentPasswords, sentUsernames, streamUser: entity.jid?.local, jid: entity.jid?.toString(), onlineEvents, smEnabled: entity.streamManagement.enabled, errors, remainingToken: fetchFastToken(JID, storage), authMethod: stores.connection.setAuthMethod.mock.calls.at(-1)?.[0], authMechanism: stores.connection.setAuthMechanism.mock.calls.at(-1)?.[0], logs: logs() }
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
describe('FAST server proof', () => {
  it('accepts a success whose responder proof matches the token, then applies its inline children', async () => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.errors).toEqual([])
    expect([r.authMethod, r.authMechanism]).toEqual(['fast-token', 'HT-SHA-256-NONE'])
    expect(r.jid).toBe(`${JID}/fixture-resource`)
    expect(r.onlineEvents).toBe(1)
    expect(r.smEnabled).toBe(true)
    expect(r.remainingToken?.token).toBe(ROTATED.token)
  })

  it.each(['missing', 'wrong'] as const)('refuses a success with a %s proof before applying it, without trying the password', async (proof) => {
    const r = await negotiate({ token: true, acceptToken: true, password: GOOD, proof })
    expect(r.attempts).toEqual(['HT-SHA-256-NONE'])
    expect(r.sentPasswords).toEqual([])
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toMatchObject({
      name: 'FastServerProofError',
      message: `The server did not prove it knows this device's sign-in token (${proof} FAST responder proof)`,
    })
    expect(classifyConnectionError(r.errors[0].message)).toBe('unknown')
    expect(r.jid).toBe(JID)
    expect(r.onlineEvents).toBe(0)
    expect(r.smEnabled).toBe(false)
    // Neither the token sent in the refused success nor the one it was refused for remains.
    expect(r.remainingToken).toBeNull()
    expect(r.logs.some(line => line.startsWith('Auth succeeded'))).toBe(false)
  })
})
