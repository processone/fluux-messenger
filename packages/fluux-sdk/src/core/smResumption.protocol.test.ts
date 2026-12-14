// @vitest-environment node
/**
 * Protocol proof for FLM-239/FLM-336: the real XMPPClient and xmpp.js talk XML over a real
 * WebSocket to a controlled XMPP server that grants (or omits) the SM `max`, drops the socket
 * and then accepts or refuses `<resume/>`. Nothing in the client is mocked except the stores;
 * where the order of the server's messages matters, the client's WebSocket hands them over in
 * the order WebKit does.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { parse } from 'ltx'
import type { AddressInfo, Socket } from 'node:net'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { XMPPClient, bindStoresForTesting, getInternalSurfaceForTesting } from './XMPPClient'
import { createMockStores } from './test-utils'
import type { SessionState, StorageAdapter } from './types'
import { roomStore } from '../stores/roomStore'
import { chatStore } from '../stores/chatStore'
import { connectionStore } from '../stores/connectionStore'
import { rosterStore } from '../stores/rosterStore'
import * as messageCache from '../utils/messageCache'
import { clearSavedLocalData, savedStore } from '../stores/savedStore'
import { buildSavedMessage } from '../utils/savedMessageBuilder'
import { cachedDeletions } from '../utils/savedLatestCopy'
import * as retractionLedgerStore from '../utils/retractionLedgerStore'
import { _clearRetractedIdentitiesForTesting, clearPendingRetractionIdentity, ensureRetractionLedger } from '../utils/retractedIdentities'
import * as searchIndex from '../utils/searchIndex'
import { setStorageScopeJid } from '../utils/storageScope'
import { openDB } from 'idb'
import * as chatPersistence from '../stores/shared/throttledStorage'
import { NS_CHATSTATES, NS_MESSAGE_MODERATE, NS_RETRACT, NS_STANZA_ID } from './namespaces'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { createInMemoryFastTokenStorage, saveFastToken } from './fastTokenStorage'
import { localStorageMock } from './sideEffects.testHelpers'
import { inboundAckStorageKey, sessionStorageAdapter } from '../utils/sessionStorageAdapter'

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })

const FRAMING = 'urn:ietf:params:xml:ns:xmpp-framing'
const SM = 'urn:xmpp:sm:3'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
async function holdStoreWrites(database: string, store: string, key: string) {
  const db = await openDB(database)
  const transaction = db.transaction(store, 'readwrite')
  let held = true
  // Keep the transaction active so the real writers queue behind it.
  const keepAlive = (async () => { while (held) await transaction.store.get(key) })()
  return async () => {
    held = false
    await keepAlive
    await transaction.done
    db.close()
  }
}
async function until(cond: () => boolean, ms = 15000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition')
    await sleep(20)
  }
}

interface Seen { name: string; attrs: Record<string, unknown>; ns?: string }

const chatStanza = (id: string, body: string, from = 'bob@example.com/phone') =>
  `<message xmlns="jabber:client" from="${from}" to="alice@example.com/web" type="chat" id="${id}"><body>${body}</body></message>`

class ControlledServer {
  wss!: WebSocketServer
  sockets = new Set<WebSocket>()
  seen: Seen[] = []
  /** `max` granted in `<enabled/>`; undefined omits it. */
  grant: string | undefined = undefined
  accepting = true
  boundJid = 'alice@example.com/web'
  resumable = true
  /** Advertise SASL 2 with inline Bind 2 and Stream Management instead of the traditional negotiation. */
  inline = false
  /** With `inline`, also accept this FAST token (XEP-0484), proving the server knows it in each <success>. */
  fastToken: string | undefined = undefined
  /** Archive the server answers MAM queries from; it survives a restart, like a real message archive. */
  archive: Array<{ id: string; body: string; archiveId?: string; stamp?: string }> = []
  /** Occupants the server has admitted, per room, for the current process. */
  rooms = new Set<string>()
  /** What each SASL 2 <authenticate/> carried and how the server answered it. */
  inlineAuths: Array<{ resumePrevid?: string; bindEnable: boolean; answered: 'resumed' | 'failed' | 'enabled' | 'bound'; session?: string }> = []
  /** Stanzas sent to the client since the current session was enabled: the `h` its acks must report. */
  sent = 0
  /** Stanzas sent in the same write as confirmation of a fresh stream. */
  afterEnable: string[] = []
  /** Stanzas queued for the client while it was away, resent right behind `<resumed/>` in the same write. */
  held: string[] = []
  /** Answer the client's stanzas; when false the server still negotiates, resends and acknowledges. */
  answering = true
  /** Chat messages lost on the way: the server neither counts nor keeps them. */
  losingMessages = false
  /** Answer a request to enable Stream Management with a refusal; the session continues without it. */
  refusingEnable = false
  /** Receive and count stanzas without acknowledging them. */
  withholdingAcks = false
  /** Chat messages that reached the server, in order. */
  messages: string[] = []
  private nextId = 1
  private lastSm = ''
  private inbound = 0
  private fixedPort = 0

  start() {
    this.wss = new WebSocketServer({ port: this.fixedPort, host: '::', handleProtocols: () => 'xmpp' })
    this.wss.on('connection', (ws) => this.onConnection(ws))
    return new Promise<void>(r => this.wss.on('listening', () => { this.fixedPort = this.port; r() }))
  }

  private onConnection(ws: WebSocket) {
    if (!this.accepting) { ws.close(1013); return }
    this.sockets.add(ws)
    ws.on('close', () => this.sockets.delete(ws))
    let authed = false
    const send = (xml: string) => {
      if (ws.readyState !== ws.OPEN) return // a closing socket delivers nothing more
      if (/^<(iq|message|presence)[\s/>]/.test(xml)) this.sent++
      ws.send(xml)
    }
    // Corking shares a socket write, not necessarily a receive callback.
    const sendTogether = (frames: string[]) => {
      const socket = (ws as unknown as { _socket: Socket })._socket
      socket.cork()
      frames.forEach(send)
      process.nextTick(() => socket.uncork())
    }
    const SASL2 = 'urn:xmpp:sasl:2'
    const BIND2 = 'urn:xmpp:bind:0'
    const FAST = 'urn:xmpp:fast:0'
    const ready = (smAttrs: string) => `<enabled xmlns="${SM}" ${smAttrs}${this.grant ? ` max="${this.grant}"` : ''}/>`
    ws.on('message', (data) => {
      const el = parse(data.toString())
      if (el.name === 'message' && el.getChild('body')) {
        if (this.losingMessages) return
        this.messages.push(String(el.attrs.id))
      }
      this.seen.push({ name: el.name, attrs: { ...el.attrs }, ns: (el.children.find(c => typeof c !== 'string') as unknown as { getNS(): string } | undefined)?.getNS() })
      if (['iq', 'message', 'presence'].includes(el.name)) {
        this.inbound++
        if (!this.answering) return
      }
      if (el.name === 'open') {
        send(`<open xmlns="${FRAMING}" from="example.com" id="s${this.nextId++}" version="1.0" xml:lang="en"/>`)
        const fast = this.fastToken ? `<fast xmlns="${FAST}"><mechanism>HT-SHA-256-NONE</mechanism></fast>` : ''
        const mechs = this.inline
          ? `<authentication xmlns="${SASL2}"><mechanism>PLAIN</mechanism><inline><bind xmlns="${BIND2}"><inline><feature var="${SM}"/></inline></bind><sm xmlns="${SM}"/>${fast}</inline></authentication>`
          : '<mechanisms xmlns="urn:ietf:params:xml:ns:xmpp-sasl"><mechanism>PLAIN</mechanism></mechanisms>'
        send(authed
          ? `<stream:features xmlns:stream="http://etherx.jabber.org/streams"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/><sm xmlns="${SM}"/></stream:features>`
          : `<stream:features xmlns:stream="http://etherx.jabber.org/streams">${mechs}</stream:features>`)
      } else if (el.name === 'auth') {
        authed = true
        send('<success xmlns="urn:ietf:params:xml:ns:xmpp-sasl"/>')
      } else if (el.name === 'authenticate') {
        // XEP-0388 with inline Bind 2 (XEP-0386) enable, or inline XEP-0198 resume.
        authed = true
        const resume = el.getChild('resume', SM)
        const enable = el.getChild('bind', BIND2)?.getChild('enable', SM)
        // HT-SHA-256-NONE: the server proves it knows the token with HMAC(token, "Responder").
        const proof = el.attrs.mechanism === 'HT-SHA-256-NONE' && this.fastToken
          ? createHmac('sha256', this.fastToken).update('Responder').digest('base64')
          : ''
        const who = `<authorization-identifier>alice@example.com/web</authorization-identifier>${proof ? `<additional-data>${proof}</additional-data>` : ''}`
        if (resume) {
          const ok = this.resumable && resume.attrs.previd === this.lastSm
          this.inlineAuths.push({ resumePrevid: String(resume.attrs.previd), bindEnable: false, answered: ok ? 'resumed' : 'failed', session: this.lastSm })
          if (ok) {
            sendTogether([`<success xmlns="${SASL2}">${who}<resumed xmlns="${SM}" previd="${this.lastSm}" h="${this.inbound}"/></success>`, ...this.held.splice(0)])
          } else if (enable && this.refusingEnable) {
            send(`<success xmlns="${SASL2}">${who}<failed xmlns="${SM}"/><bound xmlns="${BIND2}"><failed xmlns="${SM}"/></bound></success>`)
          } else if (enable) {
            // As ejabberd answers: the refusal and the new session arrive in one success.
            this.lastSm = `sm-${this.nextId++}`
            this.inbound = 0
            this.sent = 0
            send(`<success xmlns="${SASL2}">${who}<failed xmlns="${SM}"/><bound xmlns="${BIND2}">${ready(`id="${this.lastSm}" resume="true"`)}</bound></success>`)
          } else {
            send(`<success xmlns="${SASL2}">${who}<failed xmlns="${SM}"/></success>`)
          }
        } else if (enable) {
          this.lastSm = `sm-${this.nextId++}`
          this.inbound = 0
          this.sent = 0
          this.inlineAuths.push({ bindEnable: true, answered: 'enabled', session: this.lastSm })
          send(`<success xmlns="${SASL2}">${who}<bound xmlns="${BIND2}">${ready(`id="${this.lastSm}" resume="true"`)}</bound></success>`)
        } else {
          this.inlineAuths.push({ bindEnable: false, answered: 'bound' })
          send(`<success xmlns="${SASL2}">${who}<bound xmlns="${BIND2}"/></success>`)
        }
      } else if (el.name === 'enable' && this.refusingEnable) {
        send(`<failed xmlns="${SM}"/>`)
      } else if (el.name === 'enable') {
        this.lastSm = `sm-${this.nextId++}`
        this.inbound = 0
        this.sent = 0
        const confirmation = ready(`id="${this.lastSm}" resume="true"`)
        if (this.afterEnable.length) sendTogether([confirmation, ...this.afterEnable.splice(0)])
        else send(confirmation)
      } else if (el.name === 'resume') {
        if (this.resumable && el.attrs.previd === this.lastSm) {
          sendTogether([`<resumed xmlns="${SM}" previd="${this.lastSm}" h="${this.inbound}"/>`, ...this.held.splice(0)])
        } else {
          send(`<failed xmlns="${SM}"/>`)
        }
      } else if (el.name === 'r') {
        if (!this.withholdingAcks) send(`<a xmlns="${SM}" h="${this.inbound}"/>`)
      } else if (el.name === 'presence' && el.getChild('x', 'http://jabber.org/protocol/muc')) {
        const to = String(el.attrs.to)
        this.rooms.add(to.split('/')[0])
        send(`<presence xmlns="jabber:client" from="${to}" to="alice@example.com/web"><x xmlns="http://jabber.org/protocol/muc#user"><item affiliation="member" role="participant"/><status code="110"/></x></presence>`)
      } else if (el.name === 'iq') {
        const mam = el.getChild('query', 'urn:xmpp:mam:2')
        if (el.getChild('bind', 'urn:ietf:params:xml:ns:xmpp-bind')) {
          send(`<iq xmlns="jabber:client" type="result" id="${el.attrs.id}"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><jid>${this.boundJid}</jid></bind></iq>`)
        } else if (mam) {
          const roomJid = String(el.attrs.to ?? '')
          for (const m of this.archive) {
            const inner = roomJid.includes('conference')
              ? `<message xmlns="jabber:client" from="${roomJid}/bob" to="alice@example.com" type="groupchat" id="${m.id}"><body>${m.body}</body></message>`
              : `<message xmlns="jabber:client" from="bob@example.com/phone" to="alice@example.com" type="chat" id="${m.id}"><body>${m.body}</body></message>`
            send(`<message xmlns="jabber:client"${roomJid ? ` from="${roomJid}"` : ''} to="alice@example.com/web"><result xmlns="urn:xmpp:mam:2" queryid="${mam.attrs.queryid}" id="${m.archiveId ?? m.id}"><forwarded xmlns="urn:xmpp:forward:0"><delay xmlns="urn:xmpp:delay" stamp="${m.stamp ?? `2026-01-01T00:00:0${m.id.slice(1)}Z`}"/>${inner}</forwarded></result></message>`)
          }
          send(`<iq xmlns="jabber:client" type="result" id="${el.attrs.id}"><fin xmlns="urn:xmpp:mam:2" complete="true"><set xmlns="http://jabber.org/protocol/rsm"/></fin></iq>`)
        } else if (el.getChild('query', 'http://jabber.org/protocol/disco#info')) {
          const muc = String(el.attrs.to).includes('conference')
          send(`<iq xmlns="jabber:client" type="result" id="${el.attrs.id}" from="${el.attrs.to ?? 'example.com'}"><query xmlns="http://jabber.org/protocol/disco#info"><identity category="${muc ? 'conference' : 'server'}" type="${muc ? 'text' : 'im'}" name="Test"/><feature var="urn:xmpp:mam:2"/>${muc ? '<feature var="http://jabber.org/protocol/muc"/>' : '<feature var="urn:xmpp:carbons:2"/>'}</query></iq>`)
        } else if (el.attrs.type === 'get' || el.attrs.type === 'set') {
          send(`<iq xmlns="jabber:client" type="result" id="${el.attrs.id}"/>`)
        }
      }
    })
  }
  get port() { return (this.wss.address() as AddressInfo).port }
  sendChat(id: string, body: string) { this.sendStanza(chatStanza(id, body)) }
  sendStanza(stanza: string) {
    for (const socket of this.sockets) {
      socket.send(stanza)
      this.sent++
    }
  }
  /** Ask the client how many stanzas it has handled. */
  requestAck() { for (const s of this.sockets) s.send(`<r xmlns="${SM}"/>`) }
  drop() { for (const s of this.sockets) s.close(1001) }
  /** A real restart: the process goes away, every session and room membership with it; the archive stays. */
  async restart() {
    this.drop()
    await new Promise(r => this.wss.close(r))
    this.lastSm = ''
    this.rooms.clear()
    await this.start()
  }
  count(name: string) { return this.seen.filter(s => s.name === name).length }
  last(name: string) { return [...this.seen].reverse().find(s => s.name === name) }
  async close() { this.drop(); await new Promise(r => this.wss.close(r)) }
}

/**
 * WebKit, the engine of Safari and of the desktop app's web view on macOS, hands a page the WebSocket
 * messages that arrive right behind <resumed/> before a zero-delay timer set at <resumed/> runs, and
 * runs the page's pending promise callbacks after each message; Chromium runs such a timer first.
 * Node's WebSocket runs promise callbacks only after the whole read. The client gets this socket so
 * it handles a read the way WebKit does.
 */
class BrowserOrderWebSocket extends globalThis.WebSocket {
  #wrapped = new Map<EventListenerOrEventListenerObject, EventListener>()
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void {
    if (type !== 'message') return super.addEventListener(type, listener, options)
    const pending: Event[] = []
    const deliver = () => {
      try {
        if (typeof listener === 'function') listener.call(this, pending[0])
        else listener.handleEvent(pending[0])
      } finally {
        // A tick queued from a promise callback runs once no promise callback is left.
        queueMicrotask(() => process.nextTick(() => {
          pending.shift()
          if (pending.length > 0) deliver()
        }))
      }
    }
    const wrapped: EventListener = (event) => { if (pending.push(event) === 1) deliver() }
    this.#wrapped.set(listener, wrapped)
    super.addEventListener(type, wrapped, options)
  }
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void {
    super.removeEventListener(type, (type === 'message' && this.#wrapped.get(listener)) || listener, options)
  }
}

/** Deliver the real enable burst in one socket callback even if the network separates its frames. */
function coalesceEnableBurst(followingFrames: number): void {
  vi.stubGlobal('WebSocket', class extends globalThis.WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols)
      const frames: string[] = []
      const gather = (event: MessageEvent<string>) => {
        if (frames.length === 0 && !event.data.startsWith('<enabled ')) return
        event.stopImmediatePropagation()
        frames.push(event.data)
        if (frames.length !== followingFrames + 1) return
        this.removeEventListener('message', gather)
        this.dispatchEvent(new MessageEvent('message', { data: frames.join('') }))
      }
      this.addEventListener('message', gather)
    }
  })
}

/** In-memory stand-in for the app's session storage: it outlives one XMPPClient, like a page reload. */
function memoryStorage() {
  const sessions = new Map<string, SessionState>()
  return {
    getSessionState: async (jid: string) => sessions.get(jid) ?? null,
    setSessionState: async (jid: string, state: SessionState) => { sessions.set(jid, state) },
    clearSessionState: async (jid: string) => { sessions.delete(jid) },
    getCredentials: async () => null,
    setCredentials: async () => {},
    clearCredentials: async () => {},
  } satisfies StorageAdapter
}


const stubSessionStorage = (entries: Map<string, string>) => vi.stubGlobal('sessionStorage', {
  getItem: (key: string) => entries.get(key) ?? null,
  setItem: (key: string, value: string) => { entries.set(key, value) },
  removeItem: (key: string) => { entries.delete(key) },
})

describe('stream management resumption against a controlled XMPP server', { timeout: 30_000 }, () => {
  let server: ControlledServer
  let client: XMPPClient

  const login = async (requestSeconds: number) => {
    client = new XMPPClient({ debug: false, streamManagementMaxSeconds: requestSeconds })
    bindStoresForTesting(client, createMockStores())
    await client.connect({
      jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
      skipDiscovery: true, resource: 'web',
    })
    await until(() => server.count('enable') === 1 && client.getStreamManagementState() !== null)
  }

  beforeEach(async () => { server = new ControlledServer(); await server.start() })
  afterEach(async () => {
    client?.cancelReconnect()
    await client?.disconnect().catch(() => {})
    await server.close()
    vi.unstubAllGlobals()
  })

  it('keeps unacknowledged sends under the outgoing account after a terminal loss', async () => {
    const stored = new Map<string, string>()
    stubSessionStorage(stored)
    server.grant = '600'
    const previous = 'alice@example.com'
    const next = 'carol@example.com'
    const to = 'bob@example.com'
    client = new XMPPClient({ debug: false, storageAdapter: sessionStorageAdapter, shouldAutoReconnect: () => false })
    bindStoresForTesting(client, createMockStores())
    const reported = vi.fn()
    client.subscribe('chat:message-unconfirmed', ({ messageId }) => reported(client.getJid(), messageId))
    const loginAs = (jid: string) => client.connect({
      jid, password: 'secret', server: `ws://localhost:${server.port}`, skipDiscovery: true, resource: 'web',
    })

    await loginAs(previous)
    const outgoingSm = client.getStreamManagementState()?.id
    expect(outgoingSm).toBeDefined()
    server.withholdingAcks = true
    server.losingMessages = true
    const id = await client.messages.sendMessage(to, 'I have reached the station')
    server.drop()
    await until(() => client.connection.getConnectionActor().getSnapshot().matches('disconnected'))

    server.losingMessages = false
    server.withholdingAcks = false
    server.boundJid = `${next}/web`
    await loginAs(next)
    client.persistSmState()

    expect(client.getStreamManagementState()?.boundJid).toBe(`${next}/web`)
    expect(server.count('resume')).toBe(0)
    expect(server.messages).not.toContain(id)
    expect(reported).not.toHaveBeenCalled()
    expect(stored.has(`fluux:session-unconfirmed:${next}`)).toBe(false)
    expect(JSON.parse(stored.get(`fluux:session-unconfirmed:${previous}`) ?? '[]')).toEqual([
      expect.objectContaining({ id, to, session: outgoingSm }),
    ])
  })

  it('starts fresh when a stored stream save never becomes ready', async () => {
    stubSessionStorage(new Map())
    server.grant = '600'
    let release!: () => void
    const write = new Promise<void>(resolve => { release = resolve })
    let started = false
    const jid = 'alice@example.com'
    client = new XMPPClient({ debug: false, shouldAutoReconnect: () => false, storageAdapter: {
      ...sessionStorageAdapter,
      setSessionState: async (account, state) => {
        started = true
        await write
        await sessionStorageAdapter.setSessionState(account, state)
      },
    } })
    bindStoresForTesting(client, createMockStores())
    const options = { jid, password: 'secret', server: `ws://localhost:${server.port}`, skipDiscovery: true, resource: 'web' }
    try {
      await client.connect(options)
      await until(() => started)
      const previous = client.getStreamManagementState()
      expect(previous).not.toBeNull()
      server.drop()
      await until(() => client.connection.getConnectionActor().getSnapshot().matches('disconnected'))

      await client.connect({ ...options, smState: previous! })

      expect(server.count('resume')).toBe(0)
      expect(server.count('enable')).toBe(2)
      expect(client.getStreamManagementState()?.id).not.toBe(previous?.id)
    } finally {
      release()
    }
  })

  it('starts fresh and rejoins a saved room when a snapshot read stalls', async () => {
    stubSessionStorage(new Map())
    server.grant = '600'
    connectionStore.getState().setOwnNickname(null)
    const jid = 'alice@example.com'
    const room = 'planning@conference.example.com'
    roomStore.getState().reset()
    const joins = () => server.seen.filter(event => event.name === 'presence' && event.attrs.to === `${room}/alice`).length
    const hold = deferred()
    const lateProfile = hold.promise.then(() => ({ accountJid: jid, nickname: 'Alice from yesterday', avatarHash: null }))
    let reading = false
    const getProfile = vi.fn(() => reading ? lateProfile : Promise.resolve(null))
    client = new XMPPClient({ debug: false, shouldAutoReconnect: () => false, storageAdapter: {
      ...sessionStorageAdapter, getProfile,
    } })
    const options = { jid, password: 'secret', server: `ws://localhost:${server.port}`, skipDiscovery: true, resource: 'web' }
    try {
      await client.connect(options)
      await client.rooms.joinRoom(room, 'alice')
      await until(() => roomStore.getState().rooms.get(room)?.joined === true)
      expect(joins()).toBe(1)
      await client.flushStateSnapshot()
      const previous = client.getStreamManagementState()
      expect(previous).not.toBeNull()
      server.drop()
      await until(() => client.connection.getConnectionActor().getSnapshot().matches('disconnected'))
      roomStore.getState().reset()
      reading = true
      getProfile.mockClear()

      await client.connect({ ...options, smState: previous! })
      expect(getProfile).toHaveBeenCalledWith(jid)
      expect(server.count('resume')).toBe(0)
      expect(server.count('enable')).toBe(2)
      await until(() => joins() >= 2, 2_000)
      expect(joins()).toBe(2)

      hold.resolve()
      await lateProfile
      expect(connectionStore.getState().ownNickname).toBeNull()
    } finally {
      hold.resolve()
      connectionStore.getState().setOwnNickname(null)
      roomStore.getState().reset()
    }
  })

  it.each([
    'room snapshot rejected',
    'session checkpoint rejected',
    'session checkpoint absent',
  ] as const)(
    'distinguishes an unavailable saved session from an absent checkpoint (%s)',
    async failure => {
      stubSessionStorage(new Map())
      server.grant = '600'
      roomStore.getState().reset()
      let returning = false
      const getRooms = vi.fn(async () => {
        if (returning && failure === 'room snapshot rejected') throw new Error('Room snapshot unavailable')
        return null
      })
      const getSessionState = vi.fn(async (jid: string) => {
        if (!returning || failure === 'room snapshot rejected') return sessionStorageAdapter.getSessionState(jid)
        if (failure === 'session checkpoint rejected') throw new Error('Session checkpoint unavailable')
        return null
      })
      client = new XMPPClient({ debug: false, shouldAutoReconnect: () => false, storageAdapter: {
        ...sessionStorageAdapter, getRooms, getSessionState,
      } })
      bindStoresForTesting(client, createMockStores())
      const options = { jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`, skipDiscovery: true, resource: 'web' }
      await client.connect(options)
      const previous = client.getStreamManagementState()
      expect(previous).not.toBeNull()
      server.drop()
      await until(() => client.connection.getConnectionActor().getSnapshot().matches('disconnected'))
      returning = true
      getRooms.mockClear()
      getSessionState.mockClear()

      await client.connect({ ...options, smState: previous! })

      expect(getRooms).toHaveBeenCalledWith(options.jid)
      if (failure !== 'room snapshot rejected') expect(getSessionState).toHaveBeenCalledWith(options.jid)
      const absent = failure === 'session checkpoint absent'
      expect(server.count('resume')).toBe(absent ? 1 : 0)
      expect(server.count('enable')).toBe(absent ? 1 : 2)
    },
  )

  it('asks for the configured duration and keeps a 24-hour grant: the socket drop is followed by <resume previd>', async () => {
    server.grant = '86400'
    await login(86_400)
    expect(server.last('enable')!.attrs).toMatchObject({ resume: 'true', max: '86400' })
    expect(client.getStreamManagementState()).toEqual(expect.objectContaining({ windowMs: 86_400_000 }))

    server.drop()
    await until(() => server.count('resume') === 1)
    expect(server.last('resume')!.attrs.previd).toMatch(/^sm-/)
    expect(server.count('enable')).toBe(1) // resumed, not re-enabled
  })

  it('caps a server grant above the request and defaults to ten minutes when max is omitted', async () => {
    server.grant = '172800'
    await login(600)
    expect(client.getStreamManagementState()).toMatchObject({ windowMs: 600_000 })
  })

  it('keeps a 300-second grant below the request, for the 10-minute and the 24-hour request', async () => {
    server.grant = '300'
    await login(600)
    expect(client.getStreamManagementState()).toMatchObject({ windowMs: 300_000 })
    await client.disconnect()
    server.seen.length = 0
    await login(86_400)
    expect(server.last('enable')!.attrs.max).toBe('86400')
    expect(client.getStreamManagementState()).toMatchObject({ windowMs: 300_000 })
  })

  it.each(['abc', '0', '-5', '86400.5', '9e4', ''])('falls back to ten minutes when the server grants a malformed max (%j) on a 24-hour request', async (grant) => {
    server.grant = grant
    await login(86_400)
    expect(server.last('enable')!.attrs.max).toBe('86400')
    expect(client.getStreamManagementState()).toMatchObject({ windowMs: 600_000 })
  })

  it('falls back to ten minutes when the server omits max, even for a 24-hour request', async () => {
    server.grant = undefined
    await login(86_400)
    expect(server.last('enable')!.attrs.max).toBe('86400')
    expect(client.getStreamManagementState()).toMatchObject({ windowMs: 600_000 })
  })

  it('does not attempt <resume/> after a one-second grant ran out while reconnects failed', async () => {
    server.grant = '1'
    await login(600)
    server.accepting = false
    server.drop()
    await sleep(1500) // reconnect attempts fail and cannot renew eligibility
    server.accepting = true
    await until(() => server.count('enable') === 2)
    expect(server.count('resume')).toBe(0)
  })

  it('falls back to a fresh session when the server rejects <resume/> (restart)', async () => {
    server.grant = '600'
    await login(600)
    server.resumable = false
    server.drop()
    await until(() => server.count('enable') === 2)
    expect(server.count('resume')).toBe(1)
  })

  it('negotiates the window inline in SASL 2 / Bind 2 and resumes inline with <resume previd>', async () => {
    server.inline = true
    server.grant = '86400'
    client = new XMPPClient({ debug: false, streamManagementMaxSeconds: 86_400 })
    bindStoresForTesting(client, createMockStores())
    await client.connect({
      jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
      skipDiscovery: true, resource: 'web',
    })
    await until(() => server.count('authenticate') === 1 && client.getStreamManagementState() !== null)
    expect(server.count('auth')).toBe(0) // SASL 2, not the traditional exchange
    expect(server.count('enable')).toBe(0) // enabled inside <bind/>, not as a stream element
    expect(client.getStreamManagementState()).toMatchObject({ windowMs: 86_400_000 })

    const first = server.inlineAuths[0]
    expect(first).toMatchObject({ bindEnable: true, answered: 'enabled' })

    // The client reports the session online only after it processed the server's <resumed/>.
    const onlineAgain = new Promise<void>(resolve => {
      const stop = client.subscribe('connection:status', ({ status }) => {
        if (status === 'online' && server.inlineAuths.length === 2) { stop(); resolve() }
      })
    })
    server.drop()
    await onlineAgain
    // The second authenticate resumed the first session inline: it named that session, the server
    // answered <resumed/>, no new session was enabled, and the client still holds the same id.
    expect(server.inlineAuths).toHaveLength(2)
    expect(server.inlineAuths[1]).toEqual({ resumePrevid: first.session, bindEnable: false, answered: 'resumed', session: first.session })
    expect(client.getStreamManagementState()).toMatchObject({ id: first.session, windowMs: 86_400_000 })
    expect(server.count('enable')).toBe(0)
    expect(server.count('bind')).toBe(0) // resumed: no second <bind/> was sent
  })

  // A server resends what it queued for the client right behind <resumed/>. The client must keep
  // counting those stanzas: an ack below the server's count makes it send them again at the next resume.
  it.each([
    ['a traditional <resume/>', false],
    ['an inline SASL 2', true],
  ])('keeps the stanzas resent right after %s resumption in its acknowledged count', async (_mode, inline) => {
    vi.stubGlobal('WebSocket', BrowserOrderWebSocket)
    server.inline = inline
    server.grant = '600'
    client = new XMPPClient({ debug: false, streamManagementMaxSeconds: 600 })
    bindStoresForTesting(client, createMockStores())
    await client.connect({
      jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
      skipDiscovery: true, resource: 'web',
    })
    await until(() => client.getStreamManagementState() !== null)
    const resumes = () => inline ? server.inlineAuths.filter(a => a.answered === 'resumed').length : server.count('resume')

    server.held = [1, 2, 3].map(n =>
      `<message xmlns="jabber:client" from="bob@example.com/phone" to="alice@example.com/web" type="chat" id="away-${n}"><body>while away ${n}</body></message>`)
    server.answering = false // what the server sent stops changing once the queue is resent
    server.drop()
    await until(() => resumes() === 1 && server.held.length === 0)

    const acks = server.count('a')
    server.requestAck()
    await until(() => server.count('a') > acks)
    expect(Number(server.last('a')!.attrs.h)).toBe(server.sent)
  })

  // FLM-1236: transient chat states isolate checkpoint timing from durable message handling.
  it.each(['active', 'inactive'] as const)('resumes from the last ack sent by an %s page without an unload save', async (activity) => {
    stubSessionStorage(new Map())
    const received: string[] = []
    const openPage = async () => {
      client = new XMPPClient({ debug: false, storageAdapter: sessionStorageAdapter, shouldAutoReconnect: () => false })
      bindStoresForTesting(client, createMockStores())
      client.onStanza(stanza => {
        if (stanza.name === 'message') received.push(String(stanza.attrs.id))
      })
      await client.connect({
        jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
        skipDiscovery: true, resource: 'web',
      })
    }
    await openPage()
    await until(() => server.count('enable') === 1 && client.getStreamManagementState() !== null)
    server.answering = false
    const chatState = (id: string, state: 'composing' | 'paused' | 'active') =>
      `<message xmlns="jabber:client" from="bob@example.com/phone" to="alice@example.com/web" type="chat" id="${id}"><${state} xmlns="${NS_CHATSTATES}"/></message>`
    server.sendStanza(chatState('before-crash', 'composing'))
    await until(() => received.includes('before-crash'))
    const before = server.sent
    const acksBeforeCrash = server.count('a')
    const duringDebounce = 'during-debounce'
    if (activity === 'inactive') {
      client.setClientState('inactive')
    } else {
      server.requestAck()
      server.sendStanza(chatState(duringDebounce, 'paused'))
      await until(() => received.includes(duringDebounce))
    }
    await until(() => server.count('a') > acksBeforeCrash)
    const acknowledged = before + (activity === 'active' ? 1 : 0)
    expect(server.last('a')?.attrs.h).toBe(String(acknowledged))

    const closed = Promise.all([...server.sockets].map(socket => once(socket, 'close')))
    server.drop()
    await closed
    server.held = [chatState('while-away', 'active')]
    await openPage()
    await until(() => received.includes('while-away'))
    expect(server.count('enable')).toBe(1)
    expect(server.last('resume')?.attrs.h).toBe(String(acknowledged))

    const acksAfterResume = server.count('a')
    server.requestAck()
    await until(() => server.count('a') > acksAfterResume)
    expect(server.last('a')?.attrs.h).toBe(String(acknowledged + 1))
    expect(received).toEqual(activity === 'active'
      ? ['before-crash', duringDebounce, 'while-away']
      : ['before-crash', 'while-away'])
  })

  it('keeps the recoverable prefix for messages in the same read as fresh stream enable (FLM-1236)', async () => {
    const alice = 'alice@example.com'
    const bob = 'bob@example.com'
    const carol = 'carol@example.com'
    const first = 'platform-change'
    const second = 'arrival-time'
    const firstBody = 'Use platform three today'
    const secondBody = 'The train arrives at half past six'
    stubSessionStorage(new Map())
    vi.stubGlobal('indexedDB', new IDBFactory())
    messageCache._resetDBForTesting()
    chatStore.getState().reset()
    rosterStore.getState().switchAccount(alice)
    rosterStore.getState().setContacts([
      { jid: bob, name: 'Bob', presence: 'offline', subscription: 'both' },
      { jid: carol, name: 'Carol', presence: 'offline', subscription: 'both' },
    ])
    const heldWrite = deferred()
    const save = messageCache.saveMessageWithResult
    const cacheWrite = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
      if (message.id === first) await heldWrite.promise
      return 'conversationId' in message ? save('chat', message) : save('room', message)
    })
    server.afterEnable = [chatStanza(first, firstBody), chatStanza(second, secondBody, `${carol}/phone`)]
    coalesceEnableBurst(server.afterEnable.length)
    try {
      client = new XMPPClient({ debug: false, storageAdapter: sessionStorageAdapter, shouldAutoReconnect: () => false })
      await client.connect({ jid: alice, password: 'secret', server: `ws://localhost:${server.port}`, skipDiscovery: true, resource: 'web' })
      await vi.waitFor(async () => expect((await messageCache.getMessage('chat', carol, second))?.body).toBe(secondBody))
      expect(await messageCache.getMessage('chat', bob, first)).toBeNull()
      server.answering = false
      const before = server.count('a')
      server.requestAck()
      await until(() => server.count('a') > before)
      expect(server.last('a')?.attrs.h).toBe('0')
      expect(JSON.parse(sessionStorage.getItem(inboundAckStorageKey(alice)) ?? '{}')).toEqual({ id: client.getStreamManagementState()?.id, inbound: 0 })

      heldWrite.resolve()
      await until(() => server.count('a') > before + 1)
      expect(Number(server.last('a')?.attrs.h)).toBe(server.sent)
      expect((await messageCache.getMessage('chat', bob, first))?.body).toBe(firstBody)
    } finally {
      heldWrite.resolve()
      cacheWrite.mockRestore()
      await client?.disconnect()
      chatStore.getState().reset()
      messageCache._resetDBForTesting()
    }
  })

  it.each([
    ['stream close', `<close xmlns="${FRAMING}"/>`],
    ['parser error', '<presence></message>'],
  ])('saves a message parsed between fresh stream enable and %s (FLM-1236)', async (event, terminalFrame) => {
    const alice = 'alice@example.com'
    const bob = 'bob@example.com'
    const arrival = 'last-platform-update'
    const body = 'Meet at the south entrance'
    vi.stubGlobal('indexedDB', new IDBFactory())
    messageCache._resetDBForTesting()
    chatStore.getState().reset()
    rosterStore.getState().switchAccount(alice)
    rosterStore.getState().setContacts([{ jid: bob, name: 'Bob', presence: 'offline', subscription: 'both' }])
    server.afterEnable = [chatStanza(arrival, body), terminalFrame]
    coalesceEnableBurst(server.afterEnable.length)
    server.withholdingAcks = true
    let streamCloses = 0
    let receivedBadFormat = false
    server.wss.on('connection', socket => {
      client.connection.getClient()?.on('close', () => { streamCloses++ })
      socket.on('message', data => {
        const frame = data.toString()
        // The peer does not send IQ replies after closing its XML stream.
        if (frame.startsWith('<enable ')) server.answering = false
        if (frame.startsWith('<stream:error')) {
          receivedBadFormat = !!parse(frame).getChild('bad-format', 'urn:ietf:params:xml:ns:xmpp-streams')
        }
      })
    })
    try {
      client = new XMPPClient({ debug: false, shouldAutoReconnect: () => false })
      await client.connect({ jid: alice, password: 'secret', server: `ws://localhost:${server.port}`, skipDiscovery: true, resource: 'web' })
      await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, arrival))?.body).toBe(body))
      if (event === 'stream close') {
        expect(streamCloses, 'The client emits a stream close').toBe(1)
      } else {
        await vi.waitFor(() => expect(receivedBadFormat, 'The peer receives a bad-format stream error').toBe(true))
      }
    } finally {
      await client?.disconnect()
      chatStore.getState().reset()
      messageCache._resetDBForTesting()
    }
  })

  // FLM-1236 review: later stanzas cannot make an earlier unfinished message safe to skip.
  it.each(['active', 'inactive'] as const)('acks only the recoverable prefix on an %s page, then catches up without another request', async activity => {
    stubSessionStorage(new Map())
    vi.stubGlobal('indexedDB', new IDBFactory())
    messageCache._resetDBForTesting()
    chatStore.getState().reset()
    const first = 'waiting-for-cache'
    const second = 'saved-out-of-order'
    const heldWrite = deferred()
    const secondSaved = deferred()
    const save = messageCache.saveMessageWithResult
    const cacheWrite = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
      if (message.id === first) await heldWrite.promise
      const result = await ('conversationId' in message ? save('chat', message) : save('room', message))
      if (message.id === second) secondSaved.resolve()
      return result
    })
    try {
      client = new XMPPClient({ debug: false, storageAdapter: sessionStorageAdapter, shouldAutoReconnect: () => false })
      await client.connect({
        jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
        skipDiscovery: true, resource: 'web',
      })
      await until(() => server.count('enable') === 1 && client.getStreamManagementState() !== null)
      rosterStore.getState().addOrUpdateContact({ jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' })
      if (activity === 'inactive') {
        const initialAcks = server.count('a')
        client.setClientState('inactive')
        await until(() => server.count('a') > initialAcks)
      }
      server.answering = false
      const before = server.sent
      const acks = server.count('a')
      server.sendChat(first, 'See you at the station')
      server.sendChat(second, 'I will wait by the clock')
      await secondSaved.promise
      expect((await messageCache.getMessage('chat', 'bob@example.com', second))?.body).toBe('I will wait by the clock')
      expect(await messageCache.getMessage('chat', 'bob@example.com', first)).toBeNull()

      server.requestAck()
      await until(() => server.count('a') > acks)
      expect(server.last('a')?.attrs.h).toBe(String(before))
      client.persistSmState()
      const saved = await sessionStorageAdapter.getSessionState('alice@example.com')
      expect(saved?.smInbound).toBe(before)
      expect(JSON.parse(sessionStorage.getItem(inboundAckStorageKey('alice@example.com')) ?? '{}')).toEqual({ id: saved?.smId, inbound: before })

      heldWrite.resolve()
      await until(() => server.count('a') > acks + 1)
      expect(server.last('a')?.attrs.h).toBe(String(before + 2))
      expect((await messageCache.getMessage('chat', 'bob@example.com', first))?.body).toBe('See you at the station')
    } finally {
      heldWrite.resolve()
      cacheWrite.mockRestore()
      await client?.disconnect()
      chatStore.getState().reset()
      messageCache._resetDBForTesting()
    }
  })

  // FLM-1236 review: a replay on a surviving page can match a row whose write never finished.
  it('does not acknowledge a replay against a resident-only duplicate', async () => {
    stubSessionStorage(new Map())
    vi.stubGlobal('indexedDB', new IDBFactory())
    messageCache._resetDBForTesting()
    chatStore.getState().reset()
    const id = 'in-memory-during-reconnect'
    const body = 'The train is at platform two'
    const received = deferred()
    const resumeWrite = deferred()
    const save = messageCache.saveMessageWithResult
    const cacheWrite = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
      if (message.id === id) {
        received.resolve()
        await resumeWrite.promise
      }
      return 'conversationId' in message ? save('chat', message) : save('room', message)
    })
    try {
      client = new XMPPClient({ debug: false, storageAdapter: sessionStorageAdapter })
      await client.connect({
        jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
        skipDiscovery: true, resource: 'web',
      })
      await until(() => server.count('enable') === 1 && client.getStreamManagementState() !== null)
      rosterStore.getState().addOrUpdateContact({ jid: 'bob@example.com', name: 'Bob', presence: 'offline', subscription: 'both' })
      const peer = 'bob@example.com'
      chatStore.setState({ activeConversationId: peer })
      server.answering = false
      const before = server.sent
      server.sendChat(id, body)
      await received.promise
      expect(chatStore.getState().messages.get(peer)?.map(message => message.id)).toEqual([id])
      expect(await messageCache.getMessage('chat', peer, id)).toBeNull()

      server.held = [chatStanza(id, body)]
      server.drop()
      await until(() => server.count('resume') === 1 && client.getStreamManagementState()?.id === server.last('resume')?.attrs.previd)
      expect(server.last('resume')?.attrs.h).toBe(String(before))
      const acks = server.count('a')
      server.requestAck()
      await until(() => server.count('a') > acks)
      expect(server.last('a')?.attrs.h).toBe(String(before))
      expect(chatStore.getState().messages.get(peer)?.map(message => message.id)).toEqual([id])

      resumeWrite.resolve()
      await until(() => server.count('a') > acks + 1)
      expect(server.last('a')?.attrs.h).toBe(String(before + 1))
      expect((await messageCache.getMessage('chat', peer, id))?.body).toBe(body)
    } finally {
      resumeWrite.resolve()
      cacheWrite.mockRestore()
      client?.cancelReconnect()
      await client?.disconnect()
      chatStore.getState().reset()
      messageCache._resetDBForTesting()
    }
  })

  describe('FLM-1236 recoverable acknowledgement review', () => {
    const alice = 'alice@example.com'
    const bob = 'bob@example.com'
    const carol = 'carol@example.com'

    let mayReconnect: boolean
    async function openReviewPage() {
      client = new XMPPClient({ debug: false, storageAdapter: sessionStorageAdapter, shouldAutoReconnect: () => mayReconnect })
      await client.connect({ jid: alice, password: 'secret', server: `ws://localhost:${server.port}`, skipDiscovery: true, resource: 'web' })
    }

    beforeEach(async () => {
      stubSessionStorage(new Map())
      vi.stubGlobal('indexedDB', new IDBFactory())
      messageCache._resetDBForTesting()
      chatStore.getState().reset()
      mayReconnect = true
      await openReviewPage()
      await until(() => server.count('enable') === 1 && client.getStreamManagementState() !== null)
      rosterStore.getState().setContacts([
        { jid: bob, name: 'Bob', presence: 'offline', subscription: 'both' },
        { jid: carol, name: 'Carol', presence: 'offline', subscription: 'both' },
      ])
      server.answering = false
    })

    afterEach(async () => {
      vi.restoreAllMocks()
      client?.cancelReconnect()
      await client?.disconnect()
      chatStore.getState().reset()
      messageCache._resetDBForTesting()
    })

    const chatKey = `xmpp-chat-storage:${alice}`

    async function readAck({ flushMetadata = true } = {}) {
      if (flushMetadata) chatPersistence.flushKey(chatKey)
      const previous = server.count('a')
      server.requestAck()
      await until(() => server.count('a') > previous)
      return Number(server.last('a')?.attrs.h)
    }

    const savedChatState = () => JSON.parse(localStorage.getItem(chatKey) ?? 'null')?.state

    function failMetadataWrites(storageKey = chatKey, { held = false } = {}) {
      const failed = deferred()
      const setItem = localStorageMock.setItem.getMockImplementation()!
      let attempts = 0
      let unavailable = true
      vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (key === storageKey) {
          attempts++
          if (unavailable) {
            unavailable = held
            failed.resolve()
            throw new Error('Metadata storage is temporarily unavailable')
          }
        }
        setItem(key, value)
      })
      return { failed: failed.promise, attempts: () => attempts, restoreWrites: () => { unavailable = false } }
    }

    it.each([
      'first contact message',
      'first reply after a local send',
      'first reply after a different chat saved the outgoing preview',
    ] as const)('restores one unread after acknowledging the saved %s without a trailing metadata write', async arrival => {
      chatPersistence.flushKey(chatKey)
      const schedule = chatPersistence.schedule
      let held: Parameters<typeof schedule> | undefined
      const trailing = vi.spyOn(chatPersistence, 'schedule').mockImplementation((...args) => {
        if (args[0] === chatKey) held = args
        else schedule(...args)
      })
      const commitHeldSnapshot = () => {
        expect(held).toBeDefined()
        if (held) schedule(...held)
        chatPersistence.flushKey(chatKey)
        held = undefined
      }
      if (arrival !== 'first contact message') {
        chatStore.getState().addConversation({ id: bob, name: 'Bob', type: 'chat', unreadCount: 0 })
        const outgoing = await client.messages.sendMessage(bob, 'I have reached the station')
        expect(chatStore.getState().conversations.get(bob)?.lastMessage?.id).toBe(outgoing)
        expect(savedChatState()?.conversationEntities?.some(([jid]: [string]) => jid === bob) ?? false).toBe(false)
        if (arrival === 'first reply after a different chat saved the outgoing preview') {
          server.sendStanza(chatStanza('first-message-from-carol', 'I have the tickets', `${carol}/phone`))
          await until(() => chatStore.getState().conversations.get(carol)?.unreadCount === 1)
          commitHeldSnapshot()
          expect(await readAck()).toBe(server.sent)
          expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({
            unreadCount: 0, lastMessage: { id: outgoing },
          })
        }
      }
      const id = 'first-message-from-bob'
      const body = 'Are you at the station yet?'
      const before = server.sent
      server.sendChat(id, body)
      await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.body).toBe(body))
      expect(await readAck({ flushMetadata: false })).toBe(before)
      commitHeldSnapshot()
      expect(await readAck()).toBe(server.sent)

      chatStore.getState().switchAccount(alice)
      expect(chatStore.getState().conversations.get(bob)?.unreadCount).toBe(1)
      expect(chatStore.getState().conversations.get(bob)?.lastMessage?.id).toBe(id)
      trailing.mockRestore()
    })

    it('restores a previously unreadable chat on same-account reconnect before saving and acknowledging replay', async () => {
      server.sendChat('meeting-plan', 'Meet me at the station')
      await until(() => chatStore.getState().conversations.get(bob)?.unreadCount === 1)
      chatStore.getState().setDraft(bob, 'I have the tickets')
      chatStore.getState().setDraft(carol, 'Meet at the station')
      const before = server.sent
      expect(await readAck()).toBe(before)
      const saved = localStorage.getItem(chatKey)
      const read = localStorageMock.getItem.getMockImplementation()!
      let rejected = false
      vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
        if (key === chatKey && !rejected) {
          rejected = true
          throw new Error('Chat storage temporarily unavailable')
        }
        return read(key)
      })
      chatStore.getState().switchAccount(alice)
      expect(chatStore.getState().conversations.has(bob)).toBe(false)
      expect(localStorage.getItem(chatKey)).toBe(saved)
      chatStore.getState().setDraft(bob, 'I have the updated tickets')
      expect(localStorage.getItem(chatKey)).toBe(saved)

      const id = 'station-entrance'
      const body = 'Use the front entrance'
      const releaseCache = await holdStoreWrites(`fluux-message-cache:${alice}`, 'messages-canonical', id)
      try {
        server.held = [chatStanza(id, body, `${bob}/phone`)]
        server.drop()
        await until(() => server.held.length === 0)
        expect(chatStore.getState().getDraft(bob)).toBe('I have the updated tickets')
        expect(chatStore.getState().getDraft(carol)).toBe('Meet at the station')
        expect(await readAck()).toBe(before)
        await releaseCache()
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.body).toBe(body))
        expect(await readAck()).toBe(before + 1)
        expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({
          unreadCount: 2, lastMessage: { id },
        })
      } finally {
        await releaseCache()
      }
    })

    it('coalesces separately committed chat arrivals without acknowledging an unsaved unread count', async () => {
      server.sendChat('meeting-plan', 'Meet me at the station')
      await until(() => chatStore.getState().conversations.get(bob)?.unreadCount === 1)
      client.setClientState('inactive')
      const before = server.sent
      expect(await readAck()).toBe(before)
      const writes = vi.spyOn(localStorage, 'setItem')
      writes.mockClear()
      chatStore.setState({ activeConversationId: carol })
      const writeCount = () => writes.mock.calls.filter(([key]) => key === chatKey).length
      expect(writeCount()).toBe(1)

      const updates = [
        ['platform', 'The train now leaves from platform three'],
        ['tickets', 'I have both tickets'],
        ['carriage', 'Meet me at the front carriage'],
        ['arrival', 'I will be there at ten past'],
      ]
      for (const [id, body] of updates) {
        server.sendChat(id, body)
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.body).toBe(body), { interval: 10 })
      }
      expect(writeCount()).toBe(1)
      expect(await readAck({ flushMetadata: false })).toBe(before)
      expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ unreadCount: 1 })
      expect(await readAck()).toBe(server.sent)
      expect(writeCount()).toBe(2)
      expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ unreadCount: 5 })
    })

    it('acknowledges the final message only after retrying its failed metadata snapshot', async () => {
      server.sendChat('meeting-plan', 'Meet me at the station')
      await until(() => chatStore.getState().conversations.get(bob)?.unreadCount === 1)
      const before = server.sent
      expect(await readAck()).toBe(before)
      chatStore.setState({ activeConversationId: carol })
      const { failed, attempts } = failMetadataWrites()
      const id = 'last-station-update'
      const body = 'The front entrance is open'
      server.sendChat(id, body)
      await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.body).toBe(body))
      await failed
      expect(await readAck({ flushMetadata: false })).toBe(before)
      expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ unreadCount: 1 })
      await until(() => Number(server.last('a')?.attrs.h) === before + 1, 4000)
      expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ unreadCount: 2 })
      expect(attempts()).toBe(2)
    })

    it('acknowledges later saved traffic without reviving an intentionally deleted chat during replay', async () => {
      const id = 'bob-while-away'
      const next = 'carol-while-away'
      server.sendChat('bob-existing-chat', 'Meet me at the station')
      await until(() => chatStore.getState().conversations.has(bob))
      const before = server.sent
      expect(await readAck()).toBe(before)
      const releaseCache = await holdStoreWrites(`fluux-message-cache:${alice}`, 'messages-canonical', id)
      const first = chatStanza(id, 'I will wait for you').replace('</message>',
        `<delay xmlns="urn:xmpp:delay" from="example.com" stamp="${new Date().toISOString()}"/></message>`)
      try {
        server.held = [first, chatStanza(next, 'I have the tickets', `${carol}/phone`)]
        server.drop()
        await until(() => server.held.length === 0)
        expect(await readAck()).toBe(before)
        chatStore.getState().deleteConversation(bob)
        await releaseCache()
        await until(() => chatStore.getState().conversations.get(carol)?.unreadCount === 1)
        expect(await readAck()).toBe(server.sent)
        expect(chatStore.getState().conversations.has(bob)).toBe(false)
        expect(await messageCache.getMessage('chat', bob, id)).toBeNull()
        expect((await messageCache.getMessage('chat', carol, next))?.body).toBe('I have the tickets')
      } finally {
        await releaseCache()
      }
    })

    const retract = (target: string) => server.sendStanza(`<message xmlns="jabber:client" from="${bob}/phone" to="${alice}/web" type="chat" id="retract-${target}"><retract xmlns="${NS_RETRACT}" id="${target}"/></message>`)
    const archivedChat = (id: string, body: string, archiveId = id) => chatStanza(id, body).replace('</message>',
      `<stanza-id xmlns="${NS_STANZA_ID}" by="${alice}" id="${archiveId}"/></message>`)

    function blockChatSnapshot() {
      const read = localStorageMock.getItem.getMockImplementation()!
      const unavailable = vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
        if (key === chatKey) throw new Error('Chat storage temporarily unavailable')
        return read(key)
      })
      chatStore.getState().switchAccount(alice)
      return () => unavailable.mockRestore()
    }

    it('saves pending retractions and successive arrivals across hydration without reconnecting', async () => {
      server.sendChat('meeting-plan', 'Meet me at the station')
      await until(() => chatStore.getState().conversations.get(bob)?.unreadCount === 1)
      const before = server.sent
      expect(await readAck()).toBe(before)
      const restoreReads = blockChatSnapshot()
      const absent = 'old-platform'
      retract(absent)
      await until(() => chatStore.getState().pendingRetractions.get(bob)?.some(record => record.targetId === absent) === true)

      const first = 'platform-change'
      const second = 'station-clock'
      const heldWrite = deferred()
      const save = messageCache.saveMessageWithResult
      const cacheWrite = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
        if (message.id === first) await heldWrite.promise
        return 'conversationId' in message ? save('chat', message) : save('room', message)
      })
      try {
        server.sendChat(first, 'The platform has changed')
        server.sendStanza(chatStanza(second, 'I will wait by the clock', `${carol}/phone`))
        expect(await readAck({ flushMetadata: false })).toBe(before)
        restoreReads()
        await chatStore.persist.rehydrate()
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', carol, second))?.body).toBe('I will wait by the clock'))
        expect(await messageCache.getMessage('chat', bob, first)).toBeNull()
        expect(await readAck()).toBe(before + 1)
        expect(new Map(savedChatState()?.pendingRetractions).get(bob)).toMatchObject([{ targetId: absent }])
        expect(chatStore.getState().conversations.get(carol)?.unreadCount).toBe(1)

        heldWrite.resolve()
        await until(() => Number(server.last('a')?.attrs.h) === before + 3)
        expect((await messageCache.getMessage('chat', bob, first))?.body).toBe('The platform has changed')
        const metadata = new Map(savedChatState()?.conversationMeta)
        expect(metadata.get(bob)).toMatchObject({ unreadCount: 2, lastMessage: { id: first } })
        expect(metadata.get(carol)).toMatchObject({ unreadCount: 1, lastMessage: { id: second } })
        expect(server.count('resume')).toBe(0)
      } finally {
        heldWrite.resolve()
        cacheWrite.mockRestore()
      }
    })

    it('retries one unreadable snapshot on a live stream and waits for both saves', async () => {
      server.sendChat('train-plan', 'Meet me at the station')
      await until(() => chatStore.getState().conversations.get(bob)?.unreadCount === 1)
      const before = server.sent
      expect(await readAck()).toBe(before)
      const getItem = localStorageMock.getItem.getMockImplementation()!
      let reads = 0
      let unavailable = true
      const read = vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
        if (key === chatKey) {
          reads++
          if (unavailable) throw new Error('Chat storage temporarily unavailable')
        }
        return getItem(key)
      })
      chatStore.getState().switchAccount(alice)
      const first = 'entrance-for-train'
      const second = 'seats-for-train'
      const body = 'I found two seats'
      const releaseCache = await holdStoreWrites(`fluux-message-cache:${alice}`, 'messages-canonical', first)
      const schedule = chatPersistence.schedule
      let held: Parameters<typeof schedule> | undefined
      const metadata = vi.spyOn(chatPersistence, 'schedule').mockImplementation((...args) => {
        if (args[0] === chatKey) held = args
        else schedule(...args)
      })
      try {
        server.sendChat(first, 'Use the front entrance')
        server.sendChat(second, body)
        expect(await readAck({ flushMetadata: false })).toBe(before)
        expect(reads).toBe(1)
        unavailable = false
        await until(() => chatStore.getState().conversations.get(bob)?.unreadCount === 3)
        expect(reads).toBe(2)
        expect(await readAck({ flushMetadata: false })).toBe(before)
        await releaseCache()
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, second))?.body).toBe(body))
        expect(await readAck({ flushMetadata: false })).toBe(before)
        expect(held).toBeDefined()
        schedule(...held!)
        chatPersistence.flushKey(chatKey)
        await until(() => Number(server.last('a')?.attrs.h) === before + 2)
        expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ unreadCount: 3, lastMessage: { id: second } })
        expect(server.count('resume')).toBe(0)
        expect(server.count('enable')).toBe(1)
      } finally {
        await releaseCache()
        read.mockRestore()
        metadata.mockRestore()
      }
    })

    it.each([
      { restore: 'warm reconnect', cold: false },
      { restore: 'cold reconnect', cold: true },
      { restore: 'cold account load', cold: true },
      { restore: 'warm reconnect after ledger compaction', cold: false, compacted: true },
      { restore: 'cold reconnect after ledger compaction', cold: true, compacted: true },
      { restore: 'live reload after failed ledger reads', cold: true, failedLoads: true },
      { restore: 'live reload after a failed cache read', cold: false, compacted: true, failedCache: true },
      { restore: 'live reload with a delayed arrival and archive refresh', cold: false, compacted: true, checkWhileHeld: true },
    ])('does not republish a retracted preview on $restore', async ({ restore, cold, compacted, failedLoads, failedCache, checkWhileHeld }) => {
      const id = `platform-two-meeting-${restore.replaceAll(' ', '-')}`
      const body = 'Meet on platform two'
      const intact = 'I have the printed tickets'
      server.sendStanza(chatStanza(`carol-tickets-${id}`, intact, `${carol}/phone`))
      const archiveId = `archive-${id}`
      server.sendStanza(chatStanza(id, body).replace('</message>',
        `<stanza-id xmlns="${NS_STANZA_ID}" by="${alice}" id="${archiveId}"/></message>`))
      await until(() => chatStore.getState().conversations.get(bob)?.lastMessage?.id === id)
      expect(await readAck()).toBe(server.sent)
      expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ lastMessage: { body, stanzaId: archiveId } })
      const restoreReads = blockChatSnapshot()
      expect(chatStore.getState().conversations.has(bob)).toBe(false)
      const { restoreWrites } = failMetadataWrites(chatKey, { held: true })
      retract(id)
      await readAck({ flushMetadata: false })
      await until(() => Number(server.last('a')?.attrs.h) === server.sent)
      expect(await messageCache.getMessage('chat', bob, id)).toMatchObject({ stanzaId: archiveId, isRetracted: true, body: '' })
      if (compacted) {
        const records = (await retractionLedgerStore.loadRetractions(alice)).filter(record => record.stanzaId === archiveId)
        expect(records).toHaveLength(1)
        await retractionLedgerStore.persistRetractions(alice, [], records.map(record => record.key))
        _clearRetractedIdentitiesForTesting()
        if (!cold) expect(await ensureRetractionLedger(alice)).toBe(true)
      }
      const releaseLedger = cold && !failedLoads
        ? await holdStoreWrites(`fluux-retraction-ledger:${alice}`, 'retractions', id)
        : undefined
      const rejectedReads = failedLoads
        ? vi.spyOn(retractionLedgerStore, 'loadRetractions').mockRejectedValue(new Error('Ledger temporarily unavailable'))
        : undefined
      const releaseCache = checkWhileHeld ? await holdStoreWrites(`fluux-message-cache:${alice}`, 'messages-canonical', id) : undefined
      const previews: string[] = []
      const unsubscribe = chatStore.subscribe(state => {
        const preview = state.conversations.get(bob)?.lastMessage
        if (preview) previews.push(preview.body)
      })
      try {
        if (cold) _clearRetractedIdentitiesForTesting()
        restoreReads()
        restoreWrites()
        expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ lastMessage: { body } })
        if (rejectedReads) {
          await chatStore.persist.rehydrate()
          await until(() => rejectedReads.mock.calls.length >= 2)
          expect(chatStore.getState().conversations.get(carol)?.lastMessage?.body).toBe('')
          expect(chatStore.getState().conversations.get(bob)?.lastMessage?.body).toBe('')
          rejectedReads.mockRestore()
          await searchIndex.search('printed tickets')
          expect(server.count('resume')).toBe(0)
        } else if (failedCache) {
          const probe = vi.spyOn(messageCache, 'readCachedRetractions')
          const transaction = IDBDatabase.prototype.transaction
          let rejected = false
          const faulty = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
            if (!rejected && this.name === `fluux-message-cache:${alice}` && Array.isArray(args[0]) && args[0].includes('messages-canonical') && args[1] === 'readonly') {
              rejected = true
              throw new DOMException('Cache read failed', 'InvalidStateError')
            }
            return transaction.apply(this, args)
          })
          try {
            await chatStore.persist.rehydrate()
            await until(() => probe.mock.calls.length > 0)
            await probe.mock.results[0].value
            expect(chatStore.getState().conversations.get(carol)?.lastMessage?.body).toBe('')
            expect(chatStore.getState().conversations.get(bob)?.lastMessage?.body).toBe('')
            await until(() => chatStore.getState().conversations.get(carol)?.lastMessage?.body === intact)
            expect(probe).toHaveBeenCalledTimes(2)
          } finally {
            faulty.mockRestore()
            probe.mockRestore()
          }
        } else if (releaseCache) {
          await chatStore.persist.rehydrate()
          const preview = chatStore.getState().conversations.get(bob)?.lastMessage
          expect(preview).toMatchObject({ id, body: '' })
          expect(preview?.timestamp).toBeInstanceOf(Date)
          const earlier = new Date(preview!.timestamp.getTime() - 60_000).toISOString()
          const refreshed = new Date(preview!.timestamp.getTime() + 1000).toISOString()
          chatStore.getState().archiveConversation(bob)
          server.archive = [{ id, archiveId, body, stamp: refreshed }]
          server.answering = true
          try {
            await getInternalSurfaceForTesting(client).mam.refreshArchivedConversationPreviews()
          } finally {
            server.answering = false
          }
          expect(server.seen.some(stanza => stanza.ns === 'urn:xmpp:mam:2')).toBe(true)
          expect(previews).not.toContain(body)
          expect(chatStore.getState().conversations.get(bob)?.lastMessage).toMatchObject({ id, body: '' })
          chatStore.getState().refreshLastMessageContent(bob, archiveId, { body })
          expect(previews).not.toContain(body)
          server.sendStanza(chatStanza('older-station-plan', 'Meet outside the station').replace('</message>',
            `<delay xmlns="urn:xmpp:delay" from="example.com" stamp="${earlier}"/></message>`))
          await until(() => !!chatStore.getState().messages.get(bob)?.some(message => message.id === 'older-station-plan'))
          expect(chatStore.getState().conversations.get(bob)?.lastMessage).toMatchObject({ id, body: '' })
          await releaseCache()
        } else if (restore === 'cold account load') {
          setStorageScopeJid(carol)
          chatStore.getState().switchAccount(carol)
          setStorageScopeJid(alice)
          chatStore.getState().switchAccount(alice)
        } else {
          server.drop()
          await until(() => server.count('resume') === 1 && chatStore.getState().conversations.has(bob))
          expect(Number(server.last('resume')?.attrs.h)).toBe(server.sent)
        }
        if (releaseLedger) {
          expect(chatStore.getState().conversations.get(bob)?.lastMessage).toMatchObject({ id, body: '' })
          expect(chatStore.getState().conversations.get(carol)?.lastMessage?.body).toBe('')
          chatStore.getState().setDraft(carol, 'I will bring a map')
          chatPersistence.flushKey(chatKey)
          expect(new Map(savedChatState()?.conversationMeta).get(carol)).toMatchObject({ lastMessage: { body: intact } })
          await releaseLedger()
        }
        await until(() => chatStore.getState().conversations.get(carol)?.lastMessage?.body === intact)
        expect(previews).not.toContain(body)
        expect(chatStore.getState().conversations.get(bob)?.lastMessage).toMatchObject({ id, isRetracted: true, body: '' })
        chatPersistence.flushKey(chatKey)
        expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({ lastMessage: { id, isRetracted: true, body: '' } })
      } finally {
        rejectedReads?.mockRestore()
        await releaseCache?.()
        await releaseLedger?.()
        unsubscribe()
      }
    })

    it.each(['idle', 'active'] as const)('acknowledges a pending chat retraction after its failed snapshot retries from an %s window', async window => {
      const before = server.sent
      expect(await readAck()).toBe(before)
      if (window === 'active') chatStore.setState({ activeConversationId: carol })
      const { failed, attempts, restoreWrites } = failMetadataWrites(chatKey, { held: true })
      const id = 'station-directions-awaiting-delivery'
      retract(id)
      await failed
      expect(await readAck({ flushMetadata: false })).toBe(before)
      expect(attempts()).toBe(1)
      expect(new Map(savedChatState()?.pendingRetractions).has(bob)).toBe(false)
      restoreWrites()
      await until(() => Number(server.last('a')?.attrs.h) === before + 1, 4000)
      expect(new Map(savedChatState()?.pendingRetractions).get(bob)).toMatchObject([{ targetId: id }])
      expect(attempts()).toBe(2)
    })

    it('acknowledges a retained-only retraction from its saved pending record after a ledger failure', async () => {
      const id = 'outgoing-train-details'
      chatStore.getState().addConversation({ id: bob, name: 'Bob', type: 'chat', unreadCount: 0, lastMessage: {
        id, originId: id, stanzaId: undefined, type: 'chat', conversationId: bob, from: alice, body: 'Meet by the ticket machine',
        timestamp: new Date(), isOutgoing: true,
      } })
      chatPersistence.flushKey(chatKey)
      await chatStore.persist.rehydrate()
      expect(chatStore.getState().conversations.get(bob)?.lastMessage?.body).toBe('')
      const failedMark = vi.spyOn(messageCache, 'updateChatMessageIf').mockResolvedValueOnce('failed')
      try {
        await expect(chatStore.getState().markUnconfirmedDelivery(bob, id)).resolves.toBe(false)
      } finally {
        failedMark.mockRestore()
      }
      chatStore.getState().updateLastMessagePreview(bob, {
        id: 'later-plan', originId: undefined, stanzaId: undefined, type: 'chat', conversationId: bob, from: alice,
        body: 'I will wait by the clock',
        timestamp: new Date(Date.now() + 1000), isOutgoing: true,
      })
      const before = server.sent
      expect(await readAck()).toBe(before)
      expect(new Map(savedChatState()?.previewDeliverySources).size).toBe(1)
      expect(await messageCache.getMessage('chat', bob, id)).toBeNull()
      const { failed, restoreWrites } = failMetadataWrites(chatKey, { held: true })
      const ledgerRejected = deferred()
      const writeLedger = retractionLedgerStore.persistRetractions
      let ledgerUnavailable = true
      vi.spyOn(retractionLedgerStore, 'persistRetractions').mockImplementation(async (...args) => {
        if (!ledgerUnavailable) return writeLedger(...args)
        ledgerRejected.resolve()
        throw new Error('Ledger write temporarily unavailable')
      })
      server.sendStanza(`<message xmlns="jabber:client" from="${alice}/phone" to="${bob}" type="chat" id="retract-${id}"><retract xmlns="${NS_RETRACT}" id="${id}"/></message>`)
      await Promise.all([failed, ledgerRejected.promise])
      expect(await readAck({ flushMetadata: false })).toBe(before)
      expect(new Map(savedChatState()?.pendingRetractions).has(bob)).toBe(false)
      restoreWrites()
      await until(() => Number(server.last('a')?.attrs.h) === before + 1, 4000)
      expect(new Map(savedChatState()?.pendingRetractions).get(bob)).toMatchObject([{ targetId: id, actorJid: alice }])
      ledgerUnavailable = false
      server.sendStanza(chatStanza('different-chat-after-retraction', 'I have the tickets', `${carol}/phone`))
      await vi.waitFor(async () => expect((await messageCache.getMessage('chat', carol, 'different-chat-after-retraction'))?.body).toBe('I have the tickets'))
      expect(await readAck()).toBe(before + 2)
      expect(server.count('enable')).toBe(1)
    })

    const room = 'travel-team@conference.example.com'
    const roomPendingKey = `fluux-room-pending-retractions:${alice}`
    const pendingRoomSnapshot = () => new Map(JSON.parse(localStorage.getItem(roomPendingKey) ?? '[]'))
    const retractInRoom = (id: string, moderation: boolean) => server.sendStanza(
      `<message xmlns="jabber:client" from="${room}${moderation ? '' : '/bob'}" to="${alice}/web" type="groupchat" id="retract-${id}">` +
      `<retract xmlns="${NS_RETRACT}" id="${id}">` +
      (moderation ? `<moderated xmlns="${NS_MESSAGE_MODERATE}" by="${room}/admin"/>` : '') +
      '</retract></message>',
    )

    async function joinReviewRoom() {
      roomStore.getState().reset()
      localStorage.removeItem(roomPendingKey)
      server.answering = true
      await client.rooms.joinRoom(room, 'alice')
      await until(() => roomStore.getState().rooms.get(room)?.joined === true)
      server.answering = false
    }

    it.each(['participant retraction', 'room-service moderation'] as const)('acknowledges a pending %s only after the account snapshot retry', async kind => {
      await joinReviewRoom()
      const before = server.sent
      expect(await readAck()).toBe(before)
      const { failed, attempts, restoreWrites } = failMetadataWrites(roomPendingKey, { held: true })
      const id = 'room-directions-not-yet-delivered'
      const moderation = kind === 'room-service moderation'
      try {
        retractInRoom(id, moderation)
        await failed
        expect(await readAck({ flushMetadata: false })).toBe(before)
        expect(attempts()).toBe(1)
        expect(pendingRoomSnapshot().has(room)).toBe(false)
        restoreWrites()
        await until(() => Number(server.last('a')?.attrs.h) === before + 1, 4000)
        expect(pendingRoomSnapshot().get(room)).toMatchObject([{ targetId: id,
          ...(moderation ? { actorJid: room, moderation: { isModerated: true } } : { actorJid: `${room}/bob` }),
        }])
        expect(attempts()).toBe(2)
      } finally {
        roomStore.getState().reset()
        localStorage.removeItem(roomPendingKey)
      }
    })

    it('acknowledges a pending room retraction when a durable replacement wins the snapshot retry', async () => {
      await joinReviewRoom()
      const before = server.sent
      expect(await readAck()).toBe(before)
      const { failed } = failMetadataWrites(roomPendingKey, { held: true })
      const id = 'room-directions-replaced-before-save'
      try {
        retractInRoom(id, false)
        await failed
        expect(await readAck({ flushMetadata: false })).toBe(before)
        server.sendStanza(`<message xmlns="jabber:client" from="${room}/bob" to="${alice}/web" type="groupchat" id="${id}"><body>Use the old station entrance</body><stanza-id xmlns="${NS_STANZA_ID}" by="${room}" id="${id}"/></message>`)
        await vi.waitFor(async () => expect((await messageCache.getMessage('room', room, id))?.isRetracted).toBe(true))
        expect(await readAck({ flushMetadata: false })).toBe(before + 2)
        expect(pendingRoomSnapshot().has(room)).toBe(false)
      } finally {
        roomStore.getState().reset()
        localStorage.removeItem(roomPendingKey)
      }
    })

    it('keeps an acknowledged pending retraction on disk while the target and verified ledger writes are held', async () => {
      const id = 'late-bob-message'
      const pendingFromDisk = () => (savedChatState()?.pendingRetractions ?? []).flatMap(([, records]: [string, Array<{ targetId: string }>]) => records.map(record => record.targetId))
      retract(id)
      await until(() => pendingFromDisk().includes(id))
      const before = server.sent
      expect(await readAck()).toBe(before)
      const body = 'Use the old station entrance'
      const cacheWrite = deferred()
      const reachedWrite = deferred()
      const save = messageCache.saveMessageWithResult
      const cache = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
        if (message.id === id && 'conversationId' in message) {
          reachedWrite.resolve()
          // Hold the save, not the preceding archive lookup that verifies its target.
          await cacheWrite.promise
        }
        return 'conversationId' in message ? save('chat', message) : save('room', message)
      })
      const exposed: string[] = []
      const unsubscribe = chatStore.subscribe(state => {
        for (const message of [...(state.messages.get(bob) ?? []), state.conversations.get(bob)?.lastMessage]) {
          if (message?.id === id && message.body) exposed.push(message.body)
        }
      })
      let releaseLedger: (() => Promise<void>) | undefined
      try {
        releaseLedger = await holdStoreWrites(`fluux-retraction-ledger:${alice}`, 'retractions', id)
        chatStore.setState({ activeConversationId: bob })
        server.sendStanza(archivedChat(id, body))
        await reachedWrite.promise
        expect(chatStore.getState().messages.get(bob)?.find(message => message.id === id)).toMatchObject({ isRetracted: true, body: '' })
        expect(await messageCache.getMessage('chat', bob, id)).toBeNull()
        expect(await readAck()).toBe(before)
        chatPersistence.flush()
        expect(pendingFromDisk()).toEqual([id])
        await releaseLedger()
        await until(() => !chatStore.getState().pendingRetractions.has(bob))
        chatPersistence.flush()
        expect(pendingFromDisk()).toEqual([])
        expect(await readAck()).toBe(before)
        cacheWrite.resolve()
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.isRetracted).toBe(true))
        expect(await readAck()).toBe(before + 1)
        expect(exposed).not.toContain(body)
      } finally {
        unsubscribe()
        cacheWrite.resolve()
        cache.mockRestore()
        await releaseLedger?.()
      }
    })

    it('acknowledges a transactionally saved tombstone after its chat metadata is saved, without a second row write', async () => {
      const id = 'old-entrance-directions'
      retract(id)
      await until(() => new Map(savedChatState()?.pendingRetractions).has(bob))
      const before = server.sent
      expect(await readAck()).toBe(before)
      const [socket] = server.sockets
      const metadata = failMetadataWrites(chatKey, { held: true })
      const save = messageCache.saveMessageWithResult
      const cache = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
        if (message.id === id) return false
        return 'conversationId' in message ? save('chat', message) : save('room', message)
      })
      try {
        server.sendStanza(archivedChat(id, 'Use the old station entrance', 'archive-station-directions'))
        await vi.waitFor(async () => expect(await messageCache.getMessage('chat', bob, id)).toMatchObject({ isRetracted: true, body: '' }))
        await metadata.failed
        expect(new Map(savedChatState()?.conversationMeta).get(bob)).not.toMatchObject({ lastMessage: { id } })
        expect(await readAck({ flushMetadata: false })).toBe(before)

        metadata.restoreWrites()
        await vi.waitFor(() => expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({
          lastMessage: { id, isRetracted: true, body: '' },
        }), { timeout: 3000 })
        expect(await readAck()).toBe(before + 1)

        const later = 'updated-entrance-directions'
        server.sendChat(later, 'Use the front entrance')
        await vi.waitFor(async () => expect(await messageCache.getMessage('chat', bob, later)).toMatchObject({ body: 'Use the front entrance' }))
        expect(await readAck()).toBe(before + 2)
        expect([...server.sockets]).toEqual([socket])
      } finally {
        cache.mockRestore()
        metadata.restoreWrites()
      }
    })

    it('saves the archive ID on a tombstone merged with an origin-only copy before acknowledging replay', async () => {
      const id = 'station-directions'
      const originId = 'outbound-directions'
      const cachedId = 'local-directions-copy'
      const archiveId = 'archive-station-directions'
      const body = 'Use the old station entrance'
      const stamp = new Date('2026-07-16T10:00:00Z')
      retract(originId)
      await until(() => new Map(savedChatState()?.pendingRetractions).has(bob))
      const before = server.sent
      expect(await readAck()).toBe(before)
      const metadata = failMetadataWrites(chatKey, { held: true })
      const enteredLookup = deferred()
      const releaseLookup = deferred()
      const find = messageCache.findMessageCopies
      const duplicates = vi.spyOn(messageCache, 'findMessageCopies').mockImplementation(async (...[, entity, message, scope]) => {
        if (!('conversationId' in message)) throw new Error('Expected only chat lookups')
        if (message.id === id) {
          enteredLookup.resolve()
          await releaseLookup.promise
        }
        return find('chat', entity, message, scope)
      })
      const save = messageCache.saveMessageWithResult
      const cache = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
        if (message.id === id) return false
        return 'conversationId' in message ? save('chat', message) : save('room', message)
      })
      try {
        server.held = [archivedChat(id, body, archiveId).replace('</message>',
          `<origin-id xmlns="${NS_STANZA_ID}" id="${originId}"/><delay xmlns="urn:xmpp:delay" from="example.com" stamp="${stamp.toISOString()}"/></message>`)]
        server.drop()
        await enteredLookup.promise
        const [socket] = server.sockets
        expect(await readAck({ flushMetadata: false })).toBe(before)
        // A second renderer shares IndexedDB but not this stream's in-memory pending alias.
        clearPendingRetractionIdentity({ kind: 'chat', entityId: bob, accountScope: alice }, originId)
        expect(await save('chat', {
          type: 'chat', id: cachedId, originId, stanzaId: undefined, conversationId: bob,
          from: bob, isOutgoing: false, timestamp: stamp, body,
        })).toBe(true)
        expect(await messageCache.getMessage('chat', bob, cachedId)).toMatchObject({ body, originId })
        expect(await messageCache.getMessageByStanzaId('chat', bob, archiveId)).toBeNull()
        releaseLookup.resolve()

        await vi.waitFor(async () => expect(await messageCache.getMessageByStanzaId('chat', bob, archiveId)).toMatchObject({
          originId, stanzaId: archiveId, ownArchiveId: archiveId, ownArchiveBy: alice, isRetracted: true, body: '',
        }))
        expect(await messageCache.getMessage('chat', bob, cachedId)).toMatchObject({ stanzaId: archiveId, isRetracted: true })
        await metadata.failed
        expect(await readAck({ flushMetadata: false })).toBe(before)
        metadata.restoreWrites()
        await vi.waitFor(() => expect(new Map(savedChatState()?.conversationMeta).get(bob)).toMatchObject({
          lastMessage: { stanzaId: archiveId, isRetracted: true },
        }), { timeout: 3000 })
        expect(await readAck()).toBe(before + 1)
        expect([...server.sockets]).toEqual([socket])
      } finally {
        releaseLookup.resolve()
        duplicates.mockRestore()
        cache.mockRestore()
        metadata.restoreWrites()
      }
    })

    it('does not acknowledge a bare-ID collision from the stronger target’s deletion', async () => {
      const id = 'station-directions'
      const stanzaId = 'desk-stanza-37'
      const originId = 'updated-directions'
      const stamp = new Date('2026-07-16T10:00:00Z')
      const ticket = 'https://files.example.com/train-tickets.pdf'
      const arrival = { type: 'chat' as const, id, stanzaId, originId, ownArchiveId: stanzaId, ownArchiveBy: alice,
        conversationId: bob, from: bob, isOutgoing: false, timestamp: stamp, body: 'Use the north entrance' }
      const target = { ...arrival, id: 'old-directions', originId: id, ownArchiveId: 'old-directions-in-account-archive', body: 'Use the platform entrance' }
      const expectRecoverableRows = async () => {
        expect(await messageCache.getMessage('chat', bob, id, arrival)).toMatchObject({
          ownArchiveId: arrival.ownArchiveId, body: arrival.body, attachment: { url: ticket },
        })
        const deleted = await messageCache.getMessage('chat', bob, target.id, target)
        expect(deleted).toMatchObject({ ownArchiveId: target.ownArchiveId, isRetracted: true, body: '' })
        expect(deleted?.attachment).toBeUndefined()
      }
      const intact = buildSavedMessage(arrival, alice)
      const targetItem = buildSavedMessage(target, alice)
      clearSavedLocalData(alice, false)
      retract(id)
      await until(() => new Map(savedChatState()?.pendingRetractions).has(bob))
      const before = server.sent
      expect(await readAck()).toBe(before)
      savedStore.getState().reconcileFetch([intact, targetItem])

      const enteredLookup = deferred()
      const releaseLookup = deferred()
      const releaseSave = deferred()
      const find = messageCache.findMessageCopies
      const duplicates = vi.spyOn(messageCache, 'findMessageCopies').mockImplementation(async (...[, entity, message, scope]) => {
        if (!('conversationId' in message)) throw new Error('Expected only chat lookups')
        if (message.id === id) { enteredLookup.resolve(); await releaseLookup.promise }
        return find('chat', entity, message, scope)
      })
      const save = messageCache.saveMessageWithResult
      const write = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
        if (message.id === id) await releaseSave.promise
        return 'conversationId' in message ? save('chat', message) : save('room', message)
      })
      try {
        server.held = [archivedChat(id, arrival.body, stanzaId).replace('</message>',
          `<x xmlns="jabber:x:oob"><url>${ticket}</url></x><origin-id xmlns="${NS_STANZA_ID}" id="${originId}"/><delay xmlns="urn:xmpp:delay" from="example.com" stamp="${stamp.toISOString()}"/></message>`)]
        server.drop()
        await enteredLookup.promise
        const [socket] = server.sockets
        clearPendingRetractionIdentity({ kind: 'chat', entityId: bob, accountScope: alice }, id)
        expect(await save('chat', target)).toBe(true)
        releaseLookup.resolve()
        await vi.waitFor(() => expect(savedStore.getState().entries[targetItem.id]).toMatchObject({ text: '', deleted: true }))
        expect(savedStore.getState().entries[intact.id]).toEqual(intact)
        expect(savedStore.getState().pending).toEqual({ [targetItem.id]: 'publish' })
        expect(await readAck()).toBe(before)
        expect(write).toHaveBeenCalledWith('chat', expect.objectContaining({ id, body: arrival.body, attachment: expect.objectContaining({ url: ticket }) }))
        expect(await cachedDeletions([intact, targetItem], alice)).toEqual(new Set([targetItem.id]))
        releaseSave.resolve()
        await vi.waitFor(async () => expect(await readAck()).toBe(before + 1), { timeout: 3000 })
        await expectRecoverableRows()
        expect(await cachedDeletions([intact], alice)).toEqual(new Set())
        expect([...server.sockets]).toEqual([socket])

        _clearRetractedIdentitiesForTesting()
        messageCache._resetDBForTesting()
        chatStore.getState().switchAccount(alice)
        await expectRecoverableRows()
        const rows = await chatStore.getState().loadMessagesFromCache(bob, { peek: true })
        expect(rows.find(row => row.ownArchiveId === arrival.ownArchiveId)).toMatchObject({ body: arrival.body, attachment: { url: ticket } })
        expect(rows.find(row => row.ownArchiveId === target.ownArchiveId)).toMatchObject({ isRetracted: true, body: '' })
      } finally {
        releaseLookup.resolve()
        releaseSave.resolve()
        duplicates.mockRestore()
        write.mockRestore()
        clearSavedLocalData(alice, false)
      }
    })

    it.each(['held', 'temporarily rejected'] as const)('delivers a replayed target safely on the same socket after a %s ledger read', async ledgerRead => {
      const id = 'station-directions-retracted-before-delivery'
      const body = 'Use the old station entrance'
      retract(id)
      const before = server.sent
      expect(await readAck()).toBe(before)
      const abandonedWrite = deferred()
      const started = deferred()
      const save = messageCache.saveMessageWithResult
      const cache = vi.spyOn(messageCache, 'saveMessageWithResult').mockImplementation(async (_kind, message) => {
        if (message.id !== id) return 'conversationId' in message ? save('chat', message) : save('room', message)
        started.resolve()
        await abandonedWrite.promise
        return false
      })
      try {
        server.sendStanza(archivedChat(id, body))
        await started.promise
        await until(() => !chatStore.getState().pendingRetractions.has(bob))
        chatPersistence.flush()
        expect(new Map(savedChatState()?.pendingRetractions).has(bob)).toBe(false)
        expect(await messageCache.getMessage('chat', bob, id)).toBeNull()
        expect(await readAck()).toBe(before)

        mayReconnect = false
        const closed = Promise.all([...server.sockets].map(socket => once(socket, 'close')))
        server.drop()
        await closed
        cache.mockRestore()
        const releaseLedgerRead = ledgerRead === 'held'
          ? await holdStoreWrites(`fluux-retraction-ledger:${alice}`, 'retractions', id)
          : undefined
        const rejectedLoad = ledgerRead === 'temporarily rejected'
          ? vi.spyOn(retractionLedgerStore, 'loadRetractions').mockRejectedValue(new Error('Retraction ledger is unavailable'))
          : undefined
        _clearRetractedIdentitiesForTesting()
        messageCache._resetDBForTesting()
        chatStore.getState().switchAccount(alice)
        chatStore.setState({ activeConversationId: bob })
        const visible: string[] = []
        const unsubscribe = chatStore.subscribe(state => {
          for (const message of [...(state.messages.get(bob) ?? []), state.conversations.get(bob)?.lastMessage]) {
            if (message?.id === id && message.body) visible.push(message.body)
          }
        })
        server.held = [archivedChat(id, body)]
        const reopened = openReviewPage()
        try {
          await until(() => server.held.length === 0)
          expect(server.last('resume')?.attrs.h).toBe(String(before))
          const acknowledged = await readAck()
          const laterId = 'carriage-after-retraction'
          if (rejectedLoad) {
            expect(visible).not.toContain(body)
            expect(acknowledged).toBe(before)
            client.persistSmState()
            expect((await sessionStorageAdapter.getSessionState(alice))?.smInbound).toBe(before)
            expect(await messageCache.getMessage('chat', bob, id)).toBeNull()
            const otherMessage = {
              type: 'chat' as const, id: 'later-local-note', stanzaId: undefined, originId: undefined,
              conversationId: carol, from: alice, body: 'Bring the printed tickets', timestamp: new Date(), isOutgoing: true,
            }
            expect(await messageCache.saveMessageWithResult('chat', otherMessage)).toBe(true)
            expect((await messageCache.getMessage('chat', carol, otherMessage.id))?.body).toBe(otherMessage.body)
            server.sendChat(laterId, 'Meet me at the front carriage')
            rejectedLoad.mockRestore()
          }
          expect(acknowledged).toBe(before)
          await releaseLedgerRead?.()
          await reopened
          await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.isRetracted).toBe(true), { timeout: 4000 })
          expect(visible).not.toContain(body)
          expect(chatStore.getState().messages.get(bob)?.find(message => message.id === id)?.isRetracted).toBe(true)
          if (rejectedLoad) {
            await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, laterId))?.body).toBe('Meet me at the front carriage'))
            expect(chatStore.getState().messages.get(bob)?.map(message => message.id)).toEqual([id, laterId])
          }
          expect(await readAck()).toBe(before + (rejectedLoad ? 2 : 1))
          expect(server.count('resume')).toBe(1)
        } finally {
          unsubscribe()
          rejectedLoad?.mockRestore()
          await releaseLedgerRead?.()
          await reopened
        }
      } finally {
        abandonedWrite.resolve()
        cache.mockRestore()
      }
    })

    it('acknowledges a committed nonresident correction even when its display lookup fails twice', async () => {
      const id = 'station-directions-original'
      const edit = 'station-directions-edit'
      const body = 'Meet at the rear carriage instead'
      chatStore.getState().setActiveConversation(bob)
      server.sendStanza(archivedChat(id, 'Meet at the front carriage'))
      await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.stanzaId).toBe(id))
      chatStore.getState().setActiveConversation(null)
      const read = messageCache.readChatRetractionTargets
      let rejected = 0
      const lookup = vi.spyOn(messageCache, 'readChatRetractionTargets').mockImplementation(async (...args) => {
        if (args[1] !== edit) return read(...args)
        rejected++
        return null
      })
      const shown: string[] = []
      const unsubscribe = chatStore.subscribe(state => {
        for (const row of [...(state.messages.get(bob) ?? []), state.conversations.get(bob)?.lastMessage]) {
          if (row?.id === id && row.body) shown.push(row.body)
        }
      })
      try {
        retract(edit)
        await until(() => rejected === 1)
        expect(await readAck()).toBe(server.sent)
        const before = server.sent
        expect(chatStore.getState().messages.get(bob)?.some(row => row.id === id)).not.toBe(true)
        server.sendStanza(`<message xmlns="jabber:client" from="${bob}/phone" to="${alice}/web" type="chat" id="edit-directions"><body>${body}</body>` +
          `<replace xmlns="urn:xmpp:message-correct:0" id="${id}"/><stanza-id xmlns="${NS_STANZA_ID}" by="${alice}" id="${edit}"/></message>`)
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.body).toBe(body))
        await until(() => rejected === 3)
        server.sendStanza(chatStanza('after-durable-edit', 'I am waiting on the platform', `${carol}/phone`))
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', carol, 'after-durable-edit'))?.body).toBe('I am waiting on the platform'))
        expect(await readAck()).toBe(before + 2)
        expect(server.count('resume')).toBe(0)
        expect(shown).not.toContain(body)
      } finally {
        lookup.mockRestore()
        unsubscribe()
      }
    })

    it('acknowledges the next saved stanza when removing only the search copy fails', async () => {
      const id = 'retraction-with-unavailable-search'
      chatStore.setState({ activeConversationId: bob })
      server.sendChat(id, 'Leave the key under the mat')
      await until(() => chatStore.getState().messages.get(bob)?.some(message => message.id === id) === true)
      expect(await readAck()).toBe(server.sent)
      vi.spyOn(searchIndex, 'removeMessage').mockRejectedValueOnce(new Error('Search index unavailable'))
      retract(id)
      server.sendStanza(chatStanza('after-search-failure', 'The spare key is in the drawer', `${carol}/phone`))
      await vi.waitFor(async () => {
        expect((await messageCache.getMessage('chat', bob, id))?.isRetracted).toBe(true)
        expect((await messageCache.getMessage('chat', carol, 'after-search-failure'))?.body).toBe('The spare key is in the drawer')
      })
      expect(await readAck()).toBe(server.sent)
    })

    it('holds the acknowledgement when only the authoritative cache deletion fails', async () => {
      const id = 'retraction-with-unavailable-cache'
      chatStore.setState({ activeConversationId: bob })
      server.sendChat(id, 'Use the side entrance')
      await until(() => chatStore.getState().messages.get(bob)?.some(message => message.id === id) === true)
      const before = server.sent
      expect(await readAck()).toBe(before)
      vi.spyOn(messageCache, 'updateMessageWithResult').mockResolvedValueOnce('failed')
      retract(id)
      server.sendStanza(chatStanza('after-cache-failure', 'The main door is open', `${carol}/phone`))
      await vi.waitFor(async () => expect((await messageCache.getMessage('chat', carol, 'after-cache-failure'))?.body).toBe('The main door is open'))
      expect(await readAck()).toBe(before)
    })

    it('leaves a retraction outside the acknowledgement and snapshot until its cache and ledger writes commit', async () => {
      const id = 'message-bob-retracts'
      const body = 'The first train is cancelled'
      chatStore.setState({ activeConversationId: bob })
      server.sendChat(id, body)
      await until(() => chatStore.getState().messages.get(bob)?.some(message => message.id === id) === true)
      const before = server.sent
      expect(await readAck()).toBe(before)
      expect((await messageCache.getMessage('chat', bob, id))?.body).toBe(body)
      const releaseCache = await holdStoreWrites(`fluux-message-cache:${alice}`, 'messages-canonical', id)
      let releaseLedger: (() => Promise<void>) | undefined
      try {
        releaseLedger = await holdStoreWrites(`fluux-retraction-ledger:${alice}`, 'retractions', id)
        retract(id)
        await until(() => chatStore.getState().messages.get(bob)?.some(message => message.id === id && message.isRetracted) === true)
        expect(await readAck()).toBe(before)
        client.persistSmState()
        expect((await sessionStorageAdapter.getSessionState(alice))?.smInbound).toBe(before)
        await releaseCache()
        await vi.waitFor(async () => expect((await messageCache.getMessage('chat', bob, id))?.isRetracted).toBe(true))
        expect(await readAck()).toBe(before)
        const acks = server.count('a')
        await releaseLedger()
        await until(() => server.count('a') > acks)
        expect(Number(server.last('a')?.attrs.h)).toBe(before + 1)
        const saved = await messageCache.getMessage('chat', bob, id)
        expect(saved?.isRetracted).toBe(true)
        expect(saved?.body).not.toContain(body)
      } finally {
        await releaseCache()
        await releaseLedger?.()
      }
    })
  })

  // Room messages sent while the client was away come back in that resend, stamped by the
  // account's server. They are messages the user has not seen, so the client must receive them as
  // missed live messages, which count unread, not as the room's history. An inline resumption hands
  // them over before xmpp.js confirms the resumption, which a FAST token's check makes asynchronous.
  const signInWatchingRoom = async (inline: boolean, fastToken?: string) => {
    const room = 'team@conference.example.com'
    connectionStore.getState().reset()
    server.inline = inline
    server.fastToken = fastToken
    server.grant = '600'
    const fastTokenStorage = createInMemoryFastTokenStorage()
    if (fastToken) saveFastToken('alice@example.com', { mechanism: 'HT-SHA-256-NONE', token: fastToken }, fastTokenStorage)
    client = new XMPPClient({ debug: false, streamManagementMaxSeconds: 600, fastTokenStorage })
    const stores = createMockStores()
    stores.connection.beginReplay = vi.fn(() => connectionStore.getState().beginReplay())
    stores.connection.isReceivingReplay = vi.fn(() => connectionStore.getState().isReceivingReplay())
    stores.room.getRoom = vi.fn((jid: string) => jid === room
      ? { jid: room, name: 'team', nickname: 'alice', joined: true, isBookmarked: false, occupants: new Map(), messages: [], unreadCount: 0, mentionsCount: 0, typingUsers: new Set() }
      : undefined) as never
    bindStoresForTesting(client, stores)
    const received: Array<{ id: string; missedLive: boolean }> = []
    client.subscribe('room:message', ({ message, treatDelayedAsNew }) => {
      received.push({ id: message.id, missedLive: !!treatDelayedAsNew })
    })
    // Every module, and through them every store, reads stanzas from this feed.
    const reached: string[] = []
    client.onStanza(stanza => { if (String(stanza.attrs.id).startsWith('away-')) reached.push(String(stanza.attrs.id)) })
    await client.connect({
      jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
      skipDiscovery: true, resource: 'web',
    })
    await until(() => client.getStreamManagementState() !== null)
    server.held = [1, 2, 3, 4, 5].map(n =>
      `<message xmlns="jabber:client" from="${room}/bob" to="alice@example.com/web" type="groupchat" id="away-${n}"><body>while away ${n}</body><delay xmlns="urn:xmpp:delay" from="example.com" stamp="2026-01-01T00:00:0${n}Z">Resent</delay></message>`)
    return { received, reached }
  }
  const inlineResumes = () => server.inlineAuths.filter(a => a.answered === 'resumed').length

  it.each([
    ['a traditional <resume/>', false, undefined],
    ['an inline SASL 2', true, undefined],
    ['an inline SASL 2 with a FAST token', true, 'fixture-token'],
  ])('receives room messages resent right after %s resumption as missed live messages', async (_mode, inline, fastToken) => {
    const { received } = await signInWatchingRoom(inline, fastToken)
    server.drop()
    await until(() => (inline ? inlineResumes() : server.count('resume')) === 1 && received.length === 5)

    expect(received).toEqual([1, 2, 3, 4, 5].map(n => ({ id: `away-${n}`, missedLive: true })))
    expect(server.last(inline ? 'authenticate' : 'auth')!.attrs.mechanism).toBe(fastToken ? 'HT-SHA-256-NONE' : 'PLAIN')
  })

  // Until the client delivers the messages resent behind an inline resumption's <success>, they stay out
  // of the count of handled stanzas that its acknowledgements and the state kept for its next resumption
  // report: a connection lost before then leaves them with the server, which sends them again. That count
  // is a position in what the server sent, so a stanza the client ignores for its unparsable address
  // counts in its place, never ahead of a message held before it.
  it.each([
    ['an inline SASL 2', undefined],
    ['an inline SASL 2 with a FAST token', 'fixture-token'],
  ])('counts room messages resent behind %s resumption as handled only once it delivers them', async (_mode, fastToken) => {
    const { received } = await signInWatchingRoom(true, fastToken)
    server.held.splice(2, 0, '<message xmlns="jabber:client" from="@" to="alice@example.com/web" type="chat" id="unparsable"><body>x</body></message>')
    const handledBeforeDrop = server.sent
    // The resumed session announces itself online before it delivers what it held.
    const handled: Record<string, number | undefined> = {}
    client.subscribe('connection:status', ({ status }) => {
      if (status === 'online') handled.online ??= client.getStreamManagementState()?.inbound
    })
    client.onStanza(stanza => {
      const id = String(stanza.attrs.id)
      if (id.startsWith('away-')) handled[id] ??= client.getStreamManagementState()?.inbound
    })
    server.drop()
    await until(() => inlineResumes() === 1 && received.length === 5)

    expect(handled).toEqual({
      online: handledBeforeDrop,
      'away-1': handledBeforeDrop + 1,
      'away-2': handledBeforeDrop + 2,
      // the ignored stanza came between away-2 and away-3
      'away-3': handledBeforeDrop + 4,
      'away-4': handledBeforeDrop + 5,
      'away-5': handledBeforeDrop + 6,
    })
  })

  // A client that stops being the current one while its resumption is announced, as when the person
  // disconnects from a status listener, never delivers what that resumption held.
  it('keeps room messages resent behind an inline resumption from a client disconnected before it delivers them', async () => {
    const { received, reached } = await signInWatchingRoom(true, 'fixture-token')
    let disconnected: Promise<void> | undefined
    client.subscribe('connection:status', ({ status }) => {
      if (status === 'online') disconnected ??= client.disconnect()
    })
    server.drop()
    await until(() => inlineResumes() === 1 && disconnected !== undefined)
    await disconnected
    await sleep(500) // a release of what the resumption held would have reached the feed by now

    expect(reached).toEqual([])
    expect(received).toEqual([])
  })

  // A subscriber that ends the session while it handles the first message the resumption held, as a
  // logout does, stops the rest of them from reaching the stores.
  it('stops delivering room messages resent behind an inline resumption once a subscriber disconnects', async () => {
    const { received, reached } = await signInWatchingRoom(true)
    let disconnected: Promise<void> | undefined
    client.subscribe('room:message', () => { disconnected ??= client.disconnect() })
    server.drop()
    await until(() => inlineResumes() === 1 && disconnected !== undefined)
    await disconnected
    await sleep(500) // the rest of what the resumption held would have reached the feed by now

    expect(reached).toEqual(['away-1'])
    expect(received.map(message => message.id)).toEqual(['away-1'])
  })

  // A roster push the server resends behind the resumption is held with the messages around it:
  // xmpp.js's IQ handler answers it on arrival, but subscribers receive it once, in its place.
  it('delivers a roster push resent behind an inline resumption once, in its place among the held messages', async () => {
    await signInWatchingRoom(true)
    server.held.splice(1, 0, '<iq xmlns="jabber:client" type="set" to="alice@example.com/web" id="push-held"><query xmlns="jabber:iq:roster"><item jid="carol@example.com" subscription="both"/></query></iq>')
    const order: string[] = []
    client.subscribe('connection:status', ({ status }) => { if (status === 'online') order.push('online') })
    client.onStanza(stanza => {
      const id = String(stanza.attrs.id)
      if (id.startsWith('away-') || id === 'push-held') order.push(id)
    })
    server.drop()
    await until(() => inlineResumes() === 1 && order.includes('away-5'))

    expect(order).toEqual(['online', 'away-1', 'push-held', 'away-2', 'away-3', 'away-4', 'away-5'])
  })

  it('after a real server restart starts a new session, catches up from the archive and rejoins the room once', async () => {
    const room = 'team@conference.example.com'
    roomStore.getState().reset()
    chatStore.getState().reset()
    server.grant = '600'
    server.archive = [{ id: 'm1', body: 'hello' }, { id: 'm2', body: 'again' }]
    client = new XMPPClient({ debug: false, streamManagementMaxSeconds: 600, storageAdapter: memoryStorage() })
    // Every archived message the client hands to the room store, by identity: the catch-up
    // reaches the store through the preview path and through history pages.
    const delivered: string[] = []
    const store = roomStore.getState()
    const previewUpdate = store.updateLastMessagePreview
    roomStore.setState({
      updateLastMessagePreview: (jid, message) => { if (jid === room) delivered.push(message.stanzaId ?? message.id); return previewUpdate(jid, message) },
    })
    client.subscribe('room:history-messages', ({ roomJid, messages }) => {
      if (roomJid === room) delivered.push(...messages.map(m => m.stanzaId ?? m.id))
    })
    await client.connect({
      jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
      skipDiscovery: true, resource: 'web',
    })
    await until(() => server.count('enable') === 1 && client.getStreamManagementState() !== null)
    await client.rooms.joinRoom(room, 'alice')
    await until(() => server.rooms.has(room))
    const joins = () => server.seen.filter(x => x.name === 'presence' && String(x.attrs.to).startsWith(room)).length
    const mamQueries = () => server.seen.filter(x => x.name === 'iq' && x.ns === 'urn:xmpp:mam:2').length
    const mamBefore = mamQueries()
    expect(joins()).toBe(1)
    await sleep(500)
    delivered.length = 0 // count only what the new session delivers

    await server.restart()
    await until(() => server.count('enable') === 2)
    await until(() => server.rooms.has(room) && mamQueries() > mamBefore)
    await sleep(1500) // a duplicate join or a repeated catch-up would show up by now

    expect(server.count('resume')).toBe(1) // the client tried its old session; the restarted server no longer knows it
    expect(joins()).toBe(2) // one join per server process: the room was rejoined exactly once
    expect(roomStore.getState().rooms.get(room)?.lastMessage?.id).toBe('m2') // caught up from the archive
    expect(delivered.length).toBeGreaterThan(0)
    expect(new Set(delivered).size).toBe(delivered.length) // no archived message reached the store twice
    expect(delivered.every(id => id === 'm1' || id === 'm2')).toBe(true) // only archived identities, none undefined
    roomStore.setState({ updateLastMessagePreview: previewUpdate })
    const settled = mamQueries()
    await sleep(1500)
    expect(mamQueries()).toBe(settled) // and nothing queried the archive again
  })

  it('a reloaded client resumes a 24-hour session from storage, and starts fresh once the grant is spent', async () => {
    const storage = memoryStorage()
    server.grant = '86400'
    const open = async () => {
      client = new XMPPClient({ debug: false, streamManagementMaxSeconds: 86_400, storageAdapter: storage })
      bindStoresForTesting(client, createMockStores())
      await client.connect({
        jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
        skipDiscovery: true, resource: 'web',
      })
    }
    await open()
    await until(() => server.count('enable') === 1 && client.getStreamManagementState() !== null)
    client.cancelReconnect()
    server.drop()
    await sleep(200)

    await open() // the reloaded page
    await until(() => server.count('resume') === 1)
    expect(server.count('enable')).toBe(1)

    // Same record, but the grant ran out while the tab was closed.
    const saved = await storage.getSessionState('alice@example.com')
    await storage.setSessionState('alice@example.com', { ...saved!, smWindowMs: 1000, timestamp: Date.now() - 1500, smInterruptedAt: undefined })
    client.cancelReconnect()
    server.drop()
    await sleep(200)
    await open()
    await until(() => server.count('enable') === 2)
    expect(server.count('resume')).toBe(1)
  })

  describe.each([
    ['the traditional handshake', false],
    ['SASL 2 with Bind 2', true],
  ])('a message the server never received, over %s', (_handshake, inline) => {
    const notDelivered: Array<{ conversationId: string; messageId: string }> = []
    const held = new Map<string, string>()
    let markIsSaved = true
    let leavePage = () => {}
    const SAVED_KEY = 'fluux:session-unconfirmed:alice@example.com'

    /** A page: a client with the app's storage, reading back what the previous page saved. */
    const openPage = async (storage: StorageAdapter) => {
      let pageIsOpen = true
      leavePage = () => { pageIsOpen = false }
      client = new XMPPClient({
        debug: false, streamManagementMaxSeconds: 600, storageAdapter: storage,
        shouldAutoReconnect: () => pageIsOpen,
      })
      bindStoresForTesting(client, createMockStores())
      client.subscribe('chat:message-unconfirmed', ({ conversationId, messageId, onSettled }) => {
        notDelivered.push({ conversationId, messageId })
        onSettled(markIsSaved)
      })
      await client.connect({
        jid: 'alice@example.com', password: 'secret', server: `ws://localhost:${server.port}`,
        skipDiscovery: true, resource: 'web',
      })
      await until(() => client.getStreamManagementState() !== null)
    }
    /** Leave the page without warning the server, as a reload does. */
    const reload = async () => {
      client.persistSmState()
      leavePage()
      server.drop()
      await sleep(150)
    }
    const expected = (messageId: string) => [{ conversationId: 'bob@example.com', messageId }]
    /** Until the session replacing `previous` is enabled, a message goes out uncounted. */
    const untilNewSession = (previous: string | undefined) => until(() => {
      const id = client.getStreamManagementState()?.id
      return id !== undefined && id !== previous
    })
    /** Resolves after the next resumption, past the point where its unconfirmed messages are reported. */
    const nextResumption = () => new Promise<void>((resolve) => {
      const stop = getInternalSurfaceForTesting(client).on('sessionPhase', (phase) => {
        if (phase.kind !== 'resumed') return
        stop()
        resolve()
      })
    })

    beforeEach(() => {
      server.inline = inline
      server.grant = '600'
      notDelivered.length = 0
      markIsSaved = true
      held.clear()
      stubSessionStorage(held)
    })

    it('is marked when the server refuses the resumption', async () => {
      await openPage(memoryStorage())
      server.losingMessages = true
      const id = await client.messages.sendMessage('bob@example.com', 'lost words')
      server.resumable = false
      server.drop()

      await until(() => notDelivered.length > 0)

      expect(notDelivered).toEqual(expected(id))
    })

    it('is not marked again after a Retry, even when its first mark could not be saved', async () => {
      await openPage(memoryStorage())
      markIsSaved = false
      server.losingMessages = true
      const id = await client.messages.sendMessage('bob@example.com', 'lost words')
      const lostSession = client.getStreamManagementState()?.id
      server.resumable = false
      server.drop()
      await until(() => notDelivered.length === 1)
      await untilNewSession(lostSession)

      server.losingMessages = false
      server.resumable = true
      await client.messages.resendMessage('bob@example.com', 'lost words', id)
      await until(() => server.messages.includes(id))
      const resumed = nextResumption()
      server.drop()
      await resumed

      expect(notDelivered).toEqual(expected(id))
      expect(held.has(SAVED_KEY)).toBe(false)
    })

    /** A message marked after a refused resumption, with the connection back and the server receiving again. */
    const markedAfterRefusal = async (storage: StorageAdapter) => {
      await openPage(storage)
      server.losingMessages = true
      const id = await client.messages.sendMessage('bob@example.com', 'lost words')
      const lostSession = client.getStreamManagementState()?.id
      server.resumable = false
      server.drop()
      await until(() => notDelivered.length === 1)
      await until(() => !held.has(SAVED_KEY))
      await untilNewSession(lostSession)
      server.losingMessages = false
      server.resumable = true
      return id
    }
    const encryption = () => vi.spyOn(
      client.messages as unknown as { applyE2EEToOutboundChat: () => Promise<undefined> },
      'applyE2EEToOutboundChat',
    )

    it('is marked again when the page reloads while its Retry is still being encrypted', async () => {
      const storage = memoryStorage()
      const id = await markedAfterRefusal(storage)
      encryption().mockReturnValue(new Promise(() => {}))

      void client.messages.resendMessage('bob@example.com', 'lost words', id)
      await reload()
      await openPage(storage)
      await until(() => notDelivered.length === 2)

      expect(notDelivered[1]).toEqual(expected(id)[0])
      expect(server.messages).not.toContain(id)
    })

    it('is marked again after a reload when its Retry is refused before sending', async () => {
      const storage = memoryStorage()
      const id = await markedAfterRefusal(storage)
      encryption().mockRejectedValue(new Error('encryption required'))

      await expect(client.messages.resendMessage('bob@example.com', 'lost words', id)).rejects.toThrow('encryption required')
      expect(held.get(SAVED_KEY)).toContain(id)
      await reload()
      await openPage(storage)
      await until(() => notDelivered.length === 2)

      expect(notDelivered[1]).toEqual(expected(id)[0])
      expect(server.messages).not.toContain(id)
    })

    it('is marked after a reload when its Retry is refused and the resumed count covers only the earlier attempt', async () => {
      const storage = memoryStorage()
      await openPage(storage)
      server.withholdingAcks = true
      const id = await client.messages.sendMessage('bob@example.com', 'rejected words')
      await sleep(300)
      encryption().mockRejectedValue(new Error('encryption required'))

      await expect(client.messages.resendMessage('bob@example.com', 'rejected words', id)).rejects.toThrow('encryption required')
      await reload()
      await openPage(storage)
      await until(() => notDelivered.length > 0)

      expect(notDelivered).toEqual(expected(id))
      expect(server.messages).toEqual([id])
    })

    it('is marked again after a reload when its Retry went out on a session without Stream Management', async () => {
      const storage = memoryStorage()
      await openPage(storage)
      server.losingMessages = true
      const id = await client.messages.sendMessage('bob@example.com', 'lost words')
      server.resumable = false
      server.refusingEnable = true
      server.drop()
      await until(() => notDelivered.length === 1)
      await until(() => !held.has(SAVED_KEY))

      await client.messages.resendMessage('bob@example.com', 'lost words', id)
      expect(held.get(SAVED_KEY)).toContain(id)
      await reload()
      server.refusingEnable = false
      await openPage(storage)
      await until(() => notDelivered.length === 2)

      expect(notDelivered[1]).toEqual(expected(id)[0])
      expect(server.messages).not.toContain(id)
    })

    it('is resent, and not marked, when the same session comes back', async () => {
      await openPage(memoryStorage())
      server.losingMessages = true
      const id = await client.messages.sendMessage('bob@example.com', 'lost words')
      await sleep(20)
      server.losingMessages = false
      server.drop()

      await until(() => server.messages.includes(id))
      await sleep(100)

      expect(server.messages.filter(message => message === id)).toHaveLength(1)
      expect(notDelivered).toEqual([])
    })

    it('is marked after a reload when the resumed session does not count it', async () => {
      const storage = memoryStorage()
      await openPage(storage)
      server.losingMessages = true
      const id = await client.messages.sendMessage('bob@example.com', 'lost words')
      await reload()

      await openPage(storage)
      await until(() => notDelivered.length > 0)

      expect(notDelivered).toEqual(expected(id))
      expect(server.messages).not.toContain(id)
      expect([...held.values()].join()).not.toContain('lost words')
    })

    it('is marked after a reload when the server refuses the resumption', async () => {
      const storage = memoryStorage()
      await openPage(storage)
      server.losingMessages = true
      const id = await client.messages.sendMessage('bob@example.com', 'lost words')
      await reload()
      server.resumable = false

      await openPage(storage)
      await until(() => notDelivered.length > 0)

      expect(notDelivered).toEqual(expected(id))
    })

    it('is not marked after a reload when the resumed session counted it', async () => {
      const storage = memoryStorage()
      await openPage(storage)
      const id = await client.messages.sendMessage('bob@example.com', 'received words')
      await reload()
      expect(held.get(SAVED_KEY)).toContain(id)

      await openPage(storage)
      await until(() => !held.has(SAVED_KEY))

      expect(server.messages).toEqual([id])
      expect(notDelivered).toEqual([])
    })
  })
})
