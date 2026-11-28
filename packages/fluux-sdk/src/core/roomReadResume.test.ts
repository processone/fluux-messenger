import 'fake-indexeddb/auto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jid, xml, type Client, type Element } from '@xmpp/client'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockStores } from './test-utils'
import { SmPersistence } from './modules/smPersistence'
import { DEFAULT_SM_MAX_SECONDS } from './modules/smResumptionPolicy'
import { isolatedStorageFixture, room, PUBSUB } from './modules/fixtures/roomReadPreferenceServer'
import capture from './modules/fixtures/roomReadResume.json'
import { sessionStorageAdapter } from '../utils/sessionStorageAdapter'

const transport = vi.hoisted(() => ({
  clients: new Array<Client>(),
  start: (_client: Client): void => { throw new Error('Handshake not configured') },
  answer: (_iq: Element): Element | Promise<Element> => { throw new Error('Reply not configured') },
}))
vi.mock('@xmpp/client', async importOriginal => {
  const actual = await importOriginal<typeof import('@xmpp/client')>()
  return { ...actual, client: (...args: Parameters<typeof actual.client>) => {
    const connection = actual.client(...args)
    connection.socket = new PassThrough()
    transport.clients.push(connection)
    vi.spyOn(connection, 'start').mockImplementation(async () => { transport.start(connection) })
    vi.spyOn(connection, 'stop').mockImplementation(async () => { EventEmitter.prototype.emit.call(connection, 'offline') })
    vi.spyOn(connection, 'send').mockResolvedValue()
    vi.spyOn(connection.iqCaller, 'request').mockImplementation(async iq => transport.answer(iq))
    return connection
  } }
})

const clients: XMPPClient[] = []
const emit = (connection: Client, event: string, stanza?: Element) => EventEmitter.prototype.emit.call(connection, event, stanza)
beforeEach(() => { transport.clients.length = 0; localStorage.clear(); sessionStorage.clear(); vi.stubGlobal('crypto', webcrypto) })
afterEach(async () => { for (const client of clients.splice(0)) await client.disconnect(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

// Intent: approved recovery accepts explicit On after reopen only for the authenticated account/session's exact bound resource.
describe('room consent after traditional stream resumption', () => {
  it.each(['matching', 'other-resource', 'other-session', 'other-account', 'legacy-request-only', 'stale-session', 'deadline-after-admission'] as const)('binds the resumed On publication to %s', async mode => {
    const wire: Element[] = [], server = isolatedStorageFixture()
    let reached!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { reached = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    transport.answer = iq => {
      wire.push(iq)
      const pubsub = iq.getChild('pubsub')
      if (!pubsub?.children.some(child => typeof child !== 'string' && child.attrs.node?.startsWith('urn:fluux:room-preferences:0:'))) return xml('iq', { type: 'result', id: iq.attrs.id })
      const reply = server.respond(iq)
      if (pubsub.getChild('subscribe', PUBSUB)) {
        reply.attrs.to = mode === 'other-resource' ? capture.otherResource : capture.boundJid
        reply.attrs.from = capture.account
        if (mode === 'stale-session') { reached(); return held.then(() => reply) }
      }
      return reply
    }
    const requested = capture.otherResource.split('/')[1]
    const cache = {
      id: capture.session, inbound: capture.inbound, outbound: capture.outbound,
      timestamp: Date.now(), windowMs: DEFAULT_SM_MAX_SECONDS * 1000,
      ...(mode === 'legacy-request-only' ? {} : { boundJid: mode === 'other-account' ? capture.foreignBoundJid : capture.boundJid }),
    }
    let admissionDeadlinePassed = false
    if (mode === 'deadline-after-admission') {
      let now = Date.now(), admissions = 0
      const restore = SmPersistence.prototype.restore
      vi.spyOn(Date, 'now').mockImplementation(() => now)
      vi.spyOn(SmPersistence.prototype, 'restore').mockImplementation(function (this: SmPersistence, state) {
        const accepted = restore.call(this, state)
        if (accepted && ++admissions === 2) {
          now = accepted.timestamp + accepted.windowMs + 1
          admissionDeadlinePassed = true
        }
        return accepted
      })
    }
    let bareAtHandshake = ''
    transport.start = connection => {
      connection.jid = jid(capture.reopenedEntity)
      bareAtHandshake = connection.jid.toString()
      connection.status = 'online'
      connection.streamManagement.enabled = true
      emit(connection, 'nonza', xml('resumed', { xmlns: 'urn:xmpp:sm:3', previd: mode === 'other-session' ? capture.differentSession : capture.session, h: String(capture.outbound) }))
    }
    const client = new XMPPClient({ debug: false }); clients.push(client); const stores = createMockStores(); bindStoresForTesting(client, stores)
    await client.connect({ jid: capture.account, password: 'disposable', server: 'ws://127.0.0.1:5287/xmpp-websocket', resource: requested, smState: cache })
    expect(bareAtHandshake).toBe(capture.reopenedEntity)
    expect(client.isConnected()).toBe(true)
    const saving = client.roomReadMarkers.setRoomEnabled(room, true)
    if (mode === 'stale-session') {
      await started
      await client.disconnect()
      release()
    }
    const saved = await saving
    expect(wire.some(iq => iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB))).toBe(true)
    const publications = wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)?.getChild('item', PUBSUB)?.getChild('setting', 'urn:fluux:room-preferences:0')?.attrs.value === 'on')
    const accepted = mode === 'matching' || mode === 'deadline-after-admission'
    if (mode === 'deadline-after-admission') expect(admissionDeadlinePassed).toBe(true)
    expect(saved).toBe(accepted)
    expect(publications).toHaveLength(accepted ? 1 : 0)
    expect(transport.clients.at(-1)?.jid?.toString()).toBe(['matching', 'other-resource', 'stale-session', 'deadline-after-admission'].includes(mode) ? capture.boundJid : capture.reopenedEntity)
  })

  it('captures the authenticated bind rather than the requested resource at session enablement', async () => {
    transport.answer = iq => xml('iq', { type: 'result', id: iq.attrs.id })
    transport.start = connection => {
      connection.jid = jid(capture.boundJid)
      connection.status = 'online'
      emit(connection, 'nonza', xml('enabled', { xmlns: 'urn:xmpp:sm:3', id: capture.session }))
      connection.streamManagement.id = capture.session
      connection.streamManagement.enabled = true
      emit(connection, 'online')
    }
    const client = new XMPPClient({ debug: false, storageAdapter: sessionStorageAdapter })
    clients.push(client); bindStoresForTesting(client, createMockStores())
    await client.connect({ jid: capture.account, password: 'disposable', server: 'ws://127.0.0.1:5287/xmpp-websocket', resource: capture.otherResource.split('/')[1] })
    expect(client.getStreamManagementState()?.boundJid).toBe(capture.boundJid)
    expect((await sessionStorageAdapter.getSessionState(capture.account))?.boundJid).toBe(capture.boundJid)
  })

  it('keeps the actual bind result through enabled capture, asynchronous save, unload save and load', async () => {
    const logger = { addEvent: () => {} }
    const persistence = new SmPersistence({ storageAdapter: sessionStorageAdapter, getJoinedRooms: () => [], console: logger })
    persistence.beginSession(capture.session, capture.inbound, undefined, capture.boundJid)
    await persistence.persist(capture.account, capture.otherResource.split('/')[1])
    expect((await persistence.load(capture.account)).smState?.boundJid).toBe(capture.boundJid)
    persistence.persistNow(capture.account, capture.otherResource.split('/')[1])
    expect(JSON.parse(sessionStorage.getItem('fluux:session:' + capture.account)!).boundJid).toBe(capture.boundJid)
    expect(persistence.getState({ jid: jid(capture.reopenedEntity), streamManagement: { id: capture.session } })?.boundJid).toBe(capture.boundJid)
    persistence.updateCache(capture.differentSession, 0, 0)
    expect(persistence.getCache()?.boundJid).toBeUndefined()
  })
})
