import { describe, expect, it, vi } from 'vitest'
import { DummyPlaintextPlugin } from './DummyPlaintextPlugin'
import { E2EEManager } from './E2EEManager'
import { InMemoryStorageBackend } from './PluginStorage'

function latch() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { wait, release }
}

class LifecyclePlugin extends DummyPlaintextPlugin {
  constructor(id: string) {
    super()
    this.descriptor = { ...this.descriptor, id }
  }
}

function fixture() {
  const manager = new E2EEManager({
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
    const shutdown = vi.spyOn(plugin, 'shutdown')
    const registering = manager.register(plugin)
    await started.wait

    const remove = method === 'shutdown' ? manager.shutdown() : manager.unregister('openpgp')
    const overlapping = manager.unregister('openpgp')
    const registration = expect(registering).rejects.toThrow('registration cancelled')
    expect(shutdown).not.toHaveBeenCalled()
    finish.release()
    await Promise.all([registration, remove, overlapping])
    expect(shutdown).toHaveBeenCalledOnce()
    expect(manager.getPlugin('openpgp')).toBeNull()
    expect(events).toEqual([])
    if (method === 'shutdown') {
      await expect(manager.register(new LifecyclePlugin('omemo:2'))).rejects.toThrow('shut down')
    } else {
      await manager.register(new LifecyclePlugin('openpgp'))
      expect(events).toEqual(['registered:openpgp'])
    }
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
    const omemoShutdown = vi.spyOn(omemo, 'shutdown')
    await manager.register(pgp)
    await manager.register(omemo)

    const result = await Promise.allSettled([manager.shutdown(), manager.shutdown()])
    expect(manager.listPlugins()).toEqual([])
    expect(pgpShutdown).toHaveBeenCalledOnce()
    expect(omemoShutdown).toHaveBeenCalledOnce()
    expect(events.slice(2).sort()).toEqual(['removed:omemo:2', 'removed:openpgp'])
    expect(result).toEqual(Array(2).fill({ status: 'rejected', reason: expect.objectContaining({ errors: [error] }) }))
  })
})
