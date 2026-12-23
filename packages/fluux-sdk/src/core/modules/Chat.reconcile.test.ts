import { xml, type Element } from '@xmpp/client'
import { describe, expect, it, vi } from 'vitest'
import { NS_DISCO_ITEMS, NS_FORWARD, NS_MAM, NS_PUBSUB, NS_RSM, NS_STANZA_ID } from '../namespaces'
import type { ModuleDependencies } from './BaseModule'
import { Chat } from './Chat'
import { MAM } from './MAM'

const own = 'alice@example.org'
const peer = 'bob@example.org'
const burst = ['a', 'b', 'c', 'd'].map(id => ({ id, body: id }))

function setup(pages: string[][], stable = true, count = pages.flat().length, claims = new Set<string>()) {
  let collect: (stanza: Element) => void
  let offset = count
  const deps: ModuleDependencies = {
    stores: null, presence: {} as ModuleDependencies['presence'],
    getCurrentJid: () => own + '/desktop', getXmpp: () => null,
    sendStanza: vi.fn(), emit: vi.fn(), emitSDK: vi.fn(),
    registerMAMCollector: (_, callback) => { collect = callback; return () => {} },
    sendIQ: async iq => {
      const create = iq.getChild('pubsub', NS_PUBSUB)?.getChild('create')
      if (create) {
        if (claims.has(create.attrs.node)) throw Object.assign(new Error('busy'), { condition: 'conflict' })
        claims.add(create.attrs.node)
        return xml('iq', { type: 'result' })
      }
      const remove = iq.getChild('pubsub', NS_PUBSUB + '#owner')?.getChild('delete')
      if (remove) {
        expect(claims.delete(remove.attrs.node)).toBe(true)
        return xml('iq', { type: 'result' })
      }
      const query = iq.getChild('query', NS_MAM)!
      const rows = pages.shift()!
      expect(query.getChild('set', NS_RSM)?.getChild('before')?.getText() ?? '').toBe(offset === count ? '' : String(offset))
      offset -= rows.length
      rows.forEach((key, index) => {
        const inbound = key.startsWith('<')
        const id = inbound ? key.slice(1) : key
        collect(xml('message', { from: own },
          xml('result', { xmlns: NS_MAM, queryid: query.attrs.queryid, id: String(offset + index) },
            xml('forwarded', { xmlns: NS_FORWARD },
              xml('message', { from: inbound ? peer : own, to: inbound ? own : peer, id },
                xml('origin-id', { xmlns: NS_STANZA_ID, id }))))))
      })
      return xml('iq', {}, xml('fin', { xmlns: NS_MAM, stable: String(stable), complete: String(!pages.length) },
        xml('set', { xmlns: NS_RSM }, xml('count', {}, String(count)),
          xml('first', { index: String(offset) }, String(offset)), xml('last', {}, String(offset + rows.length - 1)))))
    },
  }
  const mam = new MAM(deps)
  const chat = new Chat(deps, mam)
  const resend = vi.spyOn(chat, 'resendMessage').mockResolvedValue()
  return { chat, resend, deps, mam }
}

describe('explicit encrypted text recovery after stream expiry', () => {
  it('walks back to the first send, ignores incoming collisions and retries in order', async () => {
    const { chat, resend } = setup([['b', '<c'], ['a']])
    expect(await chat.reconcileEncryptedBurst(peer, burst)).toEqual({ archived: ['a', 'b'], retried: ['c', 'd'] })
    expect(resend.mock.calls.map(args => [args[2], args[6]])).toEqual([['c', true], ['d', true]])
  })

  it('leaves a fully archived burst alone', async () => {
    const { chat, resend } = setup([burst.map(row => row.id)])
    expect((await chat.reconcileEncryptedBurst(peer, burst)).retried).toEqual([])
    expect(resend).not.toHaveBeenCalled()
  })

  for (const rows of [['a', 'c'], ['a', 'a'], ['b'], []]) {
    it('refuses an ambiguous archive ' + JSON.stringify(rows), async () => {
      const { chat, resend } = setup([rows])
      await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow()
      expect(resend).not.toHaveBeenCalled()
    })
  }

  it('refuses unstable or truncated results', async () => {
    for (const { chat, resend } of [setup([['a']], false), setup([['a']], true, 3)]) {
      await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow()
      expect(resend).not.toHaveBeenCalled()
    }
  })

  it('rejects concurrent recovery for the same peer', async () => {
    const { chat, resend } = setup([['a']])
    const first = chat.reconcileEncryptedBurst(peer, burst)
    await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow('already in progress')
    await first
    expect(resend).toHaveBeenCalledTimes(3)
  })

  it('serializes independent devices and rereads the archived prefix after a handoff', async () => {
    const claims = new Set<string>()
    const desktop = setup([], true, 0, claims)
    const tablet = setup([], true, 0, claims)
    tablet.deps.getCurrentJid = () => own + '/tablet'
    const delivered = ['a']
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    for (const device of [desktop, tablet]) {
      vi.spyOn(device.mam, 'archivedBurstPrefix').mockImplementation(async () => delivered.length)
      device.resend.mockImplementation(async (_, __, id) => {
        if (device === desktop && id === 'b') await blocked
        delivered.push(id)
      })
    }
    const first = desktop.chat.reconcileEncryptedBurst(peer, burst.slice(0, 3))
    await vi.waitFor(() => expect(desktop.resend).toHaveBeenCalled())
    const request = vi.spyOn(tablet.deps, 'sendIQ')
    const second = tablet.chat.reconcileEncryptedBurst(peer, burst)
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalled())
      expect(tablet.mam.archivedBurstPrefix).not.toHaveBeenCalled()
      expect(tablet.resend).not.toHaveBeenCalled()
    } finally { release() }
    const results = await Promise.all([first, second])
    expect(delivered).toEqual(['a', 'b', 'c', 'd'])
    expect(results.map(result => result.retried)).toEqual([['b', 'c'], ['d']])
    expect(claims.size).toBe(0)
  })

  it('never sends when the server cannot coordinate recovery', async () => {
    const { chat, deps, resend } = setup([['a']])
    const send = deps.sendIQ
    deps.sendIQ = iq => iq.getChild('pubsub', NS_PUBSUB)
      ? Promise.reject(new Error('unsupported')) : send(iq)
    await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow('unsupported')
    expect(resend).not.toHaveBeenCalled()
  })

  it('never deletes a busy claim or reads the archive when contention persists', async () => {
    const { chat, deps, mam, resend } = setup([['a']])
    const lookup = vi.spyOn(mam, 'archivedBurstPrefix')
    const requests: Element[] = []
    deps.sendIQ = async iq => {
      requests.push(iq)
      throw Object.assign(new Error('busy'), { condition: 'conflict' })
    }
    vi.useFakeTimers()
    try {
      const result = expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow('busy')
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
      await vi.runAllTimersAsync()
      await result
      expect(requests.every(iq => iq.getChild('pubsub', NS_PUBSUB)?.getChild('create'))).toBe(true)
      expect(lookup).not.toHaveBeenCalled()
      expect(resend).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('never retries over plaintext when encryption becomes unavailable', async () => {
    const { chat, resend, deps } = setup([['a']])
    resend.mockRestore()
    await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    expect(deps.sendStanza).not.toHaveBeenCalled()
  })

  it('does not retry after an archive failure or account change', async () => {
    for (const changeAccount of [false, true]) {
      const { chat, resend, deps } = setup([['a']])
      const query = deps.sendIQ
      deps.sendIQ = async iq => {
        if (!changeAccount) throw new Error('archive unavailable')
        const response = await query(iq)
        deps.getCurrentJid = () => 'another@example.org'
        return response
      }
      await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow()
      expect(resend).not.toHaveBeenCalled()
    }
  })

  it('does not report success or release a successor claim after losing the stream on the final retry', async () => {
    const claims = new Set<string>()
    const owner = setup([['a', 'b', 'c']], true, 3, claims)
    const survivor = setup([['a', 'b', 'c', 'd']], true, 4, claims)
    const requests = vi.spyOn(owner.deps, 'sendIQ')
    owner.resend.mockImplementationOnce(async () => {
      // The write reached MAM, but the original stream expired before completion.
      owner.deps.getCurrentJid = () => null
      claims.clear()
      expect(await survivor.chat.reconcileEncryptedBurst(peer, burst)).toEqual({
        archived: ['a', 'b', 'c', 'd'], retried: [],
      })
    })
    await expect(owner.chat.reconcileEncryptedBurst(peer, burst)).rejects.toMatchObject({ name: 'AbortError' })
    expect(survivor.resend).not.toHaveBeenCalled()
    expect(requests.mock.calls.some(([iq]) => iq.getChild('pubsub', NS_PUBSUB + '#owner'))).toBe(false)
  })

  it('releases the claim and stops at a failed retry', async () => {
    const claims = new Set<string>()
    const { chat, resend } = setup([['a']], true, 1, claims)
    resend.mockRejectedValueOnce(new Error('offline'))
    await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow('offline')
    expect(resend).toHaveBeenCalledTimes(1)
    expect(claims.size).toBe(0)
  })

  it('never sends or releases a claim if its acquisition reply was lost', async () => {
    const claims = new Set<string>()
    const { chat, deps, resend } = setup([['a']], true, 1, claims)
    const send = deps.sendIQ
    deps.sendIQ = async iq => {
      const result = await send(iq)
      if (iq.getChild('pubsub', NS_PUBSUB)) throw new Error('lost response')
      return result
    }
    await expect(chat.reconcileEncryptedBurst(peer, burst)).rejects.toThrow('lost response')
    expect(resend).not.toHaveBeenCalled()
    expect(claims.size).toBe(1)
  })
})

describe('recovery with authoritative account discovery', () => {
  function account() {
    const claims = new Map<string, string>()
    const resources = new Set<string>()
    const delivered = ['a']
    const options = { authoritativeResourceDiscovery: true }
    function device(resource: string) {
      const jid = own + '/' + resource
      resources.add(jid)
      const stream = { id: resource, enabled: true }
      const { chat, deps, mam, resend } = setup([])
      const client = { jid, streamManagement: stream } as unknown as ReturnType<ModuleDependencies['getXmpp']>
      deps.getCurrentJid = () => jid
      deps.getXmpp = () => client
      const lookup = vi.spyOn(mam, 'archivedBurstPrefix').mockImplementation(async () => delivered.length)
      resend.mockImplementation(async (_, __, id, _file, _refs, _copy, _encrypted, check) => {
        check?.()
        delivered.push(id)
      })
      const disco = () => xml('iq', { type: 'result', from: own },
        xml('query', { xmlns: NS_DISCO_ITEMS },
          ...Array.from(resources, jid => xml('item', { jid })),
          ...Array.from(claims, ([node, name]) => xml('item', { jid: own, node, name }))))
      const discover = vi.fn<() => Element | Promise<Element>>(disco)
      const conflict = vi.fn()
      const release = vi.fn()
      deps.sendIQ = async iq => {
        if (iq.getChild('query', NS_DISCO_ITEMS)) return discover()
        const pubsub = iq.getChild('pubsub', NS_PUBSUB)
        const node = pubsub?.getChild('create')?.attrs.node
        if (node) {
          if (claims.has(node)) {
            conflict(node)
            throw Object.assign(new Error('busy'), { condition: 'conflict' })
          }
          const fields = pubsub!.getChild('configure')!.getChild('x')!.getChildren('field')
          const name = fields.find(f => f.attrs.var === 'pubsub#title')!.getChildText('value')!
          claims.set(node, name)
        } else {
          const key = iq.getChild('pubsub', NS_PUBSUB + '#owner')!.getChild('delete')!.attrs.node
          release(key)
          expect(claims.delete(key)).toBe(true)
        }
        return xml('iq', { type: 'result' })
      }
      const run = () => chat.reconcileEncryptedBurst(peer, burst, options)
      return { run, stream, jid, lookup, resend, disco, discover, conflict, release }
    }
    const owner = device('owner')
    owner.lookup.mockImplementationOnce(async () => {
      owner.stream.enabled = false
      throw new Error('disconnected')
    })
    return { claims, resources, delivered, device, owner }
  }

  it('waits through resumption and serializes two successors after expiry', async () => {
    const { claims, resources, delivered, device, owner } = account()
    await expect(owner.run()).rejects.toThrow('disconnected')
    const first = device('desktop')
    const other = device('tablet')
    let resume!: () => void
    const blocked = new Promise<void>(resolve => { resume = resolve })
    first.lookup.mockImplementationOnce(async () => { await blocked; return delivered.length })
    const pending = first.run()
    await vi.waitFor(() => expect(first.conflict.mock.calls.length).toBeGreaterThan(1))
    expect(first.lookup).not.toHaveBeenCalled()
    expect(first.release).not.toHaveBeenCalled()
    resources.delete(owner.jid)
    await vi.waitFor(() => expect(first.lookup).toHaveBeenCalled())
    const second = other.run()
    try {
      await vi.waitFor(() => expect(other.conflict.mock.calls.length).toBeGreaterThan(1))
      expect(other.lookup).not.toHaveBeenCalled()
      expect(other.release).not.toHaveBeenCalled()
    } finally { resume() }
    const results = await Promise.all([pending, second])
    expect(results.map(result => result.retried)).toEqual([['b', 'c', 'd'], []])
    expect(delivered).toEqual(['a', 'b', 'c', 'd'])
    expect(other.resend).not.toHaveBeenCalled()
    expect(claims.size).toBe(0)
  })

  it('waits out both resumable owners and retries only the suffix after a successor crashes', async () => {
    const { claims, resources, delivered, device, owner } = account()
    await expect(owner.run()).rejects.toThrow('disconnected')
    const winner = device('desktop')
    const remaining = device('laptop')
    const [root] = claims.keys()
    winner.resend.mockImplementationOnce(async (_, __, id) => {
      delivered.push(id)
      winner.stream.enabled = false
      throw new Error('disconnected')
    })

    // Expire resources by observed polls so the outcome doesn't depend on CPU speed.
    let originalPolls = 0
    let successorPolls = 0
    let child: string | undefined
    remaining.discover.mockImplementation(async () => {
      const snapshot = remaining.disco()
      if (resources.has(owner.jid) && ++originalPolls === 5) {
        resources.delete(owner.jid)
        await expect(winner.run()).rejects.toThrow('disconnected')
        expect(claims.size).toBe(2)
        expect(winner.release).not.toHaveBeenCalled()
        child = [...claims.keys()][1]
      } else if (child && remaining.conflict.mock.lastCall?.[0] === child && ++successorPolls === 3) {
        expect(remaining.lookup).not.toHaveBeenCalled()
        expect(remaining.release).not.toHaveBeenCalled()
        resources.delete(winner.jid)
      }
      return snapshot
    })
    await expect(remaining.run()).resolves.toEqual({ archived: ['a', 'b'], retried: ['c', 'd'] })
    expect(remaining.release.mock.calls).toEqual([[root], [child], [expect.any(String)]])
    expect(delivered).toEqual(['a', 'b', 'c', 'd'])
    expect(claims.size).toBe(0)
  })

  it('rejects a replaced parent generation without deleting the new claim', async () => {
    const { device, owner, claims, resources } = account()
    await expect(owner.run()).rejects.toThrow('disconnected')
    resources.delete(owner.jid)
    const next = device('desktop')
    const [root] = claims.keys()
    next.discover.mockImplementationOnce(() => {
      const snapshot = next.disco()
      claims.set(root, 'replacement')
      return snapshot
    })
    await expect(next.run()).rejects.toThrow('Recovery owner changed')
    expect(next.lookup).not.toHaveBeenCalled()
    expect(claims).toEqual(new Map([[root, 'replacement']]))
  })

  it('rejects paginated discovery without reading MAM or releasing an orphan', async () => {
    const { device, owner, resources, claims } = account()
    await expect(owner.run()).rejects.toThrow('disconnected')
    resources.delete(owner.jid)
    const next = device('desktop')
    const partial = next.disco()
    partial.getChild('query')!.children.push(xml('set', { xmlns: NS_RSM }))
    next.discover.mockReturnValueOnce(partial)
    await expect(next.run()).rejects.toThrow('Incomplete recovery discovery')
    expect(next.lookup).not.toHaveBeenCalled()
    expect(claims.size).toBe(1)
  })

  it('does not release a node when discovery reports another owner after acquisition', async () => {
    const { device, claims } = account()
    const next = device('desktop')
    next.discover.mockImplementationOnce(() => {
      const [node] = claims.keys()
      claims.set(node, 'another owner')
      return next.disco()
    })
    await expect(next.run()).rejects.toThrow('Unconfirmed recovery owner')
    expect(next.release).not.toHaveBeenCalled()
    expect(next.lookup).not.toHaveBeenCalled()
  })

  it('fences a delayed retry if the same resource rebinds during encryption', async () => {
    const { device } = account()
    const old = device('desktop')
    old.resend.mockImplementationOnce(async (...args) => {
      old.stream.id = 'replacement'
      args[7]!()
    })
    await expect(old.run()).rejects.toMatchObject({ name: 'AbortError' })
    expect(old.release).not.toHaveBeenCalled()
    expect(old.resend).toHaveBeenCalledTimes(1)
  })
})

it('confirms only outgoing unconfirmed rows, without retrying gaps or overwriting refusals', async () => {
  const { deps, mam, resend } = setup([['a', '<b', 'c', 'd']])
  const rows = burst.map(row => ({
    ...row, originId: row.id, from: own, isOutgoing: true, conversationId: peer,
    deliveryError: { condition: row.id === 'd' ? 'forbidden' : 'unconfirmed-delivery' },
  }))
  deps.stores = { chat: { getConversationMessages: () => rows } } as unknown as ModuleDependencies['stores']
  await mam.confirmArchivedSends(peer)
  const updates = vi.mocked(deps.emitSDK).mock.calls.filter(([event]) => event === 'chat:message-updated')
  expect(updates).toMatchObject(['a', 'c'].map((id, i) => ['chat:message-updated', {
    messageId: id, updates: { deliveryError: undefined, stanzaId: String(i * 2), ownArchiveBy: own },
  }]))
  expect(resend).not.toHaveBeenCalled()
})
