import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, webcrypto } from 'node:crypto'
import { client, xml, type Element } from '@xmpp/client'
import type { ModuleDependencies } from './BaseModule'
import { createPresenceReader } from '../presenceReader'
import { RoomReadConsentController } from './RoomReadConsentController'
import { RoomReadMarkers } from './RoomReadMarkers'
import { consentAttemptIdle, holdConsentAttempt } from './roomReadConsentStorage'
import { RoomReadPreference, ROOM_READ_PREFERENCE_NS } from './RoomReadPreference'
import fixture from './fixtures/roomReadMarkers.json'
import replayFixture from './fixtures/roomReadReplay.json'

// Intent: the shared-room consent contract requires confirmed grants, durable
// failed-Off suppression, no On replay, and isolation from expired operations.
const PUBSUB = 'http://jabber.org/protocol/pubsub'
const OWNER = `${PUBSUB}#owner`
const DATA = 'jabber:x:data'
const NS = ROOM_READ_PREFERENCE_NS
const room = fixture.room
const NODE = `${NS}:${createHash('sha256').update(JSON.stringify([room, 'read-position'])).digest('hex')}`
const key = 'fluux-room-read-suppression:' + JSON.stringify(['alice@localhost', room])
const releaseGates: (() => void)[] = []
function gate() {
  let release!: () => void
  let reached!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  releaseGates.push(() => release())
  return { held, reading: new Promise<void>(resolve => { reached = resolve }), release: () => release(), reached: () => reached() }
}
function harness(retire: (account: string, isCurrent: () => boolean) => Promise<boolean> = async () => true) {
  let jid: string | null = 'alice@localhost/first'
  let connection: ReturnType<ModuleDependencies['getXmpp']> = null
  let entry: Element | undefined
  let held: ReturnType<typeof gate> | undefined
  let heldPublish: ReturnType<typeof gate> | undefined
  let heldPublication: ReturnType<typeof gate> | undefined
  let heldRefusal: ReturnType<typeof gate> | undefined
  let heldInspection: ReturnType<typeof gate> | undefined
  let writes: 'accept' | 'refuse' | 'lose-accepted' = 'accept'
  let reads: 'accept' | 'refuse' | 'absent' = 'accept'
  const sent: Element[] = []
  const deps: ModuleDependencies = {
    stores: null, presence: createPresenceReader(), getCurrentJid: () => jid, getXmpp: () => connection,
    emit: () => {}, emitSDK: () => {}, sendStanza: async () => {},
    sendIQ: async iq => {
      sent.push(iq)
      const pubsub = iq.getChild('pubsub')!
      const command = pubsub.children.find((child): child is Element => typeof child !== 'string')!
      if (command.attrs.node !== NODE) throw Object.assign(new Error('Absent'), { condition: 'item-not-found' })
      const result = (child?: Element) => xml('iq', { type: 'result', id: iq.attrs.id }, ...(child ? [child] : []))
      if (command.is('configure', OWNER) && heldInspection) {
        const pending = heldInspection; heldInspection = undefined; pending.reached(); await pending.held
        throw Object.assign(new Error('Inspection refused'), { condition: 'forbidden' })
      }
      if (command.is('configure', OWNER)) return result(xml('pubsub', { xmlns: OWNER }, xml('configure', { node: NODE },
        xml('x', { xmlns: DATA, type: 'form' }, ...Object.entries({ FORM_TYPE: `${PUBSUB}#node_config`,
          'pubsub#persist_items': '1', 'pubsub#access_model': 'whitelist', 'pubsub#publish_model': 'publishers', 'pubsub#max_items': '1',
        }).map(([name, value]) => xml('field', { var: name, ...(name === 'FORM_TYPE' ? { type: 'hidden' } : {}) }, xml('value', {}, value)))))))
      if (command.is('affiliations', OWNER)) return result(xml('pubsub', { xmlns: OWNER }, xml('affiliations', { node: NODE },
        xml('affiliation', { jid: 'alice@localhost', affiliation: 'owner' }))))
      if (command.is('publish', PUBSUB)) {
        if (heldPublication) { const pending = heldPublication; heldPublication = undefined; pending.reached(); await pending.held }
        if (writes === 'refuse') {
          if (heldRefusal) { const pending = heldRefusal; heldRefusal = undefined; pending.reached(); await pending.held }
          throw Object.assign(new Error('Refused'), { condition: 'forbidden' })
        }
        entry = command.getChild('item', PUBSUB)
        if (heldPublish) { const pending = heldPublish; heldPublish = undefined; pending.reached(); await pending.held }
        if (writes === 'lose-accepted') throw new Error('Reply lost after acceptance')
        return result()
      }
      if (command.is('items', PUBSUB)) {
        if (reads === 'absent') entry = undefined
        const response = result(xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: NODE }, ...(entry ? [entry] : []))))
        if (held) { const pending = held; held = undefined; pending.reached(); await pending.held }
        if (reads === 'refuse') throw Object.assign(new Error('Read lost'), { condition: 'service-unavailable' })
        return response
      }
      throw Object.assign(new Error('Unsupported request'), { condition: 'feature-not-implemented' })
    },
  }
  const controller = new RoomReadConsentController(deps, retire)
  const controllers = [controller]
  return { controller, sent, deps,
    seed: (value?: string) => { entry = value === undefined ? undefined : xml('item', { id: JSON.stringify([room, 'read-position']) },
      xml('setting', { xmlns: NS, room, key: 'read-position', value })) },
    writes: (value: typeof writes) => { writes = value },
    reads: (value: typeof reads) => { reads = value },
    holdRead: () => { held = gate(); return held },
    holdPublishReply: () => { heldPublish = gate(); return heldPublish },
    holdPublication: () => { heldPublication = gate(); return heldPublication },
    holdRefusal: () => { heldRefusal = gate(); return heldRefusal },
    refuseInspection: () => { heldInspection = gate(); return heldInspection },
    setJid: (value: string | null) => { jid = value },
    replaceConnection: () => { connection = client({ service: 'ws://127.0.0.1:5287/ws', domain: 'localhost', username: 'alice' }) },
    reopen: () => { const next = new RoomReadConsentController(deps, retire); controllers.push(next); return next },
    peer: (peerRetire = retire) => {
      const next = new RoomReadConsentController({ ...deps, getCurrentJid: () => 'alice@localhost/second' }, peerRetire)
      controllers.push(next); return next
    },
    publications: () => sent.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)),
    dispose: () => Promise.all(controllers.map(value => value.dispose())),
  }
}

function observeConsentTransactions(observer: (db: IDBDatabase, transaction: IDBTransaction, mode?: IDBTransactionMode) => void) {
  const create = IDBDatabase.prototype.transaction
  return vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
    const transaction = create.apply(this, args)
    observer(this, transaction, args[1])
    return transaction
  })
}
function openWitness(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}
function deleteWitnessVersion(name: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    const observe = (event: Event) => {
      if (event instanceof IDBVersionChangeEvent) resolve(event.oldVersion)
      else reject(new Error('Expected a versioned deletion result'))
    }
    request.onsuccess = observe
    request.onblocked = observe
    request.onerror = () => reject(request.error)
  })
}
function observeDatabases(beforeSuccess?: () => void) {
  const opened: IDBDatabase[] = [], open = indexedDB.open.bind(indexedDB)
  vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
    const request = open(name, version)
    request.addEventListener('success', () => { opened.push(request.result); beforeSuccess?.() })
    return request
  })
  return opened
}
function observeStorage(observer: { read?: (key: string) => void; write?: (key: string, value: string) => void; remove?: () => void }) {
  const storage = localStorage
  const guarded: Storage = {
    get length() { return storage.length }, key: storage.key.bind(storage), clear: storage.clear.bind(storage),
    getItem: key => { observer.read?.(key); return storage.getItem(key) },
    setItem: (key, value) => { observer.write?.(key, value); storage.setItem(key, value) },
    removeItem: key => { observer.remove?.(); storage.removeItem(key) },
  }
  vi.stubGlobal('localStorage', guarded)
}
function failStorage(method: 'setItem' | 'removeItem') {
  const fail = () => { throw new Error('Storage refused') }
  observeStorage(method === 'setItem' ? { write: fail } : { remove: fail })
}
const active: ReturnType<typeof harness>[] = []
function setup(retire?: (account: string, isCurrent: () => boolean) => Promise<boolean>) { const result = harness(retire); active.push(result); return result }
beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto)
  vi.stubGlobal('navigator', Object.defineProperty(Object.create(navigator), 'locks', { value: undefined }))
  localStorage.clear()
})
afterEach(async () => {
  const disposed = active.splice(0).map(value => value.dispose())
  releaseGates.splice(0).forEach(release => release())
  await Promise.all(disposed)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('RoomReadConsentController', () => {
  it('enables only after a server reading and stores no durable positive grant', async () => {
    const h = setup(); h.seed('on')
    expect(h.controller.isEnabledFor(room)).toBe(false)
    expect(await h.controller.refresh(room)).toBe(true)
    expect(h.controller.state(room)).toMatchObject({ enabled: true, server: 'on', legacyRetired: true })
    expect(localStorage.length).toBe(0)
    expect(await h.controller.setRoomEnabled(room, true)).toBe(true)
    expect(localStorage.length).toBe(0)
  })
  it('keeps an On save disabled until its server confirmation arrives', async () => {
    const h = setup(); h.seed('off'); const held = h.holdRead()
    const saving = h.controller.setRoomEnabled(room, true)
    await held.reading
    expect(h.controller.state(room)).toMatchObject({ enabled: false, saving: true })
    held.release()
    expect(await saving).toBe(true)
    expect(h.controller.state(room)).toMatchObject({ enabled: true, saving: false })
  })
  it.each([undefined, 'broken'])('keeps absent or malformed consent Off: %s', async value => {
    const h = setup(); h.seed(value)
    expect(await h.controller.refresh(room)).toBe(false)
    expect(h.controller.isEnabledFor(room)).toBe(false)
    expect(h.publications()).toEqual([])
  })
  it('suppresses immediately and durably after failed Off, including reopen and fresh On readings', async () => {
    const h = setup(); h.seed('on'); await h.controller.refresh(room); h.writes('refuse')
    const saving = h.controller.setRoomEnabled(room, false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, saving: true })
    expect(await saving).toBe(false)
    expect(localStorage.getItem(key) ?? '').toMatch(/^f:/)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'on', suppressionSaved: true, error: 'remote' })
    const reopened = h.reopen()
    expect(reopened.state(room)).toMatchObject({ enabled: false, error: 'remote' })
    expect(await reopened.refresh(room)).toBe(false)
    expect(localStorage.getItem(key) ?? '').toMatch(/^f:/)
    expect(h.publications()).toHaveLength(1)
  })
  it('reports unsaved suppression and keeps memory Off when local saving also fails', async () => {
    const h = setup(); h.seed('on'); await h.controller.refresh(room); h.writes('refuse')
    failStorage('setItem')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, suppressionSaved: false, error: 'local' })
    expect(await h.controller.refresh(room)).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, suppressionSaved: false, error: 'local' })
  })
  for (const recovery of ['explicit Off', 'server Off'] as const)
    it(`retires failed-Off suppression after confirmed ${recovery}, without a permanent device override`, async () => {
      const h = setup(); h.seed('on'); h.writes('refuse')
      expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
      h.writes('accept')
      if (recovery === 'explicit Off') expect(await h.controller.setRoomEnabled(room, false)).toBe(true)
      else { h.seed('off'); expect(await h.controller.refresh(room)).toBe(false) }
      expect(localStorage.getItem(key)).toBeNull()
      h.seed('on'); expect(await h.controller.refresh(room)).toBe(true)
    })
  it('resolves a lost accepted On reply by reading without replaying its publication', async () => {
    const h = setup(); h.seed('off'); h.writes('lose-accepted')
    expect(await h.controller.setRoomEnabled(room, true)).toBe(true)
    expect(h.publications()).toHaveLength(1)
  })
  it('never enables or saves a positive grant after a refused On', async () => {
    const h = setup(); h.seed('off'); h.writes('refuse')
    expect(await h.controller.setRoomEnabled(room, true)).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'off', error: 'remote' })
    expect(localStorage.length).toBe(0)
    expect(h.publications()).toHaveLength(1)
  })
  it('waits for the local retirement gate before reading or publishing a grant', async () => {
    const retirement = gate()
    const reads = vi.spyOn(RoomReadPreference.prototype, 'read')
    const h = setup(async () => { retirement.reached(); await retirement.held; return true }); h.seed('on')
    const pending = h.controller.refresh(room)
    await retirement.reading
    expect(reads).not.toHaveBeenCalled()
    expect(h.sent).toEqual([])
    expect(h.controller.isEnabledFor(room)).toBe(false)
    retirement.release()
    expect(await pending).toBe(true)
  })
  it('refuses On after retirement failure but still attempts server Off', async () => {
    const h = setup(async () => false); h.seed('on')
    expect(await h.controller.refresh(room)).toBe(false)
    expect(await h.controller.setRoomEnabled(room, true)).toBe(false)
    expect(h.sent).toEqual([])
    expect(h.controller.state(room).error).toBe('upgrade')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    expect(h.publications()).toHaveLength(1)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'off', legacyRetired: false, error: 'upgrade' })
  })
  // Intent: overlapping choices must distinguish a stale On read with newer pending
  // Off from a read of accepted Off, without weakening fail-closed suppression.
  it.each(([false, true] as const).flatMap(first =>
    (first ? ['publication', 'readback', 'settled', 'pending-off'] as const
      : ['publication', 'readback', 'settled'] as const).map(point => [first, point] as const)))('converges on the later accepted opposite choice with own %s and peer starts at %s', async (first, point) => {
    const h = setup(); h.seed(first ? 'off' : 'on')
    const firstReply = h.holdPublishReply()
    const firstSaving = h.controller.setRoomEnabled(room, first)
    await firstReply.reading
    const firstRead = point === 'readback' ? h.holdRead() : undefined
    if (firstRead) { firstReply.release(); await firstRead.reading }
    if (point === 'settled') { firstReply.release(); expect(await firstSaving).toBe(true) }
    const secondPublication = point === 'pending-off' ? h.holdPublication() : undefined
    const secondReply = h.holdPublishReply()
    const peer = h.peer()
    const secondSaving = peer.setRoomEnabled(room, !first)
    if (secondPublication) await secondPublication.reading
    else if (first) await secondReply.reading
    const peerDenial = localStorage.getItem(key)
    if (first && point !== 'settled') expect(peerDenial ?? '').toMatch(/^p:/)
    firstReply.release(); firstRead?.release()
    const suppressedOn = first && (point === 'readback' || point === 'pending-off')
    expect(await firstSaving).toBe(!suppressedOn)
    if (suppressedOn) {
      expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'on', suppressionSaved: true, error: 'remote' })
      expect(localStorage.getItem(key)).toBe(peerDenial)
    }
    secondPublication?.release()
    await secondReply.reading
    secondReply.release(); expect(await secondSaving).toBe(true)
    expect(await h.controller.refresh(room)).toBe(!first)
    expect(await peer.refresh(room)).toBe(!first)
    expect(h.controller.state(room).error).toBeUndefined()
    expect(peer.state(room).error).toBeUndefined()
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(2)
  })
  it('does not restore a held On response after a newer explicit Off', async () => {
    const h = setup(); h.seed('on'); const held = h.holdRead()
    const pending = h.controller.refresh(room); await held.reading
    expect(await h.controller.setRoomEnabled(room, false)).toBe(true)
    held.release()
    expect(await pending).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'off' })
  })
  it.each(['account', 'connection', 'lifecycle', 'caller'] as const)('rejects held consent across %s expiry', async boundary => {
    const h = setup(); h.seed('on'); const held = h.holdRead(); let current = true
    const pending = h.controller.refresh(room, () => current); await held.reading
    if (boundary === 'account') h.setJid('bob@localhost/second')
    else if (boundary === 'connection') h.replaceConnection()
    else if (boundary === 'lifecycle') h.controller.invalidate()
    else current = false
    held.release()
    expect(await pending).toBe(false)
    expect(h.controller.isEnabledFor(room)).toBe(false)
  })
  it('clears an expired save’s pending state so a fresh operation can recover', async () => {
    const h = setup(); h.seed('off'); const held = h.holdRead(); let current = true
    const saving = h.controller.setRoomEnabled(room, true, () => current); await held.reading
    current = false; held.release()
    expect(await saving).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, saving: false })
    expect(await h.controller.refresh(room)).toBe(true)
  })
  it('requires fresh confirmation after lifecycle invalidation even when the server stays On', async () => {
    const h = setup(); h.seed('on'); expect(await h.controller.refresh(room)).toBe(true)
    h.controller.invalidate()
    expect(h.controller.isEnabledFor(room)).toBe(false)
    const held = h.holdRead(); const refresh = h.controller.refreshAll(); await held.reading
    expect(h.controller.isEnabledFor(room)).toBe(false)
    held.release(); await refresh
    expect(h.controller.isEnabledFor(room)).toBe(true)
  })
  it('starts no storage work without an account or with a resource address', async () => {
    const h = setup(); h.seed('on')
    expect(await h.controller.refresh(`${room}/reader`)).toBe(false)
    h.setJid(null)
    expect(await h.controller.setRoomEnabled(room, true)).toBe(false)
    expect(h.sent).toEqual([])
    expect(h.controller.state(room)).toBe(h.controller.state(room))
  })

  it('emits only the final failed-save state when a local cleanup fails after server On', async () => {
    const h = setup(); h.seed('on')
    const observed: { enabled: boolean; saving: boolean; error: string | undefined }[] = []
    h.controller.subscribe(() => {
      const state = h.controller.state(room)
      observed.push({ enabled: state.enabled, saving: state.saving, error: state.error })
    })
    failStorage('removeItem')
    expect(await h.controller.setRoomEnabled(room, true)).toBe(false)
    expect(observed).toEqual([
      { enabled: false, saving: true, error: undefined },
      { enabled: false, saving: false, error: 'local' },
    ])
  })
  it('retains an accepted Off receipt before readback and resolves later confirmed On after reopen', async () => {
    const h = setup(); h.seed('on'); const held = h.holdRead()
    const saving = h.controller.setRoomEnabled(room, false)
    await held.reading
    expect(localStorage.getItem(key) ?? '').toMatch(/^a:/)
    h.reads('refuse'); held.release()
    expect(await saving).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'unknown', error: 'remote' })
    expect(localStorage.getItem(key) ?? '').toMatch(/^a:/)
    h.controller.dispose()
    h.reads('accept'); h.seed('on')
    const reopened = h.reopen()
    expect(await reopened.refresh(room)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(1)
  })
  it('does not report acknowledged On settled when its item is missing', async () => {
    const h = setup(); h.seed('off'); h.reads('absent')
    expect(await h.controller.setRoomEnabled(room, true)).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'off', error: 'remote' })
    expect(h.publications()).toHaveLength(1)
  })
  it.each(['other room', 'other account'] as const)('keeps a pending Off alive across a storage event for %s', async affected => {
    const retirement = gate()
    const h = setup(async () => { retirement.reached(); await retirement.held; return true }); h.seed('on')
    const saving = h.controller.setRoomEnabled(room, false)
    await retirement.reading
    const otherKey = 'fluux-room-read-suppression:' + JSON.stringify(affected === 'other room'
      ? ['alice@localhost', replayFixture.room] : ['bob@localhost', room])
    localStorage.setItem(otherKey, 'off')
    window.dispatchEvent(new StorageEvent('storage', { key: otherKey, newValue: 'off' }))
    expect(h.controller.state(room).saving).toBe(true)
    retirement.release()
    expect(await saving).toBe(true)
    expect(h.publications()).toHaveLength(1)
  })
  it('preserves an explicit Off across same-room delayed storage events and queued Off', async () => {
    const firstRetirement = gate(), secondRetirement = gate()
    const h = setup(async () => { firstRetirement.reached(); await firstRetirement.held; return true }); h.seed('on')
    h.writes('refuse')
    const refusal = h.holdRefusal(), previous = h.peer(async () => true).setRoomEnabled(room, false)
    await refusal.reading
    const priorPending = localStorage.getItem(key)
    refusal.release(); expect(await previous).toBe(false)
    const priorSettled = localStorage.getItem(key)
    h.writes('accept')
    const first = h.controller.setRoomEnabled(room, false)
    await firstRetirement.reading
    const peer = h.peer(async () => { secondRetirement.reached(); await secondRetirement.held; return true })
    const second = peer.setRoomEnabled(room, false)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: priorPending, newValue: priorSettled }))
    expect(h.controller.state(room).saving).toBe(true)
    firstRetirement.release(); expect(await first).toBe(true)
    await secondRetirement.reading
    const newer = localStorage.getItem(key)
    expect(h.publications()).toHaveLength(2)
    expect(newer).toMatch(/^p:/)
    secondRetirement.release()
    expect(await second).toBe(true)
    expect(h.publications()).toHaveLength(3)
  })
  it('does not remove a newer denial using a held older Off read', async () => {
    const h = setup(); h.seed('off'); const held = h.holdRead()
    const reading = h.controller.refresh(room)
    await held.reading
    const retirement = gate()
    const peer = h.peer(async () => { retirement.reached(); await retirement.held; return true })
    const saving = peer.setRoomEnabled(room, false)
    await retirement.reading
    const newer = localStorage.getItem(key)
    held.release()
    expect(await reading).toBe(false)
    expect(localStorage.getItem(key)).toBe(newer)
    retirement.release(); expect(await saving).toBe(true)
  })
  it.each((['refresh', 'On', 'Off'] as const).flatMap(operation =>
    (['account', 'connection', 'lifecycle', 'dispose'] as const).map(boundary => [operation, boundary] as const)))('does not start deferred retirement for %s after %s expiry', async (operation, boundary) => {
    let invoked = 0
    const h = setup(async () => { invoked++; return true }); h.seed('on')
    const reading = operation === 'refresh' ? h.controller.refresh(room) : h.controller.setRoomEnabled(room, operation === 'On')
    if (boundary === 'account') h.setJid('bob@localhost/second')
    else if (boundary === 'connection') h.replaceConnection()
    else if (boundary === 'dispose') h.controller.dispose()
    else h.controller.invalidate()
    expect(await reading).toBe(false)
    expect(invoked).toBe(0)
    expect(h.sent).toEqual([])
  })
  it('passes a live retirement guard through a delayed local mutation', async () => {
    const retirement = gate()
    let guard: (() => boolean) | undefined
    const h = setup(async (account, current) => {
      guard = current; retirement.reached(); await retirement.held
      if (current?.()) localStorage.setItem('retired-account', account)
      return current?.() ?? false
    }); h.seed('on')
    const reading = h.controller.refresh(room)
    await retirement.reading
    expect(guard).toBeTypeOf('function')
    h.controller.invalidate()
    expect(guard?.()).toBe(false)
    retirement.release()
    expect(await reading).toBe(false)
    expect(localStorage.getItem('retired-account')).toBeNull()
  })


  it('resolves accepted Off after another accepted Off joins its durable receipts', async () => {
    const h = setup(); h.seed('on'); h.reads('refuse')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    const firstReceipt = localStorage.getItem(key)
    const peer = h.peer()
    expect(await peer.setRoomEnabled(room, false)).toBe(false)
    expect(localStorage.getItem(key)).not.toBe(firstReceipt)
    expect(JSON.parse(localStorage.getItem(key) ?? '[]')).toEqual([firstReceipt, expect.stringMatching(/^a:/)])
    h.reads('accept'); h.seed('on')
    expect(await h.controller.refresh(room)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
  })
  it('orders controller denial writes behind the existing consent transaction', async () => {
    const h = setup(); h.seed('on')
    const legacy = new RoomReadMarkers(h.deps)
    const scopes: { name: string; stores: string[] }[] = []
    const observed = observeConsentTransactions((db, transaction, mode) => {
      if (mode === 'readwrite') scopes.push({ name: db.name, stores: Array.from(transaction.objectStoreNames) })
    })
    try { expect(await legacy.setEnabled(false)).toBe(true) }
    finally { observed.mockRestore(); legacy.cancelPending() }
    const scope = scopes[0]
    expect(scope).toBeDefined()
    if (!scope) throw new Error('Expected the legacy writer’s consent transaction')
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(scope.name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const transaction = db.transaction(scope.stores, 'readwrite')
    const store = transaction.objectStore(scope.stores[0])
    let release = false
    const started = gate()
    const done = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error)
    })
    const hold = () => { store.get('turn').onsuccess = () => { started.reached(); if (!release) hold() } }
    hold(); await started.reading
    let queued!: (mode?: IDBTransactionMode) => void
    const waiting = new Promise<IDBTransactionMode | undefined>(resolve => { queued = resolve })
    const spy = observeConsentTransactions((db, transaction, mode) => {
      if (db.name === scope.name && Array.from(transaction.objectStoreNames).some(name => scope.stores.includes(name))) queued(mode)
    })
    try {
      const publication = h.holdPublishReply()
      const saving = h.controller.setRoomEnabled(room, false)
      expect(await Promise.race([waiting.then(mode => ({ kind: 'queued', mode })), publication.reading.then(() => ({ kind: 'published' }))]))
        .toEqual({ kind: 'queued', mode: 'readwrite' })
      expect(h.controller.isEnabledFor(room)).toBe(false)
      expect(localStorage.getItem(key)).toBeNull()
      release = true; await done
      await publication.reading
      expect(localStorage.getItem(key) ?? '').toMatch(/^p:/)
      publication.release()
      expect(await saving).toBe(true)
    } finally { release = true; await done; spy.mockRestore(); db.close() }
  })

  it.each(([false, true] as const).flatMap(first =>
    (['storage', 'refresh'] as const).map(channel => [first, channel] as const)))('settles a pending %s save after %s notices', async (first, channel) => {
    const h = setup(); h.seed(first ? 'off' : 'on'); const held = h.holdRead()
    const notify = async () => {
      if (channel === 'storage') window.dispatchEvent(new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }))
      else expect(await h.controller.refresh(room)).toBe(false)
    }
    const saving = h.controller.setRoomEnabled(room, first)
    await held.reading
    h.seed(first ? 'off' : 'on')
    await notify()
    expect(h.controller.state(room).saving).toBe(true)
    const fresh = h.holdRead()
    held.release()
    expect(await Promise.race([fresh.reading.then(() => 'fresh'), saving.then(() => 'settled')])).toBe('fresh')
    expect(h.controller.state(room)).toMatchObject({ enabled: false, saving: true })
    fresh.release()
    expect(await saving).toBe(true)
    expect(h.controller.isEnabledFor(room)).toBe(!first)
    expect(h.controller.state(room).error).toBeUndefined()
    expect(h.publications()).toHaveLength(1)
  })


  it('waits for a new reading when a matching notice arrives at consent commit', async () => {
    const h = setup(); h.seed('off'); const held = h.holdRead()
    const saving = h.controller.setRoomEnabled(room, true)
    await held.reading
    let noticed = false
    observeConsentTransactions((_db, transaction) => {
      if (noticed) return
      noticed = true
      transaction.addEventListener('complete', () => window.dispatchEvent(new StorageEvent('storage', { key, newValue: null })), { once: true })
    })
    const fresh = h.holdRead()
    held.release()
    expect(await Promise.race([fresh.reading.then(() => 'fresh'), saving.then(() => 'settled')])).toBe('fresh')
    expect(h.controller.state(room)).toMatchObject({ enabled: false, saving: true })
    fresh.release()
    expect(await saving).toBe(true)
    expect(h.controller.isEnabledFor(room)).toBe(true)
    expect(h.publications()).toHaveLength(1)
  })

  it.each(([false, true] as const).flatMap(blocked => [false, true].map(notice => [blocked, notice] as const)))('rejects a definite On refusal with prior block %s and notice %s', async (blocked, notice) => {
    const h = setup(); h.seed('on'); h.writes('refuse')
    if (blocked) expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    const before = localStorage.getItem(key)
    const observed: boolean[] = []
    h.controller.subscribe(() => observed.push(h.controller.isEnabledFor(room)))
    const refusal = h.holdRefusal()
    const saving = h.controller.setRoomEnabled(room, true)
    await refusal.reading
    if (notice) expect(await h.controller.refresh(room)).toBe(false)
    refusal.release()
    expect(await saving).toBe(false)
    expect(observed).toEqual([false, false])
    expect(localStorage.getItem(key)).toBe(before)
    if (blocked) expect(await h.reopen().refresh(room)).toBe(false)
    expect(h.publications()).toHaveLength(blocked ? 2 : 1)
  })
  it.each(['before', 'after'] as const)('retains an unconfirmed Off across restart when the peer read finishes %s refusal', async order => {
    const retirement = gate()
    const h = setup(async () => { retirement.reached(); await retirement.held; return true }); h.seed('off')
    const saving = h.controller.setRoomEnabled(room, false)
    await retirement.reading
    const held = h.holdRead()
    const reading = h.peer(async () => true).refresh(room)
    await held.reading
    h.seed('on'); h.writes('refuse')
    if (order === 'before') { held.release(); expect(await reading).toBe(false) }
    retirement.release()
    expect(await saving).toBe(false)
    if (order === 'after') { held.release(); expect(await reading).toBe(false) }
    expect(h.controller.state(room)).toMatchObject({ enabled: false, suppressionSaved: true, error: 'remote' })
    await h.controller.dispose()
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(h.publications()).toHaveLength(1)
  })
  it('does not let an abandoned Off replace another tab’s newer active denial', async () => {
    const firstRetirement = gate(), secondRetirement = gate()
    const h = setup(async () => { firstRetirement.reached(); await firstRetirement.held; return true }); h.seed('off')
    const first = h.controller.setRoomEnabled(room, false)
    await firstRetirement.reading
    expect(await h.peer(async () => true).refresh(room)).toBe(false)
    await h.controller.invalidate()
    const peer = h.peer(async () => { secondRetirement.reached(); await secondRetirement.held; return true })
    const second = peer.setRoomEnabled(room, false)
    await secondRetirement.reading
    const newer = localStorage.getItem(key)
    h.seed('on'); h.writes('refuse'); firstRetirement.release()
    expect(await first).toBe(false)
    expect(localStorage.getItem(key)).toBe(newer)
    expect(await h.reopen().refresh(room)).toBe(false)
    secondRetirement.release(); expect(await second).toBe(false)
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(h.publications()).toHaveLength(1)
  })


  it('does not confirm an unattempted On from a later notice after refused inspection', async () => {
    const h = setup(); h.seed('on'); h.writes('refuse')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    const before = localStorage.getItem(key)
    h.writes('accept')
    const inspection = h.refuseInspection()
    const saving = h.controller.setRoomEnabled(room, true)
    await inspection.reading
    expect(await h.controller.refresh(room)).toBe(false)
    inspection.release()
    expect(await saving).toBe(false)
    expect(h.controller.isEnabledFor(room)).toBe(false)
    expect(localStorage.getItem(key)).toBe(before)
    expect(h.publications()).toHaveLength(1)
  })

  it('keeps live Off through overlapping peer On and a confirmed retry', async () => {
    const h = setup(); h.seed('on'); h.writes('refuse')
    const refusal = h.holdRefusal(), retirement = gate()
    const off = h.controller.setRoomEnabled(room, false); await refusal.reading
    const denial = localStorage.getItem(key)
    h.writes('accept')
    const peer = h.peer(async () => { retirement.reached(); await retirement.held; return true })
    const on = peer.setRoomEnabled(room, true); await retirement.reading
    expect(localStorage.getItem(key)).toBe(denial)
    retirement.release(); expect(await on).toBe(false)
    refusal.release(); expect(await off).toBe(false)
    expect(await h.reopen().refresh(room)).toBe(false)
    const settled = localStorage.getItem(key)
    expect(await peer.setRoomEnabled(room, true)).toBe(true)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: settled, newValue: null }))
    expect(await h.controller.refresh(room)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(3)
  })
  it.each(['connection', 'restart', 'unawaited restart', 'caller'] as const)('retires only abandoned Off after fresh confirmation across %s', async boundary => {
    const h = setup(); h.seed('on'); const reply = h.holdPublishReply(); let current = true
    const saving = h.controller.setRoomEnabled(room, false, () => current)
    await reply.reading
    const pending = localStorage.getItem(key)
    expect(pending).toMatch(/^p:/)
    if (boundary === 'connection') { h.replaceConnection(); h.controller.state(room) }
    else if (boundary === 'restart') await h.controller.dispose()
    else if (boundary === 'unawaited restart') void h.controller.dispose()
    else { current = false; await h.controller.invalidate() }
    const reopened = h.reopen()
    expect(await reopened.refresh(room)).toBe(false)
    expect(localStorage.getItem(key)).toBeNull()
    h.seed('on')
    expect(await reopened.refresh(room)).toBe(true)
    reply.release(); expect(await saving).toBe(false)
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(1)
  })

  it('does not publish an unstarted On after its lifecycle expires', async () => {
    const h = setup(); h.seed('on'); h.writes('refuse')
    const held = h.holdRefusal()
    const off = h.controller.setRoomEnabled(room, false); await held.reading
    h.writes('accept')
    const retirement = gate(), peer = h.peer(async () => {
      retirement.reached(); await retirement.held; return true
    })
    const on = peer.setRoomEnabled(room, true); await retirement.reading
    const invalidated = peer.invalidate(); retirement.release()
    await invalidated; expect(await on).toBe(false)
    expect(h.publications()).toHaveLength(1)
    held.release(); expect(await off).toBe(false)
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(h.publications()).toHaveLength(1)
  })
  it.each(['missing', 'refused'] as const)('saves both choices when optional Web Locks are %s', async mode => {
    const unavailable = mode === 'missing' ? undefined : { request: () => Promise.reject(new DOMException('Coordination denied', 'SecurityError')) }
    vi.stubGlobal('navigator', Object.defineProperty(Object.create(navigator), 'locks', { value: unavailable }))
    const h = setup(); h.seed('on')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(true)
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(await h.controller.setRoomEnabled(room, true)).toBe(true)
    expect(await h.reopen().refresh(room)).toBe(true)
    expect(h.publications()).toHaveLength(2)
  })

  it('keeps an abandoned pending Off through restart when the server is On or unavailable', async () => {
    const h = setup(); h.seed('on'); const reply = h.holdPublishReply()
    const saving = h.controller.setRoomEnabled(room, false); await reply.reading
    await h.controller.dispose()
    const pending = localStorage.getItem(key)
    h.seed('on')
    const reopened = h.reopen()
    expect(await reopened.refresh(room)).toBe(false)
    h.reads('refuse'); expect(await reopened.refresh(room)).toBe(false)
    expect(localStorage.getItem(key)).toBe(pending)
    reply.release(); expect(await saving).toBe(false)
    expect(h.publications()).toHaveLength(1)
  })
  it('recovers a pending generation after its ownership connection closes', async () => {
    const opened = observeDatabases()
    const h = setup(); h.seed('on'); const reply = h.holdPublishReply()
    const saving = h.controller.setRoomEnabled(room, false); await reply.reading
    const pending = localStorage.getItem(key)
    const owner = opened.find(db => pending !== null && db.name.endsWith(pending.slice(2)))
    if (!owner) throw new Error('Expected an attempt ownership connection')
    try {
      const reopened = h.reopen()
      expect(await reopened.refresh(room)).toBe(false)
      expect(localStorage.getItem(key)).toBe(pending)
      owner.close(); await h.controller.invalidate()
      expect(await reopened.refresh(room)).toBe(false)
      expect(localStorage.getItem(key)).toBeNull()
      h.seed('on'); expect(await reopened.refresh(room)).toBe(true)
      reply.release(); expect(await saving).toBe(false)
    } finally { owner.close() }
  })

  it.each(['room', 'account'] as const)('keeps save ownership independent for another %s', async scope => {
    const held = gate(), h = setup(); h.seed('on'); h.writes('refuse')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    h.writes('accept'); h.seed('off')
    const other = new RoomReadConsentController({ ...h.deps,
      getCurrentJid: () => scope === 'account' ? 'bob@localhost/second' : 'alice@localhost/second',
    }, async () => { held.reached(); await held.held; return false })
    const saving = other.setRoomEnabled(scope === 'room' ? replayFixture.room : room, false)
    try {
      await held.reading
      expect(await h.controller.refresh(room)).toBe(false)
      expect(localStorage.getItem(key)).toBeNull()
      h.seed('on'); expect(await h.controller.refresh(room)).toBe(true)
      held.release(); expect(await saving).toBe(false)
      expect(h.publications()).toHaveLength(1)
    } finally { held.release(); await other.dispose() }
  })

  it('follows a confirmed successor Off without retaining the original failed denial in memory', async () => {
    const h = setup(); h.seed('on'); h.writes('refuse')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    const failed = localStorage.getItem(key), retirement = gate(), peer = h.peer(async () => {
      retirement.reached(); await retirement.held; return true
    })
    h.writes('accept')
    const saving = peer.setRoomEnabled(room, false); await retirement.reading
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: failed, newValue: localStorage.getItem(key) }))
    const held = h.holdRead(); retirement.release(); await held.reading
    const accepted = localStorage.getItem(key)
    held.release(); expect(await saving).toBe(true)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: accepted, newValue: null }))
    h.seed('on')
    expect(await h.controller.refresh(room)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(2)
  })

  it('follows retirement of its settled denial while another account is active', async () => {
    const h = setup(); h.seed('on'); h.writes('refuse')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    const failed = localStorage.getItem(key)
    h.setJid('bob@localhost/second'); h.controller.state(room)
    h.writes('accept')
    expect(await h.peer().setRoomEnabled(room, true)).toBe(true)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: failed, newValue: null }))
    h.setJid('alice@localhost/first')
    expect(await h.controller.refresh(room)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(2)
  })

  it.each(['persisted', 'reopened'] as const)('preserves overlapping Off before a held peer finishes: %s', async point => {
    const h = setup(); h.seed('off'); const reply = h.holdPublishReply()
    const first = h.controller.setRoomEnabled(room, true); await reply.reading
    const peerRetirement = gate(), peer = h.peer(async () => {
      peerRetirement.reached(); await peerRetirement.held; return true
    })
    const off = peer.setRoomEnabled(room, false)
    await peer.dispose()
    if (point === 'persisted') {
      expect(localStorage.getItem(key)).not.toBeNull()
    } else {
      expect(await h.reopen().refresh(room)).toBe(false)
    }
    peerRetirement.release(); reply.release()
    await Promise.all([first, off])
  })
  it.each([true, false])('saves compatible private consent %s without Web Locks', async enabled => {
    vi.stubGlobal('navigator', Object.defineProperty(Object.create(navigator), 'locks', { value: undefined }))
    const h = setup(); h.seed(enabled ? 'off' : 'on')
    expect(await h.controller.setRoomEnabled(room, enabled)).toBe(true)
    expect(await h.reopen().refresh(room)).toBe(enabled)
    expect(h.publications()).toHaveLength(1)
  })

  it('persists each overlapping Off without replacing its live peer generation', async () => {
    const h = setup(); h.seed('on'); const reply = h.holdPublishReply()
    const first = h.controller.setRoomEnabled(room, false); await reply.reading
    const original = localStorage.getItem(key), retirement = gate()
    const peer = h.peer(async () => { retirement.reached(); await retirement.held; return true })
    const second = peer.setRoomEnabled(room, false); await retirement.reading
    const stored = localStorage.getItem(key)
    const both: string[] = stored?.startsWith('[') ? JSON.parse(stored) : stored === null ? [] : [stored]
    expect(both).toHaveLength(2); expect(both[0]).toBe(original)
    await peer.dispose(); expect(await second).toBe(false)
    h.seed('on'); expect(await h.reopen().refresh(room)).toBe(false)
    reply.release(); await first
    expect(localStorage.getItem(key)).toBe(both[1])
    expect(await h.reopen().refresh(room)).toBe(false)
    retirement.release()
    expect(h.publications()).toHaveLength(1)
  })

  it('does not inspect a peer denial after its read is invalidated', async () => {
    const h = setup(); h.seed('on'); const reply = h.holdPublishReply()
    const saving = h.controller.setRoomEnabled(room, false); await reply.reading
    const reads: string[] = [], peer = h.peer()
    observeStorage({ read: key => reads.push(key) })
    const reading = peer.refresh(room)
    await peer.invalidate(); expect(await reading).toBe(false)
    expect(reads).toEqual([])
    reply.release(); await saving
  })

  it('does not publish after an unexpected ownership close event', async () => {
    const opened = observeDatabases(), retirement = gate()
    const h = setup(async () => { retirement.reached(); await retirement.held; return true }); h.seed('on')
    const saving = h.controller.setRoomEnabled(room, false); await retirement.reading
    const pending = localStorage.getItem(key)
    const owner = opened.find(db => pending !== null && db.name.endsWith(pending.slice(2)))
    if (!owner) throw new Error('Expected an attempt ownership connection')
    owner.close(); owner.dispatchEvent(new IDBVersionChangeEvent('close'))
    retirement.release()
    expect(await saving).toBe(false)
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(localStorage.getItem(key)).toBe(pending)
    expect(h.publications()).toHaveLength(0)
  })

  it('observes an independently held native witness before retiring its denial', async () => {
    const opened = observeDatabases(), h = setup(); h.seed('on'); const reply = h.holdPublishReply()
    const saving = h.controller.setRoomEnabled(room, false); await reply.reading
    const pending = localStorage.getItem(key)
    const original = opened.find(db => pending !== null && db.name.endsWith(pending.slice(2)))
    if (!original) throw new Error('Expected an attempt ownership connection')
    await h.controller.dispose()
    const owner = await openWitness(original.name)
    try {
      const reopened = h.reopen()
      expect(await reopened.refresh(room)).toBe(false)
      expect(localStorage.getItem(key)).toBe(pending)
      owner.close()
      expect(await reopened.refresh(room)).toBe(false)
      expect(localStorage.getItem(key)).toBeNull()
      h.seed('on'); expect(await reopened.refresh(room)).toBe(true)
      reply.release(); expect(await saving).toBe(false)
    } finally { owner.close() }
  })
  it('does not adopt a newer failed Off from a notice during an On readback', async () => {
    const h = setup(); h.seed('off'); const held = h.holdRead()
    const saving = h.controller.setRoomEnabled(room, true); await held.reading
    h.writes('refuse'); expect(await h.peer().setRoomEnabled(room, false)).toBe(false)
    const failed = localStorage.getItem(key)
    expect(failed ?? '').toMatch(/^f:/)
    expect(await h.controller.refresh(room)).toBe(false)
    held.release(); expect(await saving).toBe(false)
    expect(localStorage.getItem(key)).toBe(failed)
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(h.publications()).toHaveLength(2)
  })

  it('establishes ownership before publishing its durable pending intent', async () => {
    const opened = observeDatabases(), states: boolean[] = []
    observeStorage({ write: (name, value) => {
      if (name === key && value.startsWith('p:')) states.push(opened.some(db => db.name.endsWith(value.slice(2))))
    } })
    const h = setup(); h.seed('on')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(true)
    expect(states).toEqual([true])
    expect(h.publications()).toHaveLength(1)
  })

  it('does not surrender live ownership to a deletion probe', async () => {
    const opened = observeDatabases(), h = setup(); h.seed('on'); const reply = h.holdPublishReply()
    const saving = h.controller.setRoomEnabled(room, false); await reply.reading
    const pending = localStorage.getItem(key)
    const owner = opened.find(db => pending !== null && db.name.endsWith(pending.slice(2)))
    if (!owner) throw new Error('Expected an attempt ownership connection')
    try {
      const observation = await new Promise<'blocked' | 'removed'>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(owner.name)
        request.onblocked = () => resolve('blocked')
        request.onsuccess = () => resolve('removed')
        request.onerror = () => reject(request.error)
      })
      expect(observation).toBe('blocked')
      expect(localStorage.getItem(key)).toBe(pending)
    } finally {
      await h.controller.invalidate(); reply.release(); await saving
    }
  })

  it.each(['failed', 'pending'] as const)('does not use an older receipt to resolve a newer unconfirmed Off: %s', async point => {
    const h = setup(); h.seed('on'); h.reads('refuse')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    const receipt = localStorage.getItem(key)
    expect(receipt ?? '').toMatch(/^a:/)
    h.reads('accept'); h.seed('on')
    const peer = h.peer()
    if (point === 'failed') {
      h.writes('refuse'); expect(await peer.setRoomEnabled(room, false)).toBe(false)
    } else {
      const reply = h.holdPublishReply(), off = peer.setRoomEnabled(room, false)
      await reply.reading; await peer.dispose(); reply.release(); expect(await off).toBe(false)
      h.seed('on')
    }
    const pending = localStorage.getItem(key)
    expect(JSON.parse(pending ?? '[]')).toEqual([receipt, expect.stringMatching(point === 'failed' ? /^f:/ : /^p:/)])
    expect(await h.controller.refresh(room)).toBe(false)
    expect(localStorage.getItem(key)).toBe(pending)
    expect(await h.reopen().refresh(room)).toBe(false)
    h.writes('accept'); expect(await h.controller.setRoomEnabled(room, true)).toBe(true)
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: pending, newValue: null }))
    if (point === 'failed') expect(await peer.refresh(room)).toBe(true)
    expect(await h.reopen().refresh(room)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(3)
  })

  it('does not accept a nested receipt as a confirmed denial record', async () => {
    const h = setup(); h.seed('on'); h.reads('refuse')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    const receipt = localStorage.getItem(key)
    expect(receipt ?? '').toMatch(/^a:/)
    const malformed = JSON.stringify([receipt, JSON.stringify([receipt])])
    localStorage.setItem(key, malformed)
    h.reads('accept'); h.seed('on')
    expect(await h.controller.refresh(room)).toBe(false)
    expect(localStorage.getItem(key)).toBe(malformed)
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(await h.controller.setRoomEnabled(room, true)).toBe(true)
    expect(await h.reopen().refresh(room)).toBe(true)
    expect(localStorage.getItem(key)).toBeNull()
    expect(h.publications()).toHaveLength(2)
  })

  it('does not adopt a failed Off committed during notice capture', async () => {
    const h = setup(); h.seed('off'); const held = h.holdRead()
    const saving = h.controller.setRoomEnabled(room, true); await held.reading
    h.writes('refuse'); expect(await h.peer().setRoomEnabled(room, false)).toBe(false)
    const failed = localStorage.getItem(key)
    if (failed === null) throw new Error('Expected the peer failed-Off record')
    expect(failed).toMatch(/^f:/)
    localStorage.removeItem(key)
    let armed = true
    observeStorage({ read: name => {
      if (name !== key || !armed) return
      armed = false
      queueMicrotask(() => {
        localStorage.setItem(key, failed)
        window.dispatchEvent(new StorageEvent('storage', { key, oldValue: null, newValue: failed }))
      })
    } })
    expect(await h.controller.refresh(room)).toBe(false)
    held.release(); expect(await saving).toBe(false)
    expect(armed).toBe(false)
    expect(localStorage.getItem(key)).toBe(failed)
    expect(await h.reopen().refresh(room)).toBe(false)
    expect(h.publications()).toHaveLength(2)
  })
  it.each(['saved', 'refused'] as const)('reports the local Off accurately when witness opening fails: %s', async storage => {
    const open = indexedDB.open.bind(indexedDB)
    vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
      if (name.startsWith('fluux-room-read-attempt:')) throw new DOMException('Witness refused', 'SecurityError')
      return open(name, version)
    })
    if (storage === 'refused') failStorage('setItem')
    const h = setup(); h.seed('on')
    expect(await h.controller.setRoomEnabled(room, false)).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, saving: false,
      server: 'unknown', suppressionSaved: storage === 'saved', error: storage === 'saved' ? 'remote' : 'local' })
    if (storage === 'saved') {
      expect(localStorage.getItem(key) ?? '').toMatch(/^f:/)
      expect(await h.reopen().refresh(room)).toBe(false)
    }
    expect(h.publications()).toHaveLength(0)
  })
  it('bounds a second native probe behind an independently held connection', async () => {
    const name = 'fixture-room-consent:' + room, owner = await openWitness(name)
    let second: Promise<boolean> | undefined
    try {
      expect(await consentAttemptIdle(name)).toBe(false)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const observations: boolean[] = []
      second = consentAttemptIdle(name)
      void second.then(idle => observations.push(idle))
      await vi.runOnlyPendingTimersAsync()
      expect(observations).toEqual([false])
      owner.close(); await second
      const removed = await new Promise<boolean>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name)
        request.onsuccess = () => resolve(true)
        request.onblocked = () => resolve(false)
        request.onerror = () => reject(request.error)
      })
      expect(removed).toBe(true)
      expect(observations).toEqual([false])
    } finally { owner.close(); vi.useRealTimers(); await second }
  })
  it('bounds ownership opening and closes a connection delivered after timeout', async () => {
    const name = 'fixture-room-consent:' + room, owner = await openWitness(name), opened = observeDatabases()
    let release: (() => Promise<boolean>) | undefined
    let opening: Promise<void> | undefined
    try {
      expect(await consentAttemptIdle(name)).toBe(false)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let refused = false
      opening = holdConsentAttempt(name, () => {}).then(value => { release = value }, () => { refused = true })
      await vi.runOnlyPendingTimersAsync()
      expect(refused).toBe(true)
      owner.close(); await opening
      expect(await deleteWitnessVersion(name)).toBe(0)
    } finally {
      owner.close(); vi.useRealTimers(); await opening; await release?.()
      for (const db of opened) db.close()
    }
  })

  it('removes a new witness whose upgrade starts before expiry but succeeds late', async () => {
    const name = 'fixture-room-consent-created:' + room
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const opened = observeDatabases(() => vi.runOnlyPendingTimers())
    let release: (() => Promise<boolean>) | undefined
    try {
      let refused = false
      await holdConsentAttempt(name, () => {}).then(value => { release = value }, () => { refused = true })
      expect(refused).toBe(true)
      expect(await deleteWitnessVersion(name)).toBe(0)
    } finally {
      vi.useRealTimers(); await release?.()
      for (const db of opened) db.close()
      await deleteWitnessVersion(name)
    }
  })
  it('does not delete an existing live witness when its own open expires', async () => {
    const name = 'fixture-room-consent-existing:' + room, owner = await openWitness(name)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const opened = observeDatabases(() => vi.runOnlyPendingTimers())
    const deletions = vi.spyOn(indexedDB, 'deleteDatabase')
    let release: (() => Promise<boolean>) | undefined
    try {
      let refused = false
      await holdConsentAttempt(name, () => {}).then(value => { release = value }, () => { refused = true })
      expect(refused).toBe(true)
      expect(deletions).not.toHaveBeenCalled()
      expect(await deleteWitnessVersion(name)).toBe(1)
    } finally {
      owner.close(); vi.useRealTimers(); await release?.()
      for (const db of opened) db.close()
      await deleteWitnessVersion(name)
    }
  })

})
