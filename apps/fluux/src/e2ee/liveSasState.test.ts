import { describe, expect, it } from 'vitest'
import type { SasSession } from '@fluux/sdk'
import { authenticatedSasIdentity, initialLiveSasState, liveSasReducer } from './liveSasState'

const fingerprint = 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2'
const session: SasSession = {
  id: '0123456789abcdef0123456789abcdef', peer: 'bob@example.com', role: 'initiator',
  state: 'requested', protocolId: 'openpgp', ownFingerprint: 'BAF0DF7BE3E7B61C891E7FEB3E37798300000001',
  peerFingerprint: '', peerIdentityId: '',
}
const authenticated: SasSession = {
  ...session, state: 'code', peerFingerprint: fingerprint, peerIdentityId: fingerprint,
  code: { mine: '7223', theirs: '3847' },
}
const begin = () => liveSasReducer(initialLiveSasState, { type: 'begin', peer: session.peer, fingerprint })
const bind = (state = begin()) => liveSasReducer(state, { type: 'bind', token: state.token!, session })

// Intent: the approved live-verification dialog saves only the current authenticated key.
describe('live SAS dialog lifecycle', () => {
  it('accepts an authenticated full fingerprint and returns its identity id', () => {
    const state = bind()
    const next = liveSasReducer(state, { type: 'transition', token: state.token!, session: authenticated })
    expect(next.phase).toBe('code')
    expect(authenticatedSasIdentity(next)).toBe(fingerprint)
  })

  it('accepts a complete v6 OpenPGP fingerprint', () => {
    const v6 = '8D8F43A4CD15E4045B657DD29CADCBA2B9E7F4945D63309C0CE03B3DC2A7FC9F'
    const starting = liveSasReducer(initialLiveSasState, { type: 'begin', peer: session.peer, fingerprint: v6 })
    const state = bind(starting)
    const next = liveSasReducer(state, { type: 'transition', token: state.token!, session: { ...authenticated, peerFingerprint: v6, peerIdentityId: v6 } })
    expect(authenticatedSasIdentity(next)).toBe(v6)
  })

  it('uses a fresh token for an accepted incoming request', () => {
    const incoming: SasSession = { ...authenticated, role: 'responder', state: 'incoming', code: undefined }
    const first = bind()
    const accepting = liveSasReducer(first, { type: 'begin', peer: incoming.peer, fingerprint })
    const bound = liveSasReducer(accepting, { type: 'bind', token: accepting.token!, session: incoming })
    const old = liveSasReducer(bound, { type: 'transition', token: first.token!, session: authenticated })
    const code = liveSasReducer(old, { type: 'transition', token: accepting.token!, session: { ...authenticated, role: 'responder' } })
    expect(authenticatedSasIdentity(old)).toBeNull()
    expect(authenticatedSasIdentity(code)).toBe(fingerprint)
  })

  it('refuses a different full fingerprint even when its prefix matches', () => {
    const state = bind()
    const next = liveSasReducer(state, { type: 'transition', token: state.token!, session: { ...authenticated, peerFingerprint: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B3' } })
    expect(next.phase).toBe('ended')
    expect(authenticatedSasIdentity(next)).toBeNull()
  })

  it('never authorizes a code without the authenticated identity id', () => {
    const state = bind()
    const next = liveSasReducer(state, { type: 'transition', token: state.token!, session: { ...authenticated, peerIdentityId: '' } })
    expect(authenticatedSasIdentity(next)).toBeNull()
    expect(next.phase).toBe('ended')
  })

  it('matches full fingerprints when the displayed one is grouped', () => {
    const grouped = liveSasReducer(initialLiveSasState, { type: 'begin', peer: session.peer, fingerprint: 'A1B2 C3D4 E5F6 A1B2 C3D4 E5F6 A1B2 C3D4 E5F6 A1B2' })
    const state = bind(grouped)
    const next = liveSasReducer(state, { type: 'transition', token: state.token!, session: authenticated })
    expect(authenticatedSasIdentity(next)).toBe(fingerprint)
  })

  it('buffers an authenticated transition that arrives before start resolves', () => {
    const state = begin()
    const pending = liveSasReducer(state, { type: 'transition', token: state.token!, session: authenticated })
    const bound = liveSasReducer(pending, { type: 'bind', token: state.token!, session })
    expect(authenticatedSasIdentity(bound)).toBe(fingerprint)
  })

  it('ignores another session even when it arrives under the current token', () => {
    const state = bind()
    const other = liveSasReducer(state, { type: 'transition', token: state.token!, session: { ...authenticated, id: 'fedcba9876543210fedcba9876543210' } })
    expect(other.phase).toBe('waiting')
    expect(authenticatedSasIdentity(other)).toBeNull()
  })

  it('ignores a late transition from an earlier attempt', () => {
    const first = bind()
    const next = liveSasReducer(first, { type: 'begin', peer: session.peer, fingerprint })
    const late = liveSasReducer(next, { type: 'transition', token: first.token!, session: authenticated })
    expect(late.phase).toBe('starting')
    expect(late.pending).toHaveLength(0)
    expect(authenticatedSasIdentity(late)).toBeNull()
  })

  it('invalidates an attempt closed while start is unresolved', () => {
    const state = begin()
    const closed = liveSasReducer(state, { type: 'close' })
    const late = liveSasReducer(closed, { type: 'bind', token: state.token!, session: authenticated })
    expect(late.phase).toBe('idle')
    expect(authenticatedSasIdentity(late)).toBeNull()
  })

  it('does not replace authenticated data with a duplicate transition', () => {
    const state = bind()
    const code = liveSasReducer(state, { type: 'transition', token: state.token!, session: authenticated })
    const duplicate = liveSasReducer(code, { type: 'transition', token: state.token!, session: { ...authenticated, peerIdentityId: 'different-key' } })
    expect(authenticatedSasIdentity(duplicate)).toBe(fingerprint)
  })

  it('does not revive a session after a timeout, even when code arrives late', () => {
    const state = bind()
    const ended = liveSasReducer(state, { type: 'transition', token: state.token!, session: { ...session, state: 'ended', endReason: 'expired' } })
    const late = liveSasReducer(ended, { type: 'transition', token: state.token!, session: authenticated })
    expect(late.phase).toBe('ended')
    expect(authenticatedSasIdentity(late)).toBeNull()
  })

  it('fails closed when too many transitions arrive before binding', () => {
    let state = begin()
    const token = state.token!
    state = liveSasReducer(state, { type: 'transition', token, session: { ...session, state: 'ended', endReason: 'expired' } })
    for (let count = 0; count < 32; count++) {
      state = liveSasReducer(state, { type: 'transition', token, session: authenticated })
    }
    state = liveSasReducer(state, { type: 'bind', token, session: authenticated })
    expect(state.phase).toBe('ended')
    expect(authenticatedSasIdentity(state)).toBeNull()
  })

  it('ignores a stale waiting transition after an answer', () => {
    const state = bind()
    const answered = liveSasReducer(state, { type: 'transition', token: state.token!, session: { ...session, state: 'answered' } })
    const stale = liveSasReducer(answered, { type: 'transition', token: state.token!, session })
    expect(stale.session?.state).toBe('answered')
  })

  it('does not bind another contact with the same session id', () => {
    const state = begin()
    const other = liveSasReducer(state, { type: 'bind', token: state.token!, session: { ...authenticated, peer: 'mallory@example.com' } })
    expect(other.phase).toBe('starting')
    expect(other.sessionId).toBeNull()
    expect(authenticatedSasIdentity(other)).toBeNull()
  })
})
