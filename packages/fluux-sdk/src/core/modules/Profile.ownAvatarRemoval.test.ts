// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { IDBFactory } from 'fake-indexeddb'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { XMPPClient, getInternalSurfaceForTesting } from '../XMPPClient'
import { NS_AVATAR_DATA, NS_AVATAR_METADATA, NS_PUBSUB } from '../namespaces'
import { connectionStore } from '../../stores/connectionStore'
import { _resetDBForTesting, getAvatarHash, revokeAllBlobUrls } from '../../utils/avatarCache'

const FROM = 'alex@example.com'
const SIGN_IN = 'Alex@example.com'
const photo = readFileSync(new URL('../../../../../apps/fluux/public/demo/avatar-self.webp', import.meta.url))
const hash = createHash('sha1').update(photo).digest('hex')
const avatarItem = (node: string, payload: Element) => xml('iq', { type: 'result' },
  xml('pubsub', { xmlns: NS_PUBSUB }, xml('items', { node }, xml('item', { id: hash }, payload))))
const currentMetadata = () => avatarItem(NS_AVATAR_METADATA,
  xml('metadata', { xmlns: NS_AVATAR_METADATA }, xml('info', { id: hash, type: 'image/webp', bytes: String(photo.length) })))

const emptyMetadata = () => xml('metadata', { xmlns: NS_AVATAR_METADATA }, '\n  ')
const unrecognizedMetadata = () => xml('metadata', { xmlns: NS_AVATAR_METADATA },
  xml('thumbnail', { xmlns: 'urn:xmpp:thumbs:1', uri: 'cid:avatar@example.com' }))

class ConnectedClient extends XMPPClient {
  constructor(userJid: string, private readonly replyTo: (stanza: Element) => Promise<Element>) {
    super({ debug: false })
    this.currentJid = `${userJid}/desktop`
  }

  protected override sendIQ(stanza: Element): Promise<Element> {
    return this.replyTo(stanza)
  }
}

// Reported behavior: removal from another device must clear the account picture without reloading.
describe('live own avatar removal', () => {
  let client: XMPPClient
  let sendIQ: Mock<(stanza: Element) => Promise<Element>>

  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    _resetDBForTesting()
  })

  async function loadPicture(userJid: string) {
    sendIQ = vi.fn(async (stanza: Element) => {
      const node = stanza.getChild('pubsub', NS_PUBSUB)?.getChild('items')?.attrs.node
      if (node === NS_AVATAR_METADATA) return currentMetadata()
      if (node === NS_AVATAR_DATA) return avatarItem(NS_AVATAR_DATA,
        xml('data', { xmlns: NS_AVATAR_DATA }, photo.toString('base64')))
      throw new Error(`Unexpected IQ: ${stanza}`)
    })
    client = new ConnectedClient(userJid, sendIQ)
    await client.profile.fetchOwnAvatar()
    expect(connectionStore.getState().ownAvatarHash).toBe(hash)
    expect(await getAvatarHash(userJid)).toBe(hash)
  }

  afterEach(() => {
    client.destroy()
    connectionStore.getState().reset()
    revokeAllBlobUrls()
    _resetDBForTesting()
    vi.unstubAllGlobals()
  })

  function receiveItem(from: string, ...payload: Element[]) {
    getInternalSurfaceForTesting(client).pubsub.handle(xml('message', { from, type: 'headline' },
      xml('event', { xmlns: `${NS_PUBSUB}#event` }, xml('items', { node: NS_AVATAR_METADATA },
        xml('item', { id: 'current' }, ...payload)))))
  }

  it('clears the signed-in picture and cache on a lowercase notice, despite an older read', async () => {
    await loadPicture(SIGN_IN)
    let reply!: (result: Element) => void
    const pending = new Promise<Element>(resolve => { reply = resolve })
    sendIQ.mockReturnValueOnce(pending)
    const olderRead = client.profile.fetchOwnAvatar()
    try {
      receiveItem(FROM, emptyMetadata())
      expect(connectionStore.getState()).toMatchObject({ ownAvatar: null, ownAvatarHash: null })
      await expect.poll(() => getAvatarHash(SIGN_IN)).toBeNull()
    } finally {
      reply(currentMetadata())
      await olderRead
    }
    expect(connectionStore.getState()).toMatchObject({ ownAvatar: null, ownAvatarHash: null })
    expect(await getAvatarHash(SIGN_IN)).toBeNull()
  })

  it('retains the picture when a lowercase own notice omits its metadata', async () => {
    await loadPicture(SIGN_IN)
    const ownAvatar = connectionStore.getState().ownAvatar
    receiveItem(FROM)
    expect(connectionStore.getState()).toMatchObject({ ownAvatar, ownAvatarHash: hash })
    expect(await getAvatarHash(SIGN_IN)).toBe(hash)
  })

  it.each(['a live notice', 'a fresh read'])('retains the picture when %s carries unrecognized metadata', async source => {
    await loadPicture(FROM)
    const ownAvatar = connectionStore.getState().ownAvatar
    if (source === 'a live notice') {
      receiveItem(FROM, unrecognizedMetadata())
    } else {
      sendIQ.mockResolvedValueOnce(avatarItem(NS_AVATAR_METADATA, unrecognizedMetadata()))
      await client.profile.fetchOwnAvatar()
    }
    expect(connectionStore.getState()).toMatchObject({ ownAvatar, ownAvatarHash: hash })
    expect(await getAvatarHash(FROM)).toBe(hash)
  })
})
