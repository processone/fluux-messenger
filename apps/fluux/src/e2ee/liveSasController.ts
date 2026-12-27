import type { E2EEManager, SasSession } from '@fluux/sdk'
import { authenticatedSasIdentity, initialLiveSasState, liveSasReducer, type LiveSasAction, type LiveSasState } from './liveSasState'

type Manager = Pick<E2EEManager, 'onSasSession' | 'startSasCheck' | 'acceptSasCheck' | 'cancelSasCheck' | 'releaseSasCheck' | 'getSasCheck' | 'setIdentityTrust'>

export class LiveSasController {
  private state: LiveSasState = initialLiveSasState
  private unsubscribe: (() => void) | null = null
  private listeners = new Set<(state: LiveSasState) => void>()
  private saving = false

  constructor(private readonly manager: Manager, private readonly peer: string, private readonly fingerprint: string) {}

  getState(): LiveSasState { return this.state }

  subscribe(listener: (state: LiveSasState) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private apply(action: LiveSasAction): LiveSasState {
    const next = liveSasReducer(this.state, action)
    if (next !== this.state) {
      this.state = next
      for (const listener of this.listeners) listener(next)
    }
    return next
  }

  private begin(): number {
    if (this.state.token !== null) throw new Error('A key check is already open')
    const token = this.apply({ type: 'begin', peer: this.peer, fingerprint: this.fingerprint }).token!
    this.unsubscribe = this.manager.onSasSession((session) => this.apply({ type: 'transition', token, session }))
    return token
  }

  async start(): Promise<void> {
    const token = this.begin()
    try {
      const session = await this.manager.startSasCheck('openpgp', this.peer)
      if (this.state.token !== token) {
        await this.manager.cancelSasCheck(session.peer, session.id)
        return
      }
      const bound = this.apply({ type: 'bind', token, session })
      if (bound.phase === 'ended' && session.state !== 'ended') {
        await this.manager.cancelSasCheck(session.peer, session.id)
      }
    } catch (error) {
      if (this.state.token === token) this.close()
      throw error
    }
  }

  async accept(session: SasSession): Promise<void> {
    const token = this.begin()
    this.apply({ type: 'bind', token, session })
    if (this.state.sessionId !== session.id) {
      this.close()
      throw new Error('The incoming key check does not match the selected contact')
    }
    try {
      await this.manager.acceptSasCheck(session.peer, session.id)
    } catch (error) {
      if (this.state.token === token) this.close()
      throw error
    }
  }

  close(): void {
    const session = this.state.session
    this.apply({ type: 'close' })
    this.unsubscribe?.()
    this.unsubscribe = null
    if (session && session.state !== 'ended') void this.manager.cancelSasCheck(session.peer, session.id).catch(() => {})
  }

  async saveAuthenticated(theirCode: string, theyConfirmed: boolean): Promise<void> {
    const id = authenticatedSasIdentity(this.state)
    const shown = this.state.session
    const current = this.manager.getSasCheck(this.peer)
    if (this.saving || !id || !shown?.code || theirCode !== shown.code.theirs || !theyConfirmed || !current?.code || current.state !== 'code' || current.id !== shown.id || current.peerIdentityId !== id || current.peerFingerprint !== shown.peerFingerprint || current.code.mine !== shown.code.mine || current.code.theirs !== shown.code.theirs) {
      throw new Error('The key check did not complete')
    }
    this.saving = true
    this.unsubscribe?.()
    this.unsubscribe = null
    this.manager.releaseSasCheck(current.peer, current.id)
    this.apply({ type: 'close' })
    try {
      await this.manager.setIdentityTrust('openpgp', current.peer, id, 'verified')
    } finally {
      this.saving = false
    }
  }
}
