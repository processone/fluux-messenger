import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { RoomReadMarkers, clearRoomReadMarkersLocalData, ROOM_MARKER_ORDER_PAGE_LIMIT, ROOM_MARKER_DISCOVERY_RETRY_DELAYS, ROOM_MARKER_EPOCH_RECHECK_LIMIT, ROOM_READ_MARKERS_STORAGE_KEY } from './RoomReadMarkers'
import { MAM } from './MAM'
import * as idbConnection from '../../utils/idbConnection'
import { parse } from 'ltx'
import { parseMessageContent } from './messagingUtils'
import fixture from './fixtures/roomReadMarkers.json'
import replayFixture from './fixtures/roomReadReplay.json'
import { createMockRoom, createMockStores, createMockPresenceReader } from '../test-utils'
import type { ModuleDependencies } from './BaseModule'
import type { RoomMessage } from '../types'
import { makeReadPointer } from '../../stores/shared/readPointer'
import { setStorageScopeJid } from '../../utils/storageScope'
import { emitLocalRead } from '../../stores/localReadEvents'

// Source: approved room-only read-marker contract (issue #1453). These exercise
// the protocol boundary, not private implementation state or string searches.
const jid = 'alice@localhost'
const roomJid = fixture.room
const capturedTarget = parse(fixture.marker).getChild('displayed', 'urn:xmpp:chat-markers:0')!.attrs.id
const features: string[] = parse(fixture.disco).getChildren('feature').map((feature: Element) => feature.attrs.var)
const fixtureCount = Number(parse(fixture.disco).getChild('x', 'jabber:x:data')!.getChildren('field').find((field: Element) => field.attrs.var === 'muc#roominfo_occupants')!.getChildText('value'))
const disco = (flags = features, count = fixtureCount) => xml('iq', { type: 'result', from: roomJid },
  xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' },
    ...flags.map(value => xml('feature', { var: value })),
    xml('x', { xmlns: 'jabber:x:data', type: 'result' },
      xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, 'http://jabber.org/protocol/muc#roominfo')),
      xml('field', { var: 'muc#roominfo_occupants' }, xml('value', {}, String(count))))))
const message = (id: string, time: number, extra: Partial<RoomMessage> = {}): RoomMessage => ({
  type: 'groupchat', roomJid, from: `${roomJid}/Bob`, nick: 'Bob', occupantId: 'bob-id',
  id: `client-${id}`, stanzaId: id, originId: undefined, body: 'Room reading proof',
  timestamp: new Date(time), isOutgoing: false, ...extra,
})
const marker = (id: string, occupantId = 'bob-id', nick = 'Bob') => xml('message', { type: 'groupchat', from: `${roomJid}/${nick}` },
  xml('displayed', { xmlns: 'urn:xmpp:chat-markers:0', id }), xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: occupantId }))

// Hold a real test-backend transaction so another runtime can queue behind it.
// The database identity comes from the product's actual open, not a second pin.
async function holdConsentStorage() {
  const name = vi.mocked(indexedDB.open).mock.calls[0]?.[0]
  if (!name) throw new Error('Consent storage must be initialized before holding a transaction')
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const transaction = db.transaction(db.objectStoreNames[0], 'readwrite')
  const store = transaction.objectStore(db.objectStoreNames[0])
  let released = false
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
  const pump = () => {
    store.get('turn').onsuccess = () => { started(); if (!released) pump() }
  }
  pump()
  await ready
  const waiting: (() => void)[] = []
  const create = IDBDatabase.prototype.transaction
  const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, stores, mode, options) {
    const next = create.call(this, stores, mode, options)
    if (mode === 'readwrite') waiting.shift()?.()
    return next
  })
  return {
    next: () => new Promise<void>(resolve => { waiting.push(resolve) }),
    release: async () => { released = true; await done; spy.mockRestore(); db.close() },
  }
}

function capturedRoomReading(source: typeof fixture & { archive?: readonly string[] } = fixture) {
  const packet = parse(source.message)
  const reflected = parse(source.marker)
  const forwarded = source.archive?.map(raw => parse(raw).getChild('result', 'urn:xmpp:mam:2')!.getChild('forwarded', 'urn:xmpp:forward:0')!)
    .find(entry => entry.getChild('message')!.attrs.id === packet.attrs.id)
  const parsed = parseMessageContent({ messageEl: packet, body: packet.getChildText('body')!,
    delayEl: forwarded?.getChild('delay', 'urn:xmpp:delay'), expectedStanzaIdBy: source.room })
  const actor = reflected.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id
  const author = packet.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id
  const row: RoomMessage = { type: 'groupchat', roomJid: source.room, id: packet.attrs.id, stanzaId: parsed.stanzaId, originId: parsed.originId,
    from: packet.attrs.from, nick: packet.attrs.from.slice(source.room.length + 1), occupantId: author,
    body: parsed.processedBody, timestamp: parsed.timestamp, isOutgoing: false }
  return { reflected, actor, author, row }
}

function pauseNextConsentOpen(fail = false) {
  const open = idbConnection.openIndexedDB
  let opened!: () => void
  let release!: () => void
  const ready = new Promise<void>(resolve => { opened = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(idbConnection, 'openIndexedDB').mockImplementationOnce(async (...args) => {
    const db = await open(...args)
    opened()
    await held
    if (fail) { db.close(); throw new DOMException('Storage denied', 'SecurityError') }
    return db
  })
  return { ready, release: () => release() }
}

describe('RoomReadMarkers', () => {
  let stores: ReturnType<typeof createMockStores>
  let room: ReturnType<typeof createMockRoom>
  let markers: RoomReadMarkers
  let dependencies: ModuleDependencies
  let send: Mock<ModuleDependencies['sendStanza']>
  let iq: Mock<ModuleDependencies['sendIQ']>
  let account: string
  let focused: boolean
  let rows: RoomMessage[]
  beforeEach(() => {
    vi.spyOn(indexedDB, 'open')
    localStorage.clear()
    setStorageScopeJid(jid)
    account = jid
    focused = true
    rows = [message('archive-a', 1000), message('archive-b', 2000)]
    room = createMockRoom(roomJid, { nickname: 'Alice', joined: true, isJoining: false,
      occupants: new Map([
        ['Alice', { nick: 'Alice', occupantId: 'alice-id', role: 'participant', affiliation: 'member' }],
        ['Bob', { nick: 'Bob', occupantId: 'bob-id', role: 'participant', affiliation: 'member' }],
      ]), readPointer: makeReadPointer(rows[1], 'room') })
    room.isPrivate = true; room.supportsReactions = true
    room.readPointer = makeReadPointer(rows[1], 'room')
    stores = createMockStores()
    stores.room.getRoom = vi.fn((id: string) => id === room.jid ? room : undefined)
    stores.room.getAllRoomMessages = vi.fn(() => [{ jid: room.jid, messages: rows }])
    stores.room.getMessageByArchiveId = vi.fn(async (_room: string, id: string) => rows.find(row => row.stanzaId === id) ?? null)
    send = vi.fn<ModuleDependencies['sendStanza']>(async (_stanza, beforeWrite) => { beforeWrite?.() })
    iq = vi.fn<ModuleDependencies['sendIQ']>(async () => disco())
    const connection = {} as ReturnType<ModuleDependencies['getXmpp']>
    dependencies = { stores, presence: createMockPresenceReader(), sendStanza: send, sendIQ: iq,
      getCurrentJid: () => `${account}/browser`, getXmpp: () => connection, emit: vi.fn(), emitSDK: vi.fn(),
    }
    markers = new RoomReadMarkers(dependencies, () => focused)
    markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
  })

  function useCapturedSelfReading(source = fixture) {
    const captured = capturedRoomReading(source)
    room.jid = source.room
    room.occupants.set('Alice', { ...room.occupants.get('Alice')!, occupantId: captured.actor })
    room.occupants.set('Bob', { ...room.occupants.get('Bob')!, occupantId: captured.author })
    rows = [captured.row]
    room.readPointer = makeReadPointer(captured.row, 'room')
    markers.recordArchiveOrder(source.room, [captured.row.stanzaId!])
    return captured
  }

  afterEach(() => { markers.cancelPending(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); setStorageScopeJid(null) })

  it.each([
    ['encryption', () => xml('openpgp', { xmlns: 'urn:xmpp:openpgp:0' })],
    ['reaction', () => xml('reactions', { xmlns: 'urn:xmpp:reactions:0', id: capturedTarget }, xml('reaction', {}, '👍'))],
    ['retraction', () => xml('retract', { xmlns: 'urn:xmpp:message-retract:1', id: capturedTarget })],
    ['moderation', () => xml('apply-to', { xmlns: 'urn:xmpp:fasten:0', id: capturedTarget }, xml('moderated', { xmlns: 'urn:xmpp:message-moderate:0' }))],
  ] as const)('does not consume a marker carrying %s content while sharing is off', (_kind, content) => {
    const packet = parse(fixture.marker) as Element
    expect(markers.observe(packet)).toBe(true)
    packet.children.push(content())
    // The payload is opaque here: its ordinary owner must still receive it.
    expect(markers.observe(packet)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['presence', 'connection'] as const)('caps growing discovery backoff and resets it after %s changes', async reset => {
    vi.useFakeTimers()
    await markers.receive(roomJid, marker('archive-a'))
    const display = markers.readers(roomJid, rows[0])
    iq.mockRejectedValue(new Error('Room information unavailable'))
    markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
    await vi.advanceTimersByTimeAsync(0)
    const initial = iq.mock.calls.length
    for (const [index, delay] of ROOM_MARKER_DISCOVERY_RETRY_DELAYS.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(iq).toHaveBeenCalledTimes(initial + index)
      await vi.advanceTimersByTimeAsync(1)
      expect(iq).toHaveBeenCalledTimes(initial + index + 1)
    }
    await vi.advanceTimersByTimeAsync(ROOM_MARKER_DISCOVERY_RETRY_DELAYS.at(-1)!)
    const capped = initial + ROOM_MARKER_DISCOVERY_RETRY_DELAYS.length + 1
    expect(iq).toHaveBeenCalledTimes(capped)
    expect(markers.readers(roomJid, rows[0])).toBe(display)
    expect(send).not.toHaveBeenCalled()
    if (reset === 'presence') {
      markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
      await vi.advanceTimersByTimeAsync(0)
    } else {
      const connection = {} as ReturnType<ModuleDependencies['getXmpp']>
      dependencies.getXmpp = () => connection
      await markers.receive(roomJid, marker('archive-a'))
    }
    expect(iq).toHaveBeenCalledTimes(capped + 1)
    iq.mockResolvedValue(disco())
    await vi.advanceTimersByTimeAsync(ROOM_MARKER_DISCOVERY_RETRY_DELAYS[0] - 1)
    expect(iq).toHaveBeenCalledTimes(capped + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(markers.eligible(roomJid)).toBe(true)
    expect(iq).toHaveBeenCalledTimes(capped + 2)
  })

  let probes: number
  /**
   * No recorded archive order: relating two rows needs the server's pages. Each walk reads
   * pages in turn, each a list of archive ids, and the last page ends the archive; a single
   * page answers every walk.
   */
  function unprovenOrder(duringProbe: () => void = () => {}, pages: readonly (readonly string[])[] = [[rows[1].stanzaId!]]) {
    markers = new RoomReadMarkers(dependencies, () => focused)
    probes = 0
    const collectors = new Map<string, (stanza: Element) => void>()
    dependencies.registerMAMCollector = (id, collector) => { collectors.set(id, collector); return () => { collectors.delete(id) } }
    iq.mockImplementation(async request => {
      const query = request.getChild('query', 'urn:xmpp:mam:2')
      if (!query) return disco()
      const page = Math.min(probes, pages.length - 1)
      if (++probes === 1) duringProbe()
      for (const id of pages[page]) collectors.get(query.attrs.queryid)!(xml('message', { from: roomJid }, xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: query.attrs.queryid, id },
        xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, xml('message', { type: 'groupchat', from: `${roomJid}/Bob` })))))
      const last = page === pages.length - 1
      return xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: String(last) },
        ...last ? [] : [xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('last', {}, pages[page].at(-1)!))]))
    })
  }

  // Intent: a presence change in the room never drops a marker being sent or received,
  // and nothing the new checks reject is sent or shown.
  describe('room presence landing during marker checks', () => {
    const presence = () => markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
    const published = () => send.mock.calls.map(([stanza]) => stanza.getChild('displayed', 'urn:xmpp:chat-markers:0')!.attrs.id)
    const duringRoomCheck = (change: () => void = presence, answer = disco()) =>
      iq.mockImplementationOnce(async () => { change(); return answer })

    it('sends the viewed position after a presence during the room check', async () => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      duringRoomCheck()
      await markers.viewed(roomJid, rows[1])
      expect(published()).toEqual(['archive-b'])
    })

    it('sends the viewed position after a presence during the order proof, without a second walk', async () => {
      unprovenOrder(presence)
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      await markers.viewed(roomJid, rows[0])
      await markers.viewed(roomJid, rows[1])
      expect(published()).toEqual(['archive-a', 'archive-b'])
      expect(probes).toBe(1)
    })

    it('sends once after a presence between the last check and the write', async () => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      const written: Element[] = []
      send.mockImplementation(async (stanza, beforeWrite) => { beforeWrite?.(); written.push(stanza) })
      send.mockImplementationOnce(async (stanza, beforeWrite) => { presence(); beforeWrite?.(); written.push(stanza) })
      await markers.viewed(roomJid, rows[1])
      expect(written).toHaveLength(1)
    })

    it('drives a view retained during room-check backoff when presence changes again', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      await markers.receive(roomJid, marker('archive-a'))
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      iq.mockRejectedValueOnce(new Error('Discovery timeout'))
      presence()
      await markers.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      const wire = new Promise<void>(resolve => { send.mockImplementation(async (_stanza, beforeWrite) => { beforeWrite?.(); resolve() }) })
      presence()
      await wire
      expect(published()).toEqual(['archive-b'])
    })

    it('shows a received position after a presence during the room check', async () => {
      duringRoomCheck()
      await markers.receive(roomJid, marker('archive-b'))
      expect(markers.readers(roomJid, rows[1]).map(reader => reader.occupantId)).toEqual(['bob-id'])
    })

    it('advances a received position after a presence during the order proof', async () => {
      unprovenOrder(presence)
      await markers.receive(roomJid, marker('archive-a'))
      await markers.receive(roomJid, marker('archive-b'))
      expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
      expect(markers.readers(roomJid, rows[1]).map(reader => reader.occupantId)).toEqual(['bob-id'])
      expect(probes).toBe(1)
    })

    it('remembers this account\'s reflected position after a presence during its order proof', async () => {
      unprovenOrder(presence)
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      await markers.viewed(roomJid, rows[0])
      await markers.receive(roomJid, marker('archive-b', 'alice-id', 'Alice'))
      // A restarted client has only the stored watermark to stop it resending.
      markers.cancelPending()
      markers = new RoomReadMarkers(dependencies, () => focused)
      await markers.viewed(roomJid, rows[1])
      expect(published()).toEqual(['archive-a'])
    })

    it('abandons a received position when a configuration change follows the presence', async () => {
      duringRoomCheck(() => {
        presence()
        markers.observe(xml('message', { from: roomJid, type: 'groupchat' },
          xml('x', { xmlns: 'http://jabber.org/protocol/muc#user' }, xml('status', { code: '104' }))))
      })
      await markers.receive(roomJid, marker('archive-b'))
      expect(iq).toHaveBeenCalledTimes(1)
      expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
    })

    it.each(['sending', 'receiving'] as const)('rejects %s when the new room check finds the room public', async path => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      iq.mockResolvedValue(disco([...features, 'muc_public']))
      duringRoomCheck()
      if (path === 'sending') await markers.viewed(roomJid, rows[1])
      else await markers.receive(roomJid, marker('archive-b'))
      expect(iq).toHaveBeenCalledTimes(2)
      expect(send).not.toHaveBeenCalled()
      expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
    })

    it('rechecks shown positions while a held view is dropped by a room configuration change', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      await markers.receive(roomJid, marker('archive-a'))
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      iq.mockRejectedValueOnce(new Error('Discovery timeout'))
      presence()
      await markers.viewed(roomJid, rows[1])
      iq.mockResolvedValue(disco([...features, 'muc_public']))
      markers.observe(xml('message', { from: roomJid, type: 'groupchat' },
        xml('x', { xmlns: 'http://jabber.org/protocol/muc#user' }, xml('status', { code: '104' }))))
      await vi.advanceTimersByTimeAsync(0)
      expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
    })

    it('counts rechecks restarted after a failed room check against one limit', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      iq.mockRejectedValue(new Error('Discovery timeout'))
      await markers.viewed(roomJid, rows[1])
      for (let change = 0; change < ROOM_MARKER_EPOCH_RECHECK_LIMIT + 5; change++) {
        presence()
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(iq).toHaveBeenCalledTimes(ROOM_MARKER_EPOCH_RECHECK_LIMIT + 1)
    })

    it('keeps a newer view of an earlier message when the view being checked expires', async () => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      let visible = true
      let newer: Promise<void> | undefined
      vi.mocked(stores.room.getMessageByArchiveId!).mockImplementationOnce(async () => {
        visible = false
        newer = markers.viewed(roomJid, rows[0])
        presence()
        return rows[1]
      })
      await markers.viewed(roomJid, rows[1], () => visible)
      await newer
      expect(published()).toEqual(['archive-a'])
    })

    const ownPresence = (...codes: string[]) => markers.observe(xml('presence', { from: `${roomJid}/Alice`, type: 'unavailable' },
      xml('x', { xmlns: 'http://jabber.org/protocol/muc#user' }, ...codes.map(code => xml('status', { code })))))

    it.each(['sending', 'receiving'] as const)('abandons %s work when this account leaves the room and rejoins', async path => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      duringRoomCheck(() => { ownPresence('110'); presence() })
      if (path === 'sending') await markers.viewed(roomJid, rows[1])
      else await markers.receive(roomJid, marker('archive-b'))
      expect(send).not.toHaveBeenCalled()
      expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
    })

    it('keeps the view through this account\'s nick change', async () => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      duringRoomCheck(() => ownPresence('110', '303'))
      await markers.viewed(roomJid, rows[1])
      expect(published()).toEqual(['archive-b'])
    })

    it('does not repeat a failed order walk because presence changed during it', async () => {
      unprovenOrder()
      await markers.receive(roomJid, marker('archive-a'))
      iq.mockImplementation(async request => {
        if (!request.getChild('query', 'urn:xmpp:mam:2')) return disco()
        probes++
        presence()
        throw new Error('Archive timeout')
      })
      await markers.receive(roomJid, marker('archive-b'))
      expect(probes).toBe(1)
    })

    it.each(['sending', 'receiving'] as const)('stops rechecking while %s when presence never settles', async path => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      iq.mockImplementation(async () => { presence(); return disco() })
      if (path === 'sending') await markers.viewed(roomJid, rows[1])
      else await markers.receive(roomJid, marker('archive-b'))
      expect(iq).toHaveBeenCalledTimes(ROOM_MARKER_EPOCH_RECHECK_LIMIT + 1)
      expect(send).not.toHaveBeenCalled()
    })
  })

  it('starts off and needs only the room choice without enabling another room', async () => {
    expect(markers.getConsent()).toEqual({ enabled: false, rooms: [] })
    expect(await markers.setEnabled(true)).toBe(false)
    await markers.viewed(roomJid, rows[1])
    expect(send).not.toHaveBeenCalled()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(markers.isEnabledFor('another@conference.localhost')).toBe(false)
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
    const stanza = send.mock.calls[0][0]
    expect(stanza.attrs).toMatchObject({ to: roomJid, type: 'groupchat' })
    expect(stanza.getChild('body')).toBeUndefined()
    expect(stanza.getChild('displayed', 'urn:xmpp:chat-markers:0')?.attrs.id).toBe(rows[1].stanzaId)
    expect(stanza.getChild('store', 'urn:xmpp:hints')).toBeDefined()
  })

  // Source: the approved one-switch plan's keep-off migration and stale-tab safety.
  const consentKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'consent'])}`
  const migrationKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'migration'])}`
  it.each([
    { enabled: true, selected: true, expected: true },
    { enabled: true, selected: false, expected: false },
    { enabled: false, selected: true, expected: false },
    { enabled: false, selected: false, expected: false },
  ])('migrates legacy effective consent $enabled/$selected to $expected once', async ({ enabled, selected, expected }) => {
    localStorage.setItem(consentKey, JSON.stringify({ enabled, rooms: selected ? [roomJid] : [] }))
    await markers.reload()
    expect(markers.isEnabledFor(roomJid)).toBe(expected)
    expect(JSON.parse(localStorage.getItem(consentKey)!)).toMatchObject({ version: 3, rooms: expected ? [roomJid] : [] })
    expect(JSON.parse(localStorage.getItem(consentKey)!)).not.toHaveProperty('enabled')
    await markers.reload()
    expect(markers.isEnabledFor(roomJid)).toBe(expected)
    expect(markers.isEnabledFor('another@conference.localhost')).toBe(false)
    account = 'bob@localhost'
    expect(markers.isEnabledFor(roomJid)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it.each([null, '{', '{}', '{"enabled":true}', '{"enabled":true,"rooms":[null]}', '{"enabled":"true","rooms":[]}', '{"version":3,"enabled":true,"rooms":[]}'])(
    'keeps missing or invalid preferences off: %s', async value => {
      if (value !== null) localStorage.setItem(consentKey, value)
      await markers.reload()
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      expect(send).not.toHaveBeenCalled()
    })

  it('preserves sent watermarks through migration without publishing or enabling the old master API', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    send.mockClear()
    const watermarkKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    const saved = localStorage.getItem(watermarkKey)
    expect(saved).not.toBeNull()
    localStorage.removeItem(migrationKey)
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    await markers.reload()
    expect(localStorage.getItem(watermarkKey)).toBe(saved)
    expect(markers.isEnabledFor(roomJid)).toBe(true)
    expect(await markers.setEnabled(true)).toBe(false)
    await markers.viewed(roomJid, rows[0])
    await markers.viewed(roomJid, rows[1])
    expect(localStorage.getItem(watermarkKey)).toBe(saved)
    expect(send).not.toHaveBeenCalled()
  })

  it('merges a second tab’s latest room choices and rejects stale legacy opt-ins after revocation', async () => {
    const otherTab = new RoomReadMarkers(dependencies, () => focused)
    const otherRoom = 'another@conference.localhost'
    try {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      await otherTab.setRoomEnabled(otherRoom, true)
      await markers.setRoomEnabled(roomJid, false)
      expect(markers.getConsent().rooms).toEqual([otherRoom])
      expect(otherTab.getConsent().rooms).toEqual([otherRoom])
      localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, otherRoom] }))
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      await markers.reload()
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      expect(otherTab.isEnabledFor(roomJid)).toBe(false)
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      expect(markers.isEnabledFor(roomJid)).toBe(true)
      expect(send).not.toHaveBeenCalled()
    } finally { otherTab.cancelPending() }
  })

  it.each(['migration', 'consent'] as const)('keeps opt-ins off after refusal of the %s migration write', async kind => {
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const refusedKey = kind === 'migration' ? migrationKey : consentKey
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (key: string, value: string) => {
        if (key === refusedKey) throw new DOMException('Quota exhausted', 'QuotaExceededError')
        target.setItem(key, value)
      } : Reflect.get(target, key, target) }))
    await markers.reload()
    expect(markers.isEnabledFor(roomJid)).toBe(false)
    expect(storage.getItem(consentKey)).toBeNull()
    vi.stubGlobal('localStorage', storage)
    const reloaded = new RoomReadMarkers(dependencies, () => focused)
    try { await reloaded.reload(); expect(reloaded.isEnabledFor(roomJid)).toBe(false) } finally { reloaded.cancelPending() }
    expect(send).not.toHaveBeenCalled()
  })

  it('serializes an interleaved read, other-room revocation and stale write', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const otherTab = new RoomReadMarkers(dependencies, () => focused)
    const otherRoom = 'another@conference.localhost'
    const storage = localStorage
    let armed = true
    let revoke: Promise<boolean> | undefined
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'getItem'
      ? (key: string) => {
        const value = target.getItem(key)
        if (key === consentKey && armed) {
          armed = false
          revoke = otherTab.setRoomEnabled(roomJid, false)
        }
        return value
      } : Reflect.get(target, key, target) }))
    try {
      await markers.setRoomEnabled(otherRoom, true)
      expect(revoke).toBeDefined()
      await revoke
      expect(markers.getConsent().rooms).toEqual([otherRoom])
      expect(otherTab.isEnabledFor(roomJid)).toBe(false)
    } finally { otherTab.cancelPending() }
  })

  it('serializes migration with a revocation between its legacy read and first write', async () => {
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const otherTab = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    let armed = true
    let revoke: Promise<boolean> | undefined
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (key: string, value: string) => {
        if (key === migrationKey && armed) {
          armed = false
          revoke = otherTab.setRoomEnabled(roomJid, false)
        }
        target.setItem(key, value)
      } : Reflect.get(target, key, target) }))
    try {
      await markers.reload()
      expect(revoke).toBeDefined()
      await revoke
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      expect(otherTab.getConsent().rooms).toEqual([])
      expect(send).not.toHaveBeenCalled()
    } finally { otherTab.cancelPending() }
  })

  it.each(['muc_membersonly', 'muc_hidden', 'muc_nonanonymous', 'urn:xmpp:occupant-id:0', 'urn:xmpp:sid:0'])(
    'fails closed without %s even when broad private/reaction flags say yes', async missing => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      iq.mockResolvedValue(disco(features.filter(feature => feature !== missing)))
      await markers.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
    })

  it.each(['muc_public', 'muc_open', 'muc_semianonymous'])('rejects contradictory %s', async flag => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    iq.mockResolvedValue(disco([...features, flag]))
    await markers.viewed(roomJid, rows[1])
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects failed discovery and ambiguous or unrelated room-count forms', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    iq.mockRejectedValueOnce(new Error('Discovery unavailable'))
    await markers.viewed(roomJid, rows[1])
    expect(send).not.toHaveBeenCalled()
    const unrelated = disco()
    unrelated.getChild('query', 'http://jabber.org/protocol/disco#info')!.getChild('x', 'jabber:x:data')!
      .getChildren('field').find(field => field.attrs.var === 'FORM_TYPE')!.getChild('value')!.children = ['urn:example:other-form']
    const duplicate = disco()
    duplicate.getChild('query', 'http://jabber.org/protocol/disco#info')!.getChild('x', 'jabber:x:data')!
      .getChildren('field').find(field => field.attrs.var === 'muc#roominfo_occupants')!.children.push(xml('value', {}, '20'))
    for (const invalid of [unrelated, duplicate]) {
      markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
      iq.mockResolvedValueOnce(invalid)
      await markers.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
    }
  })

  it('accepts 19 occupants and rejects 20 or an unreliable count', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    for (let i = 2; i < 19; i++) room.occupants.set(`Member ${i}`, { nick: `Member ${i}`, occupantId: `member-${i}`, role: 'participant', affiliation: 'member' })
    iq.mockResolvedValue(disco(features, 19))
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    room.occupants.set('Member 19', { nick: 'Member 19', occupantId: 'member-19', role: 'participant', affiliation: 'member' })
    markers.observe(xml('presence', { from: `${roomJid}/Member 19` }))
    iq.mockResolvedValue(disco(features, 20))
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
    room.occupants.delete('Member 19')
    markers.observe(xml('presence', { from: `${roomJid}/Member 19`, type: 'unavailable' }))
    iq.mockResolvedValue(disco(features, 18))
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('rechecks focus, opt-out, occupancy and account after queued discovery', async () => {
    for (const invalidate of [() => { focused = false }, async () => await markers.setRoomEnabled(roomJid, false), () => { room.joined = false }, () => { account = 'bob@localhost' }, () => markers.cancelPending()]) {
      focused = true; room.joined = true; account = jid
      markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      let answer!: (value: ReturnType<typeof disco>) => void
      let started!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      iq.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; started() }))
      const pending = markers.viewed(roomJid, rows[1])
      await ready
      await invalidate(); answer(disco())
      await pending
      expect(send).not.toHaveBeenCalled()
    }
  })

  it.each(['own', 'encrypted', 'private', 'unconfirmed', 'beyond pointer'] as const)('rejects the %s publication candidate using captured room rows', async kind => {
    const captured = useCapturedSelfReading(replayFixture)
    const newest = capturedRoomReading({ ...replayFixture, message: replayFixture.newest }).row
    const candidate = { ...(kind === 'unconfirmed' ? captured.row : newest) }
    if (kind === 'own') { account = 'bob@localhost'; setStorageScopeJid(account); room.nickname = 'Bob'; candidate.isOutgoing = true }
    if (kind === 'encrypted') candidate.encryptedPayload = '<openpgp xmlns="urn:xmpp:openpgp:0"/>'
    if (kind === 'private') candidate.isPrivate = true
    if (kind === 'unconfirmed') candidate.stanzaId = undefined
    rows = kind === 'unconfirmed' ? [candidate, newest] : [captured.row, candidate]
    room.readPointer = makeReadPointer(kind === 'beyond pointer' ? captured.row : kind === 'unconfirmed' ? newest : candidate, 'room')
    markers.recordArchiveOrder(replayFixture.room, [captured.row.stanzaId!, newest.stanzaId!])
    iq.mockImplementation(async () => parse(replayFixture.disco))
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    expect(await markers.ensureEligible(replayFixture.room)).toBe(true)
    if (candidate.stanzaId) expect(await stores.room.getMessageByArchiveId!(replayFixture.room, candidate.stanzaId)).toBe(candidate)
    await markers.viewed(replayFixture.room, candidate)
    expect(send).not.toHaveBeenCalled()
  })

  it('persists account-scoped consent and forward-only watermark, including in-flight dedupe', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await Promise.all([markers.viewed(roomJid, rows[1]), markers.viewed(roomJid, rows[1])])
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    await markers.reload()
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
    account = 'bob@localhost'
    expect(markers.getConsent()).toEqual({ enabled: false, rooms: [] })
  })

  it('shows valid incoming markers with consent off, forward only, without message/read side effects', async () => {
    await markers.receive(roomJid, marker('archive-b'))
    expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id', nick: 'Bob' }])
    await markers.receive(roomJid, marker('archive-a'))
    await markers.receive(roomJid, marker('archive-b'))
    expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
    expect(stores.room.addMessage).not.toHaveBeenCalled()
    expect(stores.room.markAsRead).not.toHaveBeenCalled()
  })

  it('shares the live/archive resolver and resolves targets present in the same page', async () => {
    stores.room.getMessageByArchiveId = vi.fn(async () => null)
    stores.room.getAllRoomMessages = vi.fn(() => [])
    await markers.receive(roomJid, marker('archive-b'), rows)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(1)
    await markers.receive(roomJid, marker('missing'), rows)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(1)
  })

  it('rejects spoofed identity, foreign targets and ambiguous archive IDs', async () => {
    await markers.receive(roomJid, marker('archive-b', 'alice-id'))
    await markers.receive(roomJid, marker('archive-b', 'unknown-id'))
    await markers.receive(roomJid, marker('archive-b'), [rows[1], { ...rows[1], id: 'other-row', occupantId: 'other-author' }])
    rows[1] = { ...rows[1], roomJid: 'other@conference.localhost' }
    await markers.receive(roomJid, marker('archive-b'))
    expect(markers.readers(roomJid, message('archive-b', 2000))).toHaveLength(0)
  })

  it('ignores timestamps and nick/client-ID ordering in favor of the room archive page', async () => {
    rows[0] = { ...rows[0], timestamp: new Date(9000), id: 'z-client', nick: 'Zed' }
    rows[1] = { ...rows[1], timestamp: new Date(1000), id: 'a-client', nick: 'Aaron' }
    await markers.receive(roomJid, marker('archive-a'))
    await markers.receive(roomJid, marker('archive-b'))
    expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(1)
  })

  it('drops pending publication on a room configuration update, including when discovery later succeeds', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    let answer!: (reply: ReturnType<typeof disco>) => void
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    iq.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; started() }))
    const pending = markers.viewed(roomJid, rows[1])
    await ready
    markers.observe(xml('message', { from: roomJid, type: 'groupchat' },
      xml('x', { xmlns: 'http://jabber.org/protocol/muc#user' }, xml('status', { code: '104' }))))
    answer(disco())
    await pending
    expect(send).not.toHaveBeenCalled()
  })

  it.each([false, true])('clears account data without recreating keys after read, reload or storage refresh (all accounts: %s)', async allAccounts => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    send.mockClear()
    await markers.reload()
    markers.observe(xml('message', { from: jid, type: 'headline' },
      xml('displayed', { xmlns: 'urn:xmpp:mds:displayed:0' })))
    expect(send).not.toHaveBeenCalled()
    const unsubscribe = markers.subscribe(() => { markers.getConsent() })
    try {
      await clearRoomReadMarkersLocalData(jid, allAccounts)
      expect(markers.getConsent()).toEqual({ enabled: false, rooms: [] })
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
      await markers.reload()
      await markers.viewed(roomJid, rows[1])
      for (const kind of ['consent', 'migration', 'watermarks']) {
        expect(localStorage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, kind])}`)).toBeNull()
      }
      expect(send).not.toHaveBeenCalled()
    } finally { unsubscribe() }
  })

  it('resolves a target outside the resident window without inserting or relocating a row', async () => {
    stores.room.getAllRoomMessages = vi.fn(() => [])
    await markers.receive(roomJid, marker('archive-b'))
    expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id' }])
    expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
    expect(stores.room.addMessage).not.toHaveBeenCalled()
  })

  it('does not substitute timestamps for an unknown server order', async () => {
    markers = new RoomReadMarkers(dependencies, () => focused)
    await markers.receive(roomJid, marker('archive-a'))
    await markers.receive(roomJid, marker('archive-b'))
    expect(markers.readers(roomJid, rows[0])).toHaveLength(1)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
  })

  it('requires an independent viewed row despite local-read, hydration and private-sync signals', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const viewed = vi.spyOn(markers, 'viewed')
    emitLocalRead({ account: jid, kind: 'room', conversationId: roomJid, pointer: makeReadPointer(rows[1], 'room') })
    emitLocalRead({ account: jid, kind: 'chat', conversationId: 'bob@localhost', pointer: makeReadPointer({ id: 'chat-proof', stanzaId: 'chat-archive', from: 'bob@localhost', timestamp: rows[1].timestamp }, 'chat') })
    await markers.reload()
    expect(markers.observe(xml('message', { from: jid, type: 'headline' },
      xml('displayed', { xmlns: 'urn:xmpp:mds:displayed:0' })))).toBe(false)
    expect(viewed).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].getChild('displayed', 'urn:xmpp:chat-markers:0')!.attrs.id).toBe(rows[0].stanzaId)
  })

  it('uses an own replay as durable forward evidence across restart, never as a send trigger', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    rows.splice(1, 0, message('archive-between', 1500))
    const collectors = new Map<string, (stanza: Element) => void>()
    dependencies.registerMAMCollector = (id, collector) => { collectors.set(id, collector); return () => { collectors.delete(id) } }
    iq.mockImplementation(async (request: Element) => {
      if (request.getChild('query', 'http://jabber.org/protocol/disco#info')) return disco()
      const query = request.getChild('query', 'urn:xmpp:mam:2')!
      const after = query.getChild('set', 'http://jabber.org/protocol/rsm')!.getChildText('after')
      const page = rows.slice(rows.findIndex(row => row.stanzaId === after) + 1)
      for (const row of page) collectors.get(query.attrs.queryid)!(xml('message', { from: roomJid },
        xml('result', { xmlns: 'urn:xmpp:mam:2', id: row.stanzaId!, queryid: query.attrs.queryid },
          xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, xml('message', { type: 'groupchat', from: row.from })))))
      return xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('last', {}, page.at(-1)?.stanzaId ?? ''))))
    })
    // A genuinely new service has no in-memory order graph from the old session.
    markers = new RoomReadMarkers(dependencies, () => focused)
    await markers.receive(roomJid, marker('archive-b', 'alice-id', 'Alice'), [], true)
    expect(send).toHaveBeenCalledTimes(1)
    markers = new RoomReadMarkers(dependencies, () => focused)
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not revive an older opt-in or lose the send watermark after storage refuses an opt-out', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    // happy-dom binds and caches storage methods inside its proxy. Intercept
    // this boundary directly, retaining its real data and removal behavior.
    const storage = localStorage
    const fail = vi.fn(() => { throw new DOMException('Storage full', 'QuotaExceededError') })
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem' ? fail : Reflect.get(target, key, target) }))
    expect(await markers.setEnabled(false)).toBe(false)
    expect(fail).toHaveBeenCalled()
    expect(markers.getConsent()).toEqual({ enabled: false, rooms: [] })
    vi.stubGlobal('localStorage', storage)
    markers = new RoomReadMarkers(dependencies, () => focused)
    expect(markers.getConsent()).toEqual({ enabled: false, rooms: [] })
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(markers.isEnabledFor(roomJid)).toBe(true)
    markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('resolves the actual captured server marker and verified room-assigned target', async () => {
    const { reflected, actor, author, row } = capturedRoomReading()
    // The captured stanza was delivered to Bob, who sees Alice as a peer.
    account = 'bob@localhost'
    setStorageScopeJid(account)
    room.nickname = 'Bob'
    room.occupants.set('Alice', { ...room.occupants.get('Alice')!, occupantId: actor })
    room.occupants.set('Bob', { ...room.occupants.get('Bob')!, occupantId: author })
    rows = [{ ...row, isOutgoing: true }]
    await markers.receive(roomJid, reflected)
    expect(markers.readers(roomJid, rows[0])).toMatchObject([{ occupantId: actor, nick: 'Alice' }])
    expect(send).not.toHaveBeenCalled()
  })

  it('flushes pending immutable roster updates before rebuilding badges', async () => {
    await markers.receive(roomJid, marker('archive-b'))
    const changed = { ...room, occupants: new Map(room.occupants) }
    const bob = changed.occupants.get('Bob')!
    changed.occupants.delete('Bob'); changed.occupants.set('Robert', { ...bob, nick: 'Robert' })
    dependencies.flushRoomOccupants = () => { room = changed }
    markers.roomChanged(roomJid)
    expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id', nick: 'Robert' }])
  })

  it('accepts a delayed server replay under the actor’s former nick without inheriting a reused nick', async () => {
    await markers.receive(roomJid, marker('archive-a'))
    const bob = room.occupants.get('Bob')!
    room.occupants.delete('Bob'); room.occupants.set('Robert', { ...bob, nick: 'Robert' })
    room.occupants.set('Bob', { ...bob, occupantId: 'new-owner' })
    // The server now reports the extra occupant, so discovery remains reliable.
    iq.mockResolvedValue(disco(features, room.occupants.size))
    markers.observe(xml('presence', { from: `${roomJid}/Robert` }))
    await Promise.resolve()
    const traced = vi.spyOn(markers, 'receive')
    const replay = marker('archive-b')
    replay.children.push(xml('delay', { xmlns: 'urn:xmpp:delay', from: roomJid, stamp: '2026-05-01T10:00:00Z' }))
    expect(markers.observe(replay)).toBe(true)
    await traced.mock.results[0].value
    expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id', nick: 'Robert' }])
  })

  it('runs the real MAM ingress before body filtering, resolving page targets without adding marker rows', async () => {
    const reactionArchiveId = 'reaction-archive-id'
    const collectors = new Map<string, (stanza: Element) => void>()
    dependencies.registerMAMCollector = (id, collector) => { collectors.set(id, collector); return () => { collectors.delete(id) } }
    dependencies.getRoomReadMarkers = () => markers
    iq.mockImplementation(async (request: Element) => {
      if (request.getChild('query', 'http://jabber.org/protocol/disco#info')) return disco()
      const query = request.getChild('query', 'urn:xmpp:mam:2')!
      const deliver = (id: string, inner: Element) => collectors.get(query.attrs.queryid)!(
        xml('message', { from: roomJid }, xml('result', { xmlns: 'urn:xmpp:mam:2', id, queryid: query.attrs.queryid },
          xml('forwarded', { xmlns: 'urn:xmpp:forward:0' },
            xml('delay', { xmlns: 'urn:xmpp:delay', stamp: '2026-05-01T10:00:00Z' }), inner))))
      deliver('archive-b', xml('message', { type: 'groupchat', from: `${roomJid}/Bob`, id: rows[1].id },
        xml('body', {}, rows[1].body), xml('stanza-id', { xmlns: 'urn:xmpp:sid:0', by: roomJid, id: 'archive-b' }),
        xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: 'bob-id' })))
      deliver('marker-archive-id', marker('archive-b'))
      const mixed = marker('archive-b')
      mixed.children.push(xml('reactions', { xmlns: 'urn:xmpp:reactions:0', id: 'archive-b' }, xml('reaction', {}, '👍')))
      deliver(reactionArchiveId, mixed)
      return xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('first', {}, 'archive-b'), xml('last', {}, reactionArchiveId))))
    })
    const pointer = room.readPointer
    const archive = await new MAM(dependencies).queryRoomArchive({ roomJid, before: '' })
    expect(archive.messages).toHaveLength(1)
    expect(archive.messages[0].body).toBe(rows[1].body)
    expect(archive.messages[0].reactions?.['👍']).toContain(rows[1].nick)
    expect(markers.readers(roomJid, archive.messages[0])).toMatchObject([{ occupantId: 'bob-id', nick: 'Bob' }])
    expect(room.readPointer).toBe(pointer)
    expect(stores.room.addMessage).not.toHaveBeenCalled()
    expect(stores.room.markAsRead).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps identity across a nick change and hides departed/self occupants without nick inheritance', async () => {
    await markers.receive(roomJid, marker('archive-b'))
    const bob = room.occupants.get('Bob')!
    room.occupants.delete('Bob'); room.occupants.set('Robert', { ...bob, nick: 'Robert' })
    markers.roomChanged(roomJid)
    expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id', nick: 'Robert' }])
    room.occupants.delete('Robert')
    room.occupants.set('Bob', { ...bob, occupantId: 'new-owner' })
    markers.roomChanged(roomJid)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
    await markers.receive(roomJid, marker('archive-b', 'alice-id', 'Alice'))
    expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
  })

  it('excludes this account across device nicknames using its verified occupant identity', async () => {
    // Source: the request to ignore our own marker on every device. The room's
    // occupant ID is account-wide; a device nickname must not turn self into a peer.
    room.occupants.set('Alice phone', { ...room.occupants.get('Alice')!, nick: 'Alice phone' })
    iq.mockResolvedValue(disco(features, room.occupants.size))
    await markers.receive(roomJid, marker('archive-b', 'alice-id', 'Alice phone'))
    await markers.receive(roomJid, marker('archive-b'))
    expect(markers.readers(roomJid, rows[1])).toEqual([{ occupantId: 'bob-id', nick: 'Bob', avatar: undefined }])
  })

  it('reuses negative discovery and coalesces concurrent markers within the same roster epoch', async () => {
    iq.mockResolvedValue(disco([...features, 'muc_public']))
    await Promise.all([markers.receive(roomJid, marker('archive-a')), markers.receive(roomJid, marker('archive-b'))])
    await markers.receive(roomJid, marker('archive-b'))
    expect(iq).toHaveBeenCalledTimes(1)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
    markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
    iq.mockResolvedValue(disco())
    await markers.receive(roomJid, marker('archive-b'))
    expect(iq).toHaveBeenCalledTimes(2)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(1)
  })

  it('retains the last proven display during roster revalidation but cannot send from that stale proof', async () => {
    await markers.receive(roomJid, marker('archive-a'))
    const held = markers.readers(roomJid, rows[0])
    let answer!: (value: Element) => void
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    iq.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; started() }))
    markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
    markers.roomChanged(roomJid)
    expect(markers.eligible(roomJid)).toBe(false)
    expect(markers.showsBadges(roomJid)).toBe(true)
    expect(markers.readers(roomJid, rows[0])).toBe(held)
    const resolved = markers.receive(roomJid, marker('archive-b'))
    await ready
    answer(disco())
    await resolved
    expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
    expect(markers.readers(roomJid, rows[1])).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
  })

  // Intent: a reader line hidden by a rename returns without waiting for another
  // roster change. Leaving and returning to the window ends the viewing session,
  // whose late room-information replies are rightly ignored.
  it('checks the room again when a focus change drops its pending check after a rename', async () => {
    vi.useFakeTimers()
    await markers.receive(roomJid, marker('archive-a'))
    expect(markers.readers(roomJid, rows[0])).toMatchObject([{ occupantId: 'bob-id', nick: 'Bob' }])
    const settled = iq.mock.calls.length
    await markers.suspendViewing()
    await vi.advanceTimersByTimeAsync(0)
    // With no check under way, a focus change asks the room nothing.
    expect(iq).toHaveBeenCalledTimes(settled)
    const held: ((reply: Element) => void)[] = []
    iq.mockImplementation(() => new Promise(resolve => { held.push(resolve) }))
    const occupant = (item: Record<string, string>, ...codes: string[]) => [
      xml('x', { xmlns: 'http://jabber.org/protocol/muc#user' },
        xml('item', { affiliation: 'member', role: 'participant', ...item }), ...codes.map(code => xml('status', { code }))),
      xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: 'bob-id' })]
    const bob = room.occupants.get('Bob')!
    markers.observe(xml('presence', { from: `${roomJid}/Bob`, type: 'unavailable' }, ...occupant({ nick: 'Robert' }, '303')))
    room.occupants.delete('Bob')
    await vi.advanceTimersByTimeAsync(0)
    markers.observe(xml('presence', { from: `${roomJid}/Robert` }, ...occupant({})))
    room.occupants.set('Robert', { ...bob, nick: 'Robert' })
    await vi.advanceTimersByTimeAsync(0)
    expect(held).not.toHaveLength(0)
    expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
    const outdated = held.splice(0)
    await markers.refreshForegroundConsent()
    for (const answer of outdated) answer(disco())
    await vi.advanceTimersByTimeAsync(0)
    expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
    expect(held).toHaveLength(1)
    held[0](disco())
    await vi.advanceTimersByTimeAsync(0)
    expect(markers.readers(roomJid, rows[0])).toMatchObject([{ occupantId: 'bob-id', nick: 'Robert' }])
    expect(send).not.toHaveBeenCalled()
  })

  it('asks the room once when two viewing resets in one turn interrupt its check', async () => {
    vi.useFakeTimers()
    await markers.receive(roomJid, marker('archive-a'))
    const held: ((reply: Element) => void)[] = []
    iq.mockImplementation(() => new Promise(resolve => { held.push(resolve) }))
    markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
    await vi.advanceTimersByTimeAsync(0)
    expect(held).toHaveLength(1)
    void markers.suspendViewing(); void markers.suspendViewing()
    await vi.advanceTimersByTimeAsync(0)
    expect(held).toHaveLength(2)
    held[1](disco())
    await vi.advanceTimersByTimeAsync(0)
    expect(markers.eligible(roomJid)).toBe(true)
  })

  // The window's state before the work starts, then the focus change that interrupts it.
  const focusChanges = [
    ['regains', (m: RoomReadMarkers) => m.suspendViewing(), (m: RoomReadMarkers) => m.refreshForegroundConsent()],
    ['loses', (m: RoomReadMarkers) => m.refreshForegroundConsent(), (m: RoomReadMarkers) => m.suspendViewing()],
  ] as const

  // Intent: a read marker received while the window is away is kept and shown when a
  // focus change interrupts its room check, as it is without the focus change.
  describe('received marker whose room check a focus change interrupts', () => {
    let held: ((reply: Element) => void)[]
    beforeEach(() => {
      vi.useFakeTimers()
      held = []
    })
    const holdRoomChecks = () => iq.mockImplementation(() => new Promise(resolve => { held.push(resolve) }))

    it.each(focusChanges)('shows the position once the window %s focus', async (_change, before, interrupt) => {
      await before(markers)
      holdRoomChecks()
      const received = markers.receive(roomJid, marker('archive-b'))
      await vi.advanceTimersByTimeAsync(0)
      expect(held).toHaveLength(1)
      await interrupt(markers)
      held[0](disco())
      await vi.advanceTimersByTimeAsync(0)
      expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
      expect(held).toHaveLength(2)
      held[1](disco())
      await received
      expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id', nick: 'Bob' }])
      expect(send).not.toHaveBeenCalled()
    })

    it('advances a shown reader through the one room check the focus change restarts', async () => {
      await markers.receive(roomJid, marker('archive-a'))
      await markers.refreshForegroundConsent()
      const asked = iq.mock.calls.length
      holdRoomChecks()
      const received = markers.receive(roomJid, marker('archive-b'))
      await vi.advanceTimersByTimeAsync(0)
      await markers.suspendViewing()
      for (const answer of held.splice(0, 1)) answer(disco())
      await vi.advanceTimersByTimeAsync(0)
      expect(held).toHaveLength(1)
      held[0](disco())
      await received
      expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
      expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id' }])
      expect(iq).toHaveBeenCalledTimes(asked + 2)
    })

    it('drops the position when a reconnect interrupts its room check', async () => {
      holdRoomChecks()
      const received = markers.receive(roomJid, marker('archive-b'))
      await vi.advanceTimersByTimeAsync(0)
      await markers.invalidateSession()
      held[0](disco())
      await vi.advanceTimersByTimeAsync(0)
      expect(held).toHaveLength(1)
      await received
      expect(markers.readers(roomJid, rows[1])).toHaveLength(0)
    })
  })

  // Intent: a received marker that would move a reader line already shown is kept when a
  // focus change lands during the archive order walk it needs, as without the focus change.
  // A reconnect still ends the walk (docs/ROOM_READ_MARKERS.md: reconnect invalidates
  // outdated operations).
  describe('received marker whose order walk a focus change interrupts', () => {
    it.each(focusChanges)('advances the shown reader with one walk once the window %s focus', async (_change, before, interrupt) => {
      let interrupted: Promise<void> | undefined
      unprovenOrder(() => { interrupted = interrupt(markers) })
      await markers.receive(roomJid, marker('archive-a'))
      await before(markers)
      await markers.receive(roomJid, marker('archive-b'))
      await interrupted
      expect(markers.readers(roomJid, rows[0])).toHaveLength(0)
      expect(markers.readers(roomJid, rows[1])).toMatchObject([{ occupantId: 'bob-id', nick: 'Bob' }])
      expect(probes).toBe(1)
      expect(send).not.toHaveBeenCalled()
    })

    it('stops reading archive pages when a reconnect interrupts the walk', async () => {
      let reconnected: Promise<void> | undefined
      unprovenOrder(() => { reconnected = markers.invalidateSession() }, [['archive-unloaded'], [rows[1].stanzaId!]])
      await markers.receive(roomJid, marker('archive-a'))
      await markers.receive(roomJid, marker('archive-b'))
      await reconnected
      expect(probes).toBe(1)
    })
  })

  it.each([['steady', 0], ['moved back an hour', -3_600_000], ['moved forward an hour', 3_600_000]] as const)('keeps a failed room check\'s retry delay and step across a focus change with the wall clock %s', async (_clock, jump) => {
    vi.useFakeTimers()
    await markers.receive(roomJid, marker('archive-a'))
    iq.mockRejectedValue(new Error('Room information unavailable'))
    markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
    await vi.advanceTimersByTimeAsync(0)
    const failed = iq.mock.calls.length
    await vi.advanceTimersByTimeAsync(1_000)
    vi.setSystemTime(Date.now() + jump)
    await markers.refreshForegroundConsent()
    await vi.advanceTimersByTimeAsync(ROOM_MARKER_DISCOVERY_RETRY_DELAYS[0] - 1_001)
    expect(iq).toHaveBeenCalledTimes(failed)
    await vi.advanceTimersByTimeAsync(1)
    expect(iq).toHaveBeenCalledTimes(failed + 1)
    // That retry failed as well, so the next one waits the second delay.
    await vi.advanceTimersByTimeAsync(ROOM_MARKER_DISCOVERY_RETRY_DELAYS[1] - 1)
    expect(iq).toHaveBeenCalledTimes(failed + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(iq).toHaveBeenCalledTimes(failed + 2)
  })

  it('waits for the room arrival queue before resolving a delayed burst target', async () => {
    const target = rows[1]
    rows = []
    let arrived!: (value: boolean) => void
    let started!: () => void
    const waiting = new Promise<void>(resolve => { started = resolve })
    const arrivals = new Promise<boolean>(resolve => { arrived = resolve })
    stores.room.waitForMessageArrivals = vi.fn<(roomJid: string) => Promise<boolean> | undefined>(() => { started(); return arrivals })
    const pending = markers.receive(roomJid, marker(target.stanzaId!), [], true)
    await Promise.race([waiting, pending])
    expect(stores.room.waitForMessageArrivals).toHaveBeenCalledWith(roomJid)
    expect(stores.room.getMessageByArchiveId).not.toHaveBeenCalled()
    rows = [target]
    arrived(true)
    await pending
    expect(stores.room.waitForMessageArrivals).toHaveBeenCalledWith(roomJid)
    expect(markers.readers(roomJid, target)).toHaveLength(1)
  })

  it('remembers an unsuccessful archive-order pair instead of walking it again on each view', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    markers = new RoomReadMarkers(dependencies, () => focused)
    dependencies.registerMAMCollector = () => () => {}
    iq.mockImplementation(async request => request.getChild('query', 'http://jabber.org/protocol/disco#info') ? disco()
      : xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' })))
    await markers.viewed(roomJid, rows[0])
    const queries = iq.mock.calls.length
    await markers.viewed(roomJid, rows[0])
    expect(iq).toHaveBeenCalledTimes(queries)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('resumes sharing when the existing archive lookup positively identifies a purged send anchor', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    markers = new RoomReadMarkers(dependencies, () => focused)
    dependencies.lookUpRoomArchiveAnchor = vi.fn(async () => ({ kind: 'absent' as const }))
    await markers.viewed(roomJid, rows[1])
    expect(dependencies.lookUpRoomArchiveAnchor).toHaveBeenCalledWith(roomJid, rows[0].stanzaId)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0].getChild('displayed', 'urn:xmpp:chat-markers:0')?.attrs.id).toBe(rows[1].stanzaId)
  })

  it('continues a capped archive walk from its last proven cursor on the next view', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    markers = new RoomReadMarkers(dependencies, () => focused)
    const collectors = new Map<string, (stanza: Element) => void>()
    dependencies.registerMAMCollector = (id, collector) => { collectors.set(id, collector); return () => { collectors.delete(id) } }
    let page = 0
    const cursors: string[] = []
    iq.mockImplementation(async request => {
      if (request.getChild('query', 'http://jabber.org/protocol/disco#info')) return disco()
      const query = request.getChild('query', 'urn:xmpp:mam:2')!
      cursors.push(query.getChild('set', 'http://jabber.org/protocol/rsm')!.getChildText('after')!)
      const id = ++page > ROOM_MARKER_ORDER_PAGE_LIMIT ? rows[1].stanzaId! : `intermediate-${page}`
      collectors.get(query.attrs.queryid)!(xml('message', { from: roomJid }, xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: query.attrs.queryid, id },
        xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, xml('message', { type: 'groupchat', from: `${roomJid}/Bob` })))))
      return xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: page > ROOM_MARKER_ORDER_PAGE_LIMIT ? 'true' : 'false' },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('last', {}, id))))
    })
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
    expect(page).toBe(ROOM_MARKER_ORDER_PAGE_LIMIT)
    await markers.viewed(roomJid, rows[1])
    expect(cursors.at(-1)).toBe(`intermediate-${ROOM_MARKER_ORDER_PAGE_LIMIT}`)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('allows a fresh connection to replace a stalled send from an old session without order evidence', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    let answer!: (value: Element) => void
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    iq.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; started() }))
    const old = markers.viewed(roomJid, rows[1])
    await ready
    const connection = {} as ReturnType<ModuleDependencies['getXmpp']>
    dependencies.getXmpp = () => connection
    await markers.viewed(roomJid, rows[0])
    answer(disco())
    await old
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].getChild('displayed', 'urn:xmpp:chat-markers:0')?.attrs.id).toBe(rows[0].stanzaId)
  })

  it('honors a different tab’s durable opt-out before its storage event arrives and notifies subscribed controls', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const notify = vi.fn()
    const unsubscribe = markers.subscribe(notify)
    const otherTab = new RoomReadMarkers(dependencies, () => focused)
    await otherTab.setRoomEnabled(roomJid, false)
    await markers.viewed(roomJid, rows[1])
    expect(send).not.toHaveBeenCalled()
    expect(markers.getConsent().enabled).toBe(false)
    const key = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).find(key => key?.includes('consent'))!
    window.dispatchEvent(new StorageEvent('storage', { key }))
    expect(notify).toHaveBeenCalledTimes(1)
    unsubscribe()
  })


  it('revokes an in-flight send from another tab before discovery finishes', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    let answer!: (reply: ReturnType<typeof disco>) => void
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    iq.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; started() }))
    const pending = markers.viewed(roomJid, rows[1])
    await ready
    const otherTab = new RoomReadMarkers(dependencies, () => focused)
    try {
      await otherTab.setRoomEnabled(roomJid, false)
      answer(disco())
      await pending
      expect(send).not.toHaveBeenCalled()
      expect(markers.isEnabledFor(roomJid)).toBe(false)
    } finally { otherTab.cancelPending() }
  })

  it('stops local publication immediately while opt-out waits behind another tab’s transaction', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const held = await holdConsentStorage()
    const queued = held.next()
    const optOut = markers.setRoomEnabled(roomJid, false)
    try {
      await queued
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      await markers.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
    } finally { await held.release(); await optOut }
    expect(markers.isEnabledFor(roomJid)).toBe(false)
  })

  it.each(['connection', 'encryption manager', 'module teardown'] as const)(
    'keeps an initiating account’s queued Off through %s changes', async change => {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      const held = await holdConsentStorage()
      const queued = held.next()
      const optOut = markers.setRoomEnabled(roomJid, false)
      try {
        await queued
        if (change === 'connection') {
          dependencies.getXmpp = () => ({}) as ReturnType<ModuleDependencies['getXmpp']>
          dependencies.getCurrentJid = () => `${account}/reconnected`
        } else if (change === 'encryption manager') {
          dependencies.getE2EEManager = () => ({}) as ReturnType<NonNullable<ModuleDependencies['getE2EEManager']>>
        } else markers.cancelPending()
        expect(markers.isEnabledFor(roomJid)).toBe(false)
      } finally { await held.release() }
      const saved = await optOut
      expect(JSON.parse(localStorage.getItem(consentKey)!).rooms).toEqual([])
      expect(saved).toBe(true)
      expect(markers.getConsent().rooms).toEqual([])
      await markers.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
    })

  it('requires a fresh focused observation after conversion instead of holding an old view across it', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    localStorage.removeItem(migrationKey)
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const held = await holdConsentStorage()
    const queued = held.next()
    const conversion = markers.reload()
    await queued
    focused = false
    const oldView = markers.viewed(roomJid, rows[1])
    focused = true
    const connection = {} as ReturnType<ModuleDependencies['getXmpp']>
    dependencies.getXmpp = () => connection
    try { await held.release(); await conversion; await oldView } finally { focused = true }
    expect(markers.isEnabledFor(roomJid)).toBe(true)
    expect(send).not.toHaveBeenCalled()
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('orders an earlier queued edit in another runtime before clearing (all accounts: %s)', async allAccounts => {
    await markers.setRoomEnabled(roomJid, false)
    // A separately loaded module has the tab-local clear revision of another tab.
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const held = await holdConsentStorage()
    const editQueued = held.next()
    const optIn = markers.setRoomEnabled(roomJid, true)
    await editQueued
    const clearQueued = held.next()
    const cleared = clearOtherRuntime(jid, allAccounts)
    try {
      expect(await Promise.race([clearQueued.then(() => 'queued'), cleared.then(() => 'finished')])).toBe('queued')
    } finally { await held.release() }
    await optIn
    await cleared
    expect(markers.isEnabledFor(roomJid)).toBe(false)
    for (const kind of ['consent', 'migration', 'watermarks']) {
      expect(localStorage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, kind])}`)).toBeNull()
    }
  })

  it.each([false, true])('finishes a concurrent consent write before clearing in another runtime (all accounts: %s)', async allAccounts => {
    await markers.setRoomEnabled(roomJid, false)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const storage = localStorage
    let armed = true
    let cleared: Promise<boolean> | undefined
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (key: string, value: string) => {
        if (key === consentKey && armed) {
          armed = false
          cleared = clearOtherRuntime(jid, allAccounts)
        }
        target.setItem(key, value)
      } : Reflect.get(target, key, target) }))
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(cleared).toBeDefined()
    expect(await cleared).toBe(true)
    for (const kind of ['consent', 'migration', 'watermarks']) {
      expect(localStorage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, kind])}`)).toBeNull()
    }
    expect(markers.isEnabledFor(roomJid)).toBe(false)
  })

  it.each([false, true])('rejects an earlier edit still opening its database after another runtime clears (all accounts: %s)', async allAccounts => {
    await markers.setRoomEnabled(roomJid, false)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const opening = pauseNextConsentOpen()
    const optIn = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    try { expect(await clearOtherRuntime(jid, allAccounts)).toBe(true) } finally { opening.release() }
    const saved = await optIn
    for (const kind of ['consent', 'migration', 'watermarks']) {
      expect(localStorage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, kind])}`)).toBeNull()
    }
    expect(saved).toBe(false)
    expect(markers.isEnabledFor(roomJid)).toBe(false)
  })

  it.each(['room', 'all'] as const)('preserves an unrelated account’s requested %s Off through a scoped clear', async mode => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const opening = pauseNextConsentOpen()
    const off = mode === 'room' ? markers.setRoomEnabled(roomJid, false) : markers.setEnabled(false)
    await opening.ready
    try { expect(await clearOtherRuntime('other@localhost')).toBe(true) } finally { opening.release() }
    const saved = await off
    expect(JSON.parse(localStorage.getItem(consentKey)!).rooms).toEqual([])
    expect(saved).toBe(true)
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try { expect(fresh.isEnabledFor(roomJid)).toBe(false) } finally { fresh.cancelPending() }
  })

  it.each(['room', 'all', 'other room'] as const)('does not let a paused On override a later %s edit', async mode => {
    const kept = 'kept@conference.localhost'
    const other = 'other@conference.localhost'
    expect(await markers.setRoomEnabled(kept, true)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, false)).toBe(true)
    const opening = pauseNextConsentOpen()
    const delayed = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    try {
      const target = mode === 'other room' ? other : roomJid
      if (mode !== 'all') expect(await next.setRoomEnabled(target, true)).toBe(true)
      expect(mode === 'all' ? await next.setEnabled(false) : await next.setRoomEnabled(target, false)).toBe(true)
    } finally { opening.release(); next.cancelPending() }
    const saved = await delayed
    const expected = mode === 'all' ? [] : mode === 'room' ? [kept] : [kept, roomJid]
    expect(markers.getConsent().rooms).toEqual(expected)
    expect(saved).toBe(mode === 'other room')
  })

  it.each(([['ordinary', 0, 'room'], ['ordinary', 0, 'other room'], ['fallback', 0, 'room'], ['fallback', 0, 'other room'], ['ordinary', 2, 'room'], ['ordinary', 2, 'other room'], ['fallback', 2, 'room'], ['fallback', 2, 'other room']] as const).flatMap(entry => ['unversioned', 'converted'].map(start => [...entry, start] as const)))('retains newer Off ordering after a legacy overwrite (%s fence, version %s, %s, %s start)', async (fence, version, target, start) => {
    if (fence === 'fallback') {
      localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
      const storage = localStorage
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Quota exhausted', 'QuotaExceededError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    if (start === 'converted') expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    const opening = pauseNextConsentOpen()
    const delayed = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const edited = target === 'room' ? roomJid : replayFixture.room
    try {
      expect(await next.setRoomEnabled(edited, true)).toBe(true)
      expect(await next.setRoomEnabled(edited, false)).toBe(true)
      localStorage.setItem(consentKey, JSON.stringify(version === 2 ? { version: 2, rooms: [roomJid] } : { enabled: false, rooms: [] }))
    } finally { opening.release(); next.cancelPending() }
    expect(await delayed).toBe(target === 'other room')
    await markers.reload()
    expect(markers.isEnabledFor(roomJid)).toBe(target === 'other room')
    if (target === 'other room') expect(markers.isEnabledFor(edited)).toBe(false)
  })

  it.each(['room', 'all'] as const)('keeps a failed %s Off durable when history replacement is refused', async mode => {
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const opening = pauseNextConsentOpen()
    const delayed = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    try {
      await next.reload()
      expect(next.isEnabledFor(roomJid)).toBe(true)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => {
          if (name === migrationKey && value.startsWith('{')) throw new DOMException('History write denied', 'SecurityError')
          base.setItem(name, value)
        } : Reflect.get(base, key, base) }))
      expect(mode === 'room' ? await next.setRoomEnabled(roomJid, false) : await next.setEnabled(false)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); next.cancelPending() }
    expect(await delayed).toBe(false)
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      await fresh.reload()
      expect(fresh.isEnabledFor(roomJid)).toBe(false)
      expect(await fresh.setRoomEnabled(roomJid, true)).toBe(true)
    } finally { fresh.cancelPending() }
  })

  it.each([false, true])('retries full sealing after history compaction frees quota for an unlisted account (first turn refused: %s)', async direct => {
    // Approved full erasure: recovery must recognize exactly its own compaction, not admit an unlisted earlier On.
    const other = 'other@localhost'
    const next = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => other + '/browser' }, () => focused)
    try { expect(await next.setRoomEnabled(roomJid, true)).toBe(true) } finally { next.cancelPending() }
    const otherConsent = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([other, 'consent'])}`
    const otherFence = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([other, 'migration'])}`
    localStorage.removeItem(otherConsent)
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === otherFence || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(other)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const usage = () => Array.from({ length: storage.length }, (_, i) => storage.key(i)!).reduce((size, key) => size + key.length + storage.getItem(key)!.length, 0)
    const limit = usage()
    const opening = pauseNextConsentOpen()
    const delayed = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        const old = base.getItem(name)
        if (usage() + value.length - (old?.length ?? 0) + (old === null ? name.length : 0) > limit) throw new DOMException('Quota exhausted', 'QuotaExceededError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    if (direct) vi.spyOn(idbConnection, 'openIndexedDB').mockRejectedValueOnce(new DOMException('First turn refused', 'SecurityError'))
    let cleared: boolean
    try { cleared = await clearRoomReadMarkersLocalData(null, true) }
    finally { vi.stubGlobal('localStorage', storage); opening.release() }
    const saved = await delayed
    markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    await markers.viewed(roomJid, rows[1])
    expect(send).not.toHaveBeenCalled()
    expect(saved).toBe(false)
    expect(cleared).toBe(!direct)
    expect(storage.getItem(otherFence)).toBeNull()
  })

  it('retains converted independent identity through partial conversion and legacy overwrites', async () => {
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    const opening = pauseNextConsentOpen()
    const delayed = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    try {
      expect(await next.setRoomEnabled(replayFixture.room, false)).toBe(true)
      localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Quota exhausted', 'QuotaExceededError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [replayFixture.room] }))
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); next.cancelPending() }
    expect(await delayed).toBe(true)
    expect(markers.isEnabledFor(roomJid)).toBe(true)
    expect(markers.isEnabledFor(replayFixture.room)).toBe(false)
  })

  it('retains newer room Off through partial unrelated conversion and legacy overwrites', async () => {
    const opening = pauseNextConsentOpen()
    const delayed = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    try {
      expect(await next.setRoomEnabled(roomJid, true)).toBe(true)
      expect(await next.setRoomEnabled(roomJid, false)).toBe(true)
      localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Quota exhausted', 'QuotaExceededError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); next.cancelPending() }
    expect(await delayed).toBe(false)
    expect(markers.isEnabledFor(roomJid)).toBe(false)
  })

  it.each((['On', 'room Off', 'all Off'] as const).flatMap(mode =>
    [false, true].flatMap(allAccounts => ['cleared', 'fresh choice'].map(after => [mode, allAccounts, after] as const))))('keeps a failed opening from changing later clearing (%s, full: %s, %s)', async (mode, allAccounts, after) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const opening = pauseNextConsentOpen(true)
    const pending = mode === 'all Off' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, mode === 'On')
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    let expected: Array<string | null>
    const keys = ['consent', 'migration', 'watermarks'].map(kind => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, kind])}`)
    try {
      expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(true)
      if (after === 'fresh choice') expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      expected = keys.map(key => localStorage.getItem(key))
    } finally { opening.release(); next.cancelPending() }
    expect(await pending).toBe(false)
    expect(keys.map(key => localStorage.getItem(key))).toEqual(expected)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(observer.isEnabledFor(replayFixture.room)).toBe(after === 'fresh choice') }
    finally { observer.cancelPending() }
  })

  it.each(['On', 'room Off', 'all Off'] as const)('keeps a failed opening from deleting an independent edit (%s)', async mode => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const opening = pauseNextConsentOpen(true)
    const pending = mode === 'all Off' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, mode === 'On')
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    let expected: string | null
    try {
      expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      expected = localStorage.getItem(consentKey)
    } finally { opening.release(); next.cancelPending() }
    expect(await pending).toBe(false)
    if (mode === 'On') expect(localStorage.getItem(consentKey)).toBe(expected)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(observer.isEnabledFor(replayFixture.room)).toBe(true); expect(observer.isEnabledFor(roomJid)).toBe(mode === 'On') }
    finally { observer.cancelPending() }
  })

  it.each(['On', 'room Off', 'all Off'] as const)('recovers only the requested revocation after a pre-write abort (%s)', async mode => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const expected = [localStorage.getItem(consentKey), localStorage.getItem(migrationKey)]
    const open = idbConnection.openIndexedDB
    vi.spyOn(idbConnection, 'openIndexedDB').mockImplementationOnce(async (...args) => {
      const db = await open(...args)
      const transaction = db.transaction.bind(db)
      vi.spyOn(db, 'transaction').mockImplementation((...options) => {
        const turn = transaction(...options)
        turn.abort()
        return turn
      })
      return db
    })
    expect(mode === 'all Off' ? await markers.setEnabled(false) : await markers.setRoomEnabled(roomJid, mode === 'On')).toBe(false)
    if (mode === 'On') expect([localStorage.getItem(consentKey), localStorage.getItem(migrationKey)]).toEqual(expected)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(observer.isEnabledFor(roomJid)).toBe(mode === 'On') }
    finally { observer.cancelPending() }
  })

  it.each(['On', 'room Off', 'all Off'] as const)('keeps an unowned transaction read failure from deleting newer state (%s)', async mode => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const opening = pauseNextConsentOpen()
    const pending = mode === 'all Off' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, mode === 'On')
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    let expected: string | null
    try {
      expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      expected = storage.getItem(consentKey)
      let deny = true
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
        ? (name: string) => {
          if (deny && name === consentKey) { deny = false; throw new DOMException('Storage unavailable', 'SecurityError') }
          return base.getItem(name)
        } : Reflect.get(base, key, base) }))
      opening.release()
      expect(await pending).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); next.cancelPending() }
    if (mode === 'On') expect(storage.getItem(consentKey)).toBe(expected)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(observer.isEnabledFor(replayFixture.room)).toBe(true); expect(observer.isEnabledFor(roomJid)).toBe(mode === 'On') }
    finally { observer.cancelPending() }
  })

  it.each(['On', 'room Off', 'all Off'] as const)('keeps unchanged opening-failure recovery protective (%s)', async mode => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const opening = pauseNextConsentOpen(true)
    const pending = mode === 'all Off' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, mode === 'On')
    await opening.ready
    opening.release()
    expect(await pending).toBe(false)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { await observer.reload(); expect(observer.isEnabledFor(roomJid)).toBe(false) }
    finally { observer.cancelPending() }
  })

  it.each((['room', 'all'] as const).flatMap(mode => ['independent edit', 'unrelated clear'].map(during => [mode, during] as const)))('keeps failed %s Off selective after an %s and blocks the outgoing marker', async (mode, during) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const opening = pauseNextConsentOpen(true)
    const pending = mode === 'all' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, false)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      if (during === 'unrelated clear') expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(true)
    } finally { opening.release(); next.cancelPending() }
    expect(await pending).toBe(false)
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
    expect(markers.isEnabledFor(roomJid)).toBe(false)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(observer.isEnabledFor(roomJid)).toBe(false); expect(observer.isEnabledFor(replayFixture.room)).toBe(true) }
    finally { observer.cancelPending() }
  })

  it('keeps a failed room Off locally suppressed when independent choices prevent cleanup and all revocation writes are denied', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const opening = pauseNextConsentOpen(true)
    const pending = markers.setRoomEnabled(roomJid, false)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    try {
      expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey || name === migrationKey) throw new DOMException('Storage denied', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      opening.release()
      expect(await pending).toBe(false)
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
      vi.stubGlobal('localStorage', storage)
      expect(await next.setRoomEnabled(roomJid, false)).toBe(true)
      expect(await next.setRoomEnabled(roomJid, true)).toBe(true)
      expect(markers.isEnabledFor(roomJid)).toBe(true)
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); next.cancelPending() }
  })

  it.each(['room', 'all'] as const)('keeps newer independent choices when %s Off requires a compact fallback', async mode => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const opening = pauseNextConsentOpen()
    const pending = mode === 'all' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, false)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    try {
      expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === migrationKey && value.startsWith('{')) throw new DOMException('Quota exhausted', 'QuotaExceededError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      opening.release()
      expect(await pending).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); next.cancelPending() }
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(observer.isEnabledFor(roomJid)).toBe(false); expect(observer.isEnabledFor(replayFixture.room)).toBe(true) }
    finally { observer.cancelPending() }
  })

  it.each((['room', 'all'] as const).flatMap(mode => [false, true].flatMap(allAccounts =>
    ['legacy', 'converted'].flatMap(start => ['legacy overwrite', 'fresh choice'].map(after => [mode, allAccounts, start, after] as const)))))('does not let delayed %s Off touch a cleared account (full: %s, %s, %s)', async (mode, allAccounts, start, after) => {
    if (start === 'converted') expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    else localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const opening = pauseNextConsentOpen()
    const pending = mode === 'all' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, false)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    let expected: Array<string | null>
    const keys = ['consent', 'migration', 'watermarks'].map(kind => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, kind])}`)
    try {
      expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(true)
      if (after === 'legacy overwrite') localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
      else expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      expected = keys.map(key => localStorage.getItem(key))
    } finally { opening.release(); next.cancelPending() }
    expect(await pending).toBe(true)
    expect(keys.map(key => localStorage.getItem(key))).toEqual(expected)
  })

  it.each([false, true])('keeps both independent Off requests through compact recovery (second opening fails: %s)', async fail => {
    const first = capturedRoomReading(replayFixture)
    const second = capturedRoomReading({ ...replayFixture, message: replayFixture.newest })
    const bRows = [first.row, second.row]
    const b = createMockRoom(replayFixture.room, { nickname: 'Alice', joined: true, isJoining: false, isPrivate: true,
      occupants: new Map([
        ['Alice', { nick: 'Alice', occupantId: first.actor, role: 'participant', affiliation: 'member' }],
        ['Bob', { nick: 'Bob', occupantId: first.author, role: 'participant', affiliation: 'member' }],
      ]) })
    b.readPointer = makeReadPointer(second.row, 'room')
    stores.room.getRoom.mockImplementation(id => id === roomJid ? room : id === b.jid ? b : undefined)
    stores.room.getAllRoomMessages.mockImplementation(() => [{ jid: roomJid, messages: rows }, { jid: b.jid, messages: bRows }])
    stores.room.getMessageByArchiveId.mockImplementation(async (_room, id) => [...rows, ...bRows].find(row => row.stanzaId === id) ?? null)
    iq.mockImplementation(async request => request.attrs.to === b.jid ? parse(replayFixture.disco) : disco())
    markers.recordArchiveOrder(b.jid, bRows.map(row => row.stanzaId!))
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await markers.setRoomEnabled(b.jid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    await markers.viewed(b.jid, first.row)
    expect(send).toHaveBeenCalledTimes(2)
    const next = new RoomReadMarkers(dependencies, () => focused)
    next.recordArchiveOrder(b.jid, bRows.map(row => row.stanzaId!))
    const opening = pauseNextConsentOpen(fail)
    const pending = next.setRoomEnabled(b.jid, false)
    await opening.ready
    const storage = localStorage
    try {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === migrationKey && value.startsWith('{')) throw new DOMException('History write denied', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      expect(await markers.setRoomEnabled(roomJid, false)).toBe(false)
      await next.viewed(b.jid, second.row)
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); opening.release() }
    try {
      expect(await pending).toBe(!fail)
      await markers.viewed(roomJid, rows[1])
      await next.viewed(b.jid, second.row)
      expect(send).toHaveBeenCalledTimes(2)
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      expect(next.isEnabledFor(b.jid)).toBe(false)
      const observer = new RoomReadMarkers(dependencies, () => focused)
      try { expect(observer.isEnabledFor(roomJid)).toBe(false); expect(observer.isEnabledFor(b.jid)).toBe(false) }
      finally { observer.cancelPending() }
    } finally { next.cancelPending() }
  })

  it.each((['normal', 'compact'] as const).flatMap(kind => ['current', 'legacy'].map(start => [kind, start] as const)))('preserves independent consent when the %s fence succeeds but its consent write is refused (%s)', async (kind, start) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    if (start === 'legacy') {
      localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] }))
      localStorage.removeItem(migrationKey)
    }
    const storage = localStorage
    const original = storage.getItem(consentKey)
    try {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => {
          if (name === consentKey || (name === migrationKey && (kind === 'compact' ? value.startsWith('{') : value.startsWith('~')))) throw new DOMException('Write denied', 'SecurityError')
          base.setItem(name, value)
        } : Reflect.get(base, key, base) }))
      expect(await markers.setRoomEnabled(roomJid, false)).toBe(false)
      expect(storage.getItem(consentKey)).toBe(original)
      const observer = new RoomReadMarkers(dependencies, () => focused)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      try {
        await observer.reload()
        expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
        expect(observer.isEnabledFor(roomJid)).toBe(false)
        await observer.viewed(roomJid, rows[1])
        expect(send).toHaveBeenCalledTimes(1)
      } finally { observer.cancelPending() }
    } finally { vi.stubGlobal('localStorage', storage) }
  })

  it.each(['clear', 'selective recovery'] as const)('retires all-Off suppression after %s and preserves newer consent on the next initiating edit', async kind => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const opening = pauseNextConsentOpen(kind === 'selective recovery')
    const pending = markers.setEnabled(false)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    try {
      if (kind === 'clear') expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
      expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
    } finally { opening.release(); next.cancelPending() }
    expect(await pending).toBe(kind === 'clear')
    expect(markers.getConsent().rooms).toEqual([replayFixture.room])
    expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(markers.getConsent().rooms).toEqual([replayFixture.room, roomJid])
  })

  it('merges stored independent choices rather than local failure suppression on a subsequent edit', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const backend = globalThis.indexedDB
    vi.stubGlobal('indexedDB', undefined)
    try { expect(await markers.setRoomEnabled(roomJid, true)).toBe(false) }
    finally { vi.stubGlobal('indexedDB', backend) }
    const next = new RoomReadMarkers(dependencies, () => focused)
    try { expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true) }
    finally { next.cancelPending() }
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(markers.getConsent().rooms).toEqual([replayFixture.room, roomJid])
  })

  it.each([false, true].flatMap(all => ['absent', 'legacy replacement'].map(input => [all, input] as const)))('invalidates held On when partial clearing removes confirmed preferences (all accounts: %s, %s)', async (allAccounts, input) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    expect(await markers.setRoomEnabled(roomJid, false)).toBe(true)
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const storage = localStorage
    try {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === migrationKey || name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Barrier denied', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(false)
      expect(storage.getItem(consentKey)).toBeNull()
      if (input === 'legacy replacement') storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    } finally { vi.stubGlobal('localStorage', storage); opening.release() }
    expect(await pending).toBe(false)
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      await fresh.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(fresh.isEnabledFor(roomJid)).toBe(false)
      if (input === 'absent') expect(storage.getItem(consentKey)).toBeNull()
      else await fresh.reload()
    } finally { fresh.cancelPending() }
  })

  it.each([[false, false], [false, true], [true, false], [true, true]])('invalidates held self-marker ownership after a partial clear (all accounts: %s, archived: %s)', async (allAccounts, archived) => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, captured.row)
    expect(send).toHaveBeenCalledTimes(1)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async () => { started(); await held; return captured.row })
    const receiver = new RoomReadMarkers(dependencies, () => focused)
    receiver.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
    try {
      const incoming = receiver.receive(roomJid, captured.reflected, [], archived)
      await ready
      const storage = localStorage
      try {
        vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
          ? (name: string, value: string) => { if (name === migrationKey || name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Barrier denied', 'SecurityError'); base.setItem(name, value) }
          : Reflect.get(base, key, base) }))
        expect(await clearOtherRuntime(jid, allAccounts)).toBe(false)
        storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
      } finally { vi.stubGlobal('localStorage', storage); release() }
      await incoming
      expect(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)).toBeNull()
      expect(send).toHaveBeenCalledTimes(1)
    } finally { receiver.cancelPending() }
  })

  it('keeps independent saved consent in both clients when the final On lift is refused', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, false)).toBe(true)
    const storage = localStorage
    let writes = 0
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey && ++writes === 2) throw new DOMException('Final lift denied', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(false)
      expect(markers.isEnabledFor(roomJid)).toBe(false)
      expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      await markers.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
    } finally { observer.cancelPending(); vi.stubGlobal('localStorage', storage) }
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not use validated legacy input to grant a room from a different replacement', async () => {
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === consentKey || (name === migrationKey && value.startsWith('!'))) throw new DOMException('Write denied', 'SecurityError'); base.setItem(name, value) }
      : key === 'removeItem' ? (name: string) => { if (name === consentKey) throw new DOMException('Removal denied', 'SecurityError'); base.removeItem(name) } : Reflect.get(base, key, base) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await markers.setRoomEnabled(roomJid, false)).toBe(false)
      storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] }))
      expect(fresh.isEnabledFor(replayFixture.room)).toBe(false)
      await fresh.reload()
      expect(fresh.isEnabledFor(replayFixture.room)).toBe(false)
    } finally { fresh.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it.each((['normal', 'compact'] as const).flatMap(kind => [false, true].map(all => [kind, all] as const)))('erases the validated conversion input even when replacement barriers fail (%s, all accounts: %s)', async (kind, allAccounts) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] })
    localStorage.setItem(consentKey, legacy)
    localStorage.removeItem(migrationKey)
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === consentKey || (name === migrationKey && (kind === 'normal' ? value.startsWith('~') : value.startsWith('{')))) throw new DOMException('Preference denied', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await markers.setRoomEnabled(replayFixture.room, false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Barrier denied', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      const proof = JSON.parse(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`)!)
      expect(proof.input).toBe(legacy)
      expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(false)
      const encoded = storage.getItem(migrationKey)!
      const retained = JSON.parse(encoded.startsWith('~') ? encoded.slice(1) : encoded)
      const inputId = Array.isArray(retained) ? retained[5] : retained.input
      expect(inputId).not.toBe(legacy)
      expect(inputId).toBe(proof.inputId)
      storage.setItem(consentKey, legacy)
      const fresh = new RoomReadMarkers(dependencies, () => focused)
      fresh.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      try { await fresh.viewed(roomJid, rows[1]); expect(send).toHaveBeenCalledTimes(1); expect(fresh.isEnabledFor(roomJid)).toBe(false) }
      finally { fresh.cancelPending() }
    } finally { vi.stubGlobal('localStorage', storage) }
  })

  it.each(['unchanged', 'independent choice', 'clear and fresh choice'] as const)('retains unresolved all-Off after two refused reads (%s)', async kind => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const unknown = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    let refused = 2
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey && refused > 0) { refused--; throw new DOMException('Read refused', 'SecurityError') }; return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try { expect(await unknown.setEnabled(false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const next = new RoomReadMarkers(dependencies, () => focused)
    try {
      if (kind === 'independent choice') expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
      if (kind === 'clear and fresh choice') { expect(await clearRoomReadMarkersLocalData(jid)).toBe(true); expect(await next.setRoomEnabled(roomJid, true)).toBe(true) }
      unknown.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await unknown.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(kind === 'clear and fresh choice' ? 2 : 1)
      if (kind === 'independent choice') expect(unknown.isEnabledFor(replayFixture.room)).toBe(true)
      expect(await unknown.setRoomEnabled(roomJid, true)).toBe(true)
      await unknown.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { next.cancelPending(); unknown.cancelPending() }
  })

  it.each(['normal', 'compact'] as const)('preserves another account’s retained legacy proof when scoped conversion is refused (%s)', async kind => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] }))
    localStorage.removeItem(migrationKey)
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === consentKey || (name === migrationKey && (kind === 'normal' ? value.startsWith('~') : value.startsWith('{')))) throw new DOMException('Conversion denied', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await markers.setRoomEnabled(roomJid, false)).toBe(false)
      const proof = JSON.parse(storage.getItem(proofKey)!)
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      await observer.reload()
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
      expect(JSON.parse(storage.getItem(proofKey)!)).toEqual({ ...proof, conversion: expect.any(String) })
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { observer.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it.each([false, true].flatMap(refused => [false, true].flatMap(erased => (refused ? ['preference', 'reservation'] : ['none']).flatMap(failure => (refused ? ['before Off', 'after Off'] : ['after Off']).map(order => [refused, erased, order, failure] as const)))))('keeps unreadable legacy all-Off after another account’s logout (conversion refused: %s, target erased: %s, reservation: %s, refusal: %s)', async (refusedConversion, erased, order, failure) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    localStorage.removeItem(migrationKey)
    localStorage.removeItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`)
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const logoutOther = async () => {
      if (refusedConversion) vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === (failure === 'reservation' ? proofKey : consentKey)) throw new DOMException('Conversion refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(!refusedConversion) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    if (order === 'before Off') await logoutOther()
    const unknown = new RoomReadMarkers(dependencies, () => focused)
    let remaining = 2
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey && remaining > 0) { remaining--; throw new DOMException('Read refused', 'SecurityError') }; return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try { expect(await unknown.setEnabled(false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    if (order === 'after Off') await logoutOther()
    const converter = new RoomReadMarkers(dependencies, () => focused)
    try { await converter.reload() } finally { converter.cancelPending() }
    if (erased) { expect(await clearRoomReadMarkersLocalData(jid)).toBe(true); expect(await markers.setRoomEnabled(roomJid, true)).toBe(true) }
    try {
      unknown.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await unknown.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(erased ? 2 : 1)
      await unknown.reload()
      await unknown.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(erased ? 2 : 1)
      expect(await unknown.setRoomEnabled(roomJid, true)).toBe(true)
      await unknown.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { unknown.cancelPending() }
  })

  it.each((['normal', 'compact'] as const).flatMap(kind => [false, true].map(all => [kind, all] as const)))('keeps protected legacy choices out of the shared guard through failed clearing (%s, all accounts: %s)', async (kind, allAccounts) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] })
    localStorage.setItem(consentKey, legacy)
    localStorage.removeItem(migrationKey)
    const storage = localStorage
    const guardKey = ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation'
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === consentKey || (name === migrationKey && (kind === 'normal' ? value.startsWith('~') : value.startsWith('{')))) throw new DOMException('Conversion refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await markers.setRoomEnabled(roomJid, false)).toBe(false)
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage) }
    const fence = storage.getItem(migrationKey)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(false)
      expect(storage.getItem(consentKey)).toBeNull()
      expect(storage.getItem(proofKey)).toBeNull()
      expect(JSON.parse(storage.getItem(guardKey)!).legacy[jid]).toBeUndefined()
      expect(storage.getItem(migrationKey)).toBe(fence)
      storage.setItem(consentKey, legacy)
      const fresh = new RoomReadMarkers(dependencies, () => focused)
      try { expect(fresh.isEnabledFor(roomJid)).toBe(false); expect(fresh.isEnabledFor(replayFixture.room)).toBe(false); await fresh.reload() }
      finally { fresh.cancelPending() }
    } finally { vi.stubGlobal('localStorage', storage) }
  })

  it.each((['room', 'all'] as const).flatMap(mode => [false, true].flatMap(erased => (erased ? [false] : [false, true]).map(continued => [mode, erased, continued] as const))))('keeps a waiting legacy %s Off when unrelated logout cannot reserve identity (target erased: %s, refusal continued: %s)', async (mode, erased, continued) => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] }))
    localStorage.removeItem(migrationKey)
    localStorage.removeItem(proofKey)
    const opening = pauseNextConsentOpen()
    const pending = mode === 'room' ? markers.setRoomEnabled(roomJid, false) : markers.setEnabled(false)
    await opening.ready
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Reservation refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      if (!continued) vi.stubGlobal('localStorage', storage)
      if (erased) {
        expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
        const fresh = new RoomReadMarkers(dependencies, () => focused)
        try { expect(await fresh.setRoomEnabled(roomJid, true)).toBe(true) } finally { fresh.cancelPending() }
      }
    } finally { if (!continued) vi.stubGlobal('localStorage', storage); opening.release() }
    try { expect(await pending).toBe(!continued) } finally { vi.stubGlobal('localStorage', storage) }
    const other = new RoomReadMarkers(dependencies, () => focused)
    try {
      await other.reload()
      markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      other.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await other.viewed(roomJid, rows[1])
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(erased ? 2 : 1)
      expect(other.isEnabledFor(roomJid)).toBe(erased)
      expect(other.isEnabledFor(replayFixture.room)).toBe(!erased && mode === 'room')
      expect(JSON.parse(storage.getItem(ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation')!).legacy[jid]?.choice ?? '').toBe('')
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { other.cancelPending() }
  })

  async function keepLocalIdentityAfterRefusedConversion(legacy: string) {
    localStorage.setItem(consentKey, legacy)
    localStorage.removeItem(migrationKey)
    localStorage.removeItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`)
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === consentKey) throw new DOMException('Conversion refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
  }

  it.each([false, true])('does not restore locally owned consent from a shared identity after partial clear (all accounts: %s)', async allAccounts => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid] })
    await keepLocalIdentityAfterRefusedConversion(legacy)
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(false)
      storage.setItem(consentKey, legacy)
    } finally { vi.stubGlobal('localStorage', storage); opening.release() }
    expect(await pending).toBe(false)
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try { await fresh.reload(); expect(fresh.isEnabledFor(roomJid)).toBe(false); await fresh.viewed(roomJid, rows[1]); expect(send).toHaveBeenCalledTimes(1) }
    finally { fresh.cancelPending() }
  })

  it.each([[false, false], [false, true], [true, false], [true, true]])('does not restore locally owned replay from a shared identity after partial clear (all accounts: %s, archived: %s)', async (allAccounts, archived) => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, captured.row)
    expect(send).toHaveBeenCalledTimes(1)
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid] })
    await keepLocalIdentityAfterRefusedConversion(legacy)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async () => { started(); await held; return captured.row })
    const receiver = new RoomReadMarkers(dependencies, () => focused)
    receiver.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
    try {
      const incoming = receiver.receive(roomJid, captured.reflected, [], archived)
      await ready
      const storage = localStorage
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === migrationKey || name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Barrier refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearOtherRuntime(jid, allAccounts)).toBe(false); storage.setItem(consentKey, legacy) }
      finally { vi.stubGlobal('localStorage', storage); release() }
      await incoming
      expect(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)).toBeNull()
      expect(send).toHaveBeenCalledTimes(1)
    } finally { receiver.cancelPending() }
  })

  it('does not reactivate an erased local exception through a replacement proof', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] })
    await keepLocalIdentityAfterRefusedConversion(legacy)
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const guardKey = ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation'
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await markers.setRoomEnabled(replayFixture.room, false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(false); storage.setItem(consentKey, legacy) }
    finally { vi.stubGlobal('localStorage', storage) }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === consentKey || name === migrationKey || name === guardKey) throw new DOMException('Conversion refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      fresh.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await fresh.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      await fresh.reload()
    } finally { fresh.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it('keeps an older On superseded by shared fallback revocation during continued proof refusal', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] }))
    localStorage.removeItem(migrationKey)
    localStorage.removeItem(proofKey)
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const storage = localStorage
    const other = new RoomReadMarkers(dependencies, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      expect(await other.setRoomEnabled(roomJid, false)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release() }
    try {
      expect(await pending).toBe(false)
      await other.reload()
      other.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await other.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(other.isEnabledFor(replayFixture.room)).toBe(true)
      expect(await other.setRoomEnabled(roomJid, true)).toBe(true)
      await other.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { other.cancelPending() }
  })

  async function prepareSharedLegacy(local: boolean, rooms = [roomJid, replayFixture.room]) {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const legacy = JSON.stringify({ enabled: true, rooms })
    if (local) await keepLocalIdentityAfterRefusedConversion(legacy)
    else {
      storage.setItem(consentKey, legacy)
      storage.removeItem(migrationKey)
      storage.removeItem(proofKey)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    return { storage, proofKey }
  }

  async function prepareSharedRevocation(local: boolean, hold?: 'on' | 'open' | 'read', orderingOnly = false) {
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const revoke = async () => {
      const next = new RoomReadMarkers(dependencies, () => focused)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await next.setRoomEnabled(roomJid, false)).toBe(false) }
      finally { next.cancelPending(); vi.stubGlobal('localStorage', storage) }
    }
    if (orderingOnly) await revoke()
    const opening = hold ? pauseNextConsentOpen(hold === 'open') : undefined
    const pending = opening ? markers.setRoomEnabled(roomJid, true) : undefined
    if (opening) await opening.ready
    await revoke()
    return { storage, proofKey, opening, pending }
  }

  it.each([false, true].flatMap(local => (['privacy', 'empty', 'v2'] as const).flatMap(kind => [false, true].flatMap(failed => [false, true].map(refusedShared => [local, kind, failed, refusedShared] as const)))))('revokes shared permission while stale Off survives refused account fences (%s, %s, failed open: %s, first shared refusal: %s)', async (local, kind, failed, refusedShared) => {
    // Approved failed-save rule: retain stale Off through the actual failed writes, then reject exact legacy restoration in another SDK.
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    const off = JSON.stringify(kind === 'privacy' ? { enabled: false, rooms: [roomJid, replayFixture.room] } : kind === 'empty' ? { enabled: true, rooms: [] } : { version: 2, rooms: [] })
    storage.setItem(consentKey, off)
    send.mockClear()
    const guardKey = ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation'
    const fenceInputs: string[] = []
    // Refused local-proof removal prevents cleanup from substituting for the writable shared barrier.
    let sharedWrites = 0
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === migrationKey) { fenceInputs.push(base.getItem(consentKey)!); throw new DOMException('Fence refused', 'SecurityError') }
        if (name === guardKey && sharedWrites++ === 0 && refusedShared) throw new DOMException('First shared write refused', 'SecurityError')
        base.setItem(name, value)
      }
      : key === 'removeItem' ? (name: string) => { if (local && name === proofKey) throw new DOMException('Proof removal refused', 'SecurityError'); base.removeItem(name) }
      : Reflect.get(base, key, base) }))
    const actor = new RoomReadMarkers(dependencies, () => focused)
    const opening = pauseNextConsentOpen(failed)
    const pending = actor.setEnabled(false)
    await opening.ready
    try { opening.release(); expect(await pending).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage); opening.release() }
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      storage.setItem(consentKey, original)
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(false)
      expect(fenceInputs.length).toBeGreaterThan(0)
      expect(fenceInputs.every(input => input === off)).toBe(true)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(false)
    } finally { observer.cancelPending(); actor.cancelPending() }
  })

  async function prepareCurrentWithSharedChoice(local: boolean) {
    const { storage, proofKey } = await prepareSharedLegacy(local, [replayFixture.room])
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const guardKey = ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation'
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guardKey) throw new DOMException('Prune refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const writer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(await writer.setRoomEnabled(roomJid, true)).toBe(true) }
    finally { writer.cancelPending(); vi.stubGlobal('localStorage', storage) }
    send.mockClear()
    return { storage, proofKey }
  }

  it.each([false, true].flatMap(local => [false, true].flatMap(unreadable => [false, true].map(failed => [local, unreadable, failed] as const))))('guards current saved rooms before older shared rooms during all-Off (%s, unreadable: %s, failed: %s)', async (local, unreadable, failed) => {
    // Approved failed-save rule: the current saved selection, not its retained predecessor, owns suppression.
    const { storage } = await prepareCurrentWithSharedChoice(local)
    const actor = new RoomReadMarkers(dependencies, () => focused)
    const opening = pauseNextConsentOpen(failed)
    let reads = 0
    if (unreadable) vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey && reads++ === 0) throw new DOMException('Read refused', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const pending = actor.setEnabled(false)
    await opening.ready
    vi.stubGlobal('localStorage', storage)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      actor.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await actor.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(actor.isEnabledFor(roomJid)).toBe(false)
      opening.release()
      expect(await pending).toBe(!failed)
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
    } finally { opening.release(); await pending; actor.cancelPending(); observer.cancelPending() }
  })

  it.each([false, true])('guards current rooms when unknown all-Off capture recovers (%s)', async local => {
    // Approved failed-save rule: a recovered current list cannot be replaced by an older shared list.
    const { storage } = await prepareCurrentWithSharedChoice(local)
    const actor = new RoomReadMarkers(dependencies, () => focused)
    let reads = 0
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey && reads++ < 2) throw new DOMException('Capture refused', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try { expect(await actor.setEnabled(false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    try {
      actor.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await actor.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(actor.isEnabledFor(roomJid)).toBe(false)
    } finally { actor.cancelPending() }
  })

  it.each([false, true])('preserves current independent rooms through shared-backed Off recovery (%s)', async local => {
    // Approved independent-choice rule: recovery must not discard a newer current room absent from the shared predecessor.
    await prepareCurrentWithSharedChoice(local)
    const actor = new RoomReadMarkers(dependencies, () => focused)
    const opening = pauseNextConsentOpen(true)
    const pending = actor.setRoomEnabled(replayFixture.room, false)
    await opening.ready
    opening.release()
    expect(await pending).toBe(false)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(false)
    } finally { actor.cancelPending(); observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['privacy', 'empty', 'v2'] as const).flatMap(kind => [false, true].flatMap(unreadable => [false, true].map(failed => [local, kind, unreadable, failed] as const)))))('captures confirmed rooms hidden by recognizable stale Off (%s, %s, unreadable: %s, failed: %s)', async (local, kind, unreadable, failed) => {
    // Approved failed-save rule: a stale Off grants nothing but cannot erase the rooms all-Off must revoke.
    const { storage } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    storage.setItem(consentKey, JSON.stringify(kind === 'privacy' ? { enabled: false, rooms: [roomJid, replayFixture.room] } : kind === 'empty' ? { enabled: true, rooms: [] } : { version: 2, rooms: [] }))
    send.mockClear()
    const actor = new RoomReadMarkers(dependencies, () => focused)
    const opening = pauseNextConsentOpen(failed)
    let reads = 0
    if (unreadable) vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey && reads++ === 0) throw new DOMException('Read refused', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const pending = actor.setEnabled(false)
    await opening.ready
    vi.stubGlobal('localStorage', storage)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      storage.setItem(consentKey, original)
      expect(actor.isEnabledFor(roomJid)).toBe(false)
      actor.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await actor.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      opening.release()
      expect(await pending).toBe(!failed)
      storage.setItem(consentKey, original)
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(false)
    } finally { opening.release(); await pending; actor.cancelPending(); observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['privacy', 'empty', 'v2'] as const).map(kind => [local, kind] as const)))('guards restored shared rooms after unknown stale-Off capture (%s, %s)', async (local, kind) => {
    // Approved failed-save rule: resolving unknown suppression while stale Off is present must retain the affected rooms.
    const { storage } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    storage.setItem(consentKey, JSON.stringify(kind === 'privacy' ? { enabled: false, rooms: [roomJid, replayFixture.room] } : kind === 'empty' ? { enabled: true, rooms: [] } : { version: 2, rooms: [] }))
    const actor = new RoomReadMarkers(dependencies, () => focused)
    const other = new RoomReadMarkers(dependencies, () => focused)
    let reads = 0
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey && reads++ < 2) throw new DOMException('Capture refused', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try { expect(await actor.setEnabled(false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    send.mockClear()
    try {
      expect(actor.getConsent().rooms).toEqual([])
      storage.setItem(consentKey, original)
      expect(actor.isEnabledFor(roomJid)).toBe(false)
      actor.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await actor.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await other.setRoomEnabled(roomJid, false)).toBe(true)
      expect(await other.setRoomEnabled(roomJid, true)).toBe(true)
      await actor.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { actor.cancelPending(); other.cancelPending() }
  })

  it.each([false, true])('reuses complete all-Off capture before a duplicate proof read is refused (%s)', async local => {
    // Approved failed-save rule: a complete capture must reach the writable storage turn without redundant proof reads.
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const actor = new RoomReadMarkers(dependencies, () => focused)
    let captured = false
    let requested = false
    const unsubscribe = actor.subscribe(() => { captured = true })
    const open = idbConnection.openIndexedDB
    vi.spyOn(idbConnection, 'openIndexedDB').mockImplementation(async (...args) => { requested = true; return open(...args) })
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === proofKey && captured && !requested) throw new DOMException('Duplicate read refused', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    let saved: boolean
    try { saved = await actor.setEnabled(false) }
    finally { unsubscribe(); vi.stubGlobal('localStorage', storage) }
    const observer = new RoomReadMarkers(dependencies, () => focused)
    send.mockClear()
    try {
      storage.setItem(consentKey, original)
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(true)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
    } finally { actor.cancelPending(); observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => [false, true].flatMap(unreadable => [false, true].flatMap(newer => [false, true].map(failed => [local, unreadable, newer, failed] as const)))))('revokes captured shared rooms through mismatched all-Off (%s, unreadable: %s, newer: %s, failed open: %s)', async (local, unreadable, newer, failed) => {
    // Approved failed-save rule: capture hidden confirmed rooms for suppression, not the rejected empty list.
    const { storage } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    const stale = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, stale)
    send.mockClear()
    const actor = new RoomReadMarkers(dependencies, () => focused)
    const opening = pauseNextConsentOpen(failed)
    if (unreadable) {
      let reads = 0
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
        ? (name: string) => { if (name === consentKey && reads++ === 0) throw new DOMException('Read refused', 'SecurityError'); return base.getItem(name) }
        : Reflect.get(base, key, base) }))
    }
    const pending = actor.setEnabled(false)
    await opening.ready
    vi.stubGlobal('localStorage', storage)
    const other = new RoomReadMarkers(dependencies, () => focused)
    try {
      storage.setItem(consentKey, original)
      actor.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      expect(actor.isEnabledFor(roomJid)).toBe(false)
      await actor.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      storage.setItem(consentKey, stale)
      if (newer) expect(await other.setRoomEnabled(replayFixture.room, true)).toBe(true)
      opening.release()
      expect(await pending).toBe(!failed)
      await other.reload()
      other.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await other.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(other.isEnabledFor(roomJid)).toBe(false)
      expect(other.isEnabledFor(replayFixture.room)).toBe(newer)
    } finally { opening.release(); await pending; other.cancelPending(); actor.cancelPending() }
  })

  it.each([false, true])('suppresses hidden shared rooms after all-Off cannot capture consent (%s)', async local => {
    // Approved failed-save rule: unreadable capture must not retire suppression using a rejected empty list.
    const { storage } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const actor = new RoomReadMarkers(dependencies, () => focused)
    const other = new RoomReadMarkers(dependencies, () => focused)
    let reads = 0
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey && reads++ < 2) throw new DOMException('Read refused', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try { expect(await actor.setEnabled(false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    send.mockClear()
    try {
      expect(actor.getConsent().rooms).toEqual([])
      storage.setItem(consentKey, original)
      actor.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      expect(actor.isEnabledFor(roomJid)).toBe(false)
      await actor.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await other.setRoomEnabled(roomJid, false)).toBe(true)
      expect(await other.setRoomEnabled(roomJid, true)).toBe(true)
      await actor.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { other.cancelPending(); actor.cancelPending() }
  })

  it.each([false, true].flatMap(local => [false, true].flatMap(all => (['publish', 'live', 'archive'] as const).map(work => [local, all, work] as const))))('retires shared fence handoff after partial erasure (%s, full: %s, work: %s)', async (local, all, work) => {
    // Approved erasure rule: updated clients cannot restore cleared choices through retained shared authority.
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const actor = new RoomReadMarkers(dependencies, () => focused)
    expect(await actor.setRoomEnabled(roomJid, true)).toBe(true)
    const captured = work === 'publish' ? undefined : useCapturedSelfReading()
    const receiver = new RoomReadMarkers(dependencies, () => focused)
    let release!: () => void
    let incoming: Promise<unknown> | undefined
    if (captured) {
      let started!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      const held = new Promise<void>(resolve => { release = resolve })
      stores.room.getMessageByArchiveId = vi.fn(async () => { started(); await held; return captured.row })
      receiver.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      incoming = receiver.receive(roomJid, captured.reflected, [], work === 'archive')
      await ready
    }
    const guardKey = ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation'
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if ([migrationKey, restrictionKey, guardKey].includes(name)) throw new DOMException('Barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearRoomReadMarkersLocalData(jid, all)).toBe(false)
      expect(storage.getItem(consentKey)).toBeNull()
      storage.setItem(consentKey, original)
    } finally { vi.stubGlobal('localStorage', storage); release?.() }
    try {
      if (incoming) {
        await incoming
        expect(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)).toBeNull()
      } else {
        receiver.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
        await receiver.viewed(roomJid, rows[1])
        expect(send).toHaveBeenCalledTimes(1)
        expect(receiver.isEnabledFor(roomJid)).toBe(false)
      }
      expect(storage.getItem(proofKey)).toBeNull()
    } finally { receiver.cancelPending(); actor.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['none', 'continuity', 'fence', 'preference'] as const).map(refusal => [local, refusal] as const)))('saves fresh explicit On while a resolvable stale-only room remains unconfirmed (%s, %s)', async (local, refusal) => {
    // Approved sole-switch rule: stale input grants nothing, but a fresh saved On must work without restoring it.
    const { storage, proofKey } = await prepareSharedLegacy(local, [replayFixture.room])
    const unselected = 'another@conference.localhost'
    const stale = JSON.stringify({ enabled: true, rooms: [roomJid, unselected] })
    storage.setItem(consentKey, stale)
    send.mockClear()
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      if (refusal !== 'none') {
        vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
          ? (name: string, value: string) => { if (name === (refusal === 'continuity' ? proofKey : refusal === 'fence' ? migrationKey : consentKey)) throw new DOMException('Choice refused', 'SecurityError'); base.setItem(name, value) }
          : Reflect.get(base, key, base) }))
        try { expect(await observer.setRoomEnabled(roomJid, true)).toBe(false) }
        finally { vi.stubGlobal('localStorage', storage) }
      }
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(storage.getItem(consentKey)).toBe(stale)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      expect(observer.isEnabledFor(unselected)).toBe(false)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(parse(String(send.mock.calls[0][0])).attrs.to).toBe(roomJid)
      storage.setItem(consentKey, stale)
      await observer.reload()
      expect(observer.isEnabledFor(unselected)).toBe(false)
    } finally { observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => [false, true].map(refused => [local, refused] as const)))('reenables a shared Off through an explicit mismatch choice only after commit (%s, shared refusal: %s)', async (local, refused) => {
    // Approved sole-switch rule: a confirmed explicit On supersedes Off without restoring or importing the stale list.
    const { storage } = await prepareSharedRevocation(local)
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    send.mockClear()
    const observer = new RoomReadMarkers(dependencies, () => focused)
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    try {
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      if (refused) {
        vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
          ? (name: string, value: string) => { if (name === guardKey) throw new DOMException('Shared write refused', 'SecurityError'); base.setItem(name, value) }
          : Reflect.get(base, key, base) }))
        try {
          expect(await observer.setRoomEnabled(roomJid, true)).toBe(false)
          await observer.viewed(roomJid, rows[1])
          expect(send).not.toHaveBeenCalled()
          expect(observer.isEnabledFor(roomJid)).toBe(false)
        } finally { vi.stubGlobal('localStorage', storage) }
      }
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['normal', 'open', 'fence', 'preference'] as const).map(refusal => [local, refusal] as const)))('preserves independent shared choices through a mismatched room Off (%s, %s)', async (local, refusal) => {
    // Approved independent-choice rule: a single-room Off never replaces the confirmed merge base with rejected input.
    const { storage } = await prepareSharedLegacy(local)
    const original = storage.getItem(consentKey)!
    const observer = new RoomReadMarkers(dependencies, () => focused)
    const opening = pauseNextConsentOpen(refusal === 'open')
    const pending = observer.setRoomEnabled(roomJid, false)
    await opening.ready
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (refusal === 'fence' && name === migrationKey || refusal === 'preference' && name === consentKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      opening.release()
      expect(await pending).toBe(refusal === 'normal')
      if (refusal === 'normal' || refusal === 'open') expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
    } finally { vi.stubGlobal('localStorage', storage); opening.release() }
    const checking = new RoomReadMarkers(dependencies, () => focused)
    try {
      storage.setItem(consentKey, original)
      expect(await checking.reload()).toBe(true)
      expect(checking.isEnabledFor(replayFixture.room)).toBe(true)
      checking.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await checking.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(checking.isEnabledFor(roomJid)).toBe(false)
      expect(await checking.setRoomEnabled(roomJid, true)).toBe(true)
      await checking.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { checking.cancelPending(); observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => [false, true].flatMap(held => [false, true].flatMap(mismatched => (['both', 'preference'] as const).map(refusal => [local, held, mismatched, refusal] as const)))))('preserves shared revocation through another refused scoped conversion (local proof: %s, older On: %s, mismatched input: %s, refusal: %s)', async (local, held, mismatched, refusal) => {
    // Approved Off-wins rule: a different legacy list cannot retire denial or its ordering revision.
    const { storage, proofKey, opening, pending } = await prepareSharedRevocation(local, held ? 'on' : undefined)
    const original = storage.getItem(consentKey)!
    if (mismatched) storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if ((refusal === 'both' && name === proofKey) || name === consentKey) throw new DOMException('Conversion refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearRoomReadMarkersLocalData('another@localhost')).toBe(false)
      if (mismatched) {
        const reloading = new RoomReadMarkers(dependencies, () => focused)
        try {
          expect(await reloading.reload()).toBe(false)
          expect(await reloading.setRoomEnabled(replayFixture.room, true)).toBe(false)
        } finally { reloading.cancelPending() }
      }
    } finally { vi.stubGlobal('localStorage', storage); opening?.release() }
    if (held) expect(await pending).toBe(false)
    if (mismatched) storage.setItem(consentKey, original)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      if (mismatched && refusal === 'both') {
        storage.setItem(consentKey, original)
        expect(await observer.reload()).toBe(true)
        await observer.viewed(roomJid, rows[1])
        expect(send).toHaveBeenCalledTimes(1)
      }
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['none', 'revoked', 'independent', 'newer Off'] as const).flatMap(held => (['cleanup', 'fence'] as const).map(refusal => [local, held, refusal] as const))))('keeps shared-only Off through refused linked scoped handoff (local proof: %s, held On: %s, %s)', async (local, held, refusal) => {
    // Approved Off-wins rule: neither protector may hide a revocation stored only in the other one.
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const legacy = storage.getItem(consentKey)!
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guardKey && !JSON.parse(value).legacy?.[jid]) throw new DOMException('Prune refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await markers.reload()).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    let opening = held === 'revoked' ? pauseNextConsentOpen() : undefined
    let pending = opening ? markers.setRoomEnabled(roomJid, true) : undefined
    if (opening) await opening.ready
    const peer = new RoomReadMarkers(dependencies, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await peer.setRoomEnabled(roomJid, false)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    if (held === 'newer Off') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === guardKey && !JSON.parse(value).legacy?.[jid]) throw new DOMException('Prune refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await peer.reload()).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
      opening = pauseNextConsentOpen(); pending = markers.setRoomEnabled(roomJid, true); await opening.ready
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Fence refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await peer.setRoomEnabled(roomJid, false)).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    if (held === 'independent') { opening = pauseNextConsentOpen(); pending = markers.setRoomEnabled(replayFixture.room, true); await opening.ready }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if ((refusal === 'fence' && name === migrationKey) || (held === 'independent' && name === guardKey && !JSON.parse(value).legacy?.[jid]) || (held !== 'independent' && name === proofKey && JSON.parse(value).input === undefined)) throw new DOMException('Cleanup refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      storage.setItem(consentKey, legacy)
      vi.stubGlobal('localStorage', storage)
      opening?.release()
      const enabled = await pending
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      if (held !== 'none') expect(enabled).toBe(held === 'independent')
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); await pending; peer.cancelPending(); observer.cancelPending() }
  })

  it.each((['privacy', 'room', 'linked-normal', 'linked-compact'] as const).flatMap(kind => (['completion', 'fence'] as const).flatMap(refused => [false, true].flatMap(uncoordinated => (uncoordinated ? [false] : [false, true]).map(beforeRecovery => [kind, refused, uncoordinated, beforeRecovery] as const)))))('keeps the old choice or a protected replacement when shared sealing fails (%s, refused %s, coordination refused: %s, stale before recovery: %s)', async (kind, refused, uncoordinated, beforeRecovery) => {
    // Approved paused-Off and isolation rules require failed sealing to preserve the input and its independent choices.
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const targetJid = 'other@localhost'
    const independentJid = 'third@localhost'
    const keyFor = (owner: string, part: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([owner, part])}`
    const legacyOn = JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] })
    const linked = kind.startsWith('linked')
    if (linked) {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
      storage.setItem(consentKey, legacyOn); storage.removeItem(migrationKey)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey || (name === migrationKey && (kind === 'linked-normal' ? value.startsWith('~') : value.startsWith('{')))) throw new DOMException('Preference refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await markers.setRoomEnabled(roomJid, false)).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    } else storage.setItem(consentKey, JSON.stringify({ enabled: kind !== 'privacy', rooms: kind === 'room' ? [] : [roomJid, replayFixture.room] }))
    const original = storage.getItem(consentKey)
    storage.setItem(keyFor(targetJid, 'consent'), legacyOn)
    storage.setItem(keyFor(independentJid, 'consent'), legacyOn)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === guardKey || (refused === 'fence' && name === migrationKey) || (refused === 'completion' && name === proofKey && !JSON.parse(value).conversion?.startsWith('!'))) throw new DOMException('Import protection refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const opening = uncoordinated ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    const independent = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${independentJid}/browser` }, () => focused)
    const target = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${targetJid}/browser` }, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(targetJid)
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      const retained = storage.getItem(consentKey)
      expect(storage.getItem(keyFor(targetJid, 'consent'))).toBeNull()
      vi.stubGlobal('localStorage', storage)
      expect(await independent.reload()).toBe(true)
      independent.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await independent.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      if (!beforeRecovery) {
        expect(await observer.reload()).toBe(true)
        expect(observer.isEnabledFor(roomJid)).toBe(false)
        if (linked) expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      }
      storage.setItem(consentKey, legacyOn)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      if (linked) expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      if (refused === 'fence' || uncoordinated) expect(retained).toBe(original)
      storage.setItem(keyFor(targetJid, 'consent'), legacyOn)
      expect(await target.reload()).toBe(true)
      target.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await target.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending(); independent.cancelPending(); target.cancelPending() }
  })

  it('keeps rejected witnessed On unlinked after compact all-Off commits', async () => {
    // Approved Off rule: a restriction on rejected input cannot become permission after compact recovery.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const original = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, original)
    let recovering = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === guardKey || (name === migrationKey && (!recovering || !value.startsWith('~')))) throw new DOMException('Normal barrier refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      storage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [roomJid] }))
      recovering = true
      expect(await markers.setEnabled(false)).toBe(false)
      expect(storage.getItem(migrationKey)?.startsWith('~')).toBe(true)
      storage.setItem(consentKey, original)
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each(['shared Off', 'completed clear'] as const)('preserves a newer %s at fallback shared-guard replacement', async newer => {
    // Approved isolation and erasure rules forbid an unlocked shared snapshot from restoring another account's authority.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const target = 'other@localhost'
    const keyFor = (owner: string, kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([owner, kind])}`
    const original = JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] })
    storage.setItem(consentKey, original)
    storage.setItem(keyFor(target, 'consent'), original)
    if (newer === 'shared Off') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name.endsWith(',"continuity"]')) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearRoomReadMarkersLocalData('third@localhost')).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    const keys = [consentKey, migrationKey, keyFor(jid, 'continuity'), guardKey]
    const before = keys.map(key => [key, storage.getItem(key)] as const)
    const targetBefore = storage.getItem(keyFor(target, 'consent'))
    storage.removeItem(keyFor(target, 'consent'))
    const peer = new RoomReadMarkers(dependencies, () => focused)
    if (newer === 'shared Off') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === keyFor(jid, 'continuity')) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await peer.setRoomEnabled(roomJid, false)).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    } else expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
    const after = keys.map(key => [key, storage.getItem(key)] as const)
    for (const [key, value] of before) { if (value === null) storage.removeItem(key); else storage.setItem(key, value) }
    if (targetBefore !== null) storage.setItem(keyFor(target, 'consent'), targetBefore)
    let applied = false
    const applyNewer = () => {
      for (const [key, value] of after) { if (value === null) storage.removeItem(key); else storage.setItem(key, value) }
      applied = true
    }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === keyFor(target, 'migration')) throw new DOMException('Target fence refused', 'SecurityError')
        if (name === guardKey && !applied) applyNewer()
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const open = idbConnection.openIndexedDB
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(target)
      await opening.ready
      vi.mocked(idbConnection.openIndexedDB).mockImplementationOnce(async (...args) => { applyNewer(); return open(...args) })
      opening.release()
      expect(await clearing).toBe(false)
      vi.mocked(idbConnection.openIndexedDB).mockReset().mockImplementation(open)
      expect(applied).toBe(true)
      vi.stubGlobal('localStorage', storage)
      if (newer === 'completed clear') storage.setItem(consentKey, original)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(replayFixture.room)).toBe(newer === 'shared Off')
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); peer.cancelPending(); observer.cancelPending() }
  })

  async function leaveReservedDenial(mode: string) {
    const captured = useCapturedSelfReading()
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const watermarkKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    const otherFence = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify(['other@localhost', 'migration'])}`
    if (mode === 'full-after-compaction') {
      account = 'other@localhost'
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      expect(await markers.setRoomEnabled(roomJid, false)).toBe(true)
      account = jid
    }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release() }
    const filler = new RoomReadMarkers(dependencies, () => focused)
    filler.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
    try { await filler.receive(roomJid, captured.reflected) } finally { filler.cancelPending() }
    expect(JSON.parse(storage.getItem(watermarkKey)!).sent[roomJid].archiveId).toBe(captured.row.stanzaId)
    let compacted = false
    const installRefusal = () => vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError')
        if (name === restrictionKey && ((mode === 'full-after-data' && base.getItem(watermarkKey) !== null) || (mode === 'full-after-compaction' && !compacted))) throw new DOMException('Space unavailable', 'QuotaExceededError')
        base.setItem(name, value)
        if (name === otherFence && value.startsWith('!')) compacted = true
      } : Reflect.get(base, key, base) }))
    return { storage, captured, watermarkKey, installRefusal }
  }


  it.each([false, true])('retains an unscanned peer Off through its delayed clear recovery (local proof: %s)', async local => {
    // Approved scoped-erasure rule: absence of a preference cannot retire another account's surviving Off.
    const { storage } = await prepareSharedRevocation(local)
    const original = storage.getItem(consentKey)!
    send.mockClear()
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearPeer } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    const open = recoveryIdb.openIndexedDB
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
      .mockImplementationOnce(async (...args) => { started(); await held; return open(...args) })
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Peer barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const clearing = clearPeer(jid)
    await ready
    const permission = JSON.parse(storage.getItem(guardKey)!).legacy[jid]
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(storage.getItem(consentKey)).toBeNull()
      expect(await clearRoomReadMarkersLocalData('another@localhost')).toBe(true)
      const retainedPermission = JSON.parse(storage.getItem(guardKey)!).legacy[jid]
      release()
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, original)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(retainedPermission).toEqual(permission)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); release(); await clearing; observer.cancelPending() }
  })

  it.each((['open', 'exception'] as const).flatMap(profile => [false, true].map(retained => [profile, retained] as const)))('protects target import while preserving another account denial (%s profile, retained preference: %s)', async (profile, retained) => {
    // Approved erasure and independent-choice rules: a shared fallback must protect B without changing A's waiting On.
    const storage = localStorage
    const target = jid
    const unrelated = 'other@localhost'
    const keyFor = (owner: string, kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([owner, kind])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    if (profile === 'exception') await prepareSharedLegacy(false, [roomJid])
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === keyFor(unrelated, 'migration') || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(unrelated)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    storage.removeItem(migrationKey)
    storage.removeItem(keyFor(target, 'continuity'))
    storage.setItem(consentKey, selected)
    const independent = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => unrelated + '/browser' }, () => focused)
    send.mockClear()
    const opening = pauseNextConsentOpen()
    const pending = independent.setRoomEnabled(roomJid, true)
    await opening.ready
    const observer = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => target + '/browser' }, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === keyFor(target, 'migration') || name === keyFor(target, 'restriction')) throw new DOMException('Local barrier refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'removeItem' ? (name: string) => { if (retained && name === consentKey) throw new DOMException('Preference removal refused', 'SecurityError'); base.removeItem(name) }
      : Reflect.get(base, key, base) }))
    try {
      const cleared = await clearRoomReadMarkersLocalData(target)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(keyFor(target, 'consent'), selected)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(cleared).toBe(!retained)
      opening.release()
      const saved = await pending
      independent.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await independent.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
      send.mockClear()
      const repeatOpening = pauseNextConsentOpen()
      const olderTargetOn = observer.setRoomEnabled(roomJid, true)
      await repeatOpening.ready
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === keyFor(target, 'migration') || name === `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearRoomReadMarkersLocalData(target)).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage); repeatOpening.release() }
      expect(await olderTargetOn).toBe(false)
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending(); independent.cancelPending() }
  })

  it.each([false, true].flatMap(direct => [false, true].map(prior => [direct, prior] as const)))('denies the intact pre-clear On fence but accepts a fresh save (recovery: %s, prior denial: %s)', async (direct, prior) => {
    // Approved erasure and fresh-choice rules distinguish the old fence from a save against this clear.
    if (prior) expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const storage = localStorage
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const selected = storage.getItem(consentKey)
    const fence = storage.getItem(migrationKey)
    const proof = storage.getItem(proofKey)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Local barrier refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'removeItem' ? (name: string) => { if (name === consentKey) throw new DOMException('Preference removal refused', 'SecurityError'); base.removeItem(name) }
      : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      expect(storage.getItem(consentKey)).toBe(selected)
      expect(storage.getItem(migrationKey)).toBe(fence)
      expect(storage.getItem(proofKey)).toBe(proof)
      vi.stubGlobal('localStorage', storage)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending() }
  })

  it.each([false, true])('saves fresh On without pruning shared denial (previous On: %s)', async previous => {
    // Approved usable-switch rule: denial retirement is not a prerequisite for a confirmed local choice.
    if (previous) expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const guard = storage.getItem(guardKey)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guardKey) throw new DOMException('Prune refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      const saved = await observer.setRoomEnabled(roomJid, true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
      expect(storage.getItem(guardKey)).toBe(guard)
      send.mockClear()
      storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
      expect(await observer.reload()).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each(['restriction', 'fence'] as const)('advances target-only denial through a later clear (%s writable)', async writable => {
    // Approved erasure boundary: either independently writable denial form must invalidate an older On.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Local barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(true) }
    finally { vi.stubGlobal('localStorage', storage) }
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      if (writable === 'restriction') {
        vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
          ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
          : Reflect.get(base, key, base) }))
        expect(await clearRoomReadMarkersLocalData(jid)).toBe(false)
      } else {
        vi.resetModules()
        const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
        const recoveryIdb = await import('../../utils/idbConnection')
        vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('First turn refused', 'SecurityError')).mockRejectedValueOnce(new DOMException('Recovery refused', 'SecurityError'))
        vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
          ? (name: string, value: string) => { if (name === restrictionKey) throw new DOMException('Reservation refused', 'SecurityError'); base.setItem(name, value) }
          : Reflect.get(base, key, base) }))
        expect(await clearOtherRuntime(null, true)).toBe(false)
      }
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  it.each([false, true])('preserves denial installed after the scoped scan (sealed profile: %s)', async sealed => {
    // Approved erasure rule: a different tab's direct denial remains effective even when enumeration preceded it.
    if (sealed) expect(await clearRoomReadMarkersLocalData(null, true)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    storage.removeItem(migrationKey)
    storage.removeItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`)
    const before = Array.from({ length: storage.length }, (_, i) => storage.key(i)!).map(key => [key, storage.getItem(key)!] as const)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Fence refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'removeItem' ? (name: string) => { if (name === consentKey) throw new DOMException('Consent retained', 'SecurityError'); base.removeItem(name) }
      : Reflect.get(base, key, base) }))
    const refused = pauseNextConsentOpen(true)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await refused.ready; refused.release()
      expect(await clearing).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); refused.release() }
    const denial = storage.getItem(restrictionKey)
    expect(denial).not.toBeNull()
    storage.clear()
    for (const [key, value] of before) storage.setItem(key, value)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const opening = pauseNextConsentOpen()
    let pending: Promise<boolean> | undefined
    let inserted = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === guardKey && !inserted) { inserted = true; base.setItem(restrictionKey, denial!); pending = markers.setRoomEnabled(roomJid, true) }
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const cleared = await clearOtherRuntime('other@localhost')
      await opening.ready
      vi.stubGlobal('localStorage', storage)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(cleared).toBe(true)
      expect(inserted).toBe(true)
      opening.release()
      const saved = await pending
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].map(unreadable => [mode, unreadable] as const)))('keeps retained current On denied through unrelated logout (%s, unreadable preference: %s)', async (mode, unreadable) => {
    // Approved account erasure: another account's logout cannot reactivate a surviving preference's only denial.
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0]); expect(send).toHaveBeenCalledTimes(1); send.mockClear()
    expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(true)
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    storage.removeItem(migrationKey)
    storage.removeItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`)
    const selected = storage.getItem(consentKey)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'removeItem'
      ? (name: string) => { if (name === consentKey) throw new DOMException('Consent removal refused', 'SecurityError'); base.removeItem(name) }
      : key === 'setItem' ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(jid, mode === 'full')).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const guard = storage.getItem(guardKey)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (unreadable && name === consentKey) throw new DOMException('Preference unreadable', 'SecurityError'); return base.getItem(name) }
      : key === 'setItem' ? (name: string, value: string) => { if (name === consentKey || name === migrationKey) throw new DOMException('Preference replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      const clearResult = await clearRoomReadMarkersLocalData('other@localhost')
      vi.stubGlobal('localStorage', storage)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(storage.getItem(consentKey)).toBe(selected)
      expect(JSON.parse(storage.getItem(guardKey)!).generation).toBe(JSON.parse(guard!).generation)
      expect(clearResult).toBe(true)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each(['scoped', 'full'] as const)('preserves an unrelated waiting On when denial has no preference (%s)', async mode => {
    // Approved newer-choice rule: denial-only accounts still own their waiting explicit choices across unrelated logout.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(jid, mode === 'full')).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const denial = storage.getItem(restrictionKey)
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearResult = await clearOtherRuntime('other@localhost')
      const retained = storage.getItem(restrictionKey)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
      expect(retained).toBe(denial)
      expect(clearResult).toBe(true)
    } finally { opening.release(); await pending; observer.cancelPending() }
  })

  it.each([false, true])('preserves a later denial installed after unlocked full compaction (target first: %s)', async first => {
    // Approved newer-choice rule: cached compaction cannot authorize an unlocked shared seal over a later boundary.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guardKey) throw new DOMException('Seal refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guardKey || name === migrationKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const laterKeys = [migrationKey, restrictionKey, guardKey]
    const later = laterKeys.map(key => storage.getItem(key))
    storage.clear()
    const otherConsent = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify(['other@localhost', 'consent'])}`
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    for (const key of first ? [consentKey, otherConsent] : [otherConsent, consentKey]) storage.setItem(key, selected)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
    const opening = pauseNextConsentOpen()
    let pending: Promise<boolean> | undefined
    let inserted = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'removeItem'
      ? (name: string) => {
        base.removeItem(name)
        if (name === restrictionKey && !inserted) {
          inserted = true
          for (const [i, key] of laterKeys.entries()) { const value = later[i]; if (value === null) base.removeItem(key); else base.setItem(key, value) }
          pending = markers.setRoomEnabled(roomJid, true)
        }
      } : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearResult = await clearOtherRuntime(jid, true)
      await opening.ready
      const retained = laterKeys.map(key => storage.getItem(key))
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
      expect(retained).toEqual(later)
      expect(clearResult).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].flatMap(direct => (['fence', 'denial'] as const).flatMap(barrier => [false, true].map(unfenced => [mode, direct, barrier, unfenced] as const)))))('keeps a refused current On denied until consent can be removed (%s, direct: %s, %s, unfenced: %s)', async (mode, direct, barrier, unfenced) => {
    // Approved erasure rule: an import seal cannot substitute for denying a surviving current-format On.
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0]); expect(send).toHaveBeenCalledTimes(1); send.mockClear()
    const storage = localStorage
    const selected = storage.getItem(consentKey)
    if (unfenced) { storage.removeItem(migrationKey); storage.removeItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`) }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'removeItem'
      ? (name: string) => { if (name === consentKey) throw new DOMException('Consent removal refused', 'SecurityError'); base.removeItem(name) }
      : key === 'setItem' ? (name: string, value: string) => { if (name === migrationKey && barrier === 'denial') throw new DOMException('Fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid, mode === 'full')
      if (opening) { await opening.ready; opening.release() }
      const clearResult = await clearing
      expect(clearResult).toBe(false)
      vi.stubGlobal('localStorage', storage)
      expect(storage.getItem(consentKey)).toBe(selected)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending() }
  })

  it.each([false, true])('erases independent full-clear data when shared protection cannot be read (direct: %s)', async direct => {
    // Approved clearing scope: unreadable protection is retained, not a reason to leave writable user data behind.
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0]); expect(send).toHaveBeenCalledTimes(1); send.mockClear()
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const watermarkKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    const guard = storage.getItem(guardKey)
    const stale = JSON.stringify({ enabled: true, rooms: [roomJid] })
    if (!direct) { storage.removeItem(migrationKey); storage.removeItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`); storage.setItem(consentKey, stale) }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === guardKey) throw new DOMException('Shared protection unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid, true)
      if (opening) { await opening.ready; opening.release() }
      const clearResult = await clearing
      expect(clearResult).toBe(false)
      vi.stubGlobal('localStorage', storage)
      expect(storage.getItem(consentKey)).toBeNull()
      expect(storage.getItem(watermarkKey)).toBeNull()
      expect(storage.getItem(guardKey)).toBe(guard)
      if (!direct) { storage.setItem(consentKey, stale); expect(await observer.reload()).toBe(true) }
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending() }
  })

  it.each((['migration', 'restriction'] as const).flatMap(unreadable => [false, true].map(first => [unreadable, first] as const)))('recovers verified accounts past an unreadable account boundary (%s, unreadable first: %s)', async (unreadable, first) => {
    // Approved account isolation: an uncertain account cannot prevent a different account's available erasure barrier.
    const storage = localStorage
    const other = 'other@localhost'
    const keyFor = (owner: string, kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([owner, kind])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    for (const owner of first ? [jid, other] : [other, jid]) storage.setItem(keyFor(owner, 'consent'), selected)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    const recoveryOpen = recoveryIdb.openIndexedDB
    let recovering = false
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
      .mockImplementationOnce((...args) => { recovering = true; return recoveryOpen(...args) })
    const barriers = new Set([guardKey, migrationKey, keyFor(jid, 'restriction'), keyFor(other, 'migration'), keyFor(other, 'restriction')])
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (recovering && name === keyFor(jid, unreadable)) throw new DOMException('Account protection unreadable', 'SecurityError'); return base.getItem(name) }
      : key === 'setItem' ? (name: string, value: string) => { if (!recovering && barriers.has(name)) throw new DOMException('Early protection refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${other}/browser` }, () => focused)
    try {
      const clearResult = await clearOtherRuntime(jid, true)
      expect(clearResult).toBe(false)
      vi.stubGlobal('localStorage', storage)
      expect(storage.getItem(consentKey)).toBeNull()
      expect(storage.getItem(keyFor(other, 'consent'))).toBeNull()
      storage.setItem(keyFor(other, 'consent'), selected)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each(['scoped', 'full'] as const)('keeps a later denial installed before an older unlocked reservation (%s)', async mode => {
    // Approved newer-choice rule: the earlier clear cannot overwrite a later clear's boundary before checking retry ownership.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const refuseReplacement = new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) })
    vi.stubGlobal('localStorage', refuseReplacement)
    try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const older = storage.getItem(restrictionKey)
    vi.stubGlobal('localStorage', refuseReplacement)
    try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const later = storage.getItem(restrictionKey)
    expect(later).not.toBe(older)
    storage.setItem(restrictionKey, older!)
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
    const opening = pauseNextConsentOpen()
    let pending: Promise<boolean> | undefined
    let inserted = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === migrationKey || name === guardKey || (name === restrictionKey && base.getItem(consentKey) !== null)) throw new DOMException('Early protection refused', 'SecurityError')
        base.setItem(name, value)
      } : key === 'removeItem' ? (name: string) => {
        base.removeItem(name)
        if (name === consentKey && !inserted) {
          inserted = true
          base.setItem(restrictionKey, later!)
          pending = markers.setRoomEnabled(roomJid, true)
        }
      } : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearResult = await clearOtherRuntime(jid, mode === 'full')
      await opening.ready
      const retained = storage.getItem(restrictionKey)
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
      expect(retained).toBe(later)
      expect(clearResult).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].map(direct => [mode, direct] as const)))('uses an account fence made writable by consent deletion (%s, direct: %s)', async (mode, direct) => {
    // Approved erasure rule: freed capacity must protect against stale import without replaying deletion.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, selected)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === guardKey || name === restrictionKey) throw new DOMException('Alternative refused', 'SecurityError')
        if (name === migrationKey && base.getItem(consentKey) !== null) throw new DOMException('Space unavailable', 'QuotaExceededError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid, mode === 'full')
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, selected)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].map(direct => [mode, direct] as const)))('keeps exact input protected while peer conversion starts before consent removal (%s, direct: %s)', async (mode, direct) => {
    // Approved paused-Off rule: removing proof cannot temporarily reauthorize the shared stale On that it rejects.
    const { storage, proofKey } = await prepareSharedLegacy(false, [roomJid])
    send.mockClear()
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const paused = JSON.stringify({ enabled: false, rooms: [roomJid] })
    const stale = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, paused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Conversion barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    storage.setItem(consentKey, stale)
    let enabledAtInterval: boolean | undefined
    let proofAtInterval: string | null = null
    let consentAtInterval: string | null = null
    let peerReload: Promise<boolean> | undefined
    const peer = new RoomReadMarkers(dependencies, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey || name === restrictionKey) throw new DOMException('Erasure barrier refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'removeItem' ? (name: string) => {
        if (name === consentKey && enabledAtInterval === undefined) {
          proofAtInterval = base.getItem(proofKey); consentAtInterval = base.getItem(consentKey)
          enabledAtInterval = peer.isEnabledFor(roomJid)
          peerReload = peer.reload()
        }
        base.removeItem(name)
      } : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid, mode === 'full')
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      await peerReload
      vi.stubGlobal('localStorage', storage)
      expect(enabledAtInterval).toBe(false)
      expect(consentAtInterval).toBe(stale)
      expect(JSON.parse(proofAtInterval!).input).toBe(paused)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); await peerReload; peer.cancelPending(); observer.cancelPending() }
  })

  it.each((['fence', 'denial'] as const).flatMap(barrier => [false, true].map(direct => [barrier, direct] as const)))('includes a keyless supplied account when full clearing rejects its held first On (%s, direct: %s)', async (barrier, direct) => {
    // Approved erasure boundary: the supplied account is known even before its first preference exists.
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    if (direct) vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === guardKey || (name === migrationKey && barrier === 'denial') || (name === restrictionKey && barrier === 'fence')) throw new DOMException('Other barrier refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearOtherRuntime(`${jid}/browser`, true)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].flatMap(direct => (['watermarks', 'continuity'] as const).map(refused => [mode, direct, refused] as const))))('removes legacy consent despite an independent metadata removal refusal (%s, direct: %s, %s)', async (mode, direct, refused) => {
    // Approved erasure scope includes a clean older reader; one refused removal must not leave its legacy On readable.
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0]); expect(send).toHaveBeenCalledTimes(1); send.mockClear()
    const storage = localStorage
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const refusedKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, refused])}`
    let consentRemovals = 0
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'removeItem'
      ? (name: string) => {
        if (name === refusedKey) throw new DOMException('Removal refused', 'SecurityError')
        if (name === consentKey) consentRemovals++
        base.removeItem(name)
      } : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid, mode === 'full')
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      expect(storage.getItem(consentKey)).toBeNull()
      expect(consentRemovals).toBe(1)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => (['choice', 'live reading', 'archive reading'] as const).map(fresh => [mode, fresh] as const)))('preserves fresh work during post-deletion barrier recovery (%s, %s)', async (mode, fresh) => {
    // Approved ownership rule: recovery neither retires a newer choice nor replays deletion over a fresh reading.
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    const recoveryOpen = recoveryIdb.openIndexedDB
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
      .mockImplementationOnce(async (...args) => { started(); await held; return recoveryOpen(...args) })
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const watermarkKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if ([migrationKey, guardKey, restrictionKey].includes(name)) throw new DOMException('Early barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const clearing = clearOtherRuntime(jid, mode === 'full')
    await Promise.race([ready, clearing])
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      vi.stubGlobal('localStorage', storage)
      observer.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      if (fresh === 'choice') expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      else await observer.receive(roomJid, captured.reflected, [], fresh === 'archive reading')
      const choice = [consentKey, migrationKey, proofKey].map(key => storage.getItem(key))
      const reading = storage.getItem(watermarkKey)
      release()
      expect(await clearing).toBe(false)
      if (fresh === 'choice') {
        await observer.viewed(roomJid, captured.row)
        expect(send).toHaveBeenCalledTimes(1)
        expect([consentKey, migrationKey, proofKey].map(key => storage.getItem(key))).toEqual(choice)
      } else {
        expect(storage.getItem(watermarkKey)).toBe(reading)
        expect(JSON.parse(reading!).sent[roomJid].archiveId).toBe(captured.row.stanzaId)
        expect(send).not.toHaveBeenCalled()
      }
    } finally { vi.stubGlobal('localStorage', storage); release(); await clearing; observer.cancelPending() }
  })

  it('yields full-clear barrier recovery to a later denial and its fresh On', async () => {
    // Approved ownership rule: an older full-clear follow-up cannot seal over a newer account boundary.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    const recoveryOpen = recoveryIdb.openIndexedDB
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
      .mockImplementationOnce(async (...args) => { started(); await held; return recoveryOpen(...args) })
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const clearing = clearOtherRuntime(jid, true)
    await Promise.race([ready, clearing])
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: laterClear } = await import('./RoomReadMarkers')
    const observer = new RoomReadMarkers(dependencies, () => focused)
    let opening: ReturnType<typeof pauseNextConsentOpen> | undefined
    let pending: Promise<boolean> | undefined
    try {
      expect(await laterClear(jid)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      opening = pauseNextConsentOpen()
      pending = markers.setRoomEnabled(roomJid, true)
      await opening.ready
      release()
      expect(await clearing).toBe(false)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
    } finally { vi.stubGlobal('localStorage', storage); release(); opening?.release(); await pending; await clearing; observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].flatMap(unreadable => ['legacy', 'v2'].map(rewrite => [mode, unreadable, rewrite] as const))))('uses the first writable denial slot against stale import and held On (%s, unreadable linked proof: %s, %s)', async (mode, unreadable, rewrite) => {
    // Approved erasure rule: a usable denial slot protects a first clear, including uncertain retained input.
    const storage = localStorage
    const original = JSON.stringify({ enabled: true, rooms: [roomJid] })
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    storage.setItem(consentKey, original)
    if (unreadable) {
      await keepLocalIdentityAfterRefusedConversion(original)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey) throw new DOMException('Preference refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await markers.reload()).toBe(false) } finally { vi.stubGlobal('localStorage', storage) }
    }
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const observer = new RoomReadMarkers(dependencies, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'getItem' ? (name: string) => { if (unreadable && name === proofKey) throw new DOMException('Proof unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearOtherRuntime(jid, mode === 'full')).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, JSON.stringify(rewrite === 'legacy' ? { enabled: true, rooms: [roomJid] } : { version: 2, rooms: [roomJid] }))
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  async function capturePostClearChoice(origin: 'legacy' | 'current', carryBoundary = false) {
    const storage = localStorage
    if (origin === 'legacy') {
      storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
      expect(await markers.reload()).toBe(true)
    } else expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const entries = () => Array.from({ length: storage.length }, (_, i) => storage.key(i)!).map(key => [key, storage.getItem(key)!] as const)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    send.mockClear()
    const before = entries()
    expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    send.mockClear()
    const fresh = entries().filter(([key]) => carryBoundary || key !== `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`)
    const choiceKeys = [consentKey, migrationKey, `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`]
    const choice = choiceKeys.map(key => storage.getItem(key))
    const watermarkKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    const watermark = storage.getItem(watermarkKey)
    storage.clear()
    for (const [key, value] of before) storage.setItem(key, value)
    return { storage, watermarkKey, watermark, choiceKeys, choice, applyFresh: () => { for (const [key, value] of fresh) storage.setItem(key, value) } }
  }

  it.each((['scoped', 'full'] as const).flatMap(mode => (['legacy', 'current'] as const).flatMap(origin => (mode === 'full' ? ['refused', 'initial', 'after data'] as const : ['refused'] as const).map(seal => [mode, origin, seal] as const))))('preserves a save immediately after unlocked consent deletion (%s, %s key order, %s seal)', async (mode, origin, seal) => {
    // Approved independent-choice rule: no later sweep or compaction can delete the newly saved proof or watermark.
    const { storage, watermarkKey, watermark, choiceKeys, choice, applyFresh } = await capturePostClearChoice(origin)
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    let applied = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if ((name === guardKey && (seal === 'refused' || (seal === 'after data' && !applied))) || (name === migrationKey && !applied)) throw new DOMException('Replacement refused', 'SecurityError')
        base.setItem(name, value)
      } : key === 'removeItem' ? (name: string) => {
        base.removeItem(name)
        if (name === consentKey && !applied) { applied = true; applyFresh() }
      } : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid, mode === 'full')
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      const retained = storage.getItem(watermarkKey)
      const retainedChoice = choiceKeys.map(key => storage.getItem(key))
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(retained).toBe(watermark)
      expect(retainedChoice).toEqual(choice)
      expect(applied).toBe(true)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => (['legacy', 'current'] as const).map(origin => [mode, origin] as const)))('does not replay erasure over a later clear choice after its transaction aborts (%s, %s key order)', async (mode, origin) => {
    // Approved erasure boundary: retain the later clear with its real SDK choice so both share the same identity.
    const { storage, watermarkKey, watermark, choiceKeys, choice, applyFresh } = await capturePostClearChoice(origin, true)
    const get = IDBObjectStore.prototype.get
    let aborted = false
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementationOnce(function (this: IDBObjectStore, query) {
      const request = get.call(this, query)
      const transaction = this.transaction
      transaction.addEventListener('abort', () => { aborted = true; applyFresh() })
      return new Proxy(request, { set: (base, key, value) => {
        if (key === 'onsuccess') {
          base.onsuccess = event => { value.call(base, event); transaction.abort() }
          return true
        }
        return Reflect.set(base, key, value, base)
      }, get: (base, key) => { const value = Reflect.get(base, key, base); return typeof value === 'function' ? value.bind(base) : value } })
    })
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData(jid, mode === 'full')).toBe(false)
      const retained = storage.getItem(watermarkKey)
      const retainedChoice = choiceKeys.map(key => storage.getItem(key))
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(retained).toBe(watermark)
      expect(retainedChoice).toEqual(choice)
      expect(aborted).toBe(true)
    } finally { observer.cancelPending() }
  })

  it('seals a repeated direct clear when its denial refresh is refused', async () => {
    // Approved erasure rule: refused refresh cannot skip an available seal while the exact old denial still belongs to recovery.
    const { storage, captured } = await leaveReservedDenial('scoped')
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Refresh refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearOtherRuntime(jid)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await observer.viewed(roomJid, captured.row)
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, captured.row)
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  it.each([false, true])('seals a refused second denial refresh before older self-marker work (archived: %s)', async archived => {
    // Approved erasure rule: the available shared seal advances ownership even when the existing denial slot is unwritable.
    const { storage, captured, watermarkKey } = await leaveReservedDenial('scoped')
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async () => { started(); await held; return captured.row })
    const receiver = new RoomReadMarkers(dependencies, () => focused)
    receiver.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
    const incoming = receiver.receive(roomJid, captured.reflected, [], archived)
    await ready
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Refresh refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearOtherRuntime(jid)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      release(); await incoming
      expect(storage.getItem(watermarkKey)).toBeNull()
      fresh.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await fresh.receive(roomJid, captured.reflected, [], archived)
      expect(JSON.parse(storage.getItem(watermarkKey)!).sent[roomJid].archiveId).toBe(captured.row.stanzaId)
      expect(send).not.toHaveBeenCalled()
    } finally { vi.stubGlobal('localStorage', storage); release(); await incoming; receiver.cancelPending(); fresh.cancelPending() }
  })

  it('yields refused-refresh recovery to a later denial boundary', async () => {
    // Approved ownership rule: retry may use the old unchanged slot, never adopt another clear's replacement.
    const { storage, captured } = await leaveReservedDenial('scoped')
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    const recoveryOpen = recoveryIdb.openIndexedDB
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
      .mockImplementationOnce(async (...args) => { started(); await held; return recoveryOpen(...args) })
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Refresh refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const clearing = clearOtherRuntime(jid)
    await ready
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: laterClear } = await import('./RoomReadMarkers')
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    let opening: ReturnType<typeof pauseNextConsentOpen> | undefined
    let pending: Promise<boolean> | undefined
    try {
      expect(await laterClear(jid)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      opening = pauseNextConsentOpen()
      pending = markers.setRoomEnabled(roomJid, true)
      await opening.ready
      release()
      expect(await clearing).toBe(false)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await observer.viewed(roomJid, captured.row)
      expect(send).toHaveBeenCalledTimes(1)
      expect(saved).toBe(true)
    } finally { vi.stubGlobal('localStorage', storage); release(); opening?.release(); await pending; await clearing; observer.cancelPending() }
  })

  it('falls back after a full-clear read fails before any mutation', async () => {
    // Approved erasure rule: a pre-mutation failure must not bypass still-available cleanup and sealing.
    const storage = localStorage
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, selected)
    let refused = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => {
      if (key === 'length' && !refused) { refused = true; throw new DOMException('Enumeration refused', 'SecurityError') }
      return Reflect.get(base, key, base)
    } }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData(jid, true)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, selected)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(refused).toBe(true)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each([false, true])('advances target denial past an unreadable peer before held On (recovery: %s)', async direct => {
    // Approved erasure and account-isolation rules: a peer read failure cannot retain this target's old boundary.
    const { storage, captured } = await leaveReservedDenial('scoped')
    const peer = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => 'other@localhost/browser' }, () => focused)
    expect(await peer.setRoomEnabled(replayFixture.room, true)).toBe(true)
    const peerKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify(['other@localhost', 'consent'])}`
    const selected = storage.getItem(peerKey)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    if (direct) vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Refresh refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'getItem' ? (name: string) => { if (name === peerKey) throw new DOMException('Peer unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearOtherRuntime(jid)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await observer.viewed(roomJid, captured.row)
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(false)
      expect(storage.getItem(peerKey)).toBe(selected)
      expect(peer.isEnabledFor(replayFixture.room)).toBe(true)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, captured.row)
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending(); peer.cancelPending() }
  })

  it.each([false, true].flatMap(direct => [false, true].map(archived => [direct, archived] as const)))('advances target denial past an unreadable peer before held self-marker (recovery: %s, archived: %s)', async (direct, archived) => {
    // Approved erasure rule: neither live nor archived pre-clear work can restore the watermark.
    const { storage, captured, watermarkKey } = await leaveReservedDenial('scoped')
    const peer = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => 'other@localhost/browser' }, () => focused)
    expect(await peer.setRoomEnabled(replayFixture.room, true)).toBe(true)
    const peerKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify(['other@localhost', 'consent'])}`
    const selected = storage.getItem(peerKey)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    if (direct) vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async () => { started(); await held; return captured.row })
    const receiver = new RoomReadMarkers(dependencies, () => focused)
    receiver.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
    const incoming = receiver.receive(roomJid, captured.reflected, [], archived)
    await ready
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Refresh refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'getItem' ? (name: string) => { if (name === peerKey) throw new DOMException('Peer unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearOtherRuntime(jid)).toBe(false)
      vi.stubGlobal('localStorage', storage)
      release(); await incoming
      expect(storage.getItem(watermarkKey)).toBeNull()
      expect(storage.getItem(peerKey)).toBe(selected)
      expect(peer.isEnabledFor(replayFixture.room)).toBe(true)
      fresh.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await fresh.receive(roomJid, captured.reflected, [], archived)
      expect(JSON.parse(storage.getItem(watermarkKey)!).sent[roomJid].archiveId).toBe(captured.row.stanzaId)
      expect(send).not.toHaveBeenCalled()
    } finally { vi.stubGlobal('localStorage', storage); release(); await incoming; receiver.cancelPending(); fresh.cancelPending(); peer.cancelPending() }
  })

  it.each(['scoped', 'full', 'full-after-data', 'full-after-compaction'] as const)('rejects held On across a second clear that advances denial (%s)', async mode => {
    // Approved erasure rule: each clear invalidates earlier opt-ins wherever its denial slot becomes writable.
    const { storage, captured, installRefusal } = await leaveReservedDenial(mode)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      installRefusal()
      expect(await clearOtherRuntime(jid, mode !== 'scoped')).toBe(false)
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await observer.viewed(roomJid, captured.row)
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, captured.row)
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); await pending; observer.cancelPending() }
  })

  it.each((['scoped', 'full', 'full-after-data', 'full-after-compaction'] as const).flatMap(mode => [false, true].map(archived => [mode, archived] as const)))('rejects held self-marker across a second clear but accepts fresh work (%s, archived: %s)', async (mode, archived) => {
    // Approved erasure rule: replay from before the second clear cannot restore its removed watermark.
    const { storage, captured, watermarkKey, installRefusal } = await leaveReservedDenial(mode)
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async () => { started(); await held; return captured.row })
    const receiver = new RoomReadMarkers(dependencies, () => focused)
    receiver.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
    const incoming = receiver.receive(roomJid, captured.reflected, [], archived)
    await ready
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      installRefusal()
      expect(await clearOtherRuntime(jid, mode !== 'scoped')).toBe(false)
      vi.stubGlobal('localStorage', storage)
      release(); await incoming
      expect(storage.getItem(watermarkKey)).toBeNull()
      fresh.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await fresh.receive(roomJid, captured.reflected, [], archived)
      expect(JSON.parse(storage.getItem(watermarkKey)!).sent[roomJid].archiveId).toBe(captured.row.stanzaId)
      expect(send).not.toHaveBeenCalled()
    } finally { vi.stubGlobal('localStorage', storage); release(); await incoming; receiver.cancelPending(); fresh.cancelPending() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].map(direct => [mode, direct] as const)))('retains an unreadable possible denial until replacement (%s, direct: %s)', async (mode, direct) => {
    // Approved erasure rule: an unreadable proof is not evidence that the only denial can be deleted.
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    storage.setItem(consentKey, '')
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if ([migrationKey, guardKey, proofKey, restrictionKey].includes(name)) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'getItem' ? (name: string) => { if (name === proofKey) throw new DOMException('Proof unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid, mode === 'full')
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending() }
  })

  it.each([false, true])('uses an available shared seal without reading erased consent (direct: %s)', async direct => {
    // Approved erasure rule: a refused read of the removed preference cannot block the available import seal.
    const storage = localStorage
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, selected)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === restrictionKey) throw new DOMException('Target barrier refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'getItem' ? (name: string) => { if (name === consentKey) throw new DOMException('Erased preference unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const opening = direct ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      if (opening) { await opening.ready; opening.release() }
      const result = await clearing
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, selected)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(result).toBe(!direct)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending() }
  })

  it('notifies subscribed controls when another tab reserves denial', async () => {
    // Approved sole-switch rule: a denied room must update its subscribed control as well as stop publication.
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const notify = vi.fn()
    const unsubscribe = markers.subscribe(notify)
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      expect(notify).not.toHaveBeenCalled()
      window.dispatchEvent(new StorageEvent('storage', { key: restrictionKey }))
      expect(notify).toHaveBeenCalledTimes(1)
      await markers.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(markers.isEnabledFor(roomJid)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); unsubscribe() }
  })

  it.each((['scoped', 'full'] as const).flatMap(mode => [false, true].flatMap(direct => ['existing', 'reservation'].map(origin => [mode, direct, origin] as const))))('retains the sole denial through another refused clear (%s, direct: %s, %s)', async (mode, direct, origin) => {
    // Approved erasure rule: later clearing cannot discard a usable denial before its replacement commits.
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const denied = new Set([migrationKey, guardKey])
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (denied.has(name)) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      if (origin === 'existing') {
        storage.setItem(consentKey, '')
        expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      } else {
        storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
        const opening = pauseNextConsentOpen(true)
        const firstClear = clearRoomReadMarkersLocalData(jid)
        await opening.ready; opening.release()
        expect(await firstClear).toBe(false)
      }
      denied.add(proofKey); denied.add(restrictionKey)
      const opening = direct ? pauseNextConsentOpen(true) : undefined
      const clearing = clearRoomReadMarkersLocalData(jid, mode === 'full')
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each(['consent', 'continuity'] as const)('retains denial across an unrelated seal carrying the old exception (%s unreadable)', async unreadable => {
    // Approved erasure and account-isolation rules: an unrelated seal cannot reactivate the erased target's old exception.
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const unreadableKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, unreadable])}`
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, selected)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Identity refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
      storage.setItem(consentKey, selected)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
        ? (name: string) => { if (name === unreadableKey) throw new DOMException('Unrelated choice unreadable', 'SecurityError'); return base.getItem(name) }
        : Reflect.get(base, key, base) }))
      expect(await clearRoomReadMarkersLocalData('third@localhost')).toBe(true)
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it.each(['consent', 'continuity'] as const)('defers sealing behind a reservation before unrelated conversion (%s unreadable)', async unreadable => {
    // Approved independent-choice rule: a verified denial protects the target while unrelated choices remain unclassified.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const pausedAccount = 'paused@localhost'
    const otherAccount = 'other@localhost'
    const pausedKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([pausedAccount, 'consent'])}`
    const otherKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([otherAccount, 'consent'])}`
    const unreadableKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([otherAccount, unreadable])}`
    const paused = JSON.stringify({ enabled: false, rooms: [roomJid] })
    const selected = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(pausedKey, paused); storage.setItem(otherKey, selected)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Target fence refused', 'SecurityError'); base.setItem(name, value) }
      : key === 'getItem' ? (name: string) => { if (name === unreadableKey) throw new DOMException('Unrelated choice unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, selected)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      account = otherAccount
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(storage.getItem(pausedKey)).toBe(paused)
      const guard = JSON.parse(storage.getItem(guardKey) ?? 'null')
      expect(guard?.generation ?? null).toBeNull()
      expect(Object.keys(guard?.legacy ?? {}).filter(other => other !== jid)).toEqual([])
      account = pausedAccount
      expect(await observer.reload()).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it.each((['open', 'exception'] as const).flatMap(profile => [false, true].map(refuseProof => [profile, refuseProof] as const)))('keeps scoped retry protected after refused replacement (%s, reservation refused: %s)', async (profile, refuseProof) => {
    // Approved erasure rule: retain the only restriction, or use an available coordinated seal when reservation is refused.
    const storage = localStorage
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const stale = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, stale)
    if (profile === 'exception') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === migrationKey || (refuseProof ? name === restrictionKey : name === guardKey)) throw new DOMException('Replacement refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, stale)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it('rejects a pre-clear opening On while scoped restriction owns recovery', async () => {
    // Approved erasure boundary: another runtime's clear invalidates old work, while a new explicit choice remains valid.
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    const recoveryOpen = recoveryIdb.openIndexedDB
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
      .mockImplementationOnce(async (...args) => { started(); await held; return recoveryOpen(...args) })
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Target fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    const clearing = clearOtherRuntime(jid)
    try {
      await ready
      vi.stubGlobal('localStorage', storage)
      opening.release()
      const saved = await pending
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(saved).toBe(false)
      release()
      expect(await clearing).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); release(); await pending; await clearing; observer.cancelPending() }
  })

  it.each([false, true])('rejects pre-clear self-marker work but preserves fresh reading during retry (archived: %s)', async archived => {
    // Approved erasure boundary: the reserved restriction distinguishes old replay from post-clear reading without consent.
    const captured = useCapturedSelfReading()
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    const recoveryIdb = await import('../../utils/idbConnection')
    const recoveryOpen = recoveryIdb.openIndexedDB
    let resolved!: () => void
    let releaseTarget!: () => void
    const targetReady = new Promise<void>(resolve => { resolved = resolve })
    const targetHeld = new Promise<void>(resolve => { releaseTarget = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async () => { resolved(); await targetHeld; return captured.row })
    const receiver = new RoomReadMarkers(dependencies, () => focused)
    receiver.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
    const incoming = receiver.receive(roomJid, captured.reflected, [], archived)
    await targetReady
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(recoveryIdb, 'openIndexedDB').mockRejectedValueOnce(new DOMException('Opening refused', 'SecurityError'))
      .mockImplementationOnce(async (...args) => { started(); await held; return recoveryOpen(...args) })
    const storage = localStorage
    const watermarkKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Target fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    const clearing = clearOtherRuntime(jid)
    try {
      await ready
      vi.stubGlobal('localStorage', storage)
      releaseTarget(); await incoming
      expect(storage.getItem(watermarkKey)).toBeNull()
      fresh.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
      await fresh.receive(roomJid, captured.reflected, [], archived)
      const received = storage.getItem(watermarkKey)
      expect(JSON.parse(received ?? 'null')?.sent[roomJid]?.archiveId).toBe(captured.row.stanzaId)
      release()
      expect(await clearing).toBe(false)
      expect(storage.getItem(watermarkKey)).toBe(received)
      expect(send).not.toHaveBeenCalled()
    } finally { vi.stubGlobal('localStorage', storage); releaseTarget(); release(); await incoming; await clearing; receiver.cancelPending(); fresh.cancelPending() }
  })

  it.each(['after consent removal', 'before write', 'after write'] as const)('preserves a committed explicit choice across an unlocked reservation (%s)', async phase => {
    // Approved independent-choice rule: recovery owns exactly its written proof, never a later tab's proof and fence.
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const storage = localStorage
    const restrictionKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'restriction'])}`
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const freshChoice = [consentKey, migrationKey, proofKey].map(key => [key, storage.getItem(key)!] as const)
    storage.clear()
    let reserved = false
    let applied = false
    const applyFreshChoice = () => { for (const [key, value] of freshChoice) storage.setItem(key, value); applied = true }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === migrationKey && !applied) {
          throw new DOMException('Target fence refused', 'SecurityError')
        }
        const reserving = name === restrictionKey || (name === proofKey && JSON.parse(value).input === '')
        if (reserving && phase === 'before write' && !applied) applyFreshChoice()
        base.setItem(name, value)
        if (reserving) reserved = true
      } : key === 'getItem' ? (name: string) => {
        if ((name === proofKey || name === restrictionKey) && phase === 'after write' && reserved && !applied) applyFreshChoice()
        return base.getItem(name)
      } : key === 'removeItem' ? (name: string) => {
        base.removeItem(name)
        if (name === consentKey && phase === 'after consent removal' && !applied) applyFreshChoice()
      } : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
      vi.stubGlobal('localStorage', storage)
      expect(applied).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(observer.isEnabledFor(roomJid)).toBe(true)
      expect(storage.getItem(proofKey)).toBe(freshChoice.find(([key]) => key === proofKey)![1])
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it.each((['open', 'exception'] as const).flatMap(profile => (['legacy', 'v2'] as const).map(rewrite => [profile, rewrite] as const)))('rejects automatic target reimport ahead of scoped recovery (%s, %s)', async (profile, rewrite) => {
    // Approved erasure rule: automatic import is not a fresh explicit opt-in after local clearing.
    const storage = localStorage
    const stale = JSON.stringify(rewrite === 'legacy' ? { enabled: true, rooms: [roomJid] } : { version: 2, rooms: [roomJid] })
    storage.setItem(consentKey, stale)
    if (profile === 'exception') {
      const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Proof refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    const baseline = send.mock.calls.length
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Target fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const open = idbConnection.openIndexedDB
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    let imported = false
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready
      vi.mocked(idbConnection.openIndexedDB).mockImplementationOnce(async (...args) => {
        vi.stubGlobal('localStorage', storage)
        storage.setItem(consentKey, stale)
        imported = await observer.reload()
        return open(...args)
      })
      opening.release()
      expect(await clearing).toBe(false)
      vi.mocked(idbConnection.openIndexedDB).mockReset().mockImplementation(open)
      expect(imported).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(baseline)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(baseline + 1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it.each([false, true].flatMap(allAccounts => [false, true].map(archived => [allAccounts, archived] as const)))('keeps a fresh self-marker after a later target clear (all accounts: %s, archived: %s)', async (allAccounts, archived) => {
    // Approved erasure boundary: a retry cannot erase reading evidence received after a later completed clear.
    const captured = useCapturedSelfReading()
    const storage = localStorage
    const watermarkKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Target fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const open = idbConnection.openIndexedDB
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    let received: string | null = null
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready
      vi.mocked(idbConnection.openIndexedDB).mockImplementationOnce(async (...args) => {
        vi.stubGlobal('localStorage', storage)
        expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(true)
        observer.recordArchiveOrder(roomJid, [captured.row.stanzaId!])
        await observer.receive(roomJid, captured.reflected, [], archived)
        received = storage.getItem(watermarkKey)
        expect(JSON.parse(received ?? 'null')?.sent[roomJid]?.archiveId).toBe(captured.row.stanzaId)
        return open(...args)
      })
      opening.release()
      expect(await clearing).toBe(false)
      vi.mocked(idbConnection.openIndexedDB).mockReset().mockImplementation(open)
      expect(storage.getItem(watermarkKey)).toBe(received)
      expect(JSON.parse(storage.getItem(watermarkKey) ?? 'null')?.sent[roomJid]?.archiveId).toBe(captured.row.stanzaId)
      expect(send).not.toHaveBeenCalled()
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it('preserves a fresh target choice before coordinated seal recovery', async () => {
    // Approved erasure boundary: a completed new choice is not owned by an earlier failed clear.
    const storage = localStorage
    const target = 'other@localhost'
    const targetFence = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([target, 'migration'])}`
    const targetClient = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${target}/browser` }, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === targetFence) throw new DOMException('Target fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const open = idbConnection.openIndexedDB
    const opening = pauseNextConsentOpen(true)
    let freshSaved = false
    try {
      const clearing = clearRoomReadMarkersLocalData(target)
      await opening.ready
      vi.mocked(idbConnection.openIndexedDB).mockImplementationOnce(async (...args) => {
        vi.stubGlobal('localStorage', storage)
        freshSaved = await targetClient.setRoomEnabled(roomJid, true)
        return open(...args)
      })
      opening.release()
      expect(await clearing).toBe(false)
      vi.mocked(idbConnection.openIndexedDB).mockReset().mockImplementation(open)
      expect(freshSaved).toBe(true)
      targetClient.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await targetClient.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); targetClient.cancelPending() }
  })

  it.each(['room', 'all'] as const)('retains the sole paused-input restriction through compact %s Off refusal', async api => {
    // Approved paused-Off rule: neither Off API may release a witnessed input before a barrier commits.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const original = JSON.stringify({ enabled: false, rooms: [roomJid] })
    const stale = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, original)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === guardKey) throw new DOMException('Barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      storage.setItem(consentKey, stale)
      expect(await (api === 'room' ? markers.setRoomEnabled(roomJid, false) : markers.setEnabled(false))).toBe(false)
      storage.setItem(consentKey, stale)
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each((['reload', 'new On'] as const).flatMap(api => (['fence', 'preference'] as const).map(refusal => [api, refusal] as const)))('preserves witnessed independent On through failed %s with refused %s', async (api, refusal) => {
    // Approved independent-choice rule: retry failure cannot erase the exact validated On or grant a failed new On.
    const storage = localStorage
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const original = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, original)
    let retry = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === guardKey || (name === migrationKey && (!retry || refusal === 'fence')) || (retry && refusal === 'preference' && name === consentKey)) throw new DOMException('Replacement refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      retry = true
      expect(await (api === 'reload' ? markers.reload() : markers.setRoomEnabled(replayFixture.room, true))).toBe(false)
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each((['privacy', 'room', 'v2'] as const).flatMap(input => (['legacy', 'v2'] as const).flatMap(rewrite => (rewrite === 'v2' ? [false, true] : [false]).flatMap(oldStamp => (['unread', 'refused recovery', 'completed without barrier'] as const).map(recovery => [input, rewrite, recovery, oldStamp] as const)))))('keeps witnessed input restricted until an import barrier commits (%s input, %s rewrite, %s, old stamp: %s)', async (input, rewrite, recovery, oldStamp) => {
    // Paused rooms stay Off before recovery, through repeated refusal, and after token completion without a fence.
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    const original = JSON.stringify(input === 'v2' ? { version: 2, rooms: [] } : { enabled: input !== 'privacy', rooms: input === 'privacy' ? [roomJid] : [] })
    const stale = JSON.stringify(rewrite === 'v2' ? { version: 2, rooms: [roomJid] } : { enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, original)
    if (oldStamp) storage.setItem(migrationKey, '2')
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === migrationKey || name === guardKey || (recovery === 'completed without barrier' && name === consentKey && value === original)) throw new DOMException('Barrier or restoration refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    let restriction: string | null
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      if (recovery === 'refused recovery') {
        expect(await observer.reload()).toBe(false)
        storage.setItem(consentKey, original)
        expect(await observer.reload()).toBe(false)
      } else if (recovery === 'completed without barrier') {
        expect(await observer.reload()).toBe(true)
        expect(JSON.parse(storage.getItem(proofKey)!).conversion.startsWith('!')).toBe(false)
        expect(storage.getItem(migrationKey)).toBe(oldStamp ? '2' : null)
      }
      restriction = storage.getItem(proofKey)
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, stale)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(JSON.parse(restriction ?? 'null')?.input).toBe(original)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { vi.stubGlobal('localStorage', storage); observer.cancelPending() }
  })

  it.each([['open', false], ['open', true], ['sealed', false], ['sealed', true], ['target exception', true]] as const)('leaves another tab’s recorded Off intact during direct scoped fallback (%s profile, target fence refused: %s)', async (profile, targetRefused) => {
    // Approved Off-wins rule: a failed coordination opening gives fallback no turn to replace unrelated preferences.
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    if (profile !== 'open') {
      await prepareSharedLegacy(profile !== 'target exception')
      if (profile === 'target exception') {
        const guard = JSON.parse(storage.getItem(guardKey)!)
        guard.legacy['other@localhost'] = { ...guard.legacy[jid] }
        storage.setItem(guardKey, JSON.stringify(guard))
      }
    } else storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] }))
    const baseline = send.mock.calls.length
    const keys = [consentKey, migrationKey, proofKey, guardKey]
    const before = keys.map(key => [key, storage.getItem(key)] as const)
    const peer = new RoomReadMarkers(dependencies, () => focused)
    expect(await peer.setRoomEnabled(roomJid, false)).toBe(true)
    const after = keys.map(key => [key, storage.getItem(key)] as const)
    for (const [key, value] of before) { if (value === null) storage.removeItem(key); else storage.setItem(key, value) }
    let readChoice = false
    let applied = false
    const applyOff = () => { for (const [key, value] of after) { if (value === null) storage.removeItem(key); else storage.setItem(key, value) } applied = true }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { const value = base.getItem(name); if (name === consentKey) readChoice = true; if (name === guardKey && readChoice && !applied) applyOff(); return value }
      : key === 'setItem' ? (name: string, value: string) => {
        if (targetRefused && name === `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify(['other@localhost', 'migration'])}`) throw new DOMException('Target protection refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const open = idbConnection.openIndexedDB
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData('other@localhost')
      await opening.ready
      // The peer can finish before recovery acquires a turn, never during another transaction's synchronous action.
      vi.mocked(idbConnection.openIndexedDB).mockImplementationOnce(async (...args) => { applyOff(); return open(...args) })
      opening.release()
      expect(await clearing).toBe(false)
      vi.mocked(idbConnection.openIndexedDB).mockReset().mockImplementation(open)
      // These are actual SDK Off writes; fallback that stops first lets the peer finish afterward.
      if (!applied && profile === 'target exception') {
        const guard = JSON.parse(after.find(([key]) => key === guardKey)![1]!)
        delete guard.legacy['other@localhost']
        after[after.findIndex(([key]) => key === guardKey)] = [guardKey, JSON.stringify(guard)]
      }
      if (!applied) applyOff()
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(baseline)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      if (profile === 'target exception') {
        const guard = JSON.parse(after.find(([key]) => key === guardKey)![1]!)
        delete guard.legacy['other@localhost']
        after[after.findIndex(([key]) => key === guardKey)] = [guardKey, JSON.stringify(guard)]
      }
      const unchanged = keys.filter(key => key !== guardKey)
      expect(unchanged.map(key => [key, storage.getItem(key)] as const)).toEqual(after.filter(([key]) => unchanged.includes(key)))
      const unrelated = (raw: string | null) => Object.fromEntries(Object.entries(JSON.parse(raw ?? 'null')?.legacy ?? {}).filter(([account]) => account !== 'other@localhost'))
      expect(unrelated(storage.getItem(guardKey))).toEqual(unrelated(after.find(([key]) => key === guardKey)![1]))
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(baseline + 1)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); peer.cancelPending(); observer.cancelPending() }
  })

  it('removes the target’s own shared exception when its account fence is refused', async () => {
    // An existing seal protects erasure only when it cannot authorize the target's exact legacy choice.
    const { storage } = await prepareSharedLegacy(false)
    const legacy = storage.getItem(consentKey)!
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Target protection refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(jid)
      await opening.ready; opening.release()
      expect(await clearing).toBe(false)
      expect(storage.getItem(consentKey)).toBeNull()
      vi.stubGlobal('localStorage', storage)
      storage.setItem(consentKey, legacy)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(observer.isEnabledFor(roomJid)).toBe(false)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); opening.release(); observer.cancelPending() }
  })

  it.each((['privacy', 'room'] as const).flatMap(paused => (['completion', 'fence'] as const).flatMap(refused => (['consent', 'continuity'] as const).flatMap(denied => [false, true].flatMap(unknownFirst => [false, true].map(uncoordinated => [paused, refused, denied, unknownFirst, uncoordinated] as const))))))('classifies before exposing a paused conversion to deferred sealing (%s, refused %s, unreadable %s, unknown first: %s, coordination refused: %s)', async (paused, refused, denied, unknownFirst, uncoordinated) => {
    // Approved keep-paused-off rule: incomplete sealing cannot leave a confirmed Off without protection against legacy rewrites.
    const storage = localStorage
    const targetJid = 'other@localhost'
    const pausedJid = 'third@localhost'
    const keyFor = (owner: string, kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([owner, kind])}`
    const legacyOn = JSON.stringify({ enabled: true, rooms: [roomJid] })
    const legacyPaused = JSON.stringify({ enabled: paused !== 'privacy', rooms: paused === 'room' ? [] : [roomJid] })
    storage.setItem(keyFor(targetJid, 'consent'), legacyOn)
    for (const owner of unknownFirst ? [jid, pausedJid] : [pausedJid, jid]) storage.setItem(keyFor(owner, 'consent'), owner === jid ? legacyOn : legacyPaused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === keyFor(jid, denied)) throw new DOMException('Account unreadable', 'SecurityError'); return base.getItem(name) }
      : key === 'setItem' ? (name: string, value: string) => {
        if ((refused === 'completion' && name === keyFor(pausedJid, 'continuity') && !JSON.parse(value).conversion?.startsWith('!')) || (refused === 'fence' && name === keyFor(pausedJid, 'migration'))) throw new DOMException('Conversion barrier refused', 'SecurityError')
        base.setItem(name, value)
      } : Reflect.get(base, key, base) }))
    const opening = uncoordinated ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    const pausedObserver = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${pausedJid}/browser` }, () => focused)
    const target = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${targetJid}/browser` }, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(targetJid)
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      const untouched = storage.getItem(keyFor(pausedJid, 'consent'))
      expect(storage.getItem(keyFor(targetJid, 'consent'))).toBeNull()
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(await pausedObserver.reload()).toBe(true)
      expect(pausedObserver.isEnabledFor(roomJid)).toBe(false)
      storage.setItem(keyFor(pausedJid, 'consent'), legacyOn)
      expect(await pausedObserver.reload()).toBe(true)
      pausedObserver.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await pausedObserver.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(pausedObserver.isEnabledFor(roomJid)).toBe(false)
      expect(untouched).toBe(legacyPaused)
      storage.setItem(keyFor(targetJid, 'consent'), legacyOn)
      expect(await target.reload()).toBe(true)
      target.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await target.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(await pausedObserver.setRoomEnabled(roomJid, true)).toBe(true)
      await pausedObserver.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending(); pausedObserver.cancelPending(); target.cancelPending() }
  })

  it.each((['consent', 'continuity'] as const).flatMap(denied => [false, true].flatMap(unknownFirst => [false, true].map(uncoordinated => [denied, unknownFirst, uncoordinated] as const))))('keeps first scoped sealing incomplete for an unreadable legacy account (%s, unknown first: %s, coordination refused: %s)', async (denied, unknownFirst, uncoordinated) => {
    // Approved isolation and erasure rules require uncertainty to preserve unrelated choices without reopening the target.
    const storage = localStorage
    const targetJid = 'other@localhost'
    const independentJid = 'third@localhost'
    const keyFor = (owner: string, kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([owner, kind])}`
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid] })
    const target = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${targetJid}/browser` }, () => focused)
    const independent = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${independentJid}/browser` }, () => focused)
    storage.setItem(keyFor(targetJid, 'consent'), legacy)
    for (const owner of unknownFirst ? [jid, independentJid] : [independentJid, jid]) storage.setItem(keyFor(owner, 'consent'), legacy)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === keyFor(jid, denied)) throw new DOMException('Account unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const opening = uncoordinated ? pauseNextConsentOpen(true) : undefined
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(targetJid)
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      expect(storage.getItem(keyFor(targetJid, 'consent'))).toBeNull()
      expect(storage.getItem(keyFor(targetJid, 'continuity'))).toBeNull()
      expect(storage.getItem(consentKey)).toBe(legacy)
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(observer.isEnabledFor(roomJid)).toBe(true)
      expect(await independent.reload()).toBe(true)
      expect(independent.isEnabledFor(roomJid)).toBe(true)
      storage.setItem(keyFor(targetJid, 'consent'), legacy)
      expect(await target.reload()).toBe(true)
      target.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await target.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(target.isEnabledFor(roomJid)).toBe(false)
      expect(await target.setRoomEnabled(roomJid, true)).toBe(true)
      await target.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); observer.cancelPending(); independent.cancelPending(); target.cancelPending() }
  })

  it.each((['consent', 'continuity'] as const).flatMap(denied => [false, true].map(uncoordinated => [denied, uncoordinated] as const)))('still seals scoped erasure when its account barrier is refused (%s, coordination refused: %s)', async (denied, uncoordinated) => {
    // Approved erasure rule: open import can survive uncertainty only behind a saved target barrier.
    const storage = localStorage
    const targetJid = 'other@localhost'
    const keyFor = (owner: string, kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([owner, kind])}`
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid] })
    storage.setItem(consentKey, legacy)
    storage.setItem(keyFor(targetJid, 'consent'), legacy)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === keyFor(jid, denied)) throw new DOMException('Account unreadable', 'SecurityError'); return base.getItem(name) }
      : key === 'setItem' ? (name: string, value: string) => { if (name === keyFor(targetJid, 'migration')) throw new DOMException('Target barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const opening = uncoordinated ? pauseNextConsentOpen(true) : undefined
    const target = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${targetJid}/browser` }, () => focused)
    try {
      const clearing = clearRoomReadMarkersLocalData(targetJid)
      if (opening) { await opening.ready; opening.release() }
      expect(await clearing).toBe(false)
      expect(storage.getItem(keyFor(targetJid, 'consent'))).toBeNull()
      vi.stubGlobal('localStorage', storage)
      storage.setItem(keyFor(targetJid, 'consent'), legacy)
      expect(await target.reload()).toBe(true)
      target.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await target.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(target.isEnabledFor(roomJid)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); opening?.release(); target.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['shared', 'revoked', 'linked'] as const).flatMap(mode => [false, true].map(proofDenied => [local, mode, proofDenied] as const))))('preserves an unreadable unrelated exception through scoped erasure (local proof: %s, %s, proof unreadable: %s)', async (local, mode, proofDenied) => {
    // Approved isolation rule: an unreadable preference cannot be treated as an erased independent choice.
    const { storage, proofKey } = mode === 'revoked' ? await prepareSharedRevocation(local) : await prepareSharedLegacy(local)
    const guardKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`
    if (mode === 'linked') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === guardKey && !JSON.parse(value).legacy?.[jid]) throw new DOMException('Prune refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await markers.reload()).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    const permission = JSON.parse(storage.getItem(guardKey)!).legacy[jid]
    const before = [consentKey, migrationKey, proofKey].map(key => storage.getItem(key))
    const targetJid = 'other@localhost'
    const target = new RoomReadMarkers({ ...dependencies, getCurrentJid: () => `${targetJid}/browser` }, () => focused)
    expect(await target.setRoomEnabled(roomJid, true)).toBe(true)
    const targetKey = (kind: string) => `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([targetJid, kind])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (name === consentKey || (proofDenied && name === proofKey)) throw new DOMException('Preference unreadable', 'SecurityError'); return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData(targetJid)).toBe(false)
      const retained = JSON.parse(storage.getItem(guardKey)!).legacy[jid]
      expect([consentKey, migrationKey, proofKey].map(key => storage.getItem(key))).toEqual(before)
      expect(storage.getItem(targetKey('consent'))).toBeNull()
      expect(storage.getItem(targetKey('continuity'))).toBeNull()
      vi.stubGlobal('localStorage', storage)
      expect(await observer.reload()).toBe(true)
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      expect(observer.isEnabledFor(roomJid)).toBe(mode !== 'revoked')
      expect(retained).toEqual(permission)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(mode === 'revoked' ? 1 : 2)
      if (mode === 'revoked') {
        expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
        await observer.viewed(roomJid, rows[1])
        expect(send).toHaveBeenCalledTimes(2)
      }
      storage.setItem(targetKey('consent'), JSON.stringify({ enabled: true, rooms: [roomJid] }))
      await target.reload()
      expect(target.isEnabledFor(roomJid)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); await observer.reload(); observer.cancelPending(); target.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['migration', 'On', 'Off'] as const).map(mode => [local, mode] as const)))('preserves shared choices until the replacement fence succeeds (local proof: %s, %s)', async (local, mode) => {
    const { storage } = await prepareSharedRevocation(local)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      try {
        expect(await (mode === 'migration' ? markers.reload() : markers.setRoomEnabled(roomJid, mode === 'On'))).toBe(false)
        expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
        observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
        await observer.viewed(roomJid, rows[1])
        expect(send).toHaveBeenCalledTimes(1)
      } finally { await observer.reload(); vi.stubGlobal('localStorage', storage) }
      await observer.reload()
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { observer.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it.each([false, true])('keeps retained shared authority erasable after a replacement fence is refused (local proof: %s)', async local => {
    const { storage } = await prepareSharedRevocation(local)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey) throw new DOMException('Fence refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await markers.reload()).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const legacy = storage.getItem(consentKey)!
    const opening = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Barrier refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await clearRoomReadMarkersLocalData(jid)).toBe(false); storage.setItem(consentKey, legacy) }
    finally { vi.stubGlobal('localStorage', storage); opening.release() }
    expect(await pending).toBe(false)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      await observer.reload()
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['open', 'read'] as const).flatMap(mode => [false, true].map(orderingOnly => [local, mode, orderingOnly] as const))))('keeps failed On cleanup from erasing newer shared protection (local proof: %s, %s, ordering only: %s)', async (local, mode, orderingOnly) => {
    const { storage, opening, pending } = await prepareSharedRevocation(local, mode, orderingOnly)
    let deny = mode === 'read'
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (deny && name === consentKey) { deny = false; throw new DOMException('Read refused', 'SecurityError') } return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try { opening!.release(); expect(await pending).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage); opening!.release() }
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      await observer.reload()
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['migration', 'On'] as const).flatMap(mode => (['fence', 'preference'] as const).map(refused => [local, mode, refused] as const))))('preserves unrevoked shared input through refused replacement (local proof: %s, %s, %s)', async (local, mode, refused) => {
    const { storage } = await prepareSharedLegacy(local, [replayFixture.room])
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === (refused === 'fence' ? migrationKey : consentKey)) throw new DOMException('Replacement refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      try {
        expect(await (mode === 'migration' ? markers.reload() : markers.setRoomEnabled(roomJid, true))).toBe(false)
        expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
        observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
        await observer.viewed(roomJid, rows[1])
        expect(send).toHaveBeenCalledTimes(1)
      } finally { await observer.reload(); vi.stubGlobal('localStorage', storage) }
      await observer.reload()
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { observer.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it.each([false, true].flatMap(local => (['shared', 'linked', 'current'] as const).flatMap(form => (['open', 'read'] as const).map(mode => [local, form, mode] as const))))('preserves unchanged confirmed choices when new On fails before writing (local proof: %s, %s, %s)', async (local, form, mode) => {
    const { storage, proofKey } = await prepareSharedRevocation(local)
    if (form === 'linked') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey) throw new DOMException('Preference refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await markers.reload()).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    } else if (form === 'current') expect(await markers.reload()).toBe(true)
    const keys = [consentKey, migrationKey, proofKey, ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation']
    const before = keys.map(key => storage.getItem(key))
    const opening = pauseNextConsentOpen(mode === 'open')
    const pending = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    let deny = mode === 'read'
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (deny && name === consentKey) { deny = false; throw new DOMException('Read refused', 'SecurityError') } return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    try { opening.release(); expect(await pending).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage); opening.release() }
    expect(keys.map(key => storage.getItem(key))).toEqual(before)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      await observer.reload()
      expect(observer.isEnabledFor(replayFixture.room)).toBe(true)
      observer.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { observer.cancelPending() }
  })

  it.each([false, true].flatMap(revoked => (['migration', 'continuity', 'consent'] as const).map(refused => [revoked, refused] as const)))('preserves current independent consent when new On write is refused (previously revoked: %s, %s)', async (revoked, refused) => {
    if (revoked) {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      await markers.viewed(roomJid, rows[0])
      expect(await markers.setRoomEnabled(roomJid, false)).toBe(true)
    }
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    const storage = localStorage
    const denied = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, refused])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === denied) throw new DOMException('Save refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try { expect(await markers.setRoomEnabled(roomJid, true)).toBe(false) }
    finally { vi.stubGlobal('localStorage', storage) }
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try {
      for (const client of [markers, observer]) {
        expect(client.isEnabledFor(replayFixture.room)).toBe(true)
        expect(client.isEnabledFor(roomJid)).toBe(false)
        client.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
        await client.viewed(roomJid, rows[1])
      }
      expect(send).toHaveBeenCalledTimes(revoked ? 1 : 0)
      expect(await observer.setRoomEnabled(roomJid, true)).toBe(true)
      await observer.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(revoked ? 2 : 1)
    } finally { observer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['shared', 'linked'] as const).flatMap(form => (['target', 'storage', 'discovery retry'] as const).flatMap(held => [false, true].map(rewrite => [local, form, held, rewrite] as const)))))('requires a fresh confirmed view after another tab converts (local proof: %s, %s, %s, legacy rewrite: %s)', async (local, form, held, rewrite) => {
    const { storage, proofKey } = await prepareSharedLegacy(local)
    if (form === 'linked') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey) throw new DOMException('Preference refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await markers.reload()).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    const legacy = storage.getItem(consentKey)!
    // Finish a refused setup conversion before holding an eligible pre-conversion view.
    if (JSON.parse(storage.getItem(proofKey) ?? 'null')?.conversion?.startsWith('!')) {
      expect(await markers.reload()).toBe(true)
      storage.setItem(consentKey, legacy)
    }
    markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    const migration = pauseNextConsentOpen()
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let reached!: () => void
    const ready = new Promise<void>(resolve => { reached = resolve })
    let publication: ReturnType<typeof pauseNextConsentOpen> | undefined
    if (held !== 'discovery retry') stores.room.getMessageByArchiveId = vi.fn(async (_room: string, id: string) => { reached(); await blocked; return rows.find(row => row.stanzaId === id) ?? null })
    else {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      iq.mockRejectedValueOnce(new Error('Discovery timeout')).mockImplementation(async () => disco())
    }
    const viewed = markers.viewed(roomJid, rows[1])
    const peer = new RoomReadMarkers(dependencies, () => focused)
    try {
      await migration.ready
      if (held !== 'discovery retry') {
        await ready
        if (held === 'storage') { publication = pauseNextConsentOpen(); release(); await publication.ready }
      } else await viewed
      expect(await peer.reload()).toBe(true)
      if (rewrite) storage.setItem(consentKey, legacy)
      if (held !== 'discovery retry') { release(); publication?.release(); await viewed }
      else {
        await vi.advanceTimersToNextTimerAsync()
        // An invalid notification can join old work but cannot authorize a new focused observation.
        await markers.viewed(roomJid, rows[1], () => false)
      }
      expect(send).toHaveBeenCalledTimes(1)
      migration.release()
      await markers.reload()
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { release(); publication?.release(); migration.release(); await viewed; await markers.reload(); peer.cancelPending() }
  })

  it.each([false, true])('keeps compact conversion durable across a legacy rewrite (local proof: %s)', async local => {
    const { storage, proofKey } = await prepareSharedLegacy(local, [roomJid])
    const legacy = storage.getItem(consentKey)!
    // Finish a refused setup conversion before holding an eligible pre-conversion view.
    if (JSON.parse(storage.getItem(proofKey) ?? 'null')?.conversion?.startsWith('!')) {
      expect(await markers.reload()).toBe(true)
      storage.setItem(consentKey, legacy)
    }
    markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    const migration = pauseNextConsentOpen()
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let reached!: () => void
    const ready = new Promise<void>(resolve => { reached = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async (_room: string, id: string) => { reached(); await blocked; return rows.find(row => row.stanzaId === id) ?? null })
    const viewed = markers.viewed(roomJid, rows[1])
    const peer = new RoomReadMarkers(dependencies, () => focused)
    try {
      await migration.ready
      await ready
      let deny = true
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (deny && name === proofKey) { deny = false; throw new DOMException('First write refused', 'SecurityError') } base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await peer.setRoomEnabled(replayFixture.room, false)).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
      storage.setItem(consentKey, legacy)
      release()
      await viewed
      expect(send).toHaveBeenCalledTimes(1)
      migration.release()
      await markers.reload()
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); release(); migration.release(); await viewed; await markers.reload(); peer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['shared', 'linked'] as const).flatMap(form => (['normal', 'compact', 'scoped', 'refused completion', 'refused scoped cleanup'] as const).map(writer => [local, form, writer] as const))))('rejects views captured between conversion reservation and preference commit (local proof: %s, %s, %s)', async (local, form, writer) => {
    // The approved fresh-view rule includes observations captured inside the conversion, not just before it.
    const { storage, proofKey } = await prepareSharedLegacy(local)
    if (form === 'linked') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey) throw new DOMException('Preference refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await markers.reload()).toBe(false) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    const legacy = storage.getItem(consentKey)!
    const previous = JSON.parse(storage.getItem(proofKey) ?? 'null')?.conversion
    markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    let held: ReturnType<typeof pauseNextConsentOpen> | undefined
    let viewed: Promise<void> | undefined
    let captured = false
    let refuseFirst = writer === 'compact'
    let reserved: string | undefined
    let committed: string | undefined
    const peer = new RoomReadMarkers(dependencies, () => focused)
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === proofKey && refuseFirst) { refuseFirst = false; throw new DOMException('First write refused', 'SecurityError') }
        if (name === proofKey && captured && ((writer === 'refused completion' && JSON.parse(value).conversion !== reserved) || (writer === 'refused scoped cleanup' && JSON.parse(value).input === undefined))) throw new DOMException('Completion refused', 'SecurityError')
        if (name === consentKey && !captured && JSON.parse(base.getItem(proofKey) ?? 'null')?.conversion !== previous && base.getItem(consentKey) === legacy) {
          captured = true
          reserved = JSON.parse(base.getItem(proofKey)!).conversion
          held = pauseNextConsentOpen()
          markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
          viewed = markers.viewed(roomJid, rows[1])
        }
        base.setItem(name, value)
        if (name === consentKey && captured && committed === undefined) {
          committed = base.getItem(consentKey)!
          base.setItem(consentKey, legacy)
        }
      }
      : Reflect.get(base, key, base) }))
    try {
      if (writer === 'scoped' || writer === 'refused scoped cleanup') expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(writer === 'scoped')
      else if (writer === 'compact') expect(await peer.setRoomEnabled(replayFixture.room, false)).toBe(false)
      else expect(await peer.reload()).toBe(true)
      expect(captured).toBe(true)
      expect(committed).toBeDefined()
      expect(JSON.parse(committed!).version).toBe(3)
      await viewed
      expect(send).toHaveBeenCalledTimes(1)
      vi.stubGlobal('localStorage', storage)
      if (writer === 'scoped' || (writer === 'refused scoped cleanup' && form === 'shared')) storage.setItem(consentKey, committed!)
      held?.release()
      expect(await markers.reload()).toBe(true)
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); held?.release(); await viewed; await markers.reload(); peer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['normal', 'compact', 'scoped'] as const).map(writer => [local, writer] as const)))('admits a fresh view after committed conversion without another proof write (local proof: %s, %s)', async (local, writer) => {
    // A pending phase must end at commit, not make ordinary sharing depend on a later migration.
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const peer = new RoomReadMarkers(dependencies, () => focused)
    let refuseFirst = writer === 'compact'
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === proofKey && refuseFirst) { refuseFirst = false; throw new DOMException('First write refused', 'SecurityError') } base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      if (writer === 'scoped') expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(true)
      else if (writer === 'compact') expect(await peer.setRoomEnabled(replayFixture.room, false)).toBe(false)
      else expect(await peer.reload()).toBe(true)
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === proofKey) throw new DOMException('Further proof writes refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); await markers.reload(); peer.cancelPending() }
  })

  it.each([false, true].flatMap(local => [false, true].map(erased => [local, erased] as const)))('retries refused completion without rewriting confirmed choices or recreating erased proof (local proof: %s, erased: %s)', async (local, erased) => {
    // Refused completion cannot authorize a view or undo a later erasure; successful retry preserves the committed choice.
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const peer = new RoomReadMarkers(dependencies, () => focused)
    let reserved: string | undefined
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === proofKey) {
          const token = JSON.parse(value).conversion as string | undefined
          if (token?.startsWith('!')) reserved = token
          else if (reserved) throw new DOMException('Completion refused', 'SecurityError')
        }
        base.setItem(name, value)
      }
      : Reflect.get(base, key, base) }))
    try {
      expect(await peer.reload()).toBe(true)
      const committed = storage.getItem(consentKey)
      const proof = JSON.parse(storage.getItem(proofKey)!)
      markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await markers.viewed(roomJid, rows[1])
      expect(await markers.reload()).toBe(false)
      expect(send).toHaveBeenCalledTimes(1)
      vi.stubGlobal('localStorage', storage)
      if (erased) expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
      expect(await markers.reload()).toBe(true)
      if (erased) {
        expect(storage.getItem(consentKey)).toBeNull()
        expect(storage.getItem(proofKey)).toBeNull()
        expect(markers.isEnabledFor(roomJid)).toBe(false)
      } else {
        expect(storage.getItem(consentKey)).toBe(committed)
        const completed = JSON.parse(storage.getItem(proofKey)!)
        expect(completed).toEqual({ ...proof, conversion: expect.any(String) })
        expect(completed.conversion).not.toBe(proof.conversion)
        expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
      }
      markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(erased ? 1 : 2)
    } finally { vi.stubGlobal('localStorage', storage); await markers.reload(); peer.cancelPending() }
  })

  it.each((['normal', 'compact', 'completion recovery'] as const).flatMap(writer => (['target', 'storage', 'discovery retry'] as const).map(held => [writer, held] as const)))('rejects a view whose preference and token reads straddle conversion (%s, %s)', async (writer, held) => {
    // The approved fresh-view rule needs one stable snapshot, including when conversion finishes between its reads.
    const { storage, proofKey } = await prepareSharedLegacy(false, [roomJid])
    const legacy = storage.getItem(consentKey)!
    const keys = [consentKey, migrationKey, proofKey, `${ROOM_READ_MARKERS_STORAGE_KEY}:clear-generation`]
    const peer = new RoomReadMarkers(dependencies, () => focused)
    if (writer === 'completion recovery') {
      let reserved: string | undefined
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === proofKey) { const token = JSON.parse(value).conversion as string; if (token?.startsWith('!')) reserved = token; else if (reserved) throw new DOMException('Completion refused', 'SecurityError') } base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try { expect(await peer.reload()).toBe(true) }
      finally { vi.stubGlobal('localStorage', storage) }
    }
    const before = keys.map(key => storage.getItem(key))
    const writes: [string, string][] = []
    let refuseFirst = writer === 'compact'
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === proofKey && refuseFirst) { refuseFirst = false; throw new DOMException('First write refused', 'SecurityError') } base.setItem(name, value); if (keys.includes(name)) writes.push([name, value]) }
      : Reflect.get(base, key, base) }))
    try {
      if (writer === 'compact') expect(await peer.setRoomEnabled(replayFixture.room, false)).toBe(false)
      else expect(await peer.reload()).toBe(true)
    } finally { vi.stubGlobal('localStorage', storage) }
    expect(writes.some(([name]) => name === proofKey)).toBe(true)
    keys.forEach((key, index) => before[index] === null ? storage.removeItem(key) : storage.setItem(key, before[index]!))
    if (writer === 'completion recovery') storage.setItem(consentKey, legacy)
    const migration = pauseNextConsentOpen()
    const converting = markers.reload()
    await migration.ready
    markers.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    let reads = 0
    let crossed = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => {
        const value = base.getItem(name)
        // Consent eligibility and replay ownership read first; the third preference read captures the focused-view boundary.
        if (name === consentKey && ++reads === 3) {
          crossed = true
          for (const [target, replacement] of writes) base.setItem(target, replacement)
          base.setItem(consentKey, legacy)
        }
        return value
      }
      : Reflect.get(base, key, base) }))
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    let reached!: () => void
    const ready = new Promise<void>(resolve => { reached = resolve })
    let publication: ReturnType<typeof pauseNextConsentOpen> | undefined
    if (held !== 'discovery retry') stores.room.getMessageByArchiveId = vi.fn(async (_room: string, id: string) => {
      if (held === 'storage' && !publication) publication = pauseNextConsentOpen()
      reached()
      if (held === 'target') await blocked
      return rows.find(row => row.stanzaId === id) ?? null
    })
    if (held === 'discovery retry') {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      iq.mockRejectedValueOnce(new Error('Discovery timeout')).mockImplementation(async () => disco())
    }
    const viewed = markers.viewed(roomJid, rows[1])
    try {
      if (held !== 'discovery retry') {
        await Promise.race([viewed, ready.then(() => held === 'storage' ? publication!.ready : undefined)])
        release(); publication?.release()
      }
      await viewed
      expect(crossed).toBe(true)
      if (held === 'discovery retry') {
        await vi.advanceTimersToNextTimerAsync()
        await markers.viewed(roomJid, rows[1], () => false)
      }
      expect(send).toHaveBeenCalledTimes(1)
      vi.stubGlobal('localStorage', storage)
      migration.release()
      await converting
      await markers.reload()
      iq.mockReset().mockImplementation(async () => disco())
      stores.room.getMessageByArchiveId = vi.fn(async (_room: string, id: string) => rows.find(row => row.stanzaId === id) ?? null)
      await markers.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { vi.stubGlobal('localStorage', storage); release(); publication?.release(); migration.release(); await converting; await viewed; await markers.reload(); peer.cancelPending() }
  })

  it.each([false, true].flatMap(local => (['normal', 'scoped'] as const).map(writer => [local, writer] as const)))('does not commit conversion when its durable boundary cannot be saved (local proof: %s, %s)', async (local, writer) => {
    const { storage, proofKey } = await prepareSharedLegacy(local)
    const legacy = storage.getItem(consentKey)
    const previous = JSON.parse(storage.getItem(proofKey) ?? 'null')?.conversion
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === proofKey && JSON.parse(value).conversion !== previous) throw new DOMException('Boundary refused', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await (writer === 'normal' ? markers.reload() : clearRoomReadMarkersLocalData('another@localhost'))).toBe(false)
      expect(storage.getItem(consentKey)).toBe(legacy)
      expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
    } finally { await markers.reload(); vi.stubGlobal('localStorage', storage) }
    expect(await markers.reload()).toBe(true)
    expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
  })

  it.each(['absent', 'reserved', 'linked'] as const)('writes only needed continuity proof during scoped conversion (%s)', async state => {
    const storage = localStorage
    const proofKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid, replayFixture.room] }))
    if (state !== 'absent') {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey) throw new DOMException('Preference refused', 'SecurityError'); base.setItem(name, value) }
        : Reflect.get(base, key, base) }))
      try {
        if (state === 'reserved') expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
        else expect(await markers.setRoomEnabled(roomJid, false)).toBe(false)
      } finally { vi.stubGlobal('localStorage', storage) }
    }
    const before = JSON.parse(storage.getItem(proofKey) ?? 'null')?.conversion
    const legacy = storage.getItem(consentKey)
    const inputAtCommit: unknown[] = []
    const writes: string[] = []
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if ([consentKey, proofKey, migrationKey].includes(name)) writes.push(name); if (name === consentKey) inputAtCommit.push(JSON.parse(storage.getItem(proofKey)!).input); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    try {
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(true)
      const converted = JSON.parse(storage.getItem(proofKey)!).conversion
      expect(converted).toEqual(expect.any(String))
      expect(converted).not.toBe(before)
      expect(writes).toEqual([proofKey, consentKey, migrationKey, proofKey])
      if (state === 'linked') expect(inputAtCommit).toEqual([legacy])
      expect(markers.isEnabledFor(replayFixture.room)).toBe(true)
      expect(markers.isEnabledFor(roomJid)).toBe(state !== 'linked')
    } finally { vi.stubGlobal('localStorage', storage) }
    const converted = JSON.parse(storage.getItem(proofKey)!).conversion
    expect(await markers.setRoomEnabled(replayFixture.room, false)).toBe(true)
    expect(JSON.parse(storage.getItem(proofKey)!).conversion).toBe(converted)
  })

  it.each(['choice', 'revoked choice', 'migration'] as const)('does not authorize On when only its first %s write survives', async kind => {
    if (kind === 'choice') expect(await markers.setRoomEnabled(roomJid, false)).toBe(true)
    else if (kind === 'revoked choice') {
      expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
      const storage = localStorage
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey || (name === migrationKey && value.startsWith('!'))) throw new DOMException('Write denied', 'SecurityError'); base.setItem(name, value) }
        : key === 'removeItem' ? (name: string) => { if (name === consentKey) throw new DOMException('Removal denied', 'SecurityError'); base.removeItem(name) } : Reflect.get(base, key, base) }))
      try { expect(await markers.setRoomEnabled(roomJid, false)).toBe(false) } finally { vi.stubGlobal('localStorage', storage) }
    } else localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const storage = localStorage
    let first = true
    let refused = false
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === migrationKey && first) { first = false; base.setItem(name, value); return }
        if (name === consentKey || (kind === 'migration' && name === `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'continuity'])}`)) { refused = true; throw new DOMException('Consent write denied', 'SecurityError') }
        if (name === migrationKey && refused) throw new DOMException('Rollback denied', 'SecurityError')
        base.setItem(name, value)
      } : key === 'removeItem' ? (name: string) => { if (name === consentKey) throw new DOMException('Rollback denied', 'SecurityError'); base.removeItem(name) }
      : Reflect.get(base, key, base) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    fresh.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    try {
      expect(kind !== 'migration' ? await markers.setRoomEnabled(roomJid, true) : await markers.reload()).toBe(false)
      await fresh.reload()
      await fresh.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
      expect(fresh.isEnabledFor(roomJid)).toBe(false)
    } finally { fresh.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it.each([['scoped', false], ['scoped', true], ['full', false], ['full', true]] as const)('removes permission but retains the import barrier when %s clear cannot replace an On fence (sealed: %s)', async (kind, sealed) => {
    if (sealed) expect(await clearRoomReadMarkersLocalData(null, true)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const historical = JSON.parse(localStorage.getItem(migrationKey)!)
    delete historical.revoked
    historical.rooms = [roomJid]
    localStorage.setItem(migrationKey, JSON.stringify(historical))
    const barrier = localStorage.getItem(migrationKey)
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === migrationKey || name === ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation') throw new DOMException('Barrier replacement denied', 'SecurityError'); base.setItem(name, value) }
      : Reflect.get(base, key, base) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    fresh.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    try {
      expect(await clearRoomReadMarkersLocalData(jid, kind === 'full')).toBe(false)
      expect(storage.getItem(consentKey)).toBeNull()
      expect(storage.getItem(migrationKey)).toBe(barrier)
      await fresh.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
      expect(fresh.isEnabledFor(roomJid)).toBe(false)
    } finally { fresh.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it.each((['room', 'all', 'migration', 'save'] as const).flatMap(mode => ['opening On', 'legacy import'].map(input => [mode, input] as const)))('keeps failed %s cleanup non-authorizing without losing legacy or ordering barriers (%s)', async (mode, input) => {
    const legacy = JSON.stringify({ enabled: true, rooms: [roomJid] })
    localStorage.setItem(consentKey, legacy)
    const opening = input === 'opening On' ? pauseNextConsentOpen() : undefined
    const delayed = opening ? markers.setRoomEnabled(roomJid, true) : undefined
    if (opening) await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    try {
      if (mode === 'room' || mode === 'all') { await next.reload(); expect(next.isEnabledFor(roomJid)).toBe(true) }
      let first = mode === 'migration' || mode === 'save'
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'setItem'
        ? (name: string, value: string) => {
          if (name === migrationKey && first) { first = false; base.setItem(name, value); return }
          if (name === migrationKey || name === consentKey) throw new DOMException('Save denied', 'SecurityError')
          base.setItem(name, value)
        } : Reflect.get(base, key, base) }))
      expect(mode === 'room' ? await next.setRoomEnabled(roomJid, false) : mode === 'all' ? await next.setEnabled(false) : mode === 'migration' ? await next.reload() : await next.setRoomEnabled(replayFixture.room, true)).toBe(false)
    } finally { vi.stubGlobal('localStorage', storage); storage.setItem(consentKey, legacy); opening?.release(); next.cancelPending() }
    const completed = await delayed
    if (input === 'opening On') expect(completed).toBe(false)
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    fresh.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    try {
      await fresh.reload()
      await fresh.viewed(roomJid, rows[1])
      if (input === 'legacy import') expect(send).not.toHaveBeenCalled()
      if (input === 'legacy import') expect(fresh.isEnabledFor(roomJid)).toBe(false)
      expect(storage.getItem(migrationKey)).not.toBeNull()
    } finally { fresh.cancelPending() }
  })

  it.each(['room', 'all'] as const)('keeps a failed legacy-start %s Off stronger than background conversion without discarding an independent choice', async mode => {
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const opening = pauseNextConsentOpen(true)
    const pending = mode === 'room' ? markers.setRoomEnabled(roomJid, false) : markers.setEnabled(false)
    await opening.ready
    const next = new RoomReadMarkers(dependencies, () => focused)
    try {
      await next.reload()
      expect(next.isEnabledFor(roomJid)).toBe(true)
      expect(await next.setRoomEnabled(replayFixture.room, true)).toBe(true)
    } finally { opening.release(); next.cancelPending() }
    expect(await pending).toBe(false)
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try { expect(fresh.isEnabledFor(roomJid)).toBe(false); expect(fresh.isEnabledFor(replayFixture.room)).toBe(true) }
    finally { fresh.cancelPending() }
  })

  it('blocks outgoing publication while all-Off captures rooms after an initial read refusal', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
    const unknown = new RoomReadMarkers(dependencies, () => focused)
    const storage = localStorage
    let first = true
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (base, key) => key === 'getItem'
      ? (name: string) => { if (first && name === consentKey) { first = false; throw new DOMException('Read refused', 'SecurityError') }; return base.getItem(name) }
      : Reflect.get(base, key, base) }))
    const opening = pauseNextConsentOpen()
    const pending = unknown.setEnabled(false)
    await opening.ready
    unknown.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    try {
      await unknown.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(1)
    } finally { opening.release(); vi.stubGlobal('localStorage', storage) }
    try {
      expect(await pending).toBe(true)
      expect(await unknown.setRoomEnabled(roomJid, true)).toBe(true)
      await unknown.viewed(roomJid, rows[1])
      expect(send).toHaveBeenCalledTimes(2)
    } finally { unknown.cancelPending() }
  })

  it.each(['room', 'all'] as const)('records failed %s revocation even when a legacy overwrite already hides the room', async mode => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const opening = pauseNextConsentOpen()
    const delayed = markers.setRoomEnabled(roomJid, true)
    await opening.ready
    localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
    vi.mocked(idbConnection.openIndexedDB).mockRejectedValueOnce(new DOMException('Storage denied', 'SecurityError'))
    try { expect(mode === 'all' ? await markers.setEnabled(false) : await markers.setRoomEnabled(roomJid, false)).toBe(false) }
    finally { opening.release() }
    expect(await delayed).toBe(false)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { await observer.reload(); expect(observer.isEnabledFor(roomJid)).toBe(false) }
    finally { observer.cancelPending() }
  })

  it.each(['room', 'all'] as const)('preserves legacy-start %s Off through an unrelated account clear', async mode => {
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const opening = pauseNextConsentOpen()
    const pending = mode === 'all' ? markers.setEnabled(false) : markers.setRoomEnabled(roomJid, false)
    await opening.ready
    try { expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(true) }
    finally { opening.release() }
    expect(await pending).toBe(true)
    const observer = new RoomReadMarkers(dependencies, () => focused)
    try { expect(observer.isEnabledFor(roomJid)).toBe(false) } finally { observer.cancelPending() }
  })

  it.each([false, true])('does not reimport a stale legacy opt-in after clearing (all accounts: %s)', async allAccounts => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(await clearRoomReadMarkersLocalData(jid, allAccounts)).toBe(true)
    expect(localStorage.getItem(consentKey)).toBeNull()
    expect(localStorage.getItem(migrationKey)).toBeNull()
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      await fresh.reload()
      expect(fresh.isEnabledFor(roomJid)).toBe(false)
      await fresh.viewed(roomJid, rows[1])
      expect(send).not.toHaveBeenCalled()
    } finally { fresh.cancelPending() }
  })

  it('preserves an unaffected account’s effective legacy consent before sealing legacy import', async () => {
    const other = 'other@localhost'
    const key = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([other, 'consent'])}`
    localStorage.setItem(key, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    expect(await clearRoomReadMarkersLocalData(jid)).toBe(true)
    account = other
    expect(markers.isEnabledFor(roomJid)).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  it.each([false, true])('merges saved rooms after a background read recovers (another runtime converts: %s)', async otherConverts => {
    const kept = 'kept@conference.localhost'
    const other = 'other@conference.localhost'
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [kept] }))
    const db = globalThis.indexedDB
    vi.stubGlobal('indexedDB', undefined)
    expect(await markers.reload()).toBe(false)
    vi.stubGlobal('indexedDB', db)
    if (otherConverts) {
      const next = new RoomReadMarkers(dependencies, () => focused)
      try { await next.reload() } finally { next.cancelPending() }
    }
    expect(await markers.setRoomEnabled(other, true)).toBe(true)
    expect(markers.getConsent().rooms).toEqual([kept, other])
  })

  it.each(['consent', 'migration'] as const)('erases its account even when another legacy conversion is refused (%s), without damaging the other choice', async failure => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, captured.row)
    const other = 'other@localhost'
    const otherKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([other, 'consent'])}`
    const otherFence = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([other, 'migration'])}`
    const saved = JSON.stringify({ enabled: true, rooms: [roomJid] })
    localStorage.setItem(otherKey, saved)
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === (failure === 'consent' ? otherKey : otherFence)) throw new DOMException('Quota exhausted', 'QuotaExceededError'); target.setItem(name, value) }
      : Reflect.get(target, key, target) }))
    expect(await clearRoomReadMarkersLocalData(jid)).toBe(false)
    for (const kind of ['consent', 'watermarks', 'migration']) expect(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, kind])}`)).toBeNull()
    if (failure === 'consent') expect(storage.getItem(otherKey)).toBe(saved)
    else expect(JSON.parse(storage.getItem(otherKey)!).rooms).toEqual([roomJid])
    expect(storage.getItem(otherFence)).toBeNull()
    vi.stubGlobal('localStorage', storage)
    account = other
    await markers.reload()
    expect(markers.isEnabledFor(roomJid)).toBe(true)
  })

  it.each([['scoped', false], ['scoped', true], ['full', false], ['full', true]] as const)('retains an import barrier after refused %s replacement (old exception: %s)', async (kind, exception) => {
    const captured = useCapturedSelfReading()
    expect(await clearRoomReadMarkersLocalData(null, true)).toBe(true)
    const prefix = ROOM_READ_MARKERS_STORAGE_KEY + ':'
    const guard = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
      .find(key => key.startsWith(prefix) && !key.slice(prefix.length).startsWith('['))!
    localStorage.removeItem(guard)
    const old = JSON.stringify({ enabled: true, rooms: [roomJid] })
    localStorage.setItem(consentKey, old)
    const storage = localStorage
    if (exception) {
      vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
        ? (name: string, value: string) => { if (name === consentKey) throw new DOMException('Quota exhausted', 'QuotaExceededError'); target.setItem(name, value) }
        : Reflect.get(target, key, target) }))
      expect(await clearRoomReadMarkersLocalData('other@localhost')).toBe(false)
      vi.stubGlobal('localStorage', storage)
    }
    const origin = markers.captureReplayBoundary()
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guard || (name === `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'migration'])}` && storage.getItem(consentKey) !== null)) throw new DOMException('Quota exhausted', 'QuotaExceededError'); target.setItem(name, value) }
      : Reflect.get(target, key, target) }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await clearRoomReadMarkersLocalData(jid, kind === 'full')).toBe(false)
      vi.stubGlobal('localStorage', storage)
      for (let stale = 0; stale < 2; stale++) {
        storage.setItem(consentKey, old)
        await fresh.reload()
        expect(fresh.isEnabledFor(roomJid)).toBe(false)
      }
      await fresh.receive(roomJid, captured.reflected, [], true, origin)
      expect(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)).toBeNull()
      expect(origin()).toBe(false)
      expect(await clearRoomReadMarkersLocalData(jid, kind === 'full')).toBe(true)
      for (const entry of ['consent', 'watermarks', 'migration']) expect(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, entry])}`)).toBeNull()
    } finally { fresh.cancelPending(); vi.stubGlobal('localStorage', storage) }
  })

  it.each(['scoped', 'full'] as const)('retains an existing seal when all barrier writes fail during %s clear', async kind => {
    expect(await clearRoomReadMarkersLocalData(null, true)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    localStorage.removeItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'migration'])}`)
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? () => { throw new DOMException('Storage denied', 'SecurityError') }
      : Reflect.get(target, key, target) }))
    expect(await clearRoomReadMarkersLocalData(jid, kind === 'full')).toBe(false)
    vi.stubGlobal('localStorage', storage)
    storage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try { await fresh.reload(); expect(fresh.isEnabledFor(roomJid)).toBe(false) }
    finally { fresh.cancelPending() }
  })

  it.each(['scoped', 'full'] as const)('rejects opening legacy On across a refused %s guard replacement', async kind => {
    expect(await clearRoomReadMarkersLocalData(null, true)).toBe(true)
    const prefix = ROOM_READ_MARKERS_STORAGE_KEY + ':'
    const guard = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
      .find(key => key.startsWith(prefix) && !key.slice(prefix.length).startsWith('['))!
    localStorage.removeItem(guard)
    localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
    const held = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await held.ready
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guard) throw new DOMException('Quota exhausted', 'QuotaExceededError'); target.setItem(name, value) }
      : Reflect.get(target, key, target) }))
    try {
      expect(await clearRoomReadMarkersLocalData(jid, kind === 'full')).toBe(false)
      expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    } finally { held.release() }
    expect(await pending).toBe(false)
    vi.stubGlobal('localStorage', storage)
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try { await fresh.reload(); expect(fresh.isEnabledFor(roomJid)).toBe(false); expect(fresh.isEnabledFor(replayFixture.room)).toBe(true) }
    finally { fresh.cancelPending() }
  })

  it('retries full sealing after freeing space and rejects an unlisted opening On', async () => {
    const prefix = ROOM_READ_MARKERS_STORAGE_KEY + ':'
    const guard = prefix + 'clear-generation'
    const otherConsent = `${prefix}${JSON.stringify(['other@localhost', 'consent'])}`
    localStorage.setItem(otherConsent, JSON.stringify({ enabled: true, rooms: [replayFixture.room] }))
    const held = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await held.ready
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (name: string, value: string) => {
        if (name === guard && target.getItem(otherConsent) !== null) throw new DOMException('Quota exhausted', 'QuotaExceededError')
        target.setItem(name, value)
      } : Reflect.get(target, key, target) }))
    let cleared: boolean
    try {
      expect(storage.getItem(consentKey)).toBeNull()
      cleared = await clearRoomReadMarkersLocalData(null, true)
    } finally { vi.stubGlobal('localStorage', storage); held.release() }
    expect(await pending).toBe(false)
    expect(cleared).toBe(true)
    expect(markers.isEnabledFor(roomJid)).toBe(false)
  })

  it.each([['scoped', 'opening On'], ['full', 'opening On'], ['scoped', 'own replay'], ['full', 'own replay']] as const)('keeps the %s fallback epoch after fresh choice and a legacy overwrite for %s', async (kind, work) => {
    const captured = useCapturedSelfReading()
    localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
    const origin = markers.captureReplayBoundary()
    const held = pauseNextConsentOpen()
    const pending = markers.setRoomEnabled(roomJid, true)
    await held.ready
    const storage = localStorage
    const guard = ROOM_READ_MARKERS_STORAGE_KEY + ':clear-generation'
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === guard) throw new DOMException('Quota exhausted', 'QuotaExceededError'); target.setItem(name, value) }
      : Reflect.get(target, key, target) }))
    let watermark: string | null
    try {
      expect(await clearRoomReadMarkersLocalData(jid, kind === 'full')).toBe(false)
      expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
      expect(await markers.setEnabled(false)).toBe(true)
      expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
      localStorage.setItem(consentKey, JSON.stringify({ enabled: false, rooms: [] }))
      await markers.receive(roomJid, captured.reflected, [], true, origin)
      watermark = storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)
    } finally { vi.stubGlobal('localStorage', storage); held.release() }
    const result = await pending
    if (work === 'opening On') expect(result).toBe(false)
    else expect(watermark).toBeNull()
  })

  it.each(['scoped', 'full'] as const)('reports total barrier write denial during %s erasure', async kind => {
    const captured = useCapturedSelfReading()
    const old = JSON.stringify({ enabled: true, rooms: [roomJid] })
    localStorage.setItem(consentKey, old)
    await markers.receive(roomJid, captured.reflected)
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? () => { throw new DOMException('Storage denied', 'SecurityError') }
      : Reflect.get(target, key, target) }))
    expect(await clearRoomReadMarkersLocalData(jid, kind === 'full')).toBe(false)
    expect(storage.getItem(consentKey)).toBeNull()
    expect(storage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)).toBeNull()
  })

  it.each([0, 2])('keeps the erased account out of legacy import after partial clearing (survivor format: %s)', async format => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const other = 'other@localhost'
    const otherKey = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([other, 'consent'])}`
    const old = JSON.stringify(format === 0 ? { enabled: true, rooms: [roomJid] } : { version: 2, rooms: [roomJid] })
    localStorage.setItem(otherKey, old)
    const storage = localStorage
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (name: string, value: string) => { if (name === otherKey) throw new DOMException('Quota exhausted', 'QuotaExceededError'); target.setItem(name, value) }
      : Reflect.get(target, key, target) }))
    expect(await clearRoomReadMarkersLocalData(jid)).toBe(false)
    vi.stubGlobal('localStorage', storage)
    localStorage.setItem(consentKey, JSON.stringify({ enabled: true, rooms: [roomJid] }))
    const fresh = new RoomReadMarkers(dependencies, () => focused)
    try {
      await fresh.reload()
      expect(fresh.isEnabledFor(roomJid)).toBe(false)
      account = other
      await fresh.reload()
      expect(fresh.isEnabledFor(roomJid)).toBe(true)
      expect(await fresh.setRoomEnabled(roomJid, false)).toBe(true)
      localStorage.setItem(otherKey, old)
      await fresh.reload()
      expect(fresh.isEnabledFor(roomJid)).toBe(false)
    } finally { fresh.cancelPending() }
  })

  it.each(['view', 'pointer'] as const)('rechecks the current %s at the held publication boundary', async change => {
    const captured = useCapturedSelfReading(replayFixture)
    const newest = capturedRoomReading({ ...replayFixture, message: replayFixture.newest }).row
    rows = [captured.row, newest]
    room.readPointer = makeReadPointer(newest, 'room')
    markers.recordArchiveOrder(replayFixture.room, rows.map(row => row.stanzaId!))
    iq.mockImplementation(async () => parse(replayFixture.disco))
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    let visible = true
    const held = await holdConsentStorage()
    const queued = held.next()
    const pending = markers.viewed(replayFixture.room, newest, () => visible)
    await queued
    if (change === 'view') visible = false
    else room.readPointer = makeReadPointer(captured.row, 'room')
    await held.release()
    await pending
    expect(send).not.toHaveBeenCalled()
    expect(localStorage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)).toBeNull()
    visible = true
    room.readPointer = makeReadPointer(newest, 'room')
    await markers.viewed(replayFixture.room, newest, () => visible)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not persist an own replay without an authenticated account', async () => {
    const captured = useCapturedSelfReading()
    account = ''
    setStorageScopeJid(null)
    await markers.receive(roomJid, captured.reflected)
    expect(localStorage.length).toBe(0)
    expect(send).not.toHaveBeenCalled()
  })

  it.each([['viewed', false], ['self', false], ['viewed', true], ['self', true]] as const)('merges durable watermarks for %s without storage events (erased map: %s)', async (writer, erased) => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const other = capturedRoomReading(replayFixture)
    const otherRoom = createMockRoom(replayFixture.room, { nickname: 'Alice', joined: true, isJoining: false,
      occupants: new Map([
        ['Alice', { ...room.occupants.get('Alice')!, occupantId: other.actor }],
        ['Bob', { ...room.occupants.get('Bob')!, occupantId: other.author }],
      ]) })
    const otherDeps: ModuleDependencies = { ...dependencies, stores: { ...stores, room: { ...stores.room,
      getRoom: id => id === replayFixture.room ? otherRoom : room,
      getMessageByArchiveId: async () => other.row,
    } }, sendIQ: async () => parse(replayFixture.disco) }
    const peer = new RoomReadMarkers(otherDeps, () => focused)
    const watermark = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    try {
      if (!erased) markers.getConsent()
      await peer.receive(replayFixture.room, other.reflected)
      const otherSaved = JSON.parse(localStorage.getItem(watermark)!).sent[replayFixture.room]
      expect(otherSaved.archiveId).toBe(other.row.stanzaId)
      if (erased) {
        markers.getConsent()
        vi.resetModules()
        const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
        expect(await clearOtherRuntime(jid)).toBe(true)
        expect(await peer.setRoomEnabled(roomJid, true)).toBe(true)
      }
      if (writer === 'viewed') await markers.viewed(roomJid, captured.row)
      else await markers.receive(roomJid, captured.reflected)
      const sent = JSON.parse(localStorage.getItem(watermark)!).sent
      expect(sent[roomJid].archiveId).toBe(capturedTarget)
      if (erased) expect(sent[replayFixture.room]).toBeUndefined()
      else expect(sent[replayFixture.room]).toEqual(otherSaved)
    } finally { peer.cancelPending() }
  })

  it.each(['focus', 'consent', 'clear'] as const)('does not record an unattempted send when %s changes before the storage turn', async change => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const held = await holdConsentStorage()
    const queued = held.next()
    const pending = markers.viewed(roomJid, captured.row)
    await queued
    if (change === 'focus') focused = false
    let revoke: Promise<boolean> | undefined
    if (change === 'consent') revoke = markers.setRoomEnabled(roomJid, false)
    if (change === 'clear') {
      vi.resetModules()
      const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
      // Direct fallback lets erasure finish while the earlier storage turn is held.
      const backend = globalThis.indexedDB
      vi.stubGlobal('indexedDB', undefined)
      try { expect(await clearOtherRuntime(jid, true)).toBe(false) } finally { vi.stubGlobal('indexedDB', backend) }
    }
    await held.release()
    await pending
    if (revoke) await revoke
    expect(send).not.toHaveBeenCalled()
    expect(localStorage.getItem(`${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`)).toBeNull()
  })

  it('starts dispatch with its durable write rather than cancelling a saved row at transaction completion', async () => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const storage = localStorage
    const watermark = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem'
      ? (name: string, value: string) => { target.setItem(name, value); if (name === watermark) queueMicrotask(() => { focused = false }) }
      : Reflect.get(target, key, target) }))
    await markers.viewed(roomJid, captured.row)
    expect({ sent: send.mock.calls.length, watermark: JSON.parse(storage.getItem(watermark)!).sent[roomJid].archiveId })
      .toEqual({ sent: 1, watermark: capturedTarget })
    focused = true
    await markers.viewed(roomJid, captured.row)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('orders own watermark writes with clearing through the same storage scope', async () => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const storage = await holdConsentStorage()
    const queued = storage.next().then(() => 'queued')
    const incoming = markers.receive(roomJid, captured.reflected)
    const watermark = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    try {
      const first = await Promise.race([queued, incoming.then(() => 'completed')])
      expect(localStorage.getItem(watermark)).toBeNull()
      expect(first).toBe('queued')
    } finally { await storage.release() }
    await incoming
    expect(JSON.parse(localStorage.getItem(watermark)!).sent[roomJid].archiveId).toBe(capturedTarget)
    expect(send).not.toHaveBeenCalled()
  })

  it.each([[false, false], [false, true], [true, false], [true, true]])('does not recreate a cleared watermark from a held self-marker (all accounts: %s, archived: %s)', async (allAccounts, archived) => {
    const captured = useCapturedSelfReading()
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, captured.row)
    expect(send).toHaveBeenCalledTimes(1)
    send.mockClear()
    vi.resetModules()
    const { clearRoomReadMarkersLocalData: clearOtherRuntime } = await import('./RoomReadMarkers')
    let started!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    stores.room.getMessageByArchiveId = vi.fn(async () => { started(); await held; return captured.row })
    const unsubscribe = markers.subscribe(() => { markers.getConsent() })
    const incoming = markers.receive(roomJid, captured.reflected, [], archived)
    await ready
    try {
      expect(await clearOtherRuntime(jid, allAccounts)).toBe(true)
      window.dispatchEvent(new StorageEvent('storage', { key: consentKey, newValue: null }))
    } finally { release() }
    await incoming
    unsubscribe()
    const watermark = `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}`
    expect(localStorage.getItem(watermark)).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it('does not erase legacy choices when background conversion cannot open coordination storage', async () => {
    const saved = JSON.stringify({ enabled: true, rooms: [roomJid] })
    localStorage.setItem(consentKey, saved)
    vi.stubGlobal('indexedDB', undefined)
    expect(await markers.reload()).toBe(false)
    expect(localStorage.getItem(consentKey)).toBe(saved)
    expect(markers.isEnabledFor(roomJid)).toBe(false)
  })

  it.each(['absent', 'rejected'] as const)('keeps current saved consent untouched during a refresh with %s coordination access', async failure => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const saved = localStorage.getItem(consentKey)
    if (failure === 'absent') vi.stubGlobal('indexedDB', undefined)
    else vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new DOMException('Storage denied', 'SecurityError') })
    const unsubscribe = markers.subscribe(() => { markers.getConsent() })
    try {
      window.dispatchEvent(new StorageEvent('storage', { key: `${ROOM_READ_MARKERS_STORAGE_KEY}:${JSON.stringify([jid, 'watermarks'])}` }))
      await markers.reload()
      expect(localStorage.getItem(consentKey)).toBe(saved)
      expect(markers.isEnabledFor(roomJid)).toBe(true)
    } finally { unsubscribe() }
  })

  it('saves the room choice without Web Locks', async () => {
    vi.stubGlobal('navigator', {})
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    expect(markers.isEnabledFor(roomJid)).toBe(true)
    expect(await markers.setRoomEnabled(roomJid, false)).toBe(true)
    expect(markers.isEnabledFor(roomJid)).toBe(false)
  })

  it('keeps this client opted out when storage refuses both the write and removal of an older consent', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const storage = localStorage
    const refuse = () => { throw new DOMException('Storage unavailable', 'SecurityError') }
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) =>
      key === 'setItem' || key === 'removeItem' ? refuse : Reflect.get(target, key, target) }))
    expect(await markers.setEnabled(false)).toBe(false)
    await markers.reload()
    expect(markers.getConsent()).toEqual({ enabled: false, rooms: [] })
    await markers.viewed(roomJid, rows[1])
    expect(send).not.toHaveBeenCalled()
  })


  it('refreshes a cached send watermark on connection takeover before the other tab’s storage event', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    const otherTab = new RoomReadMarkers(dependencies, () => focused)
    otherTab.recordArchiveOrder(roomJid, rows.map(row => row.stanzaId!))
    await otherTab.viewed(roomJid, rows[1])
    const connection = {} as ReturnType<ModuleDependencies['getXmpp']>
    dependencies.getXmpp = () => connection
    await markers.viewed(roomJid, rows[0])
    expect(send).toHaveBeenCalledTimes(1)
  })


  it('reuses a completed walk for different candidates and resumes at its cursor when fresh order evidence arrives', async () => {
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    markers = new RoomReadMarkers(dependencies, () => focused)
    const collectors = new Map<string, (stanza: Element) => void>()
    dependencies.registerMAMCollector = (id, collector) => { collectors.set(id, collector); return () => { collectors.delete(id) } }
    const cursors: string[] = []
    const firstTail = 'archive-after-watermark'
    iq.mockImplementation(async request => {
      if (request.getChild('query', 'http://jabber.org/protocol/disco#info')) return disco()
      const query = request.getChild('query', 'urn:xmpp:mam:2')!
      cursors.push(query.getChild('set', 'http://jabber.org/protocol/rsm')!.getChildText('after')!)
      const id = cursors.length === 1 ? firstTail : 'archive-new-tail'
      collectors.get(query.attrs.queryid)!(xml('message', { from: roomJid }, xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: query.attrs.queryid, id },
        xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, xml('message', { type: 'groupchat', from: `${roomJid}/Bob` })))))
      return xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('last', {}, id))))
    })
    await markers.viewed(roomJid, rows[0])
    const older = message('archive-older', 500)
    rows.push(older)
    await markers.viewed(roomJid, older)
    expect(cursors).toEqual([rows[1].stanzaId])
    markers.recordArchiveOrder(roomJid, [rows[0].stanzaId!, older.stanzaId!])
    await markers.viewed(roomJid, older)
    expect(cursors).toEqual([rows[1].stanzaId, firstTail])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('does not recreate a discovery observation after an unseen durable edit and cover', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const captured = useCapturedSelfReading(replayFixture)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    let visible = true
    iq.mockRejectedValueOnce(new Error('Discovery timeout'))
      .mockImplementation(async () => { visible = false; return parse(replayFixture.disco) })
    await markers.viewed(replayFixture.room, captured.row, () => visible)
    const peer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await peer.setRoomEnabled(fixture.room, true)).toBe(true)
      await vi.advanceTimersToNextTimerAsync()
      visible = false
      // An invalid repeated notification joins pending work without authorizing a fresh view.
      await markers.viewed(replayFixture.room, captured.row, () => visible)
      expect(send).not.toHaveBeenCalled()
      visible = true
      iq.mockImplementation(async () => parse(replayFixture.disco))
      await markers.viewed(replayFixture.room, captured.row, () => visible)
      expect(send).toHaveBeenCalledTimes(1)
    } finally { peer.cancelPending() }
  })

  it('accepts a fresh view after another runtime replaces the queued generation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const captured = useCapturedSelfReading(replayFixture)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    iq.mockRejectedValueOnce(new Error('Discovery timeout')).mockImplementation(async () => parse(replayFixture.disco))
    await markers.viewed(replayFixture.room, captured.row, () => true)
    localStorage.removeItem(consentKey)
    const peer = new RoomReadMarkers(dependencies, () => focused)
    try {
      expect(await peer.setRoomEnabled(replayFixture.room, true)).toBe(true)
      vi.setSystemTime(Date.now() + ROOM_MARKER_DISCOVERY_RETRY_DELAYS[0])
      await markers.viewed(replayFixture.room, captured.row, () => true)
      expect(send).toHaveBeenCalledTimes(1)
    } finally { peer.cancelPending() }
  })

  it('retries the original discovery generation without recapturing it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const captured = useCapturedSelfReading(replayFixture)
    expect(await markers.setRoomEnabled(replayFixture.room, true)).toBe(true)
    const boundary = vi.spyOn(markers, 'captureReplayBoundary')
    iq.mockRejectedValueOnce(new Error('Discovery timeout')).mockImplementation(async () => parse(replayFixture.disco))
    let published!: () => void
    const wire = new Promise<void>(resolve => { published = resolve })
    send.mockImplementation(async (_stanza, beforeWrite) => { beforeWrite?.(); published() })
    await markers.viewed(replayFixture.room, captured.row, () => true)
    await vi.advanceTimersToNextTimerAsync()
    await wire
    expect(send).toHaveBeenCalledTimes(1)
    expect(boundary).toHaveBeenCalledTimes(1)
  })

  it.each(['normal', 'early timer', 'backward wall clock'] as const)('retains badges and retries discovery with %s without another presence', async clock => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await markers.receive(roomJid, marker('archive-a'))
    const display = markers.readers(roomJid, rows[0])
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    iq.mockRejectedValueOnce(new Error('Discovery timeout'))
    markers.observe(xml('presence', { from: `${roomJid}/Bob` }))
    await markers.viewed(roomJid, rows[1])
    const beforeRetry = iq.mock.calls.length
    expect(markers.eligible(roomJid)).toBe(false)
    expect(markers.readers(roomJid, rows[0])).toBe(display)
    expect(markers.showsBadges(roomJid)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    expect(iq).toHaveBeenCalledTimes(beforeRetry)
    let published!: () => void
    const wire = new Promise<void>(resolve => { published = resolve })
    send.mockImplementation(async (_stanza, beforeWrite) => { beforeWrite?.(); published() })
    if (clock === 'early timer') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ROOM_MARKER_DISCOVERY_RETRY_DELAYS[0] - 1)
    if (clock === 'backward wall clock') vi.setSystemTime(Date.now() - ROOM_MARKER_DISCOVERY_RETRY_DELAYS.at(-1)!)
    await vi.advanceTimersToNextTimerAsync()
    expect(iq).toHaveBeenCalledTimes(beforeRetry + 1)
    await wire
    expect(send).toHaveBeenCalledTimes(1)
    expect(markers.eligible(roomJid)).toBe(true)
  })


  it('shares an in-flight order walk across concurrent candidates from the same starting position', async () => {
    markers = new RoomReadMarkers(dependencies, () => focused)
    await markers.receive(roomJid, marker(rows[1].stanzaId!), [], true)
    const older = message('archive-older', 500)
    rows.push(older)
    dependencies.registerMAMCollector = () => () => {}
    let answer!: (value: Element) => void
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    let probes = 0
    const end = () => xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' }))
    iq.mockImplementation(async request => {
      if (request.getChild('query', 'http://jabber.org/protocol/disco#info')) return disco()
      if (++probes === 1) return new Promise(resolve => { answer = resolve; started() })
      return end()
    })
    const first = markers.receive(roomJid, marker(rows[0].stanzaId!), [], true)
    await ready
    const second = markers.receive(roomJid, marker(older.stanzaId!), [], true)
    // Let this arrival batch reach its asynchronous lookups before answering
    // the held archive request; no timed retry or arbitrary sleep is involved.
    await new Promise<void>(resolve => setImmediate(resolve))
    answer(end())
    await Promise.all([first, second])
    expect(probes).toBe(1)
  })

  it('does not spend a fresh capped walk on every marker in one archived page', async () => {
    markers = new RoomReadMarkers(dependencies, () => focused)
    const newest = rows[1]
    await markers.receive(roomJid, marker(newest.stanzaId!), [], true)
    const older = Array.from({ length: 51 }, (_, index) => message(`older-${index}`, 1000 - index))
    rows = [...older, newest]
    markers.recordArchiveOrder(roomJid, older.map(row => row.stanzaId!))
    const collectors = new Map<string, (stanza: Element) => void>()
    dependencies.registerMAMCollector = (id, collector) => { collectors.set(id, collector); return () => { collectors.delete(id) } }
    let probes = 0
    iq.mockImplementation(async request => {
      if (request.getChild('query', 'http://jabber.org/protocol/disco#info')) return disco()
      const query = request.getChild('query', 'urn:xmpp:mam:2')!
      const id = `following-${++probes}`
      collectors.get(query.attrs.queryid)!(xml('message', { from: roomJid }, xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: query.attrs.queryid, id },
        xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, xml('message', { type: 'groupchat', from: `${roomJid}/Bob` })))))
      return xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'false' },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('last', {}, id))))
    })
    for (const row of older) await markers.receive(roomJid, marker(row.stanzaId!), [], true)
    expect(probes).toBe(ROOM_MARKER_ORDER_PAGE_LIMIT)
    expect(markers.readers(roomJid, newest)).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
  })


  it('keeps the shared completed walk reusable after adding a direct forward shortcut', async () => {
    room.occupants.set('Jules', { nick: 'Jules', occupantId: 'jules-id', role: 'participant', affiliation: 'member' })
    iq.mockResolvedValue(disco(features, room.occupants.size))
    const next = message('archive-newest', 3000)
    rows.push(next)
    markers = new RoomReadMarkers(dependencies, () => focused)
    await markers.receive(roomJid, marker(rows[1].stanzaId!))
    await markers.receive(roomJid, marker(rows[1].stanzaId!, 'jules-id', 'Jules'))
    const collectors = new Map<string, (stanza: Element) => void>()
    dependencies.registerMAMCollector = (id, collector) => { collectors.set(id, collector); return () => { collectors.delete(id) } }
    const cursors: string[] = []
    iq.mockImplementation(async request => {
      const query = request.getChild('query', 'urn:xmpp:mam:2')!
      const after = query.getChild('set', 'http://jabber.org/protocol/rsm')!.getChildText('after')!
      cursors.push(after)
      const page = after === rows[1].stanzaId ? ['archive-middle', next.stanzaId!] : []
      for (const id of page) collectors.get(query.attrs.queryid)!(xml('message', { from: roomJid }, xml('result', { xmlns: 'urn:xmpp:mam:2', queryid: query.attrs.queryid, id },
        xml('forwarded', { xmlns: 'urn:xmpp:forward:0' }, xml('message', { type: 'groupchat', from: `${roomJid}/Bob` })))))
      return xml('iq', { type: 'result', from: roomJid }, xml('fin', { xmlns: 'urn:xmpp:mam:2', complete: 'true' },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('last', {}, page.at(-1) ?? ''))))
    })
    await markers.receive(roomJid, marker(next.stanzaId!))
    await markers.receive(roomJid, marker(rows[0].stanzaId!, 'jules-id', 'Jules'))
    expect(cursors).toEqual([rows[1].stanzaId])
  })


  it('does not reuse an old discovery backoff after local data is cleared and a fresh view opts in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    iq.mockRejectedValueOnce(new Error('Discovery unavailable'))
    await markers.viewed(roomJid, rows[1])
    await clearRoomReadMarkersLocalData(jid)
    expect(await markers.setRoomEnabled(roomJid, true)).toBe(true)
    await markers.viewed(roomJid, rows[1])
    expect(send).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

})
