/**
 * PinnedConversations PEP tests (docs/XEP-PINNED_CONVERSATIONS.md): reading the
 * ordered list from the private node, telling an answer from silence, and
 * publishing the whole list as one item with private-storage options.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { XMPPClient, getInternalSurfaceForTesting, bindStoresForTesting } from '../XMPPClient'
import {
  createMockXmppClient,
  createMockStores,
  createMockElement,
  type MockXmppClient,
  type MockStoreBindings,
} from '../test-utils'

let mockXmppClientInstance: MockXmppClient

// Use vi.hoisted to create the mock factory at hoist time
const { mockClientFactory, mockXmlFn } = vi.hoisted(() => {
  let clientInstance: MockXmppClient | null = null
  return {
    mockClientFactory: Object.assign(
      vi.fn(() => clientInstance),
      {
        _setInstance: (instance: MockXmppClient | any) => { clientInstance = instance },
      }
    ),
    mockXmlFn: vi.fn((name: string, attrs?: Record<string, string>, ...children: unknown[]) => ({
      name,
      attrs: attrs || {},
      children,
      toString: () => `<${name}/>`,
    })),
  }
})

// Mock @xmpp/client module
vi.mock('@xmpp/client', () => ({
  client: mockClientFactory,
  xml: mockXmlFn,
}))

// Mock @xmpp/debug
vi.mock('@xmpp/debug', () => ({
  default: vi.fn(),
}))

describe('PinnedConversations', () => {
  let xmppClient: XMPPClient

  const itemsResponse = (pins: Array<Record<string, string>>) => createMockElement('iq', { type: 'result' }, [{
    name: 'pubsub',
    attrs: { xmlns: 'http://jabber.org/protocol/pubsub' },
    children: [{
      name: 'items',
      attrs: { node: 'urn:xmpp:fluux:pinned-conversations:0' },
      children: [{
        name: 'item',
        attrs: { id: 'current' },
        children: [{
          name: 'pinned',
          attrs: { xmlns: 'urn:xmpp:fluux:pinned-conversations:0' },
          children: pins.map((attrs) => ({ name: 'pin', attrs })),
        }],
      }],
    }],
  }])

  beforeEach(async () => {
    vi.useFakeTimers()
    mockXmppClientInstance = createMockXmppClient()
    mockClientFactory.mockClear()
    mockClientFactory._setInstance(mockXmppClientInstance)
    xmppClient = new XMPPClient({ debug: false })
    bindStoresForTesting(xmppClient, createMockStores())
    const connectPromise = xmppClient.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true })
    mockXmppClientInstance._emit('online', { jid: { toString: () => 'user@example.com/resource' } })
    await connectPromise
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  const module = () => getInternalSurfaceForTesting(xmppClient).pinnedConversations

  it('reads the pins in the order the server holds them', async () => {
    mockXmppClientInstance.iqCaller.request.mockResolvedValue(itemsResponse([
      { jid: 'room@conference.example.com', type: 'room' },
      { jid: 'alice@example.com', type: 'chat' },
    ]))
    expect(await module().fetch()).toEqual({
      status: 'ok',
      pins: [
        { jid: 'room@conference.example.com', kind: 'room' },
        { jid: 'alice@example.com', kind: 'chat' },
      ],
    })
  })

  it('skips a pin with no JID, an unknown type, or a repeated JID', async () => {
    mockXmppClientInstance.iqCaller.request.mockResolvedValue(itemsResponse([
      { jid: 'alice@example.com', type: 'chat' },
      { type: 'chat' },
      { jid: 'bob@example.com', type: 'contact' },
      { jid: 'alice@example.com', type: 'room' },
    ]))
    expect(await module().fetch()).toEqual({ status: 'ok', pins: [{ jid: 'alice@example.com', kind: 'chat' }] })
  })

  it('reports an absent node as absent, not as an empty list', async () => {
    mockXmppClientInstance.iqCaller.request.mockRejectedValue(Object.assign(new Error('item-not-found'), { condition: 'item-not-found' }))
    expect(await module().fetch()).toEqual({ status: 'absent' })
  })

  it.each(['forbidden', 'service-unavailable'])('reports %s as refused', async (condition) => {
    mockXmppClientInstance.iqCaller.request.mockRejectedValue(Object.assign(new Error(condition), { condition }))
    expect(await module().fetch()).toEqual({ status: 'refused' })
  })

  it('reports silence as unavailable, never as an empty list', async () => {
    mockXmppClientInstance.iqCaller.request.mockImplementation(() => new Promise(() => {}))
    const settled = vi.fn()
    const result = module().fetch(15_000).then(settled)
    await vi.advanceTimersByTimeAsync(15_000)
    await result
    expect(settled).toHaveBeenCalledWith({ status: 'unavailable' })
  })

  it('publishes the whole ordered list as the single current item with private-storage options', async () => {
    mockXmppClientInstance.iqCaller.request.mockResolvedValue(createMockElement('iq', { type: 'result' }))
    await module().publish([
      { jid: 'alice@example.com', kind: 'chat' },
      { jid: 'room@conference.example.com', kind: 'room' },
    ])
    const sent = mockXmppClientInstance.iqCaller.request.mock.calls.map((c: any) => c[0]).find((iq: any) => iq.attrs?.type === 'set')
    const pubsub = sent.children.find((c: any) => c.name === 'pubsub')
    const publish = pubsub.children.find((c: any) => c.name === 'publish')
    expect(publish.attrs.node).toBe('urn:xmpp:fluux:pinned-conversations:0')
    const item = publish.children[0]
    expect(item.attrs.id).toBe('current')
    const pinned = item.children[0]
    expect(pinned.attrs.xmlns).toBe('urn:xmpp:fluux:pinned-conversations:0')
    expect(pinned.children.map((p: any) => p.attrs)).toEqual([
      { jid: 'alice@example.com', type: 'chat' },
      { jid: 'room@conference.example.com', type: 'room' },
    ])
    const options = pubsub.children.find((c: any) => c.name === 'publish-options')
    const form = JSON.stringify(options)
    expect(form).toContain('pubsub#access_model')
    expect(form).toContain('whitelist')
    expect(form).toContain('pubsub#persist_items')
  })

  it('rejects a publish the server refuses', async () => {
    mockXmppClientInstance.iqCaller.request.mockRejectedValue(Object.assign(new Error('forbidden'), { name: 'StanzaError', condition: 'forbidden' }))
    await expect(module().publish([{ jid: 'alice@example.com', kind: 'chat' }])).rejects.toThrow('forbidden')
  })
})
