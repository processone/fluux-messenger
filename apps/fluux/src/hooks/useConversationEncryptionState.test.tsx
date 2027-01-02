/**
 * The composer chip's hook reads the SDK's answer and nothing else (FLM-268,
 * piece 2). The rendered result for real OpenPGP data is pinned in
 * e2ee/encryptionRendering.test.tsx; these cases pin the mapping from each
 * SDK answer to the state the surfaces draw, and when the question is asked again.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import type { ConversationSecurity, PeerIdentity, PeerIdentityGroup } from '@fluux/sdk'
import { encryptionSendBlock, hasDowngradedKey, useConversationEncryptionState } from './useConversationEncryptionState'

vi.mock('@fluux/sdk', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  useConnectionStatus: vi.fn(),
  useXMPPContext: vi.fn(),
}))

import { E2EEPluginError, useConnectionStatus, useXMPPContext } from '@fluux/sdk'
import { setPlatformForTesting } from '@/platform'
import { useEncryptionSettingsStore } from '@/stores/encryptionSettingsStore'

const PEER = 'bob@example.com'
const OTHER = 'carol@example.com'

function identity(id: string, over: Partial<PeerIdentity> = {}): PeerIdentity {
  return { id, fingerprint: `FP${id}`, trust: 'tofu', usedForEncryption: true, allowedDecisions: ['verified'], ...over }
}

function group(identities: PeerIdentity[] = [identity('1')]): PeerIdentityGroup {
  return { protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true, identities }
}

function fakeManager(security: ConversationSecurity | (() => Promise<ConversationSecurity>), identities: PeerIdentity[] = [identity('1')]) {
  let listener: ((peer: string | null) => void) | null = null
  const manager = {
    getPlugin: vi.fn((): object | undefined => ({})),
    getConversationSecurity: vi.fn(typeof security === 'function' ? security : async () => security),
    listPeerIdentities: vi.fn(async (): Promise<PeerIdentityGroup[]> => [
      { protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true, identities },
    ]),
    onConversationSecurityChanged: vi.fn((cb: (peer: string | null) => void) => {
      listener = cb
      return () => { listener = null }
    }),
  }
  return { manager, emit: (peer: string | null) => act(async () => { listener?.(peer) }) }
}

function wire(opts: { manager?: unknown; online?: boolean; enabled?: boolean; omemo?: boolean }) {
  vi.mocked(useConnectionStatus).mockReturnValue({ status: opts.online === false ? 'offline' : 'online' } as never)
  vi.mocked(useXMPPContext).mockReturnValue({ client: { e2ee: opts.manager ?? null } } as never)
  useEncryptionSettingsStore.setState({ openpgpEnabled: opts.enabled ?? true, omemoEnabled: opts.omemo ?? false,
    omemoRegistered: !!opts.omemo, registrationError: null, omemoRegistrationError: null })
}

const encrypted = (over: Partial<Extract<ConversationSecurity, { kind: 'encrypted' }>> = {}): ConversationSecurity => ({
  kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'tofu', fingerprint: 'FP1', used: 1, verified: 0, waiting: 0, pending: 0, ...over,
})

async function stateFor(security: ConversationSecurity | (() => Promise<ConversationSecurity>), identities?: PeerIdentity[]) {
  const { manager } = fakeManager(security, identities)
  wire({ manager })
  const hook = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
  await waitFor(() => expect(hook.result.current.kind).not.toBe('checking'))
  return hook.result.current
}

describe('useConversationEncryptionState', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    return setPlatformForTesting({ shell: 'desktop', os: 'macos' })
  })

  it('subscribes to connection via the narrow useConnectionStatus', () => {
    wire({ manager: fakeManager(encrypted()).manager })
    renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    expect(useConnectionStatus).toHaveBeenCalled()
  })

  it.each([
    ['both protocol switches are off', { enabled: false }, 'chat'],
    ['the account is offline', { online: false }, 'chat'],
    ['it is a group chat', {}, 'groupchat'],
  ] as const)('stays disabled and asks nothing when %s', (_name, opts, type) => {
    const { manager } = fakeManager(encrypted())
    wire({ manager, ...opts })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, type))
    expect(result.current).toEqual({ kind: 'disabled' })
    expect(manager.getConversationSecurity).not.toHaveBeenCalled()
  })

  it('reports the selected OMEMO method when only OMEMO is enabled (FLM-1201 part 3)', async () => {
    const { manager } = fakeManager(encrypted({ protocolId: 'omemo:2', displayName: 'OMEMO 2' }))
    const device = { ...identity('1099'), fingerprint: '1a'.repeat(32) }
    manager.listPeerIdentities.mockResolvedValue([{ protocolId: 'omemo:2', displayName: 'OMEMO 2', inUse: true, identities: [device] }])
    wire({ manager, enabled: false, omemo: true })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toMatchObject({ kind: 'encrypted', protocolId: 'omemo:2', displayName: 'OMEMO 2' }))
  })

  it.each(['openpgp', 'omemo:2'])('keeps %s pending until registration and distinguishes a locked keychain', async protocol => {
    const { manager } = fakeManager({ kind: 'unsupported' })
    const pgp = protocol === 'openpgp'
    manager.getPlugin.mockReturnValue(undefined)
    wire({ manager, enabled: pgp, omemo: !pgp })
    useEncryptionSettingsStore.setState({ omemoRegistered: false })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await act(async () => {})
    expect(result.current.kind).toBe('checking')
    const failure = { kind: 'transient' as const, code: 'e2ee-keychain-refused' }
    await act(async () => {
      if (pgp) useEncryptionSettingsStore.getState().notifyPluginRegistrationFailed(failure)
      else useEncryptionSettingsStore.getState().setOmemoRegistration(false, failure)
    })
    expect(result.current).toMatchObject({ kind: 'listUnavailable', reason: 'keychain' })
    manager.getPlugin.mockReturnValue({})
    manager.getConversationSecurity.mockResolvedValue(encrypted({ protocolId: protocol }))
    await act(async () => {
      if (pgp) useEncryptionSettingsStore.getState().notifyPluginRegistered()
      else useEncryptionSettingsStore.getState().setOmemoRegistration(true)
    })
    expect(result.current).toMatchObject({ kind: 'encrypted', protocolId: protocol })
  })

  it.each([
    ['openpgp', 'e2ee-profile-busy', 'profile-busy'], ['omemo:2', 'e2ee-profile-busy', 'profile-busy'],
    ['openpgp', 'e2ee-keys-unconfirmed', 'keys-unconfirmed'], ['omemo:2', 'e2ee-keys-unconfirmed', 'keys-unconfirmed'],
  ])('says %s is off for %s', async (protocol, code, reason) => {
    const { manager } = fakeManager({ kind: 'unsupported' })
    const pgp = protocol === 'openpgp'
    manager.getPlugin.mockReturnValue(undefined)
    wire({ manager, enabled: pgp, omemo: !pgp })
    useEncryptionSettingsStore.setState({ omemoRegistered: false })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    const failure = { kind: 'transient' as const, code }
    await act(async () => {
      if (pgp) useEncryptionSettingsStore.getState().notifyPluginRegistrationFailed(failure)
      else useEncryptionSettingsStore.getState().setOmemoRegistration(false, failure)
    })
    expect(result.current).toMatchObject({ kind: 'listUnavailable', reason })
  })

  it('hides the previous security verdict until a fresh peer lookup settles', async () => {
    const { manager, emit } = fakeManager({ kind: 'unsupported' })
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).toBe('unsupported'))
    let resolve!: (security: ConversationSecurity) => void
    manager.getConversationSecurity.mockReturnValueOnce(new Promise(done => { resolve = done }))
    await emit(PEER)
    expect(result.current.kind).toBe('checking')
    await act(async () => { resolve(encrypted()) })
    expect(result.current.kind).toBe('encrypted')
  })

  it('rechecks the same peer after reconnecting with the same manager', async () => {
    const { manager } = fakeManager(encrypted({ trust: 'verified' }))
    wire({ manager })
    const { result, rerender } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).toBe('encrypted'))
    vi.mocked(useConnectionStatus).mockReturnValue({ status: 'reconnecting' } as never)
    rerender()
    expect(result.current.kind).toBe('checking')
    manager.getConversationSecurity.mockResolvedValueOnce({ kind: 'unsupported' })
    vi.mocked(useConnectionStatus).mockReturnValue({ status: 'online' } as never)
    rerender()
    expect(result.current.kind).toBe('checking')
    await waitFor(() => expect(result.current.kind).toBe('unsupported'))
  })

  it('stays disabled while no manager exists', () => {
    wire({ manager: null })
    expect(renderHook(() => useConversationEncryptionState(PEER, 'chat')).result.current).toEqual({ kind: 'disabled' })
  })

  it('reports checking until the SDK answers, then the encrypted state with the key to show', async () => {
    const { manager } = fakeManager(encrypted())
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    expect(result.current).toEqual({ kind: 'checking' })
    await waitFor(() => expect(result.current.kind).toBe('encrypted'))
    expect(result.current).toEqual({
      kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'tofu', fingerprint: 'FP1',
      identityId: '1', canVerify: true,
      groups: [{ protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true, identities: [identity('1')] }],
    })
    expect(manager.getConversationSecurity).toHaveBeenCalledWith({ kind: 'direct', peer: PEER })
  })

  it('blocks sending while P3 strategy selection is temporarily unavailable and allows retry', async () => {
    const { manager } = fakeManager(encrypted())
    manager.getConversationSecurity.mockRejectedValueOnce(
      new E2EEPluginError('transient', 'strategy-unavailable', 'Encryption plugins are changing'),
    )
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).toBe('listUnavailable'))
    const unavailable = result.current
    expect(unavailable).toMatchObject({ kind: 'listUnavailable', reason: 'strategy-unavailable' })
    expect(encryptionSendBlock(unavailable)).toBe('list-unavailable')
    if (unavailable.kind !== 'listUnavailable' || !unavailable.retry) throw new Error('Expected the retry state')
    act(unavailable.retry)
    await waitFor(() => expect(result.current.kind).toBe('encrypted'))
  })

  it('offers removing a verification, not verifying, for a verified one-key contact', async () => {
    const state = await stateFor(encrypted({ trust: 'verified', verified: 1 }), [identity('1', { trust: 'verified', allowedDecisions: ['tofu'] })])
    expect(state).toMatchObject({ kind: 'encrypted', trust: 'verified', canClearVerification: true })
    expect(state).not.toHaveProperty('canVerify')
  })

  it('offers no decision for a contact with several keys, and shows the first key', async () => {
    const state = await stateFor(
      encrypted({ used: 2, fingerprint: undefined, partlyVerified: true }),
      [identity('1', { allowedDecisions: [] }), identity('2', { allowedDecisions: [] })],
    )
    expect(state).toEqual({
      kind: 'encrypted', protocolId: 'openpgp', displayName: 'OpenPGP', trust: 'tofu', fingerprint: 'FP1', partlyVerified: true,
      groups: [{
        protocolId: 'openpgp', displayName: 'OpenPGP', inUse: true,
        identities: [identity('1', { allowedDecisions: [] }), identity('2', { allowedDecisions: [] })],
      }],
    })
  })

  it('carries the new-contact flag', async () => {
    expect(await stateFor(encrypted({ isNew: true }))).toMatchObject({ kind: 'encrypted', isNew: true })
  })

  it('maps keys that cannot receive messages to rejected, with each reason', async () => {
    const problems = [{ id: 'FPX', code: 'no_encryption_subkey', detail: 'no subkey' }]
    const { manager } = fakeManager({ kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems })
    const unused = { ...group(), inUse: false }
    manager.listPeerIdentities.mockResolvedValue([unused])
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toEqual({ kind: 'rejected', reasons: problems, groups: [unused] }))
  })

  it('maps no usable protocol to unsupported', async () => {
    expect(await stateFor({ kind: 'unsupported' })).toEqual({ kind: 'unsupported' })
  })

  const invalid = [{ id: 'FPX', code: 'invalid-key', detail: '' }]
  const listError = { retry: expect.any(Function) }
  const unusable = (problems: typeof invalid): ConversationSecurity => ({ kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems })
  const unreadable = () => { throw new Error('unreadable') }
  it.each<[string, ConversationSecurity, boolean, () => boolean, object]>([
    ['the contact’s history cannot be read', { kind: 'unsupported' }, false, unreadable, { kind: 'unsupported', listError }],
    ['the chosen method lists no key', unusable([]), true, () => true, { kind: 'unsupported', listError }],
    ['a rejected contact’s history cannot be read', unusable(invalid), false, unreadable,
      { kind: 'rejected', reasons: invalid, groups: [{ ...group(), inUse: false }], listError }],
    ['OpenPGP stays chosen beside a rejected certificate', unusable(invalid), true, () => true,
      { kind: 'rejected', reasons: invalid, groups: [group()], listError }],
  ])('offers a retry, not a confirmed block, when %s', async (_name, security, inUse, hasPriorTrust, expected) => {
    const { manager } = fakeManager(security)
    manager.getPlugin.mockReturnValue({ hasPriorTrust })
    manager.listPeerIdentities.mockResolvedValue([{ ...group(), inUse }])
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toEqual(expected))
  })

  it('claims no known key for a first contact whose only OMEMO device has an invalid key', async () => {
    const device = identity('1099', { trust: 'unknown', usedForEncryption: false, notUsedReason: 'invalid-key' })
    const omemo = { protocolId: 'omemo:2', displayName: 'OMEMO 2', inUse: true, identities: [device] }
    const { manager } = fakeManager({ kind: 'unusable', protocolId: 'omemo:2', displayName: 'OMEMO 2', problems: invalid })
    manager.listPeerIdentities.mockResolvedValue([omemo])
    wire({ manager, omemo: true })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toEqual({ kind: 'rejected', reasons: invalid, groups: [omemo] }))
  })

  it('reports plaintext immediately, then loads saved identities and retries an unavailable list', async () => {
    const { manager } = fakeManager({ kind: 'plaintextForced' })
    let finish!: (groups: PeerIdentityGroup[]) => void
    const pending = new Promise<PeerIdentityGroup[]>((resolve) => { finish = resolve })
    const saved = [{ ...group(), inUse: false, listUnavailable: true as const }]
    manager.listPeerIdentities.mockReturnValueOnce(pending).mockResolvedValue(saved)
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toMatchObject({ kind: 'plaintextForced', loading: true }))
    await act(async () => finish(saved))
    expect(result.current).toMatchObject({ kind: 'plaintextForced', groups: saved, listError: { retry: expect.any(Function) } })
    if (result.current.kind !== 'plaintextForced' || !result.current.listError) throw new Error('Expected retry')
    act(() => result.current.kind === 'plaintextForced' && result.current.listError?.retry())
    await waitFor(() => expect(manager.listPeerIdentities).toHaveBeenCalledTimes(2))
  })

  it('maps a locked own key to keyLocked and keeps the contact key for the tooltip', async () => {
    expect(await stateFor({ kind: 'locked', protocolId: 'openpgp', displayName: 'OpenPGP' }))
      .toEqual({ kind: 'keyLocked', fingerprint: 'FP1', groups: [group()] })
  })

  it('keeps the keys of a contact whose every key waits for a decision', async () => {
    const waiting = identity('1', { trust: 'unknown', usedForEncryption: false, notUsedReason: 'awaiting-decision', allowedDecisions: ['verified', 'tofu'] })
    expect(await stateFor({ kind: 'needsDecision', protocolId: 'openpgp', displayName: 'OpenPGP', waiting: 1, pending: 0 }, [waiting]))
      .toEqual({ kind: 'unsupported', needsDecision: true, protocolId: 'openpgp', waiting: 1, groups: [group([waiting])] })
  })

  it('counts the keys of a verified contact that wait for a decision while the others receive messages', async () => {
    const used = identity('1', { trust: 'verified', allowedDecisions: ['tofu', 'untrusted'] })
    const held = identity('2', { trust: 'unknown', usedForEncryption: false, notUsedReason: 'awaiting-decision', allowedDecisions: ['verified', 'tofu', 'untrusted'] })
    const state = await stateFor(encrypted({ trust: 'verified', verified: 1, waiting: 1 }), [used, held])
    expect(state).toMatchObject({ kind: 'encrypted', trust: 'verified', waiting: 1 })
    expect(encryptionSendBlock(state)).toBeNull()
  })

  it('blocks sending to a contact whose every key waits for a decision', async () => {
    const held = identity('1', { trust: 'unknown', usedForEncryption: false, notUsedReason: 'awaiting-decision', allowedDecisions: ['verified', 'tofu', 'untrusted'] })
    const state = await stateFor({ kind: 'needsDecision', protocolId: 'openpgp', displayName: 'OpenPGP', waiting: 1, pending: 0 }, [held])
    expect(encryptionSendBlock(state)).toBe('awaiting-decision')
  })

  it('blocks sending while the only key is offered a weaker version, and says so unless the keys could not be read', async () => {
    const downgraded = identity('1', { trust: 'verified', usedForEncryption: false, notUsedReason: 'protocol-downgrade', allowedDecisions: ['accept-downgrade', 'untrusted'] })
    const state = await stateFor({ kind: 'needsDecision', protocolId: 'openpgp', displayName: 'OpenPGP', waiting: 1, pending: 0 }, [downgraded])
    expect(encryptionSendBlock(state)).toBe('awaiting-decision')
    expect(hasDowngradedKey(state)).toBe(true)
    expect(hasDowngradedKey(await stateFor(encrypted({ waiting: 1 }), [identity('2'), downgraded]))).toBe(true)
    expect(hasDowngradedKey({ kind: 'listUnavailable', groups: [group([downgraded])], retry: () => {} })).toBe(false)
    expect(hasDowngradedKey({ kind: 'encrypted', protocolId: 'x', displayName: 'X', trust: 'tofu', groups: [{ ...group([downgraded]), inUse: false }] })).toBe(false)
    expect(hasDowngradedKey(await stateFor(encrypted()))).toBe(false)
  })

  // FLM-311: a key can wait for the protocol to finish preparing its trust
  // data rather than for the user; the send refusal says which.
  it('blocks sending with its own reason while every waiting key waits for the trust data instead', async () => {
    const pending = identity('1', { trust: 'unknown', usedForEncryption: false, notUsedReason: 'trust-pending', allowedDecisions: ['verified', 'tofu', 'untrusted'] })
    const held = identity('2', { trust: 'unknown', usedForEncryption: false, notUsedReason: 'awaiting-decision', allowedDecisions: ['verified', 'tofu', 'untrusted'] })
    const onlyPending = await stateFor({ kind: 'needsDecision', protocolId: 'openpgp', displayName: 'OpenPGP', waiting: 1, pending: 1 }, [pending])
    expect(onlyPending).toMatchObject({ kind: 'unsupported', needsDecision: true, waiting: 1, pending: 1 })
    expect(encryptionSendBlock(onlyPending)).toBe('trust-pending')
    const both = await stateFor({ kind: 'needsDecision', protocolId: 'openpgp', displayName: 'OpenPGP', waiting: 2, pending: 1 }, [pending, held])
    expect(encryptionSendBlock(both)).toBe('awaiting-decision')
  })

  it('blocks sending to a contact whose every key the user refused, and keeps the reasons', async () => {
    const refused = identity('1', { trust: 'untrusted', usedForEncryption: false, notUsedReason: 'distrusted', allowedDecisions: ['verified', 'tofu'] })
    const problems = [{ id: '1', code: 'distrusted', detail: '' }]
    const state = await stateFor({ kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems }, [refused])
    expect(state).toEqual({ kind: 'rejected', reasons: problems, groups: [group([refused])], distrusted: true })
    expect(encryptionSendBlock(state)).toBe('distrusted')
  })

  it('does not block sending for certificates that were rejected', async () => {
    const problems = [{ id: 'FPX', code: 'no_encryption_subkey', detail: 'no subkey' }]
    expect(encryptionSendBlock(await stateFor({ kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems }))).toBeNull()
  })

  it('keeps the reasons when the keys of a rejected contact cannot be listed', async () => {
    const problems = [{ id: 'FPX', code: 'no_encryption_subkey', detail: 'no subkey' }]
    const { manager } = fakeManager({ kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems })
    manager.listPeerIdentities.mockRejectedValue(new Error('boom'))
    wire({ manager })
    const hook = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(hook.result.current.kind).toBe('rejected'))
    // Which method is chosen is not known, nor what happens to messages.
    expect(hook.result.current).toEqual({ kind: 'rejected', reasons: problems, listError: { retry: expect.any(Function) } })
  })

  it('reports a failed question as a list error that asks again when retried', async () => {
    const { manager } = fakeManager(encrypted())
    manager.getConversationSecurity.mockRejectedValueOnce(new Error('boom'))
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toMatchObject({ kind: 'unsupported', listError: { retry: expect.any(Function) } }))
    act(() => { (result.current as { listError: { retry: () => void } }).listError.retry() })
    await waitFor(() => expect(result.current.kind).toBe('encrypted'))
    expect(manager.getConversationSecurity).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['encrypted', encrypted(), { kind: 'encrypted', trust: 'tofu', fingerprint: 'FP1' }],
    ['locked', { kind: 'locked', protocolId: 'openpgp', displayName: 'OpenPGP' } as ConversationSecurity, { kind: 'keyLocked' }],
  ])('keeps a %s conversation as it is when its keys cannot be listed, and offers a retry', async (_name, security, expected) => {
    const { manager } = fakeManager(security)
    manager.listPeerIdentities.mockResolvedValue([])
    wire({ manager })
    const hook = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(hook.result.current.kind).not.toBe('checking'))
    expect(hook.result.current).toMatchObject({ ...expected, listError: { retry: expect.any(Function) } })
  })

  it('keeps protective rendering without confirming a conflicting method (FLM-1201 part 3)', async () => {
    const { manager } = fakeManager(encrypted({ protocolId: 'omemo:2', displayName: 'OMEMO 2' }))
    manager.listPeerIdentities.mockResolvedValue([
      { ...group(), protocolId: 'omemo:2', displayName: 'OMEMO 2', inUse: false },
      group(),
    ])
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toMatchObject({
      kind: 'encrypted', protocolId: 'omemo:2', listError: { retry: expect.any(Function) },
    }))
  })

  // FLM-1201 part 5: a denied device-list read does not reject the saved keys or allow plaintext.
  it('keeps sending blocked and retries the unavailable route independently of saved trust', async () => {
    const { manager } = fakeManager({
      kind: 'unusable', protocolId: 'omemo:2', displayName: 'OMEMO 2',
      problems: [{ id: '2065886932', code: 'list-unavailable', detail: '' }],
    })
    const saved = [{ ...group([identity('2065886932', { trust: 'verified', usedForEncryption: false })]), protocolId: 'omemo:2' }]
    manager.listPeerIdentities.mockResolvedValue(saved)
    wire({ manager, omemo: true })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).not.toBe('checking'))
    const unavailable = result.current
    expect(unavailable).toMatchObject({ kind: 'listUnavailable', groups: saved })
    expect(encryptionSendBlock(unavailable)).toBe('list-unavailable')
    if (unavailable.kind !== 'listUnavailable' || !unavailable.retry) throw new Error('device list was not reported unavailable')

    manager.getConversationSecurity.mockResolvedValueOnce(encrypted({ protocolId: 'omemo:2', displayName: 'OMEMO 2', trust: 'verified' }))
    act(unavailable.retry)
    await waitFor(() => expect(result.current).toMatchObject({ kind: 'encrypted', trust: 'verified' }))
    expect(encryptionSendBlock(result.current)).toBeNull()
  })

  // FLM-1201 part 5: an earlier successful read cannot authorize an upload after a later denial.
  it('blocks a route when its identity read fails after the aggregate read succeeds', async () => {
    const { manager } = fakeManager(encrypted({ protocolId: 'omemo:2', displayName: 'OMEMO 2', trust: 'verified' }))
    const saved = [{ ...group([identity('2065886932', { trust: 'verified', usedForEncryption: false })]),
      protocolId: 'omemo:2', inUse: false, listUnavailable: true as const }]
    manager.listPeerIdentities.mockResolvedValue(saved)
    wire({ manager, omemo: true })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).not.toBe('checking'))
    expect(encryptionSendBlock(result.current)).toBe('list-unavailable')
    expect(result.current).toMatchObject({ kind: 'listUnavailable', groups: saved })
  })

  it('does not block a verified OpenPGP route when the nonselected OMEMO list is unavailable (FLM-1201)', async () => {
    const { manager } = fakeManager(encrypted({ trust: 'verified' }))
    manager.listPeerIdentities.mockResolvedValue([group(), {
      ...group(), protocolId: 'omemo:2', inUse: false, listUnavailable: true as const,
    }])
    wire({ manager, omemo: true })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).not.toBe('checking'))
    expect(result.current).toMatchObject({ kind: 'encrypted', protocolId: 'openpgp' })
    expect(encryptionSendBlock(result.current)).toBeNull()
  })

  it('offers a retry on another method whose keys could not be read, and keeps the encrypted route', async () => {
    const { manager } = fakeManager(encrypted())
    const unread = { protocolId: 'omemo:2', displayName: 'OMEMO', inUse: false, listUnavailable: true as const, identities: [] }
    manager.listPeerIdentities.mockResolvedValue([unread, group()])
    wire({ manager, omemo: true })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).toBe('encrypted'))
    expect(result.current).toMatchObject({ protocolId: 'openpgp', groups: [{ ...unread, retry: expect.any(Function) }, group()] })
    expect(result.current).not.toHaveProperty('listError')
  })

  it.each<[string, ConversationSecurity, object | undefined, object | null, object]>([
    ['lists no usable keys', { kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems: [] }, {}, null, { kind: 'unsupported' }],
    ['is still starting', { kind: 'unsupported', listUnavailable: true }, undefined, null, { kind: 'checking' }],
    ['could not start', { kind: 'unsupported', listUnavailable: true }, undefined, { kind: 'transient', code: 'x' }, { kind: 'listUnavailable', reason: 'registration' }],
  ])('keeps the retry for OMEMO keys that could not be read while OpenPGP %s', async (_name, security, plugin, registrationError, expected) => {
    const { manager } = fakeManager(security)
    manager.getPlugin.mockReturnValue(plugin)
    manager.listPeerIdentities.mockResolvedValue([{ protocolId: 'omemo:2', displayName: 'OMEMO', inUse: false, listUnavailable: true, identities: [] }])
    wire({ manager, omemo: true })
    useEncryptionSettingsStore.setState({ registrationError } as never)
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current).toMatchObject({ ...expected, listError: { retry: expect.any(Function) } }))
  })

  it('reports keys the SDK could not read as a list error, not as a rejected certificate', async () => {
    const state = await stateFor({ kind: 'unusable', protocolId: 'openpgp', displayName: 'OpenPGP', problems: [{ id: '', code: 'listing-failed', detail: '' }] })
    // The conversation is still encrypted: attachments must not fall back to plaintext.
    expect(state).toMatchObject({ kind: 'encrypted', protocolId: 'openpgp', groups: [], listError: { retry: expect.any(Function) } })
  })

  it('asks again when the manager reports this peer, or everyone, and ignores another peer', async () => {
    const { manager, emit } = fakeManager(encrypted())
    wire({ manager })
    const { result } = renderHook(() => useConversationEncryptionState(PEER, 'chat'))
    await waitFor(() => expect(result.current.kind).toBe('encrypted'))
    const asked = () => manager.getConversationSecurity.mock.calls.length
    const before = asked()
    await emit(OTHER)
    expect(asked()).toBe(before)
    manager.getConversationSecurity.mockResolvedValueOnce(encrypted({ trust: 'verified', verified: 1 }))
    await emit(PEER)
    await waitFor(() => expect(asked()).toBe(before + 1))
    await waitFor(() => expect(result.current).toMatchObject({ trust: 'verified' }))
    await emit(null)
    await waitFor(() => expect(asked()).toBe(before + 2))
  })

  it('shows checking, not the previous contact, after switching conversation', async () => {
    const { manager } = fakeManager(encrypted())
    wire({ manager })
    const { result, rerender } = renderHook(({ jid }) => useConversationEncryptionState(jid, 'chat'), { initialProps: { jid: PEER } })
    await waitFor(() => expect(result.current.kind).toBe('encrypted'))
    manager.getConversationSecurity.mockImplementationOnce(() => new Promise(() => {}))
    rerender({ jid: OTHER })
    expect(result.current).toEqual({ kind: 'checking' })
  })

  it('drops an answer that arrives after the conversation changed', async () => {
    let release: (s: ConversationSecurity) => void = () => {}
    const { manager } = fakeManager(() => new Promise<ConversationSecurity>((r) => { release = r }))
    wire({ manager })
    const { result, rerender } = renderHook(({ jid }) => useConversationEncryptionState(jid, 'chat'), { initialProps: { jid: PEER } })
    manager.getConversationSecurity.mockImplementationOnce(() => new Promise(() => {}))
    rerender({ jid: OTHER })
    await act(async () => { release(encrypted()) })
    expect(result.current).toEqual({ kind: 'checking' })
  })
})
