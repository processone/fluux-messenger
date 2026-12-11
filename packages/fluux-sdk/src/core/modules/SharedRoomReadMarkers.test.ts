import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { client, jid, xml, type Element } from '@xmpp/client'
import { parse } from 'ltx'
import type { ModuleDependencies } from './BaseModule'
import { createPresenceReader } from '../presenceReader'
import { SharedRoomReadMarkers } from './SharedRoomReadMarkers'
import * as coordination from './roomReadConsentStorage'
import * as legacyConsent from './RoomReadMarkers'
import { ROOM_READ_PREFERENCE_NS } from './RoomReadPreference'
import { RoomReadMarkers, ROOM_READ_MARKERS_STORAGE_KEY, clearRoomReadMarkersLocalData, retireRoomReadMarkersConsent, captureRoomReadErasure } from './RoomReadMarkers'
import { ROOM_READ_SUPPRESSION_PREFIX } from './RoomReadConsentController'
import { PUBSUB, NODE, creation, isolatedStorageFixture, room } from './fixtures/roomReadPreferenceServer'
import replay from './fixtures/roomReadReplay.json'
import subscriptionCapture from './fixtures/roomReadSubscription.json'
import { createMockStores, createMockRoom } from '../test-utils'
import { parseMessageContent } from './messagingUtils'
import { getResource } from '../jid'
import { makeReadPointer } from '../../stores/shared/readPointer'
import type { RoomMessage } from '../types'

// Intent: shared account consent replaces local grants without erasing sent
// positions; actual marker sends and first publication require fresh authority.
const instances: RoomReadMarkers[] = []
beforeEach(() => { localStorage.clear(); vi.stubGlobal('crypto', webcrypto) })
afterEach(() => { for (const instance of instances.splice(0)) instance.cancelPending(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const key = (account: string, kind: string) => ROOM_READ_MARKERS_STORAGE_KEY + ':' + JSON.stringify([account, kind])
const denial = (account: string) => ROOM_READ_SUPPRESSION_PREFIX + JSON.stringify([account, room])
function setup(resource = 'first', respond: (iq: Element) => Promise<Element> | Element = () => { throw new Error('Unavailable transport') }, account: string | (() => string | null) = 'alice@localhost', stores: ModuleDependencies['stores'] = null) {
  const wire: Element[] = []
  const transport = client({ service: 'ws://127.0.0.1:5287/ws', domain: 'localhost', username: 'alice' })
  const deps: ModuleDependencies = {
    stores, presence: createPresenceReader(), getCurrentJid: () => typeof account === 'function' ? account() : account + '/' + resource, getXmpp: () => transport,
    emit: () => {}, emitSDK: () => {}, sendStanza: async () => {},
    sendIQ: async iq => { wire.push(iq); return respond(iq) },
  }
  const markers = new SharedRoomReadMarkers(deps)
  instances.push(markers)
  return { markers, deps, wire }
}

function replayWatermark() {
  const message = parse(replay.message)
  const archiveId = message.getChild('stanza-id', 'urn:xmpp:sid:0')!.attrs.id
  return JSON.stringify({ sent: { [replay.room]: { row: { id: message.attrs.id, stanzaId: archiveId }, archiveId } } })
}
function profileSnapshot() {
  const values = new Map<string, string | null>()
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key !== null) values.set(key, localStorage.getItem(key))
  }
  return values
}
function store(key: string, value: string | null) {
  if (value === null) localStorage.removeItem(key)
  else localStorage.setItem(key, value)
}

describe('shared marker integration', () => {
  // Intent: a presence change in the room never drops a view during the account consent
  // read that confirms permission just before sending.
  it('sends the viewed position after a presence during the consent read', async () => {
    // The shared module reads window focus itself; this suite has no window to focus.
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true })
    const server = isolatedStorageFixture()
    const packet = parse(replay.message)
    const row: RoomMessage = { type: 'groupchat', roomJid: room, id: packet.attrs.id, from: `${room}/${getResource(packet.attrs.from)}`, originId: undefined,
      stanzaId: packet.getChild('stanza-id', 'urn:xmpp:sid:0')!.attrs.id, occupantId: packet.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id,
      nick: getResource(packet.attrs.from)!, body: packet.getChildText('body')!, timestamp: new Date(1000), isOutgoing: false }
    const joined = createMockRoom(room, { nickname: 'Alice', joined: true, isJoining: false, readPointer: makeReadPointer(row, 'room'),
      occupants: new Map([['Alice', { nick: 'Alice', occupantId: 'alice-id', role: 'participant', affiliation: 'member' }],
        [row.nick, { nick: row.nick, occupantId: row.occupantId, role: 'participant', affiliation: 'member' }]]) })
    joined.readPointer = makeReadPointer(row, 'room')
    const stores = createMockStores()
    stores.room.getRoom = vi.fn(() => joined)
    stores.room.getAllRoomMessages = vi.fn(() => [{ jid: room, messages: [row] }])
    const disco = parse(replay.disco)
    disco.attrs.from = room
    disco.getChild('query', 'http://jabber.org/protocol/disco#info')!.getChild('x', 'jabber:x:data')!.getChildren('field')
      .find((entry: Element) => entry.attrs.var === 'muc#roominfo_occupants')!.getChild('value')!.children = ['2']
    let duringConsentRead: (() => void) | undefined
    const { markers, deps } = setup('first', iq => {
      if (iq.getChild('query', 'http://jabber.org/protocol/disco#info')) return disco
      const change = duringConsentRead
      duringConsentRead = undefined
      change?.()
      return server.respond(iq)
    }, 'alice@localhost', stores)
    const send = vi.fn<ModuleDependencies['sendStanza']>(async (_stanza, beforeWrite) => { beforeWrite?.() })
    deps.sendStanza = send
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const presence = vi.fn(() => { markers.observe(xml('presence', { from: row.from })) })
    duringConsentRead = presence
    await markers.viewed(room, row)
    expect(presence).toHaveBeenCalledOnce()
    expect(send.mock.calls.map(([stanza]) => stanza.getChild('displayed', 'urn:xmpp:chat-markers:0')!.attrs.id)).toEqual([row.stanzaId])
  })

  // Intent: a read marker received while the window is away is kept and shown when the
  // window's return interrupts its room check; a reconnect still discards it.
  it.each([['return to the window', 1], ['reconnect', 0]] as const)('after a %s during its room check, shows %i received reader', async (boundary, shown) => {
    const server = isolatedStorageFixture()
    const packet = parse(replay.message)
    const row: RoomMessage = { type: 'groupchat', roomJid: room, id: packet.attrs.id, from: `${room}/${getResource(packet.attrs.from)}`, originId: undefined,
      stanzaId: packet.getChild('stanza-id', 'urn:xmpp:sid:0')!.attrs.id, occupantId: packet.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id,
      nick: getResource(packet.attrs.from)!, body: packet.getChildText('body')!, timestamp: new Date(1000), isOutgoing: false }
    const joined = createMockRoom(room, { nickname: 'Alice', joined: true, isJoining: false,
      occupants: new Map([['Alice', { nick: 'Alice', occupantId: 'alice-id', role: 'participant', affiliation: 'member' }],
        [row.nick, { nick: row.nick, occupantId: row.occupantId, role: 'participant', affiliation: 'member' }]]) })
    const stores = createMockStores()
    stores.room.getRoom = vi.fn(() => joined)
    stores.room.getAllRoomMessages = vi.fn(() => [{ jid: room, messages: [row] }])
    const disco = parse(replay.disco)
    disco.attrs.from = room
    disco.getChild('query', 'http://jabber.org/protocol/disco#info')!.getChild('x', 'jabber:x:data')!.getChildren('field')
      .find((entry: Element) => entry.attrs.var === 'muc#roominfo_occupants')!.getChild('value')!.children = ['2']
    // Only the first room check is held; any later one is answered at once.
    let interrupted: (() => void) | undefined, started!: () => void, checks = 0
    const asked = new Promise<void>(resolve => { started = resolve })
    const { markers } = setup('first', iq => {
      if (!iq.getChild('query', 'http://jabber.org/protocol/disco#info')) return server.respond(iq)
      if (checks++) return disco
      started()
      return new Promise<Element>(resolve => { interrupted = () => resolve(disco) })
    }, 'alice@localhost', stores)
    const received = markers.receive(room, xml('message', { from: row.from, type: 'groupchat' },
      xml('displayed', { xmlns: 'urn:xmpp:chat-markers:0', id: row.stanzaId! }),
      xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: row.occupantId! })))
    await asked
    await (boundary === 'reconnect' ? markers.invalidateSession() : markers.refreshForegroundConsent())
    interrupted!()
    await received
    expect(checks).toBe(1 + shown)
    expect(markers.readers(room, row)).toHaveLength(shown)
  })

  // Intent: the local-erasure rule expires pre-clear work even before first upgrade retirement establishes an identity.
  it.each(['native', 'v1', 'v2', 'cold'].flatMap(profile => ['refresh', 'on', 'off'].map(mode => [mode, profile] as const)))('binds first queued %s retirement to its original profile (%s)', async (mode, profile) => {
    const server = isolatedStorageFixture()
    let unavailable = false
    const retire = legacyConsent.retireRoomReadMarkersConsent, coordinate = coordination.withConsentStorage
    let armed = true, retiring = false, reached!: () => void, release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    vi.spyOn(legacyConsent, 'retireRoomReadMarkersConsent').mockImplementation((account, current) => {
      retiring = true
      return retire(account, current)
    })
    vi.spyOn(coordination, 'withConsentStorage').mockImplementation(async <T>(action: () => T, onStarted?: () => void): Promise<T> => {
      if (armed && retiring) { armed = false; reached(); await held }
      return coordinate(action, onStarted)
    })
    const { markers, deps, wire } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return server.respond(iq)
    })
    if (profile === 'native') {
      const legacy = new RoomReadMarkers(deps); instances.push(legacy)
      expect(await legacy.setRoomEnabled(room, true)).toBe(true)
    } else if (profile !== 'cold') localStorage.setItem(key('alice@localhost', 'consent'),
      JSON.stringify(profile === 'v1' ? { enabled: true, rooms: [room] } : { version: 2, rooms: [room] }))
    const older = mode === 'refresh' ? markers.refreshConsent(room) : markers.setRoomEnabled(room, mode === 'on')
    let newer: Promise<boolean> | undefined
    try {
      await started
      localStorage.clear()
      await retire('alice@localhost', () => true)
      const recreated = new RoomReadMarkers(deps); instances.push(recreated)
      expect(await recreated.setRoomEnabled(room, false)).toBe(true)
      if (mode === 'off') {
        const write = localStorage.setItem.bind(localStorage)
        vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
          if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) throw new DOMException('Storage refused', 'QuotaExceededError')
          write(key, value)
        })
        unavailable = true
        newer = markers.setRoomEnabled(room, false)
      }
      const after = profileSnapshot(), requests = wire.length
      release(); await older; await newer
      if (mode !== 'off') {
        expect(profileSnapshot()).toEqual(after)
        expect(wire).toHaveLength(requests)
      }
      expect(wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)
        ?.getChild('item')?.getChild('setting')?.attrs.value === 'on')).toHaveLength(0)
      if (mode === 'off') {
        unavailable = false
        expect(await setup('later', server.respond).markers.setRoomEnabled(room, true)).toBe(true)
        await markers.refreshConsent(room)
        expect(markers.sharingState(room)).toMatchObject({ enabled: false, error: 'local' })
      }
    } finally { release(); await older; await newer }
  })

  // Intent: identity-less erasure must prevent On publication independently of local snapshot equality.
  it.each(['v1', 'v2', 'cold'] as const)('does not publish older On after erasing an identity-less %s profile', async profile => {
    if (profile !== 'cold') localStorage.setItem(key('alice@localhost', 'consent'),
      JSON.stringify(profile === 'v1' ? { enabled: true, rooms: [room] } : { version: 2, rooms: [room] }))
    const server = isolatedStorageFixture(), coordinate = coordination.withConsentStorage
    let armed = true, reached!: () => void, release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    vi.spyOn(coordination, 'withConsentStorage').mockImplementation(async <T>(action: () => T, onStarted?: () => void): Promise<T> => {
      if (armed) { armed = false; reached(); await held }
      return coordinate(action, onStarted)
    })
    const { markers, wire } = setup('first', server.respond)
    const older = markers.setRoomEnabled(room, true)
    try {
      await started
      localStorage.clear()
      await retireRoomReadMarkersConsent('alice@localhost', () => true)
      release(); await older
      expect(wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)
        ?.getChild('item')?.getChild('setting')?.attrs.value === 'on')).toHaveLength(0)
    } finally { release(); await older }
  })

  // Intent: binding the first profile must preserve fresh On for every supported legacy input.
  it.each(['v1', 'v2', 'cold'] as const)('preserves a fresh On from identity-less %s input', async profile => {
    if (profile !== 'cold') localStorage.setItem(key('alice@localhost', 'consent'),
      JSON.stringify(profile === 'v1' ? { enabled: true, rooms: [room] } : { version: 2, rooms: [room] }))
    const server = isolatedStorageFixture(), { markers, wire } = setup('first', server.respond)
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    expect(wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)
      ?.getChild('item')?.getChild('setting')?.attrs.value === 'on')).toHaveLength(1)
  })

  // Intent: inability to bind cold work cannot erase a newer memory-only Off or authorize On.
  it('retains a failed cold Off when its birth witness cannot be stored', async () => {
    const server = isolatedStorageFixture()
    let unavailable = true
    const { markers } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return server.respond(iq)
    })
    const writes = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('Storage refused', 'QuotaExceededError') })
    try {
      expect(await markers.setRoomEnabled(room, false)).toBe(false)
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, error: 'local', saving: false })
      expect(await markers.setRoomEnabled(room, true)).toBe(false)
    } finally { writes.mockRestore() }
    unavailable = false
    expect(await setup('later', server.respond).markers.setRoomEnabled(room, true)).toBe(true)
    await markers.refreshConsent(room)
    expect(markers.sharingState(room)).toMatchObject({ enabled: false, error: 'local' })
  })

  // Intent: clearing a previously identity-less account invalidates its birth witness even when the shared stamp is refused.
  it('erases cold birth ownership by account without erasing another account', async () => {
    const alice = captureRoomReadErasure('alice@localhost'), bob = captureRoomReadErasure('bob@localhost')
    expect(alice()).toBe(false)
    expect(bob()).toBe(false)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === legacyConsent.ROOM_READ_MARKERS_CLEAR_GENERATION_KEY) throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    try { expect(await clearRoomReadMarkersLocalData('alice@localhost')).toBe(false) } finally { refused.mockRestore() }
    expect(alice()).toBe(true)
    expect(bob()).toBe(false)
  })

  // Intent: a verified account-local clear expires publication even without a shared stamp or delivered event.
  it.each(['direct', 'retired replacement', 'restriction', 'restriction replacement', 'restriction interim replacement', 'restriction all-Off', 'restriction all-Off replacement', 'unverified'] as const)('keeps held publication tied to verified scoped erasure (%s)', async replacement => {
    const server = isolatedStorageFixture()
    let hold = false, reached!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { reached = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const { markers, wire, deps } = setup('first', async iq => {
      const result = server.respond(iq)
      if (hold && iq.getChild('pubsub', `${PUBSUB}#owner`)?.getChild('configure', `${PUBSUB}#owner`)) {
        hold = false; reached(); await held
      }
      return result
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const publications = () => wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)
      ?.getChild('item')?.getChild('setting')?.attrs.value === 'on').length
    const before = publications()
    hold = true
    const saving = markers.setRoomEnabled(room, true)
    try {
      await started
      let refuseFence = true
      const keyForFence = key('alice@localhost', 'migration'), keyForRestriction = key('alice@localhost', 'restriction')
      const other = captureRoomReadErasure('bob@localhost')
      const write = localStorage.setItem.bind(localStorage)
      const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (key === legacyConsent.ROOM_READ_MARKERS_CLEAR_GENERATION_KEY
          || refuseFence && (replacement.startsWith('restriction') || replacement === 'unverified') && key === keyForFence
          || replacement === 'unverified' && key === keyForRestriction) throw new DOMException('Storage refused', 'QuotaExceededError')
        write(key, value)
      })
      try {
        vi.resetModules()
        const sibling = await import('./RoomReadMarkers')
        if (replacement.includes('interim')) {
          refuseFence = false
          const native = new sibling.RoomReadMarkers(deps); instances.push(native)
          expect(await native.setRoomEnabled(room, true)).toBe(true)
          refuseFence = true
        }
        expect(await sibling.clearRoomReadMarkersLocalData('alice@localhost')).toBe(false)
        if (replacement.includes('all-Off')) {
          refuseFence = false
          const beforeFence = localStorage.getItem(keyForFence)
          const legacy = new sibling.RoomReadMarkers(deps); instances.push(legacy)
          expect(await legacy.setEnabled(false)).toBe(true)
          const after: { epoch: string; generation: string } = JSON.parse(localStorage.getItem(keyForFence) ?? 'null')
          expect(after.epoch).not.toBe(beforeFence)
          expect(JSON.parse(after.generation)[2]).toBe(beforeFence)
        }
        if (replacement.endsWith('replacement')) {
          refuseFence = false
          const legacy = new sibling.RoomReadMarkers(deps); instances.push(legacy)
          expect(await legacy.setRoomEnabled(room, true)).toBe(true)
          expect(await sibling.retireRoomReadMarkersConsent('alice@localhost', () => true)).toBe(true)
        }
      } finally { refused.mockRestore() }
      release(); await saving
      expect(publications()).toBe(before + (replacement === 'unverified' ? 1 : 0))
      expect(other()).toBe(false)
    } finally { release(); await saving }
  })

  // Intent: fallback erasure retires old memory Off, not an Off born after that erasure.
  it.each(['old', 'new'].flatMap(age => ['fence', 'restriction', 'restriction all-Off'].map(boundary => [age, boundary] as const)))('handles %s memory Off through delayed refused-stamp clear events (%s)', async (age, boundary) => {
    const server = isolatedStorageFixture()
    let unavailable = false, refuseStamp = false
    const { markers, deps } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return server.respond(iq)
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX) || refuseStamp && (key === legacyConsent.ROOM_READ_MARKERS_CLEAR_GENERATION_KEY || boundary.startsWith('restriction') && key === ROOM_READ_MARKERS_STORAGE_KEY + ':' + JSON.stringify(['alice@localhost', 'migration'])))
        throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    try {
      if (age === 'old') { unavailable = true; expect(await markers.setRoomEnabled(room, false)).toBe(false); unavailable = false }
      const before = profileSnapshot()
      refuseStamp = true
      vi.resetModules()
      const sibling = await import('./RoomReadMarkers')
      expect(await sibling.clearRoomReadMarkersLocalData('alice@localhost')).toBe(false)
      refuseStamp = false
      const after = profileSnapshot()
      if (age === 'new') { unavailable = true; expect(await markers.setRoomEnabled(room, false)).toBe(false); unavailable = false }
      if (boundary.includes('all-Off')) {
        const legacy = new sibling.RoomReadMarkers(deps); instances.push(legacy)
        expect(await legacy.setEnabled(false)).toBe(true)
      }
      for (const key of new Set([...before.keys(), ...after.keys()])) {
        const oldValue = before.get(key) ?? null, newValue = after.get(key) ?? null
        if (oldValue !== newValue) window.dispatchEvent(new StorageEvent('storage', { key, oldValue, newValue }))
      }
      await markers.refreshForegroundConsent()
      expect(markers.isEnabledFor(room)).toBe(age === 'old')
      if (age === 'new') expect(markers.sharingState(room).error).toBe('local')
    } finally { refused.mockRestore() }
  })

  // Intent: a restriction already present at a newer Off boundary cannot become another erasure when its fence is restored.
  it('does not reclassify an existing restriction when an ordinary fence recovery makes it valid again', async () => {
    const isolated = isolatedStorageFixture()
    const { markers, deps } = setup('first', iq => isolated.respond(iq))
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const older = captureRoomReadErasure('alice@localhost'), other = captureRoomReadErasure('bob@localhost')
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
      if (name === legacyConsent.ROOM_READ_MARKERS_CLEAR_GENERATION_KEY || name === key('alice@localhost', 'migration'))
        throw new DOMException('Storage refused', 'QuotaExceededError')
      write(name, value)
    })
    try {
      vi.resetModules()
      const sibling = await import('./RoomReadMarkers')
      expect(await sibling.clearRoomReadMarkersLocalData('alice@localhost')).toBe(false)
    } finally { refused.mockRestore() }
    const clearedFence = localStorage.getItem(key('alice@localhost', 'migration'))
    expect(clearedFence).not.toBeNull()
    const native = new RoomReadMarkers(deps); instances.push(native)
    expect(await native.setRoomEnabled(room, true)).toBe(true)
    const newer = captureRoomReadErasure('alice@localhost')
    store(key('alice@localhost', 'migration'), clearedFence)
    expect(newer()).toBe(false)
    expect(older()).toBe(true)
    expect(other()).toBe(false)
  })

  // Intent: reserve reader-line space across focus only for rooms that could
  // already show readers, and release it if the transport is invalidated.
  it('reserves foreground presentation only for opted-in rooms on the same transport', async () => {
    const server = isolatedStorageFixture()
    let hold = false, reached!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { reached = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const { markers } = setup('first', async iq => {
      const response = server.respond(iq)
      if (hold && iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB)) {
        reached(); await held
      }
      return response
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    await markers.setRoomEnabled(replay.room, false)
    expect(markers.sharingState(replay.room)).toMatchObject({ enabled: false, server: 'off' })
    hold = true
    await markers.suspendViewing()
    const returning = markers.refreshForegroundConsent()
    try {
      await started
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, foregroundPending: true })
      expect(markers.sharingState(replay.room)).toMatchObject({ enabled: false, server: 'unknown' })
      expect(markers.sharingState(replay.room)).not.toHaveProperty('foregroundPending')
      await markers.invalidateSession()
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, server: 'unknown' })
      expect(markers.sharingState(room)).not.toHaveProperty('foregroundPending')
    } finally { release(); await returning }
  })

  // Intent: the fresh-return rule cannot borrow a background read begun after blur.
  it.each(['storage', 'reload'] as const)('keeps held %s refresh separate from a real return', async trigger => {
    const server = isolatedStorageFixture()
    let reads = 0, hold = false, reached!: () => void, release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    const { markers } = setup('first', async iq => {
      const response = server.respond(iq)
      if (iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB)) {
        reads++
        if (hold) { hold = false; reached(); await held }
      }
      return response
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const unsubscribe = markers.subscribe(() => {})
    await markers.suspendViewing()
    reads = 0; hold = true
    let background: Promise<boolean> | undefined, returning: Promise<void> | undefined
    try {
      if (trigger === 'reload') background = markers.reload()
      else window.dispatchEvent(new StorageEvent('storage', { key: key('alice@localhost', 'consent') }))
      await started
      server.respond(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
        xml('publish', { node: NODE }, xml('item', { id: JSON.stringify([room, 'read-position']) },
          xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room, key: 'read-position', value: 'off' }))))))
      returning = markers.refreshForegroundConsent()
      await vi.waitFor(() => expect(reads).toBe(2))
      await returning
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, server: 'off' })
      release(); await background
      expect(markers.isEnabledFor(room)).toBe(false)
    } finally { release(); await background; await returning; unsubscribe() }
  })

  // Intent: the fresh-return rule expires background work that has not reached its read before an actual return.
  it('does not resume a background retirement in the next return lifetime', async () => {
    const server = isolatedStorageFixture()
    let reads = 0
    const { markers } = setup('first', iq => {
      if (iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB)) reads++
      return server.respond(iq)
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    await markers.suspendViewing()
    let armed = true, reached!: () => void, release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    const coordinate = coordination.withConsentStorage
    vi.spyOn(coordination, 'withConsentStorage').mockImplementation(async <T>(action: () => T, onStarted?: () => void): Promise<T> => {
      if (armed) { armed = false; reached(); await held }
      return coordinate(action, onStarted)
    })
    reads = 0
    const background = markers.reload()
    try {
      await started
      server.respond(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
        xml('publish', { node: NODE }, xml('item', { id: JSON.stringify([room, 'read-position']) },
          xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room, key: 'read-position', value: 'off' }))))))
      await markers.refreshForegroundConsent()
      release(); await background
      expect(reads).toBe(1)
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, server: 'off' })
    } finally { release(); await background }
  })

  // Intent: the local-erasure rule drops the named inactive account's readers/order, not another account's snapshots or server choice.
  it.each(['inactive', 'signed out', 'local inactive', 'fallback inactive', 'fallback signed out', 'restriction inactive', 'restriction signed out', 'restriction retired inactive', 'restriction all-Off inactive'] as const)('purges scoped sibling snapshots while %s', async state => {
    const stores = createMockStores(), packet = parse(replay.message), reflected = parse(replay.marker)
    const parsed = parseMessageContent({ messageEl: packet, body: packet.getChildText('body')!, expectedStanzaIdBy: replay.room })
    const ownNick = getResource(reflected.attrs.from)!, author = packet.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id
    const row: RoomMessage = { type: 'groupchat', roomJid: replay.room, id: packet.attrs.id, stanzaId: parsed.stanzaId, originId: parsed.originId,
      from: packet.attrs.from, nick: getResource(packet.attrs.from)!, occupantId: author,
      body: parsed.processedBody, timestamp: parsed.timestamp, isOutgoing: false }
    if (!row.stanzaId) throw new Error('Replay fixture requires its archive identity')
    stores.room.getRoom.mockReturnValue(createMockRoom(replay.room, { nickname: ownNick, joined: true,
      isPrivate: true, isNonAnonymous: true, occupants: new Map([
        [ownNick, { nick: ownNick, occupantId: reflected.getChild('occupant-id', 'urn:xmpp:occupant-id:0')!.attrs.id, role: 'participant', affiliation: 'member' }],
        [row.nick, { nick: row.nick, occupantId: author, role: 'participant', affiliation: 'member' }],
      ]) }))
    stores.room.getMessageByArchiveId.mockResolvedValue(row)
    stores.room.getAllRoomMessages.mockReturnValue([{ jid: replay.room, messages: [row] }])
    let identity: string | null = 'alice@localhost/first'
    const servers = { alice: isolatedStorageFixture(), bob: isolatedStorageFixture(false, 'bob@localhost') }
    const { markers, wire, deps } = setup('first', iq => iq.getChild('pubsub')
      ? (identity?.startsWith('bob@') ? servers.bob : servers.alice).respond(iq) : parse(replay.disco), () => identity, stores)
    const latest = parse(replay.newest), latestContent = parseMessageContent({ messageEl: latest, body: latest.getChildText('body')!, expectedStanzaIdBy: replay.room })
    const newest: RoomMessage = { ...row, id: latest.attrs.id, stanzaId: latestContent.stanzaId, originId: latestContent.originId, body: latestContent.processedBody, timestamp: latestContent.timestamp }
    if (!newest.stanzaId) throw new Error('Replay fixture requires the newer archive identity')
    stores.room.getMessageByArchiveId.mockImplementation(async (_room, id) => id === newest.stanzaId ? newest : row)
    const peer = (target = row) => xml('message', { from: row.from, type: 'groupchat' },
      xml('displayed', { xmlns: 'urn:xmpp:chat-markers:0', id: target.stanzaId! }),
      xml('occupant-id', { xmlns: 'urn:xmpp:occupant-id:0', id: author }))
    const fill = async () => {
      expect(await markers.setRoomEnabled(replay.room, true)).toBe(true)
      expect(await markers.ensureEligible(replay.room)).toBe(true)
      markers.recordArchiveOrder(replay.room, replay.archive.map(raw => parse(raw).getChild('result', 'urn:xmpp:mam:2')!.attrs.id))
      await markers.receive(replay.room, peer(), [row, newest], false)
      expect(markers.readers(replay.room, row)).toHaveLength(1)
    }
    await fill()
    identity = 'bob@localhost/first'; await fill()
    const published = () => wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)).length
    const publications = published()
    const bob = markers.readers(replay.room, row)
    if (state.endsWith('signed out')) identity = null
    const changes: { key: string; oldValue: string | null; newValue: string | null }[] = []
    const prior = profileSnapshot()
    const originalWrite = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if ((state.startsWith('fallback') || state.startsWith('restriction')) && key === legacyConsent.ROOM_READ_MARKERS_CLEAR_GENERATION_KEY
        || state.startsWith('restriction') && key === ROOM_READ_MARKERS_STORAGE_KEY + ':' + JSON.stringify(['alice@localhost', 'migration']))
        throw new DOMException('Storage refused', 'QuotaExceededError')
      originalWrite(key, value)
    })
    try {
      if (state === 'local inactive') expect(await clearRoomReadMarkersLocalData('alice@localhost')).toBe(true)
      else {
        // Separate module state models the sibling without this realm's clear callbacks.
        vi.resetModules()
        const sibling = await import('./RoomReadMarkers')
        expect(await sibling.clearRoomReadMarkersLocalData('alice@localhost')).toBe(!state.startsWith('fallback') && !state.startsWith('restriction'))
      }
    } finally { refused.mockRestore() }
    const next = profileSnapshot()
    for (const key of new Set([...prior.keys(), ...next.keys()])) {
      const oldValue = prior.get(key) ?? null, newValue = next.get(key) ?? null
      if (oldValue !== newValue) changes.push({ key, oldValue, newValue })
    }
    if (state.startsWith('restriction')) expect(changes.every(change => change.key === key('alice@localhost', 'restriction'))).toBe(true)
    if (state.includes('retired') || state.includes('all-Off')) {
      identity = 'alice@localhost/first'
      const native = new RoomReadMarkers(deps); instances.push(native)
      if (state.includes('all-Off')) expect(await native.setEnabled(false)).toBe(true)
      else {
        expect(await native.setRoomEnabled(replay.room, true)).toBe(true)
        expect(await legacyConsent.retireRoomReadMarkersConsent('alice@localhost', () => true)).toBe(true)
      }
      identity = 'bob@localhost/first'
    }
    if (state.startsWith('fallback')) expect(changes.some(change => change.key === legacyConsent.ROOM_READ_MARKERS_CLEAR_GENERATION_KEY)).toBe(false)
    if (state !== 'local inactive') for (const change of changes) window.dispatchEvent(new StorageEvent('storage', change))
    identity = 'bob@localhost/first'
    expect(markers.readers(replay.room, row)).toEqual(bob)
    identity = 'alice@localhost/first'
    await markers.refreshConsent(replay.room)
    expect(markers.isEnabledFor(replay.room)).toBe(true)
    expect(await markers.ensureEligible(replay.room)).toBe(true)
    expect(markers.readers(replay.room, row)).toEqual([])
    await markers.receive(replay.room, peer(), [row, newest], false)
    await markers.receive(replay.room, peer(newest), [row, newest], false)
    expect(markers.readers(replay.room, row)).toHaveLength(1)
    expect(markers.readers(replay.room, newest)).toEqual([])
    identity = 'bob@localhost/first'
    await markers.refreshConsent(replay.room)
    expect(await markers.ensureEligible(replay.room)).toBe(true)
    await markers.receive(replay.room, peer(newest), [row, newest], false)
    expect(markers.readers(replay.room, newest)).toHaveLength(1)
    expect(published()).toBe(publications)
  })

  // Intent: each actual return requires new confirmation, even while the previous return is unfinished.
  it('starts fresh confirmation on a second return while the first reply is held', async () => {
    const server = isolatedStorageFixture()
    let release!: () => void, reached!: () => void, reads = 0, hold = false
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    const { markers } = setup('first', async iq => {
      const result = server.respond(iq)
      if (iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB)) {
        reads++
        if (hold) { hold = false; reached(); await held }
      }
      return result
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    reads = 0; hold = true
    const first = markers.refreshForegroundConsent()
    let second: Promise<void> | undefined
    try {
      await started
      await markers.suspendViewing()
      server.respond(xml('iq', { type: 'set' }, xml('pubsub', { xmlns: PUBSUB },
        xml('publish', { node: NODE }, xml('item', { id: JSON.stringify([room, 'read-position']) },
          xml('setting', { xmlns: ROOM_READ_PREFERENCE_NS, room, key: 'read-position', value: 'off' }))))))
      second = markers.refreshForegroundConsent()
      await vi.waitFor(() => expect(reads).toBe(2))
      await second
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, server: 'off' })
      release(); await first
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, server: 'off' })
    } finally { release(); await first; await second }
  })

  // Intent: recreating migration state must not hide a full clear from an older memory-only denial.
  it('retires older unsaved Off after a sibling recreates the cleared profile', async () => {
    const server = isolatedStorageFixture()
    let unavailable = false
    const { markers } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return server.respond(iq)
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    try {
      unavailable = true
      expect(await markers.setRoomEnabled(room, false)).toBe(false)
      unavailable = false
      localStorage.clear()
      await setup('second', server.respond).markers.refreshSession(false)
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
      await markers.refreshForegroundConsent()
      expect(markers.isEnabledFor(room)).toBe(true)
    } finally { refused.mockRestore() }
  })

  // Intent: ordinary older-client local edits are not account erasure and cannot remove failed shared Off.
  it.each([true, false, 'all off'] as const)('keeps unsaved Off through a legacy local choice (%s)', async choice => {
    const server = isolatedStorageFixture()
    let unavailable = false
    const { markers, deps } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return server.respond(iq)
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    try {
      unavailable = true
      expect(await markers.setRoomEnabled(room, false)).toBe(false)
      unavailable = false
      const legacy = new RoomReadMarkers(deps); instances.push(legacy)
      expect(await (choice === 'all off' ? legacy.setEnabled(false) : legacy.setRoomEnabled(room, choice))).toBe(true)
      await markers.refreshConsent(room)
      expect(markers.sharingState(room)).toMatchObject({ enabled: false, error: 'local' })
    } finally { refused.mockRestore() }
  })

  // Intent: post-clear work must not join a retirement belonging to the erased account lifetime.
  it('starts a new controller retirement instead of reusing pre-clear work', async () => {
    const server = isolatedStorageFixture()
    const retire = legacyConsent.retireRoomReadMarkersConsent, coordinate = coordination.withConsentStorage
    let armed = false, retiring = false, calls = 0, release!: () => void, reached!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    vi.spyOn(legacyConsent, 'retireRoomReadMarkersConsent').mockImplementation((account, current) => {
      calls++; retiring = true
      return retire(account, current)
    })
    vi.spyOn(coordination, 'withConsentStorage').mockImplementation(async <T>(action: () => T, onStarted?: () => void): Promise<T> => {
      if (armed && retiring) { armed = false; reached(); await held }
      return coordinate(action, onStarted)
    })
    const { markers } = setup('first', server.respond)
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    calls = 0; retiring = false; armed = true
    const old = markers.refreshConsent(room)
    let fresh: Promise<void> | undefined
    try {
      await started
      localStorage.clear()
      fresh = markers.refreshConsent(room)
      await vi.waitFor(() => expect(calls).toBe(2))
      await fresh
      expect(markers.isEnabledFor(room)).toBe(true)
      const after = profileSnapshot()
      release(); await old
      expect(profileSnapshot()).toEqual(after)
      expect(markers.isEnabledFor(room)).toBe(true)
    } finally { release(); await old; await fresh }
  })

  // Intent: neither controller caller may mutate new local data from a retirement queued before erasure.
  it.each(['refresh', 'save'].flatMap(mode => ['full', 'fallback', 'restriction', 'restriction all-Off'].map(scope => [mode, scope] as const)))('rejects controller %s retirement after %s erasure', async (mode, scope) => {
    const server = isolatedStorageFixture()
    const retire = legacyConsent.retireRoomReadMarkersConsent, coordinate = coordination.withConsentStorage
    let armed = false, retiring = false, release!: () => void, reached!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    vi.spyOn(legacyConsent, 'retireRoomReadMarkersConsent').mockImplementation((account, current) => {
      retiring = true
      return retire(account, current)
    })
    vi.spyOn(coordination, 'withConsentStorage').mockImplementation(async <T>(action: () => T, onStarted?: () => void): Promise<T> => {
      if (armed && retiring) { armed = false; reached(); await held }
      return coordinate(action, onStarted)
    })
    const { markers, deps } = setup('first', server.respond)
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    retiring = false; armed = true
    const work = mode === 'refresh' ? markers.refreshConsent(room) : markers.setRoomEnabled(room, true)
    try {
      await started
      if (scope === 'full') localStorage.clear()
      else {
        const write = localStorage.setItem.bind(localStorage)
        const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
          if (key === legacyConsent.ROOM_READ_MARKERS_CLEAR_GENERATION_KEY || scope.startsWith('restriction') && key === ROOM_READ_MARKERS_STORAGE_KEY + ':' + JSON.stringify(['alice@localhost', 'migration'])) throw new DOMException('Storage refused', 'QuotaExceededError')
          write(key, value)
        })
        try {
          vi.resetModules()
          const sibling = await import('./RoomReadMarkers')
          expect(await sibling.clearRoomReadMarkersLocalData('alice@localhost')).toBe(false)
        } finally { refused.mockRestore() }
      }
      const fresh = new RoomReadMarkers(deps); instances.push(fresh)
      if (scope.includes('all-Off')) expect(await fresh.setEnabled(false)).toBe(true)
      expect(await fresh.setRoomEnabled(room, true)).toBe(true)
      const after = profileSnapshot()
      release(); await work
      expect(profileSnapshot()).toEqual(after)
      expect(fresh.isEnabledFor(room)).toBe(true)
    } finally { release(); await work }
  })

  // Intent: protecting newer Off must not let an older cold-profile On outlive clearing.
  it.each([false, true])('cancels cold-profile On after clearing even with a recreated fence (%s)', async recreated => {
    const server = isolatedStorageFixture()
    server.respond(xml('iq', { type: 'set' }, creation()))
    let release!: () => void, reached!: () => void, hold = true
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    const { markers } = setup('first', async iq => {
      const result = server.respond(iq)
      if (hold && iq.getChild('pubsub', `${PUBSUB}#owner`)?.getChild('configure', `${PUBSUB}#owner`)) {
        hold = false; reached(); await held
      }
      return result
    })
    const saving = markers.setRoomEnabled(room, true)
    try {
      await started
      localStorage.clear()
      if (recreated) await setup('second', server.respond).markers.refreshSession(false)
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
      await markers.refreshForegroundConsent()
      release()
      expect(await saving).toBe(false)
      expect(server.events).toHaveLength(0)
      expect(markers.isEnabledFor(room)).toBe(false)
    } finally { release(); await saving }
  })

  // Intent: local clearing permanently expires already-observed work, even if the profile is restored.
  it('keeps retirement expired after profile rollback', async () => {
    const { deps } = setup()
    const legacy = new RoomReadMarkers(deps); instances.push(legacy)
    expect(await legacy.setRoomEnabled(room, true)).toBe(true)
    const before = profileSnapshot()
    const erased = captureRoomReadErasure('alice@localhost')
    expect(erased()).toBe(false)
    expect(await clearRoomReadMarkersLocalData('alice@localhost', true)).toBe(true)
    expect(erased()).toBe(true)
    for (const target of new Set([...before.keys(), ...profileSnapshot().keys()])) store(target, before.get(target) ?? null)
    expect(await retireRoomReadMarkersConsent('alice@localhost', () => !erased())).toBe(false)
    expect(localStorage.getItem(key('alice@localhost', 'consent'))).toBe(before.get(key('alice@localhost', 'consent')))
  })

  // Intent: view-only refresh must still reject retirement after provider teardown.
  it('rejects queued retirement from a stopped foreground refresh', async () => {
    const { markers, deps } = setup()
    const coordinate = coordination.withConsentStorage
    let release!: () => void, reached!: () => void, hold = true
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    vi.spyOn(coordination, 'withConsentStorage').mockImplementation(async <T>(action: () => T, onStarted?: () => void): Promise<T> => {
      if (hold) { hold = false; reached(); await held }
      return coordinate(action, onStarted)
    })
    const refreshing = markers.refreshForegroundConsent()
    try {
      await started
      markers.cancelPending()
      const legacy = new RoomReadMarkers(deps); instances.push(legacy)
      expect(await legacy.setRoomEnabled(room, true)).toBe(true)
      const saved = localStorage.getItem(key('alice@localhost', 'consent'))
      release()
      await refreshing
      expect(localStorage.getItem(key('alice@localhost', 'consent'))).toBe(saved)
      expect(legacy.isEnabledFor(room)).toBe(true)
    } finally { release(); await refreshing }
  })

  // Intent: ordinary returns expire viewing permission, not an explicit Off on the same stream.
  it('coalesces return refreshes and publishes the Off held before publication', async () => {
    const server = isolatedStorageFixture()
    let hold = false, reached!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { reached = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const { markers } = setup('first', async iq => {
      const result = server.respond(iq)
      if (hold && iq.getChild('pubsub', `${PUBSUB}#owner`)?.getChild('configure', `${PUBSUB}#owner`)) {
        hold = false; reached(); await held
      }
      return result
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    hold = true
    const saving = markers.setRoomEnabled(room, false)
    try {
      await started
      const expire = vi.spyOn(markers, 'suspendViewing')
      await Promise.all([markers.refreshForegroundConsent(), markers.refreshForegroundConsent()])
      expect(expire).toHaveBeenCalledTimes(1)
      expect(markers.sharingState(room).saving).toBe(true)
      release()
      expect(await saving).toBe(true)
      expect(server.events.at(-1)?.getChild('event', `${PUBSUB}#event`)?.getChild('items', `${PUBSUB}#event`)
        ?.getChild('item')?.getChild('setting', ROOM_READ_PREFERENCE_NS)?.attrs.value).toBe('off')
    } finally { release(); await saving }
  })

  // Intent: a delayed full-clear event cannot erase or cancel an Off born after that clear.
  it.each([
    ['storage all', 'accepted'], ['storage all', 'refused'],
    ['profile all', 'accepted'], ['profile all', 'refused'],
    ['recreated storage all', 'accepted'], ['recreated storage all', 'refused'],
  ] as const)('preserves newer unsaved Off through delayed %s events (%s publication)', async (scope, outcome) => {
    const server = isolatedStorageFixture()
    let hold = false, reached!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { reached = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const { markers } = setup('first', async iq => {
      if (outcome === 'refused' && iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)
        ?.getChild('item', PUBSUB)?.getChild('setting', ROOM_READ_PREFERENCE_NS)?.attrs.value === 'off')
        throw Object.assign(new Error('Publication refused'), { condition: 'forbidden' })
      const result = server.respond(iq)
      if (hold && iq.getChild('pubsub', `${PUBSUB}#owner`)?.getChild('configure', `${PUBSUB}#owner`)) {
        hold = false; reached(); await held
      }
      return result
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const before = profileSnapshot()
    if (scope !== 'profile all') localStorage.clear()
    else expect(await clearRoomReadMarkersLocalData('alice@localhost', true)).toBe(true)
    if (scope === 'recreated storage all') await setup('second', server.respond).markers.refreshSession(false)
    const after = profileSnapshot()
    const changes = [...new Set([...before.keys(), ...after.keys()])].map(key => ({
      key, oldValue: before.get(key) ?? null, newValue: after.get(key) ?? null,
    })).filter(change => change.oldValue !== change.newValue)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    hold = true
    const saving = markers.setRoomEnabled(room, false)
    try {
      await started
      expect(localStorage.getItem(denial('alice@localhost'))).toBeNull()
      if (scope !== 'profile all') window.dispatchEvent(new StorageEvent('storage', { key: null }))
      else for (const change of changes) window.dispatchEvent(new StorageEvent('storage', change))
      await markers.refreshForegroundConsent()
      expect(markers.sharingState(room).saving).toBe(true)
      expect(markers.isEnabledFor(room)).toBe(false)
      release()
      expect(await saving).toBe(outcome === 'accepted')
      await markers.refreshConsent(room)
      expect(markers.isEnabledFor(room)).toBe(false)
      expect(server.events.at(-1)?.getChild('event', `${PUBSUB}#event`)?.getChild('items', `${PUBSUB}#event`)
        ?.getChild('item')?.getChild('setting', ROOM_READ_PREFERENCE_NS)?.attrs.value).toBe(outcome === 'accepted' ? 'off' : 'on')
    } finally { release(); await saving; refused.mockRestore() }
  })

  // Intent: cross-tab erasure retires older memory denials in its named scope, even for inactive accounts.
  it.each(['scoped', 'all'] as const)('applies cross-tab %s erasure to inactive memory without losing other accounts', async scope => {
    const alice = isolatedStorageFixture(), bob = isolatedStorageFixture(false, 'bob@localhost')
    let identity: string | null = 'alice@localhost/first', respond = alice.respond, unavailable = false
    const { markers } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return respond(iq)
    }, () => identity)
    for (const account of ['alice', 'bob']) {
      identity = account + '@localhost/first'; respond = account === 'alice' ? alice.respond : bob.respond
      expect(await markers.setRoomEnabled(room, true)).toBe(true)
    }
    const before = profileSnapshot()
    expect(await clearRoomReadMarkersLocalData('alice@localhost', scope === 'all')).toBe(true)
    const after = profileSnapshot()
    const changes = [...new Set([...before.keys(), ...after.keys()])].map(key => ({
      key, oldValue: before.get(key) ?? null, newValue: after.get(key) ?? null,
    })).filter(change => change.oldValue !== change.newValue)
    for (const change of changes) store(change.key, change.oldValue)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    const stop = markers.subscribe(() => {})
    try {
      for (const account of ['alice', 'bob']) {
        identity = account + '@localhost/first'; respond = account === 'alice' ? alice.respond : bob.respond
        unavailable = true
        expect(await markers.setRoomEnabled(room, false)).toBe(false)
        unavailable = false
        expect(localStorage.getItem(denial(account + '@localhost'))).toBeNull()
      }
      for (const change of changes) store(change.key, change.newValue)
      for (const change of changes) window.dispatchEvent(new StorageEvent('storage', change))
      identity = 'alice@localhost/first'; respond = alice.respond
      const close = markers.watchConsent(room)
      await markers.refreshForegroundConsent()
      close()
      expect(markers.isEnabledFor(room)).toBe(true)
      identity = 'bob@localhost/first'; respond = bob.respond
      await markers.refreshConsent(room)
      expect(markers.isEnabledFor(room)).toBe(scope === 'all')
    } finally { stop(); refused.mockRestore() }
  })

  it('does not import a real legacy local grant and retires it without changing the sent position', async () => {
    const { markers, deps } = setup()
    const legacy = new RoomReadMarkers(deps); instances.push(legacy)
    expect(await legacy.setRoomEnabled(room, true)).toBe(true)
    expect(legacy.isEnabledFor(room)).toBe(true)
    const saved = replayWatermark()
    localStorage.setItem(key('alice@localhost', 'watermarks'), saved)
    expect(markers.isEnabledFor(room)).toBe(false)
    await markers.refreshSession()
    expect(legacy.isEnabledFor(room)).toBe(false)
    expect(localStorage.getItem(key('alice@localhost', 'consent'))).toBeNull()
    expect(localStorage.getItem(key('alice@localhost', 'watermarks'))).toBe(saved)
    expect(markers.getConsent()).toEqual({ enabled: false, rooms: [] })
    const retired = localStorage.getItem(key('alice@localhost', 'migration'))
    await markers.refreshSession(false)
    expect(localStorage.getItem(key('alice@localhost', 'migration'))).toBe(retired)
  })

  it('does not retire legacy consent after its queued lifecycle guard expires', async () => {
    const { deps } = setup()
    const legacy = new RoomReadMarkers(deps); instances.push(legacy)
    expect(await legacy.setRoomEnabled(room, true)).toBe(true)
    const saved = localStorage.getItem(key('alice@localhost', 'consent'))
    let current = true
    const retiring = retireRoomReadMarkersConsent('alice@localhost', () => current)
    current = false
    expect(await retiring).toBe(false)
    expect(localStorage.getItem(key('alice@localhost', 'consent'))).toBe(saved)
    expect(legacy.isEnabledFor(room)).toBe(true)
  })

  it('clears only the selected account’s durable failed Off, including its live memory suppression', async () => {
    const a = setup(), b = setup('first', undefined, 'bob@localhost')
    expect(await a.markers.setRoomEnabled(room, false)).toBe(false)
    expect(await b.markers.setRoomEnabled(room, false)).toBe(false)
    expect(localStorage.getItem(denial('alice@localhost'))).not.toBeNull()
    const other = localStorage.getItem(denial('bob@localhost'))
    expect(other).not.toBeNull()
    expect(await clearRoomReadMarkersLocalData('alice@localhost')).toBe(true)
    expect(localStorage.getItem(denial('alice@localhost'))).toBeNull()
    expect(localStorage.getItem(denial('bob@localhost'))).toBe(other)
    expect(a.markers.sharingState(room).error).toBeUndefined()
    expect(b.markers.sharingState(room).error).toBe('remote')
  })

  it('subscribes the private account before first publication and refreshes a watching own resource from the event', async () => {
    const server = isolatedStorageFixture()
    let attempted!: () => void
    const beforeCreation = new Promise<void>(resolve => { attempted = resolve })
    const a = setup('first', server.respond)
    const b = setup('second', iq => {
      if (iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB)) attempted()
      return server.respond(iq)
    })
    const stopEvents = server.listen(event => { a.markers.observe(event); b.markers.observe(event) })
    const stopWatching = b.markers.watchConsent(room)
    let sawOn!: () => void
    const remoteOn = new Promise<void>(resolve => { sawOn = resolve })
    const stopState = b.markers.subscribe(() => { if (b.markers.isEnabledFor(room)) sawOn() })
    try {
      await beforeCreation
      expect(server.nodes.size).toBe(0)
      expect(await a.markers.setRoomEnabled(room, true)).toBe(true)
      const commands = a.wire.map(iq => iq.getChild('pubsub')?.children.find(child => typeof child !== 'string'))
      const subscribe = commands.findIndex(command => command?.name === 'subscribe')
      expect(subscribe).toBeGreaterThan(commands.findIndex(command => command?.name === 'create'))
      expect(subscribe).toBeLessThan(commands.findIndex(command => command?.name === 'publish'))
      expect(server.events).toHaveLength(1)
      await remoteOn
      expect(b.markers.isEnabledFor(room)).toBe(true)
      expect(b.wire.some(iq => iq.getChild('pubsub', PUBSUB)?.getChild('items', PUBSUB))).toBe(true)
    } finally { stopState(); stopWatching(); stopEvents() }
  })

  it.each(['authentication completion', 'watermark update', 'another account clear', 'same-profile other account clear'] as const)(
    'preserves a fresh explicit choice through %s', async change => {
      const server = isolatedStorageFixture()
      let published!: () => void, release!: () => void
      const reached = new Promise<void>(resolve => { published = resolve })
      const reply = new Promise<void>(resolve => { release = resolve })
      const { markers } = setup('first', async iq => {
        const result = server.respond(iq)
        if (iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)) { published(); await reply }
        return result
      })
      if (change === 'another account clear' || change === 'same-profile other account clear') {
        const { deps } = setup('first', undefined, 'bob@localhost')
        const legacy = new RoomReadMarkers(deps); instances.push(legacy)
        expect(await legacy.setRoomEnabled(room, true)).toBe(true)
      }
      const stop = markers.subscribe(() => {})
      const saving = markers.setRoomEnabled(room, true)
      try {
        await reached
        if (change === 'authentication completion') await markers.refreshSession(false)
        else if (change === 'same-profile other account clear') expect(await clearRoomReadMarkersLocalData('bob@localhost')).toBe(true)
        else if (change === 'another account clear') {
          const changes: { key: string; oldValue: string | null; newValue: string | null }[] = []
          const before = profileSnapshot()
          expect(await clearRoomReadMarkersLocalData('bob@localhost')).toBe(true)
          const after = profileSnapshot()
          for (const key of new Set([...before.keys(), ...after.keys()])) {
            const oldValue = before.get(key) ?? null, newValue = after.get(key) ?? null
            if (oldValue !== newValue) changes.push({ key, oldValue, newValue })
          }
          for (const change of changes) window.dispatchEvent(new StorageEvent('storage', change))
        }
        else if (change === 'watermark update') {
          const target = key('alice@localhost', 'watermarks'), oldValue = localStorage.getItem(target), newValue = replayWatermark()
          localStorage.setItem(target, newValue)
          window.dispatchEvent(new StorageEvent('storage', { key: target, oldValue, newValue }))
        }
        release()
        expect(await saving).toBe(true)
        expect(markers.isEnabledFor(room)).toBe(true)
      } finally { release(); await saving; stop() }
    })

  it('expires an in-flight subscription reply when its private node is deleted', async () => {
    const server = isolatedStorageFixture()
    let subscribed!: () => void, release!: () => void
    const reached = new Promise<void>(resolve => { subscribed = resolve })
    const reply = new Promise<void>(resolve => { release = resolve })
    const { markers, wire } = setup('first', async iq => {
      const result = server.respond(iq)
      if (iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB)) { subscribed(); await reply }
      return result
    })
    const saving = markers.setRoomEnabled(room, true)
    try {
      await reached
      server.nodes.delete(NODE)
      markers.observe(xml('message', { from: 'alice@localhost' },
        xml('event', { xmlns: `${PUBSUB}#event` }, xml('delete', { node: NODE }))))
      release()
      expect(await saving).toBe(false)
      expect(wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB))).toHaveLength(0)
      expect(markers.isEnabledFor(room)).toBe(false)
    } finally { release(); await saving }
  })

  // Intent: the live first-On regression requires the bound recipient, not the bare login address, without admitting another resource.
  it.each([
    ['the bound resource', parse(subscriptionCapture.reply).attrs.to, true],
    ['another own resource', subscriptionCapture.otherResourceJid, false],
    ['another account', subscriptionCapture.outsideAccount, false],
  ] as const)('checks the captured subscription recipient for %s before publishing On', async (_target, recipient, accepted) => {
    const server = isolatedStorageFixture()
    const { markers, deps, wire } = setup('first', iq => {
      if (!iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB)) return server.respond(iq)
      server.respond(iq)
      const reply = parse(subscriptionCapture.reply)
      // Replay the captured recipient contract against this operation's correlation ID and fixture room node.
      reply.attrs.id = iq.attrs.id
      reply.attrs.to = recipient
      reply.getChild('pubsub', PUBSUB)!.getChild('subscription', PUBSUB)!.attrs.node = NODE
      return reply
    }, () => subscriptionCapture.inputJid)
    deps.getXmpp()!.jid = jid(parse(subscriptionCapture.reply).attrs.to)
    expect(await markers.setRoomEnabled(room, true)).toBe(accepted)
    expect(markers.isEnabledFor(room)).toBe(accepted)
    expect(wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB))).toHaveLength(accepted ? 1 : 0)
  })

  it.each(['wrong account', 'wrong node', 'wrong reply ID', 'refusal', 'foreign sender', 'duplicate'] as const)(
    'rejects a subscription reply with %s before publishing On', async fault => {
      const server = isolatedStorageFixture()
      const { markers, wire } = setup('first', iq => {
        const result = server.respond(iq)
        if (iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB)) {
          const pubsub = result.getChild('pubsub', PUBSUB)!, subscription = pubsub.getChild('subscription', PUBSUB)!
          if (fault === 'wrong account') subscription.attrs.jid = 'bob@localhost'
          if (fault === 'wrong node') subscription.attrs.node = NODE + ':other'
          if (fault === 'wrong reply ID') result.attrs.id = 'unrelated-subscription'
          if (fault === 'refusal') result.attrs.type = 'error'
          if (fault === 'foreign sender') result.attrs.from = 'bob@localhost'
          if (fault === 'duplicate') pubsub.children.push(parse(subscription.toString()))
        }
        return result
      })
      expect(await markers.setRoomEnabled(room, true)).toBe(false)
      expect(markers.isEnabledFor(room)).toBe(false)
      expect(wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB))).toHaveLength(0)
    })

  it('retains unsaved Off and storage observation across provider cleanup and reattachment', async () => {
    const server = isolatedStorageFixture()
    let unavailable = false
    const { markers } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return server.respond(iq)
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    unavailable = true
    const changed = vi.fn(), unsubscribe = markers.subscribe(changed)
    try {
      expect(await markers.setRoomEnabled(room, false)).toBe(false)
      expect(markers.sharingState(room).error).toBe('local')
      markers.cancelPending()
      const stop = markers.watchConsent(room)
      unavailable = false
      markers.resumeLifecycle()
      await markers.refreshSession(false)
      expect(markers.isEnabledFor(room)).toBe(false)
      expect(markers.sharingState(room).error).toBe('local')
      changed.mockClear()
      const target = key('alice@localhost', 'watermarks'), oldValue = localStorage.getItem(target), newValue = replayWatermark()
      localStorage.setItem(target, newValue)
      window.dispatchEvent(new StorageEvent('storage', { key: target, oldValue, newValue }))
      expect(changed).toHaveBeenCalled()
      stop()
    } finally { unsubscribe(); refused.mockRestore() }
  })

  it('does not trust a stored On when its account subscription cannot be confirmed', async () => {
    const server = isolatedStorageFixture()
    const a = setup('first', server.respond)
    expect(await a.markers.setRoomEnabled(room, true)).toBe(true)
    const b = setup('second', iq => {
      if (iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB))
        throw Object.assign(new Error('Subscriptions refused'), { condition: 'forbidden' })
      return server.respond(iq)
    })
    await b.markers.refreshConsent(room)
    expect(b.markers.isEnabledFor(room)).toBe(false)
    expect(b.markers.sharingState(room)).toMatchObject({ server: 'unknown', error: 'remote' })
  })

  // Intent: erasure uses its named scope after logout; ordinary disconnect retains unsaved Off.
  it.each(['scoped', 'all', 'storage all'] as const)('clears %s inactive memory denials after disconnect', async scope => {
    const alice = isolatedStorageFixture(), bob = isolatedStorageFixture(false, 'bob@localhost')
    let identity: string | null = 'alice@localhost/first', respond = alice.respond, unavailable = false
    const { markers } = setup('first', iq => {
      if (unavailable) throw new Error('Unavailable transport')
      return respond(iq)
    }, () => identity)
    const write = localStorage.setItem.bind(localStorage)
    const refused = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith(ROOM_READ_SUPPRESSION_PREFIX)) throw new DOMException('Storage refused', 'QuotaExceededError')
      write(key, value)
    })
    try {
      for (const account of ['alice', 'bob']) {
        identity = account + '@localhost/first'; respond = account === 'alice' ? alice.respond : bob.respond
        expect(await markers.setRoomEnabled(room, true)).toBe(true)
        unavailable = true
        expect(await markers.setRoomEnabled(room, false)).toBe(false)
        unavailable = false
      }
      identity = null
      await markers.invalidateSession()
      identity = 'alice@localhost/first'; respond = alice.respond
      await markers.refreshConsent(room)
      expect(markers.isEnabledFor(room)).toBe(false)
      expect(markers.sharingState(room).error).toBe('local')
      identity = null
      await markers.invalidateSession()
      if (scope === 'storage all') {
        localStorage.clear()
        window.dispatchEvent(new StorageEvent('storage', { key: null }))
      } else expect(await clearRoomReadMarkersLocalData('alice@localhost', scope === 'all')).toBe(true)
      identity = 'alice@localhost/first'
      const close = markers.watchConsent(room)
      await markers.refreshForegroundConsent()
      close()
      expect(markers.isEnabledFor(room)).toBe(true)
      identity = 'bob@localhost/first'; respond = bob.respond
      await markers.refreshConsent(room)
      expect(markers.isEnabledFor(room)).toBe(scope !== 'scoped')
    } finally { refused.mockRestore() }
  })

  // Intent: recreating a room node must not reuse an observation from its deleted generation.
  it('renews observation when Off recreates a missing room node', async () => {
    const server = isolatedStorageFixture()
    const { markers, wire } = setup('first', server.respond)
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    const subscriptions = () => wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB)).length
    const before = subscriptions()
    server.nodes.delete(NODE)
    expect(await markers.setRoomEnabled(room, false)).toBe(true)
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    expect(subscriptions()).toBeGreaterThan(before)
  })

  // Intent: a hung observation request cannot delay explicit Off on existing private storage.
  it('publishes Off while the previous subscription reply is held', async () => {
    const server = isolatedStorageFixture()
    let hold = false, release!: () => void, reached!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { reached = resolve })
    const { markers, wire } = setup('first', async iq => {
      const result = server.respond(iq)
      if (hold && iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB)) { reached(); await held }
      return result
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(true)
    await markers.invalidateSession()
    hold = true
    const stop = markers.watchConsent(room)
    let saving: Promise<boolean> | undefined
    try {
      await started
      saving = markers.setRoomEnabled(room, false)
      await vi.waitFor(() => expect(wire.some(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)
        ?.getChild('item', PUBSUB)?.getChild('setting', ROOM_READ_PREFERENCE_NS)?.attrs.value === 'off')).toBe(true))
      expect(await saving).toBe(true)
      expect(markers.isEnabledFor(room)).toBe(false)
    } finally { release(); await saving; stop() }
  })

  it('does not publish On when subscriptions are refused, but still publishes Off', async () => {
    const server = isolatedStorageFixture()
    const { markers, wire } = setup('first', iq => {
      if (iq.getChild('pubsub', PUBSUB)?.getChild('subscribe', PUBSUB))
        throw Object.assign(new Error('Subscriptions refused'), { condition: 'forbidden' })
      return server.respond(iq)
    })
    expect(await markers.setRoomEnabled(room, true)).toBe(false)
    expect(markers.isEnabledFor(room)).toBe(false)
    expect(wire.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB))).toHaveLength(0)
    expect(await markers.setRoomEnabled(room, false)).toBe(true)
    const published = wire.flatMap(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB) ?? [])
    expect(published).toHaveLength(1)
    expect(published[0].getChild('item', PUBSUB)!.getChild('setting')!.attrs.value).toBe('off')
    expect(markers.sharingState(room).error).toBeUndefined()
  })
})
