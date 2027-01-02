// @vitest-environment node
// Two Fluux processes on one profile used to share the sealed store, so the later one
// could write back an older trust row and undo a refusal or a verified mark. The native
// store now answers every call from the second process with e2ee-profile-busy.
import { expect, it, vi } from 'vitest'
import { createPluginStorage, serializePayloadEnvelope } from '@fluux/sdk'
import { xml } from '@xmpp/client'
import { OmemoPlugin } from '../../../../packages/omemo-plugin/src/OmemoPlugin'
import { createMockPluginContext, withoutOmemo2 } from '../../../../packages/omemo-plugin/src/testing/MockPluginContext'
import { nativeStorageFailure } from './keychainAccess'
import { TauriKeychainStorageBackend } from './TauriKeychainStorageBackend'

const BUSY = 'e2ee-profile-busy: Fluux is already open on this profile'
const ipc = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ipc)

it.each([
  ['legacy', 'direct', 'untrusted'], ['omemo2', 'direct', 'untrusted'], ['legacy', 'room', 'untrusted'], ['omemo2', 'room', 'untrusted'],
  ['legacy', 'direct', 'verified'], ['omemo2', 'direct', 'verified'],
] as const)('a second process keeps the %s %s %s decision and never encrypts', async (version, kind, decision) => {
  const me = `${version}${kind}${decision}@example.org`
  const peer = 'bob@example.org'
  const { net } = createMockPluginContext(me)
  const plugins: OmemoPlugin[] = []
  const storeCalls: string[] = []
  ipc.invoke.mockImplementation(async (command: string, args: { account: string }) => {
    // The account key is a pure canonicalization, not a store access.
    if (command === 'e2ee_store_account_key') return args.account.toLowerCase()
    storeCalls.push(command)
    throw BUSY
  })
  let shared: ReturnType<typeof createMockPluginContext>['ctx']['storage'] | undefined
  async function client(jid: string, second = false) {
    const { ctx } = createMockPluginContext(jid, net)
    if (version === 'legacy') withoutOmemo2(ctx)
    if (jid === me && !second) shared ??= ctx.storage
    const storage = second
      ? createPluginStorage(new TauriKeychainStorageBackend(jid, 'omemo'), 'e2ee/omemo:2')
      : jid === me ? shared! : ctx.storage
    const p = new OmemoPlugin()
    plugins.push(p)
    // The app registers a plugin through init, so its failure leaves OMEMO off.
    const failure = await p.init({ ...ctx, storage }).then(() => undefined, (error: unknown) => error)
    if (!second && failure) throw failure
    return { p, failure }
  }
  const encrypt = async (p: OmemoPlugin) => {
    try {
      if (kind === 'room') {
        const ready = await p.prepareOmemoRoomText({
          status: 'ready', roomJid: 'team@conference.example.org', account: me,
          jids: [me, peer], isCurrent: () => true,
        }, 'fixture')
        return ready.isCurrent() && !!ready.payload.stanzaElement
      }
      const handle = await p.openConversation({ kind: 'direct', peer })
      return !!await p.encrypt(handle, new TextEncoder().encode(serializePayloadEnvelope([xml('body', {}, 'fixture')])))
    } catch { return false }
  }
  const row = async () => {
    const bytes = await shared!.get('device-trust/2/' + peer)
    const state = JSON.parse(new TextDecoder().decode(bytes!))
    return Object.values(state.keys as Record<string, { decision: string }>).map(k => k.decision)
  }
  try {
    await (await client(peer)).p.ensureIdentity()
    const { p: first } = await client(me)
    await first.ensureIdentity()
    const [id] = await first.listPeerIdentities(peer)
    expect(id.version).toBe(version)
    await first.setIdentityTrust(peer, id.id, decision)

    const { p: second, failure } = await client(me, true)
    expect(nativeStorageFailure(failure)?.code).toBe('e2ee-profile-busy')
    await expect(second.ensureIdentity()).rejects.toThrow()
    await second.listPeerIdentities(peer).catch(() => [])
    expect(await encrypt(second)).toBe(false)
    expect(storeCalls.length).toBeGreaterThan(0)
    expect(storeCalls).not.toContain('e2ee_store_erase_account')

    expect(await row()).toContain(decision)
    if (decision === 'untrusted') expect(await encrypt(first)).toBe(false)
  } finally {
    await Promise.allSettled(plugins.map(p => p.shutdown()))
  }
}, 30000)
