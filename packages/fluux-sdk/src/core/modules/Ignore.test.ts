/** Room ignore storage (docs/XEP-IGNORED_USERS.md): only a validated room read authorizes a write. */
import { xml, type Element } from '@xmpp/client'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NS_IGNORED_USERS, NS_PUBSUB, NS_XMPP_STANZAS } from '../namespaces'
import { XMPPClient, bindStoresForTesting } from '../XMPPClient'
import { createMockXmppClient, createMockStores, type MockXmppClient } from '../test-utils'

const { mockClientFactory } = vi.hoisted(() => ({ mockClientFactory: vi.fn() }))
vi.mock('@xmpp/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xmpp/client')>(),
  client: mockClientFactory,
}))
vi.mock('@xmpp/debug', () => ({ default: vi.fn() }))

const ROOM = 'room@conference.example.com'
const entry = { identifier: 'bob@example.com', displayName: 'Bob' }
const foreignNs = 'urn:example:foreign'
const readReply = (...items: Element[]) => xml('iq', { type: 'result' }, xml('pubsub', { xmlns: NS_PUBSUB },
  xml('items', { node: NS_IGNORED_USERS }, ...items)))
const readList = (...users: Element[]) => readReply(xml('item', { id: ROOM },
  xml('ignored-users', { xmlns: NS_IGNORED_USERS }, ...users)))
const stanzaError = (condition: string, xmlns = NS_XMPP_STANZAS) => Object.assign(new Error(condition), {
  name: 'StanzaError', condition, element: xml('error', { type: 'cancel' }, xml(condition, { xmlns })),
})

let transport: MockXmppClient
let client: XMPPClient
const sent = () => transport.iqCaller.request.mock.calls.map(([stanza]) => stanza as Element)
const writes = () => sent().filter(stanza => stanza.attrs.type === 'set')
const pubsub = (iq: Element) => iq.getChild('pubsub', NS_PUBSUB)

beforeEach(async () => {
  vi.useFakeTimers()
  transport = createMockXmppClient()
  mockClientFactory.mockReturnValue(transport)
  client = new XMPPClient({ debug: false })
  bindStoresForTesting(client, createMockStores())
  const connecting = client.connect({ jid: 'user@example.com', password: 'secret', server: 'example.com', skipDiscovery: true })
  transport._emit('online', { jid: { toString: () => 'user@example.com/resource' } })
  await connecting
  transport.iqCaller.request.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('fetchIgnoredUsersForRoom', () => {
  it('returns ignored users from the requested PEP item', async () => {
    transport.iqCaller.request.mockResolvedValue(readList(
      xml('user', { identifier: 'occ-123', name: 'Alice', jid: 'alice@example.com' }),
      xml('user', { identifier: entry.identifier, name: entry.displayName }),
    ))
    expect(await client.ignore.fetchIgnoredUsersForRoom(ROOM)).toEqual([
      { identifier: 'occ-123', displayName: 'Alice', jid: 'alice@example.com' }, entry,
    ])
  })

  it('returns an empty list when the PEP item does not exist', async () => {
    transport.iqCaller.request.mockRejectedValue(stanzaError('item-not-found'))
    expect(await client.ignore.fetchIgnoredUsersForRoom(ROOM)).toEqual([])
  })

  it('refuses a room item with no recognized ignore payload instead of returning an empty list', async () => {
    transport.iqCaller.request.mockResolvedValue(readReply(xml('item', { id: ROOM }, xml('list', { xmlns: foreignNs }))))
    await expect(client.ignore.fetchIgnoredUsersForRoom(ROOM)).rejects.toThrow('unread ignore list')
  })

  it('refuses a partial list with a missing identifier or name', async () => {
    transport.iqCaller.request.mockResolvedValue(readList(
      xml('user', { identifier: entry.identifier, name: entry.displayName }),
      xml('user', { name: 'No identifier' }),
      xml('user', { identifier: 'no-name' }),
    ))
    await expect(client.ignore.fetchIgnoredUsersForRoom(ROOM)).rejects.toThrow('unread ignore list')
  })

  it('rejects a fetch when disconnected', async () => {
    await client.disconnect()
    await expect(client.ignore.fetchIgnoredUsersForRoom(ROOM)).rejects.toThrow('unread ignore list')
  })

  it('does not turn a refused fetch into a replacement basis when the server could answer the next read', async () => {
    const populated = readList(xml('user', { identifier: entry.identifier, name: entry.displayName }))
    transport.iqCaller.request.mockRejectedValueOnce(stanzaError('forbidden')).mockResolvedValue(populated)
    const newEntry = { identifier: 'carol@example.com', displayName: 'Carol' }
    const edit = async () => {
      const users = await client.ignore.fetchIgnoredUsersForRoom(ROOM)
      await client.ignore.setIgnoredUsers(ROOM, [...users, newEntry])
    }

    await expect(edit()).rejects.toThrow('unread ignore list')
    expect(writes()).toEqual([])
    await edit()
    const users = pubsub(writes()[0])?.getChild('publish')?.getChild('item')?.getChild('ignored-users')?.getChildren('user')
    expect(users?.map(user => user.attrs.identifier)).toEqual([entry.identifier, newEntry.identifier])
  })
})

describe('writing the room item', () => {
  it.each(['publish', 'retract'] as const)('does not %s when its read is refused', async (operation) => {
    transport.iqCaller.request.mockRejectedValueOnce(stanzaError('forbidden'))
    const result = operation === 'publish' ? client.ignore.setIgnoredUsers(ROOM, [entry]) : client.ignore.removeIgnoredUsers(ROOM)
    await expect(result).rejects.toThrow('unread ignore list')
    expect(writes()).toEqual([])
  })

  it.each([
    ['foreign items container', xml('iq', { type: 'result' }, xml('pubsub', { xmlns: NS_PUBSUB },
      xml('items', { node: NS_IGNORED_USERS, xmlns: foreignNs })))],
    ['foreign item', readReply(xml('item', { id: ROOM, xmlns: foreignNs }, xml('ignored-users', { xmlns: NS_IGNORED_USERS })))],
  ] as const)('does not replace a list after a successful IQ with a %s', async (_label, reply) => {
    transport.iqCaller.request.mockResolvedValueOnce(reply)
    await expect(client.ignore.setIgnoredUsers(ROOM, [entry])).rejects.toThrow('unread ignore list')
    expect(writes()).toEqual([])
  })

  it.each([
    { problem: 'missing identifier', users: [{ ...entry, identifier: '' }] },
    { problem: 'missing name', users: [{ ...entry, displayName: '' }] },
    { problem: 'duplicate identifiers', users: [entry, { ...entry, displayName: 'Another Bob' }] },
  ])('does not publish an ignore list with $problem', async ({ users }) => {
    transport.iqCaller.request.mockResolvedValueOnce(readReply()).mockResolvedValue(xml('iq', { type: 'result' }))
    await expect(client.ignore.setIgnoredUsers(ROOM, users)).rejects.toThrow('Invalid ignore list')
    expect(writes()).toEqual([])
  })

  it('rejects an invalid replacement from the write operation used by store sync', async () => {
    transport.iqCaller.request.mockResolvedValueOnce(readReply()).mockResolvedValue(xml('iq', { type: 'result' }))
    const read = await client.ignore.readIgnoredUsersForRoom(ROOM)
    if (read.status !== 'ok') throw new Error('Expected the empty reply to authorize a write')
    await expect(read.replace([{ ...entry, displayName: '' }])).rejects.toThrow('Invalid ignore list')
    expect(writes()).toEqual([])
  })

  it('publishes the room with private persistent options after reading it', async () => {
    transport.iqCaller.request.mockResolvedValueOnce(readReply()).mockResolvedValue(xml('iq', { type: 'result' }))
    await client.ignore.setIgnoredUsers(ROOM, [entry])
    expect(sent().map(iq => iq.attrs.type)).toEqual(['get', 'set'])
    const publish = pubsub(writes()[0])?.getChild('publish')
    expect(publish?.attrs.node).toBe(NS_IGNORED_USERS)
    expect(publish?.getChild('item')?.attrs.id).toBe(ROOM)
    const fields = pubsub(writes()[0])?.getChild('publish-options')?.getChild('x')?.getChildren('field')
    expect(fields?.map(field => [field.attrs.var, field.getChild('value')?.getText()])).toEqual([
      ['FORM_TYPE', `${NS_PUBSUB}#publish-options`], ['pubsub#persist_items', 'true'], ['pubsub#access_model', 'whitelist'],
    ])
  })

  it.each([undefined, 'bob@example.com'])('serializes the optional JID %s on the published entry', async jid => {
    transport.iqCaller.request.mockRejectedValueOnce(stanzaError('item-not-found')).mockResolvedValue(xml('iq', { type: 'result' }))
    await client.ignore.setIgnoredUsers(ROOM, [{ ...entry, jid }])
    const user = pubsub(writes()[0])?.getChild('publish')?.getChild('item')?.getChild('ignored-users')?.getChild('user')
    expect(user?.attrs).toEqual({ identifier: entry.identifier, name: entry.displayName, ...(jid ? { jid } : {}) })
  })

  it('sends a retract IQ for the room only after reading it', async () => {
    transport.iqCaller.request.mockResolvedValueOnce(readList(xml('user', { identifier: entry.identifier, name: entry.displayName })))
      .mockResolvedValue(xml('iq', { type: 'result' }))
    await client.ignore.removeIgnoredUsers(ROOM)
    expect(sent().map(iq => iq.attrs.type)).toEqual(['get', 'set'])
    const retract = pubsub(writes()[0])?.getChild('retract')
    expect(retract?.attrs.node).toBe(NS_IGNORED_USERS)
    expect(retract?.getChild('item')?.attrs.id).toBe(ROOM)
  })

  it.each(['publish', 'retract'] as const)('does not %s when disconnected', async (operation) => {
    await client.disconnect()
    const result = operation === 'publish' ? client.ignore.setIgnoredUsers(ROOM, [entry]) : client.ignore.removeIgnoredUsers(ROOM)
    await expect(result).rejects.toThrow('Not connected')
  })
})
