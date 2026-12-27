import type { SasSession } from '@fluux/sdk'

type Phase = 'idle' | 'starting' | 'waiting' | 'code' | 'ended'

export interface LiveSasState {
  generation: number
  token: number | null
  phase: Phase
  fingerprint: string
  peer: string
  sessionId: string | null
  session: SasSession | null
  pending: readonly SasSession[]
}

export type LiveSasAction =
  | { type: 'begin'; fingerprint: string; peer: string }
  | { type: 'close' }
  | { type: 'bind'; token: number; session: SasSession }
  | { type: 'transition'; token: number; session: SasSession }

export const initialLiveSasState: LiveSasState = {
  generation: 0, token: null, phase: 'idle', fingerprint: '', peer: '', sessionId: null, session: null, pending: [],
}

function canonicalFingerprint(value: string): string {
  return value.replace(/[\s:_-]/g, '').toUpperCase()
}

function applySession(state: LiveSasState, session: SasSession): LiveSasState {
  if (state.phase === 'ended' || session.id !== state.sessionId || session.peer.toLowerCase() !== state.peer || session.protocolId !== 'openpgp') return state
  if (session.state === 'ended') return { ...state, phase: 'ended', session, pending: [] }
  if (state.phase === 'code') return state
  if (state.session?.state === 'answered' && (session.state === 'requested' || session.state === 'incoming')) return state
  if (session.state === 'code') {
    const fingerprint = canonicalFingerprint(session.peerFingerprint)
    if (!/^(?:[0-9A-F]{40}|[0-9A-F]{64})$/.test(fingerprint) || fingerprint !== state.fingerprint || !session.peerIdentityId || !session.code || !/^\d{4}$/.test(session.code.mine) || !/^\d{4}$/.test(session.code.theirs)) {
      return { ...state, phase: 'ended', session, pending: [] }
    }
    return { ...state, phase: 'code', session, pending: [] }
  }
  return { ...state, phase: 'waiting', session }
}

/** A generation belongs to one attempt, including the time before its SDK session id is known. */
export function liveSasReducer(state: LiveSasState, action: LiveSasAction): LiveSasState {
  if (action.type === 'begin') {
    const generation = state.generation + 1
    return { ...initialLiveSasState, generation, token: generation, phase: 'starting', fingerprint: canonicalFingerprint(action.fingerprint), peer: action.peer.toLowerCase() }
  }
  if (action.type === 'close') return { ...initialLiveSasState, generation: state.generation + 1 }
  if (action.token !== state.token || state.token === null || state.phase === 'ended') return state
  if (action.type === 'bind') {
    if (state.sessionId !== null || action.session.peer.toLowerCase() !== state.peer || action.session.protocolId !== 'openpgp') return state
    const bound = applySession({ ...state, sessionId: action.session.id }, action.session)
    return state.pending.reduce(applySession, { ...bound, pending: [] })
  }
  if (state.sessionId === null) {
    if (action.session.peer.toLowerCase() !== state.peer) return state
    // Discarding an earlier end event could make a later code appear valid.
    if (state.pending.length >= 32) return { ...state, phase: 'ended', session: null, pending: [] }
    return { ...state, pending: [...state.pending, action.session] }
  }
  return applySession(state, action.session)
}

export function authenticatedSasIdentity(state: LiveSasState): string | null {
  return state.phase === 'code' && state.token !== null ? state.session?.peerIdentityId ?? null : null
}
