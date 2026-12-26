import { xml, type Element } from '@xmpp/client'
import { describe, expect, it, vi } from 'vitest'
import { NS_CARBONS, NS_EME, NS_RECEIPTS, NS_DISCO_ITEMS, NS_FORWARD, NS_MAM, NS_PUBSUB, NS_RSM, NS_STANZA_ID } from '../namespaces'
import type { Message } from '../types'
import { getStorageScopeJid, setStorageScopeJid } from '../../utils/storageScope'
import type { ModuleDependencies } from './BaseModule'
import { Chat } from './Chat'
import { E2EEManager, InMemoryStorageBackend } from '../e2ee'
import { DummyPlaintextPlugin } from '../e2ee/DummyPlaintextPlugin'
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
      const account = deps.getCurrentJid()!.split('/')[0]
      rows.forEach((key, index) => {
        const inbound = key.startsWith('<')
        const id = inbound ? key.slice(1) : key
        collect(xml('message', { from: account },
          xml('result', { xmlns: NS_MAM, queryid: query.attrs.queryid, id: String(offset + index) },
            xml('forwarded', { xmlns: NS_FORWARD },
              xml('message', { from: inbound ? peer : account, to: inbound ? account : peer, id },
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
  async function enableEncryption(deps: ModuleDependencies, plugin = new DummyPlaintextPlugin()) {
    const manager = new E2EEManager({ account: { jid: own }, storage: new InMemoryStorageBackend(),
      xmpp: { sendStanza: vi.fn(), queryDisco: async () => ({ features: [], identities: [] }),
        publishPEP: vi.fn(), retractPEP: vi.fn(), deletePEP: vi.fn(), queryPEP: async () => [],
        subscribePEP: () => ({ unsubscribe() {} }) } })
    await manager.register(plugin)
    deps.getE2EEManager = () => manager
    return manager
  }

  // Real SDK send path with a test-only encryption stub and no network.
  class DesktopPlugin extends DummyPlaintextPlugin {
    override readonly descriptor = { ...new DummyPlaintextPlugin().descriptor, id: 'omemo:2' }
  }

  it.each(['read', 'write', 'verify', 'switch', 'policy'])(
    'resumes queued desktop texts once in order after keychain unlock (%s)', async fault => {
      const storage = new InMemoryStorageBackend()
      const { chat, deps, mam } = setup([])
      deps.getOmemoOutboxStorage = () => storage
      const manager = await enableEncryption(deps, new DesktopPlugin())
      let locked = true
      let failures = 0
      const unavailable = () => {
        failures++
        throw 'e2ee-keychain-unavailable: locked'
      }
      const get = storage.get.bind(storage)
      const put = storage.put.bind(storage)
      vi.spyOn(storage, 'get').mockImplementation(async key => {
        const bytes = await get(key)
        if (locked && (fault === 'read' || fault === 'switch' || (fault === 'verify' && bytes))) unavailable()
        return bytes
      })
      vi.spyOn(storage, 'put').mockImplementation(async (key, bytes) => {
        if (locked && (fault === 'write' || fault === 'policy')) unavailable()
        return put(key, bytes)
      })
      vi.useFakeTimers()
      try {
        const bodies = ['one', 'two', 'three', 'four']
        const first = chat.sendMessage(peer, bodies[0])
        await vi.advanceTimersByTimeAsync(500)
        const pending = Promise.allSettled([first, ...bodies.slice(1).map(body => chat.sendMessage(peer, body))])
        await vi.advanceTimersByTimeAsync(2500)
        expect(failures).toBeGreaterThan(1)
        expect(deps.sendStanza).not.toHaveBeenCalled()
        if (fault === 'switch') {
          const replacement = new InMemoryStorageBackend()
          deps.getOmemoOutboxStorage = () => replacement
        }
        if (fault === 'policy') manager.setForcedPlaintext({ kind: 'direct', peer }, true)
        locked = false
        if (fault === 'verify') expect(await mam.pendingTexts.cold(own, peer)).toEqual([])
        await vi.advanceTimersByTimeAsync(60_000)
        const results = await pending
        if (fault === 'switch' || fault === 'policy') {
          expect(results.every(result => result.status === 'rejected')).toBe(true)
          expect(deps.sendStanza).not.toHaveBeenCalled()
          return
        }
        const ids = results.map(result => result.status === 'fulfilled' && result.value)
        expect(ids.every(Boolean)).toBe(true)
        expect(new Set(ids).size).toBe(bodies.length)
        expect(vi.mocked(deps.sendStanza).mock.calls.map(([stanza]) => stanza.attrs.id)).toEqual(ids)
        const reopened = setup([])
        reopened.deps.getOmemoOutboxStorage = () => storage
        const rows = await reopened.mam.pendingTexts.cold(own, peer)
        expect(rows.map(row => row.message.body)).toEqual(bodies)
        expect(rows.map(row => row.message.id)).toEqual(ids)
      } finally {
        vi.useRealTimers()
        await manager.shutdown()
      }
    })

  it('orders a pending encrypted retry before new texts across unlock', async () => {
    const storage = new InMemoryStorageBackend()
    const { chat, deps, resend } = setup([])
    resend.mockRestore()
    deps.getOmemoOutboxStorage = () => storage
    const manager = await enableEncryption(deps, new DesktopPlugin())
    const get = storage.get.bind(storage)
    let locked = true
    vi.spyOn(storage, 'get').mockImplementation(async key => {
      if (locked) throw new Error('e2ee-keychain-unavailable: locked')
      return get(key)
    })
    vi.useFakeTimers()
    try {
      const first = chat.resendMessage(peer, 'one', 'original', undefined, undefined, undefined, true)
      const second = chat.sendMessage(peer, 'two')
      await vi.advanceTimersByTimeAsync(500)
      expect(deps.sendStanza).not.toHaveBeenCalled()
      locked = false
      await vi.advanceTimersByTimeAsync(10_000)
      await first
      expect(vi.mocked(deps.sendStanza).mock.calls.map(([stanza]) => stanza.attrs.id)).toEqual(['original', await second])
    } finally {
      vi.useRealTimers()
      await manager.shutdown()
    }
  })

  it('never retries a refusal or a transport failure with the same error text', async () => {
    const storage = new InMemoryStorageBackend()
    const { chat, deps } = setup([])
    deps.getOmemoOutboxStorage = () => storage
    const manager = await enableEncryption(deps, new DesktopPlugin())
    try {
      vi.spyOn(storage, 'get').mockRejectedValueOnce('e2ee-keychain-refused: denied')
      await expect(chat.sendMessage(peer, 'one')).rejects.toBe('e2ee-keychain-refused: denied')
      expect(deps.sendStanza).not.toHaveBeenCalled()
      vi.mocked(deps.sendStanza).mockRejectedValueOnce(new Error('e2ee-keychain-unavailable: transport'))
      await expect(chat.sendMessage(peer, 'two')).rejects.toThrow('transport')
      expect(deps.sendStanza).toHaveBeenCalledTimes(1)
    } finally { await manager.shutdown() }
  })

  it.each(['locked', 'truncated', 'commit then disconnect', 'switch during encryption', 'replace backend'])(
    'does not write an uncertain desktop send to the wire on %s', async fault => {
      const storage = new InMemoryStorageBackend()
      const other = new InMemoryStorageBackend()
      const { chat, deps } = setup([])
      deps.getOmemoOutboxStorage = () => storage
      const plugin = new DesktopPlugin()
      const manager = await enableEncryption(deps, plugin)
      const put = storage.put.bind(storage)
      if (fault === 'switch during encryption') {
        const encrypt = plugin.encrypt.bind(plugin)
        vi.spyOn(plugin, 'encrypt').mockImplementationOnce(async (...args) => {
          deps.getCurrentJid = () => 'other@example.org/mobile'
          deps.getOmemoOutboxStorage = () => other
          return encrypt(...args)
        })
      }
      vi.spyOn(storage, 'put').mockImplementationOnce(async (key, bytes) => {
        if (fault === 'locked') throw new Error('keychain unavailable')
        await put(key, fault === 'truncated' ? bytes.subarray(0, 3) : bytes)
        if (fault === 'commit then disconnect') throw new Error('lost response')
        if (fault === 'replace backend') deps.getOmemoOutboxStorage = () => other
      })
      try {
        await expect(chat.sendMessage(peer, 'first')).rejects.toThrow()
        expect(deps.sendStanza).not.toHaveBeenCalled()
        expect(await other.list('')).toEqual([])
        if (fault === 'commit then disconnect' || fault === 'replace backend') {
          const reopened = setup([])
          reopened.deps.getOmemoOutboxStorage = () => storage
          expect((await reopened.mam.pendingTexts.cold(own, peer)).map(row => row.message.body)).toEqual(['first'])
        }
      } finally { await manager.shutdown() }
    })

  it('saves before the first write and never lets a later write pass a failed predecessor', async () => {
    const { chat, deps } = setup([])
    const storage = new InMemoryStorageBackend()
    deps.getBurstStorage = () => storage
    const manager = await enableEncryption(deps)
    const writes: string[] = []
    deps.sendStanza = async (stanza, beforeWrite) => {
      beforeWrite?.()
      const rows = await chat.loadEncryptedOutbox(peer)
      expect(rows.map(row => row.body)).toEqual(['one', 'two', 'three'])
      expect(stanza.attrs.id).toBe(rows[writes.length].id)
      writes.push(stanza.attrs.id)
      if (writes.length === 2) throw new Error('interrupted write')
    }
    try {
      await expect(chat.sendEncryptedBurst(peer, ['one', 'two', 'three'])).rejects.toThrow('interrupted write')
      expect(writes).toHaveLength(2)
      expect(await chat.loadEncryptedOutbox(peer)).toHaveLength(3)
    } finally { await manager.shutdown() }
  })

  it('does not send a burst if storage reports success for an incomplete write', async () => {
    const storage = new InMemoryStorageBackend()
    const { chat, deps } = setup([])
    deps.getBurstStorage = () => storage
    const manager = await enableEncryption(deps)
    const put = storage.put.bind(storage)
    vi.spyOn(storage, 'put').mockImplementationOnce((key, bytes) => put(key, bytes.slice(0, -1)))
    try {
      await expect(chat.sendEncryptedBurst(peer, ['first', 'second'])).rejects.toThrow()
      expect(deps.sendStanza).not.toHaveBeenCalled()
      await expect(chat.loadEncryptedOutbox(peer)).rejects.toThrow('Invalid encrypted outbox')
      await expect(chat.saveEncryptedOutbox(peer, burst)).rejects.toThrow('Unresolved')
    } finally { await manager.shutdown() }
  })

  it('persists the entire ordered outbox before sending and restores it on a fresh client', async () => {
    const storage = new InMemoryStorageBackend()
    const first = setup([])
    first.deps.getBurstStorage = () => storage
    // No encryption manager. Even a failed first send must leave a recoverable outbox.
    await expect(first.chat.sendEncryptedBurst(peer, ['first', 'second', 'third'])).rejects.toThrow()
    expect(first.deps.sendStanza).not.toHaveBeenCalled()
    const next = setup([])
    next.deps.getBurstStorage = () => storage
    const rows = await next.chat.loadEncryptedOutbox(peer)
    expect(rows.map(row => row.body)).toEqual(['first', 'second', 'third'])
    expect(new Set(rows.map(row => row.id)).size).toBe(3)
    await expect(next.chat.saveEncryptedOutbox(peer, burst)).rejects.toThrow()
    await expect(next.chat.clearEncryptedOutbox(peer, 'wrong')).rejects.toThrow()
    expect(await next.chat.loadEncryptedOutbox(peer)).toEqual(rows)
    await next.chat.clearEncryptedOutbox(peer, rows[0].id)
    await expect(next.chat.loadEncryptedOutbox(peer)).rejects.toThrow()
  })

  it('blocks corrupt, cross-account and failed outbox writes', async () => {
    const storage = new InMemoryStorageBackend()
    const { chat, deps } = setup([])
    deps.getBurstStorage = () => storage
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('disk full'))
    await expect(chat.sendEncryptedBurst(peer, ['one'])).rejects.toThrow('disk full')
    expect(deps.sendStanza).not.toHaveBeenCalled()
    await chat.saveEncryptedOutbox(peer, burst)
    await expect(chat.loadEncryptedOutbox('other@example.org')).rejects.toThrow()
    deps.getCurrentJid = () => 'elsewhere@example.org/desktop'
    await expect(chat.loadEncryptedOutbox(peer)).rejects.toThrow()
    deps.getCurrentJid = () => own + '/new'
    await storage.put((await storage.list(''))[0], new TextEncoder().encode('['))
    await expect(chat.loadEncryptedOutbox(peer)).rejects.toThrow()
  })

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

  function carbon(kind: 'sent' | 'received', inner: Element, from = own) {
    return xml('message', { from, to: own + '/desktop' },
      xml(kind, { xmlns: NS_CARBONS }, xml('forwarded', { xmlns: NS_FORWARD }, inner)))
  }

  function request(id = 'c') {
    return carbon('sent', xml('message', { from: own + '/tablet', to: peer, type: 'chat', id },
      xml('origin-id', { xmlns: NS_STANZA_ID, id }),
      xml('encryption', { xmlns: NS_EME, namespace: 'urn:xmpp:omemo:2' }),
      xml('encrypted', { xmlns: 'urn:xmpp:omemo:2' }), xml('request', { xmlns: NS_RECEIPTS })))
  }

  function receipt(id = 'c', from = peer + '/phone', type = 'chat') {
    return xml('message', { from, to: own + '/tablet', type }, xml('received', { xmlns: NS_RECEIPTS, id }))
  }

  it('requests a receipt on the encrypted retry and matches a direct ack after reconnect', async () => {
    const { chat, deps, resend } = setup([['a', 'b']])
    resend.mockRestore()
    const manager = await enableEncryption(deps)
    const writes: Element[] = []
    deps.sendStanza = async (stanza, beforeWrite) => { beforeWrite?.(); writes.push(stanza) }
    try {
      await chat.resendMessage(peer, 'control', 'control', undefined, undefined, undefined, true)
      expect(writes[0].getChild('request', NS_RECEIPTS)).toBeUndefined()
      await chat.resendMessage(peer, 'c', 'c', undefined, undefined, undefined, true, undefined, true)
      expect(writes[1].getChildren('request', NS_RECEIPTS)).toHaveLength(1)
      expect(writes[1].attrs.id).toBe('c')
      const ack = receipt()
      ack.attrs.to = own + '/desktop'
      chat.handle(ack)
      deps.getCurrentJid = () => own + '/new-resource'
      expect(await chat.reconcileEncryptedBurst(peer, burst.slice(0, 3), { recoverArchiveGap: true }))
        .toEqual({ archived: ['a', 'b'], confirmed: ['c'], retried: [] })
      expect(writes).toHaveLength(2)
    } finally { await manager.shutdown() }
  })

  it('matches a receipt carbon with a sent request and keeps the gap distinct from MAM', async () => {
    const { chat, resend } = setup([['a', 'b']])
    chat.handle(request())
    chat.handle(carbon('received', receipt()))
    chat.handle(carbon('received', receipt()))
    expect(await chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).toEqual({
      archived: ['a', 'b'], confirmed: ['c'], retried: ['d'],
    })
    expect(resend.mock.calls.map(call => call[2])).toEqual(['d'])
    const next = setup([['a', 'b', 'd']])
    next.chat.handle(request())
    next.chat.handle(carbon('received', receipt()))
    expect(await next.chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).toEqual({
      archived: ['a', 'b', 'd'], confirmed: ['c'], retried: [],
    })
    expect(next.resend).not.toHaveBeenCalled()
  })

  it('restores persisted carbon evidence after restart and retains later pending writes', async () => {
    const storage = new InMemoryStorageBackend()
    function restart() {
      const client = setup([['a', 'b']])
      client.deps.getBurstStorage = () => storage
      return client.chat
    }
    const first = restart()
    first.handle(request())
    first.handle(carbon('received', receipt()))
    await first.flushDeliveryReceipts()
    const other = setup([['a', 'b']])
    other.deps.getCurrentJid = () => 'other@example.org/desktop'
    other.deps.getBurstStorage = () => storage
    await expect(other.chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true }))
      .rejects.toThrow('Unconfirmed recovery archive gap')
    expect(other.resend).not.toHaveBeenCalled()

    const second = restart()
    await expect(second.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).resolves.toEqual({
      archived: ['a', 'b'], confirmed: ['c'], retried: ['d'],
    })
    second.handle(request('d'))
    await second.flushDeliveryReceipts()
    await expect(restart().reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true }))
      .rejects.toThrow('Multiple unarchived')
  })

  it('blocks retries with missing, corrupt or uncommitted receipt evidence after restart', async () => {
    const storage = new InMemoryStorageBackend()
    const first = setup([])
    first.deps.getBurstStorage = () => storage
    first.chat.handle(request())
    await first.chat.flushDeliveryReceipts()
    const keys = await storage.list('')
    expect(keys).toHaveLength(1)
    vi.spyOn(storage, 'put').mockRejectedValueOnce(new Error('disk full'))
    first.chat.handle(receipt())
    await expect(first.chat.flushDeliveryReceipts()).rejects.toThrow('disk full')

    async function blocked() {
      const { chat, deps, resend } = setup([['a', 'b']])
      deps.getBurstStorage = () => storage
      await expect(chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).rejects.toThrow()
      expect(resend).not.toHaveBeenCalled()
    }
    await blocked()
    await storage.put(keys[0], new TextEncoder().encode('['))
    await blocked()
    await storage.delete(keys[0])
    await blocked()
  })

  it('requires an observed request and matching receipt from the peer on the same account', async () => {
    for (const events of [
      [receipt()], [receipt(), request()], [request()], [request(), receipt('b')],
      [request(), receipt('c', 'elsewhere@example.org')],
      [request(), receipt('c', peer, 'error')], [request(), receipt('c', peer, 'groupchat')],
      [request(), carbon('received', receipt(), peer)], [request(), carbon('sent', receipt())],
    ]) {
      const { chat, resend } = setup([['a', 'b']])
      for (const event of events) chat.handle(event)
      await expect(chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).rejects.toThrow('Unconfirmed')
      expect(resend).not.toHaveBeenCalled()
    }
    const { chat, deps, resend } = setup([['a', 'b']])
    chat.handle(request())
    chat.handle(carbon('received', receipt()))
    deps.getCurrentJid = () => 'another@example.org/desktop'
    await expect(chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).rejects.toThrow()
    expect(resend).not.toHaveBeenCalled()
  })

  it('does not retry a second unarchived write after the confirmed gap', async () => {
    const { chat, resend } = setup([['a', 'b']])
    chat.handle(request())
    chat.handle(carbon('received', receipt()))
    chat.handle(request('d'))
    await expect(chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).rejects.toThrow()
    expect(resend).not.toHaveBeenCalled()
  })

  it('blocks recovery on a missing anchor, a stale gap or a second hole', async () => {
    for (const [id, rows] of [
      ['a', ['b']], ['other', ['a', 'b']], ['c', ['a']],
      ['c', ['a', 'b', 'c']], ['b', ['a', 'd']], ['c', ['a', 'b', 'd', 'd']],
    ] as const) {
      const { chat, resend } = setup([[...rows]])
      chat.handle(request(id))
      chat.handle(carbon('received', receipt(id)))
      await expect(chat.reconcileEncryptedBurst(peer, burst, { recoverArchiveGap: true })).rejects.toThrow()
      expect(resend).not.toHaveBeenCalled()
    }
  })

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
it('restores sealed composer rows after a crash and offers retry only for missing sends', async () => {
  const storage = new InMemoryStorageBackend()
  const first = setup([])
  first.deps.getOmemoOutboxStorage = () => storage
  for (const { id, body } of burst) {
    await first.mam.pendingTexts.stage(peer, id, body, { protocolId: 'omemo:2', trust: 'verified' })
  }
  const { mam, deps, resend } = setup([['a', 'b']])
  deps.getOmemoOutboxStorage = () => storage
  deps.stores = { chat: { getConversationMessages: () => [] } } as unknown as ModuleDependencies['stores']
  await mam.confirmArchivedSends(peer)
  const restored = vi.mocked(deps.emitSDK).mock.calls.filter(([event]) => event === 'chat:message')
  expect(restored).toMatchObject(burst.map(({ id, body }, i) => ['chat:message', {
    isLiveArrival: false, message: { id, body, originId: id, isOutgoing: true,
      ...(i < 2 ? { stanzaId: String(i) } : { deliveryError: { condition: 'unconfirmed-delivery' } }),
    },
  }]))
  expect(resend).not.toHaveBeenCalled()
  expect(await storage.list('')).toHaveLength(2)
})
it('recognizes a persisted receipt on cold start without fabricating an archive ID', async () => {
  const storage = new InMemoryStorageBackend()
  function desktop() {
    const client = setup([[]])
    client.deps.getOmemoOutboxStorage = client.deps.getBurstStorage = () => storage
    client.deps.stores = { chat: { getConversationMessages: () => [] } } as unknown as ModuleDependencies['stores']
    return client
  }
  const first = desktop()
  await first.mam.pendingTexts.stage(peer, 'sent', 'text', { protocolId: 'omemo:2', trust: 'verified' })
  first.mam.burstReceipts.request(own, peer, 'sent')
  first.chat.handle(xml('message', { from: peer + '/phone', to: own, type: 'chat' },
    xml('received', { xmlns: NS_RECEIPTS, id: 'sent' })))
  await first.chat.flushDeliveryReceipts()
  const next = desktop()
  await next.mam.confirmArchivedSends(peer)
  expect(next.deps.emitSDK).toHaveBeenCalledWith('chat:message', expect.objectContaining({
    message: expect.objectContaining({ id: 'sent', stanzaId: undefined, deliveryError: undefined }),
  }))
  expect(await next.mam.pendingTexts.cold(own, peer)).toEqual([])
})

it('retires accepted composer text from sealed storage on the matching stream acknowledgement', async () => {
  const { deps, mam } = setup([])
  const storage = new InMemoryStorageBackend()
  deps.getOmemoOutboxStorage = () => storage
  let acknowledge: (stanza: Element) => void
  const streamManagement = { on: (_: string, handler: typeof acknowledge) => { acknowledge = handler } }
  deps.getXmpp = () => ({ streamManagement }) as ReturnType<typeof deps.getXmpp>
  await mam.pendingTexts.stage(peer, 'id', 'text', { protocolId: 'omemo:2', trust: 'verified' })
  acknowledge!(xml('message', { to: 'elsewhere@example.org', id: 'id' }))
  expect(await storage.list('')).toHaveLength(1)
  acknowledge!(xml('message', { to: peer, id: 'id' }))
  expect(await storage.list('')).toHaveLength(0)
})
it('preserves the original ordering when a retry crashes before cache restoration', async () => {
  const storage = new InMemoryStorageBackend()
  const reopen = () => {
    const { mam, deps } = setup([])
    deps.getOmemoOutboxStorage = () => storage
    return mam.pendingTexts
  }
  const security = { protocolId: 'omemo:2', trust: 'verified' } as const
  const first = reopen()
  await first.stage(peer, 'first', 'one', security)
  await first.stage(peer, 'second', 'two', security)
  const next = reopen()
  const before = await next.cold(own, peer)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
  try { await next.stage(peer, 'first', 'one', security) } finally { clock.mockRestore() }
  const after = await reopen().cold(own, peer)
  expect(after.map(row => row.message)).toEqual(before.map(row => row.message))
})

describe('desktop outbox fault recovery', () => {
  const security = { protocolId: 'omemo:2', trust: 'verified' } as const
  function desktop(storage: InMemoryStorageBackend, pages: string[][] = []) {
    const client = setup(pages)
    client.deps.getOmemoOutboxStorage = client.deps.getBurstStorage = () => storage
    client.deps.stores = { chat: { getConversationMessages: () => [] } } as unknown as ModuleDependencies['stores']
    const restored = () => vi.mocked(client.deps.emitSDK).mock.calls.flatMap(call =>
      call[0] === 'chat:message' ? [(call[1] as { message: Message }).message] : [])
    return { ...client, restored }
  }

  it('isolates malformed records, preserves their bytes and recovers healthy neighbors in order', async () => {
    const storage = new InMemoryStorageBackend()
    const first = desktop(storage)
    for (const { id, body } of burst) await first.mam.pendingTexts.stage(peer, id, body, security)
    const [, broken, invalid] = await storage.list('')
    const saved = await storage.get(broken)
    const bad = new Uint8Array([0xff])
    await storage.put(broken, bad)
    const row = JSON.parse(new TextDecoder().decode((await storage.get(invalid))!))
    row.timestamp = Number.MAX_SAFE_INTEGER
    await storage.put(invalid, new TextEncoder().encode(JSON.stringify(row)))
    const next = desktop(storage, [['a']])
    await next.mam.confirmArchivedSends(peer)
    expect(next.restored().map(m => [m.id, m.deliveryError?.condition])).toEqual([
      ['a', undefined], ['d', 'unconfirmed-delivery'],
    ])
    expect(await storage.get(broken)).toEqual(bad)
    expect(next.resend).not.toHaveBeenCalled()
    await storage.put(broken, saved!)
    const repaired = desktop(storage, [['a', 'b']])
    await repaired.mam.confirmArchivedSends(peer)
    expect(repaired.restored().map(m => m.id)).toEqual(['b', 'd'])
    expect(repaired.resend).not.toHaveBeenCalled()
  })

  it('reopens after the receipt keychain unlocks without offering an already delivered message', async () => {
    const storage = new InMemoryStorageBackend()
    const first = desktop(storage)
    await first.mam.pendingTexts.stage(peer, 'b', 'two', security)
    first.mam.burstReceipts.request(own, peer, 'b')
    first.chat.handle(xml('message', { from: peer, to: own }, xml('received', { xmlns: NS_RECEIPTS, id: 'b' })))
    await first.chat.flushDeliveryReceipts()
    const next = desktop(storage, [[], []])
    const get = storage.get.bind(storage)
    const locked = vi.spyOn(storage, 'get').mockImplementation(async key => {
      if (key.includes('burst-receipts')) throw new Error('locked')
      return get(key)
    })
    await expect(next.mam.confirmArchivedSends(peer)).rejects.toThrow('locked')
    expect(next.restored()).toHaveLength(0)
    locked.mockRestore()
    await next.mam.confirmArchivedSends(peer)
    expect(next.restored()).toMatchObject([{ id: 'b', deliveryError: undefined }])
    expect(next.resend).not.toHaveBeenCalled()
  })

  it('restores a staged row after switching back and ignores acknowledgements from the old session', async () => {
    const original = getStorageScopeJid()
    const storage = new InMemoryStorageBackend()
    const { mam, deps, restored } = desktop(storage, [[]])
    let acknowledge: (stanza: Element) => void
    const streamManagement = { on: (_: string, handler: typeof acknowledge) => { acknowledge = handler } }
    const xmpp = { streamManagement } as ReturnType<typeof deps.getXmpp>
    deps.getXmpp = () => xmpp
    setStorageScopeJid(own)
    try {
      await mam.pendingTexts.stage(peer, 'a', 'one', security)
      setStorageScopeJid('carol@example.org')
      setStorageScopeJid(own)
      acknowledge!(xml('message', { id: 'a', to: peer }))
      await mam.confirmArchivedSends(peer)
      expect(restored()).toMatchObject([{ id: 'a', deliveryError: { condition: 'unconfirmed-delivery' } }])
      expect(deps.sendStanza).not.toHaveBeenCalled()
    } finally { setStorageScopeJid(original) }
  })

  it('abandons late archive answers when the account store is replaced', async () => {
    const storage = new InMemoryStorageBackend()
    await desktop(storage).mam.pendingTexts.stage(peer, 'a', 'one', security)
    const next = desktop(storage, [['a']])
    const send = next.deps.sendIQ
    const replacement = new InMemoryStorageBackend()
    next.deps.sendIQ = async (...args) => {
      const result = await send(...args)
      next.deps.getOmemoOutboxStorage = () => replacement
      return result
    }
    await next.mam.confirmArchivedSends(peer)
    expect(next.restored()).toHaveLength(0)
    expect(await replacement.list('')).toEqual([])
    expect(await storage.list('')).toHaveLength(1)
    const back = desktop(storage, [['a']])
    await back.mam.confirmArchivedSends(peer)
    expect(back.restored()).toMatchObject([{ id: 'a', stanzaId: '0', deliveryError: undefined }])
    expect(back.resend).not.toHaveBeenCalled()
  })

  it('keeps processing later rows if retiring a confirmed row fails', async () => {
    const storage = new InMemoryStorageBackend()
    const first = desktop(storage)
    for (const { id, body } of burst) await first.mam.pendingTexts.stage(peer, id, body, security)
    vi.spyOn(storage, 'delete').mockRejectedValueOnce(new Error('interrupted replacement'))
    for (let n = 0; n < 2; n++) {
      const next = desktop(storage, [['a', 'b']])
      await next.mam.confirmArchivedSends(peer)
      expect(next.restored().filter(m => m.deliveryError).map(m => m.id)).toEqual(['c', 'd'])
      expect(next.resend).not.toHaveBeenCalled()
    }
    expect(await storage.list('')).toHaveLength(2)
  })
})
