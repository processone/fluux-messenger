// Intent: the OMEMO identity and send policy reports trust and reachability consistently, including migrated decisions.
import { describe, it, expect } from 'vitest'
import { OmemoPlugin } from './OmemoPlugin'
import { createMockPluginContext } from './testing/MockPluginContext'
import { PluginStorageOmemoStore } from './store'
import { fetchBundle, publishBundle, publishDeviceList } from './pep'
import { fingerprint, OmemoAccount } from '@fluux/omemo'
import { NS_LEGACY_DEVICELIST } from './namespaces'
import { setVerified } from './verifiedDevices'
import { xml } from '@xmpp/client'
import { serializePayloadEnvelope, E2EEManager, E2EEEncryptionRequiredError, InMemoryStorageBackend } from '@fluux/sdk'
import type { PluginStorage } from '@fluux/sdk'

const hex = (u: Uint8Array) => [...u].map((b) => b.toString(16).padStart(2, '0')).join('')

/** Stand up Alice + Bob on a shared net; Bob publishes identity so Alice can see his device. */
async function twoParty() {
  const alice = createMockPluginContext('alice@x')
  const bob = createMockPluginContext('bob@x', alice.net)
  const pa = new OmemoPlugin()
  await pa.init(alice.ctx)
  await pa.ensureIdentity()
  const pb = new OmemoPlugin()
  await pb.init(bob.ctx)
  const bobId = await pb.ensureIdentity()
  const bobDeviceId = Number(bobId.devices![0].deviceId)
  return { alice, bob, pa, pb, bobDeviceId }
}

/** Fresh in-memory `PluginStorage`, isolated from any `createMockPluginContext` — used to mint an
 *  independent second OMEMO identity (own device/session store) for a peer's second device. */
function memStorage(): PluginStorage {
  const store = new Map<string, Uint8Array>()
  return {
    async get(key) {
      return store.get(key) ?? null
    },
    async put(key, value) {
      store.set(key, value)
    },
    async delete(key) {
      store.delete(key)
    },
    async list(prefix) {
      return [...store.keys()].filter((k) => k.startsWith(prefix))
    },
  }
}

describe('OmemoPlugin.listPeerIdentities', () => {
  it('lists one identity per device with its fingerprint (from the published bundle)', async () => {
    const { alice, pa, bobDeviceId } = await twoParty()
    const list = await pa.listPeerIdentities('bob@x')
    expect(list).toHaveLength(1)
    const bundle = await fetchBundle(alice.ctx.xmpp, 'bob@x', bobDeviceId)
    expect(list[0]).toMatchObject({
      id: String(bobDeviceId),
      fingerprint: hex(fingerprint(bundle!.ik)),
      trust: 'tofu', // first contact: blind-trusted, not verified
    })
  })

  it('a device advertised with no fetchable bundle → fingerprint "" and trust "unknown"', async () => {
    const alice = createMockPluginContext('alice@x')
    const pa = new OmemoPlugin()
    await pa.init(alice.ctx)
    // Seed ONLY a device list for a peer with no bundle node.
    const { deviceListToXml } = await import('./pep')
    const { elementToData } = await import('./stanzaData')
    const { devicesNode } = await import('./namespaces')
    const { seedPeer } = await import('./testing/MockPluginContext')
    seedPeer(alice.net, 'ghost@x', devicesNode(), elementToData(deviceListToXml([777])))
    const list = await pa.listPeerIdentities('ghost@x')
    expect(list).toEqual([{ id: '777', deviceId: 777, version: 'omemo2', fingerprint: '', trust: 'unknown', usedForEncryption: false, notUsedReason: 'no-key', allowedDecisions: [] }])
  })

  it('reflects a stored blind-trusted (tofu) device', async () => {
    const { alice, pa, bobDeviceId } = await twoParty()
    const bundle = await fetchBundle(alice.ctx.xmpp, 'bob@x', bobDeviceId)
    const store = new PluginStorageOmemoStore(alice.ctx.storage)
    await store.saveTrust('bob@x', bobDeviceId, { state: 'trusted', identityKey: bundle!.ik })
    const list = await pa.listPeerIdentities('bob@x')
    expect(list[0].trust).toBe('tofu')
  })

  it('migrates a verified marker for a prior key without verifying the current fingerprint', async () => {
    const { alice, pa, bobDeviceId } = await twoParty()
    const bundle = await fetchBundle(alice.ctx.xmpp, 'bob@x', bobDeviceId)
    const store = new PluginStorageOmemoStore(alice.ctx.storage)
    await store.saveTrust('bob@x', bobDeviceId, { state: 'trusted', identityKey: bundle!.ik })
    const realFp = hex(fingerprint(bundle!.ik))

    const old = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) => crypto.getRandomValues(new Uint8Array(n)))
    const oldFp = hex(old.identityFingerprint())
    await setVerified(alice.ctx.storage, 'bob@x', bobDeviceId, oldFp)
    const [current] = await pa.listPeerIdentities('bob@x')
    expect(current).toMatchObject({ id: String(bobDeviceId), fingerprint: realFp, trust: 'tofu', decisionSource: 'legacy' })
    expect(await pa.getStoredDeviceTrust({ jid: 'bob@x', deviceId: String(bobDeviceId), fingerprint: oldFp })).toBe('verified')
  })

  it('resolves 2 devices independently: one verified (store), one tofu (library trust)', async () => {
    const { alice, bob, pa, bobDeviceId: device1 } = await twoParty()

    // Mint a second, independent OMEMO identity and publish it as Bob's second device.
    const acc2 = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) =>
      crypto.getRandomValues(new Uint8Array(n)),
    )
    const device2 = acc2.publishableDeviceId()
    await publishBundle(bob.ctx.xmpp, device2, await acc2.publishableBundleAsync())
    await publishDeviceList(bob.ctx.xmpp, [device1, device2])

    const store = new PluginStorageOmemoStore(alice.ctx.storage)
    const bundle1 = await fetchBundle(alice.ctx.xmpp, 'bob@x', device1)
    const fp1 = hex(fingerprint(bundle1!.ik))
    await store.saveTrust('bob@x', device1, { state: 'trusted', identityKey: bundle1!.ik })
    await setVerified(alice.ctx.storage, 'bob@x', device1, fp1) // explicitly verified

    const bundle2 = await fetchBundle(alice.ctx.xmpp, 'bob@x', device2)
    const fp2 = hex(fingerprint(bundle2!.ik))
    await store.saveTrust('bob@x', device2, { state: 'trusted', identityKey: bundle2!.ik }) // tofu only

    const list = await pa.listPeerIdentities('bob@x')
    expect(list).toHaveLength(2)
    expect(list.find((e) => e.id === String(device1))).toMatchObject({
      id: String(device1),
      fingerprint: fp1,
      trust: 'verified',
    })
    expect(list.find((e) => e.id === String(device2))).toMatchObject({
      id: String(device2),
      fingerprint: fp2,
      trust: 'tofu',
    })
  })
})

describe('OmemoPlugin.setIdentityTrust', () => {
  it("'verified' pins the current fingerprint and flips listed trust to verified", async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    const list = await pa.listPeerIdentities('bob@x')
    expect(list[0].trust).toBe('verified')
  })

  it('holds a new published fingerprint without changing a verification already made', async () => {
    const { bob, pa, bobDeviceId } = await twoParty()
    const [first] = await pa.listPeerIdentities('bob@x')
    await pa.setIdentityTrust('bob@x', first.id, 'verified')
    const other = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) => crypto.getRandomValues(new Uint8Array(n)))
    await publishBundle(bob.ctx.xmpp, bobDeviceId, await other.publishableBundleAsync())
    const [changed] = await pa.listPeerIdentities('bob@x')
    expect(changed).toMatchObject({ fingerprint: hex(other.identityFingerprint()), trust: 'unknown', notUsedReason: 'awaiting-decision' })
    expect(await pa.getStoredDeviceTrust({ jid: 'bob@x', deviceId: first.id, fingerprint: first.fingerprint })).toBe('verified')
  })

  it('records an explicit refusal on the verified fingerprint', async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'untrusted')
    const [refused] = await pa.listPeerIdentities('bob@x')
    expect(refused).toMatchObject({ trust: 'untrusted', decisionSource: 'user', notUsedReason: 'distrusted' })
  })

  it('an explicit verification replaces a prior refusal for the same fingerprint', async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'untrusted')
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    const [verified] = await pa.listPeerIdentities('bob@x')
    expect(await pa.getStoredDeviceTrust({ jid: 'bob@x', deviceId: verified.id, fingerprint: verified.fingerprint })).toBe('verified')
  })

  it('is idempotent for repeated verified calls', async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    const list = await pa.listPeerIdentities('bob@x')
    expect(list[0].trust).toBe('verified')
  })
})

describe('OmemoPlugin BTBV wiring', () => {
  it('getDeviceTrust surfaces verified after setIdentityTrust', async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    expect(await pa.getDeviceTrust('bob@x', String(bobDeviceId))).toBe('verified')
  })

  it('reports the contact as requiring attention when a newly seen device is held', async () => {
    const { alice, pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    const newDevice = new OmemoPlugin()
    await newDevice.init(createMockPluginContext('bob@x', alice.net).ctx)
    await newDevice.ensureIdentity()
    expect(await pa.getPeerTrust('bob@x')).toBe('untrusted')
  })

  it('getPeerTrust returns verified for a peer with a verified and no untrusted device', async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    expect(await pa.getPeerTrust('bob@x')).toBe('verified')
  })

  it('getPeerTrust: a single untrusted device dominates a verified one on the same peer', async () => {
    const { bob, pa, bobDeviceId: device1 } = await twoParty()

    // Mint a second, independent OMEMO identity and publish it as Bob's second device.
    const acc2 = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) =>
      crypto.getRandomValues(new Uint8Array(n)),
    )
    const device2 = acc2.publishableDeviceId()
    await publishBundle(bob.ctx.xmpp, device2, await acc2.publishableBundleAsync())
    await publishDeviceList(bob.ctx.xmpp, [device1, device2])

    // Device A: verified. Device B: untrusted.
    await pa.setIdentityTrust('bob@x', String(device1), 'verified')
    await pa.setIdentityTrust('bob@x', String(device2), 'untrusted')
    expect(await pa.getDeviceTrust('bob@x', String(device1))).toBe('verified')
    expect(await pa.getDeviceTrust('bob@x', String(device2))).toBe('untrusted')

    // A distrusted device must always win the aggregate — security-load-bearing.
    expect(await pa.getPeerTrust('bob@x')).toBe('untrusted')
  })

  it('does not apply an action from a stale identity row to the replacement fingerprint', async () => {
    const { bob, pa, bobDeviceId } = await twoParty()
    const [old] = await pa.listPeerIdentities('bob@x')
    const other = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) => crypto.getRandomValues(new Uint8Array(n)))
    await publishBundle(bob.ctx.xmpp, bobDeviceId, await other.publishableBundleAsync())
    await pa.listPeerIdentities('bob@x')
    await pa.setIdentityTrust('bob@x', old.id, 'untrusted')
    expect(await pa.getDeviceTrust('bob@x', String(bobDeviceId))).toBe('unknown')
    expect(await pa.getStoredDeviceTrust({ jid: 'bob@x', deviceId: old.id, fingerprint: old.fingerprint })).toBe('untrusted')
  })
})

describe('OmemoPlugin identities under the final PeerIdentity API', () => {
  it('an undecided device of a verified contact reads unknown, is not used, and can be approved with tofu', async () => {
    const { bob, pa, bobDeviceId: device1 } = await twoParty()
    const acc2 = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) =>
      crypto.getRandomValues(new Uint8Array(n)),
    )
    const device2 = acc2.publishableDeviceId()
    await publishBundle(bob.ctx.xmpp, device2, await acc2.publishableBundleAsync())
    await publishDeviceList(bob.ctx.xmpp, [device1, device2])
    await pa.setIdentityTrust('bob@x', String(device1), 'verified')

    let list = await pa.listPeerIdentities('bob@x')
    expect(list.find((i) => i.id === String(device1))).toMatchObject({ trust: 'verified', usedForEncryption: true })
    expect(list.find((i) => i.id === String(device2))).toMatchObject({
      trust: 'unknown',
      usedForEncryption: false,
      notUsedReason: 'awaiting-decision',
      allowedDecisions: ['verified', 'tofu', 'untrusted'],
    })

    await pa.setIdentityTrust('bob@x', String(device2), 'tofu')
    list = await pa.listPeerIdentities('bob@x')
    expect(list.find((i) => i.id === String(device2))).toMatchObject({ trust: 'tofu', usedForEncryption: true })
  })

  it('tofu removes a verification and untrusted marks the device as refused, not used', async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'tofu')
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({ trust: 'tofu', usedForEncryption: true })
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'untrusted')
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({
      trust: 'untrusted',
      usedForEncryption: false,
      notUsedReason: 'distrusted',
      allowedDecisions: ['verified', 'tofu'],
    })
  })
})

describe('OmemoPlugin identities: first contact, reachability and decisions', () => {
  it('first contact is blind-trusted: an undecided device of a never-verified contact reads tofu and is used', async () => {
    const { pa, bobDeviceId } = await twoParty()
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({
      id: String(bobDeviceId),
      trust: 'tofu',
      usedForEncryption: true,
      allowedDecisions: ['verified', 'untrusted'],
    })
    // The aggregate and per-device readings agree with the list.
    expect(await pa.getPeerTrust('bob@x')).toBe('tofu')
    expect(await pa.getDeviceTrust('bob@x', String(bobDeviceId))).toBe('tofu')
  })

  it('devices past the 50-device cap are listed not used with the over-limit reason', async () => {
    const { alice, bob, pa, bobDeviceId } = await twoParty()
    const bundle = (await fetchBundle(alice.ctx.xmpp, 'bob@x', bobDeviceId))!
    // 51 devices, every one with a usable published bundle: only the cap can exclude the last.
    const extra = Array.from({ length: 50 }, (_, i) => 900000 + i)
    for (const id of extra) await publishBundle(bob.ctx.xmpp, id, bundle)
    await publishDeviceList(bob.ctx.xmpp, [bobDeviceId, ...extra])
    const list = await pa.listPeerIdentities('bob@x')
    expect(list).toHaveLength(51)
    expect(list[49]).toMatchObject({ usedForEncryption: true })
    expect(list[50]).toMatchObject({ id: '900049', usedForEncryption: false, notUsedReason: 'over-limit' })
  })

  it('a device whose bundle has an invalid signed-prekey signature is not used', async () => {
    const { alice, bob, pa, bobDeviceId } = await twoParty()
    const bundle = (await fetchBundle(alice.ctx.xmpp, 'bob@x', bobDeviceId))!
    await publishBundle(bob.ctx.xmpp, bobDeviceId, { ...bundle, spkSig: new Uint8Array(64) })
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({
      usedForEncryption: false,
      notUsedReason: 'invalid-key',
    })
  })

  it('a device whose one-time prekeys carry no key material is not used', async () => {
    const { alice, bob, pa, bobDeviceId } = await twoParty()
    const bundle = (await fetchBundle(alice.ctx.xmpp, 'bob@x', bobDeviceId))!
    const emptied = bundle.preKeys.map((k) => ({ ...k, key: new Uint8Array(0) }))
    await publishBundle(bob.ctx.xmpp, bobDeviceId, { ...bundle, preKeys: emptied })
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({
      usedForEncryption: false,
      notUsedReason: 'invalid-key',
    })
  })

  it('a device with an established session is used, and not used once its record holds another key', async () => {
    const { bob, pa, bobDeviceId } = await twoParty()
    const handle = await pa.openConversation({ kind: 'direct', peer: 'bob@x' })
    await pa.encrypt(handle, new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, 'hi')])))
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({ usedForEncryption: true })

    const other = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) => crypto.getRandomValues(new Uint8Array(n)))
    await publishBundle(bob.ctx.xmpp, bobDeviceId, await other.publishableBundleAsync())
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({ usedForEncryption: false })
  })

  it('a refused device can be approved again with tofu, and a waiting one refused', async () => {
    const { pa, bobDeviceId } = await twoParty()
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'untrusted')
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'tofu')
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({ trust: 'tofu', usedForEncryption: true })
    await pa.setIdentityTrust('bob@x', String(bobDeviceId), 'tofu')
    expect((await pa.listPeerIdentities('bob@x'))[0]).toMatchObject({ trust: 'tofu', usedForEncryption: true })
  })
})

// Intent: FLM-426 — the send rule, composed. The real manager reads the real OMEMO plugin's
// aggregate trust to decide whether opportunistic plaintext is allowed to a contact.
describe('plaintext to an OMEMO contact, through the manager and the real plugin', () => {
  async function managed() {
    const { alice, bob, pb, bobDeviceId } = await twoParty()
    const manager = new E2EEManager({ storage: new InMemoryStorageBackend(), xmpp: alice.ctx.xmpp, account: { jid: 'alice@x' } })
    const plugin = new OmemoPlugin()
    await manager.register(plugin)
    return { manager, plugin, bob, pb, bobDeviceId }
  }
  const target = { kind: 'direct' as const, peer: 'bob@x' }

  it('invalidates prepared ciphertext when a recipient is refused before writing', async () => {
    const { manager, plugin, bobDeviceId } = await managed()
    try {
      const prepared = await manager.encryptOutbound(target, new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, 'hi')])))
      expect(prepared).not.toBeNull()
      prepared!.assertCurrent()
      await plugin.setIdentityTrust(target.peer, String(bobDeviceId), 'untrusted')
      expect(() => prepared!.assertCurrent()).toThrow()
    } finally { await manager.shutdown() }
  })

  it('blocks plaintext to a contact with a usable never-verified device (tofu)', async () => {
    const { manager } = await managed()
    expect(await manager.hasEstablishedTrust('bob@x')).toBe(true)
    await expect(manager.assertPlaintextPermitted(target)).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
  })

  it('keeps blocking plaintext after a verified contact withdraws the last device', async () => {
    const { manager, plugin, bob, bobDeviceId } = await managed()
    try {
      await plugin.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
      await bob.ctx.xmpp.deletePEP(NS_LEGACY_DEVICELIST)
      await publishDeviceList(bob.ctx.xmpp, [])
      await expect(manager.assertPlaintextPermitted(target)).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
    } finally { await manager.shutdown() }
  })

  it('blocks plaintext to a contact whose only device was refused', async () => {
    const { manager, plugin, bobDeviceId } = await managed()
    await plugin.setIdentityTrust('bob@x', String(bobDeviceId), 'untrusted')
    await expect(manager.assertPlaintextPermitted(target)).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
  })

  it('blocks plaintext to a contact with a new device waiting behind a verified one', async () => {
    const { manager, plugin, bob, bobDeviceId } = await managed()
    const acc2 = await OmemoAccount.create(new PluginStorageOmemoStore(memStorage()), (n) => crypto.getRandomValues(new Uint8Array(n)))
    const device2 = acc2.publishableDeviceId()
    await publishBundle(bob.ctx.xmpp, device2, await acc2.publishableBundleAsync())
    await publishDeviceList(bob.ctx.xmpp, [bobDeviceId, device2])
    await plugin.setIdentityTrust('bob@x', String(bobDeviceId), 'verified')
    expect(await plugin.getDeviceTrust('bob@x', String(device2))).toBe('unknown')
    await expect(manager.assertPlaintextPermitted(target)).rejects.toBeInstanceOf(E2EEEncryptionRequiredError)
  })

  it('still permits opportunistic plaintext to a contact with no usable key in either version', async () => {
    const { manager, bob } = await managed()
    await bob.ctx.xmpp.deletePEP(NS_LEGACY_DEVICELIST)
    await publishDeviceList(bob.ctx.xmpp, [777]) // advertised device with no bundle
    expect(await manager.hasEstablishedTrust('bob@x')).toBe(false)
    await expect(manager.assertPlaintextPermitted(target)).resolves.toBeUndefined()
    await publishDeviceList(bob.ctx.xmpp, [])
  })

  it('permits plaintext once the user forces it for a tofu contact', async () => {
    const { manager } = await managed()
    manager.setForcedPlaintext(target, true)
    await expect(manager.assertPlaintextPermitted(target)).resolves.toBeUndefined()
  })
})
