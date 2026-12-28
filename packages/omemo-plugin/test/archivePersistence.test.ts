// Exercise the real deferred decrypt and chat cache together without exposing SDK internals in its public API.
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { parsePayloadEnvelope } from '@fluux/sdk'
import { MemoryStore, OmemoAccount } from '@fluux/omemo'
import { ARCHIVE_CHECKPOINT_STEP } from '../../omemo/src/account/OmemoAccount'
import { createDefaultStoreBindings } from '../../fluux-sdk/src/core/defaultStoreBindings'
import { createPluginStorage, E2EEManager, InMemoryStorageBackend } from '../../fluux-sdk/src/core/e2ee'
import { DeferredDecryptEngine } from '../../fluux-sdk/src/core/e2ee/deferredDecrypt'
import { COULD_NOT_DECRYPT_BODY } from '../../fluux-sdk/src/core/e2ee/stanzaDecrypt'
import type { Message } from '../../fluux-sdk/src/core/types'
import { chatStore } from '../../fluux-sdk/src/stores/chatStore'
import * as cache from '../../fluux-sdk/src/utils/messageCache'
import { clearSearchIndex } from '../../fluux-sdk/src/utils/searchIndex'
import { setStorageScopeJid } from '../../fluux-sdk/src/utils/storageScope'
import { bundlesNode } from '../src/namespaces'
import { addDeviceToOwnList, legacyBundleNode, publishBundle } from '../src/pep'
import { OmemoPlugin } from '../src/OmemoPlugin'
import { buildEncrypted } from '../src/encryptedElement'
import { buildEnvelope } from '../src/sce'
import { buildLegacyEncrypted } from '../src/legacyWire'
import { elementToData, parseXml } from '../src/stanzaData'
import { PluginStorageOmemoStore } from '../src/store'
import { createMockPluginContext, type MockNetwork } from '../src/testing/MockPluginContext'

const own = 'alice@example.com'
const peer = 'bob@example.com'
const rng = (size: number) => crypto.getRandomValues(new Uint8Array(size))
const encode = (text: string) => new TextEncoder().encode(text)

async function openReceiver(storage: InMemoryStorageBackend, network: MockNetwork) {
  chatStore.setState(chatStore.getInitialState(), true)
  chatStore.getState().addConversation({ id: peer, name: 'Bob', type: 'chat', unreadCount: 0 })
  const { ctx } = createMockPluginContext(own, network)
  const manager = new E2EEManager({ storage, xmpp: ctx.xmpp, account: ctx.account })
  const plugin = new OmemoPlugin()
  await manager.register(plugin)
  const stores = createDefaultStoreBindings()
  const engine = new DeferredDecryptEngine({ getManager: () => manager, getStores: () => stores,
    getOwnBareJid: () => own, cache, updateSearchIndex: async () => {} })
  return { manager, plugin, engine, close: () => manager.unregister(plugin.descriptor.id) }
}

afterEach(async () => {
  vi.restoreAllMocks()
  chatStore.setState(chatStore.getInitialState(), true)
  await cache.clearAllMessages()
  await clearSearchIndex(own)
  setStorageScopeJid(null)
})

const cases = ([
  { protocol: 'legacy', loaded: false }, { protocol: 'legacy', loaded: true },
  { protocol: 'omemo2', loaded: false }, { protocol: 'omemo2', loaded: true },
] as const).flatMap(({ protocol, loaded }) => ['unchanged', 'missing', 'refused'].map(key => ({ protocol, loaded, key })))

it.each(cases)('recovers an aborted $protocol write with a $key bundle (loaded=$loaded)', async ({ protocol, loaded, key }) => {
  const options = { protocol }
  const wire = protocol === 'legacy' ? buildLegacyEncrypted : buildEncrypted
  setStorageScopeJid(own)
  const storage = new InMemoryStorageBackend()
  const sessions = new PluginStorageOmemoStore(createPluginStorage(storage, 'e2ee/omemo:2'))
  const alice = await OmemoAccount.create(sessions, rng)
  const bob = await OmemoAccount.create(new MemoryStore(), rng)
  const to = alice.publishableDeviceId()
  const from = bob.publishableDeviceId()
  // Record the protocol from PEP before the low-level session setup creates
  // trust rows. Otherwise migration treats an unversioned record as OMEMO 2.
  const { ctx, net } = createMockPluginContext(peer)
  await addDeviceToOwnList(ctx.xmpp, peer, from, undefined, protocol)
  await publishBundle(ctx.xmpp, from, await bob.publishableBundleAsync(protocol), protocol)
  const first = await openReceiver(storage, net)
  const [original] = await first.plugin.listPeerIdentities(peer)
  await first.plugin.setIdentityTrust(peer, original.id, 'verified')
  expect(original.usedForEncryption).toBe(true)
  await bob.processBundle(own, to, await alice.publishableBundleAsync(protocol), options)
  const send = (body: string) => {
    const content = protocol === 'legacy' ? body : buildEnvelope([xml('body', {}, body)], {
      from: peer, to: own, timeIso: new Date().toISOString(),
    }, rng).toString()
    return bob.encrypt([{ jid: own, deviceIds: [to] }], encode(content), options)
  }
  await alice.decrypt(peer, from, await send('hello'), options)
  await bob.decrypt(own, to, await alice.encrypt([{ jid: peer, deviceIds: [from] }], encode('hi'), options), options)

  // Start the new receiving chain live, so neither protocol crosses a chain
  // boundary while counting the remaining steps to the archive checkpoint.
  await alice.decrypt(peer, from, await send('ready'), options)

  // Small archive reads do not persist a ratchet. Make the middle message cross the real threshold.
  for (let i = 0; i < ARCHIVE_CHECKPOINT_STEP - 2; i++) await send('earlier')
  const bodies = ['before', 'checkpoint', 'after']
  const rows: (Message & { encryptedPayload: string })[] = []
  const start = Date.now() - 3000
  for (const [i, body] of bodies.entries()) {
    // The pending index sorts by serialized payload. Use full stanzas with ordered
    // IDs so random ciphertext cannot decide which row triggers the checkpoint.
    const stanza = xml('message', { id: 'm' + i, from: peer, to: own }, wire(await send(body)))
    rows.push({ type: 'chat', conversationId: peer, from: peer, isOutgoing: false,
      id: 'm' + i, originId: 'm' + i, stanzaId: 'a' + i, ownArchiveBy: own, ownArchiveId: 'a' + i,
      timestamp: new Date(start + i * 1000),
      body: COULD_NOT_DECRYPT_BODY, encryptedPayload: stanza.toString() })
  }
  expect(await cache.saveMessages('chat', rows)).toBe(true)
  expect(await cache.getMessages('chat', peer)).toHaveLength(3)
  if (loaded) await chatStore.getState().loadMessagesFromCache(peer)
  const sessionSlot = protocol === 'legacy' ? '@legacy/' + peer : peer
  const [before] = await sessions.listSessions(sessionSlot, from)
  expect(before).toBeDefined()
  const events: string[] = []
  const save = PluginStorageOmemoStore.prototype.saveSession
  vi.spyOn(PluginStorageOmemoStore.prototype, 'saveSession').mockImplementation(async function (this: PluginStorageOmemoStore, ...args) {
    await save.apply(this, args)
    events.push('session saved')
  })
  // Abort after the request succeeds but before the transaction commits. The
  // cache must keep the original ciphertext and never report a successful save.
  const put = IDBObjectStore.prototype.put
  const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, ...args) {
    const request = put.call(this, value, ...args)
    if (this.name !== 'messages-canonical') return request
    const index = rows.findIndex(row => row.id === value.id)
    if (index < 0 || value.body !== bodies[index]) return request
    if (index === 1) {
      request.addEventListener('success', () => {
        events.push('message aborted')
        this.transaction.abort()
      })
    } else {
      this.transaction.addEventListener('complete', () => events.push(value.id))
    }
    return request
  })
  expect(await first.engine.retryPending()).toBe(2)
  expect(events).toEqual(['m0', 'session saved', 'message aborted', 'm2'])
  const [after] = await sessions.listSessions(sessionSlot, from)
  expect(after).toBeDefined()
  expect(Buffer.from(before).equals(after)).toBe(false)
  fault.mockRestore()
  // A later archive read must authenticate the historical sender without
  // changing which fingerprint is eligible for new messages.
  let refused: string | undefined
  if (key === 'refused') {
    const other = await OmemoAccount.create(new MemoryStore(), rng)
    await publishBundle(ctx.xmpp, from, await other.publishableBundleAsync(protocol), protocol)
    const [changed] = await first.plugin.listPeerIdentities(peer)
    expect(changed.notUsedReason).toBe('awaiting-decision')
    await first.plugin.setIdentityTrust(peer, changed.id, 'untrusted')
    refused = changed.fingerprint
  } else if (key === 'missing') {
    await ctx.xmpp.deletePEP(protocol === 'legacy' ? legacyBundleNode(from) : bundlesNode())
  }
  await first.close()
  const history = () => cache.getMessages('chat', peer)
  expect(await history()).toMatchObject([{ body: bodies[0] }, rows[1], { body: bodies[2] }])

  if (loaded) expect(chatStore.getState().messages.get(peer)?.[1]).toMatchObject(rows[1])

  // Rebuild the manager, plugin, engine and chat state from persisted bytes alone.
  const second = await openReceiver(storage, net)
  expect(await second.engine.retryPending()).toBe(1)
  expect(await second.engine.retryPending()).toBe(0)
  expect((await history()).map(row => [row.id, row.body, row.encryptedPayload])).toEqual(
    rows.map((row, i) => [row.id, bodies[i], undefined]))
  await chatStore.getState().loadMessagesFromCache(peer)
  expect(chatStore.getState().messages.get(peer)?.map(row => [row.id, row.body])).toEqual(
    rows.map((row, i) => [row.id, bodies[i]]))

  expect((await history())[1].securityContext).toMatchObject({
    trust: 'verified', authenticatedDevice: { fingerprint: original.fingerprint },
  })
  const [current] = await second.plugin.listPeerIdentities(peer)
  expect(current).toMatchObject(refused
    ? { fingerprint: refused, trust: 'untrusted', usedForEncryption: false }
    : { fingerprint: original.fingerprint, trust: 'verified', usedForEncryption: true })

  const copy = elementToData(parseXml(rows[1].encryptedPayload).getChild('encrypted')!)
  const target = { kind: 'direct' as const, peer }
  // An archive checkpoint deliberately retains the key. Its later live
  // delivery must be suppressed by the authenticated replay check.
  const replay = await second.manager.decryptInbound(copy, target)
  expect(replay?.status).toBe('ok')
  const rewrapped = { ...rows[1], id: 'another-id', originId: 'another-id',
    stanzaId: 'another-archive-id', ownArchiveId: 'another-archive-id',
    encryptedPayload: undefined, body: bodies[1], securityContext: replay?.securityContext }
  expect(await chatStore.getState().filterLegacyChatReplays([rewrapped])).toEqual([])

  const live = elementToData(wire(await send('live')))
  const result = await second.manager.decryptInbound(live, target)
  expect(result?.status).toBe('ok')
  expect(parsePayloadEnvelope(new TextDecoder().decode(result?.plaintext))?.[0]?.text()).toBe('live')
  expect(await second.manager.decryptInbound(live, target)).toMatchObject({ status: 'control-message' })
  expect(await second.plugin.listPeerIdentities(peer)).toEqual([current])
  await second.close()
})
