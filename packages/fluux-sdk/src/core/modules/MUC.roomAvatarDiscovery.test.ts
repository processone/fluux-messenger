import { readFileSync } from 'node:fs'
import { URL as NodeURL } from 'node:url'
import { Blob, resolveObjectURL } from 'node:buffer'
import { createHash } from 'node:crypto'
import { xml, type Element } from '@xmpp/client'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { XMPPClient } from '../XMPPClient'
import { roomStore } from '../../stores/roomStore'
import { clearAllAvatarData, getAvatarHash } from '../../utils/avatarCache'
import { NS_DATA_FORMS, NS_DISCO_INFO, NS_MUC, NS_MUC_USER, NS_VCARD_TEMP } from '../namespaces'

const ROOM = 'release-planning@conference.example.org'
const OWN = 'alex@example.org/desktop'
const images = ['apps/fluux/public/favicon.png', 'apps/fluux/src-tauri/icons/Square150x150Logo.png',
  'apps/fluux/src-tauri/icons/Square30x30Logo.png', 'apps/fluux/public/apple-touch-icon.png'].map(path => {
  const bytes = readFileSync(new NodeURL(`../../../../../${path}`, import.meta.url))
  return { bytes, hash: createHash('sha1').update(bytes).digest('hex') }
})
const [initial, replacement, unrelated, unavailable] = images
const database = new IDBFactory()
const photo = ({ bytes }: typeof initial) => xml('PHOTO', {},
  xml('TYPE', {}, 'image/png'), xml('BINVAL', {}, bytes.toString('base64')))
const refresh = () => xml('message', { from: ROOM, type: 'groupchat' },
  xml('x', { xmlns: NS_MUC_USER }, xml('status', { code: '104' })))
const ownPresence = (show?: string) => xml('presence', { from: `${ROOM}/Alex`, to: OWN },
  ...(show ? [xml('show', {}, show)] : []), xml('x', { xmlns: NS_MUC_USER }, xml('item', { affiliation: 'member', role: 'participant' }), xml('status', { code: '110' })))

// FLM-2039: joined rooms learn their verified picture from discovery without legacy presence.
describe('XEP-0486 room avatar discovery', () => {
  let client: XMPPClient
  let advertisedHash: string | undefined
  let photos: Element[]
  let vCardTargets: string[]
  let outgoing: Element[]

  beforeEach(() => {
    vi.stubGlobal('indexedDB', database)
    vi.stubGlobal('Blob', Blob)
    roomStore.getState().reset()
    roomStore.getState().addRoom({ jid: ROOM, name: 'Release planning', nickname: 'Alex',
      joined: false, isBookmarked: true, occupants: new Map(), typingUsers: new Set(), unreadCount: 0, mentionsCount: 0 })
    advertisedHash = initial.hash.toUpperCase()
    photos = [photo(initial)]
    vCardTargets = []
    outgoing = []
    client = new class extends XMPPClient {
      constructor() {
        super({ debug: false })
        this.currentJid = OWN
      }
      protected override async sendStanza(stanza: Element) { outgoing.push(stanza) }
      override async sendIQ(iq: Element) {
        if (iq.getChild('query', NS_DISCO_INFO)) {
          return xml('iq', { type: 'result', from: iq.attrs.to, id: iq.attrs.id },
            xml('query', { xmlns: NS_DISCO_INFO }, xml('identity', { category: 'conference', type: 'text', name: 'Release planning' }),
              xml('x', { xmlns: NS_DATA_FORMS, type: 'result' },
                xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, 'http://jabber.org/protocol/muc#roominfo')),
                ...(advertisedHash ? [xml('field', { var: 'muc#roominfo_avatarhash', type: 'text-multi' }, xml('value', {}, advertisedHash))] : []))))
        }
        if (iq.getChild('vCard', NS_VCARD_TEMP)) {
          vCardTargets.push(iq.attrs.to)
          return xml('iq', { type: 'result', from: iq.attrs.to, id: iq.attrs.id }, xml('vCard', { xmlns: NS_VCARD_TEMP }, ...photos))
        }
        throw new Error(`Unexpected IQ to ${iq.attrs.to ?? 'own server'}`)
      }
    }()
  })

  afterEach(async () => {
    client.destroy()
    await clearAllAvatarData()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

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
    const lookup = vi.spyOn(client.profile, 'fetchDiscoveredRoomAvatar')
    await client.rooms.joinRoom(ROOM, 'Alex')
    expect(vCardTargets).toEqual([])
    client.rooms.handle(ownPresence())
    await lookup.mock.results[0]?.value
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM])

    await client.rooms.queryRoomFeatures(ROOM)
    await Promise.all(lookup.mock.results.map(result => result.value))
    const joined = vi.fn()
    client.subscribe('room:joined', joined)
    client.rooms.handle(ownPresence('away'))
    expect(joined).not.toHaveBeenCalled()
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM])
    expect(joinFrames(outgoing)).toEqual([`${ROOM}/Alex`])
  })

  it('refreshes an already joined room, keeping the last good picture on empty or mismatched replies', async () => {
    roomStore.getState().setRoomJoined(ROOM, true)
    const lookup = vi.spyOn(client.profile, 'fetchDiscoveredRoomAvatar')
    const rediscover = async () => {
      const previous = lookup.mock.calls.length
      client.rooms.handle(refresh())
      await vi.waitFor(() => expect(lookup.mock.calls.length).toBe(previous + 1))
      await lookup.mock.results[previous].value
    }

    await rediscover()
    await displayedImage(initial)
    advertisedHash = replacement.hash
    photos = [photo(initial), photo(replacement)]
    await rediscover()
    await displayedImage(replacement)

    advertisedHash = unrelated.hash
    photos = [photo(initial)]
    await rediscover()
    await displayedImage(replacement)

    advertisedHash = unavailable.hash
    photos = []
    await rediscover()
    await displayedImage(replacement)

    // A cached match takes precedence even if the room vCard now has no photo.
    advertisedHash = initial.hash
    await rediscover()
    await displayedImage(initial)
    expect(vCardTargets).toEqual([ROOM, ROOM, ROOM, ROOM])
    expect(joinFrames(outgoing)).toEqual([])
  })
})
