import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { xml, type Element } from '@xmpp/client'
import { adminStore } from '../stores/adminStore'
import { connectionStore } from '../stores/connectionStore'
import { sessionStorageAdapter } from '../utils/sessionStorageAdapter'
import { _resetStorageScopeForTesting } from '../utils/storageScope'
import { XMPPClient } from './XMPPClient'
import { Connection } from './modules/Connection'
import { NS_ADMIN, NS_COMMANDS, NS_DATA_FORMS, NS_DISCO_INFO, NS_DISCO_ITEMS, NS_P1_PUSH_WEBPUSH, NS_PUSH } from './namespaces'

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
    adminStore.getState().reset()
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
    expect(await sessionStorageAdapter.getProfile!(next.jid)).toEqual({ accountJid: next.jid, nickname: null, avatarHash: null, pending: { avatar: true, nickname: true } })
    expect(await sessionStorageAdapter.getServerInfo!(next.jid)).toEqual({ accountJid: next.jid, serverInfo: null, httpUploadService: null, pending: { server: true, upload: true } })

    await client.connect(previous)
    expect(connectionStore.getState()).toMatchObject({
      ownNickname: 'Morgan E.', ownAvatarHash: photo.hash, serverInfo: server.serverInfo,
      httpUploadService: { ...server.httpUploadService, maxFileSize: 20_971_520 },
    })
    expect([...connectionStore.getState().ownResources.keys()]).toEqual(['MorganPhone'])
  })

  it('waits for the outgoing profile save only when that account returns', async () => {
    await loadPreviousAccount()
    await client.flushStateSnapshot()
    const saveProfile = sessionStorageAdapter.setProfile!
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(sessionStorageAdapter, 'setProfile').mockImplementationOnce(async (jid, value) => {
      await hold
      await saveProfile(jid, value)
    })
    client.emitSDK('connection:own-nickname', { nickname: 'Morgan E.' })
    await client.connect(next)
    expect(connectionStore.getState().jid).toBe(next.jid)
    const returning = client.connect(previous)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(connectionStore.getState().ownNickname).toBeNull()
    } finally {
      release()
      await returning
    }
    expect(connectionStore.getState().ownNickname).toBe('Morgan E.')
  })

  it('refreshes quarantined profile details after a second transport loss', async () => {
    client.destroy()
    const handlers = vi.spyOn(Connection.prototype, 'setConnectionSuccessHandler')
    client = new ClientWithHeldReplies({ debug: false, storageAdapter: sessionStorageAdapter })
    vi.spyOn(client.connection, 'connect').mockResolvedValue(undefined)
    const onResume = handlers.mock.calls.at(-1)![0]
    localStorage.setItem(`fluux:cache-marker:${next.jid}`, 'present')
    await sessionStorageAdapter.setProfile!(next.jid, profile)
    vi.spyOn(client.contacts, 'sendInitialPresence').mockResolvedValue(undefined)
    vi.spyOn(client.contacts, 'sendPresenceProbes').mockResolvedValue(undefined)
    client.sendIQ.mockResolvedValue(xml('iq', { type: 'result' }))
    const fetch = vi.spyOn(client.profile, 'fetchOwnProfile')
    try {
      await client.connect(next)
      connectionStore.getState().setStatus('online')
      await onResume(true, undefined, 5_000)
      await Promise.all(fetch.mock.results.map(call => call.value))
      expect(connectionStore.getState().ownNickname).toBeNull()
      connectionStore.getState().setStatus('disconnected')
      client.sendIQ.mockImplementation(async iq => {
        const node = iq.getChild('pubsub')?.getChild('items')?.attrs.node
        return node ? xml('iq', { type: 'result' }, xml('pubsub', { xmlns: 'http://jabber.org/protocol/pubsub' },
          xml('items', { node }, ...(node === 'http://jabber.org/protocol/nick'
            ? [xml('item', { id: 'current' }, xml('nick', { xmlns: node }, 'Jamie Ross'))] : [])))) : xml('iq', { type: 'result' })
      })
      connectionStore.getState().setStatus('online')
      await onResume(true, undefined, 5_000)
      await Promise.all(fetch.mock.results.map(call => call.value))
      expect(connectionStore.getState().ownNickname).toBe('Jamie Ross')
      await onResume(true, undefined, 5_000)
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      localStorage.removeItem(`fluux:cache-marker:${next.jid}`)
    }
  })

  it.each(['both', 'profile', 'server'])('keeps only unanswered legacy details pending in a new client (old %s)', async legacy => {
    const handlers = vi.spyOn(Connection.prototype, 'setConnectionSuccessHandler')
    const nsPubsub = 'http://jabber.org/protocol/pubsub'
    const nickNode = 'http://jabber.org/protocol/nick'
    const metadataNode = 'urn:xmpp:avatar:metadata'
    const uploadNs = 'urn:xmpp:http:upload:0'
    const requested: { avatar: number; nickname: number; server: number; upload: number } = { avatar: 0, nickname: 0, server: 0, upload: 0 }
    let answerAll = false
    const openClient = async () => {
      client.destroy()
      connectionStore.getState().reset()
      _resetStorageScopeForTesting()
      client = new ClientWithHeldReplies({ debug: false, storageAdapter: sessionStorageAdapter })
      vi.spyOn(client.connection, 'connect').mockResolvedValue(undefined)
      vi.spyOn(client.contacts, 'sendInitialPresence').mockResolvedValue(undefined)
      vi.spyOn(client.contacts, 'sendPresenceProbes').mockResolvedValue(undefined)
      client.sendIQ.mockImplementation(async iq => {
        const node = iq.getChild('pubsub')?.getChild('items')?.attrs.node
        if (node === nickNode) {
          requested.nickname++
          return xml('iq', { type: 'result' }, xml('pubsub', { xmlns: nsPubsub }, xml('items', { node },
            xml('item', { id: 'current' }, xml('nick', { xmlns: node }, 'Jamie Ross')))))
        }
        if (node === metadataNode) {
          requested.avatar++
          if (!answerAll) throw new Error('Transport lost before avatar metadata')
          return xml('iq', { type: 'result' }, xml('pubsub', { xmlns: nsPubsub }, xml('items', { node })))
        }
        if (String(iq.attrs.id).startsWith('disco_')) {
          requested.server++
          return xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_INFO }, xml('feature', { var: 'urn:xmpp:mam:2' })))
        }
        if (String(iq.attrs.id).startsWith('info_')) {
          requested.upload++
          if (!answerAll) throw new Error('Transport lost before upload discovery')
          return xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_INFO }, xml('feature', { var: uploadNs })))
        }
        return xml('iq', { type: 'result' })
      })
      const resume = handlers.mock.calls.at(-1)![0]
      await client.connect(next)
      connectionStore.getState().setStatus('online')
      return resume
    }
    localStorage.setItem(`fluux:cache-marker:${next.jid}`, 'present')
    if (legacy !== 'server') await sessionStorageAdapter.setProfile!(next.jid, profile)
    if (legacy !== 'profile') await sessionStorageAdapter.setServerInfo!(next.jid, server)
    try {
      const firstResume = await openClient()
      await firstResume(true, undefined, 5_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(connectionStore.getState()).toMatchObject({ ownNickname: 'Jamie Ross', ownAvatarHash: null,
        serverInfo: { domain: 'beta.test' }, httpUploadService: null })
      await client.flushStateSnapshot()

      answerAll = true
      const secondResume = await openClient()
      expect(connectionStore.getState()).toMatchObject({ ownNickname: 'Jamie Ross', ownAvatarHash: null,
        serverInfo: { domain: 'beta.test' }, httpUploadService: null })
      await secondResume(true, undefined, 5_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(connectionStore.getState().httpUploadService?.jid).toBe('beta.test')
      expect(requested).toEqual({ nickname: 1, server: 1, avatar: 2, upload: 2 })
      await client.flushStateSnapshot()

      const thirdResume = await openClient()
      await thirdResume(true, undefined, 5_000)
      expect(requested).toEqual({ nickname: 1, server: 1, avatar: 2, upload: 2 })
      expect(connectionStore.getState()).toMatchObject({ ownNickname: 'Jamie Ross', ownAvatarHash: null,
        httpUploadService: { jid: 'beta.test' } })
    } finally {
      localStorage.removeItem(`fluux:cache-marker:${next.jid}`)
    }
  })

  it('discards nickname and upload discovery replies initiated by the previous account', async () => {
    await client.connect(previous)
    const replies = new Map<string, (reply: Element) => void>()
    client.sendIQ.mockImplementation(iq => new Promise(resolve => {
      const stanza = iq.getChild('pubsub') ?? iq.getChild('query')
      if (!stanza) throw new Error('Expected a profile or discovery IQ')
      replies.set(stanza.name, resolve)
    }))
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
    expect(await sessionStorageAdapter.getProfile!(next.jid)).toEqual({ accountJid: next.jid, nickname: null, avatarHash: null, pending: { avatar: true, nickname: true } })
    expect(await sessionStorageAdapter.getServerInfo!(next.jid)).toEqual({ accountJid: next.jid, serverInfo: null, httpUploadService: null, pending: { server: true, upload: true } })
  })

  // Older clients could save across a switch, so the storage key alone cannot prove ownership.
  it.each([undefined, previous.jid])('does not hydrate or resave an unowned snapshot (%s)', async (accountJid) => {
    await client.connect(previous)
    const savedProfile = {
      ...(accountJid && { accountJid }), ...profile, ownResources: [['MorganPhone', { show: 'away', priority: 3 }]],
    }
    await sessionStorageAdapter.setProfile!(next.jid, savedProfile)
    await sessionStorageAdapter.setServerInfo!(next.jid, { ...(accountJid && { accountJid }), ...server })

    await client.connect(next)

    expect(connectionStore.getState()).toMatchObject({
      jid: next.jid, ownNickname: null, ownAvatarHash: null, serverInfo: null, httpUploadService: null,
    })
    expect(connectionStore.getState().ownResources.size).toBe(0)
    await client.flushStateSnapshot()
    expect(await sessionStorageAdapter.getProfile!(next.jid)).toEqual({ accountJid: next.jid, nickname: null, avatarHash: null, pending: { avatar: true, nickname: true } })
    expect(await sessionStorageAdapter.getServerInfo!(next.jid)).toEqual({ accountJid: next.jid, serverInfo: null, httpUploadService: null, pending: { server: true, upload: true } })
  })

  it('resets admin state and ignores late admin and room-service discovery results', async () => {
    await client.connect(previous)
    const roomService = 'conference.alpha.test'
    const calls: Element[] = []
    const held: ((reply: Element) => void)[] = []
    client.sendIQ.mockImplementation(iq => {
      calls.push(iq)
      const query = iq.getChild('query', NS_DISCO_ITEMS)
      if (query && !query.attrs.node) {
        return Promise.resolve(xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_ITEMS }, xml('item', { jid: roomService }))))
      }
      if (calls.length > 6) return Promise.resolve(xml('iq', { type: 'result' }))
      return new Promise(resolve => { held.push(resolve) })
    })
    client.emitSDK('admin:is-admin', { isAdmin: true })
    client.emitSDK('admin:room-service', { mucServiceJid: roomService })
    const commands = client.admin.discoverAdminCommands()
    const stats = client.admin.fetchServerStats()
    const adminRoom = client.admin.discoverMucService()
    const room = client.rooms.discoverMucService()
    await vi.advanceTimersByTimeAsync(0)
    expect(held).toHaveLength(4)

    await client.connect(next)
    expect(adminStore.getState()).toMatchObject({ isAdmin: false, mucServiceJid: null, isDiscovering: false })
    held[0](xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_ITEMS },
      xml('item', { node: `${NS_ADMIN}#add-user`, name: 'Add user' }))))
    held[1](xml('iq', { type: 'result' }, xml('command', { xmlns: NS_COMMANDS, status: 'completed' },
      xml('x', { xmlns: NS_DATA_FORMS, type: 'result' }, xml('field', { var: 'registeredusersnum' }, xml('value', {}, '84'))))))
    const conference = xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_INFO }, xml('identity', { category: 'conference', type: 'text' })))
    held[2](conference)
    held[3](conference)
    await commands

    await expect(adminRoom).resolves.toBeNull()
    await expect(room).resolves.toBeNull()
    expect(await stats).not.toHaveProperty('registeredUsers')
    expect(calls).toHaveLength(6)
    expect(adminStore.getState()).toMatchObject({ isAdmin: false, commands: [], mucServiceJid: null, serverStats: null })
  })

  it('does not continue the outgoing admin command on the replacement transport', async () => {
    await client.connect(previous)
    let reply!: (result: Element) => void
    client.sendIQ.mockImplementationOnce(() => new Promise(resolve => { reply = resolve }))
    const result = client.admin.fetchUserList()
    await client.connect(next)
    const cancelled = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    reply(xml('iq', { type: 'result' }, xml('command', { xmlns: NS_COMMANDS, status: 'executing', sessionid: 'alpha-users-4' })))

    await cancelled
    expect(client.sendIQ).toHaveBeenCalledOnce()
  })

  it('ignores late push discovery, registration and disable replies', async () => {
    await client.connect(previous)
    const held: ((reply: Element) => void)[] = []
    client.sendIQ.mockImplementation(() => new Promise(resolve => { held.push(resolve) }))
    const services = client.push.queryServices()
    const supported = client.push.checkSupport()
    const register = client.push.registerSubscription('https://push.example.net/send/browser', 'client-key', 'subscription-auth', 'alpha-web')
    const disable = client.push.disableSubscription('alpha-web', 'webpush', 'old-browser-subscription')
    expect(held).toHaveLength(4)
    const statuses: string[] = []
    const unsubscribe = connectionStore.subscribe(s => {
      if (s.jid === next.jid) statuses.push(s.webPushStatus)
    })
    try {
      await client.connect(next)
      held[0](xml('iq', { type: 'result' }, xml('services', { xmlns: NS_P1_PUSH_WEBPUSH },
        xml('service', { vapid: 'BMf8X_1-9GU', appid: 'alpha-web' }))))
      held[1](xml('iq', { type: 'result' }, xml('query', { xmlns: NS_DISCO_INFO }, xml('feature', { var: NS_PUSH }))))
      held[2](xml('iq', { type: 'result' }))
      held[3](xml('iq', { type: 'result' }))
      await Promise.all([register, disable])

      await expect(services).resolves.toEqual([])
      await expect(supported).resolves.toBe(false)
      expect(statuses.every(status => status === 'unavailable')).toBe(true)
      expect(connectionStore.getState()).toMatchObject({ webPushServices: [], webPushStatus: 'unavailable', pushStatus: 'unknown' })
    } finally {
      unsubscribe()
    }
  })
})
