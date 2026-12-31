import { describe, expect, it, vi } from 'vitest'
import { xml } from '@xmpp/client'
import { E2EEManager, InMemoryStorageBackend, parsePayloadEnvelope, serializePayloadEnvelope } from '@fluux/sdk'
import { OmemoPlugin, OMEMO_PLUGIN_ID } from './OmemoPlugin'
import { NS_LEGACY_OMEMO, NS_OMEMO, NS_BUNDLES, NS_DEVICES, NS_LEGACY_DEVICELIST } from './namespaces'
import { legacyBundleNode, publishDeviceList } from './pep'
import { createMockPluginContext, withoutOmemo2, type MockNetwork } from './testing/MockPluginContext'

const own = 'alice@example.org'
const bob = 'bob@example.org'
const carol = 'carol@example.org'
const roomJid = 'team@conference.example.org'
const members = (...others: string[]) => ({
  status: 'ready' as const, roomJid, account: own, jids: [own, ...others], isCurrent: () => true,
})

async function device(jid: string, network?: MockNetwork, legacyOnly = false, options: ConstructorParameters<typeof OmemoPlugin>[0] = {}) {
  const { ctx, net } = createMockPluginContext(jid, network)
  if (legacyOnly) withoutOmemo2(ctx)
  const manager = new E2EEManager({ xmpp: ctx.xmpp, account: ctx.account, storage: new InMemoryStorageBackend() })
  const plugin = new OmemoPlugin(options)
  await manager.register(plugin)
  const identity = await plugin.ensureIdentity()
  return { manager, plugin, net, xmpp: ctx.xmpp, id: Number(identity.devices![0].deviceId) }
}

describe('OMEMO room device coverage', () => {
  it.each([false, true])('uses the real author’s session for room text (legacy = %s)', async legacy => {
    const sender = await device(own)
    const reader = await device(bob, sender.net, legacy)
    const { payload } = await sender.plugin.prepareOmemoRoomText(members(bob), 'private text')
    const result = await reader.manager.decryptInbound(payload.stanzaElement,
      { kind: 'muc', room: roomJid, participants: [] }, { roomSender: own, presenceHidden: true })
    expect(result?.securityContext.authenticatedDevice?.jid).toBe(own)
    expect(parsePayloadEnvelope(new TextDecoder().decode(result?.plaintext))?.[0].text()).toBe('private text')
  })

  it('rejects a modern archive envelope addressed to another room', async () => {
    const sender = await device(own)
    const reader = await device(bob, sender.net)
    const { payload } = await sender.plugin.prepareOmemoRoomText(members(bob), 'private text')
    await expect(reader.manager.decryptArchive(payload.stanzaElement,
      { kind: 'muc', room: 'different@conference.example.org', participants: [] }, { roomSender: own }))
      .rejects.toMatchObject({ code: 'malformed-data' })
  })

  it.each([false, true])('prepares only the selected envelope (legacy = %s)', async legacy => {
    const sender = await device(own)
    await device(bob, sender.net, legacy)
    const prepared = await sender.plugin.prepareOmemoRoomText(members(bob), 'private text')
    expect(prepared.payload.stanzaElement.attrs.xmlns).toBe(legacy ? NS_LEGACY_OMEMO : NS_OMEMO)
    expect(prepared.payload.additionalStanzaElements).toBeUndefined()
    expect(prepared.isCurrent()).toBe(true)
    prepared.onWritten()
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toMatchObject({
      status: 'ready', devices: [{ jid: bob, trust: 'tofu' }],
    })
  })

  it('pins legacy only for this room, including dual devices, and invalidates a prepared send on change', async () => {
    let protocol: 'legacy' | 'omemo2' = 'legacy'
    const sender = await device(own, undefined, false, {
      roomProtocol: (account, room) => account === own && room === roomJid ? protocol : undefined,
    })
    const reader = await device(bob, sender.net)
    await device(carol, sender.net, true)
    const group = members(bob, carol)
    const prepared = await sender.plugin.prepareOmemoRoomText(group, 'secret')
    expect(prepared.payload.stanzaElement.attrs.xmlns).toBe(NS_LEGACY_OMEMO)
    expect(prepared.payload.additionalStanzaElements).toBeUndefined()
    const result = await reader.manager.decryptInbound(prepared.payload.stanzaElement,
      { kind: 'muc', room: roomJid, participants: [] }, { roomSender: own })
    expect(parsePayloadEnvelope(new TextDecoder().decode(result?.plaintext))?.[0].text()).toBe('secret')
    expect(prepared.isCurrent()).toBe(true)
    protocol = 'omemo2'
    expect(prepared.isCurrent()).toBe(false)
    await expect(sender.plugin.prepareOmemoRoomText(group, 'secret')).rejects.toMatchObject({ code: 'omemo-room-coverage' })
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toMatchObject({
      devices: [{ jid: bob, version: 'omemo2' }],
    })
  })

  it('never sends to a different legacy key under a dual device ID', async () => {
    const sender = await device(own, undefined, false, { roomProtocol: () => 'legacy' })
    const peer = await device(bob, sender.net)
    const other = await device(carol, sender.net, true)
    sender.net.nodes.set(bob + ' ' + legacyBundleNode(peer.id), sender.net.nodes.get(carol + ' ' + legacyBundleNode(other.id))!)
    await expect(sender.plugin.prepareOmemoRoomText(members(bob), 'secret')).rejects.toMatchObject({ code: 'omemo-room-coverage' })
  })

  it('blocks mixed room messages by default', async () => {
    const sender = await device(own)
    await device(bob, sender.net)
    await device(carol, sender.net, true)
    await expect(sender.plugin.prepareOmemoRoomText(members(bob, carol), 'secret'))
      .rejects.toMatchObject({ code: 'omemo-room-mixed' })
  })

  it('prefers OMEMO 2 per device and includes legacy-only devices and our sibling exactly once', async () => {
    const sender = await device(own)
    const sibling = await device(own, sender.net)
    const modern = await device(bob, sender.net)
    const legacy = await device(bob, sender.net, true)
    const other = await device(carol, sender.net, true)
    const send = vi.spyOn(sender.xmpp, 'sendStanza')
    const result = await sender.manager.resolveOmemoRoomDevices(members(bob, carol))
    expect(result.status).toBe('ready')
    if (result.status !== 'ready') return
    expect(result.devices).toEqual([
      { jid: own, deviceId: sibling.id, version: 'omemo2', trust: 'first-use' },
      { jid: bob, deviceId: modern.id, version: 'omemo2', trust: 'first-use' },
      { jid: bob, deviceId: legacy.id, version: 'legacy', trust: 'first-use' },
      { jid: carol, deviceId: other.id, version: 'legacy', trust: 'first-use' },
    ])
    expect(result.isCurrent()).toBe(true)
    expect(Object.isFrozen(result.devices)).toBe(true)
    expect(send).not.toHaveBeenCalled()
    expect(sender.plugin.descriptor.features.groupChat).toBe(false)
  })

  it('never returns partial routes when a member has no devices', async () => {
    const sender = await device(own)
    await device(bob, sender.net)
    const result = await sender.manager.resolveOmemoRoomDevices(members(bob, carol))
    expect(result).toEqual({ status: 'blocked', reason: 'coverage', issues: [{ jid: carol, code: 'no-devices' }] })
  })

  it('blocks an unreachable sibling even when the member has another usable device', async () => {
    const sender = await device(own)
    const peer = await device(bob, sender.net)
    const missing = peer.id === 123 ? 124 : 123
    await publishDeviceList(peer.xmpp, [peer.id, missing])
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toMatchObject({
      status: 'blocked', issues: [{ jid: bob, deviceId: missing, code: 'unreachable' }],
    })
  })

  it('honors verification, holds new keys, excludes refused devices and invalidates on trust changes', async () => {
    const sender = await device(own)
    const peer = await device(bob, sender.net)
    await sender.plugin.setIdentityTrust(bob, String(peer.id), 'verified')
    const extra = await device(bob, sender.net)
    const resolve = () => sender.manager.resolveOmemoRoomDevices(members(bob))
    expect(await resolve()).toMatchObject({ status: 'blocked', issues: [{ jid: bob, code: 'trust-required', deviceId: extra.id, decisionReason: 'new-key' }] })
    await sender.plugin.setIdentityTrust(bob, String(extra.id), 'untrusted')
    const ready = await resolve()
    expect(ready).toMatchObject({
      status: 'ready', devices: [{ jid: bob, deviceId: peer.id, trust: 'verified' }],
      excluded: [{ jid: bob, deviceId: extra.id }],
    })
    await sender.plugin.setIdentityTrust(bob, String(peer.id), 'untrusted')
    if (ready.status === 'ready') expect(ready.isCurrent()).toBe(false)
    expect(await resolve()).toMatchObject({ status: 'blocked', issues: [{ jid: bob, code: 'all-refused' }] })
  })

  it('never falls back to legacy after losing the modern list', async () => {
    const sender = await device(own)
    const peer = await device(bob, sender.net)
    const before = await sender.manager.resolveOmemoRoomDevices(members(bob))
    expect(before.status).toBe('ready')
    await publishDeviceList(peer.xmpp, [])
    if (before.status === 'ready') expect(before.isCurrent()).toBe(false)
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toMatchObject({
      status: 'blocked', issues: [{ jid: bob, code: 'downgrade' }],
    })
  })

  it('distinguishes a failed list request from a genuinely absent node', async () => {
    const sender = await device(own)
    await device(bob, sender.net)
    const read = sender.xmpp.queryPEP
    sender.xmpp.queryPEP = async (jid, node, ...rest) => {
      if (jid === bob && node === NS_DEVICES) throw new Error('forbidden')
      return read(jid, node, ...rest)
    }
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toMatchObject({
      status: 'blocked', issues: [{ jid: bob, code: 'list-unavailable' }],
    })
  })

  it('rejects legacy identifiers shared by two accounts', async () => {
    const sender = await device(own)
    const peer = await device(bob, sender.net, true)
    for (const node of [NS_LEGACY_DEVICELIST, legacyBundleNode(peer.id)]) {
      sender.net.nodes.set(`${carol} ${node}`, sender.net.nodes.get(`${bob} ${node}`)!)
    }
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob, carol))).toMatchObject({
      status: 'blocked', issues: [{ jid: bob, code: 'legacy-id-collision' }, { jid: carol, code: 'legacy-id-collision' }],
    })
  })

  it('rejects stale membership and foreign accounts before PEP discovery', async () => {
    const sender = await device(own)
    const read = vi.spyOn(sender.xmpp, 'queryPEP')
    for (const snapshot of [{ ...members(bob), account: bob }, { ...members(bob), isCurrent: () => false }]) {
      expect(await sender.manager.resolveOmemoRoomDevices(snapshot)).toEqual({ status: 'blocked', reason: 'stale' })
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('revokes the result when the plugin is unregistered', async () => {
    const sender = await device(own)
    await device(bob, sender.net)
    const result = await sender.manager.resolveOmemoRoomDevices(members(bob))
    expect(result.status).toBe('ready')
    await sender.manager.unregister(OMEMO_PLUGIN_ID)
    if (result.status === 'ready') expect(result.isCurrent()).toBe(false)
  })

  it('blocks instead of truncating a device list at the direct-chat limit', async () => {
    const sender = await device(own)
    const peer = await device(bob, sender.net)
    await publishDeviceList(peer.xmpp, Array.from({ length: 51 }, (_, i) => i + 1))
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toMatchObject({
      status: 'blocked', issues: [{ jid: bob, code: 'device-limit' }],
    })
  })

  it('discards a pending check when a recipient key is refused', async () => {
    const sender = await device(own)
    const peer = await device(bob, sender.net)
    await sender.plugin.setIdentityTrust(bob, String(peer.id), 'verified')
    const read = sender.xmpp.queryPEP
    sender.xmpp.queryPEP = async (jid, node, ...rest) => {
      if (jid === bob && node === NS_DEVICES) {
        await sender.plugin.setIdentityTrust(bob, String(peer.id), 'untrusted')
      }
      return read(jid, node, ...rest)
    }
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toEqual({ status: 'blocked', reason: 'stale' })
  })

  it('does not create an identity during discovery', async () => {
    const { ctx } = createMockPluginContext(own)
    const manager = new E2EEManager({ xmpp: ctx.xmpp, account: ctx.account, storage: new InMemoryStorageBackend() })
    const plugin = new OmemoPlugin()
    await manager.register(plugin)
    expect(await manager.resolveOmemoRoomDevices(members(bob))).toEqual({ status: 'blocked', reason: 'no-identity' })
    expect(await plugin.getLocalDeviceId()).toBeNull()
  })

  it('invalidates coverage when the room switches to plaintext', async () => {
    const sender = await device(own)
    await device(bob, sender.net)
    const result = await sender.manager.resolveOmemoRoomDevices(members(bob))
    expect(result.status).toBe('ready')
    sender.manager.setForcedPlaintext({ kind: 'muc', room: roomJid, participants: [own, bob] }, true)
    if (result.status === 'ready') expect(result.isCurrent()).toBe(false)
    expect(await sender.manager.resolveOmemoRoomDevices(members(bob))).toEqual({ status: 'blocked', reason: 'disabled' })
  })

  it('can reuse the matching trusted direct session when a bundle is no longer available', async () => {
    const sender = await device(own)
    const peer = await device(bob, sender.net)
    await sender.plugin.setIdentityTrust(bob, String(peer.id), 'verified')
    const direct = await sender.plugin.openConversation({ kind: 'direct', peer: bob })
    const body = new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, 'hello')]))
    await sender.plugin.encrypt(direct, body)
    await peer.xmpp.retractPEP(NS_BUNDLES, String(peer.id))
    const result = await sender.manager.resolveOmemoRoomDevices(members(bob))
    expect(result).toMatchObject({
      status: 'ready', devices: [{ jid: bob, deviceId: peer.id, version: 'omemo2', trust: 'verified' }],
    })
  })
})
