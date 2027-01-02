import { describe, expect, it, vi } from 'vitest'
import { DummyPlaintextPlugin } from './DummyPlaintextPlugin'
import { E2EEManager } from './E2EEManager'
import { InMemoryStorageBackend } from './PluginStorage'
import type { Logger } from './types'

function latch() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { wait, release }
}

class LifecyclePlugin extends DummyPlaintextPlugin {
  constructor(id: string) {
    super()
    Object.assign(this, { descriptor: { ...this.descriptor, id } })
  }
}

function fixture(logger?: Logger) {
  const manager = new E2EEManager({
    logger,
    storage: new InMemoryStorageBackend(),
    account: { jid: 'alice@example.test' },
    xmpp: {
      sendStanza: async () => {},
      queryDisco: async () => ({ features: [], identities: [] }),
      publishPEP: async () => {},
      retractPEP: async () => {},
      deletePEP: async () => {},
      queryPEP: async () => [],
      subscribePEP: () => ({ unsubscribe() {} }),
    },
  })
  const events: string[] = []
  manager.onPluginRegistered(id => { events.push(`registered:${id}`) })
  manager.onPluginUnregistered(id => { events.push(`removed:${id}`) })
  return { manager, events }
}

// P1: the SDK owns ID reservations, cancellation, retry and teardown notifications.
describe('E2EEManager plugin lifecycle', () => {
  it('does not authorize plaintext before an initializing plugin can check trust', async () => {
    const { manager } = fixture()
    const target = { kind: 'direct' as const, peer: 'bob@example.test' }
    const finish = latch()
    const plugin = new LifecyclePlugin('openpgp')
    vi.spyOn(plugin, 'init').mockReturnValue(finish.wait)
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('unknown')
    const registering = manager.register(plugin)
    try {
      await expect(manager.assertPlaintextPermitted(target)).rejects.toMatchObject({ name: 'E2EEEncryptionRequiredError' })
    } finally {
      finish.release()
      await registering
    }
    await expect(manager.assertPlaintextPermitted(target)).resolves.toBeUndefined()
    await manager.shutdown()
  })

  it('reserves an initializing ID while allowing different IDs to initialize', async () => {
    const { manager, events } = fixture()
    const started = latch()
    const finish = latch()
    const first = new LifecyclePlugin('openpgp')
    vi.spyOn(first, 'init').mockImplementation(async () => { started.release(); await finish.wait })
    const duplicate = new LifecyclePlugin('openpgp')
    const duplicateInit = vi.spyOn(duplicate, 'init')

    const registering = manager.register(first)
    await started.wait
    const second = Promise.allSettled([manager.register(duplicate)])
    await manager.register(new LifecyclePlugin('omemo:2'))
    const activeWhilePending = manager.listPlugins().map(plugin => plugin.id)
    finish.release()
    await registering
    expect(await second).toEqual([{ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('already registered') }) }])
    expect(activeWhilePending).toEqual(['omemo:2'])
    expect(duplicateInit).not.toHaveBeenCalled()
    expect(events).toEqual(['registered:omemo:2', 'registered:openpgp'])
  })

  it('cleans up partial initialization and releases a failed ID for retry', async () => {
    const { manager, events } = fixture()
    const plugin = new LifecyclePlugin('openpgp')
    const error = new Error('plugin storage unavailable')
    vi.spyOn(plugin, 'init').mockRejectedValueOnce(error)
    const shutdown = vi.spyOn(plugin, 'shutdown')

    await expect(manager.register(plugin)).rejects.toBe(error)
    expect(shutdown).toHaveBeenCalledOnce()
    expect(events).toEqual([])
    await manager.register(plugin)
    expect(manager.getPlugin('openpgp')).toBe(plugin)
    expect(events).toEqual(['registered:openpgp'])
  })

  it.each(['unregister', 'shutdown'] as const)('cancels pending init on %s and joins overlapping cleanup', async method => {
    const { manager, events } = fixture()
    const started = latch()
    const finish = latch()
    const plugin = new LifecyclePlugin('openpgp')
    vi.spyOn(plugin, 'init').mockImplementation(async () => { started.release(); await finish.wait })
    const cleanupStarted = latch()
    const finishCleanup = latch()
    const shutdown = vi.spyOn(plugin, 'shutdown').mockImplementation(async () => {
      cleanupStarted.release()
      await finishCleanup.wait
    })
    const registering = manager.register(plugin)
    await started.wait

    let removed = false
    const remove = (method === 'shutdown' ? manager.shutdown() : manager.unregister('openpgp')).then(() => { removed = true })
    const overlapping = manager.unregister('openpgp')
    const registration = expect(registering).rejects.toThrow('registration cancelled')
    const other = new LifecyclePlugin('omemo:2')
    if (method === 'shutdown') {
      const attempted = await Promise.allSettled([manager.register(other)])
      expect(attempted[0].status).toBe('rejected')
    } else {
      await manager.register(other)
    }
    expect(shutdown).not.toHaveBeenCalled()
    expect(removed).toBe(false)
    finish.release()
    await cleanupStarted.wait
    expect(removed).toBe(false)
    finishCleanup.release()
    await Promise.all([registration, remove, overlapping])
    expect(shutdown).toHaveBeenCalledOnce()
    expect(manager.getPlugin('openpgp')).toBeNull()
    const expected = method === 'shutdown' ? [] : ['registered:omemo:2']
    expect(events).toEqual(expected)
    const replacement = new LifecyclePlugin('openpgp')
    const retried = await Promise.allSettled([manager.register(replacement)])
    expect(retried[0].status).toBe('fulfilled')
    expect(manager.getPlugin('openpgp')).toBe(replacement)
    expect(events).toEqual([...expected, 'registered:openpgp'])
  })

  it('replays peer-key changes queued during drain on the next registration', async () => {
    const { manager } = fixture()
    const original = new LifecyclePlugin('openpgp')
    const started = latch()
    const finish = latch()
    vi.spyOn(original, 'shutdown').mockImplementation(async () => { started.release(); await finish.wait })
    await manager.register(original)

    const drain = manager.shutdown()
    await started.wait
    manager.notifyPeerKeysChanged('bob@example.test', 'openpgp')
    finish.release()
    await drain

    const peers: string[] = []
    const replacement = Object.assign(new LifecyclePlugin('openpgp'), { onPeerKeysChanged: (peer: string) => peers.push(peer) })
    await manager.register(replacement)
    expect(peers).toEqual(['bob@example.test'])
  })

  it('replays queued peer-key changes before announcing registration', async () => {
    const { manager } = fixture()
    const plugin = Object.assign(new LifecyclePlugin('openpgp'), { onPeerKeysChanged: vi.fn() })
    const observed: string[] = []
    manager.onPluginRegistered(() => { observed.push(...plugin.onPeerKeysChanged.mock.calls.flat()) })
    manager.notifyPeerKeysChanged('bob@example.test', 'openpgp')
    await manager.register(plugin)
    expect(observed).toEqual(['bob@example.test'])
  })

  it('reports lifecycle failures without logging raw exception detail', async () => {
    const warn = vi.fn()
    const { manager } = fixture({ debug() {}, info() {}, warn, error() {} })
    const failure = new Error('plugin account storage unavailable')
    const plugin = new LifecyclePlugin('openpgp')
    vi.spyOn(plugin, 'init').mockRejectedValueOnce(failure)
    vi.spyOn(plugin, 'shutdown').mockRejectedValueOnce(failure)
    const badListener = () => { throw failure }
    manager.onPluginRegistered(badListener)
    manager.onPluginUnregistered(badListener)
    await expect(manager.register(plugin)).rejects.toBe(failure)
    await manager.register(plugin)
    await manager.unregister('openpgp')
    expect(warn.mock.calls).toEqual([
      ['E2EE plugin openpgp cleanup after initialization failed'],
      ['E2EE plugin openpgp registered listener threw'],
      ['E2EE plugin openpgp unregistered listener threw'],
    ])
  })

  it('holds a removed ID until teardown settles', async () => {
    const { manager, events } = fixture()
    const plugin = new LifecyclePlugin('openpgp')
    const finish = latch()
    const shutdown = vi.spyOn(plugin, 'shutdown').mockImplementation(() => finish.wait)
    await manager.register(plugin)
    const remove = manager.unregister('openpgp')
    const overlapping = manager.unregister('openpgp')
    const replacement = new LifecyclePlugin('openpgp')
    const rejected = expect(manager.register(replacement)).rejects.toThrow('already registered')
    expect(manager.getPlugin('openpgp')).toBeNull()
    finish.release()
    await Promise.all([remove, overlapping, rejected])
    await manager.register(replacement)
    expect(shutdown).toHaveBeenCalledOnce()
    expect(events).toEqual(['registered:openpgp', 'removed:openpgp', 'registered:openpgp'])
  })

  it('drains every plugin and notifies removal when one teardown fails', async () => {
    const { manager, events } = fixture()
    const pgp = new LifecyclePlugin('openpgp')
    const omemo = new LifecyclePlugin('omemo:2')
    const error = new Error('plugin storage flush failed')
    const pgpShutdown = vi.spyOn(pgp, 'shutdown').mockRejectedValue(error)
    const omemoStarted = latch()
    const finishOmemo = latch()
    const omemoShutdown = vi.spyOn(omemo, 'shutdown').mockImplementation(async () => {
      omemoStarted.release()
      await finishOmemo.wait
    })
    await manager.register(pgp)
    await manager.register(omemo)

    const closing = manager.shutdown()
    let completed = false
    const resultPromise = Promise.allSettled([closing, manager.shutdown()]).then(result => {
      completed = true
      return result
    })
    const firstRemoval = manager.unregister('openpgp')
    await omemoStarted.wait
    await expect(firstRemoval).rejects.toBe(error)
    // Drain queued promise reactions while the second hook remains held.
    await new Promise<void>(resolve => setImmediate(resolve))
    const settledBeforeLastCleanup = completed
    const activeDuringCleanup = manager.listPlugins()
    finishOmemo.release()
    const result = await resultPromise
    expect(settledBeforeLastCleanup).toBe(false)
    expect(activeDuringCleanup).toEqual([])
    expect(manager.listPlugins()).toEqual([])
    expect(pgpShutdown).toHaveBeenCalledOnce()
    expect(omemoShutdown).toHaveBeenCalledOnce()
    expect(events.slice(2).sort()).toEqual(['removed:omemo:2', 'removed:openpgp'])
    expect(result).toEqual(Array(2).fill({ status: 'rejected', reason: expect.objectContaining({ errors: [error] }) }))
  })
})
