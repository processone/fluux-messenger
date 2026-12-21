import { readFileSync } from 'node:fs'
import { URL as NodeURL } from 'node:url'
import { Blob, resolveObjectURL } from 'node:buffer'
import { createHash } from 'node:crypto'
import { xml, type Element } from '@xmpp/client'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { XMPPClient } from '../XMPPClient'
import { roomStore } from '../../stores/roomStore'
import { cacheAvatar, clearAllAvatarData, clearAllAvatars, getAvatarHash, refreshAllBlobUrls } from '../../utils/avatarCache'
import { NS_DATA_FORMS, NS_DISCO_INFO, NS_MAM, NS_MUC, NS_MUC_USER, NS_VCARD_TEMP, NS_VCARD_UPDATE } from '../namespaces'
import { RequestTimeoutError } from '../errors'
import { StateSnapshot } from './stateSnapshot'
import { sessionStorageAdapter } from '../../utils/sessionStorageAdapter'

const ROOM = 'release-planning@conference.example.org'
const ACCOUNT = 'alex@example.org'
const OWN = `${ACCOUNT}/desktop`
const [initial, replacement] = ['first', 'second'].map(name => {
  const bytes = readFileSync(new NodeURL(`./fixtures/room-avatars/${name}.png`, import.meta.url))
  return { bytes, hash: createHash('sha1').update(bytes).digest('hex') }
})
const missingHash = '76af97c379d7e4f0ced8a02a8cbf35abf5dae0d9'
const mismatchHash = '80d4dac917648bb5c43bb499759e9a98c047d988'
const database = new IDBFactory()
const photo = ({ bytes }: typeof initial) => xml('PHOTO', {},
  xml('TYPE', {}, 'image/png'), xml('BINVAL', {}, bytes.toString('base64')))
const refresh = () => xml('message', { from: ROOM, type: 'groupchat' },
  xml('x', { xmlns: NS_MUC_USER }, xml('status', { code: '104' })))
const ownPresence = (show?: string) => xml('presence', { from: `${ROOM}/Alex`, to: OWN },
  ...(show ? [xml('show', {}, show)] : []), xml('x', { xmlns: NS_MUC_USER }, xml('item', { affiliation: 'member', role: 'participant' }), xml('status', { code: '110' })))

describe('XEP-0486 room avatar discovery', () => {
  let client: XMPPClient
  let advertised: string[] | undefined
  let discoReplies: Array<() => Promise<Element>>
  let photos: Element[]
  let vCardTargets: string[]
  let firstVCard: Promise<Element> | undefined
  let outgoing: Element[]
  let supportsMAM: boolean

  beforeEach(() => {
    vi.stubGlobal('indexedDB', database)
    vi.stubGlobal('Blob', Blob)
    roomStore.getState().reset()
    roomStore.getState().addRoom({ jid: ROOM, name: 'Release planning', nickname: 'Alex',
      joined: false, isBookmarked: true, occupants: new Map(), typingUsers: new Set(), unreadCount: 0, mentionsCount: 0 })
    advertised = [initial.hash.toUpperCase()]
    discoReplies = []
    photos = [photo(initial)]
    vCardTargets = []
    firstVCard = undefined
    outgoing = []
    supportsMAM = false
    client = new class extends XMPPClient {
      constructor() {
        super({ debug: false })
        this.currentJid = OWN
      }
      protected override async sendStanza(stanza: Element) { outgoing.push(stanza) }
      override async sendIQ(iq: Element) {
        if (iq.getChild('query', NS_DISCO_INFO)) return discoReplies.shift()?.() ?? disco(advertised)
        if (iq.getChild('query', NS_MAM)) {
          outgoing.push(iq)
          return xml('iq', { type: 'result', from: ROOM }, xml('fin', { xmlns: NS_MAM, complete: 'true' }))
        }
        if (iq.getChild('vCard', NS_VCARD_TEMP)) {
          vCardTargets.push(iq.attrs.to)
          if (vCardTargets.length === 1 && firstVCard) return firstVCard
          return vcard(photos)
        }
        throw new Error(`Unexpected IQ to ${iq.attrs.to ?? 'own server'}`)
      }
    }()
  })

  afterEach(async () => {
    client.destroy()
    await clearAllAvatarData()
    await sessionStorageAdapter.clearRooms?.(ACCOUNT)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function disco(hashes: string[] | undefined, formType = 'hidden') {
    return xml('iq', { type: 'result', from: ROOM },
      xml('query', { xmlns: NS_DISCO_INFO }, xml('identity', { category: 'conference', type: 'text', name: 'Release planning' }),
        ...(supportsMAM ? [xml('feature', { var: NS_MAM })] : []),
        ...(hashes ? [xml('x', { xmlns: NS_DATA_FORMS, type: 'result' },
          xml('field', { var: 'FORM_TYPE', type: formType }, xml('value', {}, 'http://jabber.org/protocol/muc#roominfo')),
          ...(hashes.length ? [xml('field', { var: 'muc#roominfo_avatarhash', type: 'text-multi' },
            ...hashes.map(hash => xml('value', {}, hash)))] : []))] : [])))
  }

  function vcard(selectedPhotos: Element[]) {
    return xml('iq', { type: 'result', from: ROOM }, xml('vCard', { xmlns: NS_VCARD_TEMP }, ...selectedPhotos))
  }

  function legacyPresence(hash?: string) {
    return xml('presence', { from: ROOM }, ...(hash ? [xml('x', { xmlns: NS_VCARD_UPDATE }, xml('photo', {}, hash))] : []))
  }

  function prepareRefresh() {
    const apply = vi.spyOn(client.profile, 'applyRoomAvatarDiscovery')
    return async () => {
      const previous = apply.mock.calls.length
      client.rooms.handle(refresh())
      await vi.waitFor(() => expect(apply.mock.calls.length).toBe(previous + 1))
      await apply.mock.results[previous].value
    }
  }

  const room = () => roomStore.getState().getRoom(ROOM)
  const joinFrames = (frames: Element[]) => frames.filter(stanza => stanza.getChild('x', NS_MUC)).map(stanza => stanza.attrs.to)
  async function displayedImage(image: typeof initial) {
    expect(room()?.avatarHash).toBe(image.hash)
    const blob = resolveObjectURL(room()?.avatar ?? '')
    expect(blob?.type).toBe('image/png')
    expect(Buffer.from(await blob!.arrayBuffer())).toEqual(image.bytes)
    expect(await getAvatarHash(ROOM)).toBe(image.hash)
  }

  it('joins once and keeps a verified avatar across repeated discovery and own status', async () => {
    supportsMAM = true
    const lookup = vi.spyOn(client.profile, 'applyRoomAvatarDiscovery')
    await client.rooms.joinRoom(ROOM, 'Alex')
    expect(vCardTargets).toEqual([])
    client.rooms.handle(ownPresence())
    await lookup.mock.results[0]?.value
    await displayedImage(initial)
    await vi.waitFor(() => {
      expect(outgoing.filter(stanza => stanza.getChild('query', NS_MAM)).map(stanza => stanza.attrs.to)).toEqual([ROOM])
    })
    expect(vCardTargets).toEqual([ROOM])

    await Promise.all(lookup.mock.results.map(result => result.value))
    await prepareRefresh()()
    const joined = vi.fn()
    client.subscribe('room:joined', joined)
    client.rooms.handle(ownPresence('away'))
    expect(joined).not.toHaveBeenCalled()
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM])
    expect(joinFrames(outgoing)).toEqual([`${ROOM}/Alex`])
  })

  it('selects advertised alternatives from the vCard or the cache and ignores unusable vCards', async () => {
    roomStore.getState().setRoomJoined(ROOM, true)
    const rediscover = prepareRefresh()
    await rediscover()
    await displayedImage(initial)
    advertised = [missingHash, replacement.hash]
    photos = [photo(initial), photo(replacement)]
    await rediscover()
    await displayedImage(replacement)

    advertised = [mismatchHash]
    photos = [photo(initial)]
    await rediscover()
    await displayedImage(replacement)

    advertised = [missingHash]
    photos = []
    await rediscover()
    await displayedImage(replacement)

    advertised = [missingHash, initial.hash]
    await rediscover()
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM, ROOM, ROOM, ROOM])
    expect(joinFrames(outgoing)).toEqual([])
  })

  it('keeps discovery authoritative through legacy presence and blob recovery, until confirmed removal', async () => {
    roomStore.getState().setRoomJoined(ROOM, true)
    const rediscover = prepareRefresh()
    let releaseLegacy!: (stanza: Element) => void
    firstVCard = new Promise(resolve => { releaseLegacy = resolve })
    const recover = vi.spyOn(client.profile, 'fetchRoomAvatar')
    client.contacts.handle(legacyPresence(initial.hash))
    await vi.waitFor(() => expect(vCardTargets).toEqual([ROOM]))
    await rediscover()
    releaseLegacy(vcard([photo(replacement)]))
    await recover.mock.results[0].value
    await displayedImage(initial)
    client.contacts.handle(legacyPresence(replacement.hash))
    client.contacts.handle(legacyPresence())
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM, ROOM])

    await clearAllAvatars()
    photos = [photo(replacement)]
    await client.profile.refreshAllAvatarBlobUrls()
    await recover.mock.results[1]?.value
    expect(vCardTargets).toEqual([ROOM, ROOM, ROOM])
    expect(room()?.avatar).toBeUndefined()
    expect(await getAvatarHash(ROOM)).toBe(initial.hash)

    expect(await client.profile.restoreRoomAvatarFromCache(ROOM, replacement.hash)).toBe(false)
    advertised = [replacement.hash]
    await rediscover()
    await displayedImage(replacement)
    const query = vi.spyOn(client.rooms, 'queryRoomFeatures')
    discoReplies.push(async () => disco([], 'text-single'))
    client.rooms.handle(refresh())
    await query.mock.results.at(-1)?.value
    await displayedImage(replacement)
    advertised = []
    await rediscover()
    expect(room()?.avatar).toBeUndefined()
    expect(room()?.avatarHash).toBeUndefined()
    expect(await getAvatarHash(ROOM)).toBeNull()
    expect(vCardTargets).toEqual([ROOM, ROOM, ROOM, ROOM])
  })

  it('restores discovery authority with a resumed membership, but accepts legacy presence after a fresh join', async () => {
    roomStore.getState().setRoomJoined(ROOM, true)
    await prepareRefresh()()
    const snapshot = new StateSnapshot({ storageAdapter: sessionStorageAdapter, getJid: () => ACCOUNT })
    await snapshot.flush()
    roomStore.getState().reset()
    await snapshot.hydrate(ACCOUNT)
    await client.profile.refreshAllAvatarBlobUrls()
    client.contacts.handle(legacyPresence())
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM])
    expect(joinFrames(outgoing)).toEqual([])

    await client.rooms.leaveRoom(ROOM)
    advertised = undefined
    await client.rooms.joinRoom(ROOM, 'Alex')
    client.rooms.handle(ownPresence())
    photos = [photo(replacement)]
    const legacy = vi.spyOn(client.profile, 'fetchRoomAvatar')
    client.contacts.handle(legacyPresence(replacement.hash))
    await legacy.mock.results[0]?.value
    await displayedImage(replacement)
    expect(vCardTargets).toEqual([ROOM, ROOM])
    expect(joinFrames(outgoing)).toEqual([`${ROOM}/Alex`])
  })

  it('clears a previously discovered avatar and its mapping when a fresh join confirms withdrawal', async () => {
    await client.rooms.joinRoom(ROOM, 'Alex')
    const apply = vi.spyOn(client.profile, 'applyRoomAvatarDiscovery')
    client.rooms.handle(ownPresence())
    await apply.mock.results[0]?.value
    await displayedImage(initial)
    await client.rooms.leaveRoom(ROOM)

    advertised = []
    photos = []
    await client.rooms.joinRoom(ROOM, 'Alex')
    client.rooms.handle(ownPresence())
    await apply.mock.results[1]?.value
    expect(room()?.joined).toBe(true)
    expect(room()?.avatar).toBeUndefined()
    expect(room()?.avatarHash).toBeUndefined()
    expect(await getAvatarHash(ROOM)).toBeNull()
    expect(vCardTargets).toEqual([ROOM])
    expect(joinFrames(outgoing)).toEqual([`${ROOM}/Alex`, `${ROOM}/Alex`])
  })

  it.each([
    { source: 'the prior discovery', legacy: false },
    { source: 'fresh legacy presence', legacy: true },
  ])('after a rejoin timeout clears the picture only if its source is still discovery ($source)', async ({ legacy }) => {
    await client.rooms.joinRoom(ROOM, 'Alex')
    const apply = vi.spyOn(client.profile, 'applyRoomAvatarDiscovery')
    client.rooms.handle(ownPresence())
    await apply.mock.results[0]?.value
    await displayedImage(initial)
    await client.rooms.leaveRoom(ROOM)

    let answerRetry!: (reply: Element) => void
    const retry = new Promise<Element>(resolve => { answerRetry = resolve })
    discoReplies.push(() => Promise.reject(new RequestTimeoutError(10_000)), () => retry)
    await client.rooms.joinRoom(ROOM, 'Alex')
    client.rooms.handle(ownPresence())
    await displayedImage(initial)
    const beforeResume = room()?.avatar
    await client.profile.refreshAllAvatarBlobUrls()
    expect(room()?.avatar).not.toBe(beforeResume)
    await displayedImage(initial)

    if (legacy) client.contacts.handle(legacyPresence(initial.hash))
    answerRetry(disco([]))
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(2))
    await apply.mock.results[1]?.value
    if (legacy) {
      await displayedImage(initial)
    } else {
      expect(room()?.avatar).toBeUndefined()
      expect(await getAvatarHash(ROOM)).toBeNull()
    }
    expect(vCardTargets).toEqual([ROOM])
  })

  it.each(['join', 'recovery'] as const)('uses the legacy vCard after a retained discovery cache miss on %s', async mode => {
    await client.rooms.joinRoom(ROOM, 'Alex')
    const load = vi.spyOn(client.profile, 'loadJoinedRoomAvatar')
    client.rooms.handle(ownPresence())
    await load.mock.results[0]?.value
    await displayedImage(initial)
    await client.rooms.leaveRoom(ROOM)
    await clearAllAvatars()
    if (mode === 'join') {
      await refreshAllBlobUrls()
      roomStore.getState().updateRoom(ROOM, { avatar: undefined })
    }
    advertised = undefined
    photos = [photo(replacement)]
    await client.rooms.joinRoom(ROOM, 'Alex')
    client.rooms.handle(ownPresence())
    await load.mock.results[1]?.value
    if (mode === 'recovery') {
      const fetch = vi.spyOn(client.profile, 'fetchRoomAvatar')
      await client.profile.refreshAllAvatarBlobUrls()
      await fetch.mock.results[0]?.value
    }
    const shown = room()?.avatar
    const blob = resolveObjectURL(shown ?? '')
    expect(blob?.type).toBe('image/png')
    expect(Buffer.from(await blob!.arrayBuffer())).toEqual(replacement.bytes)
    const mapped = await getAvatarHash(ROOM)
    expect(mapped).toBe(room()?.avatarHash)
    expect(mapped).not.toBe(initial.hash)
    expect(vCardTargets).toEqual([ROOM, ROOM])
    advertised = []
    await prepareRefresh()()
    expect(room()?.avatar).toBe(shown)
    expect(await getAvatarHash(ROOM)).toBe(mapped)
  })

  it('discards a displayed legacy mismatch when the same hash is advertised by discovery', async () => {
    roomStore.getState().setRoomJoined(ROOM, true)
    photos = [photo(replacement)]
    const legacy = vi.spyOn(client.profile, 'fetchRoomAvatar')
    client.contacts.handle(legacyPresence(initial.hash))
    await legacy.mock.results[0]?.value
    expect(room()?.avatar).toBe(`data:image/png;base64,${replacement.bytes.toString('base64')}`)
    expect(await getAvatarHash(ROOM)).toBe(initial.hash)

    await prepareRefresh()()
    expect(room()?.avatar).toBeUndefined()
    expect(await getAvatarHash(ROOM)).toBeNull()
    expect(vCardTargets).toEqual([ROOM, ROOM])
  })

  it.each([false, true])('preserves a legacy image when discovery never adopts a replacement (rejoin: %s)', async (rejoin) => {
    roomStore.getState().setRoomJoined(ROOM, true)
    const legacy = vi.spyOn(client.profile, 'fetchRoomAvatar')
    client.contacts.handle(legacyPresence(initial.hash))
    await legacy.mock.results[0]?.value
    await displayedImage(initial)

    const rediscover = prepareRefresh()
    advertised = [replacement.hash]
    photos = [photo(initial)]
    await rediscover()
    await displayedImage(initial)
    advertised = []
    if (rejoin) {
      await client.rooms.leaveRoom(ROOM)
      await client.rooms.joinRoom(ROOM, 'Alex')
      const apply = vi.mocked(client.profile.applyRoomAvatarDiscovery)
      client.rooms.handle(ownPresence())
      await apply.mock.results[1]?.value
    } else await rediscover()
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM, ROOM])
  })

  it('saves the mapping when discovery adopts an already displayed shared cache image', async () => {
    roomStore.getState().setRoomJoined(ROOM, true)
    await cacheAvatar(initial.hash, initial.bytes.toString('base64'), 'image/png')
    const legacy = vi.spyOn(client.profile, 'fetchRoomAvatar')
    client.contacts.handle(legacyPresence(initial.hash))
    await legacy.mock.results[0]?.value
    expect(await getAvatarHash(ROOM)).toBeNull()
    const shown = room()?.avatar
    expect(shown).toMatch(/^blob:/)

    await prepareRefresh()()
    expect(room()?.avatar).toBe(shown)
    await displayedImage(initial)
    expect(vCardTargets).toEqual([])
  })

  it('keeps inspection read-only and applies the newest usable refresh in this membership', async () => {
    roomStore.getState().setRoomJoined(ROOM, true)
    const query = vi.spyOn(client.rooms, 'queryRoomFeatures')
    expect((await client.rooms.queryRoomFeatures(ROOM))?.avatarHashes).toEqual([initial.hash])
    expect(vCardTargets).toEqual([])
    expect(room()?.avatar).toBeUndefined()

    const apply = vi.spyOn(client.profile, 'applyRoomAvatarDiscovery')
    let release!: (stanza: Element) => void
    const hold = () => new Promise<Element>(resolve => { release = resolve })
    discoReplies.push(hold, () => Promise.reject(new RequestTimeoutError(10_000)))
    client.rooms.handle(refresh())
    client.rooms.handle(refresh())
    await query.mock.results.at(-1)?.value
    release(disco([initial.hash]))
    await vi.waitFor(() => expect(apply.mock.calls.length).toBe(1))
    await apply.mock.results[0].value
    await displayedImage(initial)

    discoReplies.push(hold)
    client.rooms.handle(refresh())
    advertised = ['malformed hash']
    client.rooms.handle(refresh())
    await query.mock.results.at(-1)?.value
    release(disco([initial.hash]))
    await vi.waitFor(() => expect(apply.mock.calls.length).toBe(2))
    await apply.mock.results[1].value
    await displayedImage(initial)

    discoReplies.push(hold)
    client.rooms.handle(refresh())
    advertised = [replacement.hash]
    photos = [photo(replacement)]
    client.rooms.handle(refresh())
    await vi.waitFor(() => expect(apply.mock.calls.length).toBe(3))
    await apply.mock.results[2].value
    release(disco([]))
    await query.mock.results.at(-2)?.value
    await displayedImage(replacement)
    expect(vCardTargets).toEqual([ROOM, ROOM])
  })
})
