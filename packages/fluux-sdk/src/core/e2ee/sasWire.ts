import { NS_HINTS, NS_SAS_MCA } from '../namespaces'
import { isSasMcaCommitment, isSasMcaSessionId } from './sasMca'
import type { XMLElementData } from './types'

/** One move of the live short-code check, as it travels in a `<sas-mca/>` element. */
export type SasWireMessage =
  | { type: 'request'; sid: string; fingerprint: string; commitment: string }
  | { type: 'answer'; sid: string; fingerprint: string; number: number }
  | { type: 'open'; sid: string; secret: string }
  | { type: 'cancel'; sid: string; reason?: string }

const FINGERPRINT_RE = /^[0-9A-Za-z :_-]{8,200}$/
const NUMBER_RE = /^\d{1,8}$/
const SECRET_RE = /^[0-9a-f]{64}$/
const REASON_RE = /^[a-z-]{1,32}$/

/**
 * A headline with the hints that keep it off the archive and out of the offline
 * store: the exchange carries a live secret and means nothing once the moment passed.
 */
export function buildSasStanza(to: string, id: string, message: SasWireMessage): XMLElementData {
  const attrs: Record<string, string> = { type: message.type, sid: message.sid }
  if (message.type === 'request') {
    attrs.fingerprint = message.fingerprint
    attrs.commitment = message.commitment
  } else if (message.type === 'answer') {
    attrs.fingerprint = message.fingerprint
    attrs.number = String(message.number).padStart(8, '0')
  } else if (message.type === 'open') {
    attrs.secret = message.secret
  } else if (message.reason) {
    attrs.reason = message.reason
  }
  const hint = (name: string): XMLElementData => ({ name, attrs: { xmlns: NS_HINTS }, children: [] })
  return {
    name: 'message',
    attrs: { to, type: 'headline', id },
    children: [
      { name: 'sas-mca', attrs: { xmlns: NS_SAS_MCA, ...attrs }, children: [] },
      hint('no-store'),
      hint('no-permanent-store'),
      hint('no-copy'),
    ],
  }
}

const NS_DELAY = 'urn:xmpp:delay'

/**
 * Whether a stanza may carry a move: a live headline. Chat, normal and error messages, and anything a
 * server replays from a store (it carries a delay stamp), are never moves.
 */
export function isLiveSasHeadline(stanza: XMLElementData): boolean {
  return stanza.name === 'message'
    && stanza.attrs.type === 'headline'
    && !stanza.children.some((c) => typeof c !== 'string' && c.name === 'delay' && c.attrs.xmlns === NS_DELAY)
}

/** The move a stanza carries, or `null` for anything that is not a well-formed one in a live headline. */
export function parseSasStanza(stanza: XMLElementData): SasWireMessage | null {
  if (!isLiveSasHeadline(stanza)) return null
  const el = stanza.children.find(
    (c): c is XMLElementData => typeof c !== 'string' && c.name === 'sas-mca' && c.attrs.xmlns === NS_SAS_MCA,
  )
  if (!el) return null
  const { type, sid, fingerprint, commitment, number, secret, reason } = el.attrs
  if (!isSasMcaSessionId(sid)) return null
  switch (type) {
    case 'request':
      if (!fingerprint || !FINGERPRINT_RE.test(fingerprint) || !isSasMcaCommitment(commitment)) return null
      return { type, sid, fingerprint, commitment }
    case 'answer':
      if (!fingerprint || !FINGERPRINT_RE.test(fingerprint) || !number || !NUMBER_RE.test(number)) return null
      return { type, sid, fingerprint, number: Number(number) }
    case 'open':
      if (!secret || !SECRET_RE.test(secret)) return null
      return { type, sid, secret }
    case 'cancel':
      return { type, sid, ...(reason && REASON_RE.test(reason) ? { reason } : {}) }
    default:
      return null
  }
}
