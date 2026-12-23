import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectionStore } from '@fluux/sdk'
import type { XMPPClient } from '@fluux/sdk/core'
import { setPlatformForTesting } from '@/platform'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'
import { setOpenPGPTrustView } from '@/e2ee/openpgpTrustView'
import { canonicalAccount, commitConnectionMinimum, readConnectionMinimum, saveConnectionMinimum } from '@/utils/connectionMinimum'
import { installPhoneStorage } from '@/test-utils/phoneStorage'
import { useIOSPreviewSettingsStore } from './previewSettings'
import { startIOSNotificationPreviews, setIOSNotificationPreviews, purgeIOSNotificationPreviews, resetIOSPolicyRetirementForTesting } from './notificationPreviews'
vi.mock('@fluux/sdk', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@fluux/sdk')>()
  const { connectionStore } = await import('@fluux/sdk/stores')
  return { ...sdk, connectionStore }
})
const lab = vi.hoisted(() => ({
  shared: null as Record<string, unknown> | null, purgeFailures: 0, reads: 0, password: 'synthetic', sessionJid: 'bob@nse.invalid', materialError: null as string | null,
  token: null as Record<string, unknown> | null, provisionError: null as string | null,
  provisioned: [] as Record<string, unknown>[], invalidated: [] as Record<string, unknown>[],
  policy: [] as { accountJid: string; minimumLevel: number | null }[],
  generations: new Map<string, { level: number; id: number }>(), generation: 0,
  stored: [] as Record<string, unknown>[],
  materials: [] as Record<string, unknown>[],
  // Acknowledgements a test holds, to observe what the app does while an earlier step is unfinished.
  hold: {} as Record<string, Promise<void> | undefined>,
  published: [] as Record<string, unknown>[],
  revokeError: null as string | null,
  // Native order of events: the saved floor must be reported before material or a token attempt.
  order: [] as string[],
}))
const pinEvents = vi.hoisted(() => new Set<(event: { payload: string }) => void>())
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: string }) => void) => {
  if (name !== 'notification-preview-certificate-changed') return () => {}
  pinEvents.add(handler)
  return () => { pinEvents.delete(handler) }
} }))
vi.mock('@/utils/sessionStorage', () => ({ getSession: () => ({ jid: lab.sessionJid, password: lab.password, server: 'tls://127.0.0.1:15223' }) }))
vi.mock('@/utils/keychain', () => ({ getCredentials: async () => null }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: Record<string, unknown>) => {
  if (command === 'ios_notification_preview_policy') {
    lab.policy.push(args as never); lab.order.push('policy'); await lab.hold.policy
    // As notification_previews.rs numbers it: a dropped or changed floor starts a new generation.
    const account = canonicalAccount(args.accountJid as string)
    const level = args.minimumLevel as number | null
    if (level == null) { lab.generations.delete(account); return null }
    if (lab.generations.get(account)?.level !== level) lab.generations.set(account, { level, id: ++lab.generation })
    return lab.generations.get(account)!.id
  }
  if (command === 'ios_notification_preview_material') { lab.order.push('material'); lab.materials.push(args); lab.reads++; await lab.hold.material; if (lab.materialError) throw lab.materialError; return { secret_b64: 'synthetic-only', endpoints: [], minimum: lab.policy.at(-1)?.minimumLevel } }
  if (command === 'ios_notification_preview_provision') {
    lab.provisioned.push(args)
    const issued = lab.provisioned.length === 1 ? 'synthetic-token' : `synthetic-token-${lab.provisioned.length}`
    await lab.hold.provision
    if (lab.provisionError) throw lab.provisionError
    return { token: issued, expiry: '2026-11-20T00:00:00Z' }
  }
  if (command === 'ios_notification_preview_invalidate') { lab.invalidated.push(args); return }
  if (command === 'ios_notification_preview_publish') {
    const snapshot = args.snapshot as Record<string, unknown>
    const policy = lab.generations.get(canonicalAccount(snapshot.account as string))
    if (!policy || args.policyGeneration !== policy.id || snapshot.minimum !== policy.level) throw 'policy-changed'
    lab.order.push('snapshot:publish')
    lab.shared = snapshot
    lab.published.push(snapshot)
    return
  }
  if (command === 'ios_notification_preview_store_token') {
    const token = args.fastToken as Record<string, unknown>
    const policy = lab.generations.get(canonicalAccount(args.accountJid as string))
    if (args.accountJid !== token.account || args.policyGeneration !== policy?.id) throw 'policy-changed'
    lab.token = token
    lab.stored.push(token)
    return
  }
  if (command !== 'plugin:push|set_notification_preview') return
  if (args.operation === 'fastToken') { lab.order.push('token:read'); return { userAgentId: 'synthetic-agent', present: lab.token != null } }
  if (args.operation === 'retain') {
    // As PreviewKeychain.stillGranted decides it natively: kept only when nothing it grants was withdrawn.
    type Granted = { account?: string; own_fingerprint?: string; minimum?: number; peers?: Record<string, { fingerprint: string }[]> }
    const [old, now] = [lab.shared as Granted | null, args.expected as Granted]
    const kept = old != null && old.account === now.account && old.own_fingerprint === now.own_fingerprint && old.minimum === now.minimum
      && Object.entries(old.peers ?? {}).every(([jid, keys]) => keys.every(key => now.peers?.[jid]?.some(k => k.fingerprint === key.fingerprint)))
    if (!kept) { lab.shared = null; lab.order.push('snapshot:withdrawn') }
    return {}
  }
  lab.order.push(`snapshot:${String(args.operation)}`)
  if (args.operation === 'revoke') { await lab.hold.revoke; if (lab.revokeError) throw lab.revokeError }
  if (args.operation === 'purge' && lab.purgeFailures > 0) { lab.purgeFailures--; throw 'keychain-unavailable' }
  lab.shared = args.snapshot as Record<string, unknown> | null
  if (lab.shared) lab.published.push(lab.shared)
  if (args.operation === 'purge') await lab.hold.purge
  if (args.operation === 'purge' && lab.token) {
    const released = lab.token; lab.token = null
    return { released }
  }
} }))
describe('account-scoped notification provisioning triggers', () => {
  let restore: () => void
  let restoreStorage: () => Promise<void>
  let stop: (() => void) | undefined
  const peers = { 'alice@nse.invalid': [{ fingerprint: 'synthetic-key', publicArmored: 'synthetic-public' }] }
  const client = { e2ee: { getPlugin: () => ({ getOwnFingerprint: () => 'synthetic-own', notificationVerifierSnapshot: (account: string) => account === 'bob@nse.invalid' ? peers : null }) } } as unknown as XMPPClient
  // The E2EE manager's signal that a contact's keys changed, as the registered plugin reports it.
  const keyListeners = new Set<(peer: string | null) => void>()
  const keysChanged = (peer: string) => keyListeners.forEach((listener) => listener(peer))
  beforeEach(() => {
    setOpenPGPTrustView({
      getTrustState: () => ({ status: 'sealed' }), getOwnKeyConflict: () => null,
      getKeyDecisions: () => ({}), subscribeTrustView: () => () => {},
    }, { onConversationSecurityChanged: (listener) => { keyListeners.add(listener); return () => { keyListeners.delete(listener) } } })
    restoreStorage = installPhoneStorage({})
    lab.shared = null; lab.purgeFailures = 0; lab.reads = 0; lab.password = 'synthetic'; lab.sessionJid = 'bob@nse.invalid'; lab.materialError = null
    lab.token = null; lab.provisionError = null; lab.provisioned = []; lab.invalidated = []; lab.policy = []; lab.materials = []; lab.order = []; lab.hold = {}; lab.published = []; lab.revokeError = null; lab.generations.clear(); lab.stored = []
    restore = setPlatformForTesting({ shell: 'mobile', os: 'ios' })
    connectionStore.getState().setJid('bob@nse.invalid/fixture')
    useEncryptionSettingsStore.setState({ openpgpEnabled: true })
    useIOSPreviewSettingsStore.getState().setAccount(null)
  })
  afterEach(async () => { stop?.(); stop = undefined; await purgeIOSNotificationPreviews(); resetIOSPolicyRetirementForTesting(); await restoreStorage(); restore(); setOpenPGPTrustView(null) })
  it('previews are on by default once OpenPGP is ready', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared).toMatchObject({ account: 'bob@nse.invalid', opt_in: true, peers }))
    expect(useIOSPreviewSettingsStore.getState().enabled).toBe(true)
    expect(lab.provisioned).toHaveLength(1)
  })
  it('a default-on account without OpenPGP never exports subkeys', async () => {
    useEncryptionSettingsStore.setState({ openpgpEnabled: false })
    stop = startIOSNotificationPreviews(client)
    for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0))
    expect(useIOSPreviewSettingsStore.getState().enabled).toBe(true)
    expect(lab.reads).toBe(0); expect(lab.shared).toBeNull()
  })
  it('an opted-out account never exports subkeys at startup, then on/off provisions and purges', async () => {
    localStorage.setItem('fluux-ios-ox-previews:bob@nse.invalid', '0')
    stop = startIOSNotificationPreviews(client)
    for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0))
    expect(lab.reads).toBe(0); expect(lab.shared).toBeNull()
    await setIOSNotificationPreviews(true)
    expect(lab.shared).toMatchObject({ account: 'bob@nse.invalid', opt_in: true, peers })
    await setIOSNotificationPreviews(false)
    expect(lab.shared).toBeNull()
  })
  it('account switch purges and loads the other account preference', async () => {
    localStorage.setItem('fluux-ios-ox-previews:other@nse.invalid', '0')
    stop = startIOSNotificationPreviews(client)
    await setIOSNotificationPreviews(true)
    connectionStore.getState().setJid('other@nse.invalid/fixture')
    await vi.waitFor(() => expect(lab.shared).toBeNull())
    expect(useIOSPreviewSettingsStore.getState().enabled).toBe(false)
    connectionStore.getState().setJid('bob@nse.invalid/fixture')
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    expect(useIOSPreviewSettingsStore.getState().enabled).toBe(true)
  })
  it('logout removes the capability and prevents later keyset events from restoring it', async () => {
    stop = startIOSNotificationPreviews(client)
    await setIOSNotificationPreviews(true)
    await purgeIOSNotificationPreviews()
    keysChanged('alice@nse.invalid')
    await Promise.resolve(); await Promise.resolve()
    expect(lab.shared).toBeNull()
  })
  it('key changes refresh the snapshot and unavailable identity purges it', async () => {
    stop = startIOSNotificationPreviews(client)
    await setIOSNotificationPreviews(true)
    const before = lab.reads
    keysChanged('bob@nse.invalid')
    await vi.waitFor(() => expect(lab.reads).toBeGreaterThan(before))
    useEncryptionSettingsStore.setState({ openpgpEnabled: false })
    await vi.waitFor(() => expect(lab.shared).toBeNull())
  })
  describe('a published snapshot across routine app activity', () => {
    // What the plugin reports; `loading` is a plugin that is starting or shut down.
    const plugin = { status: 'sealed', own: 'synthetic-own' as string | null, peers: peers as Record<string, { fingerprint: string; publicArmored: string }[]> }
    const reporting = { e2ee: { getPlugin: () => ({ getOwnFingerprint: () => plugin.own, notificationVerifierSnapshot: () => plugin.status === 'sealed' && plugin.own ? plugin.peers : null }) } } as unknown as XMPPClient
    const settled = async () => { for (let i = 0; i < 10; i++) await new Promise(done => setTimeout(done, 0)) }
    const published = async () => {
      stop = startIOSNotificationPreviews(reporting)
      await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
      await settled()
      lab.order = []
    }
    beforeEach(() => {
      Object.assign(plugin, { status: 'sealed', own: 'synthetic-own', peers })
      setOpenPGPTrustView({
        getTrustState: () => ({ status: plugin.status as 'sealed' }), getOwnKeyConflict: () => null,
        getKeyDecisions: () => ({}), subscribeTrustView: () => () => {},
      }, { onConversationSecurityChanged: (listener) => { keyListeners.add(listener); return () => { keyListeners.delete(listener) } } })
    })
    it('stays while the layout remounts and OpenPGP is still loading', async () => {
      await published()
      stop?.(); await settled()
      expect(lab.shared?.account).toBe('bob@nse.invalid')
      Object.assign(plugin, { status: 'uninitialized', own: null })
      stop = startIOSNotificationPreviews(reporting)
      await settled()
      expect(lab.shared?.account).toBe('bob@nse.invalid')
      expect(lab.order.filter(step => step.startsWith('snapshot:'))).toEqual([])
    })
    it('stays while the client is disconnected and has no address', async () => {
      await published()
      connectionStore.getState().setJid(null)
      await settled()
      expect(lab.shared?.account).toBe('bob@nse.invalid')
    })
    // Sign-out does not wait for a purge that fails, so whatever runs next has to finish it.
    it('is purged when the client disconnects after a sign-out that could not purge it', async () => {
      await published()
      lab.purgeFailures = 1
      await expect(purgeIOSNotificationPreviews()).rejects.toBe('keychain-unavailable')
      expect(lab.shared).not.toBeNull()
      connectionStore.getState().setJid(null)
      await vi.waitFor(() => expect(lab.shared).toBeNull())
    })
    it('is purged when the layout goes away after a sign-out that could not purge it', async () => {
      await published()
      lab.purgeFailures = 1
      await expect(purgeIOSNotificationPreviews()).rejects.toBe('keychain-unavailable')
      stop?.(); stop = undefined
      await vi.waitFor(() => expect(lab.shared).toBeNull())
    })
    it('is purged at the next sign-in, before OpenPGP loads, when every earlier attempt failed', async () => {
      await published()
      lab.purgeFailures = 3
      await expect(purgeIOSNotificationPreviews()).rejects.toBe('keychain-unavailable')
      connectionStore.getState().setJid(null)
      stop?.(); stop = undefined
      await vi.waitFor(() => expect(lab.purgeFailures).toBe(0))
      await settled()
      expect(lab.shared).not.toBeNull()
      Object.assign(plugin, { status: 'uninitialized', own: null })
      connectionStore.getState().setJid('other@nse.invalid/fixture')
      stop = startIOSNotificationPreviews(reporting)
      await vi.waitFor(() => expect(lab.shared).toBeNull())
    })
    it('is not purged again once the purge succeeded', async () => {
      await published()
      await purgeIOSNotificationPreviews()
      stop?.()
      lab.order = []
      stop = startIOSNotificationPreviews(reporting)
      await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
      expect(lab.order).not.toContain('snapshot:purge')
    })
    it('stays when the server cannot be reached to renew it', async () => {
      await published()
      lab.materialError = 'server-unreachable'
      keysChanged('alice@nse.invalid')
      await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().failure?.problem).toBe('server'))
      expect(lab.shared?.account).toBe('bob@nse.invalid')
    })
    it('stays until its replacement when a contact key is added', async () => {
      await published()
      plugin.peers = { ...peers, 'carol@nse.invalid': [{ fingerprint: 'carol-key', publicArmored: 'carol-public' }] }
      keysChanged('carol@nse.invalid')
      await vi.waitFor(() => expect(lab.shared).toMatchObject({ peers: plugin.peers }))
      expect(lab.order).not.toContain('snapshot:withdrawn')
      expect(lab.order).not.toContain('snapshot:revoke')
    })
    it('is withdrawn before anything else when a contact key is no longer used', async () => {
      await published()
      plugin.peers = {}
      keysChanged('alice@nse.invalid')
      await vi.waitFor(() => expect(lab.shared?.peers).toEqual({}))
      expect(lab.order[0]).toBe('snapshot:withdrawn')
    })
    it('is withdrawn when the own key changes', async () => {
      await published()
      plugin.own = 'another-own'
      keysChanged('bob@nse.invalid')
      await vi.waitFor(() => expect(lab.shared).toMatchObject({ own_fingerprint: 'another-own' }))
      expect(lab.order[0]).toBe('snapshot:withdrawn')
    })
    it.each(['compromised', 'awaiting-key'])('is withdrawn when the trust state is %s', async (status) => {
      await published()
      plugin.status = status
      keysChanged('bob@nse.invalid')
      await vi.waitFor(() => expect(lab.shared).toBeNull())
    })
    it('is withdrawn when the own key is deleted', async () => {
      await published()
      plugin.own = null
      keysChanged('bob@nse.invalid')
      await vi.waitFor(() => expect(lab.shared).toBeNull())
    })
    it('is withdrawn when OpenPGP is off at startup', async () => {
      await published()
      stop?.()
      useEncryptionSettingsStore.setState({ openpgpEnabled: false })
      plugin.status = 'uninitialized'
      stop = startIOSNotificationPreviews(reporting)
      await vi.waitFor(() => expect(lab.shared).toBeNull())
    })
    it.each(['key-unavailable', 'minimum-level', 'certificate-untrusted', 'Invalid account'])('is withdrawn when renewing it fails with %s', async (error) => {
      await published()
      lab.materialError = error
      keysChanged('alice@nse.invalid')
      await vi.waitFor(() => expect(lab.shared).toBeNull())
    })
  })
  it('flags enabled previews that have no fetch credential, and clears the flag once one exists', async () => {
    localStorage.setItem('fluux-ios-ox-previews:bob@nse.invalid', '1')
    lab.password = ''
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().missingCredential).toBe(true))
    expect(lab.shared).toBeNull()
    lab.password = 'synthetic'
    keysChanged('alice@nse.invalid')
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    expect(useIOSPreviewSettingsStore.getState().missingCredential).toBe(false)
  })
  it.each([
    ['credential', () => { lab.password = '' }],
    ['refused', () => { lab.provisionError = 'credential-refused' }],
    ['key', () => { lab.materialError = 'key-unavailable' }],
    ['server', () => { lab.materialError = 'server-unreachable' }],
    ['unavailable', () => { lab.materialError = 'Invalid account' }],
  ])('reports a %s failure, publishes nothing and keeps the choice to retry later', async (problem, arrange) => {
    localStorage.setItem('fluux-ios-ox-previews:bob@nse.invalid', '0')
    arrange()
    stop = startIOSNotificationPreviews(client)
    await expect(setIOSNotificationPreviews(true)).rejects.toMatchObject({ problem })
    expect(useIOSPreviewSettingsStore.getState().failure).toMatchObject({ problem })
    expect(lab.shared).toBeNull()
    expect(localStorage.getItem('fluux-ios-ox-previews:bob@nse.invalid')).toBe('1')
    expect(useIOSPreviewSettingsStore.getState().enabled).toBe(true)
  })
  it('keeps the native detail of an unavailable failure', async () => {
    lab.materialError = 'Notification preview keychain unavailable'
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().failure)
      .toEqual({ problem: 'unavailable', detail: 'Notification preview keychain unavailable' }))
  })
  const deferred = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }
  // The approved plan retires the old policy everywhere before anything republishes: the shared
  // snapshot (the extension's authority) first, then the native generation, then the new publication.
  it('revokes the snapshot, then updates the native floor, then publishes under the new generation', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    expect(lab.order.filter(step => step === 'policy' || step === 'material').slice(0, 2)).toEqual(['policy', 'material'])
    expect(lab.policy[0]).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: 0 })
    lab.order = []; lab.policy = []; lab.published = []
    const revoke = deferred(); const policy = deferred()
    lab.hold.revoke = revoke.promise; lab.hold.policy = policy.promise
    try {
    saveConnectionMinimum('bob@nse.invalid', 2)
    await vi.waitFor(() => expect(lab.order).toContain('snapshot:revoke'))
    // The native floor has not moved while the snapshot is still being revoked.
    expect(lab.order).toEqual(['snapshot:revoke'])
    revoke.release()
    await vi.waitFor(() => expect(lab.order).toContain('policy'))
    // Nothing is republished until the native floor has acknowledged the new generation.
    expect(lab.order).not.toContain('snapshot:publish')
    expect(lab.policy.at(-1)).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: 2 })
    policy.release()
    await vi.waitFor(() => expect(lab.published).toHaveLength(1))
    expect(lab.order.indexOf('snapshot:revoke')).toBeLessThan(lab.order.indexOf('policy'))
    expect(lab.order.indexOf('policy')).toBeLessThan(lab.order.indexOf('snapshot:publish'))
    expect(lab.published[0]).toMatchObject({ account: 'bob@nse.invalid', minimum: 2 })
    } finally { revoke.release(); policy.release() }
  })
  // The save itself is held back until the old authorities are gone: a floor persisted while the
  // old snapshot is still live would let the extension authenticate under the previous floor.
  it('persists a chosen floor only after the snapshot and native policy are retired', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    lab.order = []; lab.policy = []; lab.published = []
    const revoke = deferred()
    lab.hold.revoke = revoke.promise
    try {
      const commit = commitConnectionMinimum('bob@nse.invalid', 2)
      await vi.waitFor(() => expect(lab.order).toContain('snapshot:revoke'))
      expect(readConnectionMinimum('bob@nse.invalid')).toBe(0)
      revoke.release()
      await commit
      expect(readConnectionMinimum('bob@nse.invalid')).toBe(2)
      expect(lab.policy[0]).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: null })
      await vi.waitFor(() => expect(lab.published).toHaveLength(1))
      expect(lab.policy.at(-1)).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: 2 })
      expect(lab.published[0]).toMatchObject({ minimum: 2 })
    } finally { revoke.release() }
  })
  // The saved preference is keyed by the canonical account, so the native policy that retirement
  // drops must be keyed the same way, whatever spelling the sign-in form held.
  it('retires and reports the native policy under the canonical account for another spelling', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    lab.policy = []
    await commitConnectionMinimum('Bob@NSE.invalid./phone', 2)
    expect(lab.policy[0]).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: null })
    await vi.waitFor(() => expect(lab.policy.at(-1)).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: 2 }))
    expect(lab.policy.every(entry => entry.accountJid === 'bob@nse.invalid')).toBe(true)
  })
  // FLM-1219: the native policy owner derives its key without changing the address used for keys.
  it('publishes an internationalized account without rewriting the spelling used for keys', async () => {
    lab.sessionJid = 'Éloïse@BÜCHER.example'
    connectionStore.getState().setJid('Éloïse@BÜCHER.example/fixture')
    stop = startIOSNotificationPreviews({ e2ee: { getPlugin: () => ({ getOwnFingerprint: () => 'synthetic-own', notificationVerifierSnapshot: () => peers }) } } as unknown as XMPPClient)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('Éloïse@BÜCHER.example'))
    expect(lab.materials[0]).toMatchObject({ accountJid: 'Éloïse@BÜCHER.example' })
    expect(lab.policy[0]).toEqual({ accountJid: 'Éloïse@BÜCHER.example', minimumLevel: 0 })
  })
  // Native retirement is acknowledged before the floor is persisted: a save that outran it
  // would leave the old native generation eligible beside the new saved floor.
  it('does not persist the floor while the native retirement is unacknowledged', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    lab.policy = []
    const native = deferred()
    lab.hold.policy = native.promise
    try {
      const commit = commitConnectionMinimum('bob@nse.invalid', 2)
      await vi.waitFor(() => expect(lab.policy).toHaveLength(1))
      expect(readConnectionMinimum('bob@nse.invalid')).toBe(0)
      native.release()
      await commit
      expect(readConnectionMinimum('bob@nse.invalid')).toBe(2)
    } finally { native.release() }
  })
  // A token released by an earlier purge reports its account's floor on its own, outside the queue;
  // while a change is retiring that floor, the report must not give the old floor a new generation.
  it('does not let a detached report reinstall the floor being retired', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    lab.policy = []
    const purge = deferred(); const revoke = deferred()
    lab.hold.purge = purge.promise
    try {
      const purging = purgeIOSNotificationPreviews()
      await vi.waitFor(() => expect(lab.order).toContain('snapshot:purge'))
      lab.hold.revoke = revoke.promise
      const commit = commitConnectionMinimum('bob@nse.invalid', 2)
      purge.release()
      await purging
      // The retirement is still held at the revoke, so this report is the detached one.
      await vi.waitFor(() => expect(lab.policy).toContainEqual({ accountJid: 'bob@nse.invalid', minimumLevel: null }))
      revoke.release()
      await commit
      await vi.waitFor(() => expect(lab.policy.at(-1)?.minimumLevel).toBe(2))
      expect(lab.policy.filter(entry => entry.minimumLevel === 0)).toEqual([])
    } finally { purge.release(); revoke.release() }
  })
  it('refuses the change, leaving the floor as it was, when the snapshot cannot be revoked', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    lab.policy = []
    lab.revokeError = 'keychain-unavailable'
    await expect(commitConnectionMinimum('bob@nse.invalid', 2)).rejects.toBe('keychain-unavailable')
    expect(readConnectionMinimum('bob@nse.invalid')).toBe(0)
    // The native authority is retired although the snapshot's could not be confirmed, so the report
    // of the unchanged floor that follows starts a generation the earlier work does not hold.
    await vi.waitFor(() => expect(lab.policy.length).toBeGreaterThan(1))
    expect(lab.policy[0]).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: null })
    expect(lab.policy.slice(1).every(({ minimumLevel }) => minimumLevel === 0)).toBe(true)
  })
  // A floor saved by another window reaches the native helpers even when the snapshot cannot be revoked.
  it('reports a floor saved elsewhere although the snapshot cannot be revoked', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    lab.policy = []
    lab.revokeError = 'keychain-unavailable'
    saveConnectionMinimum('bob@nse.invalid', 2)
    await vi.waitFor(() => expect(lab.policy).toContainEqual({ accountJid: 'bob@nse.invalid', minimumLevel: 2 }))
    lab.revokeError = null
  })
  // A native retirement that fails leaves the earlier generation live, so the change is refused.
  it('refuses the change when the native retirement is rejected', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    const native = Promise.reject(new Error('policy-unavailable'))
    native.catch(() => {})
    lab.hold.policy = native
    try {
      await expect(commitConnectionMinimum('bob@nse.invalid', 2)).rejects.toThrow('policy-unavailable')
      expect(readConnectionMinimum('bob@nse.invalid')).toBe(0)
    } finally { lab.hold.policy = undefined }
  })
  // FLM-1001 retires queued helper work: a refresh still preparing when the floor changes must not
  // sign in afterwards under the generation the restored policy gets, while the fresh one does.
  it('does not provision for a refresh that was preparing when the floor changed', async () => {
    const material = deferred()
    lab.hold.material = material.promise
    try {
      stop = startIOSNotificationPreviews(client)
      await vi.waitFor(() => expect(lab.order).toContain('material'))
      await commitConnectionMinimum('bob@nse.invalid', 2)
      material.release()
      await vi.waitFor(() => expect(lab.shared).toMatchObject({ account: 'bob@nse.invalid', minimum: 2 }))
      for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0))
      expect(lab.provisioned).toHaveLength(1)
      expect(lab.provisioned[0].policyGeneration).toBe(lab.generations.get('bob@nse.invalid')!.id)
    } finally { material.release() }
  })
  // FLM-1219: replacing or forgetting the active pin retires work which has prepared material
  // but not yet handed a credential to the native provisioner.
  it('only provisions for fresh material after the native pin changes', async () => {
    const old = deferred()
    const provision = deferred()
    lab.hold.material = old.promise
    lab.hold.provision = provision.promise
    try {
      stop = startIOSNotificationPreviews(client)
      await vi.waitFor(() => expect(lab.materials).toHaveLength(1))
      await vi.waitFor(() => expect(pinEvents.size).toBe(1))
      const firstGeneration = lab.generations.get('bob@nse.invalid')!.id
      // Native retirement drops the policy before notifying the app of either edit.
      lab.generations.delete('bob@nse.invalid')
      lab.hold.material = undefined
      pinEvents.forEach(listener => listener({ payload: 'Bob@NSE.invalid' }))
      await vi.waitFor(() => expect(lab.provisioned).toHaveLength(1))
      old.release()
      await vi.waitFor(() => expect(lab.order.filter(step => step === 'token:read')).toHaveLength(2))
      provision.release()
      await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
      expect(lab.provisioned.map(args => args.policyGeneration)).toEqual([firstGeneration + 1])
    } finally { old.release(); provision.release() }
  })
  // The same rule once the command is already running: its token belongs to the retired authority.
  it('does not store a token issued to a sign-in that was retired while it ran', async () => {
    const provision = deferred()
    lab.hold.provision = provision.promise
    try {
      stop = startIOSNotificationPreviews(client)
      await vi.waitFor(() => expect(lab.provisioned).toHaveLength(1))
      lab.hold.provision = undefined
      await commitConnectionMinimum('bob@nse.invalid', 2)
      await vi.waitFor(() => expect(lab.stored).toHaveLength(1))
      provision.release()
      for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0))
      expect(lab.stored.map(token => token.token)).toEqual(['synthetic-token-2'])
      expect(lab.provisioned[1].policyGeneration).not.toBe(lab.provisioned[0].policyGeneration)
    } finally { provision.release() }
  })
  // The same rule for what a retired attempt answers: its refusal must not ask for a password
  // once the sign-in that followed it holds a working token.
  it('keeps a retired sign-in\u2019s late refusal out of the settings', async () => {
    const provision = deferred()
    lab.hold.provision = provision.promise
    try {
      stop = startIOSNotificationPreviews(client)
      await vi.waitFor(() => expect(lab.provisioned).toHaveLength(1))
      lab.hold.provision = undefined
      await commitConnectionMinimum('bob@nse.invalid', 2)
      await vi.waitFor(() => expect(lab.stored).toHaveLength(1))
      lab.provisionError = 'credential-refused'
      provision.release()
      for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0))
      expect(useIOSPreviewSettingsStore.getState().missingCredential).toBe(false)
    } finally { provision.release() }
  })
  // The settings are one store for every controller: a reply that arrives after its controller
  // unmounted, or during a floor change, must not report a failure over the current outcome.
  it.each(['a remounted controller', 'a floor change still retiring'])('publishes no failure for a reply held across %s', async (across) => {
    const provision = deferred()
    const revoke = deferred()
    let change: Promise<void> | undefined
    lab.hold.provision = provision.promise
    try {
      stop = startIOSNotificationPreviews(client)
      await vi.waitFor(() => expect(lab.provisioned).toHaveLength(1))
      lab.hold.provision = undefined
      if (across === 'a remounted controller') {
        stop()
        stop = startIOSNotificationPreviews(client)
        await vi.waitFor(() => expect(lab.stored).toHaveLength(1))
        await vi.waitFor(() => expect(lab.shared).not.toBeNull())
      } else {
        lab.hold.revoke = revoke.promise
        change = commitConnectionMinimum('bob@nse.invalid', 2)
      }
      lab.provisionError = 'server-unreachable'
      provision.release()
      for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0))
      expect(useIOSPreviewSettingsStore.getState().failure).toBeNull()
    } finally {
      lab.provisionError = null
      provision.release()
      revoke.release()
      await change
    }
  })
  // A released token's invalidation is queued helper work too, retired by a change that follows.
  it('drops a released token invalidation that a floor change overtook', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.stored).toHaveLength(1))
    const report = deferred()
    lab.policy = []
    lab.hold.policy = report.promise
    try {
      await purgeIOSNotificationPreviews()
      await vi.waitFor(() => expect(lab.policy).toHaveLength(1))
      lab.hold.policy = undefined
      await commitConnectionMinimum('bob@nse.invalid', 2)
      report.release()
      for (let i = 0; i < 5; i++) await new Promise(done => setTimeout(done, 0))
      expect(lab.invalidated).toEqual([])
    } finally { report.release(); lab.hold.policy = undefined }
  })
  // A refresh whose material was prepared under the old floor must not be published after the change.
  it('rejects a publication prepared before the floor change', async () => {
    const material = deferred()
    lab.hold.material = material.promise
    try {
      stop = startIOSNotificationPreviews(client)
      await vi.waitFor(() => expect(lab.order).toContain('material'))
      const commit = commitConnectionMinimum('bob@nse.invalid', 1)
      material.release()
      await commit
      await vi.waitFor(() => expect(lab.shared).toMatchObject({ account: 'bob@nse.invalid', minimum: 1 }))
      expect(lab.published.every(snapshot => snapshot.minimum === 1)).toBe(true)
    } finally { material.release() }
  })
  // Sign-in is where a person first changes the floor, before any chat screen has mounted the
  // preview controller; the retirement must not depend on it.
  it('retires the policy for a floor changed after the controller stopped', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    stop(); stop = undefined
    lab.order = []; lab.policy = []
    saveConnectionMinimum('bob@nse.invalid', 1)
    await vi.waitFor(() => expect(lab.policy.at(-1)).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: 1 }))
    expect(lab.order.indexOf('snapshot:revoke')).toBeLessThan(lab.order.indexOf('policy'))
  })
  // An unreadable saved floor must leave no earlier generation eligible and no assumption of none.
  it('drops the native policy when the saved floor cannot be read', async () => {
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    localStorage.setItem(`fluux:tls-minimum:${encodeURIComponent('bob@nse.invalid')}`, 'garbled')
    window.dispatchEvent(new Event('fluux:tls-minimum-changed'))
    await vi.waitFor(() => expect(lab.policy.at(-1)).toEqual({ accountJid: 'bob@nse.invalid', minimumLevel: null }))
  })
  it('does not show a locally retired attempt as a server problem', async () => {
    lab.materialError = 'policy-changed'
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().failure).toEqual({ problem: 'unavailable' }))
  })
  it('reports a floor the server cannot meet apart from an unreachable server', async () => {
    lab.materialError = 'minimum-level'
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().failure).toEqual({ problem: 'policy' }))
  })
  it('reports an untrusted certificate and an unsupported local floor apart from a server that was unreachable', async () => {
    lab.materialError = 'certificate-untrusted'
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().failure).toEqual({ problem: 'untrusted' }))
    stop()
    lab.materialError = 'minimum-unsupported'
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().failure).toEqual({ problem: 'unsupported' }))
  })
  it('records a failure of the automatic provisioning and clears it once a refresh succeeds', async () => {
    lab.materialError = 'server-unreachable'
    stop = startIOSNotificationPreviews(client)
    await vi.waitFor(() => expect(useIOSPreviewSettingsStore.getState().failure).toEqual({ problem: 'server' }))
    expect(localStorage.getItem('fluux-ios-ox-previews:bob@nse.invalid')).toBeNull()
    lab.materialError = null
    keysChanged('alice@nse.invalid')
    await vi.waitFor(() => expect(lab.shared?.account).toBe('bob@nse.invalid'))
    expect(useIOSPreviewSettingsStore.getState().failure).toBeNull()
  })
  it('activation issues the extension token once and the snapshot then needs no password', async () => {
    stop = startIOSNotificationPreviews(client)
    await setIOSNotificationPreviews(true)
    expect(lab.provisioned).toEqual([{ accountJid: 'bob@nse.invalid', policyGeneration: lab.generations.get('bob@nse.invalid')!.id, server: 'tls://127.0.0.1:15223', password: 'synthetic', userAgentId: 'synthetic-agent' }])
    expect(lab.token).toMatchObject({ account: 'bob@nse.invalid', userAgentId: 'synthetic-agent', token: 'synthetic-token' })
    lab.password = ''
    keysChanged('alice@nse.invalid')
    await vi.waitFor(() => expect(lab.shared).toMatchObject({ account: 'bob@nse.invalid', password: '' }))
    expect(lab.provisioned).toHaveLength(1)
    expect(useIOSPreviewSettingsStore.getState().missingCredential).toBe(false)
  })
  it('turning previews off has the server invalidate the released extension token', async () => {
    stop = startIOSNotificationPreviews(client)
    await setIOSNotificationPreviews(true)
    await setIOSNotificationPreviews(false)
    await vi.waitFor(() => expect(lab.invalidated).toEqual([{
      accountJid: 'bob@nse.invalid', policyGeneration: lab.generations.get('bob@nse.invalid')!.id,
      server: 'tls://127.0.0.1:15223', userAgentId: 'synthetic-agent', token: 'synthetic-token',
    }]))
  })
  it('logout has the server invalidate the released extension token', async () => {
    stop = startIOSNotificationPreviews(client)
    await setIOSNotificationPreviews(true)
    await purgeIOSNotificationPreviews()
    await vi.waitFor(() => expect(lab.invalidated).toHaveLength(1))
    expect(lab.token).toBeNull()
  })
  it('web and desktop hosts never write or export notification secrets', async () => {
    restore(); restore = setPlatformForTesting({ shell: 'web', os: 'ios' })
    stop = startIOSNotificationPreviews(client)
    await setIOSNotificationPreviews(true)
    expect(lab.reads).toBe(0); expect(lab.shared).toBeNull()
  })
})
