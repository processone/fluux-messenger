import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { XMPPClient, bindStoresForTesting } from './XMPPClient'
import { createMockXmppClient, createMockStores, type MockXmppClient } from './test-utils'
import * as index from '../utils/searchIndex'
import * as storageScope from '../utils/storageScope'

let transport: MockXmppClient
vi.mock('@xmpp/client', () => ({
  client: vi.fn(() => transport),
  xml: vi.fn((name: string, attrs?: Record<string, string>, ...children: unknown[]) => ({ name, attrs: attrs ?? {}, children, toString: () => `<${name}/>` })),
}))
vi.mock('@xmpp/debug', () => ({ default: vi.fn() }))
vi.mock('../utils/searchIndex', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/searchIndex')>(),
  initSearchIndex: vi.fn().mockResolvedValue(undefined),
  backfillFromMessageCache: vi.fn().mockResolvedValue(undefined),
  migrateSearchPostings: vi.fn().mockResolvedValue(undefined),
  migrateSearchFilters: vi.fn().mockResolvedValue(undefined),
}))

describe('search preparation during sign-in', () => {
  let client: XMPPClient
  beforeEach(() => {
    vi.clearAllMocks()
    storageScope._resetStorageScopeForTesting()
    index._resetDBForTesting()
    transport = createMockXmppClient()
    client = new XMPPClient({ debug: false })
    bindStoresForTesting(client, createMockStores())
  })
  afterEach(() => { client.destroy(); vi.restoreAllMocks() })

  async function signIn() {
    const connected = client.connect({ jid: 'search@example.test', password: 'fixture-password', server: 'example.test', skipDiscovery: true })
    transport._emit('online')
    await connected
  }

  // Approved maintenance must stay with the sign-in generation, even if the same account returns.
  it.each(['initSearchIndex', 'backfillFromMessageCache'] as const)('does not recapture another account after %s', async step => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let finished!: () => void
    const stopped = new Promise<void>(resolve => { finished = resolve })
    const capture = storageScope.captureStorageScope
    vi.spyOn(storageScope, 'captureStorageScope').mockImplementationOnce(() => {
      const captured = capture()
      return { ...captured, isCurrent() { const current = captured.isCurrent(); finished(); return current } }
    })
    vi.mocked(index[step]).mockImplementationOnce(async () => { await pending })
    await signIn()
    storageScope.setStorageScopeJid('other@example.test')
    storageScope.setStorageScopeJid('search@example.test')
    release()
    await stopped
    expect(index.backfillFromMessageCache).toHaveBeenCalledTimes(step === 'initSearchIndex' ? 0 : 1)
    expect(index.migrateSearchPostings).not.toHaveBeenCalled()
    expect(index.migrateSearchFilters).not.toHaveBeenCalled()
  })

  it.each(['initSearchIndex', 'backfillFromMessageCache', 'migrateSearchPostings'] as const)(
    'still prepares filters after %s fails', async step => {
      vi.mocked(index[step]).mockRejectedValueOnce(new Error('Earlier preparation failed'))
      let reached!: () => void
      const prepared = new Promise<void>(resolve => { reached = resolve })
      vi.mocked(index.migrateSearchFilters).mockImplementationOnce(async () => { reached() })
      await signIn()
      await prepared
      expect(index.migrateSearchFilters).toHaveBeenCalledOnce()
    },
  )
})
