// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { expect, it, vi } from 'vitest'
import { createPluginStorage } from '@fluux/sdk'
import { MemoryStore, OmemoAccount, SIGNED_PREKEY_PERIOD_MS } from '@fluux/omemo'
import { OmemoPlugin } from '../../../../packages/omemo-plugin/src/OmemoPlugin'
import { bundleSource } from '../../../../packages/omemo-plugin/src/pep'
import { PluginStorageOmemoStore } from '../../../../packages/omemo-plugin/src/store'
import { createMockPluginContext } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { TauriKeychainStorageBackend } from './TauriKeychainStorageBackend'

const lab = process.env.FLUUX_ROTATION_LAB
const ipc = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ipc)
vi.mock('@/platform', () => ({ platform: {} }))

// Serialize the pipe just like the native probe's request loop. Never log the payloads.
function launch() {
  const child = spawn(`${lab}/owner`, ['macos_secrets::native::native_keychain_probe',
    '--exact', '--ignored', '--nocapture'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exit = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let queue = Promise.resolve()
  let armed: 'pending' | 'previous' | undefined
  let staged = false
  async function request(command: string, args: { key?: string, valueB64?: string }) {
    if (child.signalCode || child.exitCode !== null) throw new Error('Native host stopped')
    const interrupt = !!armed && command === 'e2ee_store_put' &&
      args.key === 'e2ee/omemo:2\0legacy/signed-prekeys' &&
      JSON.parse(atob(args.valueB64!))[armed] !== undefined
    child.stdin.write(JSON.stringify([command, args, interrupt]) + '\n')
    for (;;) {
      const line = await lines.next()
      if (line.done) throw new Error('Native host stopped')
      if (!line.value.startsWith('rotation:')) continue
      if (line.value === 'rotation:staged') {
        staged = true
        child.kill('SIGKILL')
        await exit
        throw new Error('Interrupted promotion')
      }
      const result = JSON.parse(line.value.slice('rotation:'.length))
      if ('Err' in result) throw new Error(result.Err)
      return result.Ok
    }
  }
  ipc.invoke.mockImplementation((...args: Parameters<typeof request>) => {
    const response = queue.then(() => request(...args))
    queue = response.then(() => {}, () => {})
    return response
  })
  return {
    arm: (field: 'pending' | 'previous') => { armed = field },
    interrupted: () => staged,
    kill: async () => {
      if (!child.signalCode && child.exitCode === null) child.kill('SIGKILL')
      expect((await exit)[1]).toBe('SIGKILL')
    },
  }
}

it.skipIf(!lab)('recovers a published legacy key and its sessions through native crashes and lock', async () => {
  const jid = 'receiver@example.org'
  const peer = 'sender@example.org'
  const legacy = { protocol: 'legacy' } as const
  const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
  const { ctx } = createMockPluginContext(jid)
  const keychain = (action: 'lock' | 'unlock') => execFileSync(`${lab}/fixture`,
    [action, `${lab}/home/rotation.keychain-db`, `${lab}/home/password`])
  const files = () => readdirSync(`${lab}/home/e2ee-store-v1`, { recursive: true, encoding: 'utf8' })
  let now = 1000
  async function start() {
    const storage = createPluginStorage(new TauriKeychainStorageBackend(jid, 'omemo'), 'e2ee/omemo:2')
    const store = new PluginStorageOmemoStore(storage)
    const plugin = new OmemoPlugin({ rotationGuard: () => {}, legacyRotation: true, now: () => now })
    await plugin.init({ ...ctx, storage })
    return { plugin, store, storage }
  }
  let host = launch()
  let current: Awaited<ReturnType<typeof start>> | undefined
  try {
    current = await start()
    const identity = await current.plugin.ensureIdentity()
    const device = Number(identity.devices![0].deviceId)
    const bundle = async () => (await bundleSource(ctx.xmpp, jid, 'legacy')(device))!
    const sender = await OmemoAccount.create(new MemoryStore(), random)
    const initial = await bundle()
    // Use disjoint one-time keys so an expired start cannot fail due to reuse.
    const targets = [{ jid, deviceIds: [device] }]
    const startMessage = async (index: number) => {
      const other = await OmemoAccount.create(new MemoryStore(), random)
      await other.processBundle(jid, device, { ...initial, preKeys: [initial.preKeys[index]] }, legacy)
      return other.encrypt(targets, Uint8Array.of(index), legacy)
    }
    const delayed = await startMessage(0)
    const expired = await startMessage(1)
    await sender.processBundle(jid, device, { ...initial, preKeys: initial.preKeys.slice(2) }, legacy)
    async function exchange(round: number) {
      const receiver = await OmemoAccount.load(current!.store, random, { now: () => now })
      const body = Uint8Array.of(round)
      const message = await sender.encrypt(targets, body, legacy)
      expect(message.keys[0].kex).toBe(round === 1)
      expect(await receiver.decrypt(peer, message.sid, message, legacy)).toEqual(body)
      const reply = await receiver.encrypt([{ jid: peer, deviceIds: [message.sid] }], body, legacy)
      expect(reply.keys[0].kex).toBe(false)
      expect(await sender.decrypt(jid, device, reply, legacy)).toEqual(body)
    }
    await exchange(1)
    now += SIGNED_PREKEY_PERIOD_MS
    // Kill while staging a candidate. Nothing new may be advertised yet.
    host.arm('pending')
    await current.plugin.resumeSignedPreKeyMaintenance()
    expect(host.interrupted()).toBe(true)
    await host.kill()
    current.plugin.pauseSignedPreKeyMaintenance()
    expect((await bundle()).spk).toEqual(initial.spk)
    expect(files().some(name => name.endsWith('.json.tmp'))).toBe(true)

    host = launch()
    current = await start()
    const original = await current.store.legacySignedPreKeyRotation.load()
    expect(original?.active.id).toBe(initial.spkId)
    expect(original?.pending?.id).toBeUndefined()
    await current.plugin.ensureIdentity()
    host.arm('previous')
    await current.plugin.resumeSignedPreKeyMaintenance()
    expect(host.interrupted()).toBe(true)
    await host.kill()
    current.plugin.pauseSignedPreKeyMaintenance()
    expect(files().some(name => name.endsWith('.json.tmp'))).toBe(true)
    const published = await bundle()
    expect(published.spkId).toBe(initial.spkId + 1)

    keychain('lock')
    host = launch()
    current = await start()
    await expect(current.plugin.ensureIdentity()).rejects.toThrow(/e2ee-keychain-refused/)
    await expect(current.storage.put('legacy/signed-prekeys', Uint8Array.of(0)))
      .rejects.toThrow(/e2ee-keychain-refused/)
    expect(files().some(name => name.endsWith('.key'))).toBe(false)
    const retry = () => ipc.invoke('e2ee_store_retry_keychain_access', { account: jid })
    await expect(retry()).rejects.toThrow(/e2ee-keychain-refused/)
    keychain('unlock')
    // A held refusal requires explicit consent even after the OS unlocks.
    await expect(current.store.loadIdentity()).rejects.toThrow(/e2ee-keychain-refused/)
    expect(await retry()).toBe(true)
    const interrupted = await current.store.legacySignedPreKeyRotation.load()
    expect(interrupted?.active.id).toBe(initial.spkId)
    expect(interrupted?.pending?.id).toBe(published.spkId)
    now += 5000
    await current.plugin.ensureIdentity()
    expect((await bundle()).spk).toEqual(published.spk)
    expect(files().some(name => name.endsWith('.json.tmp'))).toBe(false)
    await exchange(2)

    await host.kill()
    current.plugin.pauseSignedPreKeyMaintenance()
    host = launch()
    current = await start()
    const recovered = await current.store.legacySignedPreKeyRotation.load()
    expect(recovered?.active.pub).toEqual(interrupted?.pending?.pub)
    expect(recovered?.pending?.id).toBeUndefined()
    expect(recovered?.previous?.expiresAt).toBe(now + SIGNED_PREKEY_PERIOD_MS)
    await current.plugin.ensureIdentity()
    expect((await bundle()).ik).toEqual(initial.ik)
    const receiver = await OmemoAccount.load(current.store, random, { now: () => now })
    now += SIGNED_PREKEY_PERIOD_MS - 1
    expect(await receiver.decrypt('early@example.org', delayed.sid, delayed, legacy)).toEqual(Uint8Array.of(0))
    now += 1
    const before = await current.store.listPreKeyIds()
    await expect(receiver.decrypt('late@example.org', expired.sid, expired, legacy))
      .rejects.toMatchObject({ code: 'malformed' })
    expect(await current.store.listPreKeyIds()).toEqual(before)
    expect(await receiver.sessionPeerKey('late@example.org', expired.sid, 'legacy')).toBeNull()
    await current.plugin.resumeSignedPreKeyMaintenance()
    const rotated = await current.store.legacySignedPreKeyRotation.load()
    expect(rotated?.active.id).toBe(published.spkId + 1)
    expect(rotated?.previous?.key.id).toBe(published.spkId)
    await exchange(3)
  } finally {
    current?.plugin.pauseSignedPreKeyMaintenance()
    await host.kill()
    ipc.invoke.mockReset()
  }
}, 90_000)
