import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash, webcrypto } from 'node:crypto'
import { client, xml, type Element } from '@xmpp/client'
import type { ModuleDependencies } from './BaseModule'
import { createPresenceReader } from '../presenceReader'
import { RoomReadConsentController } from './RoomReadConsentController'
import { RoomReadPreference, ROOM_READ_PREFERENCE_NS } from './RoomReadPreference'
import fixture from './fixtures/roomReadMarkers.json'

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
function harness(retire: (account: string) => Promise<boolean> = async () => true) {
  let jid: string | null = 'alice@localhost/first'
  let connection: ReturnType<ModuleDependencies['getXmpp']> = null
  let entry: Element | undefined
  let held: ReturnType<typeof gate> | undefined
  let heldPublish: ReturnType<typeof gate> | undefined
  let writes: 'accept' | 'refuse' | 'lose-accepted' = 'accept'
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
      if (command.is('configure', OWNER)) return result(xml('pubsub', { xmlns: OWNER }, xml('configure', { node: NODE },
        xml('x', { xmlns: DATA, type: 'form' }, ...Object.entries({ FORM_TYPE: `${PUBSUB}#node_config`,
          'pubsub#persist_items': '1', 'pubsub#access_model': 'whitelist', 'pubsub#publish_model': 'publishers', 'pubsub#max_items': '1',
        }).map(([name, value]) => xml('field', { var: name, ...(name === 'FORM_TYPE' ? { type: 'hidden' } : {}) }, xml('value', {}, value)))))))
      if (command.is('affiliations', OWNER)) return result(xml('pubsub', { xmlns: OWNER }, xml('affiliations', { node: NODE },
        xml('affiliation', { jid: 'alice@localhost', affiliation: 'owner' }))))
      if (command.is('publish', PUBSUB)) {
        if (writes === 'refuse') throw Object.assign(new Error('Refused'), { condition: 'forbidden' })
        entry = command.getChild('item', PUBSUB)
        if (heldPublish) { const pending = heldPublish; heldPublish = undefined; pending.reached(); await pending.held }
        if (writes === 'lose-accepted') throw new Error('Reply lost after acceptance')
        return result()
      }
      if (command.is('items', PUBSUB)) {
        const response = result(xml('pubsub', { xmlns: PUBSUB }, xml('items', { node: NODE }, ...(entry ? [entry] : []))))
        if (held) { const pending = held; held = undefined; pending.reached(); await pending.held }
        return response
      }
      throw Object.assign(new Error('Unsupported request'), { condition: 'feature-not-implemented' })
    },
  }
  const controller = new RoomReadConsentController(deps, retire)
  const controllers = [controller]
  return { controller, sent,
    seed: (value?: string) => { entry = value === undefined ? undefined : xml('item', { id: JSON.stringify([room, 'read-position']) },
      xml('setting', { xmlns: NS, room, key: 'read-position', value })) },
    writes: (value: typeof writes) => { writes = value },
    holdRead: () => { held = gate(); return held },
    holdPublishReply: () => { heldPublish = gate(); return heldPublish },
    setJid: (value: string | null) => { jid = value },
    replaceConnection: () => { connection = client({ service: 'ws://127.0.0.1:5287/ws', domain: 'localhost', username: 'alice' }) },
    reopen: () => { const next = new RoomReadConsentController(deps, retire); controllers.push(next); return next },
    peer: () => {
      const next = new RoomReadConsentController({ ...deps, getCurrentJid: () => 'alice@localhost/second' }, retire)
      controllers.push(next); return next
    },
    publications: () => sent.filter(iq => iq.getChild('pubsub', PUBSUB)?.getChild('publish', PUBSUB)),
    dispose: () => controllers.forEach(value => value.dispose()),
  }
}

const active: ReturnType<typeof harness>[] = []
function setup(retire?: (account: string) => Promise<boolean>) { const result = harness(retire); active.push(result); return result }
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.unstubAllGlobals() })
beforeEach(() => { localStorage.clear() })
afterEach(() => {
  active.splice(0).forEach(value => value.dispose())
  releaseGates.splice(0).forEach(release => release())
  vi.restoreAllMocks()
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
    expect(localStorage.getItem(key)).toBe('off')
    expect(await saving).toBe(false)
    expect(h.controller.state(room)).toMatchObject({ enabled: false, server: 'on', suppressionSaved: true, error: 'remote' })
    const reopened = h.reopen()
    expect(reopened.state(room)).toMatchObject({ enabled: false, error: 'remote' })
    expect(await reopened.refresh(room)).toBe(false)
    expect(localStorage.getItem(key)).toBe('off')
    expect(h.publications()).toHaveLength(1)
  })
  it('reports unsaved suppression and keeps memory Off when local saving also fails', async () => {
    const h = setup(); h.seed('on'); await h.controller.refresh(room); h.writes('refuse')
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage full') })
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
  it.each([false, true])('converges on the later accepted opposite choice after its own %s write was accepted', async first => {
    const h = setup(); h.seed(first ? 'off' : 'on')
    const peer = h.peer()
    const held = h.holdPublishReply()
    const saving = h.controller.setRoomEnabled(room, first)
    await held.reading
    expect(await peer.setRoomEnabled(room, !first)).toBe(true)
    held.release()
    const saved = await saving
    expect(h.controller.isEnabledFor(room)).toBe(!first)
    expect(peer.isEnabledFor(room)).toBe(!first)
    expect(saved).toBe(true)
    expect(h.publications().map(iq => iq.getChild('pubsub', PUBSUB)!.getChild('publish', PUBSUB)!
      .getChild('item', PUBSUB)!.getChild('setting', NS)!.attrs.value)).toEqual([first ? 'on' : 'off', first ? 'off' : 'on'])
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
})
