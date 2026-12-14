import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { connectionStore } from '../stores/connectionStore'
import { sessionStorageAdapter } from '../utils/sessionStorageAdapter'
import { _resetStorageScopeForTesting } from '../utils/storageScope'
import { XMPPClient } from './XMPPClient'

const previous = { jid: 'morgan@alpha.test', password: 'fixture-password', server: 'wss://alpha.test/ws' }
const next = { jid: 'jamie@beta.test', password: 'fixture-password', server: 'wss://beta.test/ws' }
const photo = { avatar: 'blob:morgan-avatar', hash: '8c4c00660dcacbdec5bc37b45809587be2fb2e79' }
const server = {
  serverInfo: { domain: 'alpha.test', identities: [{ category: 'server', type: 'im' }], features: ['urn:xmpp:mam:2'] },
  httpUploadService: { jid: 'upload.alpha.test', maxFileSize: 10_485_760 },
}
const profile = { nickname: 'Morgan Ellis', avatarHash: photo.hash }

class ClientWithHeldReplies extends XMPPClient {
  override sendIQ = vi.fn<(iq: Element) => Promise<Element>>()
}

// A terminal connection failure can reopen sign-in without logging out or clearing the snapshot.
describe('signing in as another account without logout', () => {
  let client: ClientWithHeldReplies

  beforeEach(() => {
    vi.useFakeTimers()
    sessionStorage.clear()
    _resetStorageScopeForTesting()
    connectionStore.getState().reset()
    client = new ClientWithHeldReplies({ debug: false, storageAdapter: sessionStorageAdapter })
    vi.spyOn(client.connection, 'connect').mockResolvedValue(undefined)
  })

  afterEach(() => {
    client.destroy()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  async function loadPreviousAccount() {
    await client.connect(previous)
    client.emitSDK('connection:own-avatar', photo)
    client.emitSDK('connection:own-nickname', { nickname: profile.nickname })
    client.emitSDK('connection:own-profile', { details: { fullName: 'Morgan Ellis' } })
    client.emitSDK('connection:own-resource', { resource: 'MorganPhone', show: 'away', priority: 3 })
    client.emitSDK('connection:server-info', { info: server.serverInfo })
    client.emitSDK('connection:http-upload-service', { service: server.httpUploadService })
    client.emitSDK('connection:history-search', { supported: true })
  }

  it('clears profile, devices and discovery before exposing the new JID, not on a same-account retry', async () => {
    await loadPreviousAccount()
    await client.connect({ ...previous, jid: `${previous.jid}/new-resource` })
    expect(connectionStore.getState()).toMatchObject({ ownAvatar: photo.avatar, ownNickname: profile.nickname })

    const observed: unknown[] = []
    const unsubscribe = connectionStore.subscribe(s => {
      if (s.jid === next.jid) observed.push({
        ownAvatar: s.ownAvatar, ownAvatarHash: s.ownAvatarHash, ownNickname: s.ownNickname,
        ownProfileDetails: s.ownProfileDetails, devices: [...s.ownResources.keys()],
        serverInfo: s.serverInfo, httpUploadService: s.httpUploadService, mamFulltextSearch: s.mamFulltextSearch,
      })
    })
    try {
      await client.connect(next)
      expect(observed.length).toBeGreaterThan(0)
      for (const state of observed) expect(state).toEqual({
        ownAvatar: null, ownAvatarHash: null, ownNickname: null, ownProfileDetails: null, devices: [],
        serverInfo: null, httpUploadService: null, mamFulltextSearch: false,
      })
    } finally {
      unsubscribe()
    }
  })

  it('keeps the active account when the transport cannot start a second sign-in', async () => {
    await loadPreviousAccount()
    client.connection.getConnectionActor().send({ type: 'CONNECT' })
    await client.connect(next)
    expect(client.getJid()).toBe(previous.jid)
    expect(connectionStore.getState()).toMatchObject({ jid: previous.jid, ownNickname: profile.nickname })
  })

  it('keeps pending snapshot writes out of the next account and restores the previous account’s saved data', async () => {
    await loadPreviousAccount()
    await client.flushStateSnapshot()
    client.emitSDK('connection:own-nickname', { nickname: 'Morgan E.' })
    client.emitSDK('connection:http-upload-service', { service: { ...server.httpUploadService, maxFileSize: 20_971_520 } })
    await client.connect(next)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await sessionStorageAdapter.getProfile!(next.jid)).toBeNull()
    expect(await sessionStorageAdapter.getServerInfo!(next.jid)).toBeNull()

    await client.flushStateSnapshot()
    expect(await sessionStorageAdapter.getProfile!(next.jid)).toEqual({ nickname: null, avatarHash: null })
    expect(await sessionStorageAdapter.getServerInfo!(next.jid)).toEqual({ serverInfo: null, httpUploadService: null })

    await client.connect(previous)
    expect(connectionStore.getState()).toMatchObject({
      ownNickname: profile.nickname, ownAvatarHash: photo.hash, ...server,
    })
    expect([...connectionStore.getState().ownResources.keys()]).toEqual(['MorganPhone'])
  })

  it('discards nickname and upload discovery replies initiated by the previous account', async () => {
    await client.connect(previous)
    const replies = new Map<string, (reply: Element) => void>()
    client.sendIQ.mockImplementation(iq => new Promise(resolve => { replies.set(iq.getChildElements()[0].name, resolve) }))
    const nick = client.profile.fetchOwnNickname()
    const upload = client.server.discoverHttpUploadService()
    await vi.advanceTimersByTimeAsync(0)
    expect([...replies.keys()]).toEqual(expect.arrayContaining(['pubsub', 'query']))

    await client.connect(next)
    replies.get('query')!(xml('iq', { type: 'result' }, xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' },
      xml('feature', { var: 'urn:xmpp:http:upload:0' }))))
    replies.get('pubsub')!(xml('iq', { type: 'result' }, xml('pubsub', { xmlns: 'http://jabber.org/protocol/pubsub' },
      xml('items', { node: 'http://jabber.org/protocol/nick' }, xml('item', { id: 'current' },
        xml('nick', { xmlns: 'http://jabber.org/protocol/nick' }, profile.nickname))))))
    await Promise.all([nick, upload])
    expect(connectionStore.getState()).toMatchObject({ ownNickname: null, httpUploadService: null })
    await client.flushStateSnapshot()
    expect(await sessionStorageAdapter.getProfile!(next.jid)).toEqual({ nickname: null, avatarHash: null })
    expect(await sessionStorageAdapter.getServerInfo!(next.jid)).toEqual({ serverInfo: null, httpUploadService: null })
  })
})
