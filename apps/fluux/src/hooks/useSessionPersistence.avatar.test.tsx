import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { Blob } from 'node:buffer'
import { createHash } from 'node:crypto'
import { sessionStorageAdapter } from '@fluux/sdk'
import { XMPPClient } from '@fluux/sdk/core'
import { connectionStore } from '@fluux/sdk/stores'
import { XMPPProvider } from '@fluux/sdk/react'
import { clearAllAvatarData, revokeAllBlobUrls } from '@fluux/sdk/cache'
import { xml, type Element } from '@fluux/sdk/xmpp'
import { useSessionPersistence } from './useSessionPersistence'
import { saveSession } from '@/utils/sessionStorage'

vi.mock('@fluux/sdk', async (importOriginal) => {
  const { sessionStorageAdapter, normalizeServerScheme } = await importOriginal<typeof import('@fluux/sdk')>()
  const { connectionStore } = await import('@fluux/sdk/stores')
  const { useConnectionActions, useXMPPContext } = await import('@fluux/sdk/react')
  const { getBareJid, getDomain } = await import('@fluux/sdk/core')
  return { connectionStore, sessionStorageAdapter, normalizeServerScheme, useConnectionActions, useXMPPContext, getBareJid, getDomain,
    hasFastToken: () => false, deleteFastToken: vi.fn() }
})
vi.mock('@fluux/sdk/react', async importOriginal => {
  // This integration exercises the real provider, actions and store subscriptions.
  const { XMPPProvider, useConnectionActions, useXMPPContext, useConnectionStore } =
    await importOriginal<typeof import('@fluux/sdk/react')>()
  return { XMPPProvider, useConnectionActions, useXMPPContext, useConnectionStore }
})
vi.mock('@/platform', () => ({ platform: () => ({
  hasNativeConnectionKeepalive: true, nativeKeychain: true, hasStableInstallIdentity: true,
}) }))

const OWN = 'me@example.com'
const HASH = createHash('sha1').update('image').digest('hex')

// Intent (removing the app's own state restore changes nothing for people): your own picture comes
// back from the avatar cache after a page reload that resumes the session, and never lands on an
// account you switched to meanwhile. A reloaded page has no record of how long it was disconnected,
// so the SDK takes the resume path that rebuilds every cached picture.
describe('cached own avatar during session reload', () => {
  let finishTransport: () => void
  let releaseMappings: (() => void) | undefined
  let onConnectionSuccess: Parameters<XMPPClient['connection']['setConnectionSuccessHandler']>[0]
  let client: XMPPClient
  let cachedUrl: string

  beforeAll(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('Blob', Blob)
  })
  afterAll(() => { vi.unstubAllGlobals() })

  beforeEach(async () => {
    releaseMappings = undefined
    localStorage.clear()
    sessionStorage.clear()
    connectionStore.getState().reset()
    await clearAllAvatarData()
    class ReloadClient extends XMPPClient {
      protected override async sendStanza(): Promise<void> {}
      protected override async sendIQ(): Promise<Element> {
        return xml('iq', { type: 'result' },
          xml('pubsub', { xmlns: 'http://jabber.org/protocol/pubsub' },
            xml('items', { node: 'urn:xmpp:avatar:data' },
              xml('item', { id: HASH }, xml('data', { xmlns: 'urn:xmpp:avatar:data' }, 'aW1hZ2U=')))))
      }
    }
    const probe = new ReloadClient({ debug: false })
    const connectionPrototype = Object.getPrototypeOf(probe.connection) as XMPPClient['connection']
    probe.destroy()
    const handler = vi.spyOn(connectionPrototype, 'setConnectionSuccessHandler')
    client = new ReloadClient({ debug: false, storageAdapter: sessionStorageAdapter })
    onConnectionSuccess = handler.mock.calls.at(-1)![0]
    await client.profile.fetchAvatarData(OWN, HASH)
    revokeAllBlobUrls()
    cachedUrl = 'blob:saved-avatar'
    vi.spyOn(URL, 'createObjectURL').mockReturnValue(cachedUrl)
    finishTransport = () => {}
    vi.spyOn(client.connection, 'connect')
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishTransport = resolve }))
      .mockResolvedValue(undefined)
    vi.spyOn(client.contacts, 'sendInitialPresence').mockResolvedValue(undefined)
    vi.spyOn(client.contacts, 'sendPresenceProbes').mockResolvedValue(undefined)
    vi.spyOn(client.admin, 'discoverAdminCommands').mockResolvedValue(undefined)
    vi.spyOn(client.profile, 'refreshAllAvatarBlobUrls')
    vi.spyOn(client.profile, 'fetchOwnProfile')
    saveSession(OWN, 'password', 'wss://example.com/ws')
    await sessionStorageAdapter.setProfile!(OWN, { accountJid: OWN, avatarHash: HASH, nickname: 'Me' })
    localStorage.setItem(`fluux:cache-marker:${OWN}`, 'present')
  })

  afterEach(() => {
    cleanup()
    releaseMappings?.()
    finishTransport?.()
    client?.destroy()
    vi.restoreAllMocks()
  })

  async function resume(path: string) {
    const claim = path === 'claim granted' ? async () => true
      : path === 'claim failure' ? async () => { throw new Error('Claim unavailable') }
      : undefined
    renderHook(() => useSessionPersistence(claim), {
      wrapper: ({ children }: { children: ReactNode }) => <XMPPProvider client={client}>{children}</XMPPProvider>,
    })
    await waitFor(() => expect(client.connection.connect).toHaveBeenCalledTimes(1))
    await act(async () => {
      await onConnectionSuccess(true)
      finishTransport()
    })
    expect(client.profile.fetchOwnProfile).not.toHaveBeenCalled()
  }

  async function finishPictureRebuild() {
    await act(async () => { await vi.mocked(client.profile.refreshAllAvatarBlobUrls).mock.results[0]?.value })
  }

  // The SDK reads the hash mappings after it has taken the account the rebuild belongs to, so a
  // switch made while that read is held is one the rebuild has to notice.
  function holdHashMappingRead() {
    const getAll = IDBObjectStore.prototype.getAll
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (this: IDBObjectStore, query, count) {
      const request = getAll.call(this, query, count)
      if (this.name === 'avatar-hashes' && !releaseMappings) {
        request.addEventListener('success', event => {
          const complete = request.onsuccess
          request.onsuccess = null
          releaseMappings = () => { complete?.call(request, event) }
        })
      }
      return request
    })
  }

  it.each(['native reload', 'claim granted', 'claim failure'])(
    'restores the saved avatar when a reload resumes the session through %s', async path => {
      await resume(path)
      await finishPictureRebuild()
      expect(connectionStore.getState().jid).toBe(OWN)
      expect(connectionStore.getState().ownAvatar).toBe(cachedUrl)
      expect(connectionStore.getState().ownAvatarHash).toBe(HASH)
    },
  )

  it('rejects the delayed saved avatar after a real account switch', async () => {
    holdHashMappingRead()
    await resume('native reload')
    await waitFor(() => expect(releaseMappings).toBeTypeOf('function'))
    await act(async () => {
      await client.connect({ jid: 'next@example.com', password: 'password', server: 'wss://example.com/ws' })
      connectionStore.getState().setOwnAvatar('blob:next-account', 'next-hash')
    })
    releaseMappings!()
    await finishPictureRebuild()
    expect(connectionStore.getState().jid).toBe('next@example.com')
    expect(connectionStore.getState().ownAvatar).toBe('blob:next-account')
    expect(connectionStore.getState().ownAvatarHash).toBe('next-hash')
  })
})
