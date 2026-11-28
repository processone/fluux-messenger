import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parse } from 'ltx'
import { xml, type Element } from '@xmpp/client'
import { ROOM_READ_PREFERENCE_NS } from './modules/RoomReadPreference'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockXmppClient, createMockStores, createMockRoom } from './test-utils'
import roomFixture from './modules/fixtures/roomReadReplay.json'
import { ROOM_READ_MARKERS_STORAGE_KEY, clearRoomReadMarkersLocalData } from './modules/RoomReadMarkers'
import { PUBSUB, OTHER_NODE, isolatedStorageFixture } from './modules/fixtures/roomReadPreferenceServer'
import { getResource } from './jid'
import { parseMessageContent } from './modules/messagingUtils'
import { makeReadPointer } from '../stores/shared/readPointer'
import type { RoomMessage } from './types'
import { _resetStorageScopeForTesting } from '../utils/storageScope'
const factory = vi.hoisted(() => vi.fn())
vi.mock('@xmpp/client', async original => ({ ...await original<typeof import('@xmpp/client')>(), client: factory }))
vi.mock('@xmpp/debug', () => ({ default: vi.fn() }))
beforeEach(() => { localStorage.clear(); _resetStorageScopeForTesting(); vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); _resetStorageScopeForTesting() })
// Intent: approved no-unsent-anchor and no-replay contract. The real client factory
// and preflight own classification; captured frames, a wire and store boundary are
// the fixtures. This file runs with the client transport family.
async function setupTransport() {
  const mockXmppClientInstance = createMockXmppClient()
  factory.mockReturnValue(mockXmppClientInstance)
  const mockStores = createMockStores()
  const client = new XMPPClient({ debug: false })
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  bindStoresForTesting(client, mockStores)
  const online = client.connect({ jid: 'user@example.com', password: 'fixture', server: 'wss://example.com/ws' })
  mockXmppClientInstance._emit('online')
  await online
  mockStores.connection.getStatus.mockReturnValue('disconnected')
  const packet = parse(roomFixture.message)
  const forwarded = roomFixture.archive.map(raw => parse(raw).getChild('result', 'urn:xmpp:mam:2')!.getChild('forwarded', 'urn:xmpp:forward:0')!)
    .find(entry => entry.getChild('message')!.attrs.id === packet.attrs.id)!
  const parsed = parseMessageContent({ messageEl: packet, body: packet.getChildText('body')!,
    delayEl: forwarded.getChild('delay', 'urn:xmpp:delay'), expectedStanzaIdBy: roomFixture.room })
  const reflected = parse(roomFixture.marker)
  const ownNick = getResource(reflected.attrs.from)!
  const actor = reflected.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id
  const author = packet.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id
  const row: RoomMessage = { type: 'groupchat', roomJid: roomFixture.room, id: packet.attrs.id, stanzaId: parsed.stanzaId,
    originId: parsed.originId, from: packet.attrs.from, nick: getResource(packet.attrs.from)!, occupantId: author,
    body: parsed.processedBody, timestamp: parsed.timestamp, isOutgoing: false }
  const room = createMockRoom(roomFixture.room, { nickname: ownNick, joined: true, isJoining: false, isPrivate: true, isNonAnonymous: true,
    occupants: new Map([
      [ownNick, { nick: ownNick, occupantId: actor, role: 'participant', affiliation: 'member' }],
      [row.nick, { nick: row.nick, occupantId: author, role: 'participant', affiliation: 'member' }],
    ]) })
  room.readPointer = makeReadPointer(row, 'room')
  mockStores.room.getRoom.mockReturnValue(room)
  mockStores.room.getAllRoomMessages.mockReturnValue([{ jid: roomFixture.room, messages: [row] }])
  mockStores.room.getMessageByArchiveId.mockResolvedValue(row)
  const server = isolatedStorageFixture(false, 'user@example.com')
  let loseSocketAfterConsentRead = false
  let heldRead: { reached: () => void; reply: Promise<void> } | undefined
  const holdNextConfirmation = () => {
    let release!: () => void, reached!: () => void
    const started = new Promise<void>(resolve => { reached = resolve })
    heldRead = { reached, reply: new Promise<void>(resolve => { release = resolve }) }
    return { started, release }
  }
  mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: Element) => {
    if (!iq.getChild('pubsub')) return parse(roomFixture.disco)
    const response = server.respond(iq)
    if (heldRead && iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB)) {
      const held = heldRead; heldRead = undefined; held.reached(); await held.reply
    }
    if (loseSocketAfterConsentRead && iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB))
      Object.assign(mockXmppClientInstance, { socket: null })
    return response
  })
  const markers = client.roomReadMarkers
  const watermark = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify(['user@example.com', 'watermarks'])}`
  return { client, markers, row, watermark, parsed, server, mockXmppClientInstance,
    holdNextConfirmation,
    loseSocket: (value: boolean) => { loseSocketAfterConsentRead = value },
    cleanup: async () => { markers.cancelPending(); await client.disconnect(); client.destroy() },
  }
}

it('does not consume a position before transport starts, but retains uncertain attempted delivery', async () => {
  const { markers, row, watermark, parsed, mockXmppClientInstance, loseSocket, cleanup } = await setupTransport()
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    expect(await markers.ensureEligible(roomFixture.room)).toBe(true)
    mockXmppClientInstance.send.mockClear()
    loseSocket(true)
    await expect(markers.viewed(roomFixture.room, row)).rejects.toThrow('Socket not available')
    expect(mockXmppClientInstance.send).not.toHaveBeenCalled()
    expect(localStorage.getItem(watermark)).toBeNull()
    loseSocket(false)
    Object.assign(mockXmppClientInstance, { socket: {} })
    const uncertain = new Error('uncertain delivery')
    mockXmppClientInstance.send.mockRejectedValueOnce(uncertain)
    await expect(markers.viewed(roomFixture.room, row)).rejects.toBe(uncertain)
    expect(mockXmppClientInstance.send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(localStorage.getItem(watermark) ?? 'null')?.sent?.[roomFixture.room]?.archiveId).toBe(parsed.stanzaId)
    await markers.viewed(roomFixture.room, row)
    expect(mockXmppClientInstance.send).toHaveBeenCalledTimes(1)
  } finally { await cleanup() }
})

// Intent: each coalesced send checks current server consent even when an Off notice was missed.
it('blocks a new marker after server Off despite a retained local On and a missed event', async () => {
  const { markers, row, watermark, server, mockXmppClientInstance, cleanup } = await setupTransport()
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    expect(await markers.ensureEligible(roomFixture.room)).toBe(true)
    mockXmppClientInstance.send.mockClear()
    server.respond(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
      xml('publish', { node: OTHER_NODE }, xml('item', { id: JSON.stringify([roomFixture.room, 'read-position']) },
        xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room: roomFixture.room, key: 'read-position', value: 'off' }))))))
    expect(markers.isEnabledFor(roomFixture.room)).toBe(true)
    await markers.viewed(roomFixture.room, row)
    expect(mockXmppClientInstance.send).not.toHaveBeenCalled()
    expect(localStorage.getItem(watermark)).toBeNull()
    expect(markers.isEnabledFor(roomFixture.room)).toBe(false)
  } finally { await cleanup() }
})

// Intent: a held confirmation cannot outlive Off, local erasure or a hidden-window boundary.
it.each(['off', 'hidden', 'clear'] as const)('rejects a held On confirmation after %s and requires a fresh view after return', async boundary => {
  const { client, markers, row, watermark, holdNextConfirmation, mockXmppClientInstance, cleanup } = await setupTransport()
  let held: ReturnType<typeof holdNextConfirmation> | undefined
  let viewing: Promise<void> | undefined
  const displayed = () => mockXmppClientInstance.send.mock.calls.filter(([stanza]) => stanza.name === 'message' && stanza.getChild('displayed'))
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    expect(await markers.ensureEligible(roomFixture.room)).toBe(true)
    mockXmppClientInstance.send.mockClear()
    held = holdNextConfirmation()
    viewing = markers.viewed(roomFixture.room, row)
    await held.started
    if (boundary === 'off') expect(await markers.setRoomEnabled(roomFixture.room, false)).toBe(true)
    else if (boundary === 'clear') expect(await clearRoomReadMarkersLocalData('user@example.com')).toBe(true)
    else await client.notifySystemState('hidden')
    held.release()
    await viewing
    expect(displayed()).toHaveLength(0)
    expect(localStorage.getItem(watermark)).toBeNull()
    if (boundary !== 'hidden') expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    else await client.notifySystemState('visible')
    expect(markers.isEnabledFor(roomFixture.room)).toBe(true)
    expect(displayed()).toHaveLength(0)
    expect(localStorage.getItem(watermark)).toBeNull()
    await markers.viewed(roomFixture.room, row)
    expect(displayed()).toHaveLength(1)
  } finally { held?.release(); await viewing; await cleanup() }
})

// Intent: provider effect cleanup must not permanently dispose shared room consent.
it('reattaches the same marker facade when provider bindings restart', async () => {
  const { client, markers, row, mockXmppClientInstance, cleanup } = await setupTransport()
  let stop: (() => void) | undefined
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    client.destroy()
    stop = markers.watchConsent(roomFixture.room)
    client.setupBindings()
    expect(client.roomReadMarkers).toBe(markers)
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    expect(await markers.ensureEligible(roomFixture.room)).toBe(true)
    mockXmppClientInstance.send.mockClear()
    await markers.viewed(roomFixture.room, row)
    expect(mockXmppClientInstance.send.mock.calls.filter(([stanza]) => stanza.name === 'message' && stanza.getChild('displayed'))).toHaveLength(1)
  } finally { stop?.(); await cleanup() }
})

// Intent: a revocation notice expires permission even after confirmation, before dispatch.
it.each(['established', 'reattaching', 'absent'] as const)('rejects a confirmed marker before notice refresh completes with %s watch', async watch => {
  const storage = await import('./modules/roomReadConsentStorage')
  const coordinate = storage.withConsentStorage
  const { markers, row, watermark, server, mockXmppClientInstance, holdNextConfirmation, cleanup } = await setupTransport()
  let stop: (() => void) | undefined, viewing: Promise<void> | undefined
  let release!: () => void, reached!: () => void
  const blocked = new Promise<void>(resolve => { reached = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let releaseHash: (() => void) | undefined
  let holdTransaction = false, arm = true
  const request = mockXmppClientInstance.iqCaller.request.getMockImplementation()!
  let noticeRead: ReturnType<typeof holdNextConfirmation> | undefined
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    expect(await markers.ensureEligible(roomFixture.room)).toBe(true)
    stop = markers.watchConsent(roomFixture.room)
    await markers.refreshSession(false)
    vi.spyOn(storage, 'withConsentStorage').mockImplementation(async <T>(action: () => T, started?: () => void): Promise<T> => {
      if (holdTransaction) { holdTransaction = false; reached(); await gate }
      return coordinate(action, started)
    })
    mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: Element) => {
      const response = await request(iq)
      if (arm && iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB)) { arm = false; holdTransaction = true }
      return response
    })
    mockXmppClientInstance.send.mockClear()
    viewing = markers.viewed(roomFixture.room, row)
    await blocked
    server.respond(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
      xml('publish', { node: OTHER_NODE }, xml('item', { id: JSON.stringify([roomFixture.room, 'read-position']) },
        xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room: roomFixture.room, key: 'read-position', value: 'off' }))))))
    noticeRead = holdNextConfirmation()
    if (watch !== 'established') { stop?.(); stop = undefined }
    if (watch === 'reattaching') {
      const digest = crypto.subtle.digest.bind(crypto.subtle)
      const hashing = new Promise<void>(resolve => { releaseHash = resolve })
      vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => { await hashing; return digest(algorithm, data) })
      stop = markers.watchConsent(roomFixture.room)
    }
    markers.observe(xml('message', { from: 'user@example.com' }, xml('event', { xmlns: `${PUBSUB}#event` }, xml('items', { node: OTHER_NODE }))))
    release()
    await viewing
    expect(mockXmppClientInstance.send.mock.calls.filter(([stanza]) => stanza.name === 'message' && stanza.getChild('displayed'))).toHaveLength(0)
    expect(localStorage.getItem(watermark)).toBeNull()
  } finally { releaseHash?.(); release(); noticeRead?.release(); await viewing; stop?.(); await cleanup() }
})

// Intent: optional room permission reads cannot hold up a healthy connection or force fallback.
it('finishes connecting while a watched room preference reply is held', async () => {
  const transport = createMockXmppClient()
  factory.mockReturnValue(transport)
  const client = new XMPPClient({ debug: false })
  bindStoresForTesting(client, createMockStores())
  const server = isolatedStorageFixture(false, 'user@example.com')
  let release!: () => void, reached!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { reached = resolve })
  transport.iqCaller.request.mockImplementation(async (iq: Element) => {
    if (!iq.getChild('pubsub')) return parse(roomFixture.disco)
    const command = iq.getChild('pubsub')!.children.find((child): child is Element => typeof child !== 'string')
    if (command?.attrs.node?.startsWith(ROOM_READ_PREFERENCE_NS + ':')) { reached(); await held }
    return server.respond(iq)
  })
  const stop = client.roomReadMarkers.watchConsent(roomFixture.room)
  let connected = false
  const attempts = factory.mock.calls.length
  const connecting = client.connect({ jid: 'user@example.com', password: 'fixture', server: 'wss://example.com/ws' }).then(() => { connected = true })
  transport._emit('online')
  try {
    await started
    await vi.waitFor(() => expect(connected).toBe(true))
    expect(factory.mock.calls.length - attempts).toBe(1)
  } finally { release(); await connecting; stop(); await client.disconnect(); client.destroy() }
})

// Intent: system-state signals on an unchanged transport expire views without cancelling explicit Off.
it.each(['hidden', 'visible', 'foreground', 'awake'] as const)('preserves Off publication during same-stream %s', async state => {
  const { client, markers, server, mockXmppClientInstance, cleanup } = await setupTransport()
  let release!: () => void, reached!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { reached = resolve })
  const request = mockXmppClientInstance.iqCaller.request.getMockImplementation()!
  let saving: Promise<boolean> | undefined
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    vi.spyOn(client.connection, 'notifySystemState').mockResolvedValue(undefined)
    let hold = true
    mockXmppClientInstance.iqCaller.request.mockImplementation(async (iq: Element) => {
      const response = await request(iq)
      if (hold && iq.getChild('pubsub', `${PUBSUB}#owner`)?.getChild('configure', `${PUBSUB}#owner`)) {
        hold = false; reached(); await held
      }
      return response
    })
    saving = markers.setRoomEnabled(roomFixture.room, false)
    await started
    await client.notifySystemState(state)
    release()
    expect(await saving).toBe(true)
    expect(server.events.at(-1)?.getChild('event', `${PUBSUB}#event`)?.getChild('items', `${PUBSUB}#event`)
      ?.getChild('item')?.getChild('setting', ROOM_READ_PREFERENCE_NS)?.attrs.value).toBe('off')
  } finally { release(); await saving; await cleanup() }
})

// Intent: local erasure drops reader snapshots without changing server consent or replaying traffic.
it('does not restore pre-clear reader snapshots after reconfirming server On', async () => {
  const { markers, row, mockXmppClientInstance, cleanup } = await setupTransport()
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    expect(await markers.ensureEligible(roomFixture.room)).toBe(true)
    if (!row.stanzaId || !row.occupantId) throw new Error('Replay fixture lacks marker identity')
    await markers.receive(roomFixture.room, xml('message', { type: 'groupchat', from: row.from },
      xml('displayed', { xmlns: 'urn:xmpp:chat-markers:0', id: row.stanzaId }),
      xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: row.occupantId })))
    expect(markers.readers(roomFixture.room, row)).toEqual([{ occupantId: row.occupantId, nick: row.nick, avatar: undefined }])
    mockXmppClientInstance.send.mockClear()
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    await markers.refreshForegroundConsent()
    expect(markers.isEnabledFor(roomFixture.room)).toBe(true)
    expect(await markers.ensureEligible(roomFixture.room)).toBe(true)
    markers.roomChanged(roomFixture.room)
    expect(markers.readers(roomFixture.room, row)).toEqual([])
    expect(mockXmppClientInstance.send.mock.calls.filter(([stanza]) => stanza.name === 'message' && stanza.getChild('displayed'))).toHaveLength(0)
  } finally { await cleanup() }
})

// Intent: distinct hidden/sleep return boundaries require fresh confirmation on the same transport.
it.each(['hidden', 'sleeping'] as const)('starts fresh consent after %s while the earlier return reply is held', async leave => {
  const { client, markers, server, holdNextConfirmation, mockXmppClientInstance, cleanup } = await setupTransport()
  let held: ReturnType<typeof holdNextConfirmation> | undefined
  let first: Promise<void> | undefined, second: Promise<void> | undefined
  try {
    expect(await markers.setRoomEnabled(roomFixture.room, true)).toBe(true)
    vi.spyOn(client.connection, 'notifySystemState').mockResolvedValue(undefined)
    const reads = () => mockXmppClientInstance.iqCaller.request.mock.calls.filter(([iq]) => iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB)).length
    const before = reads()
    held = holdNextConfirmation()
    first = client.notifySystemState('visible')
    await held.started
    await client.notifySystemState(leave)
    server.respond(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
      xml('publish', { node: OTHER_NODE }, xml('item', { id: JSON.stringify([roomFixture.room, 'read-position']) },
        xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room: roomFixture.room, key: 'read-position', value: 'off' }))))))
    second = client.notifySystemState(leave === 'hidden' ? 'visible' : 'awake')
    await vi.waitFor(() => expect(reads()).toBe(before + 2))
    await second
    expect(markers.sharingState(roomFixture.room)).toMatchObject({ enabled: false, server: 'off' })
    held.release(); await first
    expect(markers.sharingState(roomFixture.room)).toMatchObject({ enabled: false, server: 'off' })
  } finally { held?.release(); await first; await second; await cleanup() }
})
