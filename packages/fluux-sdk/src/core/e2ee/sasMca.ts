/**
 * Live short-code check for OpenPGP key verification: the optimised
 * Pasini-Vaudenay SAS-MCA construction (PKC 2006, as restated by Laur and
 * Pasini 2009, Figure 7).
 *
 * The initiator commits to its message and a secret `N_A`, the responder
 * answers with its message and a number `N_B`, then the initiator opens `N_A`.
 * The code mixes `N_B` with a keyed hash of the responder's message under
 * `N_A`, so a relay that swaps either key changes the code on one side only
 * and has one blind guess in 10^8 at making both sides agree.
 *
 * Pure functions: no I/O, no clock. Randomness comes from `crypto`.
 */

export const SAS_MCA_VERSION = 'fluux-sas-mca/1'

/** Codes are 8 decimal digits. */
export const SAS_MCA_MODULUS = 100_000_000n

export type SasMcaRole = 'initiator' | 'responder'

export interface SasMcaFields {
  sessionId: string
  initiatorJid: string
  responderJid: string
  /** The sender's own fingerprint. */
  fingerprint: string
}

const encoder = new TextEncoder()
const SESSION_ID_RE = /^[0-9a-f]{32}$/
const COMMITMENT_RE = /^[0-9a-f]{64}$/

/** Canonical fingerprint form: separators removed, upper case. */
export function canonicalFingerprint(fingerprint: string): string {
  return fingerprint.replace(/[\s:_-]/g, '').toUpperCase()
}

export function isSasMcaSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value)
}

export function isSasMcaCommitment(value: unknown): value is string {
  return typeof value === 'string' && COMMITMENT_RE.test(value)
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Each field as a 2-byte big-endian length then its UTF-8 bytes, so no two field lists encode alike. */
function encodeFields(fields: readonly string[]): Uint8Array {
  const parts = fields.map((f) => encoder.encode(f))
  for (const part of parts) {
    if (part.length > 0xffff) throw new RangeError('SAS-MCA field longer than 65535 bytes')
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + 2 + p.length, 0))
  let offset = 0
  for (const part of parts) {
    out[offset++] = part.length >> 8
    out[offset++] = part.length & 0xff
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** The message one side commits to or sends: version, role, session, both bare JIDs, the sender's fingerprint. */
export function encodeSasMcaMessage(role: SasMcaRole, fields: SasMcaFields): Uint8Array {
  return encodeFields([
    SAS_MCA_VERSION,
    role,
    fields.sessionId,
    fields.initiatorJid,
    fields.responderJid,
    canonicalFingerprint(fields.fingerprint),
  ])
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data as BufferSource))
}

/** Fresh `N_A`: 32 random bytes. */
export function generateSasMcaSecret(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(32))
}

/** Fresh `N_B`, uniform in [0, 10^8): values past the largest multiple of 10^8 in 2^32 are redrawn. */
export function generateSasMcaNumber(): number {
  const limit = 2 ** 32 - (2 ** 32 % 1e8)
  const buf = new Uint32Array(1)
  for (;;) {
    globalThis.crypto.getRandomValues(buf)
    if (buf[0] < limit) return buf[0] % 1e8
  }
}

/** A random 128-bit session id, lower-case hex. */
export function generateSasMcaSessionId(): string {
  return toHex(globalThis.crypto.getRandomValues(new Uint8Array(16)))
}

/** `SHA-256(enc([version + ' commit']) || m_A || N_A)`, lower-case hex. */
export async function sasMcaCommitment(initiatorMessage: Uint8Array, secret: Uint8Array): Promise<string> {
  return toHex(await sha256(concat(encodeFields([`${SAS_MCA_VERSION} commit`]), initiatorMessage, secret)))
}

/** Whether `secret` opens `commitment` for `initiatorMessage`. */
export async function openSasMcaCommitment(
  commitment: string,
  initiatorMessage: Uint8Array,
  secret: Uint8Array,
): Promise<boolean> {
  return (await sasMcaCommitment(initiatorMessage, secret)) === commitment.toLowerCase()
}

/**
 * The 8-digit code: `(first 8 bytes of HMAC-SHA-256(key N_A, enc([version + ' code']) || m_B)
 * as a big-endian integer mod 10^8, plus N_B) mod 10^8`. Addition rather than XOR keeps every
 * code equally likely whatever the hash gives.
 */
export async function sasMcaCode(secret: Uint8Array, responderMessage: Uint8Array, responderNumber: number): Promise<string> {
  if (!Number.isInteger(responderNumber) || responderNumber < 0 || responderNumber >= 1e8) {
    throw new RangeError('SAS-MCA responder number out of range')
  }
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    secret as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(
    await globalThis.crypto.subtle.sign(
      'HMAC',
      key,
      concat(encodeFields([`${SAS_MCA_VERSION} code`]), responderMessage) as BufferSource,
    ),
  )
  const view = new DataView(mac.buffer, mac.byteOffset, 8)
  const hashPart = view.getBigUint64(0, false) % SAS_MCA_MODULUS
  return ((hashPart + BigInt(responderNumber)) % SAS_MCA_MODULUS).toString().padStart(8, '0')
}
