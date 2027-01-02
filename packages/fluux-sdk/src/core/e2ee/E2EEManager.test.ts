import { describe, it, expect, vi } from 'vitest'
import { E2EEManager, E2EEEncryptionRequiredError } from './E2EEManager'
import { E2EEPluginError } from './errors'
import { DummyPlaintextPlugin } from './DummyPlaintextPlugin'
import { InMemoryStorageBackend } from './PluginStorage'
import type {
  AttachmentPeerProbe,
  BareJID,
  ConversationHandle,
  ConversationTarget,
  E2EEPlugin,
  E2EEProtocolDescriptor,
  EncryptedPayload,
  Logger,
  PeerSupport,
  PluginContext,
  TrustState,
  VerificationFlow,
  XMLElementData,
  XMPPPrimitives,
} from './types'

function makeXmpp(): XMPPPrimitives {
  return {
    sendStanza: async () => {},
    queryDisco: async () => ({ features: [], identities: [] }),
    publishPEP: async () => {},
    retractPEP: async () => {},
    deletePEP: async () => {},
    queryPEP: async () => [],
    subscribePEP: () => ({ unsubscribe: () => {} }),
  }
}

function makeManager(): E2EEManager {
  return new E2EEManager({
    storage: new InMemoryStorageBackend(),
    xmpp: makeXmpp(),
    account: { jid: 'me@example.com' },
  })
}

interface LogCall {
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
  args: unknown[]
}
function makeSpyLogger(): { logger: Logger; calls: LogCall[] } {
  const calls: LogCall[] = []
  const rec =
    (level: LogCall['level']) =>
    (message: string, ...args: unknown[]) =>
      calls.push({ level, message, args })
  return {
    logger: { debug: rec('debug'), info: rec('info'), warn: rec('warn'), error: rec('error') },
    calls,
  }
}
function makeManagerWithLogger(logger: Logger): E2EEManager {
  return new E2EEManager({
    storage: new InMemoryStorageBackend(),
    xmpp: makeXmpp(),
    account: { jid: 'me@example.com' },
    logger,
  })
}

/** Minimal configurable plugin for selection / dispatch tests. */
class FakePlugin implements E2EEPlugin {
  readonly descriptor: E2EEProtocolDescriptor
  private readonly xmlns: string
  public probed: BareJID[] = []
  public closedHandles = 0
  public support: (peer: BareJID) => PeerSupport
  public encryptImpl: ((plaintext: Uint8Array) => EncryptedPayload) | null = null
  public decryptThrows = false

  constructor(
    descriptor: E2EEProtocolDescriptor,
    xmlns: string,
    opts: { support?: (peer: BareJID) => PeerSupport } = {},
  ) {
    this.descriptor = descriptor
    this.xmlns = xmlns
    this.support = opts.support ?? (() => ({ supported: true, ttl: 60 }))
  }

  async init(_ctx: PluginContext): Promise<void> {}
  async shutdown(): Promise<void> {}
  async ensureIdentity() {
    return { fingerprint: `fake-${this.descriptor.id}` }
  }

  async probePeer(peer: BareJID): Promise<PeerSupport> {
    this.probed.push(peer)
    return this.support(peer)
  }

  async openConversation(target: ConversationTarget): Promise<ConversationHandle> {
    return { protocolId: this.descriptor.id, state: { target } }
  }

  async closeConversation(_handle: ConversationHandle): Promise<void> {
    this.closedHandles++
  }

  async encrypt(_h: ConversationHandle, plaintext: Uint8Array): Promise<EncryptedPayload> {
    if (this.encryptImpl) return this.encryptImpl(plaintext)
    return {
      protocolId: this.descriptor.id,
      stanzaElement: { name: 'fake', attrs: { xmlns: this.xmlns }, children: [] },
    }
  }

  async decrypt(_h: ConversationHandle, payload: EncryptedPayload) {
    if (this.decryptThrows) throw new Error('boom')
    return {
      plaintext: new Uint8Array([0x42]),
      senderDevice: { jid: 'sender@example.com', deviceId: 'd1' },
      securityContext: { protocolId: payload.protocolId, trust: 'tofu' as const },
    }
  }

  getVerificationMethods() {
    return []
  }
  async startVerification(): Promise<VerificationFlow> {
    throw new Error('unused')
  }
  async getPeerTrust(): Promise<TrustState> {
    return 'unknown'
  }
  async getDeviceTrust(): Promise<TrustState> {
    return 'unknown'
  }

  tryClaimInbound(stanzaChild: XMLElementData): EncryptedPayload | null {
    if (stanzaChild.attrs?.xmlns !== this.xmlns) return null
    return { protocolId: this.descriptor.id, stanzaElement: stanzaChild }
  }
}

const strongDescriptor: E2EEProtocolDescriptor = {
  id: 'omemo:2',
  displayName: 'OMEMO 2',
  securityLevel: 80,
  features: {
    forwardSecrecy: true,
    postCompromiseSecurity: true,
    multiDevice: true,
    groupChat: true,
    asynchronous: true,
    deniability: true,
  },
}

const weakDescriptor: E2EEProtocolDescriptor = {
  id: 'openpgp',
  displayName: 'OpenPGP',
  securityLevel: 30,
  features: {
    forwardSecrecy: false,
    postCompromiseSecurity: false,
    multiDevice: true,
    groupChat: false,
    asynchronous: true,
    deniability: false,
  },
}

/**
 * Minimal plugin whose `init()` stashes the received {@link PluginContext}
 * on the instance so a test can reach `plugin.ctx.storage`. Distinct from
 * {@link FakePlugin} (used for selection/dispatch tests) which needs a full
 * descriptor + xmlns per call site — this is only for storage-routing tests
 * that don't care about encrypt/decrypt behavior.
 */
function fakePlugin(id: string): E2EEPlugin & { ctx: PluginContext } {
  const descriptor: E2EEProtocolDescriptor = {
    id,
    displayName: id,
    securityLevel: 10,
    features: {
      forwardSecrecy: false,
      postCompromiseSecurity: false,
      multiDevice: false,
      groupChat: false,
      asynchronous: false,
      deniability: false,
    },
  }
  const plugin = new FakePlugin(descriptor, `urn:test:${id}`) as unknown as E2EEPlugin & {
    ctx: PluginContext
  }
  plugin.init = async (ctx: PluginContext) => {
    plugin.ctx = ctx
  }
  return plugin
}

describe('E2EEManager — diagnostic logger', () => {
  it('exposes the injected logger via getDiagnosticLogger()', () => {
    const { logger } = makeSpyLogger()
    const manager = makeManagerWithLogger(logger)
    expect(manager.getDiagnosticLogger()).toBe(logger)
  })
})

describe('E2EEManager — no mutual support logging', () => {
  it('warns (domain-only) when no plugin is mutually available', async () => {
    const { logger, calls } = makeSpyLogger()
    const manager = makeManagerWithLogger(logger)
    const plugin = new FakePlugin(weakDescriptor, 'urn:x:openpgp', {
      support: () => ({ supported: false, ttl: 60 }),
    })
    await manager.register(plugin)
    const result = await manager.selectStrategy({ kind: 'direct', peer: 'bob@chat.example.com' })
    expect(result).toBeNull()
    const warn = calls.find((c) => c.level === 'warn' && c.message.includes('no mutual E2EE support'))
    expect(warn).toBeDefined()
    expect(warn!.message).toContain('chat.example.com')
    expect(warn!.message).not.toContain('bob@')
  })
})

describe('E2EEManager — peer key change + probe redaction', () => {
  it('logs peer key change with domain only', async () => {
    const { logger, calls } = makeSpyLogger()
    const manager = makeManagerWithLogger(logger)
    manager.notifyPeerKeysChanged('alice@im.example.org', 'openpgp')
    const info = calls.find((c) => c.message.includes('peer key change'))
    expect(info).toBeDefined()
    expect(info!.message).toContain('im.example.org')
    expect(info!.message).not.toContain('alice@')
    expect(info!.message).toContain('openpgp')
  })

  it('redacts the peer in the capability-probe-failed warning', async () => {
    const { logger, calls } = makeSpyLogger()
    const manager = makeManagerWithLogger(logger)
    const plugin = new FakePlugin(weakDescriptor, 'urn:x:openpgp')
    plugin.probePeer = async () => {
      throw new Error('network down')
    }
    await manager.register(plugin)
    await manager.selectStrategy({ kind: 'direct', peer: 'carol@secret.example.net' })
    const warn = calls.find((c) => c.message.includes('Capability probe failed'))
    expect(warn).toBeDefined()
    expect(warn!.message).toContain('secret.example.net')
    expect(warn!.message).not.toContain('carol@')
  })
})

describe('E2EEManager — encrypt failure logging', () => {
  it('logs (domain-only, with code) and rethrows when encrypt fails', async () => {
    const { logger, calls } = makeSpyLogger()
    const manager = makeManagerWithLogger(logger)
    const plugin = new FakePlugin(weakDescriptor, 'urn:x:openpgp')
    plugin.encryptImpl = () => {
      throw new Error('boom')
    }
    await manager.register(plugin)
    await expect(
      manager.encryptOutbound({ kind: 'direct', peer: 'dave@vault.example.com' }, new Uint8Array([1])),
    ).rejects.toThrow('boom')
    const warn = calls.find((c) => c.level === 'warn' && c.message.includes('encrypt failed'))
    expect(warn).toBeDefined()
    expect(warn!.message).toContain('vault.example.com')
    expect(warn!.message).not.toContain('dave@')
    expect(warn!.message).toContain('openpgp')
  })
})

describe('E2EEManager — registration', () => {
  it('registers and lists plugins sorted by securityLevel desc', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    await mgr.register(new FakePlugin(strongDescriptor, 'urn:test:strong'))

    const descriptors = mgr.listPlugins()
    expect(descriptors.map((d) => d.id)).toEqual(['omemo:2', 'openpgp'])
  })

  it('calls plugin.init with a namespaced storage', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const initSpy = vi.spyOn(plugin, 'init')
    await mgr.register(plugin)

    expect(initSpy).toHaveBeenCalledTimes(1)
    const ctx = initSpy.mock.calls[0][0]
    expect(ctx.account.jid).toBe('me@example.com')
    expect(typeof ctx.storage.get).toBe('function')
  })

  it('rejects duplicate plugin ids', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    await expect(
      mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak-2')),
    ).rejects.toThrow(/already registered/)
  })

  it('getAccountJid returns the bound JID so the host can detect identity changes', async () => {
    // After refactoring to construct-on-login, the host uses this to decide
    // whether to reuse an existing manager on reconnect (same JID) or rebuild
    // for a different identity (different JID).
    const mgr = new E2EEManager({
      storage: new InMemoryStorageBackend(),
      xmpp: makeXmpp(),
      account: { jid: 'alice@example.com' },
    })

    expect(mgr.getAccountJid()).toBe('alice@example.com')

    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const initSpy = vi.spyOn(plugin, 'init')
    await mgr.register(plugin)

    const ctx = initSpy.mock.calls[0][0]
    expect(ctx.account.jid).toBe('alice@example.com')
  })

  it('unregister calls shutdown and removes the plugin', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const shutdown = vi.spyOn(plugin, 'shutdown')
    await mgr.register(plugin)
    await mgr.unregister(weakDescriptor.id)
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(mgr.getPlugin(weakDescriptor.id)).toBeNull()
  })
})

describe('E2EEManager — disco features', () => {
  const oxIm = 'urn:xmpp:openpgp:im:0'

  it('advertises the features of registered plugins only', async () => {
    const mgr = makeManager()
    expect(mgr.getDiscoFeatures()).toEqual([])

    await mgr.register(new FakePlugin({ ...weakDescriptor, discoFeatures: [oxIm] }, 'urn:test:weak'))
    await mgr.register(new FakePlugin({ ...strongDescriptor, discoFeatures: [oxIm] }, 'urn:test:strong'))
    expect(mgr.getDiscoFeatures()).toEqual([oxIm])

    await mgr.unregister(weakDescriptor.id)
    await mgr.unregister(strongDescriptor.id)
    expect(mgr.getDiscoFeatures()).toEqual([])
  })

  it('notifies registration and unregistration so the host can refresh its caps', async () => {
    const mgr = makeManager()
    const changes: string[] = []
    mgr.onPluginRegistered((id) => changes.push(`+${id}`))
    mgr.onPluginUnregistered((id) => changes.push(`-${id}`))

    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    await mgr.unregister(weakDescriptor.id)
    await mgr.unregister(weakDescriptor.id)

    expect(changes).toEqual([`+${weakDescriptor.id}`, `-${weakDescriptor.id}`])
  })
})

describe('E2EEManager — key-unlocked channel', () => {
  it('routes ctx.notifyKeyUnlocked() to the onKeyUnlocked callback', async () => {
    const mgr = makeManager()
    const onUnlocked = vi.fn()
    mgr.onKeyUnlocked(onUnlocked)

    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const initSpy = vi.spyOn(plugin, 'init')
    await mgr.register(plugin)

    const ctx = initSpy.mock.calls[0][0]
    // The host wires the channel; the plugin fires it on a user-driven
    // key-availability change (restore / import / unlock / replace).
    expect(onUnlocked).not.toHaveBeenCalled()
    ctx.notifyKeyUnlocked?.()
    expect(onUnlocked).toHaveBeenCalledTimes(1)
  })

  it('does not throw when no onKeyUnlocked callback is registered', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const initSpy = vi.spyOn(plugin, 'init')
    await mgr.register(plugin)

    const ctx = initSpy.mock.calls[0][0]
    expect(() => ctx.notifyKeyUnlocked?.()).not.toThrow()
  })
})

describe('E2EEManager — strategy selection', () => {
  it('picks highest securityLevel among mutually-supported plugins', async () => {
    const mgr = makeManager()
    const strong = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const weak = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(strong)
    await mgr.register(weak)

    const selected = await mgr.selectStrategy({ kind: 'direct', peer: 'bob@example.com' })
    expect(selected?.descriptor.id).toBe('omemo:2')
  })

  it('falls back to a lower-ranked plugin when the strong one is unsupported by the peer', async () => {
    const mgr = makeManager()
    const strong = new FakePlugin(strongDescriptor, 'urn:test:strong', {
      support: () => ({ supported: false, ttl: 60 }),
    })
    const weak = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(strong)
    await mgr.register(weak)

    const selected = await mgr.selectStrategy({ kind: 'direct', peer: 'bob@example.com' })
    expect(selected?.descriptor.id).toBe('openpgp')
  })

  it('returns null when no plugin supports the peer (no plaintext fallback)', async () => {
    const mgr = makeManager()
    const weak = new FakePlugin(weakDescriptor, 'urn:test:weak', {
      support: () => ({ supported: false, ttl: 60 }),
    })
    await mgr.register(weak)

    const selected = await mgr.selectStrategy({ kind: 'direct', peer: 'bob@example.com' })
    expect(selected).toBeNull()
  })

  it('honors per-conversation pin even if stronger plugins are available', async () => {
    const mgr = makeManager()
    const strong = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const weak = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(strong)
    await mgr.register(weak)

    const target = { kind: 'direct' as const, peer: 'bob@example.com' }
    mgr.setPinnedStrategy(target, 'openpgp')

    const selected = await mgr.selectStrategy(target)
    expect(selected?.descriptor.id).toBe('openpgp')
  })

  it('excludes non-groupChat plugins from MUC selection', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak')) // groupChat=false
    await mgr.register(new FakePlugin(strongDescriptor, 'urn:test:strong')) // groupChat=true

    const selected = await mgr.selectStrategy({
      kind: 'muc',
      room: 'room@muc.example.com',
      participants: ['alice@example.com', 'bob@example.com'],
    })
    expect(selected?.descriptor.id).toBe('omemo:2')
  })

  it('caches probe results across repeated selections', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    await mgr.register(plugin)

    await mgr.selectStrategy({ kind: 'direct', peer: 'bob@example.com' })
    await mgr.selectStrategy({ kind: 'direct', peer: 'bob@example.com' })

    expect(plugin.probed).toEqual(['bob@example.com']) // only once
  })

  it.each([true, false])('roadmap session 02: advisory discovery does not cache support=%s for an older plugin', async (initialSupport) => {
    const mgr = makeManager()
    const target = { kind: 'direct', peer: 'robin@example.com' } as const
    let supported = initialSupport
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak', {
      support: () => ({ supported, ttl: 60 }),
    })
    await mgr.register(plugin)
    try {
      expect(await mgr.checkAttachmentEligibility(target)).toEqual(initialSupport
        ? { status: 'unresolved' } : { status: 'not-encrypted', reason: 'no-strategy' })
      supported = !initialSupport
      expect(await mgr.selectStrategy(target)).toBe(initialSupport ? null : plugin)
    } finally {
      await mgr.shutdown()
    }
  })

  describe('P3 — capability ownership across registrations', () => {
    const target = { kind: 'direct', peer: 'robin@example.com' } as const
    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((settle) => { resolve = settle })
      return { promise, resolve }
    }

    it.each([false, true])('replaces cached support=%s without evicting another protocol', async (initialSupport) => {
      const mgr = makeManager()
      const original = new FakePlugin(weakDescriptor, 'urn:test:openpgp', {
        support: () => ({ supported: initialSupport, ttl: 60 }),
      })
      const replacement = new FakePlugin(weakDescriptor, 'urn:test:openpgp', {
        support: () => ({ supported: !initialSupport, ttl: 60 }),
      })
      const other = new FakePlugin(strongDescriptor, 'urn:test:other', {
        support: () => ({ supported: false, ttl: 60 }),
      })
      await Promise.all([mgr.register(original), mgr.register(other)])
      expect(await mgr.selectStrategy(target)).toBe(initialSupport ? original : null)

      await mgr.unregister(weakDescriptor.id)
      await mgr.register(replacement)

      expect(await mgr.getConversationSecurity(target)).toMatchObject(initialSupport
        ? { kind: 'unsupported' }
        : { kind: 'encrypted', protocolId: weakDescriptor.id })
      const outbound = await mgr.encryptOutbound(target, new TextEncoder().encode('See you tomorrow'))
      expect(outbound?.plugin ?? null).toBe(initialSupport ? null : replacement)
      expect(replacement.probed).toEqual([target.peer])
      expect(other.probed).toEqual([target.peer])
    })

    it.each([false, true])('ignores a retired probe after replacement (same instance: %s)', async (reuseInstance) => {
      const mgr = makeManager()
      const original = new FakePlugin(weakDescriptor, 'urn:test:openpgp')
      const replacement = reuseInstance ? original : new FakePlugin(weakDescriptor, 'urn:test:openpgp')
      let started!: () => void
      const probeStarted = new Promise<void>((resolve) => { started = resolve })
      let answerStale!: (support: PeerSupport) => void
      vi.spyOn(original, 'probePeer').mockImplementationOnce(() => {
        const answer = new Promise<PeerSupport>((resolve) => { answerStale = resolve })
        started()
        return answer
      })
      await mgr.register(original)
      const firstSelection = mgr.selectStrategy(target)
      await probeStarted

      await mgr.unregister(weakDescriptor.id)
      await mgr.register(replacement)
      expect(await mgr.selectStrategy(target)).toBe(replacement)
      answerStale({ supported: false, ttl: 60 })
      expect(await firstSelection).toBe(replacement)
      expect(await mgr.selectStrategy(target)).toBe(replacement)
      expect(replacement.probed).toEqual([target.peer])
    })

    it.each(['strategy', 'status', 'outbound'] as const)('reselects the current registration for an in-flight %s', async (operation) => {
      const mgr = makeManager()
      const original = new FakePlugin(weakDescriptor, 'urn:test:openpgp')
      const replacement = new FakePlugin(weakDescriptor, 'urn:test:openpgp')
      const policyStarted = deferred<void>()
      const oldPreference = deferred<string>()
      const policy = vi.fn(async () => weakDescriptor.id).mockImplementationOnce(() => {
        policyStarted.resolve()
        return oldPreference.promise
      })
      mgr.setStrategyPinPolicy(policy)
      await mgr.register(original)
      const result = operation === 'strategy' ? mgr.selectStrategy(target)
        : operation === 'status' ? mgr.getConversationSecurity(target)
        : mgr.encryptOutbound(target, new TextEncoder().encode('See you tomorrow'))
      await policyStarted.promise
      await mgr.unregister(weakDescriptor.id)
      await mgr.register(replacement)
      oldPreference.resolve(weakDescriptor.id)

      const resolved = await result
      if (operation === 'status') expect(resolved).toMatchObject({ kind: 'encrypted', protocolId: weakDescriptor.id })
      else if (operation === 'outbound') expect(resolved).toMatchObject({ plugin: replacement })
      else expect(resolved).toBe(replacement)
      expect(policy).toHaveBeenLastCalledWith(target, [replacement], expect.any(Function))
      expect(replacement.probed).toEqual([target.peer])
    })

    it.each(['strategy', 'status', 'outbound'] as const)('reports temporary unavailability for %s after one registration retry', async (operation) => {
      const mgr = makeManager()
      const plugin = new FakePlugin(weakDescriptor, 'urn:test:openpgp')
      const openConversation = vi.spyOn(plugin, 'openConversation')
      await mgr.register(plugin)
      const policy = vi.fn(async () => weakDescriptor.id)
      const changeRegistrations = async () => {
        const temporary = new FakePlugin(strongDescriptor, 'urn:test:auxiliary')
        await mgr.register(temporary)
        await mgr.unregister(strongDescriptor.id)
        return weakDescriptor.id
      }
      policy.mockImplementationOnce(changeRegistrations).mockImplementationOnce(changeRegistrations)
      mgr.setStrategyPinPolicy(policy)

      const result = operation === 'strategy' ? mgr.selectStrategy(target)
        : operation === 'status' ? mgr.getConversationSecurity(target)
        : mgr.encryptOutbound(target, new TextEncoder().encode('See you tomorrow'))
      await expect(result).rejects.toMatchObject({ kind: 'transient', code: 'strategy-unavailable' })
      expect(policy).toHaveBeenCalledTimes(2)
      expect(openConversation).not.toHaveBeenCalled()
      expect(await mgr.selectStrategy(target)).toBe(plugin)
    })

    it.each(['snapshot', 'fallback'] as const)('reports unresolved when an automatic attachment %s retires', async (probe) => {
      const mgr = makeManager()
      const plugin: E2EEPlugin = new FakePlugin(weakDescriptor, 'urn:test:openpgp')
      const started = deferred<void>()
      const answer = deferred<AttachmentPeerProbe>()
      if (probe === 'snapshot') {
        plugin.probeAttachmentPeer = () => { started.resolve(); return answer.promise }
      } else {
        plugin.probePeer = async () => {
          started.resolve()
          return { supported: (await answer.promise).supported, ttl: 60 }
        }
      }
      await mgr.register(plugin)
      const advisory = mgr.checkAttachmentEligibility(target)
      await started.promise
      await mgr.unregister(weakDescriptor.id)
      answer.resolve({ supported: false, incomplete: true, check: async () => ({ status: 'unresolved' }) })
      expect(await advisory).toEqual({ status: 'unresolved' })
    })

    it('does not return a pinned attachment result from an earlier registration of the same object', async () => {
      const mgr = makeManager()
      const plugin: E2EEPlugin = new FakePlugin(weakDescriptor, 'urn:test:openpgp')
      const started = deferred<void>()
      const answer = deferred<AttachmentPeerProbe>()
      plugin.probeAttachmentPeer = () => { started.resolve(); return answer.promise }
      await mgr.register(plugin)
      mgr.setPinnedStrategy(target, weakDescriptor.id)
      const advisory = mgr.checkAttachmentEligibility(target)
      await started.promise
      await mgr.unregister(weakDescriptor.id)
      await mgr.register(plugin)
      const oldCheck = vi.fn(async () => ({ status: 'supported' as const }))
      answer.resolve({ supported: true, check: oldCheck })
      expect(await advisory).toEqual({ status: 'unresolved' })
      expect(oldCheck).not.toHaveBeenCalled()
    })

    it('re-probes at the configured TTL boundary with getter-backed options', async () => {
      let now = 1_000_000
      const ttl = 60
      class CacheSettings {
        get now() { return () => now }
        get maxTtlSeconds() { return ttl }
      }
      const mgr = new E2EEManager({
        storage: new InMemoryStorageBackend(), xmpp: makeXmpp(), account: { jid: 'me@example.com' },
        capabilityCache: new CacheSettings(),
      })
      let supported = true
      const plugin = new FakePlugin(weakDescriptor, 'urn:test:openpgp', {
        support: () => ({ supported, ttl: ttl * 2 }),
      })
      await mgr.register(plugin)
      expect(await mgr.selectStrategy(target)).toBe(plugin)
      supported = false
      now += ttl * 1000 - 1
      expect(await mgr.selectStrategy(target)).toBe(plugin)
      now += 1
      expect(await mgr.selectStrategy(target)).toBeNull()
    })
  })

  it('re-probes after invalidateCapability', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    await mgr.register(plugin)

    await mgr.selectStrategy({ kind: 'direct', peer: 'bob@example.com' })
    mgr.invalidateCapability('bob@example.com')
    await mgr.selectStrategy({ kind: 'direct', peer: 'bob@example.com' })

    expect(plugin.probed.length).toBe(2)
  })

  it('P3: a PEP notification invalidates only the addressed peer and protocol and calls its hook', async () => {
    const mgr = makeManager()
    const plugin: E2EEPlugin & FakePlugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const other = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const onChanged = vi.fn()
    plugin.onPeerKeysChanged = onChanged
    await Promise.all([mgr.register(plugin), mgr.register(other)])
    const bob = { kind: 'direct', peer: 'bob@example.com' } as const
    const carol = { kind: 'direct', peer: 'carol@example.com' } as const

    await mgr.selectStrategy(bob)
    await mgr.selectStrategy(carol)
    mgr.notifyPeerKeysChanged(bob.peer, strongDescriptor.id)
    await mgr.selectStrategy(bob)
    await mgr.selectStrategy(carol)

    expect(plugin.probed).toEqual([bob.peer, carol.peer, bob.peer])
    expect(other.probed).toEqual([bob.peer, carol.peer])
    expect(onChanged).toHaveBeenCalledWith(bob.peer)
  })

  it('notifyPeerKeysChanged with no protocolId notifies every plugin', async () => {
    const mgr = makeManager()
    const a = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const b = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const aHook = vi.fn()
    const bHook = vi.fn()
    ;(a as E2EEPlugin).onPeerKeysChanged = aHook
    ;(b as E2EEPlugin).onPeerKeysChanged = bHook
    await mgr.register(a)
    await mgr.register(b)

    mgr.notifyPeerKeysChanged('bob@example.com')

    expect(aHook).toHaveBeenCalledWith('bob@example.com')
    expect(bHook).toHaveBeenCalledWith('bob@example.com')
  })

  // Race covered: server bursts PEP key-change pushes immediately on stream
  // open, but the openpgp plugin only finishes init after IndexedDB hydration
  // (seconds later). Without queuing, those early pushes are dropped and the
  // plugin's peer-key cache stays empty until something else probes — which
  // is exactly what produced "Sender key not cached" on the first message
  // received after reconnect.
  describe('pending queue for not-yet-registered plugins', () => {
    it('drains queued peers when the plugin registers', async () => {
      const mgr = makeManager()
      const onChanged = vi.fn()
      const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
      ;(plugin as E2EEPlugin).onPeerKeysChanged = onChanged

      mgr.notifyPeerKeysChanged('bob@example.com', weakDescriptor.id)
      mgr.notifyPeerKeysChanged('carol@example.com', weakDescriptor.id)
      expect(onChanged).not.toHaveBeenCalled()

      await mgr.register(plugin)

      expect(onChanged).toHaveBeenCalledTimes(2)
      expect(onChanged).toHaveBeenCalledWith('bob@example.com')
      expect(onChanged).toHaveBeenCalledWith('carol@example.com')
    })

    it('deduplicates repeated notifications for the same peer', async () => {
      const mgr = makeManager()
      const onChanged = vi.fn()
      const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
      ;(plugin as E2EEPlugin).onPeerKeysChanged = onChanged

      // The server sends one PEP push per replyto resource (XEP-0163 PEP+1),
      // so a peer with three online resources triggers three identical
      // notifyPeerKeysChanged calls. The plugin only needs to refetch once.
      mgr.notifyPeerKeysChanged('bob@example.com', weakDescriptor.id)
      mgr.notifyPeerKeysChanged('bob@example.com', weakDescriptor.id)
      mgr.notifyPeerKeysChanged('bob@example.com', weakDescriptor.id)
      await mgr.register(plugin)

      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(onChanged).toHaveBeenCalledWith('bob@example.com')
    })

    it('only drains the queue for the registered plugin id', async () => {
      const mgr = makeManager()
      const strong = new FakePlugin(strongDescriptor, 'urn:test:strong')
      const weak = new FakePlugin(weakDescriptor, 'urn:test:weak')
      const strongHook = vi.fn()
      const weakHook = vi.fn()
      ;(strong as E2EEPlugin).onPeerKeysChanged = strongHook
      ;(weak as E2EEPlugin).onPeerKeysChanged = weakHook

      mgr.notifyPeerKeysChanged('bob@example.com', strongDescriptor.id)
      mgr.notifyPeerKeysChanged('carol@example.com', weakDescriptor.id)

      await mgr.register(weak)
      expect(weakHook).toHaveBeenCalledWith('carol@example.com')
      expect(strongHook).not.toHaveBeenCalled()

      await mgr.register(strong)
      expect(strongHook).toHaveBeenCalledWith('bob@example.com')
    })

    it('does not re-drain on a second register of the same plugin id', async () => {
      const mgr = makeManager()
      const onChanged = vi.fn()
      const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
      ;(plugin as E2EEPlugin).onPeerKeysChanged = onChanged

      mgr.notifyPeerKeysChanged('bob@example.com', weakDescriptor.id)
      await mgr.register(plugin)
      expect(onChanged).toHaveBeenCalledTimes(1)

      await mgr.unregister(weakDescriptor.id)

      const replacement = new FakePlugin(weakDescriptor, 'urn:test:weak-2')
      const replacementHook = vi.fn()
      ;(replacement as E2EEPlugin).onPeerKeysChanged = replacementHook
      await mgr.register(replacement)

      // The queue was drained on the first register; the replacement plugin
      // starts with a clean slate and does NOT replay the old notification.
      expect(replacementHook).not.toHaveBeenCalled()
    })

    it('does not queue when no protocolId is given (broadcast path)', async () => {
      const mgr = makeManager()
      // Broadcast before any plugin is registered: nothing to fan out to
      // and nothing to queue (we don't speculate which future plugin ids
      // a "retract all" applies to).
      mgr.notifyPeerKeysChanged('bob@example.com')

      const onChanged = vi.fn()
      const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
      ;(plugin as E2EEPlugin).onPeerKeysChanged = onChanged
      await mgr.register(plugin)

      expect(onChanged).not.toHaveBeenCalled()
    })

    it('post-registration notifications still fire synchronously (no queue interference)', async () => {
      const mgr = makeManager()
      const onChanged = vi.fn()
      const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
      ;(plugin as E2EEPlugin).onPeerKeysChanged = onChanged
      await mgr.register(plugin)

      mgr.notifyPeerKeysChanged('bob@example.com', weakDescriptor.id)

      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(onChanged).toHaveBeenCalledWith('bob@example.com')
    })
  })
})

describe('E2EEManager — security context updates', () => {
  it('routes plugin reports to every registered listener', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    let captured: PluginContext | null = null
    plugin.init = async (ctx: PluginContext) => {
      captured = ctx
    }
    await mgr.register(plugin)

    const a = vi.fn()
    const b = vi.fn()
    mgr.onSecurityContextUpdated(a)
    mgr.onSecurityContextUpdated(b)

    captured!.reportSecurityContextUpdate({
      peer: 'bob@example.com',
      messageId: 'm-42',
      securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' },
    })

    expect(a).toHaveBeenCalledWith({
      peer: 'bob@example.com',
      messageId: 'm-42',
      securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' },
    })
    expect(b).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm-42' }))
  })

  it('unsubscribe stops further deliveries', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    let captured: PluginContext | null = null
    plugin.init = async (ctx: PluginContext) => {
      captured = ctx
    }
    await mgr.register(plugin)

    const listener = vi.fn()
    const unsubscribe = mgr.onSecurityContextUpdated(listener)
    unsubscribe()

    captured!.reportSecurityContextUpdate({
      peer: 'bob@example.com',
      messageId: 'm-1',
      securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' },
    })
    expect(listener).not.toHaveBeenCalled()
  })

  it('a throwing listener does not stop dispatch to the next listener', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    let captured: PluginContext | null = null
    plugin.init = async (ctx: PluginContext) => {
      captured = ctx
    }
    await mgr.register(plugin)

    const survivor = vi.fn()
    mgr.onSecurityContextUpdated(() => {
      throw new Error('first listener exploded')
    })
    mgr.onSecurityContextUpdated(survivor)

    captured!.reportSecurityContextUpdate({
      peer: 'bob@example.com',
      messageId: 'm-1',
      securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' },
    })
    expect(survivor).toHaveBeenCalled()
  })

  it('decryptInbound forwards InboundDecryptContext to the chosen plugin', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const decryptSpy = vi.spyOn(plugin, 'decrypt')
    await mgr.register(plugin)

    await mgr.decryptInbound(
      { name: 'fake', attrs: { xmlns: 'urn:test:strong' }, children: [] },
      { kind: 'direct', peer: 'bob@example.com' },
      { messageId: 'm-99' },
    )

    expect(decryptSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { messageId: 'm-99' },
    )
  })

  it('shutdown clears subscribed listeners', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    let captured: PluginContext | null = null
    plugin.init = async (ctx: PluginContext) => {
      captured = ctx
    }
    await mgr.register(plugin)

    const listener = vi.fn()
    mgr.onSecurityContextUpdated(listener)
    // Snapshot the context before shutdown nukes the plugin.
    const ctxSnapshot = captured!
    await mgr.shutdown()

    // Calling reportSecurityContextUpdate after shutdown is a no-op
    // because listeners were cleared. (The closure still works — we're
    // asserting the listener side of the dispatch was emptied.)
    ctxSnapshot.reportSecurityContextUpdate({
      peer: 'bob@example.com',
      messageId: 'm-1',
      securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' },
    })
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('E2EEManager — send policy', () => {
  it('defaults to opportunistic', () => {
    const mgr = makeManager()
    expect(mgr.getSendPolicy()).toBe('opportunistic')
  })

  it('setSendPolicy round-trips', () => {
    const mgr = makeManager()
    mgr.setSendPolicy('strict')
    expect(mgr.getSendPolicy()).toBe('strict')
    mgr.setSendPolicy('opportunistic')
    expect(mgr.getSendPolicy()).toBe('opportunistic')
  })
})

describe('E2EEManager — dispatch', () => {
  it('encryptOutbound picks a plugin, opens a handle, and encrypts', async () => {
    const mgr = makeManager()
    await mgr.register(new DummyPlaintextPlugin())

    const plaintext = new TextEncoder().encode('hello')
    const result = await mgr.encryptOutbound({ kind: 'direct', peer: 'bob@example.com' }, plaintext)

    expect(result).not.toBeNull()
    expect(result!.payload.protocolId).toBe('dummy-plaintext')
  })

  it('encryptOutbound returns null if no plugin supports the target', async () => {
    const mgr = makeManager()
    await mgr.register(
      new FakePlugin(strongDescriptor, 'urn:test:strong', {
        support: () => ({ supported: false, ttl: 60 }),
      }),
    )
    const result = await mgr.encryptOutbound(
      { kind: 'direct', peer: 'bob@example.com' },
      new Uint8Array(),
    )
    expect(result).toBeNull()
  })

  it('propagates a transient encrypt failure instead of returning null (no silent downgrade)', async () => {
    // A plugin that IS selected (probePeer → supported:true) but whose encrypt
    // fails closed (e.g. an incomplete peer keyset) must surface that error to
    // the caller. Collapsing it to `null` would let plaintext policy silently
    // downgrade a message the user asked to encrypt.
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    plugin.encryptImpl = () => {
      throw new E2EEPluginError(
        'transient',
        'peer-keyset-incomplete',
        "bob's keyset is not fresh/complete — will retry",
      )
    }
    await mgr.register(plugin)

    await expect(
      mgr.encryptOutbound({ kind: 'direct', peer: 'bob@example.com' }, new Uint8Array([1])),
    ).rejects.toMatchObject({ code: 'peer-keyset-incomplete', kind: 'transient' })
  })

  it('encryptOutbound closes the handle if encrypt throws', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    plugin.encryptImpl = () => {
      throw new Error('encrypt blew up')
    }
    await mgr.register(plugin)

    await expect(
      mgr.encryptOutbound({ kind: 'direct', peer: 'bob@example.com' }, new Uint8Array()),
    ).rejects.toThrow(/encrypt blew up/)
    expect(plugin.closedHandles).toBe(1)
  })

  it('decryptInbound routes stanza child to the plugin that claims it', async () => {
    const mgr = makeManager()
    const strong = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const weak = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(strong)
    await mgr.register(weak)

    const stanzaChild: XMLElementData = {
      name: 'fake',
      attrs: { xmlns: 'urn:test:weak' },
      children: [],
    }
    const result = await mgr.decryptInbound(stanzaChild, { kind: 'direct', peer: 'bob@example.com' })
    expect(result).not.toBeNull()
    expect(result!.securityContext.protocolId).toBe('openpgp')
    expect(weak.closedHandles).toBe(1)
  })

  it('decryptInbound returns null when no plugin claims the element', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    const result = await mgr.decryptInbound(
      { name: 'encrypted', attrs: { xmlns: 'urn:unknown' }, children: [] },
      { kind: 'direct', peer: 'bob@example.com' },
    )
    expect(result).toBeNull()
  })

  it('full outbound → inbound round-trip through the dummy plugin', async () => {
    const mgr = makeManager()
    await mgr.register(new DummyPlaintextPlugin())

    const plaintext = new TextEncoder().encode('round trip')
    const out = await mgr.encryptOutbound({ kind: 'direct', peer: 'bob@example.com' }, plaintext)
    expect(out).not.toBeNull()

    const decrypted = await mgr.decryptInbound(out!.payload.stanzaElement, {
      kind: 'direct',
      peer: 'me@example.com',
    })
    expect(decrypted).not.toBeNull()
    expect(new TextDecoder().decode(decrypted!.plaintext)).toBe('round trip')
  })

  it('decryptArchive prefers plugin.decryptArchive when the plugin implements it', async () => {
    // Stateful-ratchet plugins (OMEMO, MLS) implement decryptArchive so MAM
    // replay does not consume forward-only key material. Verify the host
    // actually routes the archive path — not the live one — when the plugin
    // advertises both.
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const archiveSpy = vi.fn(async () => ({
      plaintext: new Uint8Array([0xAA]),
      senderDevice: { jid: 'sender@example.com', deviceId: 'archive-d' },
      securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' as const },
    }))
    ;(plugin as unknown as { decryptArchive: typeof archiveSpy }).decryptArchive = archiveSpy
    const liveSpy = vi.spyOn(plugin, 'decrypt')
    await mgr.register(plugin)

    const result = await mgr.decryptArchive(
      { name: 'fake', attrs: { xmlns: 'urn:test:strong' }, children: [] },
      { kind: 'direct', peer: 'bob@example.com' },
      { messageId: 'arch-1' },
    )

    expect(result).not.toBeNull()
    expect(archiveSpy).toHaveBeenCalledTimes(1)
    expect(liveSpy).not.toHaveBeenCalled()
    expect(plugin.closedHandles).toBe(1)
  })

  it('decryptArchive falls back to plugin.decrypt when decryptArchive is not implemented', async () => {
    // OpenPGP (and any stateless plugin) can skip decryptArchive — the host
    // transparently reuses the live decrypt. Prevents a regression where a
    // plugin without ratchet state needs a no-op override just to participate
    // in archive flows.
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const liveSpy = vi.spyOn(plugin, 'decrypt')
    await mgr.register(plugin)

    const result = await mgr.decryptArchive(
      { name: 'fake', attrs: { xmlns: 'urn:test:weak' }, children: [] },
      { kind: 'direct', peer: 'bob@example.com' },
    )

    expect(result).not.toBeNull()
    expect(liveSpy).toHaveBeenCalledTimes(1)
    expect(plugin.closedHandles).toBe(1)
  })

  it('decryptArchive returns null when no plugin claims the element', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    const result = await mgr.decryptArchive(
      { name: 'other', attrs: { xmlns: 'urn:unknown' }, children: [] },
      { kind: 'direct', peer: 'bob@example.com' },
    )
    expect(result).toBeNull()
  })
})

describe('E2EEManager — shutdown', () => {
  it('shuts down all plugins and clears state', async () => {
    const mgr = makeManager()
    const strong = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const weak = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const shutdownStrong = vi.spyOn(strong, 'shutdown')
    const shutdownWeak = vi.spyOn(weak, 'shutdown')

    await mgr.register(strong)
    await mgr.register(weak)
    await mgr.shutdown()

    expect(shutdownStrong).toHaveBeenCalledTimes(1)
    expect(shutdownWeak).toHaveBeenCalledTimes(1)
    expect(mgr.listPlugins()).toEqual([])
  })
})

// FLM-157 review, finding R1: the host keeps its plugins through a network
// loss, and even a resumed session may miss PEP notifications,
// so probe results cached in the previous session must not decide a send.
describe('E2EEManager — reconnect with the plugins kept', () => {
  const target = { kind: 'direct' as const, peer: 'bob@example.com' }

  it('forgets cached probe results on both resumed and new sessions', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(plugin)
    await mgr.canEncryptTo(target)
    await mgr.canEncryptTo(target)
    expect(plugin.probed).toHaveLength(1)

    mgr.notifyReconnected({ resumed: true })
    await mgr.canEncryptTo(target)
    expect(plugin.probed).toHaveLength(2)

    mgr.notifyReconnected({ resumed: false })
    await mgr.canEncryptTo(target)
    expect(plugin.probed).toHaveLength(3)
  })

  it('rejects a stale negative probe instead of allowing plaintext after resume', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(plugin)
    plugin.probePeer = async () => {
      mgr.notifyReconnected({ resumed: true })
      return { supported: false, ttl: 60 }
    }
    await expect(mgr.encryptOutbound(target, new Uint8Array([1]))).rejects.toMatchObject({
      code: 'strategy-unavailable',
    })
  })

  it('does not let a probe started before a new session fill the cache after it', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(plugin)
    let answerStaleProbe!: (support: PeerSupport) => void
    plugin.probePeer = (peer) => {
      plugin.probed.push(peer)
      return new Promise((resolve) => { answerStaleProbe = resolve })
    }
    const staleSend = mgr.canEncryptTo(target)
    await vi.waitFor(() => expect(plugin.probed).toHaveLength(1))

    mgr.notifyReconnected({ resumed: false })
    answerStaleProbe({ supported: false, ttl: 3600 })
    expect(await staleSend).toBe(false)

    plugin.probePeer = async (peer) => {
      plugin.probed.push(peer)
      return { supported: true, ttl: 60 }
    }
    expect(await mgr.canEncryptTo(target)).toBe(true)
    expect(plugin.probed).toHaveLength(2)
  })
})

describe('E2EEManager — isPeerVerified', () => {
  it('returns false when no plugins are registered', async () => {
    const mgr = makeManager()
    await expect(mgr.isPeerVerified('bob@example.com')).resolves.toBe(false)
  })

  it("returns false when all plugins report 'unknown' trust", async () => {
    // FakePlugin.getPeerTrust() returns 'unknown' by default.
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    await mgr.register(new FakePlugin(strongDescriptor, 'urn:test:strong'))
    await expect(mgr.isPeerVerified('bob@example.com')).resolves.toBe(false)
  })

  it("returns false for 'tofu', 'introduced', and 'untrusted' — only 'verified' qualifies", async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('tofu' as never)
    await mgr.register(plugin)
    await expect(mgr.isPeerVerified('bob@example.com')).resolves.toBe(false)
  })

  it("returns true as soon as any plugin reports 'verified'", async () => {
    const mgr = makeManager()
    const notVerified = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const verified = new FakePlugin(strongDescriptor, 'urn:test:strong')
    vi.spyOn(notVerified, 'getPeerTrust').mockResolvedValue('untrusted' as never)
    vi.spyOn(verified, 'getPeerTrust').mockResolvedValue('verified' as never)
    await mgr.register(notVerified)
    await mgr.register(verified)
    await expect(mgr.isPeerVerified('bob@example.com')).resolves.toBe(true)
  })

  it('returns false (not throws) when a plugin trust check throws', async () => {
    const mgr = makeManager()
    const broken = new FakePlugin(weakDescriptor, 'urn:test:weak')
    vi.spyOn(broken, 'getPeerTrust').mockRejectedValue(new Error('plugin error'))
    await mgr.register(broken)
    await expect(mgr.isPeerVerified('bob@example.com')).resolves.toBe(false)
  })

  it('stops iterating after the first verified plugin', async () => {
    const mgr = makeManager()
    const first = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const second = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const firstSpy = vi.spyOn(first, 'getPeerTrust').mockResolvedValue('verified' as never)
    const secondSpy = vi.spyOn(second, 'getPeerTrust')
    await mgr.register(first)
    await mgr.register(second)

    const result = await mgr.isPeerVerified('bob@example.com')
    expect(result).toBe(true)
    expect(firstSpy).toHaveBeenCalledTimes(1)
    // Short-circuits — second plugin should not be queried.
    expect(secondSpy).not.toHaveBeenCalled()
  })
})

describe('E2EEManager — forced plaintext', () => {
  it('setForcedPlaintext(true) makes selectStrategy return null even when a plugin supports the peer', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }

    // Without override: plugin supports bob → strategy found.
    expect(await mgr.selectStrategy(target)).not.toBeNull()

    mgr.setForcedPlaintext(target, true)
    expect(await mgr.selectStrategy(target)).toBeNull()
  })

  it('setForcedPlaintext(false) restores normal strategy selection', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }

    mgr.setForcedPlaintext(target, true)
    expect(await mgr.selectStrategy(target)).toBeNull()

    mgr.setForcedPlaintext(target, false)
    expect(await mgr.selectStrategy(target)).not.toBeNull()
  })

  it('isForcedPlaintext reflects set/clear correctly', () => {
    const mgr = makeManager()
    const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }
    const other: ConversationTarget = { kind: 'direct', peer: 'alice@example.com' }

    expect(mgr.isForcedPlaintext(target)).toBe(false)
    mgr.setForcedPlaintext(target, true)
    expect(mgr.isForcedPlaintext(target)).toBe(true)
    expect(mgr.isForcedPlaintext(other)).toBe(false)
    mgr.setForcedPlaintext(target, false)
    expect(mgr.isForcedPlaintext(target)).toBe(false)
  })

  it('canEncryptTo returns false when forced plaintext', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }

    expect(await mgr.canEncryptTo(target)).toBe(true)
    mgr.setForcedPlaintext(target, true)
    expect(await mgr.canEncryptTo(target)).toBe(false)
  })

  it('shutdown clears all forced-plaintext overrides', async () => {
    const mgr = makeManager()
    const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }
    mgr.setForcedPlaintext(target, true)
    expect(mgr.isForcedPlaintext(target)).toBe(true)

    await mgr.shutdown()
    expect(mgr.isForcedPlaintext(target)).toBe(false)
  })

  it('forced plaintext does not block inbound decryption', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    await mgr.register(plugin)
    const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }
    mgr.setForcedPlaintext(target, true)

    // Build a fake inbound element that the plugin can claim.
    const fakeElement = { name: 'fake', attrs: { xmlns: 'urn:test:weak' }, children: [] }
    const result = await mgr.decryptInbound(fakeElement, target)
    expect(result).not.toBeNull()
  })
})

describe('E2EEManager — assertPlaintextPermitted', () => {
  const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }

  it('allows plaintext when policy is opportunistic and peer is unverified', async () => {
    const mgr = makeManager()
    await expect(mgr.assertPlaintextPermitted(target)).resolves.toBeUndefined()
  })

  it('throws when policy is strict', async () => {
    const mgr = makeManager()
    mgr.setSendPolicy('strict')
    await expect(mgr.assertPlaintextPermitted(target)).rejects.toThrow(E2EEEncryptionRequiredError)
  })

  it('throws when peer is verified (opportunistic global policy)', async () => {
    const mgr = makeManager()
    // Register a plugin that reports bob as verified.
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('verified')
    await mgr.register(plugin)

    await expect(mgr.assertPlaintextPermitted(target)).rejects.toThrow(E2EEEncryptionRequiredError)
  })

  it('allows plaintext when forcedPlaintext is set, even for a verified peer', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('verified')
    await mgr.register(plugin)

    mgr.setForcedPlaintext(target, true)
    await expect(mgr.assertPlaintextPermitted(target)).resolves.toBeUndefined()
  })

  it('allows plaintext when forcedPlaintext is set, even in strict mode', async () => {
    const mgr = makeManager()
    mgr.setSendPolicy('strict')
    mgr.setForcedPlaintext(target, true)
    await expect(mgr.assertPlaintextPermitted(target)).resolves.toBeUndefined()
  })

  it('does not throw for group targets (verified-peer check only applies to direct)', async () => {
    const mgr = makeManager()
    const groupTarget: ConversationTarget = {
      kind: 'muc',
      room: 'room@muc.example.com',
      participants: [],
    }
    await expect(mgr.assertPlaintextPermitted(groupTarget)).resolves.toBeUndefined()
  })
})

describe('assertPlaintextPermitted — sticky established trust', () => {
  function makeManagerWithPlugin(): { mgr: E2EEManager; plugin: FakePlugin } {
    const mgr = new E2EEManager({
      storage: new InMemoryStorageBackend(),
      xmpp: makeXmpp(),
      account: { jid: 'me@example.com' },
    })
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    return { mgr, plugin }
  }

  it('blocks plaintext to a tofu-pinned peer in opportunistic mode', async () => {
    const { mgr, plugin } = makeManagerWithPlugin()
    await mgr.register(plugin)
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('tofu')
    await expect(
      mgr.assertPlaintextPermitted({ kind: 'direct', peer: 'bob@example.com' }),
    ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
  })

  it('blocks plaintext to an introduced peer in opportunistic mode', async () => {
    const { mgr, plugin } = makeManagerWithPlugin()
    await mgr.register(plugin)
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('introduced')
    await expect(
      mgr.assertPlaintextPermitted({ kind: 'direct', peer: 'bob@example.com' }),
    ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
  })

  it('permits plaintext to an unknown peer in opportunistic mode', async () => {
    const { mgr, plugin } = makeManagerWithPlugin()
    await mgr.register(plugin)
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('unknown')
    await expect(
      mgr.assertPlaintextPermitted({ kind: 'direct', peer: 'bob@example.com' }),
    ).resolves.toBeUndefined()
  })

  it('blocks plaintext to an untrusted peer in opportunistic mode (a refused or waiting OMEMO device never downgrades the contact)', async () => {
    const { mgr, plugin } = makeManagerWithPlugin()
    await mgr.register(plugin)
    vi.spyOn(plugin, 'getPeerTrust').mockResolvedValue('untrusted')
    await expect(
      mgr.assertPlaintextPermitted({ kind: 'direct', peer: 'bob@example.com' }),
    ).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
  })
})

describe('E2EEManager — deferred decrypt support', () => {
  it('hasPlugins returns false when no plugins are registered', () => {
    const mgr = makeManager()
    expect(mgr.hasPlugins()).toBe(false)
  })

  it('hasPlugins returns true after registering a plugin', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    expect(mgr.hasPlugins()).toBe(true)
  })

  it('onPluginRegistered fires callback with the plugin id', async () => {
    const mgr = makeManager()
    const cb = vi.fn()
    mgr.onPluginRegistered(cb)

    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))

    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith('openpgp')
  })
})

/** Archived stanza child that FakePlugin(xmlns) will claim. */
function archiveChild(xmlns: string): XMLElementData {
  return { name: 'enc', attrs: { xmlns }, children: [] }
}

describe('E2EEManager — decryptArchiveBatch', () => {
  const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }

  it('hands a same-plugin page to decryptArchiveBatch in one call', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const batch = vi.fn(async (_h: ConversationHandle, items: { payload: EncryptedPayload }[]) =>
      items.map((_, i) => ({
        plaintext: new Uint8Array([i]),
        senderDevice: { jid: 'bob@example.com', deviceId: 'd1' },
        securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' as const },
      })),
    )
    ;(plugin as E2EEPlugin).decryptArchiveBatch = batch
    await mgr.register(plugin)

    const children = [archiveChild('urn:test:strong'), archiveChild('urn:test:strong')]
    const results = await mgr.decryptArchiveBatch(children, target)

    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0][1]).toHaveLength(2)
    expect(results.map((r) => r?.plaintext?.[0])).toEqual([0, 1])
    expect(plugin.closedHandles).toBe(1) // one shared handle for the page
  })

  it('forwards per-item context positionally to the batch', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const batch = vi.fn(async (_h: ConversationHandle, items: { context?: { messageId?: string } }[]) =>
      items.map(() => ({
        plaintext: new Uint8Array([1]),
        senderDevice: { jid: 'bob@example.com', deviceId: 'd1' },
        securityContext: { protocolId: strongDescriptor.id, trust: 'tofu' as const },
      })),
    )
    ;(plugin as E2EEPlugin).decryptArchiveBatch = batch
    await mgr.register(plugin)

    const children = [archiveChild('urn:test:strong'), archiveChild('urn:test:strong')]
    await mgr.decryptArchiveBatch(children, target, [{ messageId: 'm0' }, undefined])

    const items = batch.mock.calls[0][1]
    expect(items[0].context).toEqual({ messageId: 'm0' })
    expect(items[1].context).toBeUndefined()
  })

  it('falls back to per-item decryptArchive when the plugin has no batch hook', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    await mgr.register(plugin)

    const children = [archiveChild('urn:test:strong'), archiveChild('urn:test:strong')]
    const results = await mgr.decryptArchiveBatch(children, target)

    // FakePlugin has no decryptArchive → host falls back to decrypt() (0x42).
    expect(results.map((r) => r?.plaintext?.[0])).toEqual([0x42, 0x42])
  })

  it('keeps index alignment with a null slot for an unclaimed item (no batch fast-path)', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const batch = vi.fn()
    ;(plugin as E2EEPlugin).decryptArchiveBatch = batch as never
    await mgr.register(plugin)

    const children = [archiveChild('urn:test:strong'), archiveChild('urn:unclaimed')]
    const results = await mgr.decryptArchiveBatch(children, target)

    expect(batch).not.toHaveBeenCalled() // not all items claimed → no fast path
    expect(results[0]?.plaintext?.[0]).toBe(0x42)
    expect(results[1]).toBeNull()
  })
})

describe('E2EEManager — repairSession', () => {
  const target: ConversationTarget = { kind: 'direct', peer: 'bob@example.com' }

  it('invokes the plugin repairSession with the handle and peer', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    const repair = vi.fn(async (_h: ConversationHandle, _peer: BareJID) => {})
    ;(plugin as E2EEPlugin).repairSession = repair
    await mgr.register(plugin)

    expect(await mgr.repairSession(target)).toBe(false)
    expect(repair).not.toHaveBeenCalled()
    const ok = await mgr.repairSession(target, undefined, undefined, { userConfirmed: true })

    expect(ok).toBe(true)
    expect(repair).toHaveBeenCalledTimes(1)
    expect(repair.mock.calls[0][1]).toBe('bob@example.com')
    expect(plugin.closedHandles).toBe(1)
  })

  it('returns false when the selected plugin is stateless (no repairSession)', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(strongDescriptor, 'urn:test:strong'))
    expect(await mgr.repairSession(target)).toBe(false)
  })

  it('returns false when no plugin supports the conversation', async () => {
    const mgr = makeManager()
    expect(await mgr.repairSession(target)).toBe(false)
  })

  it('swallows a throwing repairSession and returns false', async () => {
    const { logger, calls } = makeSpyLogger()
    const mgr = makeManagerWithLogger(logger)
    const plugin = new FakePlugin(strongDescriptor, 'urn:test:strong')
    ;(plugin as E2EEPlugin).repairSession = vi.fn(async () => {
      throw new Error('desync')
    })
    await mgr.register(plugin)

    expect(await mgr.repairSession(target, undefined, undefined, { userConfirmed: true })).toBe(false)
    expect(calls.some((c) => c.level === 'warn' && c.message.includes('repairSession failed'))).toBe(true)
    expect(plugin.closedHandles).toBe(1) // handle still closed on failure
  })
})

describe('E2EEManager — configure', () => {
  it('forwards options verbatim to the plugin configure hook', async () => {
    const mgr = makeManager()
    const plugin = new FakePlugin(weakDescriptor, 'urn:test:weak')
    const configure = vi.fn(async () => {})
    ;(plugin as E2EEPlugin).configure = configure
    await mgr.register(plugin)

    const opts = { rotationCadence: 'daily', staleDeviceDays: 30 }
    await mgr.configure('openpgp', opts)

    expect(configure).toHaveBeenCalledWith(opts)
  })

  it('resolves silently when the plugin has no configure hook', async () => {
    const mgr = makeManager()
    await mgr.register(new FakePlugin(weakDescriptor, 'urn:test:weak'))
    await expect(mgr.configure('openpgp', { x: 1 })).resolves.toBeUndefined()
  })

  it('throws when no plugin is registered under the id', async () => {
    const mgr = makeManager()
    await expect(mgr.configure('omemo:2', {})).rejects.toThrow(/no plugin registered/)
  })
})

describe('E2EEManager — per-plugin storage backend routing', () => {
  it('uses the default backend when no per-plugin override is set', async () => {
    const dflt = new InMemoryStorageBackend()
    const mgr = new E2EEManager({ storage: dflt, xmpp: makeXmpp(), account: { jid: 'a@x' } })
    const plugin = fakePlugin('openpgp')
    await mgr.register(plugin)
    await plugin.ctx.storage.put('k', new Uint8Array([1]))
    expect(await dflt.get('e2ee/openpgp k')).toEqual(new Uint8Array([1]))
  })

  it('uses the per-plugin override when set, leaving the default for others', async () => {
    const dflt = new InMemoryStorageBackend()
    const own = new InMemoryStorageBackend()
    const mgr = new E2EEManager({ storage: dflt, xmpp: makeXmpp(), account: { jid: 'a@x' } })
    mgr.setStorage(own, 'openpgp')
    const pgp = fakePlugin('openpgp')
    const omemo = fakePlugin('omemo:2')
    await mgr.register(pgp)
    await mgr.register(omemo)
    await pgp.ctx.storage.put('k', new Uint8Array([1]))
    await omemo.ctx.storage.put('k', new Uint8Array([2]))
    expect(await own.get('e2ee/openpgp k')).toEqual(new Uint8Array([1]))
    expect(await dflt.get('e2ee/openpgp k')).toBeNull()
    expect(await dflt.get('e2ee/omemo:2 k')).toEqual(new Uint8Array([2]))
  })

  it('retains the e2ee/<id> key prefix even with a dedicated backend (OMEMO back-compat)', async () => {
    const own = new InMemoryStorageBackend()
    const mgr = new E2EEManager({ storage: new InMemoryStorageBackend(), xmpp: makeXmpp(), account: { jid: 'a@x' } })
    mgr.setStorage(own, 'openpgp')
    const pgp = fakePlugin('openpgp')
    await mgr.register(pgp)
    await pgp.ctx.storage.put('k', new Uint8Array([7]))
    expect(await own.list('e2ee/openpgp')).toContain('e2ee/openpgp k')
  })

  it('setStorage() with no pluginId still replaces the default (backward compatible)', async () => {
    const first = new InMemoryStorageBackend()
    const second = new InMemoryStorageBackend()
    const mgr = new E2EEManager({ storage: first, xmpp: makeXmpp(), account: { jid: 'a@x' } })
    mgr.setStorage(second)
    const plugin = fakePlugin('openpgp')
    await mgr.register(plugin)
    await plugin.ctx.storage.put('k', new Uint8Array([3]))
    expect(await second.get('e2ee/openpgp k')).toEqual(new Uint8Array([3]))
  })
})

describe('E2EEManager sealing to the account key', () => {
  async function managerWith(state: 'unavailable' | 'locked' | 'ready' | null) {
    const manager = makeManager()
    const plugin = new DummyPlaintextPlugin()
    if (state !== null) {
      const sealing = plugin as unknown as E2EEPlugin
      sealing.selfSealState = () => state
      sealing.sealToSelf = async (text) => `sealed:${text}`
      sealing.openFromSelf = async (armored) => (armored.startsWith('sealed:') ? armored.slice(7) : null)
    }
    await manager.register(plugin)
    return manager
  }

  it('reports unavailable when no plugin can seal, and the best state any plugin reports', async () => {
    expect((await managerWith(null)).selfSealState()).toBe('unavailable')
    expect((await managerWith('locked')).selfSealState()).toBe('locked')
    expect((await managerWith('ready')).selfSealState()).toBe('ready')
  })

  it('seals and opens through the plugin that is ready', async () => {
    const manager = await managerWith('ready')
    expect(await manager.openFromSelf(await manager.sealToSelf('hello'))).toBe('hello')
    expect(await manager.openFromSelf('unsigned')).toBeNull()
  })

  it('refuses to seal or open with a key-locked error while no plugin is ready', async () => {
    for (const state of [null, 'locked'] as const) {
      const manager = await managerWith(state)
      await expect(manager.sealToSelf('x')).rejects.toMatchObject({ code: 'key-locked' })
      await expect(manager.openFromSelf('x')).rejects.toMatchObject({ code: 'key-locked' })
    }
  })
})
