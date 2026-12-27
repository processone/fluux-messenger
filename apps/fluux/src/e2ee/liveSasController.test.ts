import { describe, expect, it, vi } from 'vitest'
import type { SasSession } from '@fluux/sdk'
import { LiveSasController } from './liveSasController'

const fingerprint = 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2'
const request: SasSession = {
  id: '0123456789abcdef0123456789abcdef', peer: 'bob@example.com', role: 'initiator',
  state: 'requested', protocolId: 'openpgp', ownFingerprint: 'BAF0DF7BE3E7B61C891E7FEB3E37798300000001',
  peerFingerprint: '', peerIdentityId: '',
}
const code: SasSession = { ...request, state: 'code', peerFingerprint: fingerprint, peerIdentityId: fingerprint, code: { mine: '7223', theirs: '3847' } }

function harness() {
  let listener: ((session: SasSession) => void) | null = null
  let current: SasSession | null = null
  let resolve!: (session: SasSession) => void
  const started = new Promise<SasSession>((done) => { resolve = done })
  const manager = {
    onSasSession: (callback: (session: SasSession) => void) => { listener = callback; return () => { listener = null } },
    startSasCheck: vi.fn(() => started),
    acceptSasCheck: vi.fn(async () => {}),
    cancelSasCheck: vi.fn(async () => {}),
    releaseSasCheck: vi.fn(() => { current = null }),
    getSasCheck: vi.fn(() => current),
    setIdentityTrust: vi.fn(async () => {}),
  }
  const emit = (session: SasSession) => { current = session.state === 'ended' ? null : session; listener?.(session) }
  return { manager, emit, resolve, controller: new LiveSasController(manager, request.peer, fingerprint) }
}

// Intent: the approved live-verification dialog must not save a different or expired key.
describe('live SAS SDK lifecycle', () => {
  it('retains a code emitted before start returns and saves its authenticated key', async () => {
    const h = harness()
    const starting = h.controller.start()
    h.emit(request)
    h.emit(code)
    h.resolve(request)
    await starting
    expect(h.controller.getState().phase).toBe('code')
    await h.controller.saveAuthenticated('3847', true)
    expect(h.manager.setIdentityTrust).toHaveBeenCalledExactlyOnceWith('openpgp', request.peer, fingerprint, 'verified')
    expect(h.controller.getState().phase).toBe('idle')
  })

  it('accepts a contact request and saves its authenticated key', async () => {
    const h = harness()
    const incoming: SasSession = { ...code, role: 'responder', state: 'incoming', code: undefined }
    await h.controller.accept(incoming)
    h.emit({ ...code, role: 'responder' })
    await h.controller.saveAuthenticated('3847', true)
    expect(h.manager.acceptSasCheck).toHaveBeenCalledExactlyOnceWith(request.peer, request.id)
    expect(h.manager.setIdentityTrust).toHaveBeenCalledExactlyOnceWith('openpgp', request.peer, fingerprint, 'verified')
  })

  it('does not save until both halves are confirmed', async () => {
    const h = harness()
    const starting = h.controller.start()
    h.resolve(request)
    await starting
    h.emit(code)
    await expect(h.controller.saveAuthenticated('0000', true)).rejects.toThrow('did not complete')
    await expect(h.controller.saveAuthenticated('3847', false)).rejects.toThrow('did not complete')
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })

  it('cancels a late start after the dialog closes', async () => {
    const h = harness()
    const starting = h.controller.start()
    h.emit(request)
    h.controller.close()
    h.resolve(request)
    await starting
    expect(h.manager.cancelSasCheck).toHaveBeenCalledExactlyOnceWith(request.peer, request.id)
    expect(h.controller.getState().phase).toBe('idle')
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })

  it('refuses to save after the SDK expires a displayed code', async () => {
    const h = harness()
    const starting = h.controller.start()
    h.resolve(request)
    await starting
    h.emit(code)
    h.emit({ ...request, state: 'ended', endReason: 'expired' })
    await expect(h.controller.saveAuthenticated('3847', true)).rejects.toThrow('did not complete')
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })

  it('does not save a key whose full fingerprint differs', async () => {
    const h = harness()
    const starting = h.controller.start()
    h.resolve(request)
    await starting
    h.emit({ ...code, peerFingerprint: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B3' })
    await expect(h.controller.saveAuthenticated('3847', true)).rejects.toThrow('did not complete')
    expect(h.manager.setIdentityTrust).not.toHaveBeenCalled()
  })
})
