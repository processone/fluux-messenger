import { splitSas } from './sas'
import {
  canonicalFingerprint,
  encodeSasMcaMessage,
  fromHex,
  generateSasMcaNumber,
  generateSasMcaSecret,
  generateSasMcaSessionId,
  openSasMcaCommitment,
  sasMcaCode,
  sasMcaCommitment,
  toHex,
} from './sasMca'
import type { SasWireMessage } from './sasWire'
import type { BareJID, Logger } from './types'

/** A request nobody answered, or an incoming one nobody accepted, ends after this. */
export const SAS_REQUEST_TTL_MS = 2 * 60_000
/** After answering, the responder waits this long for the opening. */
export const SAS_OPENING_TTL_MS = 60_000
/** A derived code stays available this long for the people to compare it. */
export const SAS_CODE_TTL_MS = 10 * 60_000
/** A request's session id is remembered this long, which outlasts every session the exchange can hold. */
export const SAS_REPLAY_MS = 10 * 60_000

export type SasSessionState = 'requested' | 'incoming' | 'answered' | 'code' | 'ended'

export type SasEndReason =
  | 'cancelled'
  | 'declined'
  | 'finished'
  | 'peer-cancelled'
  | 'peer-declined'
  | 'expired'
  | 'protocol-error'
  | 'unannounced-key'
  | 'bad-opening'
  | 'crossed'
  | 'send-failed'
  | 'stream-changed'
  | 'shutdown'

/** What the app may know about a session. Never holds `N_A`, `N_B` or the commitment. */
export interface SasSession {
  id: string
  peer: BareJID
  role: 'initiator' | 'responder'
  state: SasSessionState
  protocolId: string
  /** Fingerprint of this account's key in the check. */
  ownFingerprint: string
  /** Fingerprint of the contact's key in the check; it is one the contact announces. */
  peerFingerprint: string
  /** The `id` the plugin lists for that announced key, to hand to `setIdentityTrust`. */
  peerIdentityId: string
  /** Set from `code` on: `mine` is read aloud, `theirs` is what the contact reads. */
  code?: { mine: string; theirs: string }
  /** An incoming request that replaced this device's own request to the same contact. */
  crossed?: true
  endReason?: SasEndReason
}

export class SasExchangeError extends Error {
  constructor(
    public readonly code: 'session-exists' | 'unsupported-protocol' | 'no-own-key' | 'not-connected' | 'self' | 'no-session' | 'wrong-state',
    message: string,
  ) {
    super(message)
    this.name = 'SasExchangeError'
  }
}

/** A key some plugin lists for the contact. */
export interface SasAnnouncedKey {
  protocolId: string
  identityId: string
  fingerprint: string
}

export interface SasExchangeDeps {
  ownBareJid: BareJID
  /** This device's full JID, or `null` while disconnected. */
  ownFullJid(): string | null
  send(to: string, message: SasWireMessage): Promise<void>
  /** The account's own fingerprint under `protocolId`, or `null`. */
  ownFingerprint(protocolId: string): Promise<string | null>
  /** Keys the contact announces now; a list that cannot be confirmed gives none. */
  announcedKeys(peer: BareJID): Promise<SasAnnouncedKey[]>
  /** When given, requests from anyone it refuses are dropped without an answer. */
  isContact?(peer: BareJID): boolean
  logger?: Logger
}

interface Internal extends SasSession {
  peerFull?: string
  timer?: ReturnType<typeof setTimeout>
  /** This device's full address when the session began; a different one means the stream changed. */
  ownFull: string
  secret?: Uint8Array
  commitment?: string
  number?: number
  /** The responder's committed message `m_B`, kept to derive the code. */
  responderMessage?: Uint8Array
}

const bare = (jid: string): string => jid.split('/')[0].toLowerCase()

const sameFingerprint = (a: string, b: string): boolean => canonicalFingerprint(a) === canonicalFingerprint(b)

/**
 * The live short-code check between two accounts: one session per contact on this device, driven by
 * wire moves from the contact and calls from the app. It records no trust decision; a session
 * that reaches `code` hands the people their halves, and any error ends it with nothing recorded.
 *
 * Moves for one contact are processed one at a time in arrival order, so a replay or a crossed pair
 * of requests meets the state the earlier move left; contacts do not wait for each other. Work that
 * was under way when the stream changed or the exchange was shut down is dropped when it resumes.
 */
export class SasExchange {
  private readonly sessions = new Map<BareJID, Internal>()
  private readonly requestListeners = new Set<(session: SasSession) => void>()
  private readonly sessionListeners = new Set<(session: SasSession) => void>()
  private readonly queues = new Map<BareJID, Promise<unknown>>()
  // Request ids by contact, with the time each stops counting as a replay.
  private readonly seen = new Map<BareJID, Map<string, number>>()
  // Advanced by shutdown: every handler checks it after each await.
  private generation = 0

  constructor(private readonly deps: SasExchangeDeps) {}

  onRequest(cb: (session: SasSession) => void): () => void {
    this.requestListeners.add(cb)
    return () => { this.requestListeners.delete(cb) }
  }

  onSession(cb: (session: SasSession) => void): () => void {
    this.sessionListeners.add(cb)
    return () => { this.sessionListeners.delete(cb) }
  }

  getSession(peer: BareJID): SasSession | null {
    const session = this.sessions.get(bare(peer))
    return session ? this.snapshot(session) : null
  }

  /** Ask `peer`'s devices for a live check of the keys `protocolId` holds for both of you. */
  async start(protocolId: string, peer: BareJID): Promise<SasSession> {
    const contact = bare(peer)
    if (contact === this.deps.ownBareJid.toLowerCase()) throw new SasExchangeError('self', 'A key check needs another account')
    const ownFull = this.deps.ownFullJid()
    if (!ownFull) throw new SasExchangeError('not-connected', 'Not connected')
    const generation = this.generation
    const busy = () => new SasExchangeError('session-exists', 'A key check with this contact is already open')
    if (this.sessions.has(contact)) throw busy()
    const ownFingerprint = await this.deps.ownFingerprint(protocolId)
    if (!ownFingerprint) throw new SasExchangeError('no-own-key', 'This account has no key to check')
    const id = generateSasMcaSessionId()
    const secret = generateSasMcaSecret()
    const message = encodeSasMcaMessage('initiator', {
      sessionId: id,
      initiatorJid: this.deps.ownBareJid.toLowerCase(),
      responderJid: contact,
      fingerprint: ownFingerprint,
    })
    const commitment = await sasMcaCommitment(message, secret)
    if (generation !== this.generation || this.deps.ownFullJid() !== ownFull) throw new SasExchangeError('not-connected', 'The connection changed')
    if (this.sessions.has(contact)) throw busy()
    const session: Internal = {
      id,
      peer: contact,
      role: 'initiator',
      state: 'requested',
      protocolId,
      ownFingerprint: canonicalFingerprint(ownFingerprint),
      peerFingerprint: '',
      peerIdentityId: '',
      secret,
      commitment,
      ownFull,
    }
    this.sessions.set(contact, session)
    this.remember(contact, id)
    this.arm(session, SAS_REQUEST_TTL_MS)
    this.emitSession(session)
    try {
      await this.deps.send(contact, { type: 'request', sid: id, fingerprint: canonicalFingerprint(ownFingerprint), commitment })
    } catch (err) {
      this.end(session, 'send-failed')
      throw err
    }
    return this.snapshot(session)
  }

  /** Answer an incoming request: this reveals `N_B` and starts the wait for the opening. */
  accept(peer: BareJID, sid: string): Promise<void> {
    return this.enqueue(bare(peer), async () => {
      const session = this.require(peer, sid, 'incoming')
      try {
        session.number = generateSasMcaNumber()
        session.responderMessage = encodeSasMcaMessage('responder', {
          sessionId: session.id,
          initiatorJid: session.peer,
          responderJid: this.deps.ownBareJid.toLowerCase(),
          fingerprint: session.ownFingerprint,
        })
      } catch (err) {
        await this.finish(session, 'protocol-error', true)
        throw err
      }
      session.state = 'answered'
      this.arm(session, SAS_OPENING_TTL_MS)
      this.emitSession(session)
      await this.sendOrEnd(session, session.peerFull!, {
        type: 'answer',
        sid: session.id,
        fingerprint: session.ownFingerprint,
        number: session.number,
      })
    })
  }

  decline(peer: BareJID, sid: string): Promise<void> {
    return this.enqueue(bare(peer), async () => {
      await this.finish(this.require(peer, sid, 'incoming'), 'declined', true)
    })
  }

  /** End a session at the app's request. The contact's bound device is told; a request no device answered just lapses there. */
  cancel(peer: BareJID, sid: string): Promise<void> {
    return this.enqueue(bare(peer), async () => {
      const session = this.sessions.get(bare(peer))
      if (session?.id === sid) await this.finish(session, 'cancelled', true)
    })
  }

  /** The app is done with a session, such as after recording the outcome; the contact is not told. */
  release(peer: BareJID, sid: string): void {
    const session = this.sessions.get(bare(peer))
    if (session?.id === sid) this.end(session, 'finished')
  }

  /** End every session and drop work still under way, for a closed or replaced stream. */
  shutdown(reason: SasEndReason = 'shutdown'): void {
    this.generation++
    for (const session of [...this.sessions.values()]) this.end(session, reason)
  }

  /** A move from `fromFull`, a full JID the server stamped. Never throws. */
  receive(fromFull: string, message: SasWireMessage, receivedAt = Date.now()): Promise<void> {
    // The generation is read now, not when the move reaches the front of its queue.
    const generation = this.generation
    return this.enqueue(bare(fromFull), () => this.process(fromFull, message, receivedAt, generation)).catch((err: unknown) => {
      this.deps.logger?.warn('SAS check move failed', err)
    })
  }

  // ---------------------------------------------------------------------------

  private enqueue<T>(peer: BareJID, task: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(peer) ?? Promise.resolve()).then(task)
    const tail = run.catch(() => {})
    this.queues.set(peer, tail)
    void tail.then(() => { if (this.queues.get(peer) === tail) this.queues.delete(peer) })
    return run
  }

  private async process(fromFull: string, message: SasWireMessage, receivedAt: number, generation: number): Promise<void> {
    if (generation !== this.generation) return
    const peer = bare(fromFull)
    if (peer === this.deps.ownBareJid.toLowerCase() || !fromFull.includes('/')) return
    const current = this.sessions.get(peer)
    if (current && this.deps.ownFullJid() !== current.ownFull) this.end(current, 'stream-changed')
    try {
      switch (message.type) {
        case 'request':
          return await this.onRequestMove(peer, fromFull, message, receivedAt, generation)
        case 'answer':
          return await this.onAnswer(peer, fromFull, message, generation)
        case 'open':
          return await this.onOpen(peer, fromFull, message, generation)
        case 'cancel':
          return this.onCancel(peer, fromFull, message)
      }
    } catch (err) {
      // A move that fails half way leaves nothing to retry: the session it belonged to ends.
      const session = this.sessions.get(peer)
      if (generation === this.generation && session?.id === message.sid) await this.finish(session, 'protocol-error', true)
      throw err
    }
  }

  private async onRequestMove(
    peer: BareJID,
    fromFull: string,
    message: Extract<SasWireMessage, { type: 'request' }>,
    receivedAt: number,
    generation: number,
  ): Promise<void> {
    if (this.deps.isContact && !this.deps.isContact(peer)) return
    if (this.wasSeen(peer, message.sid)) return
    this.remember(peer, message.sid)
    const ownFull = this.deps.ownFullJid()
    if (!ownFull) return
    const reject = (reason: string) => this.deps.send(fromFull, { type: 'cancel', sid: message.sid, reason }).catch(() => {})
    const matches = (await this.deps.announcedKeys(peer)).filter((k) => sameFingerprint(k.fingerprint, message.fingerprint))
    let chosen: { key: SasAnnouncedKey; own: string } | null = null
    for (const key of matches) {
      const own = await this.deps.ownFingerprint(key.protocolId)
      if (own) {
        chosen = { key, own }
        break
      }
    }
    if (generation !== this.generation || this.deps.ownFullJid() !== ownFull) return
    // The request kept waiting for the lookups counts against its two minutes.
    const waited = Date.now() - receivedAt
    if (waited >= SAS_REQUEST_TTL_MS) return reject('expired')
    if (!chosen) return reject('unannounced-key')
    // Settled here, after the lookups: a check the user started meanwhile is in `sessions` by now.
    const existing = this.sessions.get(peer)
    let crossed = false
    if (existing) {
      if (existing.role !== 'initiator' || existing.state !== 'requested') return reject('busy')
      if (message.sid > existing.id) return reject('crossed')
      this.end(existing, 'crossed')
      crossed = true
    }
    const session: Internal = {
      id: message.sid,
      peer,
      role: 'responder',
      state: 'incoming',
      protocolId: chosen.key.protocolId,
      ownFingerprint: canonicalFingerprint(chosen.own),
      peerFingerprint: canonicalFingerprint(message.fingerprint),
      peerIdentityId: chosen.key.identityId,
      peerFull: fromFull,
      commitment: message.commitment,
      ownFull,
      ...(crossed && { crossed: true as const }),
    }
    this.sessions.set(peer, session)
    this.arm(session, SAS_REQUEST_TTL_MS - waited)
    this.emitSession(session)
    for (const cb of this.requestListeners) cb(this.snapshot(session))
  }

  private async onAnswer(
    peer: BareJID,
    fromFull: string,
    message: Extract<SasWireMessage, { type: 'answer' }>,
    generation: number,
  ): Promise<void> {
    const session = this.sessions.get(peer)
    if (!session || session.id !== message.sid || session.role !== 'initiator') return
    if (session.state !== 'requested') {
      // A second device answering the same request gets a cancel; the session goes on with the first.
      if (fromFull === session.peerFull) return this.finish(session, 'protocol-error', true)
      await this.deps.send(fromFull, { type: 'cancel', sid: session.id, reason: 'busy' }).catch(() => {})
      return
    }
    const key = (await this.deps.announcedKeys(peer)).find(
      (k) => k.protocolId === session.protocolId && sameFingerprint(k.fingerprint, message.fingerprint),
    )
    if (generation !== this.generation || this.sessions.get(peer) !== session || session.state !== 'requested') return
    if (!key || sameFingerprint(message.fingerprint, session.ownFingerprint)) {
      return this.finish(session, 'unannounced-key', true, fromFull)
    }
    const peerFingerprint = canonicalFingerprint(message.fingerprint)
    const responderMessage = encodeSasMcaMessage('responder', {
      sessionId: session.id,
      initiatorJid: this.deps.ownBareJid.toLowerCase(),
      responderJid: peer,
      fingerprint: peerFingerprint,
    })
    const secret = session.secret!
    const digits = await sasMcaCode(secret, responderMessage, message.number)
    if (generation !== this.generation || this.sessions.get(peer) !== session) return
    // The code is shown only once the opening is on the wire: before that the contact cannot derive it.
    session.peerFull = fromFull
    try {
      await this.deps.send(fromFull, { type: 'open', sid: session.id, secret: toHex(secret) })
    } catch (err) {
      this.end(session, 'send-failed')
      throw err
    }
    if (generation !== this.generation || this.sessions.get(peer) !== session) return
    session.peerFingerprint = peerFingerprint
    session.peerIdentityId = key.identityId
    this.setCode(session, digits)
  }

  private async onOpen(
    peer: BareJID,
    fromFull: string,
    message: Extract<SasWireMessage, { type: 'open' }>,
    generation: number,
  ): Promise<void> {
    const session = this.sessions.get(peer)
    if (!session || session.id !== message.sid || session.role !== 'responder' || fromFull !== session.peerFull) return
    if (session.state !== 'answered') return this.finish(session, 'protocol-error', true)
    const secret = fromHex(message.secret)
    const initiatorMessage = encodeSasMcaMessage('initiator', {
      sessionId: session.id,
      initiatorJid: peer,
      responderJid: this.deps.ownBareJid.toLowerCase(),
      fingerprint: session.peerFingerprint,
    })
    if (!secret || !(await openSasMcaCommitment(session.commitment!, initiatorMessage, secret))) {
      if (generation === this.generation && this.sessions.get(peer) === session) await this.finish(session, 'bad-opening', true)
      return
    }
    const stillAnnounced = (await this.deps.announcedKeys(peer)).some(
      (k) => k.protocolId === session.protocolId && sameFingerprint(k.fingerprint, session.peerFingerprint),
    )
    if (generation !== this.generation || this.sessions.get(peer) !== session || session.state !== 'answered') return
    if (!stillAnnounced) return this.finish(session, 'unannounced-key', true)
    const digits = await sasMcaCode(secret, session.responderMessage!, session.number!)
    if (generation !== this.generation || this.sessions.get(peer) !== session) return
    this.setCode(session, digits)
  }

  private onCancel(peer: BareJID, fromFull: string, message: Extract<SasWireMessage, { type: 'cancel' }>): void {
    const session = this.sessions.get(peer)
    if (!session || session.id !== message.sid) return
    if (session.peerFull && fromFull !== session.peerFull) return
    // Before a device answers, only a person's decline ends the request: another device's automatic
    // refusal (busy, key not announced, crossed) must not stop a device that may still answer.
    if (!session.peerFull && message.reason !== 'declined') return
    this.end(session, message.reason === 'declined' ? 'peer-declined' : 'peer-cancelled')
  }

  // ---------------------------------------------------------------------------

  private setCode(session: Internal, digits: string): void {
    const sas = { firstHalf: digits.slice(0, 4), secondHalf: digits.slice(4, 8) }
    session.code = splitSas(this.deps.ownBareJid, session.peer, sas)
    session.state = 'code'
    session.secret = undefined
    session.number = undefined
    this.arm(session, SAS_CODE_TTL_MS)
    this.emitSession(session)
  }

  private remember(peer: BareJID, sid: string): void {
    const now = Date.now()
    let ids = this.seen.get(peer)
    if (!ids) this.seen.set(peer, (ids = new Map()))
    for (const [id, until] of ids) if (until <= now) ids.delete(id)
    ids.set(sid, now + SAS_REPLAY_MS)
  }

  private wasSeen(peer: BareJID, sid: string): boolean {
    const until = this.seen.get(peer)?.get(sid)
    return until !== undefined && until > Date.now()
  }

  private require(peer: BareJID, sid: string, state: SasSessionState): Internal {
    const session = this.sessions.get(bare(peer))
    if (!session || session.id !== sid) throw new SasExchangeError('no-session', 'No such key check')
    if (session.state !== state) throw new SasExchangeError('wrong-state', 'The key check is not waiting for this')
    return session
  }

  private arm(session: Internal, ms: number): void {
    clearTimeout(session.timer)
    session.timer = setTimeout(() => {
      if (this.sessions.get(session.peer) !== session) return
      void this.finish(session, 'expired', session.state !== 'code')
    }, Math.max(0, ms))
  }

  private async sendOrEnd(session: Internal, to: string, message: SasWireMessage): Promise<void> {
    try {
      await this.deps.send(to, message)
    } catch (err) {
      this.end(session, 'send-failed')
      throw err
    }
  }

  /**
   * End the session and, when a device is bound or named, tell it. A request no device has answered
   * is never cancelled by bare address: the contact's devices let their prompts lapse.
   */
  private async finish(session: Internal, reason: SasEndReason, notify: boolean, to?: string): Promise<void> {
    const target = to ?? session.peerFull
    this.end(session, reason)
    if (notify && target) {
      await this.deps.send(target, { type: 'cancel', sid: session.id, ...(reason !== 'cancelled' && { reason }) }).catch(() => {})
    }
  }

  private end(session: Internal, reason: SasEndReason): void {
    if (this.sessions.get(session.peer) !== session) return
    clearTimeout(session.timer)
    this.sessions.delete(session.peer)
    session.state = 'ended'
    session.endReason = reason
    session.secret = undefined
    session.number = undefined
    session.code = undefined
    this.emitSession(session)
  }

  private snapshot(s: Internal): SasSession {
    return {
      id: s.id,
      peer: s.peer,
      role: s.role,
      state: s.state,
      protocolId: s.protocolId,
      ownFingerprint: s.ownFingerprint,
      peerFingerprint: s.peerFingerprint,
      peerIdentityId: s.peerIdentityId,
      ...(s.code && { code: { ...s.code } }),
      ...(s.crossed && { crossed: true as const }),
      ...(s.endReason && { endReason: s.endReason }),
    }
  }

  private emitSession(session: Internal): void {
    const snap = this.snapshot(session)
    for (const cb of this.sessionListeners) {
      try {
        cb(snap)
      } catch (err) {
        this.deps.logger?.warn('SAS session listener failed', err)
      }
    }
  }
}
