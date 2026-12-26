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
    public readonly code: 'session-exists' | 'no-own-key' | 'not-connected' | 'self' | 'no-session' | 'wrong-state',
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
 * Moves are processed one at a time in arrival order, so a replay or a crossed pair of requests
 * meets the state the earlier move left.
 */
export class SasExchange {
  private readonly sessions = new Map<BareJID, Internal>()
  private readonly requestListeners = new Set<(session: SasSession) => void>()
  private readonly sessionListeners = new Set<(session: SasSession) => void>()
  private queue: Promise<void> = Promise.resolve()
  // Session ids of recent sessions, so a replayed request cannot reopen a finished one.
  private readonly seenSids: string[] = []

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
    if (!this.deps.ownFullJid()) throw new SasExchangeError('not-connected', 'Not connected')
    if (this.sessions.has(contact)) throw new SasExchangeError('session-exists', 'A key check with this contact is already open')
    const ownFingerprint = await this.deps.ownFingerprint(protocolId)
    if (!ownFingerprint) throw new SasExchangeError('no-own-key', 'This account has no key to check')
    if (this.sessions.has(contact)) throw new SasExchangeError('session-exists', 'A key check with this contact is already open')
    const id = generateSasMcaSessionId()
    const secret = generateSasMcaSecret()
    const message = encodeSasMcaMessage('initiator', {
      sessionId: id,
      initiatorJid: this.deps.ownBareJid.toLowerCase(),
      responderJid: contact,
      fingerprint: ownFingerprint,
    })
    const commitment = await sasMcaCommitment(message, secret)
    if (this.sessions.has(contact)) throw new SasExchangeError('session-exists', 'A key check with this contact is already open')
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
    }
    this.sessions.set(contact, session)
    this.remember(id)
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
  async accept(peer: BareJID, sid: string): Promise<void> {
    const session = this.require(peer, sid, 'incoming')
    session.number = generateSasMcaNumber()
    session.responderMessage = encodeSasMcaMessage('responder', {
      sessionId: session.id,
      initiatorJid: session.peer,
      responderJid: this.deps.ownBareJid.toLowerCase(),
      fingerprint: session.ownFingerprint,
    })
    session.state = 'answered'
    this.arm(session, SAS_OPENING_TTL_MS)
    this.emitSession(session)
    await this.sendOrEnd(session, session.peerFull!, {
      type: 'answer',
      sid: session.id,
      fingerprint: session.ownFingerprint,
      number: session.number,
    })
  }

  async decline(peer: BareJID, sid: string): Promise<void> {
    const session = this.require(peer, sid, 'incoming')
    await this.finish(session, 'declined', true)
  }

  /** End a session at the app's request, telling the contact. */
  async cancel(peer: BareJID, sid: string): Promise<void> {
    const session = this.sessions.get(bare(peer))
    if (!session || session.id !== sid) return
    await this.finish(session, 'cancelled', true)
  }

  /** The app is done with a session, such as after recording the outcome; the contact is not told. */
  release(peer: BareJID, sid: string): void {
    const session = this.sessions.get(bare(peer))
    if (session?.id === sid) this.end(session, 'finished')
  }

  shutdown(): void {
    for (const session of [...this.sessions.values()]) this.end(session, 'shutdown')
  }

  /** A move from `fromFull`, a full JID the server stamped. Never throws. */
  receive(fromFull: string, message: SasWireMessage): Promise<void> {
    this.queue = this.queue.then(() => this.process(fromFull, message)).catch((err: unknown) => {
      this.deps.logger?.warn('SAS check move failed', err)
    })
    return this.queue
  }

  // ---------------------------------------------------------------------------

  private async process(fromFull: string, message: SasWireMessage): Promise<void> {
    const peer = bare(fromFull)
    if (peer === this.deps.ownBareJid.toLowerCase() || !fromFull.includes('/')) return
    switch (message.type) {
      case 'request':
        return this.onRequestMove(peer, fromFull, message)
      case 'answer':
        return this.onAnswer(peer, fromFull, message)
      case 'open':
        return this.onOpen(peer, fromFull, message)
      case 'cancel':
        return this.onCancel(peer, fromFull, message)
    }
  }

  private async onRequestMove(
    peer: BareJID,
    fromFull: string,
    message: Extract<SasWireMessage, { type: 'request' }>,
  ): Promise<void> {
    if (this.deps.isContact && !this.deps.isContact(peer)) return
    if (this.seenSids.includes(message.sid)) return
    const existing = this.sessions.get(peer)
    let crossed = false
    if (existing) {
      if (existing.id === message.sid) return
      if (existing.role === 'initiator' && existing.state === 'requested') {
        if (message.sid > existing.id) {
          await this.deps.send(fromFull, { type: 'cancel', sid: message.sid, reason: 'crossed' }).catch(() => {})
          return
        }
        await this.finish(existing, 'crossed', true)
        crossed = true
      } else {
        await this.deps.send(fromFull, { type: 'cancel', sid: message.sid, reason: 'busy' }).catch(() => {})
        return
      }
    }
    if (!this.deps.ownFullJid()) return
    const matches = (await this.deps.announcedKeys(peer)).filter((k) => sameFingerprint(k.fingerprint, message.fingerprint))
    let chosen: { key: SasAnnouncedKey; own: string } | null = null
    for (const key of matches) {
      const own = await this.deps.ownFingerprint(key.protocolId)
      if (own) {
        chosen = { key, own }
        break
      }
    }
    if (!chosen || this.sessions.has(peer)) {
      await this.deps.send(fromFull, { type: 'cancel', sid: message.sid, reason: chosen ? 'busy' : 'unannounced-key' }).catch(() => {})
      return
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
      ...(crossed && { crossed: true as const }),
    }
    this.sessions.set(peer, session)
    this.remember(session.id)
    this.arm(session, SAS_REQUEST_TTL_MS)
    this.emitSession(session)
    for (const cb of this.requestListeners) cb(this.snapshot(session))
  }

  private async onAnswer(
    peer: BareJID,
    fromFull: string,
    message: Extract<SasWireMessage, { type: 'answer' }>,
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
    if (this.sessions.get(peer) !== session || session.state !== 'requested') return
    if (!key || sameFingerprint(message.fingerprint, session.ownFingerprint)) {
      return this.finish(session, 'unannounced-key', true, fromFull)
    }
    session.peerFull = fromFull
    session.peerFingerprint = canonicalFingerprint(message.fingerprint)
    session.peerIdentityId = key.identityId
    session.number = message.number
    const responderMessage = encodeSasMcaMessage('responder', {
      sessionId: session.id,
      initiatorJid: this.deps.ownBareJid.toLowerCase(),
      responderJid: peer,
      fingerprint: session.peerFingerprint,
    })
    const digits = await sasMcaCode(session.secret!, responderMessage, message.number)
    if (this.sessions.get(peer) !== session) return
    const opening = toHex(session.secret!)
    this.setCode(session, digits)
    await this.sendOrEnd(session, fromFull, { type: 'open', sid: session.id, secret: opening })
  }

  private async onOpen(peer: BareJID, fromFull: string, message: Extract<SasWireMessage, { type: 'open' }>): Promise<void> {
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
      if (this.sessions.get(peer) === session) await this.finish(session, 'bad-opening', true)
      return
    }
    const stillAnnounced = (await this.deps.announcedKeys(peer)).some(
      (k) => k.protocolId === session.protocolId && sameFingerprint(k.fingerprint, session.peerFingerprint),
    )
    if (this.sessions.get(peer) !== session || session.state !== 'answered') return
    if (!stillAnnounced) return this.finish(session, 'unannounced-key', true)
    const digits = await sasMcaCode(secret, session.responderMessage!, session.number!)
    if (this.sessions.get(peer) !== session) return
    this.setCode(session, digits)
  }

  private async onCancel(peer: BareJID, fromFull: string, message: Extract<SasWireMessage, { type: 'cancel' }>): Promise<void> {
    const session = this.sessions.get(peer)
    if (!session || session.id !== message.sid) return
    if (session.peerFull && fromFull !== session.peerFull) return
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

  private remember(sid: string): void {
    this.seenSids.push(sid)
    if (this.seenSids.length > 64) this.seenSids.shift()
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
      // The contact is told, so a device still showing the request closes it.
      void this.finish(session, 'expired', session.state !== 'code')
    }, ms)
  }

  private async sendOrEnd(session: Internal, to: string, message: SasWireMessage): Promise<void> {
    try {
      await this.deps.send(to, message)
    } catch (err) {
      this.end(session, 'send-failed')
      throw err
    }
  }

  /** End the session, optionally telling the contact first. */
  private async finish(session: Internal, reason: SasEndReason, notify: boolean, to?: string): Promise<void> {
    const target = to ?? session.peerFull ?? (session.role === 'initiator' ? session.peer : undefined)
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
