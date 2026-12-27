import { expect, it, vi } from 'vitest'
import { MemoryStore, OmemoAccount } from '@fluux/omemo'
import { OmemoPlugin } from './OmemoPlugin'
import { bundleSource, legacyBundleNode } from './pep'
import { PluginStorageOmemoStore } from './store'
import { createMockPluginContext } from './testing/MockPluginContext'

const period = 28 * 86_400_000
const jid = 'receiver@example.org'
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const legacy = { protocol: 'legacy' } as const

async function setup(enabled = true) {
  const { ctx } = createMockPluginContext(jid)
  const store = new PluginStorageOmemoStore(ctx.storage)
  let now = 1000
  async function start(legacyRotation: boolean) {
    const plugin = new OmemoPlugin({ rotationGuard: () => {}, legacyRotation, now: () => now })
    await plugin.init(ctx)
    return plugin
  }
  const plugin = await start(enabled)
  const identity = await plugin.ensureIdentity()
  const device = Number(identity.devices![0].deviceId)
  const bundle = async () => (await bundleSource(ctx.xmpp, jid, 'legacy')(device))!
  const account = () => OmemoAccount.load(store, random, { now: () => now })
  return { ctx, plugin, store, start, bundle, device, account, advance: (ms: number) => { now += ms } }
}

it('keeps legacy opt-in independent of desktop OMEMO 2 maintenance', async () => {
  for (const enabled of [false, true]) {
    const { plugin, bundle, store, advance } = await setup(enabled)
    try {
      const first = await bundle()
      advance(period)
      await plugin.resumeSignedPreKeyMaintenance()
      expect((await store.signedPreKeyRotation.load())?.active.id).toBe(2)
      expect((await bundle()).spkId).toBe(enabled ? 2 : 1)
      expect((await bundle()).preKeys).toEqual(first.preKeys)
    } finally { await plugin.shutdown() }
  }
})

it.each(['reject', 'lost reply', 'promotion failure', 'pause'])(
  'recovers the exact legacy candidate after %s, including rollback to flag off', async fault => {
    const { ctx, store, start, plugin, advance, bundle, device } = await setup()
    const publish = ctx.xmpp.publishPEP
    const put = ctx.storage.put
    const read = store.legacySignedPreKeyRotation.load
    let visible = false
    ctx.xmpp.publishPEP = async (node, ...args) => {
      if (node !== legacyBundleNode(device)) return publish(node, ...args)
      if (fault === 'reject') throw new Error('Rejected')
      await publish(node, ...args)
      visible = true
      if (fault === 'lost reply') throw new Error('Lost acknowledgement')
      if (fault === 'pause') plugin.pauseSignedPreKeyMaintenance()
    }
    ctx.storage.put = async (name, value) => {
      if (visible && name === 'legacy/signed-prekeys' && fault === 'promotion failure') throw new Error('Locked')
      await put(name, value)
    }
    advance(period)
    await plugin.resumeSignedPreKeyMaintenance()
    await plugin.shutdown()
    const state = await read()
    expect(state?.active.id).toBe(1)
    expect(state?.pending?.id).toBe(2)
    expect(state?.previous).toBeUndefined()
    expect((await bundle()).spkId).toBe(visible ? 2 : 1)
    ctx.xmpp.publishPEP = publish
    ctx.storage.put = put
    advance(5000)
    const recovered = await start(false)
    try {
      await recovered.ensureIdentity()
      const current = await read()
      expect(current?.active.pub).toEqual(state?.pending?.pub)
      expect(current?.previous?.expiresAt).toBe(6000 + 2 * period)
      expect(current?.pending).toBeUndefined()
      expect((await bundle()).spkId).toBe(2)
      advance(period)
      await recovered.resumeSignedPreKeyMaintenance()
      expect((await read())?.previous).toBeUndefined()
      expect((await bundle()).spkId).toBe(2)
    } finally { await recovered.shutdown() }
  })

it.each(['before', 'exact', 'after', 'archive', 'rollback'])(
  'enforces legacy expiry at lookup with maintenance stopped (%s)', async when => {
    const { plugin, advance, store, account, bundle, device } = await setup()
    const sender = await OmemoAccount.create(new MemoryStore(), random)
    await sender.processBundle(jid, device, await bundle(), legacy)
    const text = new TextEncoder().encode('Delayed')
    const message = await sender.encrypt([{ jid, deviceIds: [device] }], text, legacy)
    advance(period)
    await plugin.resumeSignedPreKeyMaintenance()
    await plugin.shutdown()
    const receiver = await account()
    const ids = await store.listPreKeyIds()
    const open = (target: OmemoAccount) => target.decrypt('sender@example.org', message.sid, message,
      { ...legacy, archive: when === 'archive' })
    advance(period + (when === 'before' ? -1 : when === 'after' ? 1 : 0))
    if (when === 'before') {
      expect(await open(receiver)).toEqual(text)
      advance(1)
      const reply = await receiver.encrypt([{ jid: 'sender@example.org', deviceIds: [message.sid] }], text, legacy)
      expect(await sender.decrypt(jid, device, reply, legacy)).toEqual(text)
    } else {
      await expect(open(receiver)).rejects.toMatchObject({ code: 'malformed' })
      if (when === 'rollback') {
        advance(-1000)
        await expect(open(await account())).rejects.toMatchObject({ code: 'malformed' })
      }
      expect(await store.listPreKeyIds()).toEqual(ids)
      expect(await receiver.sessionPeerKey('sender@example.org', message.sid, 'legacy')).toBeNull()
    }
  })

it('adopts an existing legacy slot and refuses missing or corrupt migrated state', async () => {
  const { ctx, plugin, store, bundle, start } = await setup(false)
  const initial = await bundle()
  await plugin.shutdown()
  const enabled = await start(true)
  await enabled.ensureIdentity()
  expect((await bundle()).spk).toEqual(initial.spk)
  expect(await store.loadSignedPreKey(0x1_0000_0001)).toBeNull()
  await enabled.shutdown()
  for (const corrupt of [true, false]) {
    if (corrupt) await ctx.storage.put('legacy/signed-prekeys', new TextEncoder().encode('{}'))
    else await ctx.storage.delete('legacy/signed-prekeys')
    const restarted = await start(false)
    try {
      await expect(restarted.ensureIdentity()).rejects.toThrow(/legacy/i)
      expect(await store.loadSignedPreKey(0x1_0000_0001)).toBeNull()
    } finally { await restarted.shutdown() }
  }
})

it('retries a lost reply once with the replenished pool after decrypting a pending-key start', async () => {
  vi.useFakeTimers()
  const { ctx, plugin, advance, device, bundle, account, store } = await setup()
  const publish = ctx.xmpp.publishPEP
  let attempts = 0
  ctx.xmpp.publishPEP = async (node, ...args) => {
    await publish(node, ...args)
    if (node === legacyBundleNode(device) && ++attempts === 1) throw new Error('Lost acknowledgement')
  }
  try {
    advance(period)
    await Promise.all([plugin.resumeSignedPreKeyMaintenance(), plugin.resumeSignedPreKeyMaintenance()])
    const pending = await bundle()
    expect(pending.spkId).toBe(2)
    const sender = await OmemoAccount.create(new MemoryStore(), random)
    await sender.processBundle(jid, device, pending, legacy)
    const body = new TextEncoder().encode('Pending key')
    const message = await sender.encrypt([{ jid, deviceIds: [device] }], body, legacy)
    expect(await (await account()).decrypt('peer@example.org', message.sid, message, legacy)).toEqual(body)
    await vi.advanceTimersByTimeAsync(999)
    expect(attempts).toBe(1)
    advance(1000)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempts).toBe(2)
    const after = await bundle()
    expect(after.spk).toEqual(pending.spk)
    expect(after.preKeys).toHaveLength(100)
    expect(after.preKeys.filter(pk => !pending.preKeys.some(old => old.id === pk.id))).toHaveLength(1)
    expect((await store.legacySignedPreKeyRotation.load())?.confirmedAt).toBe(period + 2000)
  } finally { await plugin.shutdown(); vi.useRealTimers() }
})

it('does not publish an unwritten candidate, and retries after unlock', async () => {
  const { ctx, plugin, advance, bundle, store } = await setup()
  const put = ctx.storage.put
  ctx.storage.put = async (key, value) => {
    if (key === 'legacy/signed-prekeys') throw new Error('Keychain unavailable')
    await put(key, value)
  }
  try {
    advance(period)
    await plugin.resumeSignedPreKeyMaintenance()
    expect((await bundle()).spkId).toBe(1)
    expect((await store.signedPreKeyRotation.load())?.active.id).toBe(2)
    ctx.storage.put = put
    await plugin.resumeSignedPreKeyMaintenance()
    expect((await bundle()).spkId).toBe(2)
  } finally { await plugin.shutdown() }
})

it('pauses forbidden publications until the next connection', async () => {
  vi.useFakeTimers()
  const { ctx, plugin, advance, bundle, device } = await setup()
  const publish = ctx.xmpp.publishPEP
  let attempts = 0
  ctx.xmpp.publishPEP = async (node, ...args) => {
    if (node === legacyBundleNode(device) && ++attempts === 1) throw Object.assign(new Error('Denied'), { condition: 'forbidden' })
    await publish(node, ...args)
  }
  try {
    advance(period)
    await plugin.resumeSignedPreKeyMaintenance()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(attempts).toBe(1)
    plugin.pauseSignedPreKeyMaintenance()
    await plugin.resumeSignedPreKeyMaintenance()
    expect((await bundle()).spkId).toBe(2)
    expect(attempts).toBe(2)
  } finally { await plugin.shutdown(); vi.useRealTimers() }
})

it('finishes interrupted migration without changing keys when the flag is turned off', async () => {
  const { ctx, plugin, start, bundle, store } = await setup(false)
  const initial = await bundle()
  await plugin.shutdown()
  const migrate = await start(true)
  const remove = ctx.storage.delete
  ctx.storage.delete = async key => {
    if (key === 'spk/4294967297') throw new Error('Interrupted migration')
    await remove(key)
  }
  await expect(migrate.ensureIdentity()).rejects.toThrow('Interrupted migration')
  await migrate.shutdown()
  expect((await store.legacySignedPreKeyRotation.load())?.confirmedAt).toBeNull()
  ctx.storage.delete = remove
  const restored = await start(false)
  try {
    await restored.ensureIdentity()
    expect(await store.loadSignedPreKey(0x1_0000_0001)).toBeNull()
    expect((await bundle()).spk).toEqual(initial.spk)
    expect((await store.legacySignedPreKeyRotation.load())?.confirmedAt).toBe(1000)
  } finally { await restored.shutdown() }
})

it('rejects a backwards clock across restart and stages nothing until expired-key cleanup succeeds', async () => {
  const { ctx, plugin, advance, start, store, bundle } = await setup()
  const read = store.legacySignedPreKeyRotation.load
  advance(period)
  await plugin.resumeSignedPreKeyMaintenance()
  advance(period - 1)
  await plugin.resumeSignedPreKeyMaintenance()
  await plugin.shutdown()
  const recovered = await start(true)
  try {
    advance(-1000)
    await recovered.ensureIdentity()
    await recovered.resumeSignedPreKeyMaintenance()
    expect((await read())?.observedAt).toBe(1000 + 2 * period - 1)
    advance(1001)
    const put = ctx.storage.put
    ctx.storage.put = async (key, value) => {
      if (key === 'legacy/signed-prekeys') throw new Error('Cleanup interrupted')
      await put(key, value)
    }
    await recovered.resumeSignedPreKeyMaintenance()
    expect((await bundle()).spkId).toBe(2)
    expect((await read())?.pending).toBeUndefined()
    ctx.storage.put = put
    await recovered.resumeSignedPreKeyMaintenance()
    expect((await bundle()).spkId).toBe(3)
    expect((await read())?.previous?.key.id).toBe(2)
  } finally { await recovered.shutdown() }
})

it('does not republish a withdrawn device after pending rotation recovery', async () => {
  const { ctx, plugin, advance, device, store } = await setup()
  const publish = ctx.xmpp.publishPEP
  ctx.xmpp.publishPEP = async (node, ...args) => {
    await publish(node, ...args)
    if (node === legacyBundleNode(device)) throw new Error('Lost reply')
  }
  try {
    advance(period)
    await plugin.resumeSignedPreKeyMaintenance()
    expect((await store.legacySignedPreKeyRotation.load())?.pending?.id).toBe(2)
    ctx.xmpp.publishPEP = publish
    await plugin.withdrawIdentity()
    await plugin.resumeSignedPreKeyMaintenance()
    expect(await ctx.xmpp.queryPEP(jid, legacyBundleNode(device))).toEqual([])
  } finally { await plugin.shutdown() }
})

it('rejects stale confirmation and never wraps the last legacy key ID', async () => {
  const { plugin, store, account, advance, bundle } = await setup()
  try {
    const receiver = await account()
    const old = await receiver.bundleForPublication('legacy')
    advance(period * 4)
    await plugin.resumeSignedPreKeyMaintenance()
    const rotation = store.legacySignedPreKeyRotation
    const promoted = (await rotation.load())!
    expect(promoted.active.id).toBe(2)
    expect(await receiver.confirmBundlePublication('legacy', old.bundle.spkId, old.revision, 1000, () => {})).toBe(false)
    expect((await rotation.load())?.confirmedAt).toBe(promoted.confirmedAt)
    await rotation.save({ active: { ...promoted.active, id: 0x7fff_ffff }, confirmedAt: promoted.confirmedAt })
    advance(period)
    await expect(receiver.maintainSignedPreKeys(() => {}, true, 'legacy')).rejects.toThrow('IDs exhausted')
    expect((await rotation.load())?.pending).toBeUndefined()
    expect((await bundle()).spkId).toBe(2)
  } finally { await plugin.shutdown() }
})
